/**
 * 静态节奏引导文案。纯函数，不接触宿主。
 * 支持按当前档位（轻量 / 标准 / 严格）与正交的子代理数量/审查深度动态生成引导。
 */

export const FAST_GUIDANCE_LINES = [
  '工作节奏规范（轻量快车道，四拍收口）：',
  '1) 第 1 拍并发 glob 探明结构并用单条命令复现报错；第 2 拍在同一条消息里一次性并发 read 齐全部相关源码与配置/数据文件（不要留到后面用 pwsh 零散读取）。',
  '2) 第 3 拍并发完成最小必要修复；第 4 拍将全部验收合并到单条内联命令一次跑完（禁止往 Temp 写临时测试脚本），通过后简明收口（只列根因、改动文件与实测证据，不写冗长复述）。',
  '3) 同一报错换两种修法仍失败或遇不可控平台限制时，立即停手记录事实并收口；若被 [plan-and-pace-guard] 拦截，直接按拦截消息中的“下一步合法动作”执行，切勿原地重试；完成前须附真实命令与输出证据。',
]

export const GUIDANCE_LINES = [
  '工作节奏规范（四拍收敛）：',
  '1) 第 1 拍并发 glob 并做一次入口复现；第 2 拍在同一条消息里一次性并发 read 齐所有相关源码与配置/数据文件，禁止一轮只读一个或改用多轮 pwsh 零散探测。',
  '2) 修改代码文件前先调用 submit_plan 极简定盘（一句话目标 + 文件清单 + 验收命令，禁止写长篇分析），然后第 3 拍在同一轮并发改完所有涉及文件。',
  '3) 若收到节奏纠偏提示，立即停步复盘根因或合并批处理，不要连续试错或碎步读取；若被 [plan-and-pace-guard] 拦截，直接按拦截消息中的“下一步合法动作”执行，切勿原地重试。',
  '4) 第 4 拍将全部验收合并到单条内联 Shell 脚本一次执行，禁止先写 Temp 临时测试脚本或重定向日志文件再另起一轮读取。',
  '5) 同一报错换两种修法仍失败时立即停手做最小只读探针，遇不可控平台限制或验证上限时立即基于已有证据收口；最终回复保持精炼（根因、改动、实测证据）。',
]

export const RIGOROUS_GUIDANCE_LINES = [
  '工作节奏规范（严格模式，四拍收敛）：',
  '1) 第 1 拍并发 glob/只读探测并做一次入口复现；第 2 拍在同一条消息里一次性并发 read 齐全部源码、配置与数据文件，严禁串行读码或改用多轮 pwsh 零散探测。',
  '2) 修改代码前先调用 submit_plan 简要定盘（模块/状态机/持久化边界 + 文件清单 + 验收命令，言简意赅），随后第 3 拍并发改完涉及文件。',
  '3) 若收到节奏纠偏提示，立即收敛并合批执行后续验证，禁止连续盲试；若被 [plan-and-pace-guard] 拦截，直接按拦截消息中的“下一步合法动作”执行，切勿原地重试。',
  '4) 第 4 拍将全部端到端验收与边界检查合并到单条内联命令一次直出结果，严禁先往 Temp 写临时脚本或写临时日志再二次读取。',
  '5) 同一报错换两种修法仍失败时立即停手做最小只读证伪探针；严禁删改原有测试断言；若核心路径已通过且仅剩不可控平台限制或达到验证步数上限，立即基于已有证据简明收口。',
]

export const STATIC_GUIDANCE = GUIDANCE_LINES.join('\n')

const REVIEW_TIER_DESC = {
  L1: 'L1（快速自查：聚焦主路径正确性与明显回归，不展开多余边界探针）',
  L2: 'L2（中档证伪审查：对照改动与设计假设做关键边界、状态流转与异常路径证伪）',
  L3: 'L3（严格对抗审查：深度证伪状态机、并发竞态、持久化完整性、权限/异常边界与回归风险）',
}

export function renderGuidance(config) {
  const cfg = config && typeof config === 'object' ? config : {}
  const mode = cfg.guidanceMode === 'fast' || cfg.guidanceMode === 'rigorous' ? cfg.guidanceMode : 'standard'
  const baseLines =
    mode === 'fast'
      ? FAST_GUIDANCE_LINES
      : mode === 'rigorous'
        ? RIGOROUS_GUIDANCE_LINES
        : GUIDANCE_LINES

  const label = cfg.profileLabel || (cfg.activeProfile === 'light' ? '轻量' : cfg.activeProfile === 'strict' ? '严格' : '标准')
  const sa = cfg.subagents && typeof cfg.subagents === 'object' ? cfg.subagents : {}
  const hasSubagentCfg =
    typeof sa.maxWorkerSubagents === 'number' ||
    typeof sa.reviewSubagentCount === 'number' ||
    typeof cfg.reviewTier === 'string'

  if (!hasSubagentCfg) {
    return baseLines.join('\n')
  }

  const maxWorkers = Number.isInteger(sa.maxWorkerSubagents) ? sa.maxWorkerSubagents : 2
  const reviewCount = Number.isInteger(sa.reviewSubagentCount) ? sa.reviewSubagentCount : 1
  const reviewTier = Object.prototype.hasOwnProperty.call(REVIEW_TIER_DESC, cfg.reviewTier) ? cfg.reviewTier : 'L2'

  const workerRule =
    maxWorkers <= 0
      ? '- 执行子代理上限：0（由主会话直接完成，不派生执行子代理）。'
      : `- 执行子代理上限：最多并行派生 ${maxWorkers} 个执行子代理分担独立子任务（单层扁平，严禁嵌套派生孙代理）。`

  const reviewRule =
    reviewCount <= 0
      ? '- 独立审查子代理数：0（收口阶段不派生独立审查子代理，由主会话按下方审查深度自查）。'
      : mode !== 'rigorous'
        ? `- 独立审查子代理数：最多 ${reviewCount} 个（单模块或 ≤8 个文件的小规模修复无需派生独立审查子代理，由主会话合批自查后直接收口；仅多模块复杂改动时派生只读审查子代理，且要求其 1 轮并发读码、3 轮内快收口、仅真实 Blocker 才返工，不为 Minor/风格建议多轮返工）。`
        : `- 独立审查子代理数：收口前派生 ${reviewCount} 个独立只读审查子代理（要求其第 1 轮并发读齐目标文件、第 2 轮用单条内联命令跑完所有边界/复现检查、第 3 轮直接输出 Blocker/Major/Minor 结论，3 轮内快收口；仅带真实复现证据的 Blocker/Major 才返工，不为 Minor/风格建议返工；审查深度见下）。`

  const depthRule = `- 审查深度档位：${REVIEW_TIER_DESC[reviewTier]}`

  return [
    ...baseLines,
    '',
    `当前任务档位：${label}（可在对话中随时切换，以最新配置为准）`,
    '子代理与审查策略：',
    workerRule,
    reviewRule,
    depthRule,
  ].join('\n')
}
