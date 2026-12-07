/**
 * Host-side Turbo fetch-rewriting runtime for plan-and-pace-guard.
 * Isolates all globalThis.fetch, AsyncLocalStorage, llm/stream, and /turbo/diag HTTP hooks.
 */

import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { detectProtocol, isReadOnlyReviewContext, rewritePayload, PLAN_TOOL_NAME } from '../core/turbo-rewriter.js'
import { createTurboTracker } from '../core/turbo-state.js'
import { readOptionalService } from './caps.js'

export const TURBO_DIAG_ROUTE = '/api/plan-and-pace-guard/turbo/diag'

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

function isWatchedHost(hostPath, whitelistHosts = []) {
  if (!hostPath || !Array.isArray(whitelistHosts)) return false
  const lower = String(hostPath).toLowerCase()
  return whitelistHosts.some((h) => {
    const target = String(h || '').trim().toLowerCase()
    return Boolean(target) && (lower.startsWith(target + '/') || lower === target || lower.includes('.' + target + '/') || lower.includes(target))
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
  let patchedFetch = null

  const logPath = dataDir ? path.join(dataDir, 'turbo.log') : null
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true })
    } catch { /* noop */ }
  }
  let logChain = Promise.resolve()
  const writeLog = (line) => {
    if (!logPath) return
    const entry = `${new Date().toISOString()} ${line}\n`
    logChain = logChain.then(() => fs.promises.appendFile(logPath, entry)).catch(() => {})
  }

  function installFetchHook() {
    if (fetchPatched || typeof globalThis.fetch !== 'function') return
    const downstream = globalThis.fetch
    let active = true
    deactivate = () => { active = false }
    const hookFn = async function turboFetch(input, init) {
      if (!active || !tracker.getConfig().enabled) {
        return downstream.call(this, input, init)
      }
      const urlStr = typeof input === 'string' ? input : input?.url || String(input || '')
      const hostPath = safeHostPath(urlStr)
      const store = als.getStore()
      const watched = Boolean(store) || isWatchedHost(hostPath, tracker.getConfig().whitelistHosts)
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
        return downstream.call(this, input, init)
      }
      if (method !== 'POST') {
        tracker.recordFetchDiag('fetchSkippedNotPost', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedNotPost`)
        }
        return downstream.call(this, input, init)
      }
      const rawBodyStr = decodeBody(init?.body)
      if (rawBodyStr === null) {
        tracker.recordFetchDiag('fetchSkippedBodyType', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedBodyType`)
        }
        return downstream.call(this, input, init)
      }

      const protocol = detectProtocol(urlStr, tracker.getConfig().whitelistHosts)
      if (!protocol) {
        tracker.recordFetchDiag('fetchSkippedHost', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=fetchSkippedHost`)
        }
        return downstream.call(this, input, init)
      }

      let parsedBody
      try {
        parsedBody = JSON.parse(rawBodyStr)
      } catch {
        tracker.recordFetchDiag('fetchSkippedBodyType', hostPath)
        if (watched && tracker.getConfig().debugLog) {
          writeLog(`[diag] host=${hostPath || '?'} hasStore=true method=${method} bodyType=${bodyType} skip=jsonParseError`)
        }
        return downstream.call(this, input, init)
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
        return downstream.call(this, input, init)
      }

      if (verdict.reason === 'openai-force-plan' || verdict.reason === 'anthropic-force-plan') {
        tracker.markForcePlanConsumed(store.sessionKey)
      } else if ((verdict.reason === 'openai-anchor' || verdict.reason === 'anthropic-anchor') && effectiveDirective?.anchorStep) {
        tracker.markAnchorApplied(store.sessionKey, effectiveDirective.anchorStep)
      }

      tracker.recordFetchDiag(null, hostPath)
      tracker.recordRewrite(effectiveDirective.forcePlan ? 'forcePlan' : 'anchor')
      const rewrittenInit = {
        ...init,
        body: JSON.stringify(verdict.body),
      }

      const res = await downstream.call(this, input, rewrittenInit)
      if (res.status === 400) {
        let errSnippet = ''
        try {
          errSnippet = (await res.clone().text()).slice(0, 180)
        } catch { /* noop */ }
        tracker.recordFallback(`HTTP 400 (${verdict.reason}): ${errSnippet}`)
        writeLog(`[fallback] ${verdict.reason} -> HTTP 400, retrying original body`)
        return downstream.call(this, input, init)
      }

      writeLog(`[rewrite] ${verdict.reason} status=${res.status}`)
      return res
    }

    patchedFetch = hookFn
    restoreFetch = () => {
      if (globalThis.fetch === hookFn) {
        globalThis.fetch = downstream
      }
    }
    globalThis.fetch = hookFn
    fetchPatched = true
  }

  function uninstallFetchHook() {
    deactivate?.()
    restoreFetch?.()
    fetchPatched = false
    patchedFetch = null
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
          const sessionKey = options?.sessionId ?? options?.conversationId ?? 'default'
          const directive = tracker.onLlmStep(sessionKey)
          const store = { sessionKey, directive }
          return als.run(store, () => wrapAsyncIterable(als, store, next()))
        })
        if (typeof disposeLlm === 'function') disposers.push(disposeLlm)
      } catch (e) {
        logger?.warn?.(`[plan-and-pace-guard] turbo llm/stream hook failed: ${e?.message}`)
      }
    }

    const webServer = readOptionalService(hostCtx, 'webServer')
    if (typeof webServer?.register === 'function') {
      try {
        const disposeDiag = webServer.register({
          kind: 'exact',
          path: TURBO_DIAG_ROUTE,
          handler: (_req, res) => {
            const payload = JSON.stringify({ ok: true, ...tracker.getSnapshot() })
            if (typeof res?.status === 'function') res.status(200)
            else if (res) res.statusCode = 200
            res?.setHeader?.('content-type', 'application/json; charset=utf-8')
            res?.setHeader?.('cache-control', 'no-store')
            res?.end?.(payload)
          },
        })
        if (typeof disposeDiag === 'function') disposers.push(disposeDiag)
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
