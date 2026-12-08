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

const GUARD_PLAYBOOK = [
  '[防撞墙速查（本会话仅附带一次）]',
  '- A/B 定盘与扩域：写代码前或扩到第 3 个计划外代码脚本前，先调用 submit_plan 报备范围。',
  '- C 防连续盲改：同一代码文件连续改满上限前先跑通一次验收（exit 0），或调 submit_plan 复盘根因重置计数。',
  '- D 禁写临时脚本：探针/临时测试一律改用单条内联命令（node -e / 单条 pwsh），不要往 Temp 写脚本文件。',
  '- E 验证预算熔断：改码后把全部检查合进单条命令一次跑完；触顶后要么基于现有证据收口，要么调 submit_plan 开启新阶段重置预算，切勿原地重复撞墙。',
].join('\n')

function formatDenial(state, lines) {
  const out = [...lines]
  if (!state.playbookInjected) {
    state.playbookInjected = true
    out.push('', GUARD_PLAYBOOK)
  }
  return out.join('\n')
}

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
        return formatDenial(state, [
          `[plan-and-pace-guard] 验证循环熔断：改码后本轮已连续执行 ${state.postEditVerifySteps}/${verifyLimit} 次验证命令，本阶段累计 ${state.totalPostEditVerifySteps}/${totalLimit} 次。`,
          hitTotal
            ? `已达本阶段改码后验证总预算。下一步合法动作（二选一）：(1) 若已有足够实测证据（或遇 Windows SIGTERM 等不可控平台限制），立即停止跑命令并如实收口汇报；(2) 若确需开启新一阶段排查或验证，先调用 ${PLAN_TOOL}({ goal: "新阶段目标", filesToModify: ["涉及文件"], verifyCmd: "下一条合批验证命令" }) 重置本阶段预算，再把剩余检查合并为单条命令执行。`
            : `下一步合法动作（三选一）：(1) 已有充分实测结果时直接收口汇报（不可控平台限制如实记录）；(2) 发现真实代码缺陷时，先修改项目文件（非 Temp）再跑单条合批验收；(3) 确需不改码继续多步排查时，先调用 ${PLAN_TOOL}({ goal: "新阶段排查目标", filesToModify: ["涉及文件"], verifyCmd: "单条合批命令" }) 重置本阶段预算。`,
        ])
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
      return formatDenial(state, [
        `[plan-and-pace-guard] 禁止先写临时测试/探针脚本再另起一轮执行（${basenameOf(tempTarget)}）。`,
        `下一步合法动作：不要用 write/edit 在 Temp 目录建脚本，直接用单条内联 Shell 命令完成探测或验收并打印摘要，例如：node -e "..." 或 pwsh -NoProfile -Command "& { ... }"（多步检查合并进同一条命令一次跑完）。`,
      ])
    }
  }

  // 闸门 A：起手写代码前未定盘，最多拦一次
  if (gates.a !== false && !state.planned && !state.planGateFired) {
    state.planGateFired = true
    return formatDenial(state, [
      `[plan-and-pace-guard] 写代码前请先定盘：准备修改 ${basenameOf(codeTargets[0])} 前尚未调用 ${PLAN_TOOL}。`,
      `下一步合法动作：立即调用 ${PLAN_TOOL}({ goal: "一句话目标", filesToRead: ["待核对文件"], filesToModify: ["${basenameOf(codeTargets[0])}"], verifyCmd: "单条合批验收命令" })，随后在同一轮并发完成剩余读取与修改。`,
    ])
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
      return formatDenial(state, [
        `[plan-and-pace-guard] 已涉及第 ${nextFiles.size} 个独立代码脚本（${basenameOf(codeTargets[0])}）且未纳入原计划。`,
        `下一步合法动作：若确需改动该文件，先调用 ${PLAN_TOOL}({ goal: "更新范围说明", filesToModify: ["...完整拟改清单"], verifyCmd: "单条合批验收命令" }) 将其纳入计划后再写；若属于顺手扩散，请放弃该改动并收敛回原目标。`,
      ])
    }
  }

  // 闸门 C：同一阶段内未跑通验证或重定盘，单文件连续修改已达上限时硬拦截下一次
  if (gates.c !== false) {
    const limit = config?.maxScriptWrites ?? 4
    for (const t of codeTargets) {
      const cur = state.codeWriteCounts.get(t) || 0
      if (cur >= limit) {
        return formatDenial(state, [
          `[plan-and-pace-guard] 连续盲改拦截：${basenameOf(t)} 在当前阶段已连续修改 ${cur} 次，中间未跑通验证命令或重新定盘。`,
          `下一步合法动作（二选一）：(1) 先运行一条合批验证命令且 exit 0，系统会自动清零本文件写计数；(2) 若暂无法跑通，先只读核对根因后调用 ${PLAN_TOOL}({ goal: "根因与剩余改动", filesToModify: ["${basenameOf(t)}"], verifyCmd: "验收命令" }) 重置本阶段计数，再一次性改到位。`,
        ])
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
