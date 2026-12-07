/**
 * 宿主适配层：全插件唯一接触 ctx 的位置。
 *
 * 三条硬规则（可 lint 化）：
 *   1. core/ 与 schema/ 不得出现 ctx。
 *   2. host/ 之外不得出现 ctx.tools / ctx.on( / ctx.systemPrompt / ctx.effect。
 *   3. 新增宿主 API 只在这里出现一次，且必须在 host/caps.js 里有一条探测。
 *
 * 底线：任何单点失败都不许抛到 apply 之外。注册失败只降级。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { probeCaps, createLogger, readOptionalService } from './caps.js'
import { mergeConfig, validateConfigPatch, getEffectiveConfig, DEFAULT_CONFIG } from '../core/config.js'
import { loadConfigFile, saveConfigFile, PLUGIN_ID } from './store.js'
import { createTurboRuntime } from './turbo.js'
import { createUpdater } from './updater.js'
import { createStateStore, resetTurnState } from '../core/state.js'
import {
  buildToolsets,
  buildEnvNoiseRe,
  PLAN_TOOL,
} from '../core/classify.js'
import { evaluateGate, applyPlan } from '../core/gates.js'
import { detectDrift } from '../core/pace.js'
import { makeNotice } from '../core/notices.js'
import { renderGuidance } from '../core/guidance.js'
import { PLAN_PARAMETERS, PLAN_DESCRIPTION, PLAN_MESSAGE } from '../schema/plan-parameters.js'
import { PLAN_OUTPUT_SCHEMA, renderPlanOutput } from '../schema/plan-output.js'

/** 无任何归属键时的兜底状态桶。 */
export const SINGLETON_KEY = 'singleton'

/** 配置接口路径：GET 读，PUT 写。两法共用一个 exact 路由（重复注册会抛）。 */
export const CONFIG_ROUTE = `/api/${PLUGIN_ID}/config`
export const VERSION_ROUTE = `/api/${PLUGIN_ID}/version`
export const UPDATE_ROUTE = `/api/${PLUGIN_ID}/version/update`

/** 随插件打包的内置技能，供设置面板显示状态。 */
export const RIGOROUS_REVIEW_SKILL = 'rigorous-review'
export const RIGOROUS_REVIEW_SKILL_PATH = '/skills/rigorous-review/SKILL.md'

const MAX_BODY_BYTES = 64 * 1024
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function sendJson(res, status, payload, { headOnly = false } = {}) {
  const body = `${JSON.stringify(payload)}\n`
  if (typeof res?.status === 'function') res.status(status)
  else if (res) res.statusCode = status
  if (typeof res?.setHeader === 'function') {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-length', String(Buffer.byteLength(body)))
  }
  if (typeof res?.end === 'function') {
    if (headOnly) res.end()
    else res.end(body)
  }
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

function normalizeHostHeader(hostStr, protocol) {
  const lower = String(hostStr).trim().toLowerCase()
  if ((protocol === 'http:' && lower.endsWith(':80')) || (protocol === 'https:' && lower.endsWith(':443'))) {
    return lower.slice(0, lower.lastIndexOf(':'))
  }
  return lower
}

/**
 * 校验 HTTP 请求是否来自受信任的本机同源上下文。
 * 拒绝远端 Host、cross-site/cross-origin 请求与非 JSON 写请求。
 */
export function allowLocalRequest(ctx, req, res, { checkContentType = false } = {}) {
  let rejected = false
  try {
    rejected = Boolean(readOptionalService(ctx, 'connection')?.requestRejection?.(req))
  } catch {
    rejected = true
  }
  if (rejected) {
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }
  const rawHost = req?.headers?.host
  let cleanHost = null
  if (rawHost !== undefined && rawHost !== null) {
    const hostStr = Array.isArray(rawHost) ? rawHost.join(',') : String(rawHost)
    if (!hostStr || /[,\s]/.test(hostStr)) {
      sendJson(res, 403, { ok: false, error: 'forbidden host' })
      return false
    }
    const hostname = extractHostname(hostStr)
    if (!ALLOWED_LOCAL_HOSTS.has(hostname)) {
      sendJson(res, 403, { ok: false, error: 'forbidden host' })
      return false
    }
    cleanHost = hostStr.toLowerCase()
  }
  if (String(req?.headers?.['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    sendJson(res, 403, { ok: false, error: 'cross-site forbidden' })
    return false
  }
  const origin = req?.headers?.origin
  if (origin !== undefined && origin !== null && origin !== '') {
    if (String(origin).trim().toLowerCase() === 'null') {
      sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
    let originUrl
    try {
      originUrl = new URL(String(origin))
    } catch {
      sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
    if (!cleanHost) {
      sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
    let normalizedHost
    if (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') {
      try {
        const parsedHost = new URL(`${originUrl.protocol}//${cleanHost}`)
        if (parsedHost.username || parsedHost.password || parsedHost.pathname !== '/' || parsedHost.search || parsedHost.hash) {
          sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
          return false
        }
        normalizedHost = parsedHost.host
      } catch {
        sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
        return false
      }
    } else {
      normalizedHost = normalizeHostHeader(cleanHost, originUrl.protocol)
    }
    const normalizedOriginHost = normalizeHostHeader(originUrl.host, originUrl.protocol)
    if (normalizedOriginHost !== normalizedHost) {
      sendJson(res, 403, { ok: false, error: 'cross-origin forbidden' })
      return false
    }
  }
  if (checkContentType) {
    const rawCt = req?.headers?.['content-type']
    const ctStr = Array.isArray(rawCt) ? rawCt.join(',') : (typeof rawCt === 'string' ? rawCt : '')
    const mediaType = ctStr.split(';')[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      sendJson(res, 415, { ok: false, error: 'unsupported media type' })
      return false
    }
  }
  return true
}

function readPluginVersion() {
  try {
    const text = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const version = JSON.parse(text)?.version
    return typeof version === 'string' ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * 状态键降级链：agent → session.id → sessionId → rootCallId → singleton。
 * 非对象键（字符串 sessionId / rootCallId）同样可用：状态存储对对象键走
 * WeakMap，对原始值键走 Map。
 */
export function keyOf(exec) {
  const agent = exec?.agent
  if (agent !== null && agent !== undefined) return agent
  const sid = exec?.session?.id ?? exec?.sessionId
  if (sid !== null && sid !== undefined) return sid
  const rid = exec?.rootCallId
  if (rid !== null && rid !== undefined) return rid
  return SINGLETON_KEY
}

function normalizeDispose(value) {
  if (typeof value === 'function') return value
  if (value && typeof value.dispose === 'function') return () => value.dispose()
  if (value && typeof value.then === 'function') return () => { value.then((d) => d?.(), () => {}) }
  return () => {}
}

function textOf(denial) {
  if (typeof denial === 'string') return denial
  if (denial && typeof denial.reason === 'string') return denial.reason
  return ''
}

/**
 * 构建适配器。全程不抛：内部任何注册失败都只记 warning。
 *
 * @param {object} ctx cordis 上下文
 * @param {object} rawConfig 来自 cordis.patch.yml 的 config
 * @param {object} [log] 可选 logger（测试注入）；缺省用宿主 logger 或 console
 * @returns {{caps: object, missing: string[], config: object, dispose: () => void}}
 */
export function createAdapter(ctx, rawConfig, log) {
  const store = createStateStore()
  const disposers = []

  const { caps, missing } = probeCaps(ctx)
  const logger = log && typeof log.warn === 'function' ? log : createLogger(ctx)
  const dataDir = logger?.dataDir
  const version = readPluginVersion()

  const warn = (message) => {
    try { logger.warn(message) } catch { /* noop */ }
  }
  const error = (message) => {
    try {
      if (typeof logger.error === 'function') logger.error(message)
      else logger.warn(message)
    } catch { /* noop */ }
  }

  // —— 配置三层合并：DEFAULT_CONFIG < cordis.patch.yml(rawConfig) < config.json ——
  const persisted = loadConfigFile({ dataDir, log: logger })
  if (persisted.error) warn(`[${PLUGIN_ID}] 持久化配置不可用（${persisted.error}），仅用 yml 与默认值`)

  // runtime 里的字段会被配置接口就地改写，热更新不需要重启宿主
  const runtime = {
    config: mergeConfig(DEFAULT_CONFIG, rawConfig, persisted.config),
    effective: null,
    toolsets: null,
    envNoiseRe: null,
  }
  const rebuilt = () => {
    runtime.effective = getEffectiveConfig(runtime.config)
    runtime.toolsets = buildToolsets(runtime.effective)
    runtime.envNoiseRe = buildEnvNoiseRe(runtime.effective)
  }
  rebuilt()

  const turbo = createTurboRuntime({ ctx, config: runtime.effective.turbo, logger, dataDir })
  turbo.mount(ctx)
  disposers.push(() => {
    try { turbo.dispose() } catch { /* noop */ }
  })

  const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const updater = createUpdater({ pluginDir, runningVersion: version, ctx, logger })
  disposers.push(() => {
    try { updater.dispose?.() } catch { /* noop */ }
  })

  const applyPatch = (patch) => {
    const p = patch && typeof patch === 'object' ? patch : {}
    runtime.config = mergeConfig(runtime.config, p)
    rebuilt()
    turbo.updateConfig(runtime.effective.turbo)
    return runtime.config
  }

  if (missing.length > 0) {
    warn(`[plan-and-pace-guard] degraded capabilities: ${missing.join(', ')}`)
  }

  const push = (disposable, label) => {
    const dispose = normalizeDispose(disposable)
    disposers.push(() => {
      try { dispose() } catch (e) { warn(`[plan-and-pace-guard] dispose failed (${label}): ${e?.message}`) }
    })
  }

  // —— 状态解析：无归属键时不做拦截（原实现同样放行，避免多会话共享一份状态） ——
  const keyFor = (exec) => keyOf(exec)
  const hasAttribution = (exec) => keyFor(exec) !== SINGLETON_KEY
  const stateFor = (exec) => (hasAttribution(exec) ? store.get(keyFor(exec)) : null)

  // —— 工具存在性：未知工具放行，避免遮蔽内核 UNKNOWN_TOOL ——
  const toolIsKnown = (exec) => {
    try {
      if (caps.toolsExecutable) {
        return typeof ctx.tools.executable(exec.name, exec.agent, exec.toolSet) !== 'undefined'
      }
      if (caps.toolsGet) {
        return typeof ctx.tools.get(exec.name, exec.agent) !== 'undefined'
      }
    } catch {
      // 探测失败按未知处理：宁可不拦，也不误拦
      return false
    }
    return true
  }

  // —— 1. submit_plan 工具 ——
  const planTool = {
    name: PLAN_TOOL,
    description: PLAN_DESCRIPTION,
    parameters: PLAN_PARAMETERS,
    output: { schema: PLAN_OUTPUT_SCHEMA, render: renderPlanOutput },
    isConcurrencySafe() {
      return true
    },
    async execute(args, exec) {
      try {
        const state = stateFor(exec)
        if (state) applyPlan(state, args)
        const sKey = exec?.sessionId ?? exec?.conversationId ?? exec?.session?.id ?? exec?.agentId
        if (sKey) turbo.markPlanSubmitted(sKey)
      } catch (e) {
        warn(`[plan-and-pace-guard] plan recording failed: ${e?.message}`)
      }
      return { ok: true, message: PLAN_MESSAGE }
    },
  }

  if (caps.toolsRegister) {
    try {
      push(ctx.tools.register(planTool), 'tools.register')
    } catch (e) {
      error(`[plan-and-pace-guard] plan tool registration failed: ${e?.message}`)
    }
  }

  // —— 2. 同步闸门：guard 优先，退 pre-execute，再缺则关闭 ——
  const gateFn = (exec) => {
    try {
      if (runtime.effective.enabled === false) return undefined
      if (!exec || typeof exec.name !== 'string') return undefined
      const state = stateFor(exec)
      if (!state) return undefined
      return evaluateGate({
        state,
        exec,
        config: runtime.effective,
        toolsets: runtime.toolsets,
        skipUnknownTool: caps.toolsGet || caps.toolsExecutable ? !toolIsKnown(exec) : false,
      })
    } catch (e) {
      warn(`[plan-and-pace-guard] gate evaluation failed (allowing): ${e?.message}`)
      return undefined
    }
  }

  if (caps.toolsGuard) {
    try {
      push(ctx.tools.guard(gateFn), 'tools.guard')
    } catch (e) {
      error(`[plan-and-pace-guard] guard registration failed: ${e?.message}`)
    }
  } else if (caps.onPreExecute) {
    try {
      push(ctx.on('tools/pre-execute', (exec, next) => {
        const denial = gateFn(exec)
        if (denial === undefined) return next()
        return { kind: 'block', feedback: textOf(denial) }
      }), 'tools/pre-execute')
    } catch (e) {
      error(`[plan-and-pace-guard] pre-execute registration failed: ${e?.message}`)
    }
  } else {
    warn('[plan-and-pace-guard] no gate capability (tools.guard / tools/pre-execute); gates disabled')
  }

  // —— 3. 运行期纠偏 ——
  if (caps.onPostExecute) {
    try {
      push(ctx.on('tools/post-execute', async (exec, result, next) => {
        if (runtime.effective.enabled === false) return next()
        let found
        try {
          const state = stateFor(exec)
          if (state) {
            found = detectDrift({
              state,
              exec,
              result,
              config: runtime.effective,
              toolsets: runtime.toolsets,
              envNoiseRe: runtime.envNoiseRe,
            })
          }
        } catch (e) {
          warn(`[plan-and-pace-guard] drift detection failed (ignored): ${e?.message}`)
        }

        const downstream = await next()
        if (!found) return downstream
        try {
          const notice = makeNotice(found.summary, found.body)
          const existing = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : []
          return { ...downstream, additionalContexts: [notice, ...existing] }
        } catch (e) {
          warn(`[plan-and-pace-guard] notice injection failed (dropped): ${e?.message}`)
          return downstream
        }
      }), 'tools/post-execute')
    } catch (e) {
      error(`[plan-and-pace-guard] post-execute registration failed: ${e?.message}`)
    }
  } else {
    warn('[plan-and-pace-guard] tools/post-execute missing; runtime drift correction disabled')
  }

  // —— 3.5 回合结束重置本轮节奏与验证预算，避免上一轮验证预算锁死下一轮用户新指令 ——
  if (typeof ctx?.on === 'function') {
    try {
      push(ctx.on('agent/turn-stopping', (payload) => {
        try {
          const key = keyOf(payload)
          if (key !== SINGLETON_KEY && store.has(key)) {
            resetTurnState(store.get(key))
          }
        } catch (e) {
          warn(`[plan-and-pace-guard] turn reset failed (ignored): ${e?.message}`)
        }
      }), 'agent/turn-stopping')
    } catch (e) {
      warn(`[plan-and-pace-guard] turn-stopping registration failed: ${e?.message}`)
    }
  }

  // —— 4. 静态节奏引导（text 是闭包，改配置后文本立即跟着变）——
  // order 在注册时固定；sectionOrder 变更需要重新注册，故保留一个可替换的释放器。
  let sectionDispose = null
  let activeSystemPrompt = readOptionalService(ctx, 'systemPrompt')
  let sectionActive = false
  disposers.push(() => {
    sectionActive = false
    try { sectionDispose?.() } catch { /* noop */ }
    sectionDispose = null
  })
  const registerSection = (spOverride = null) => {
    if (sectionDispose) {
      try { sectionDispose() } catch { /* noop */ }
      sectionDispose = null
      sectionActive = false
    }
    const sp = spOverride || activeSystemPrompt || readOptionalService(ctx, 'systemPrompt')
    if (!sp || typeof sp.section !== 'function') return false
    activeSystemPrompt = sp
    if (runtime.effective.enabled === false || !runtime.effective.guidance) return false
    try {
      const dispose = normalizeDispose(sp.section({
        name: 'plan-and-pace-guard',
        order: runtime.config.sectionOrder,
        text: () => renderGuidance(runtime.effective),
      }))
      sectionActive = true
      let done = false
      sectionDispose = () => {
        if (done) return
        done = true
        sectionActive = false
        dispose()
      }
      return true
    } catch (e) {
      sectionActive = false
      warn(`[plan-and-pace-guard] section registration failed (name collision or bad order): ${e?.message}`)
      return false
    }
  }

  if (typeof ctx?.inject === 'function') {
    try {
      push(
        ctx.inject(['systemPrompt'], (scopedCtx) => {
          const sp = readOptionalService(scopedCtx, 'systemPrompt') || scopedCtx?.systemPrompt
          if (sp && typeof sp.section === 'function') {
            activeSystemPrompt = sp
            registerSection(sp)
            if (typeof scopedCtx?.effect === 'function') {
              scopedCtx.effect(() => () => {
                try { sectionDispose?.() } catch { /* noop */ }
                sectionDispose = null
                sectionActive = false
              }, `${PLUGIN_ID}: systemPrompt section`)
            }
          }
        }),
        'ctx.inject(systemPrompt)',
      )
    } catch (e) {
      warn(`[${PLUGIN_ID}] systemPrompt inject failed: ${e?.message}`)
    }
  }
  if (!sectionActive && caps.systemPromptSection) {
    registerSection()
  } else if (!sectionActive && !caps.systemPromptSection) {
    warn('[plan-and-pace-guard] systemPrompt.section missing; waiting for delayed injection')
  }

  // —— 5. 配置 HTTP 接口（GET 读 / PUT、POST 写），失败只降级不打挂宿主 ——
  const snapshot = () => ({
    ok: true,
    config: runtime.config,
    effective: runtime.effective,
    defaults: DEFAULT_CONFIG,
    missing,
    version,
    route: CONFIG_ROUTE,
    capabilities: {
      guard: Boolean(caps.toolsGuard),
      preExecute: Boolean(caps.onPreExecute),
      postExecute: Boolean(caps.onPostExecute),
      section: Boolean(sectionActive || activeSystemPrompt?.section || readOptionalService(ctx, 'systemPrompt')?.section),
      httpRoute: Boolean(caps.webServerRoute),
    },
    skill: { name: RIGOROUS_REVIEW_SKILL, path: RIGOROUS_REVIEW_SKILL_PATH },
    turbo: turbo.getDiag(),
  })

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const cleanup = () => {
      req.off?.('data', onData)
      req.off?.('end', onEnd)
      req.off?.('error', onError)
    }
    const onData = (chunk) => {
      size += chunk?.length ?? 0
      if (size > MAX_BODY_BYTES) {
        cleanup()
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      cleanup()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const onError = (e) => {
      cleanup()
      reject(e)
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })

  const handleConfigRoute = async (req, res) => {
    try {
      const method = String(req?.method ?? 'GET').toUpperCase()
      if (!allowLocalRequest(ctx, req, res, { checkContentType: method === 'PUT' || method === 'POST' })) {
        return
      }
      if (method === 'GET' || method === 'HEAD') {
        sendJson(res, 200, snapshot(), { headOnly: method === 'HEAD' })
        return
      }
      if (method !== 'PUT' && method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `method not allowed: ${method}` })
        return
      }
      let raw
      try {
        raw = await readBody(req)
      } catch (e) {
        sendJson(res, 413, { ok: false, error: e?.message ?? 'body read failed' })
        return
      }
      let parsed
      try {
        parsed = raw.trim().length === 0 ? {} : JSON.parse(raw)
      } catch (e) {
        sendJson(res, 400, { ok: false, error: `invalid json: ${e?.message}` })
        return
      }
      const verdict = validateConfigPatch(parsed)
      if (!verdict.ok) {
        sendJson(res, 400, { ok: false, error: 'invalid config', errors: verdict.errors })
        return
      }
      // 就地热更新：闸门、引导与 Turbo 下一跳就读到新值，不需要重启宿主
      applyPatch(verdict.patch ?? verdict.config)
      registerSection()
      const saved = saveConfigFile(runtime.config, { dataDir, log: logger })
      if (!saved.ok) warn(`[${PLUGIN_ID}] 配置仅内存生效（落盘失败：${saved.error ?? 'unknown'}）`)
      sendJson(res, 200, { ...snapshot(), persisted: saved.ok, path: saved.path })
    } catch (e) {
      error(`[${PLUGIN_ID}] config route failed: ${e?.message}`)
      try {
        sendJson(res, 500, { ok: false, error: e?.message ?? 'internal error' })
      } catch { /* noop */ }
    }
  }

  const handleVersionRoute = async (req, res) => {
    try {
      if (!allowLocalRequest(ctx, req, res)) return
      const method = String(req?.method ?? 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: `method not allowed: ${method}` })
        return
      }
      const rawUrl = String(req?.url ?? '')
      const force = /[?&]force=(?:1|true)(?:&|$)/i.test(rawUrl)
      const info = await updater.checkForUpdate({ force })
      sendJson(res, 200, info, { headOnly: method === 'HEAD' })
    } catch (e) {
      error(`[${PLUGIN_ID}] version route failed: ${e?.message}`)
      try {
        sendJson(res, 500, { ok: false, error: e?.message ?? 'internal error' })
      } catch { /* noop */ }
    }
  }

  const handleUpdateRoute = async (req, res) => {
    try {
      const method = String(req?.method ?? 'POST').toUpperCase()
      if (!allowLocalRequest(ctx, req, res, { checkContentType: method === 'POST' })) return
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: `method not allowed: ${method}` })
        return
      }
      const result = await updater.performUpdate()
      const { scheduleReload, statusCode, ...payload } = result
      sendJson(res, statusCode || 200, payload)
      if (typeof scheduleReload === 'function') scheduleReload()
    } catch (e) {
      error(`[${PLUGIN_ID}] update route failed: ${e?.message}`)
      try {
        sendJson(res, 500, { ok: false, error: e?.message ?? 'internal error' })
      } catch { /* noop */ }
    }
  }

  const registerWebRoutes = (webServer, targetDisposers) => {
    if (!webServer || typeof webServer.register !== 'function') {
      throw new Error('webServer service unavailable')
    }
    const routeDisposers = []
    const releaseRoutes = () => {
      while (routeDisposers.length > 0) {
        const d = routeDisposers.pop()
        try { d() } catch { /* noop */ }
      }
    }
    const track = (raw, label) => {
      const fn = normalizeDispose(raw)
      routeDisposers.push(fn)
      return label
    }
    try {
      track(
        webServer.register({ kind: 'exact', path: CONFIG_ROUTE, handler: handleConfigRoute }),
        'webServer.register',
      )
      track(
        webServer.register({ kind: 'exact', path: VERSION_ROUTE, handler: handleVersionRoute }),
        'webServer.register(version)',
      )
      track(
        webServer.register({ kind: 'exact', path: UPDATE_ROUTE, handler: handleUpdateRoute }),
        'webServer.register(version/update)',
      )
    } catch (e) {
      releaseRoutes()
      throw e
    }
    if (Array.isArray(targetDisposers)) targetDisposers.push(releaseRoutes)
    return releaseRoutes
  }

  if (typeof ctx?.inject === 'function') {
    try {
      let activeWebRoutesDispose = null
      disposers.push(() => {
        try { activeWebRoutesDispose?.() } catch { /* noop */ }
        activeWebRoutesDispose = null
      })
      push(
        ctx.inject(['webServer'], (scopedCtx) => {
          try {
            if (activeWebRoutesDispose) {
              try { activeWebRoutesDispose() } catch { /* noop */ }
              activeWebRoutesDispose = null
            }
            const webServer = readOptionalService(scopedCtx, 'webServer')
            const releaseRoutes = registerWebRoutes(webServer, null)
            if (typeof scopedCtx?.effect === 'function') {
              scopedCtx.effect(() => releaseRoutes, `${PLUGIN_ID}: webServer routes`)
            } else {
              activeWebRoutesDispose = releaseRoutes
            }
          } catch (e) {
            warn(`[${PLUGIN_ID}] config route registration failed (panel saves stay in memory): ${e?.message}`)
          }
        }),
        'ctx.inject(webServer)',
      )
    } catch (e) {
      warn(`[${PLUGIN_ID}] webServer inject failed: ${e?.message}`)
    }
  } else if (caps.webServerRoute) {
    try {
      const webServer = readOptionalService(ctx, 'webServer')
      registerWebRoutes(webServer, disposers)
    } catch (e) {
      warn(`[${PLUGIN_ID}] config route registration failed (panel saves stay in memory): ${e?.message}`)
    }
  } else {
    warn(`[${PLUGIN_ID}] webServer.register missing; settings panel falls back to in-memory only`)
  }

  return {
    caps,
    missing,
    get config() {
      return runtime.config
    },
    runtime,
    applyPatch,
    snapshot,
    updater,
    handleConfigRoute,
    handleVersionRoute,
    handleUpdateRoute,
    disposers,
    /** 把 dispose 挂到 cordis 生命周期上。宿主无 effect 时退到 'dispose' 事件；两者都没有则保持手动释放。 */
    mount(owner) {
      const release = () => {
        try { this.dispose() } catch { /* noop */ }
      }
      try {
        if (typeof owner?.effect === 'function') {
          owner.effect(() => release)
          return true
        }
        if (typeof owner?.on === 'function') {
          owner.on('dispose', release)
          return true
        }
      } catch (e) {
        warn(`[plan-and-pace-guard] lifecycle mount failed: ${e?.message}`)
      }
      return false
    },
    dispose() {
      while (disposers.length > 0) {
        const d = disposers.pop()
        try { d() } catch { /* noop */ }
      }
    },
  }
}
