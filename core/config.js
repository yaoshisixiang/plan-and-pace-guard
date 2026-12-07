/**
 * 配置归一化：所有字段都有默认值，未知字段忽略。
 * 纯函数，不接触宿主，也不碰 ctx / fs —— 只做数据形状。
 */

const DEFAULTS = {
  guidance: true,
  sectionOrder: 95,
  maxScriptWrites: 4,
  microReadWindow: 2500,
  microReadTimes: 3,
  cmdFailureTimes: 2,
  cooldownSteps: 3,
  gates: { a: true, b: true, c: true },
  toolsets: { extraMutate: [], extraShell: [], extraReadonly: [] },
  envNoisePatterns: [],
  turbo: {
    enabled: true,
    forcePlanMode: 'after-read',
    forcePlanAfterSteps: 1,
    forcePlanEffort: 'low',
    periodicAnchorEveryN: 6,
    reviewAnchorEveryN: 4,
    whitelistHosts: ['api.commandcode.ai', 'api.deepseek.com'],
    debugLog: false,
  },
}

/**
 * 数值字段的合法区间。前端面板直接读这个表来渲染范围提示，
 * 服务端写入口也用它拒绝越界值，两边不会各写一份。
 */
export const CONFIG_LIMITS = {
  sectionOrder: { min: 0, max: 1000, step: 1, integer: true },
  maxScriptWrites: { min: 1, max: 50, step: 1, integer: true },
  microReadWindow: { min: 200, max: 20000, step: 100, integer: true },
  microReadTimes: { min: 2, max: 20, step: 1, integer: true },
  cmdFailureTimes: { min: 2, max: 20, step: 1, integer: true },
  cooldownSteps: { min: 1, max: 50, step: 1, integer: true },
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function strList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0) : []
}

export function resolveConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const gates = cfg.gates && typeof cfg.gates === 'object' ? cfg.gates : {}
  const ts = cfg.toolsets && typeof cfg.toolsets === 'object' ? cfg.toolsets : {}
  const turbo = cfg.turbo && typeof cfg.turbo === 'object' ? cfg.turbo : {}
  const turboMode = turbo.forcePlanMode === 'after-read' || turbo.forcePlanMode === 'first-step' || turbo.forcePlanMode === 'off'
    ? turbo.forcePlanMode
    : DEFAULTS.turbo.forcePlanMode
  const turboEffort = turbo.forcePlanEffort === 'keep' || turbo.forcePlanEffort === 'low'
    ? turbo.forcePlanEffort
    : DEFAULTS.turbo.forcePlanEffort
  const turboHosts = strList(turbo.whitelistHosts)
  return {
    guidance: bool(cfg.guidance, DEFAULTS.guidance),
    sectionOrder: num(cfg.sectionOrder, DEFAULTS.sectionOrder),
    maxScriptWrites: num(cfg.maxScriptWrites, DEFAULTS.maxScriptWrites),
    microReadWindow: num(cfg.microReadWindow, DEFAULTS.microReadWindow),
    microReadTimes: num(cfg.microReadTimes, DEFAULTS.microReadTimes),
    cmdFailureTimes: num(cfg.cmdFailureTimes, DEFAULTS.cmdFailureTimes),
    cooldownSteps: num(cfg.cooldownSteps, DEFAULTS.cooldownSteps),
    gates: {
      a: bool(gates.a, DEFAULTS.gates.a),
      b: bool(gates.b, DEFAULTS.gates.b),
      c: bool(gates.c, DEFAULTS.gates.c),
    },
    toolsets: {
      extraMutate: strList(ts.extraMutate),
      extraShell: strList(ts.extraShell),
      extraReadonly: strList(ts.extraReadonly),
    },
    envNoisePatterns: strList(cfg.envNoisePatterns),
    turbo: {
      enabled: bool(turbo.enabled, DEFAULTS.turbo.enabled),
      forcePlanMode: turboMode,
      forcePlanAfterSteps: Math.max(0, Math.floor(num(turbo.forcePlanAfterSteps, DEFAULTS.turbo.forcePlanAfterSteps))),
      forcePlanEffort: turboEffort,
      periodicAnchorEveryN: Math.max(0, Math.floor(num(turbo.periodicAnchorEveryN, DEFAULTS.turbo.periodicAnchorEveryN))),
      reviewAnchorEveryN: Math.max(0, Math.floor(num(turbo.reviewAnchorEveryN, DEFAULTS.turbo.reviewAnchorEveryN))),
      whitelistHosts: turboHosts.length > 0 ? turboHosts : [...DEFAULTS.turbo.whitelistHosts],
      debugLog: bool(turbo.debugLog, DEFAULTS.turbo.debugLog),
    },
  }
}

/** 只合并已知键，其余丢弃；嵌套的 gates / toolsets 逐键合并。 */
function shallowMerge(base, patch) {
  const out = { ...base }
  if (!patch || typeof patch !== 'object') return out
  for (const key of Object.keys(DEFAULTS)) {
    if (key === 'gates' || key === 'toolsets' || key === 'turbo') continue
    if (patch[key] !== undefined) out[key] = patch[key]
  }
  if (patch.gates && typeof patch.gates === 'object') {
    out.gates = { ...base.gates, ...patch.gates }
  }
  if (patch.toolsets && typeof patch.toolsets === 'object') {
    out.toolsets = { ...base.toolsets, ...patch.toolsets }
  }
  if (patch.turbo && typeof patch.turbo === 'object') {
    out.turbo = { ...base.turbo, ...patch.turbo }
  }
  return out
}

/**
 * 按优先级合并配置层：后面的层覆盖前面的层。
 * 约定顺序为 `DEFAULT_CONFIG < cordis.patch.yml < config.json < 面板提交值`。
 *
 * @param {...(object|undefined|null)} layers
 * @returns {object} 归一化后的完整配置
 */
export function mergeConfig(...layers) {
  let merged = {
    ...DEFAULTS,
    gates: { ...DEFAULTS.gates },
    toolsets: { ...DEFAULTS.toolsets },
    turbo: { ...DEFAULTS.turbo, whitelistHosts: [...DEFAULTS.turbo.whitelistHosts] },
  }
  for (const layer of layers) merged = shallowMerge(merged, layer)
  return resolveConfig(merged)
}

/**
 * 校验一份来自面板的配置补丁：类型对、数值在区间内、正则能编译。
 *
 * 返回 `{ ok, config, errors }`：errors 非空时 `ok:false`，但 `config` 仍是
 * 合法部分归一化后的结果，调用方可据此决定「拒绝整份」还是「按合法部分落地」。
 */
export function validateConfigPatch(raw) {
  const errors = []
  const patch = raw && typeof raw === 'object' ? raw : {}
  const cleaned = {}

  if (patch.guidance !== undefined) {
    if (typeof patch.guidance !== 'boolean') errors.push('guidance 必须是布尔值')
    else cleaned.guidance = patch.guidance
  }

  for (const [key, limit] of Object.entries(CONFIG_LIMITS)) {
    const value = patch[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${key} 必须是有限数字`)
      continue
    }
    if (limit.integer && !Number.isInteger(value)) {
      errors.push(`${key} 必须是整数`)
      continue
    }
    if (value < limit.min || value > limit.max) {
      errors.push(`${key} 需在 ${limit.min}–${limit.max} 之间`)
      continue
    }
    cleaned[key] = value
  }

  if (patch.gates !== undefined) {
    if (!patch.gates || typeof patch.gates !== 'object') {
      errors.push('gates 必须是对象')
    } else {
      const gates = {}
      for (const gate of ['a', 'b', 'c']) {
        const value = patch.gates[gate]
        if (value === undefined) continue
        if (typeof value !== 'boolean') errors.push(`gates.${gate} 必须是布尔值`)
        else gates[gate] = value
      }
      if (Object.keys(gates).length > 0) cleaned.gates = gates
    }
  }

  if (patch.toolsets !== undefined) {
    if (!patch.toolsets || typeof patch.toolsets !== 'object') {
      errors.push('toolsets 必须是对象')
    } else {
      const ts = {}
      for (const key of ['extraMutate', 'extraShell', 'extraReadonly']) {
        const value = patch.toolsets[key]
        if (value === undefined) continue
        if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) {
          errors.push(`toolsets.${key} 必须是字符串数组`)
          continue
        }
        ts[key] = Array.from(new Set(value.map((x) => x.trim()).filter((x) => x.length > 0)))
      }
      if (Object.keys(ts).length > 0) cleaned.toolsets = ts
    }
  }

  if (patch.envNoisePatterns !== undefined) {
    if (!Array.isArray(patch.envNoisePatterns) || patch.envNoisePatterns.some((x) => typeof x !== 'string')) {
      errors.push('envNoisePatterns 必须是字符串数组')
    } else {
      const patterns = Array.from(new Set(patch.envNoisePatterns.map((x) => x.trim()).filter((x) => x.length > 0)))
      let regexOk = true
      if (patterns.length > 0) {
        try {
          new RegExp(patterns.join('|'), 'i')
        } catch (e) {
          regexOk = false
          errors.push(`envNoisePatterns 无法编译为正则：${e?.message ?? '未知错误'}`)
        }
      }
      if (regexOk) cleaned.envNoisePatterns = patterns
    }
  }

  if (patch.turbo !== undefined) {
    if (!patch.turbo || typeof patch.turbo !== 'object') {
      errors.push('turbo 必须是对象')
    } else {
      const t = {}
      if (patch.turbo.enabled !== undefined) {
        if (typeof patch.turbo.enabled !== 'boolean') errors.push('turbo.enabled 必须是布尔值')
        else t.enabled = patch.turbo.enabled
      }
      if (patch.turbo.debugLog !== undefined) {
        if (typeof patch.turbo.debugLog !== 'boolean') errors.push('turbo.debugLog 必须是布尔值')
        else t.debugLog = patch.turbo.debugLog
      }
      if (patch.turbo.forcePlanMode !== undefined) {
        if (patch.turbo.forcePlanMode !== 'after-read' && patch.turbo.forcePlanMode !== 'first-step' && patch.turbo.forcePlanMode !== 'off') {
          errors.push('turbo.forcePlanMode 必须是 after-read / first-step / off')
        } else {
          t.forcePlanMode = patch.turbo.forcePlanMode
        }
      }
      if (patch.turbo.forcePlanEffort !== undefined) {
        if (patch.turbo.forcePlanEffort !== 'low' && patch.turbo.forcePlanEffort !== 'keep') {
          errors.push('turbo.forcePlanEffort 必须是 low / keep')
        } else {
          t.forcePlanEffort = patch.turbo.forcePlanEffort
        }
      }
      for (const nKey of ['forcePlanAfterSteps', 'periodicAnchorEveryN', 'reviewAnchorEveryN']) {
        const val = patch.turbo[nKey]
        if (val === undefined) continue
        if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 50) {
          errors.push(`turbo.${nKey} 必须是 0–50 的整数`)
        } else {
          t[nKey] = val
        }
      }
      if (patch.turbo.whitelistHosts !== undefined) {
        if (!Array.isArray(patch.turbo.whitelistHosts) || patch.turbo.whitelistHosts.some((x) => typeof x !== 'string')) {
          errors.push('turbo.whitelistHosts 必须是字符串数组')
        } else {
          t.whitelistHosts = Array.from(new Set(patch.turbo.whitelistHosts.map((x) => x.trim().toLowerCase()).filter(Boolean)))
        }
      }
      if (Object.keys(t).length > 0) cleaned.turbo = t
    }
  }

  return { ok: errors.length === 0, config: resolveConfig(cleaned), errors }
}

export const DEFAULT_CONFIG = DEFAULTS
