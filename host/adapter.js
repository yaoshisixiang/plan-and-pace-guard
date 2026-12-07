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

import { probeCaps, createLogger, readOptionalService } from './caps.js'
import { mergeConfig, validateConfigPatch, DEFAULT_CONFIG } from '../core/config.js'
import { loadConfigFile, saveConfigFile, PLUGIN_ID } from './store.js'
import { createTurboRuntime } from './turbo.js'
import { createStateStore } from '../core/state.js'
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

/** 随插件打包的内置技能，供设置面板显示状态。 */
export const RIGOROUS_REVIEW_SKILL = 'rigorous-review'
export const RIGOROUS_REVIEW_SKILL_PATH = '/skills/rigorous-review/SKILL.md'

const MAX_BODY_BYTES = 64 * 1024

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

  // runtime 里的三个字段会被配置接口就地改写，热更新不需要重启宿主
  const runtime = {
    config: mergeConfig(DEFAULT_CONFIG, rawConfig, persisted.config),
    toolsets: null,
    envNoiseRe: null,
  }
  const rebuilt = () => {
    runtime.toolsets = buildToolsets(runtime.config)
    runtime.envNoiseRe = buildEnvNoiseRe(runtime.config)
  }
  rebuilt()

  const turbo = createTurboRuntime({ ctx, config: runtime.config.turbo, logger, dataDir })
  turbo.mount(ctx)
  disposers.push(() => {
    try { turbo.dispose() } catch { /* noop */ }
  })

  const applyPatch = (patch) => {
    runtime.config = mergeConfig(DEFAULT_CONFIG, rawConfig, persisted.config, patch)
    rebuilt()
    turbo.updateConfig(runtime.config.turbo)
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
      if (!exec || typeof exec.name !== 'string') return undefined
      const state = stateFor(exec)
      if (!state) return undefined
      return evaluateGate({
        state,
        exec,
        config: runtime.config,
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
        let found
        try {
          const state = stateFor(exec)
          if (state) {
            found = detectDrift({
              state,
              exec,
              result,
              config: runtime.config,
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

  // —— 4. 静态节奏引导（text 是闭包，改配置后文本立即跟着变）——
  // order 在注册时固定；sectionOrder 变更需要重新注册，故保留一个可替换的释放器。
  let sectionDispose = null
  const registerSection = () => {
    if (sectionDispose) {
      try { sectionDispose() } catch { /* noop */ }
      sectionDispose = null
    }
    if (!caps.systemPromptSection || !runtime.config.guidance) return
    try {
      const dispose = normalizeDispose(ctx.systemPrompt.section({
        name: 'plan-and-pace-guard',
        order: runtime.config.sectionOrder,
        text: () => renderGuidance(runtime.config),
      }))
      let done = false
      sectionDispose = () => {
        if (done) return
        done = true
        dispose()
      }
      disposers.push(() => {
        try { sectionDispose?.() } catch { /* noop */ }
      })
    } catch (e) {
      warn(`[plan-and-pace-guard] section registration failed (name collision or bad order): ${e?.message}`)
    }
  }

  if (caps.systemPromptSection) registerSection()
  else warn('[plan-and-pace-guard] systemPrompt.section missing; static guidance disabled')

  // —— 5. 配置 HTTP 接口（GET 读 / PUT、POST 写），失败只降级不打挂宿主 ——
  const snapshot = () => ({
    ok: true,
    config: runtime.config,
    defaults: DEFAULT_CONFIG,
    missing,
    version,
    route: CONFIG_ROUTE,
    capabilities: {
      guard: Boolean(caps.toolsGuard),
      preExecute: Boolean(caps.onPreExecute),
      postExecute: Boolean(caps.onPostExecute),
      section: Boolean(caps.systemPromptSection),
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

  const sendJson = (res, status, payload) => {
    const body = `${JSON.stringify(payload)}\n`
    if (typeof res?.status === 'function') res.status(status)
    else if (res) res.statusCode = status
    if (typeof res?.setHeader === 'function') {
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
    }
    if (typeof res?.end === 'function') res.end(body)
  }

  const handleConfigRoute = async (req, res) => {
    try {
      const method = String(req?.method ?? 'GET').toUpperCase()
      if (method === 'GET' || method === 'HEAD') {
        sendJson(res, 200, snapshot())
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
      // 就地热更新：闸门与漂移检测下一跳就读到新值，不需要重启宿主
      applyPatch(verdict.config)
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

  if (caps.webServerRoute) {
    try {
      const webServer = readOptionalService(ctx, 'webServer')
      if (!webServer || typeof webServer.register !== 'function') throw new Error('webServer service unavailable')
      push(
        webServer.register({ kind: 'exact', path: CONFIG_ROUTE, handler: handleConfigRoute }),
        'webServer.register',
      )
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
    handleConfigRoute,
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
