/**
 * 单个 agent / session 的状态机数据结构与存储。
 * 纯数据，不接触宿主。
 */

export function createState() {
  return {
    planned: false,
    plannedFiles: new Set(),
    planGateFired: false,
    c5GateFired: false,
    codeFilesTouched: new Set(),
    codeWriteCounts: new Map(),
    codeWriteWarnedFiles: new Set(),
    stepCounter: 0,
    lastReadFile: '',
    consecutiveMicroReads: 0,
    wrfPhase: 'idle', // idle -> wrote -> failed
    consecutiveCmdFailures: 0,
    cooldownUntilStep: 0,
    hasMutatedCode: false,
    postEditVerifySteps: 0,
    totalPostEditVerifySteps: 0,
    tempScriptBlockedCount: 0,
    readFiles: new Set(),
    preEditShellSteps: 0,
    playbookInjected: false,
  }
}

/** 回合结束时重置本轮节奏与验证预算，保留会话级计划与已读文件记忆。 */
export function resetTurnState(state) {
  if (!state) return
  state.hasMutatedCode = false
  state.postEditVerifySteps = 0
  state.totalPostEditVerifySteps = 0
  state.preEditShellSteps = 0
  state.consecutiveCmdFailures = 0
  state.codeWriteCounts.clear()
  state.codeWriteWarnedFiles.clear()
  state.wrfPhase = 'idle'
  state.lastReadFile = ''
  state.consecutiveMicroReads = 0
  state.cooldownUntilStep = 0
}

/**
 * 状态存储：对象键走 WeakMap（agent / session 对象可回收），
 * 非对象键（sessionId、rootCallId、'singleton'）走 Map。
 * key 为 null / undefined 时返回 null，调用方据此放行。
 */
export function createStateStore() {
  const objects = new WeakMap()
  const primitives = new Map()

  return {
    get(key) {
      if (key === null || key === undefined) return null
      const bucket = (typeof key === 'object' || typeof key === 'function') ? objects : primitives
      let state = bucket.get(key)
      if (!state) {
        state = createState()
        bucket.set(key, state)
      }
      return state
    },
    has(key) {
      if (key === null || key === undefined) return false
      const bucket = (typeof key === 'object' || typeof key === 'function') ? objects : primitives
      return bucket.has(key)
    },
  }
}

/** 与 createState 保持同步的键清单，供测试断言键选择链生效。 */
export const STATE_KEYS = [
  'planned', 'plannedFiles', 'planGateFired', 'c5GateFired', 'codeFilesTouched',
  'codeWriteCounts', 'codeWriteWarnedFiles', 'stepCounter', 'lastReadFile',
  'consecutiveMicroReads', 'wrfPhase', 'consecutiveCmdFailures', 'cooldownUntilStep',
  'hasMutatedCode', 'postEditVerifySteps', 'totalPostEditVerifySteps', 'tempScriptBlockedCount',
  'readFiles', 'preEditShellSteps', 'playbookInjected',
]
