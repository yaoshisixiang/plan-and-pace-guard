/**
 * Bounded per-session state tracker for plan-and-pace-guard Turbo runtime.
 * Pure, zero host dependencies.
 */

export const TURBO_DEFAULT_CONFIG = {
  enabled: true,
  forcePlanMode: 'off', // 'after-read' | 'first-step' | 'off'
  forcePlanAfterSteps: 1,
  forcePlanEffort: 'keep', // 'keep' | 'low'
  forcePlanOnFirstStep: false,
  periodicAnchorEveryN: 0,
  reviewAnchorEveryN: 4,
  maxTrackedSessions: 200,
  whitelistHosts: ['api.commandcode.ai', 'api.deepseek.com'],
  debugLog: false,
}

function normalizeForcePlanMode(cfg) {
  if (cfg.forcePlanMode === 'after-read' || cfg.forcePlanMode === 'first-step' || cfg.forcePlanMode === 'off') {
    return cfg.forcePlanMode
  }
  if (cfg.forcePlanOnFirstStep === false) return 'off'
  if (cfg.forcePlanOnFirstStep === true) return 'after-read'
  return 'off'
}

export function createTurboTracker(initialConfig = {}) {
  const config = {
    ...TURBO_DEFAULT_CONFIG,
    ...initialConfig,
    whitelistHosts: Array.isArray(initialConfig.whitelistHosts)
      ? [...initialConfig.whitelistHosts]
      : [...TURBO_DEFAULT_CONFIG.whitelistHosts],
  }
  config.forcePlanMode = normalizeForcePlanMode(config)
  if (config.forcePlanEffort !== 'low') config.forcePlanEffort = 'keep'
  config.forcePlanAfterSteps = Math.max(0, Math.floor(Number(config.forcePlanAfterSteps) || 0))
  config.reviewAnchorEveryN = Math.max(0, Math.floor(Number(config.reviewAnchorEveryN ?? TURBO_DEFAULT_CONFIG.reviewAnchorEveryN) || 0))
  config.debugLog = Boolean(config.debugLog)

  const sessions = new Map()
  const stats = {
    totalLlmCalls: 0,
    rewrittenCalls: 0,
    forcePlanCalls: 0,
    anchorCalls: 0,
    skippedWorkloadCalls: 0,
    fallbackCount: 0,
    fetchCallsSeen: 0,
    fetchSkippedNoStore: 0,
    fetchSkippedNotPost: 0,
    fetchSkippedBodyType: 0,
    fetchSkippedHost: 0,
    fetchSkippedNoOp: 0,
    lastSeenHost: null,
    lastRewriteAt: null,
    lastFallbackError: null,
  }

  function touchSession(sessionKey) {
    const key = String(sessionKey || 'default')
    if (sessions.has(key)) {
      const existing = sessions.get(key)
      sessions.delete(key)
      sessions.set(key, existing)
      return existing
    }
    if (sessions.size >= config.maxTrackedSessions) {
      const oldestKey = sessions.keys().next().value
      if (oldestKey !== undefined) sessions.delete(oldestKey)
    }
    const created = {
      planSubmitted: false,
      forcePlanConsumed: false,
      stepCount: 0,
      lastAnchorStep: -1,
    }
    sessions.set(key, created)
    return created
  }

  function onLlmStep(sessionKey, opts = {}) {
    stats.totalLlmCalls += 1
    if (!config.enabled) {
      return { forcePlan: false, midSystemAnchor: false }
    }
    const st = touchSession(sessionKey)
    const nextStep = st.stepCount + 1
    const mode = normalizeForcePlanMode(config)

    if (!st.planSubmitted && !st.forcePlanConsumed) {
      if (mode === 'first-step') {
        return { forcePlan: true, midSystemAnchor: false, forcePlanEffort: config.forcePlanEffort }
      }
      if (mode === 'after-read' && nextStep >= config.forcePlanAfterSteps + 1) {
        return { forcePlan: true, midSystemAnchor: false, forcePlanEffort: config.forcePlanEffort }
      }
    }

    const everyN = opts.reviewMode ? Number(config.reviewAnchorEveryN) || 0 : Number(config.periodicAnchorEveryN) || 0
    if (everyN > 0 && nextStep > 1 && nextStep % everyN === 0 && st.lastAnchorStep !== nextStep) {
      return { forcePlan: false, midSystemAnchor: true, anchorStep: nextStep, reviewMode: Boolean(opts.reviewMode) }
    }

    return { forcePlan: false, midSystemAnchor: false }
  }

  function resolveEffectiveDirective(sessionKey, baseDirective, isReview) {
    if (!baseDirective || !config.enabled) return baseDirective
    if (isReview) {
      baseDirective = { ...baseDirective, forcePlan: false, reviewMode: true }
    }
    if (baseDirective.forcePlan) return baseDirective
    if (baseDirective.midSystemAnchor) {
      return isReview ? { ...baseDirective, reviewMode: true } : baseDirective
    }
    if (!isReview) return baseDirective
    const st = touchSession(sessionKey)
    const everyN = Number(config.reviewAnchorEveryN) || 0
    if (everyN > 0 && st.stepCount > 1 && st.stepCount % everyN === 0 && st.lastAnchorStep !== st.stepCount) {
      return { forcePlan: false, midSystemAnchor: true, anchorStep: st.stepCount, reviewMode: true }
    }
    return baseDirective
  }

  function recordAgentStep(sessionKey) {
    const st = touchSession(sessionKey)
    st.stepCount += 1
  }

  function markForcePlanConsumed(sessionKey) {
    const st = touchSession(sessionKey)
    st.forcePlanConsumed = true
  }

  function markAnchorApplied(sessionKey, step) {
    const st = touchSession(sessionKey)
    st.lastAnchorStep = step
  }

  function markPlanSubmitted(sessionKey) {
    const st = touchSession(sessionKey)
    st.planSubmitted = true
  }

  function recordRewrite(kind) {
    stats.rewrittenCalls += 1
    if (kind === 'forcePlan') stats.forcePlanCalls += 1
    if (kind === 'anchor') stats.anchorCalls += 1
    stats.lastRewriteAt = new Date().toISOString()
  }

  function recordSkippedWorkload() {
    stats.skippedWorkloadCalls += 1
  }

  function recordFallback(errMsg) {
    stats.fallbackCount += 1
    stats.lastFallbackError = String(errMsg || '').slice(0, 240)
  }

  function recordFetchDiag(field, hostPath) {
    stats.fetchCallsSeen += 1
    if (field && Object.hasOwn(stats, field)) stats[field] += 1
    if (hostPath) stats.lastSeenHost = hostPath
  }

  function getConfig() {
    return {
      ...config,
      whitelistHosts: [...config.whitelistHosts],
    }
  }

  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object') return getConfig()
    if (typeof patch.enabled === 'boolean') config.enabled = patch.enabled
    const hasExplicitMode =
      patch.forcePlanMode === 'after-read' ||
      patch.forcePlanMode === 'first-step' ||
      patch.forcePlanMode === 'off'
    if (hasExplicitMode) {
      config.forcePlanMode = patch.forcePlanMode
      config.forcePlanOnFirstStep = patch.forcePlanMode !== 'off'
    } else if (typeof patch.forcePlanOnFirstStep === 'boolean') {
      config.forcePlanOnFirstStep = patch.forcePlanOnFirstStep
      config.forcePlanMode = patch.forcePlanOnFirstStep ? 'first-step' : 'off'
    }
    if (typeof patch.forcePlanAfterSteps === 'number' && Number.isFinite(patch.forcePlanAfterSteps) && patch.forcePlanAfterSteps >= 0) {
      config.forcePlanAfterSteps = Math.floor(patch.forcePlanAfterSteps)
    }
    if (patch.forcePlanEffort === 'keep' || patch.forcePlanEffort === 'low') {
      config.forcePlanEffort = patch.forcePlanEffort
    }
    if (typeof patch.periodicAnchorEveryN === 'number' && Number.isFinite(patch.periodicAnchorEveryN) && patch.periodicAnchorEveryN >= 0) {
      config.periodicAnchorEveryN = Math.floor(patch.periodicAnchorEveryN)
    }
    if (typeof patch.reviewAnchorEveryN === 'number' && Number.isFinite(patch.reviewAnchorEveryN) && patch.reviewAnchorEveryN >= 0) {
      config.reviewAnchorEveryN = Math.floor(patch.reviewAnchorEveryN)
    }
    if (typeof patch.debugLog === 'boolean') {
      config.debugLog = patch.debugLog
    }
    if (Array.isArray(patch.whitelistHosts)) {
      config.whitelistHosts = patch.whitelistHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    }
    return getConfig()
  }

  function getSnapshot() {
    return {
      config: getConfig(),
      stats: { ...stats, trackedSessions: sessions.size },
    }
  }

  return {
    onLlmStep,
    resolveEffectiveDirective,
    recordAgentStep,
    markForcePlanConsumed,
    markAnchorApplied,
    markPlanSubmitted,
    recordRewrite,
    recordSkippedWorkload,
    recordFallback,
    recordFetchDiag,
    getConfig,
    updateConfig,
    getSnapshot,
  }
}
