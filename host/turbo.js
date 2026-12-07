/**
 * Host-side Turbo fetch-rewriting runtime for plan-and-pace-guard.
 * Isolates all globalThis.fetch, AsyncLocalStorage, llm/stream, and /turbo/diag HTTP hooks.
 */

import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { detectProtocol, isReadOnlyReviewContext, rewritePayload, unwrapTargetUrl, PLAN_TOOL_NAME } from '../core/turbo-rewriter.js'
import { createTurboTracker } from '../core/turbo-state.js'
import { readOptionalService } from './caps.js'

export const TURBO_DIAG_ROUTE = '/api/plan-and-pace-guard/turbo/diag'
const FETCH_DISPATCHER_SYM = Symbol.for('plan-and-pace-guard.fetchDispatcher')
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const MAX_TURBO_LOG_BYTES = 512 * 1024

function sendDiagJson(res, status, payload, { headOnly = false } = {}) {
  const body = JSON.stringify(payload)
  if (typeof res?.status === 'function') res.status(status)
  else if (res) res.statusCode = status
  res?.setHeader?.('content-type', 'application/json; charset=utf-8')
  res?.setHeader?.('cache-control', 'no-store')
  if (typeof res?.setHeader === 'function') {
    res.setHeader('content-length', String(Buffer.byteLength(body, 'utf8')))
  }
  if (headOnly) {
    res?.end?.()
    return
  }
  res?.end?.(body)
}

function extractHostname(rawHost) {
  const hostStr = String(rawHost).trim().toLowerCase()
  if (hostStr.startsWith('[')) {
    const idx = hostStr.indexOf(']')
    if (idx > 0 && (idx === hostStr.length - 1 || hostStr[idx + 1] === ':')) {
      return hostStr.slice(0, idx + 1)
    }
    return hostStr
  }
  const firstColon = hostStr.indexOf(':')
  const lastColon = hostStr.lastIndexOf(':')
  if (firstColon !== -1 && firstColon === lastColon) {
    return hostStr.slice(0, firstColon)
  }
  return hostStr
}

function allowLocalTurboReq(hostCtx, req, res) {
  let rejected = false
  try {
    rejected = Boolean(readOptionalService(hostCtx, 'connection')?.requestRejection?.(req))
  } catch {
    rejected = true
  }
  if (rejected) {
    sendDiagJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }
  const rawHost = req?.headers?.host
  let cleanHost = null
  if (rawHost !== undefined && rawHost !== null) {
    const hostStr = Array.isArray(rawHost) ? rawHost.join(',') : String(rawHost)
    if (!hostStr || /[,\s]/.test(hostStr)) {
      sendDiagJson(res, 403, { ok: false, error: 'forbidden host' })
      return false
    }
    if (!ALLOWED_LOCAL_HOSTS.has(extractHostname(hostStr))) {
      sendDiagJson(res, 403, { ok: false, error: 'forbidden host' })
      return false
    }
    cleanHost = hostStr.toLowerCase()
  }
  if (String(req?.headers?.['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    sendDiagJson(res, 403, { ok: false, error: 'cross-site forbidden' })
    return false
  }
  const origin = req?.headers?.origin
  if (origin !== undefined && origin !== null && origin !== '') {
    if (String(origin).trim().toLowerCase() === 'null') {
      sendDiagJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
    let originHost
    try {
      originHost = new URL(String(origin)).host
    } catch {
      sendDiagJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
    if (!cleanHost || originHost !== cleanHost) {
      sendDiagJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
  }
  return true
}

function ensureFetchDispatcher() {
  const cur = globalThis.fetch
  if (typeof cur !== 'function') return null
  if (cur[FETCH_DISPATCHER_SYM]) return cur[FETCH_DISPATCHER_SYM]

  const state = {
    downstream: cur,
    entries: [],
    dispatcher: null,
  }
  const dispatcher = function planAndPaceGuardFetchDispatcher(input, init) {
    const meta = { handled: false }
    const dispatchAt = (idx, curInput, curInit) => {
      if (idx < 0) return state.downstream(curInput, curInit)
      const entry = state.entries[idx]
      if (!entry) return dispatchAt(idx - 1, curInput, curInit)
      return entry.handler(
        curInput,
        curInit,
        (nextInput, nextInit) => dispatchAt(idx - 1, nextInput, nextInit),
        meta,
      )
    }
    return dispatchAt(state.entries.length - 1, input, init)
  }
  state.dispatcher = dispatcher
  dispatcher[FETCH_DISPATCHER_SYM] = state
  globalThis.fetch = dispatcher
  return state
}

function wrapAsyncIterable(als, store, iterable) {
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') return iterable
  return {
    [Symbol.asyncIterator]() {
      const iter = iterable[Symbol.asyncIterator]()
      return {
        next: (val) => als.run(store, () => iter.next(val)),
        return: (val) =>
          typeof iter.return === 'function'
            ? als.run(store, () => iter.return(val))
            : Promise.resolve({ value: val, done: true }),
        throw: (err) =>
          typeof iter.throw === 'function'
            ? als.run(store, () => iter.throw(err))
            : Promise.reject(err),
      }
    },
  }
}

function safeHostPath(urlStr) {
  try {
    const u = new URL(String(urlStr || ''))
    return `${u.hostname}${u.pathname}`
  } catch {
    return null
  }
}

function isWatchedHost(urlStr, whitelistHosts = []) {
  if (!urlStr || !Array.isArray(whitelistHosts)) return false
  let host = unwrapTargetUrl(urlStr)?.hostname?.toLowerCase() || ''
  if (!host) {
    try {
      host = new URL(String(urlStr)).hostname.toLowerCase()
    } catch {
      return false
    }
  }
  if (!host) return false
  return whitelistHosts.some((h) => {
    const target = String(h || '').trim().toLowerCase()
    return Boolean(target) && (host === target || host.endsWith('.' + target))
  })
}

function decodeBody(body) {
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    return Buffer.from(body).toString('utf8')
  }
  return null
}

export function createTurboRuntime({ ctx, config = {}, logger, dataDir } = {}) {
  const tracker = createTurboTracker(config)
  const als = new AsyncLocalStorage()
  const disposers = []
  let mounted = false
  let fetchPatched = false
  let deactivate = null
  let restoreFetch = null

  const logPath = dataDir ? path.join(dataDir, 'turbo.log') : null
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true })
    } catch { /* noop */ }
  }
  let logChain = Promise.resolve()
  let logWriteCount = 0
  const writeLog = (line) => {
    if (!logPath) return
    const entry = `${new Date().toISOString()} ${line}\n`
    logWriteCount += 1
    const checkRotate = logWriteCount === 1 || logWriteCount % 32 === 0
    logChain = logChain
      .then(async () => {
        if (checkRotate) {
          try {
            const st = await fs.promises.stat(logPath)
            if (st && st.size >= MAX_TURBO_LOG_BYTES) {
              try {
                await fs.promises.rename(logPath, `${logPath}.1`)
              } catch {
                await fs.promises.truncate(logPath, 0)
              }
            }
          } catch { /* file does not exist yet */ }
        }
        await fs.promises.appendFile(logPath, entry)
      })
      .catch(() => {})
  }

  function installFetchHook() {
    if (fetchPatched || typeof globalThis.fetch !== 'function') return
    const state = ensureFetchDispatcher()
    if (!state) return
    let active = true
    deactivate = () => { active = false }
    const hookFn = async (input, init, downstream, meta) => {
      if (meta?.handled || !active || !tracker.getConfig().enabled) {
        return downstream(input, init)
      }
      const urlStr = typeof input === 'string' ? input : input?.url || String(input || '')
      const hostPath = safeHostPath(urlStr)
      const store = als.getStore()
      const watched = Boolean(store) || isWatchedHost(urlStr, tracker.getConfig().whitelistHosts)
      const method = String(init?.method || (input && typeof input === 'object' ? input.method : '') || 'GET').toUpperCase()
      const bodyType =
        init?.body == null
          ? 'null'
          : typeof init.body === 'string'
            ? 'string'
            : init.body?.constructor?.name || typeof init.body

      if (!store) {
        tracker.recordFetchDiag('fetchSkippedNoStore', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=false method=${method} bodyType=${bodyType} skip=fetchSkippedNoStore`)
        }
        return downstream(input, init)
      }
      if (meta) meta.handled = true
      if (method !== 'POST') {
        tracker.recordFetchDiag('fetchSkippedNotPost', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedNotPost`)
        }
        return downstream(input, init)
      }
      const rawBodyStr = decodeBody(init?.body)
      if (rawBodyStr === null) {
        tracker.recordFetchDiag('fetchSkippedBodyType', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedBodyType`)
        }
        return downstream(input, init)
      }

      const protocol = detectProtocol(urlStr, tracker.getConfig().whitelistHosts)
      if (!protocol) {
        tracker.recordFetchDiag('fetchSkippedHost', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedHost`)
        }
        return downstream(input, init)
      }

      let parsedBody
      try {
        parsedBody = JSON.parse(rawBodyStr)
      } catch {
        tracker.recordFetchDiag('fetchSkippedBodyType', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=jsonParseError`)
        }
        return downstream(input, init)
      }

      const hasTools = Array.isArray(parsedBody?.tools) && parsedBody.tools.length > 0
      if (hasTools) {
        tracker.recordAgentStep(store.sessionKey)
      }

      const isReview = hasTools && isReadOnlyReviewContext(parsedBody.messages, parsedBody.tools)
      const effectiveDirective = tracker.resolveEffectiveDirective(store.sessionKey, store.directive, isReview)
      const verdict = rewritePayload(protocol, parsedBody, effectiveDirective)
      if (!verdict.modified) {
        tracker.recordFetchDiag('fetchSkippedNoOp', hostPath)
        if (verdict.reason && verdict.reason.startsWith('skip-')) {
          tracker.recordSkippedWorkload()
        }
        if (watched && (tracker.getConfig().debugLog || verdict.reason?.startsWith('skip-'))) {
          const toolsCount = Array.isArray(parsedBody?.tools) ? parsedBody.tools.length : 0
          const hasPlan = Array.isArray(parsedBody?.tools)
            ? parsedBody.tools.some((t) => t?.function?.name === PLAN_TOOL_NAME || t?.name === PLAN_TOOL_NAME)
            : false
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedNoOp reason=${verdict.reason} tools=${toolsCount} hasPlan=${hasPlan}`)
        }
        return downstream(input, init)
      }

      tracker.recordFetchDiag(null, hostPath)
      tracker.recordRewrite(effectiveDirective.forcePlan ? 'forcePlan' : 'anchor')
      const rewrittenInit = {
        ...init,
        body: JSON.stringify(verdict.body),
      }

      const res = await downstream(input, rewrittenInit)
      if (res.status === 400 || res.status === 422) {
        let errSnippet = ''
        try {
          errSnippet = (await res.clone().text()).slice(0, 180)
        } catch { /* noop */ }
        try { await res.body?.cancel?.() } catch { /* noop */ }
        tracker.recordFallback(`HTTP ${res.status} (${verdict.reason}): ${errSnippet}`)
        writeLog(`[fallback] ${verdict.reason} -> HTTP ${res.status}, retrying original body`)
        return downstream(input, init)
      }

      const isOk = typeof res?.status === 'number'
        ? res.status >= 200 && res.status < 300
        : Boolean(res?.ok)
      if (isOk) {
        if (
          verdict.reason === 'openai-force-plan' ||
          verdict.reason === 'anthropic-force-plan' ||
          verdict.reason === 'anthropic-anchor-forced'
        ) {
          tracker.markForcePlanConsumed(store.sessionKey)
        } else if ((verdict.reason === 'openai-anchor' || verdict.reason === 'anthropic-anchor') && effectiveDirective?.anchorStep) {
          tracker.markAnchorApplied(store.sessionKey, effectiveDirective.anchorStep)
        }
      }

      if (tracker.getConfig().debugLog) {
        writeLog(`[rewrite] ${verdict.reason} status=${res.status}`)
      }
      return res
    }

    const entry = { handler: hookFn }
    state.entries.push(entry)
    restoreFetch = () => {
      const idx = state.entries.indexOf(entry)
      if (idx >= 0) state.entries.splice(idx, 1)
      if (state.entries.length === 0 && globalThis.fetch === state.dispatcher) {
        globalThis.fetch = state.downstream
      }
    }
    fetchPatched = true
  }

  function uninstallFetchHook() {
    deactivate?.()
    restoreFetch?.()
    fetchPatched = false
    deactivate = null
    restoreFetch = null
  }

  function mount(hostCtx = ctx) {
    if (mounted) return
    mounted = true

    if (tracker.getConfig().enabled) {
      installFetchHook()
    }
    disposers.push(uninstallFetchHook)

    if (typeof hostCtx?.on === 'function') {
      try {
        const disposeLlm = hostCtx.on('llm/stream', (options, next) => {
          const sessionKey = options?.sessionId ?? options?.conversationId ?? options?.session?.id ?? options?.agentId ?? 'default'
          const directive = tracker.onLlmStep(sessionKey)
          const store = { sessionKey, directive }
          return als.run(store, () => wrapAsyncIterable(als, store, next()))
        })
        if (typeof disposeLlm === 'function') disposers.push(disposeLlm)
      } catch (e) {
        logger?.warn?.(`[plan-and-pace-guard] turbo llm/stream hook failed: ${e?.message}`)
      }
    }

    const registerDiagRoute = (webServer) => {
      if (typeof webServer?.register !== 'function') return null
      const disposeDiag = webServer.register({
        kind: 'exact',
        path: TURBO_DIAG_ROUTE,
        handler: (req, res) => {
          if (!allowLocalTurboReq(hostCtx, req, res)) return
          const method = String(req?.method ?? 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            sendDiagJson(res, 405, { ok: false, error: `method not allowed: ${method}` })
            return
          }
          sendDiagJson(res, 200, { ok: true, ...tracker.getSnapshot() }, { headOnly: method === 'HEAD' })
        },
      })
      return typeof disposeDiag === 'function' ? disposeDiag : null
    }

    if (typeof hostCtx?.inject === 'function') {
      try {
        const disposeInject = hostCtx.inject(['webServer'], (scopedCtx) => {
          try {
            const webServer = readOptionalService(scopedCtx, 'webServer')
            const releaseDiag = registerDiagRoute(webServer)
            if (releaseDiag) {
              if (typeof scopedCtx?.effect === 'function') {
                scopedCtx.effect(() => releaseDiag, 'plan-and-pace-guard: turbo/diag')
              } else {
                disposers.push(releaseDiag)
              }
            }
          } catch (e) {
            logger?.warn?.(`[plan-and-pace-guard] turbo /diag route failed: ${e?.message}`)
          }
        })
        if (typeof disposeInject === 'function') disposers.push(disposeInject)
      } catch (e) {
        logger?.warn?.(`[plan-and-pace-guard] turbo webServer inject failed: ${e?.message}`)
      }
    } else {
      const webServer = readOptionalService(hostCtx, 'webServer')
      try {
        const releaseDiag = registerDiagRoute(webServer)
        if (releaseDiag) disposers.push(releaseDiag)
      } catch (e) {
        logger?.warn?.(`[plan-and-pace-guard] turbo /diag route failed: ${e?.message}`)
      }
    }
  }

  function updateConfig(patch) {
    const updated = tracker.updateConfig(patch)
    if (mounted) {
      if (updated.enabled) installFetchHook()
      else uninstallFetchHook()
    }
    return updated
  }

  function dispose() {
    while (disposers.length > 0) {
      const fn = disposers.pop()
      try { fn() } catch { /* noop */ }
    }
    mounted = false
  }

  return {
    mount,
    updateConfig,
    markPlanSubmitted: (sessionKey) => tracker.markPlanSubmitted(sessionKey),
    getDiag: () => tracker.getSnapshot(),
    dispose,
    tracker,
  }
}
