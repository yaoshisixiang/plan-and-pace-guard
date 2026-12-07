/**
 * 五道同步闸门（A–E）的纯判定函数。
 *
 * 输入：{ state, exec, config, toolsets, skipUnknownTool }
 * 输出：undefined（放行）或 string（拦截理由）
 *
 * 不接触宿主；判定需要"工具是否存在"这类宿主事实时，由 adapter 先判定完
 * 再把结论传进来（见 skipUnknownTool），保证本文件零 ctx 引用。
 */

import {
  PLAN_TOOL,
  parseArgs,
  extractTargetPaths,
  isCodeFile,
  isTempScriptPath,
  basenameOf,
  normalizePath,
} from './classify.js'

const SCRIPT_GATE_THRESHOLD = 3

/**
 * @param {{state: object, exec: object, config: object, toolsets: object, skipUnknownTool?: boolean}} input
 * @returns {string | undefined}
 */
export function evaluateGate({ state, exec, config, toolsets, skipUnknownTool = false }) {
  if (!exec || typeof exec.name !== 'string') return undefined
  if (!state) return undefined

  // 主动放行未注册工具，避免遮蔽内核 UNKNOWN_TOOL
  if (skipUnknownTool) return undefined

  if (exec.name === PLAN_TOOL || toolsets.readonly.has(exec.name)) return undefined

  const gates = config?.gates ?? {}

  // 闸门 E：改码后连续验证命令超限熔断，防无休止单步串行验证或靠零碎改写绕过上限
  if (toolsets.shell?.has(exec.name)) {
    if (gates.e !== false && state.hasMutatedCode) {
      const verifyLimit = config?.maxPostEditVerifySteps ?? 2
      const totalLimit = config?.maxTotalPostEditVerifySteps ?? 3
      const hitBatch = verifyLimit > 0 && state.postEditVerifySteps >= verifyLimit
      const hitTotal = totalLimit > 0 && state.totalPostEditVerifySteps >= totalLimit
      if (hitBatch || hitTotal) {
        return [
          `[plan-and-pace-guard] 验证循环熔断：改码后本轮已连续执行 ${state.postEditVerifySteps}/${verifyLimit} 次验证命令，本阶段累计 ${state.totalPostEditVerifySteps}/${totalLimit} 次。`,
          hitTotal
            ? `已达本阶段改码后验证总预算，请立即停止继续跑验证，直接基于现有实测结果收口汇报（若遇不可控平台限制如 Windows SIGTERM 请直接如实记录）；若确需开启新一阶段排查或验证，请先调用 ${PLAN_TOOL} 说明新目标与验收命令以重置本阶段预算。`
            : `请立即停止重复验证，基于现有实测结果直接收口汇报（若遇不可控的平台/环境限制如 Windows SIGTERM 请直接如实记录）；仅当确有新代码缺陷需修复时，先修改项目代码后再跑单条合批验收。`,
        ].join('\n')
      }
    }
    return undefined
  }

  if (!toolsets.mutate.has(exec.name)) return undefined

  const args = parseArgs(exec.arguments)
  const codeTargets = extractTargetPaths(args, exec.name).filter(isCodeFile)
  if (codeTargets.length === 0) return undefined

  // 闸门 D：禁止在 Temp 目录先写临时测试/探针脚本再另起一轮执行
  if (gates.d !== false) {
    const tempTarget = codeTargets.find(isTempScriptPath)
    if (tempTarget) {
      state.tempScriptBlockedCount += 1
      return [
        `[plan-and-pace-guard] 禁止先写临时测试/探针脚本再另起一轮执行（${basenameOf(tempTarget)}）。`,
        `请改用单条内联命令（如 node -e 或单条 pwsh 合批脚本）一次性完成探测或端到端验收并直接输出摘要。`,
      ].join('\n')
    }
  }

  // 闸门 A：起手写代码前未定盘，最多拦一次
  if (gates.a !== false && !state.planned && !state.planGateFired) {
    state.planGateFired = true
    return [
      `[plan-and-pace-guard] 写代码前请先定盘：准备修改 ${basenameOf(codeTargets[0])} 前尚未调用 ${PLAN_TOOL}。`,
      `请先调用 ${PLAN_TOOL}（列出 goal、filesToRead、filesToModify、verifyCmd），并一次性并发表态需要读的文件，然后再继续修改。`,
    ].join('\n')
  }

  // 闸门 B：未规划（或 filesToModify 为空 / 目标不在计划内）且准备写入第 3 个不同代码脚本，最多拦一次
  if (gates.b !== false) {
    const nextFiles = new Set(state.codeFilesTouched)
    for (const t of codeTargets) nextFiles.add(t)
    const outsideAnyPlan = codeTargets.some(
      (t) =>
        !state.planned ||
        state.plannedFiles.size === 0 ||
        (!state.plannedFiles.has(t) && !state.readFiles.has(t)),
    )
    if (outsideAnyPlan && nextFiles.size >= SCRIPT_GATE_THRESHOLD && !state.c5GateFired) {
      state.c5GateFired = true
      return [
        `[plan-and-pace-guard] 已涉及第 ${nextFiles.size} 个独立代码脚本（${basenameOf(codeTargets[0])}）且未纳入原计划。`,
        `请停步确认是否偏离原始意图；若确需继续，请先调用 ${PLAN_TOOL} 更新范围。`,
      ].join('\n')
    }
  }

  // 闸门 C：同一阶段内未跑通验证或重定盘，单文件连续修改已达上限时硬拦截下一次
  if (gates.c !== false) {
    const limit = config?.maxScriptWrites ?? 4
    for (const t of codeTargets) {
      const cur = state.codeWriteCounts.get(t) || 0
      if (cur >= limit) {
        return [
          `[plan-and-pace-guard] 连续盲改拦截：${basenameOf(t)} 在当前阶段已连续修改 ${cur} 次，中间未跑通验证命令或重新定盘。`,
          `请先运行一次验证命令（exit 0）或调用 ${PLAN_TOOL} 说明根因与剩余改动，以重置本阶段计数后再继续修改。`,
        ].join('\n')
      }
    }
  }

  return undefined
}

/** 计划回调：记录计划、把 filesToModify 归一化入库，并重置本阶段写计数与验证计数（含本阶段累计验证预算）。 */
export function applyPlan(state, args) {
  if (!state) return
  state.planned = true
  const files = Array.isArray(args?.filesToModify) ? args.filesToModify : []
  for (const f of files) {
    const np = normalizePath(f)
    if (np) state.plannedFiles.add(np)
  }
  state.codeWriteCounts.clear()
  state.codeWriteWarnedFiles.clear()
  state.hasMutatedCode = false
  state.postEditVerifySteps = 0
  state.totalPostEditVerifySteps = 0
}
