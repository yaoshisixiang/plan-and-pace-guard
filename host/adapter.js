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

import { probeCaps, createLogger } from './caps.js'
import { resolveConfig } from '../core/config.js'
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
  const config = resolveConfig(rawConfig)
  const toolsets = buildToolsets(config)
  const envNoiseRe = buildEnvNoiseRe(config)
  const store = createStateStore()
  const disposers = []

  const { caps, missing } = probeCaps(ctx)
  const logger = log && typeof log.warn === 'function' ? log : createLogger(ctx)

  const warn = (message) => {
    try { logger.warn(message) } catch { /* noop */ }
  }
  const error = (message) => {
    try {
      if (typeof logger.error === 'function') logger.error(message)
      else logger.warn(message)
    } catch { /* noop */ }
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
        config,
        toolsets,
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
            found = detectDrift({ state, exec, result, config, toolsets, envNoiseRe })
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

  // —— 4. 静态节奏引导 ——
  if (config.guidance) {
    if (caps.systemPromptSection) {
      try {
        push(ctx.systemPrompt.section({
          name: 'plan-and-pace-guard',
          order: config.sectionOrder,
          text: () => renderGuidance(config),
        }), 'systemPrompt.section')
      } catch (e) {
        warn(`[plan-and-pace-guard] section registration failed (name collision or bad order): ${e?.message}`)
      }
    } else {
      warn('[plan-and-pace-guard] systemPrompt.section missing; static guidance disabled')
    }
  }

  return {
    caps,
    missing,
    config,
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
