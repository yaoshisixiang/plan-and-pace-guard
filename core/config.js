/**
 * 配置归一化：所有字段都有默认值，未知字段忽略。
 * 纯函数，不接触宿主，也不碰 ctx / fs —— 只做数据形状。
 */

export const PROFILE_IDS = ['light', 'standard', 'strict']
export const REVIEW_TIERS = ['L1', 'L2', 'L3']
export const GUIDANCE_MODES = ['fast', 'standard', 'rigorous']

const DEFAULT_PROFILES = {
  light: {
    label: '轻量',
    guidance: true,
    guidanceMode: 'fast',
    gates: { a: false, b: true, c: true, d: true, e: true },
    maxPostEditVerifySteps: 2,
    maxTotalPostEditVerifySteps: 3,
    turbo: {
      enabled: true,
      forcePlanMode: 'off',
      forcePlanAfterSteps: 1,
      forcePlanEffort: 'keep',
      periodicAnchorEveryN: 0,
      reviewAnchorEveryN: 4,
    },
    subagents: {
      maxWorkerSubagents: 0,
      reviewSubagentCount: 0,
    },
    reviewTier: 'L1',
  },
  standard: {
    label: '标准',
    guidance: true,
    guidanceMode: 'standard',
    gates: { a: true, b: true, c: true, d: true, e: true },
    maxPostEditVerifySteps: 2,
    maxTotalPostEditVerifySteps: 3,
    turbo: {
      enabled: true,
      forcePlanMode: 'off',
      forcePlanAfterSteps: 1,
      forcePlanEffort: 'keep',
      periodicAnchorEveryN: 0,
      reviewAnchorEveryN: 4,
    },
    subagents: {
      maxWorkerSubagents: 2,
      reviewSubagentCount: 1,
    },
    reviewTier: 'L2',
  },
  strict: {
    label: '严格',
    guidance: true,
    guidanceMode: 'rigorous',
    gates: { a: true, b: true, c: true, d: true, e: true },
    maxPostEditVerifySteps: 2,
    maxTotalPostEditVerifySteps: 4,
    turbo: {
      enabled: true,
      forcePlanMode: 'off',
      forcePlanAfterSteps: 1,
      forcePlanEffort: 'keep',
      periodicAnchorEveryN: 0,
      reviewAnchorEveryN: 4,
    },
    subagents: {
      maxWorkerSubagents: 3,
      reviewSubagentCount: 2,
    },
    reviewTier: 'L3',
  },
}

const DEFAULTS = {
  enabled: true,
  activeProfile: 'standard',
  guidance: true,
  sectionOrder: 95,
  maxScriptWrites: 4,
  microReadWindow: 2500,
  microReadTimes: 3,
  cmdFailureTimes: 2,
  cooldownSteps: 3,
  maxPostEditVerifySteps: 2,
  maxTotalPostEditVerifySteps: 3,
  gates: { a: true, b: true, c: true, d: true, e: true },
  toolsets: { extraMutate: [], extraShell: [], extraReadonly: [] },
  envNoisePatterns: [],
  turbo: {
    enabled: true,
    forcePlanMode: 'off',
    forcePlanAfterSteps: 1,
    forcePlanEffort: 'keep',
    periodicAnchorEveryN: 0,
    reviewAnchorEveryN: 4,
    whitelistHosts: ['api.commandcode.ai', 'api.deepseek.com'],
    debugLog: false,
  },
  profiles: DEFAULT_PROFILES,
}

/**
 * 数值字段的合法区间。前端面板直接读这个表来渲染范围提示，
 * 服务端写入口也用它拒绝越界值，两边不会各写一份。
 */
const MAX_ENV_NOISE_PATTERNS = 50
const MAX_ENV_NOISE_PATTERN_LEN = 200

export const CONFIG_LIMITS = {
  sectionOrder: { min: 0, max: 1000, step: 1, integer: true },
  maxScriptWrites: { min: 1, max: 50, step: 1, integer: true },
  microReadWindow: { min: 200, max: 20000, step: 100, integer: true },
  microReadTimes: { min: 2, max: 20, step: 1, integer: true },
  cmdFailureTimes: { min: 2, max: 20, step: 1, integer: true },
  cooldownSteps: { min: 1, max: 50, step: 1, integer: true },
  maxPostEditVerifySteps: { min: 0, max: 20, step: 1, integer: true },
  maxTotalPostEditVerifySteps: { min: 0, max: 50, step: 1, integer: true },
}

export const PROFILE_SUBAGENT_LIMITS = {
  maxWorkerSubagents: { min: 0, max: 8, step: 1, integer: true },
  reviewSubagentCount: { min: 0, max: 4, step: 1, integer: true },
}

function bool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function clampInt(v, min, max, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  const n = Math.floor(v)
  return Math.max(min, Math.min(max, n))
}

function cleanStrList(v, { lower = false } = {}) {
  if (!Array.isArray(v)) return []
  const out = []
  const seen = new Set()
  for (const item of v) {
    if (typeof item !== 'string') continue
    let s = item.trim()
    if (lower) s = s.toLowerCase()
    if (s.length === 0 || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function resolveTurboBlock(rawTurbo, fallback) {
  const turbo = rawTurbo && typeof rawTurbo === 'object' ? rawTurbo : {}
  const mode =
    turbo.forcePlanMode === 'after-read' || turbo.forcePlanMode === 'first-step' || turbo.forcePlanMode === 'off'
      ? turbo.forcePlanMode
      : fallback.forcePlanMode
  const effort = turbo.forcePlanEffort === 'keep' || turbo.forcePlanEffort === 'low'
    ? turbo.forcePlanEffort
    : fallback.forcePlanEffort
  return {
    enabled: bool(turbo.enabled, fallback.enabled),
    forcePlanMode: mode,
    forcePlanAfterSteps: clampInt(turbo.forcePlanAfterSteps, 0, 50, fallback.forcePlanAfterSteps),
    forcePlanEffort: effort,
    periodicAnchorEveryN: clampInt(turbo.periodicAnchorEveryN, 0, 50, fallback.periodicAnchorEveryN),
    reviewAnchorEveryN: clampInt(turbo.reviewAnchorEveryN, 0, 50, fallback.reviewAnchorEveryN),
  }
}

function resolveProfile(id, rawProfile) {
  const fb = DEFAULT_PROFILES[id]
  const p = rawProfile && typeof rawProfile === 'object' ? rawProfile : {}
  const gates = p.gates && typeof p.gates === 'object' ? p.gates : {}
  const subagents = p.subagents && typeof p.subagents === 'object' ? p.subagents : {}
  const guidanceMode = GUIDANCE_MODES.includes(p.guidanceMode) ? p.guidanceMode : fb.guidanceMode
  const reviewTier = REVIEW_TIERS.includes(p.reviewTier) ? p.reviewTier : fb.reviewTier
  return {
    label: typeof p.label === 'string' && p.label.trim().length > 0 ? p.label.trim() : fb.label,
    guidance: bool(p.guidance, fb.guidance),
    guidanceMode,
    gates: {
      a: bool(gates.a, fb.gates.a),
      b: bool(gates.b, fb.gates.b),
      c: bool(gates.c, fb.gates.c),
      d: bool(gates.d, fb.gates.d),
      e: bool(gates.e, fb.gates.e),
    },
    maxPostEditVerifySteps: clampInt(p.maxPostEditVerifySteps, 0, 20, fb.maxPostEditVerifySteps),
    maxTotalPostEditVerifySteps: clampInt(p.maxTotalPostEditVerifySteps, 0, 50, fb.maxTotalPostEditVerifySteps),
    turbo: resolveTurboBlock(p.turbo, fb.turbo),
    subagents: {
      maxWorkerSubagents: clampInt(subagents.maxWorkerSubagents, 0, 8, fb.subagents.maxWorkerSubagents),
      reviewSubagentCount: clampInt(subagents.reviewSubagentCount, 0, 4, fb.subagents.reviewSubagentCount),
    },
    reviewTier,
  }
}

export function resolveConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const gates = cfg.gates && typeof cfg.gates === 'object' ? cfg.gates : {}
  const ts = cfg.toolsets && typeof cfg.toolsets === 'object' ? cfg.toolsets : {}
  const turbo = cfg.turbo && typeof cfg.turbo === 'object' ? cfg.turbo : {}
  const profilesIn = cfg.profiles && typeof cfg.profiles === 'object' ? cfg.profiles : {}
  const turboHosts = cleanStrList(turbo.whitelistHosts, { lower: true })
  const activeProfile = PROFILE_IDS.includes(cfg.activeProfile) ? cfg.activeProfile : DEFAULTS.activeProfile
  const turboCore = resolveTurboBlock(turbo, DEFAULTS.turbo)

  const profiles = {
    light: resolveProfile('light', profilesIn.light),
    standard: resolveProfile('standard', profilesIn.standard),
    strict: resolveProfile('strict', profilesIn.strict),
  }

  return {
    enabled: bool(cfg.enabled, DEFAULTS.enabled),
    activeProfile,
    guidance: bool(cfg.guidance, DEFAULTS.guidance),
    sectionOrder: clampInt(cfg.sectionOrder, CONFIG_LIMITS.sectionOrder.min, CONFIG_LIMITS.sectionOrder.max, DEFAULTS.sectionOrder),
    maxScriptWrites: clampInt(cfg.maxScriptWrites, CONFIG_LIMITS.maxScriptWrites.min, CONFIG_LIMITS.maxScriptWrites.max, DEFAULTS.maxScriptWrites),
    microReadWindow: clampInt(cfg.microReadWindow, CONFIG_LIMITS.microReadWindow.min, CONFIG_LIMITS.microReadWindow.max, DEFAULTS.microReadWindow),
    microReadTimes: clampInt(cfg.microReadTimes, CONFIG_LIMITS.microReadTimes.min, CONFIG_LIMITS.microReadTimes.max, DEFAULTS.microReadTimes),
    cmdFailureTimes: clampInt(cfg.cmdFailureTimes, CONFIG_LIMITS.cmdFailureTimes.min, CONFIG_LIMITS.cmdFailureTimes.max, DEFAULTS.cmdFailureTimes),
    cooldownSteps: clampInt(cfg.cooldownSteps, CONFIG_LIMITS.cooldownSteps.min, CONFIG_LIMITS.cooldownSteps.max, DEFAULTS.cooldownSteps),
    maxPostEditVerifySteps: clampInt(cfg.maxPostEditVerifySteps, CONFIG_LIMITS.maxPostEditVerifySteps.min, CONFIG_LIMITS.maxPostEditVerifySteps.max, DEFAULTS.maxPostEditVerifySteps),
    maxTotalPostEditVerifySteps: clampInt(cfg.maxTotalPostEditVerifySteps, CONFIG_LIMITS.maxTotalPostEditVerifySteps.min, CONFIG_LIMITS.maxTotalPostEditVerifySteps.max, DEFAULTS.maxTotalPostEditVerifySteps),
    gates: {
      a: bool(gates.a, DEFAULTS.gates.a),
      b: bool(gates.b, DEFAULTS.gates.b),
      c: bool(gates.c, DEFAULTS.gates.c),
      d: bool(gates.d, DEFAULTS.gates.d),
      e: bool(gates.e, DEFAULTS.gates.e),
    },
    toolsets: {
      extraMutate: cleanStrList(ts.extraMutate),
      extraShell: cleanStrList(ts.extraShell),
      extraReadonly: cleanStrList(ts.extraReadonly),
    },
    envNoisePatterns: cleanStrList(cfg.envNoisePatterns)
      .filter((p) => p.length <= MAX_ENV_NOISE_PATTERN_LEN)
      .slice(0, MAX_ENV_NOISE_PATTERNS),
    turbo: {
      ...turboCore,
      whitelistHosts: turboHosts.length > 0 ? turboHosts : [...DEFAULTS.turbo.whitelistHosts],
      debugLog: bool(turbo.debugLog, DEFAULTS.turbo.debugLog),
    },
    profiles,
  }
}

/**
 * 将当前激活档位（light / standard / strict）展开为运行时生效配置。
 * 保留全局阈值、toolsets、envNoisePatterns、whitelistHosts 与 debugLog。
 */
export function getEffectiveConfig(rawConfig) {
  const cfg = resolveConfig(rawConfig)
  const activeId = PROFILE_IDS.includes(cfg.activeProfile) ? cfg.activeProfile : 'standard'
  const profile = cfg.profiles[activeId] || cfg.profiles.standard
  return {
    ...cfg,
    enabled: cfg.enabled,
    activeProfile: activeId,
    profileLabel: profile.label,
    guidance: profile.guidance,
    guidanceMode: profile.guidanceMode,
    maxPostEditVerifySteps: profile.maxPostEditVerifySteps,
    maxTotalPostEditVerifySteps: profile.maxTotalPostEditVerifySteps,
    gates: { ...profile.gates },
    turbo: {
      ...cfg.turbo,
      ...profile.turbo,
      enabled: cfg.enabled && profile.turbo.enabled,
      whitelistHosts: [...cfg.turbo.whitelistHosts],
      debugLog: cfg.turbo.debugLog,
    },
    subagents: { ...profile.subagents },
    reviewTier: profile.reviewTier,
  }
}

function mergeProfile(baseProfile, patchProfile) {
  if (!patchProfile || typeof patchProfile !== 'object') return baseProfile
  const out = { ...baseProfile }
  if (patchProfile.label !== undefined) out.label = patchProfile.label
  if (patchProfile.guidance !== undefined) out.guidance = patchProfile.guidance
  if (patchProfile.guidanceMode !== undefined) out.guidanceMode = patchProfile.guidanceMode
  if (patchProfile.reviewTier !== undefined) out.reviewTier = patchProfile.reviewTier
  if (patchProfile.maxPostEditVerifySteps !== undefined) out.maxPostEditVerifySteps = patchProfile.maxPostEditVerifySteps
  if (patchProfile.maxTotalPostEditVerifySteps !== undefined) out.maxTotalPostEditVerifySteps = patchProfile.maxTotalPostEditVerifySteps
  if (patchProfile.gates && typeof patchProfile.gates === 'object') {
    out.gates = { ...baseProfile.gates, ...patchProfile.gates }
  }
  if (patchProfile.turbo && typeof patchProfile.turbo === 'object') {
    out.turbo = { ...baseProfile.turbo, ...patchProfile.turbo }
  }
  if (patchProfile.subagents && typeof patchProfile.subagents === 'object') {
    out.subagents = { ...baseProfile.subagents, ...patchProfile.subagents }
  }
  return out
}

/** 只合并已知键，其余丢弃；嵌套的 gates / toolsets / turbo / profiles 逐键合并。 */
function shallowMerge(base, patch) {
  const out = { ...base }
  if (!patch || typeof patch !== 'object') return out
  for (const key of Object.keys(DEFAULTS)) {
    if (key === 'gates' || key === 'toolsets' || key === 'turbo' || key === 'profiles') continue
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
  if (patch.profiles && typeof patch.profiles === 'object') {
    out.profiles = {
      light: mergeProfile(base.profiles.light, patch.profiles.light),
      standard: mergeProfile(base.profiles.standard, patch.profiles.standard),
      strict: mergeProfile(base.profiles.strict, patch.profiles.strict),
    }
  } else {
    const mirror = {}
    if (patch.guidance !== undefined) mirror.guidance = patch.guidance
    if (patch.gates !== undefined) mirror.gates = patch.gates
    if (patch.maxPostEditVerifySteps !== undefined) mirror.maxPostEditVerifySteps = patch.maxPostEditVerifySteps
    if (patch.maxTotalPostEditVerifySteps !== undefined) mirror.maxTotalPostEditVerifySteps = patch.maxTotalPostEditVerifySteps
    if (patch.turbo && typeof patch.turbo === 'object') {
      const { whitelistHosts: _w, debugLog: _d, ...profileTurbo } = patch.turbo
      if (Object.keys(profileTurbo).length > 0) mirror.turbo = profileTurbo
    }
    if (Object.keys(mirror).length > 0) {
      const targetId = PROFILE_IDS.includes(out.activeProfile) ? out.activeProfile : 'standard'
      out.profiles = {
        ...out.profiles,
        [targetId]: mergeProfile(out.profiles[targetId], mirror),
      }
    }
  }
  return out
}

function cloneDefaults() {
  return resolveConfig(DEFAULTS)
}

/**
 * 按优先级合并配置层：后面的层覆盖前面的层。
 * 约定顺序为 `DEFAULT_CONFIG < cordis.patch.yml < config.json < 面板提交值`。
 *
 * @param {...(object|undefined|null)} layers
 * @returns {object} 归一化后的完整配置
 */
export function mergeConfig(...layers) {
  let merged = cloneDefaults()
  for (const layer of layers) merged = shallowMerge(merged, layer)
  return resolveConfig(merged)
}

function validateTurboPatch(rawTurbo, errors, prefix = 'turbo', { profileScope = false } = {}) {
  if (!rawTurbo || typeof rawTurbo !== 'object') {
    errors.push(`${prefix} 必须是对象`)
    return null
  }
  const t = {}
  if (rawTurbo.enabled !== undefined) {
    if (typeof rawTurbo.enabled !== 'boolean') errors.push(`${prefix}.enabled 必须是布尔值`)
    else t.enabled = rawTurbo.enabled
  }
  if (rawTurbo.debugLog !== undefined) {
    if (profileScope) errors.push(`${prefix}.debugLog 仅支持全局 turbo 配置`)
    else if (typeof rawTurbo.debugLog !== 'boolean') errors.push(`${prefix}.debugLog 必须是布尔值`)
    else t.debugLog = rawTurbo.debugLog
  }
  if (rawTurbo.forcePlanMode !== undefined) {
    if (rawTurbo.forcePlanMode !== 'after-read' && rawTurbo.forcePlanMode !== 'first-step' && rawTurbo.forcePlanMode !== 'off') {
      errors.push(`${prefix}.forcePlanMode 必须是 after-read / first-step / off`)
    } else {
      t.forcePlanMode = rawTurbo.forcePlanMode
    }
  }
  if (rawTurbo.forcePlanEffort !== undefined) {
    if (rawTurbo.forcePlanEffort !== 'low' && rawTurbo.forcePlanEffort !== 'keep') {
      errors.push(`${prefix}.forcePlanEffort 必须是 low / keep`)
    } else {
      t.forcePlanEffort = rawTurbo.forcePlanEffort
    }
  }
  for (const nKey of ['forcePlanAfterSteps', 'periodicAnchorEveryN', 'reviewAnchorEveryN']) {
    const val = rawTurbo[nKey]
    if (val === undefined) continue
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 50) {
      errors.push(`${prefix}.${nKey} 必须是 0–50 的整数`)
    } else {
      t[nKey] = val
    }
  }
  if (rawTurbo.whitelistHosts !== undefined) {
    if (profileScope) {
      errors.push(`${prefix}.whitelistHosts 仅支持全局 turbo 配置`)
    } else if (!Array.isArray(rawTurbo.whitelistHosts) || rawTurbo.whitelistHosts.some((x) => typeof x !== 'string')) {
      errors.push(`${prefix}.whitelistHosts 必须是字符串数组`)
    } else {
      t.whitelistHosts = Array.from(new Set(rawTurbo.whitelistHosts.map((x) => x.trim().toLowerCase()).filter(Boolean)))
    }
  }
  return t
}

function validateGatesPatch(rawGates, errors, prefix = 'gates') {
  if (!rawGates || typeof rawGates !== 'object') {
    errors.push(`${prefix} 必须是对象`)
    return null
  }
  const gates = {}
  for (const gate of ['a', 'b', 'c', 'd', 'e']) {
    const value = rawGates[gate]
    if (value === undefined) continue
    if (typeof value !== 'boolean') errors.push(`${prefix}.${gate} 必须是布尔值`)
    else gates[gate] = value
  }
  return gates
}

function validateProfilePatch(id, rawProfile, errors) {
  const prefix = `profiles.${id}`
  if (!rawProfile || typeof rawProfile !== 'object') {
    errors.push(`${prefix} 必须是对象`)
    return null
  }
  const p = {}
  if (rawProfile.label !== undefined) {
    if (typeof rawProfile.label !== 'string' || rawProfile.label.trim().length === 0) {
      errors.push(`${prefix}.label 必须是非空字符串`)
    } else {
      p.label = rawProfile.label.trim()
    }
  }
  if (rawProfile.guidance !== undefined) {
    if (typeof rawProfile.guidance !== 'boolean') errors.push(`${prefix}.guidance 必须是布尔值`)
    else p.guidance = rawProfile.guidance
  }
  if (rawProfile.guidanceMode !== undefined) {
    if (!GUIDANCE_MODES.includes(rawProfile.guidanceMode)) {
      errors.push(`${prefix}.guidanceMode 必须是 fast / standard / rigorous`)
    } else {
      p.guidanceMode = rawProfile.guidanceMode
    }
  }
  if (rawProfile.reviewTier !== undefined) {
    if (!REVIEW_TIERS.includes(rawProfile.reviewTier)) {
      errors.push(`${prefix}.reviewTier 必须是 L1 / L2 / L3`)
    } else {
      p.reviewTier = rawProfile.reviewTier
    }
  }
  if (rawProfile.gates !== undefined) {
    const gates = validateGatesPatch(rawProfile.gates, errors, `${prefix}.gates`)
    if (gates && Object.keys(gates).length > 0) p.gates = gates
  }
  if (rawProfile.turbo !== undefined) {
    const t = validateTurboPatch(rawProfile.turbo, errors, `${prefix}.turbo`, { profileScope: true })
    if (t && Object.keys(t).length > 0) p.turbo = t
  }
  if (rawProfile.subagents !== undefined) {
    if (!rawProfile.subagents || typeof rawProfile.subagents !== 'object') {
      errors.push(`${prefix}.subagents 必须是对象`)
    } else {
      const sa = {}
      for (const [k, limit] of Object.entries(PROFILE_SUBAGENT_LIMITS)) {
        const val = rawProfile.subagents[k]
        if (val === undefined) continue
        if (typeof val !== 'number' || !Number.isInteger(val) || val < limit.min || val > limit.max) {
          errors.push(`${prefix}.subagents.${k} 必须是 ${limit.min}–${limit.max} 的整数`)
        } else {
          sa[k] = val
        }
      }
      if (Object.keys(sa).length > 0) p.subagents = sa
    }
  }
  if (rawProfile.maxPostEditVerifySteps !== undefined) {
    const v = rawProfile.maxPostEditVerifySteps
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 20) {
      errors.push(`${prefix}.maxPostEditVerifySteps 必须是 0–20 的整数`)
    } else {
      p.maxPostEditVerifySteps = v
    }
  }
  if (rawProfile.maxTotalPostEditVerifySteps !== undefined) {
    const v = rawProfile.maxTotalPostEditVerifySteps
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 50) {
      errors.push(`${prefix}.maxTotalPostEditVerifySteps 必须是 0–50 的整数`)
    } else {
      p.maxTotalPostEditVerifySteps = v
    }
  }
  return p
}

/**
 * 校验一份来自面板的配置补丁：类型对、数值在区间内、正则能编译。
 *
 * 返回 `{ ok, config, patch, errors }`：
 *   - `patch` 仅包含经过清洗的增量字段，局部更新时应合并 `patch` 以免覆盖未传入的字段；
 *   - `config` 为 `resolveConfig(patch)` 的完整形状（兼容旧调用方）。
 */
export function validateConfigPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, errors: ['配置补丁必须是 JSON 对象'] }
  }
  const errors = []
  const cleaned = {}

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') errors.push('enabled 必须是布尔值')
    else cleaned.enabled = patch.enabled
  }

  if (patch.activeProfile !== undefined) {
    if (!PROFILE_IDS.includes(patch.activeProfile)) {
      errors.push('activeProfile 必须是 light / standard / strict')
    } else {
      cleaned.activeProfile = patch.activeProfile
    }
  }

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
    const gates = validateGatesPatch(patch.gates, errors, 'gates')
    if (gates && Object.keys(gates).length > 0) cleaned.gates = gates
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
      if (patterns.length > MAX_ENV_NOISE_PATTERNS) {
        errors.push(`envNoisePatterns 最多允许 ${MAX_ENV_NOISE_PATTERNS} 条规则`)
      } else if (patterns.some((p) => p.length > MAX_ENV_NOISE_PATTERN_LEN)) {
        errors.push(`envNoisePatterns 每条规则最多 ${MAX_ENV_NOISE_PATTERN_LEN} 个字符`)
      } else {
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
  }

  if (patch.turbo !== undefined) {
    const t = validateTurboPatch(patch.turbo, errors, 'turbo')
    if (t && Object.keys(t).length > 0) cleaned.turbo = t
  }

  if (patch.profiles !== undefined) {
    if (!patch.profiles || typeof patch.profiles !== 'object' || Array.isArray(patch.profiles)) {
      errors.push('profiles 必须是对象')
    } else {
      const profs = {}
      for (const key of Object.keys(patch.profiles)) {
        if (!PROFILE_IDS.includes(key)) {
          errors.push(`profiles 包含未知档位：${key}`)
        }
      }
      for (const id of PROFILE_IDS) {
        if (patch.profiles[id] === undefined) continue
        const p = validateProfilePatch(id, patch.profiles[id], errors)
        if (p && Object.keys(p).length > 0) profs[id] = p
      }
      if (Object.keys(profs).length > 0) cleaned.profiles = profs
    }
  }

  return { ok: errors.length === 0, config: resolveConfig(cleaned), patch: cleaned, errors }
}

export const DEFAULT_CONFIG = cloneDefaults()
