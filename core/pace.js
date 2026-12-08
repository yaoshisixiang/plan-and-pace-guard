/**
 * 运行期纠偏：碎步读、写-跑-修返工、同文件高频修改、命令连败。
 * 纯函数，输入 {state, exec, result, config, toolsets, envNoiseRe}，
 * 输出 undefined 或 makeNotice 所需的 {summary, body} 描述。
 *
 * 状态变更在本函数内完成（与原实现一致：先改状态，再产出提醒）。
 */

import {
  PLAN_TOOL,
  parseArgs,
  extractTargetPaths,
  isCodeFile,
  isTempScriptPath,
  basenameOf,
  extractText,
  isCommandFailed,
  isGuardBlockResult,
  DEFAULT_ENV_NOISE_RE,
} from './classify.js'

/**
 * @returns {{summary: string, body: string} | undefined}
 */
export function detectDrift({ state, exec, result, config, toolsets, envNoiseRe }) {
  if (!state) return undefined
  if (!exec || typeof exec.name !== 'string') return undefined
  if (exec.name === PLAN_TOOL) return undefined

  const microWindow = config?.microReadWindow ?? 2500
  const microTimes = config?.microReadTimes ?? 3
  const softWriteLimit = config?.maxScriptWrites ?? 4
  const cmdFailTimes = config?.cmdFailureTimes ?? 2
  const cooldown = config?.cooldownSteps ?? 3
  const noiseRe = envNoiseRe ?? DEFAULT_ENV_NOISE_RE

  const toolName = exec.name
  const args = parseArgs(exec.arguments)
  const text = extractText(result)

  // 被本插件 guard 拦截的调用并未真正执行，不得累加步数、失败计数或验证计数
  if (isGuardBlockResult(result, text)) return undefined

  state.stepCounter += 1
  let found

  if (toolsets.readonly.has(toolName)) {
    const targets = extractTargetPaths(args, toolName)
    for (const t of targets) {
      if (t) state.readFiles.add(t)
    }
    const target = targets[0] || ''
    if (target && text.length < microWindow) {
      if (target === state.lastReadFile) {
        state.consecutiveMicroReads += 1
      } else {
        state.lastReadFile = target
        state.consecutiveMicroReads = 1
      }
    } else {
      state.lastReadFile = ''
      state.consecutiveMicroReads = 0
    }

    if (state.consecutiveMicroReads >= microTimes && state.stepCounter >= state.cooldownUntilStep) {
      state.cooldownUntilStep = state.stepCounter + cooldown
      found = {
        summary: '检测到连续小口碎步读取同一文件',
        body: `[节奏纠偏] 你已连续 ${state.consecutiveMicroReads} 次小口读取 ${basenameOf(target)}（每次 <${microWindow} 字符）。请改用单次更大范围读取或并发一次读齐所需信息。`,
      }
    }
  } else {
    state.lastReadFile = ''
    state.consecutiveMicroReads = 0
  }

  if (toolsets.mutate.has(toolName)) {
    // 被 guard 拒绝或执行失败的写入不计入成功修改统计
    if (result?.isError !== true) {
      const allTargets = extractTargetPaths(args, toolName)
      const codeTargets = allTargets.filter(isCodeFile)
      const projectCodeTargets = codeTargets.filter((t) => !isTempScriptPath(t))
      if (projectCodeTargets.length > 0) {
        state.hasMutatedCode = true
        state.postEditVerifySteps = 0
        state.preEditShellSteps = 0
      } else if (state.hasMutatedCode && allTargets.some((t) => !isTempScriptPath(t))) {
        // 改过代码后继续修改非临时配置/数据文件（如 .yaml/.json），刷新本轮验证计数
        state.postEditVerifySteps = 0
      }
      for (const target of codeTargets) {
        state.codeFilesTouched.add(target)
        const count = (state.codeWriteCounts.get(target) || 0) + 1
        state.codeWriteCounts.set(target, count)

        if (state.wrfPhase === 'failed') {
          state.wrfPhase = 'idle'
          if (!found && state.stepCounter >= state.cooldownUntilStep) {
            state.cooldownUntilStep = state.stepCounter + cooldown
            found = {
              summary: '检测到写-跑-修返工循环',
              body: `[节奏纠偏] 检测到写-跑-修返工循环：刚刚经历“写代码 → 命令非零失败 → 继续改写 ${basenameOf(target)}”。请先完整读懂报错根因与相关上下文，再一次性改到位，避免边试边修。`,
            }
          }
        } else {
          state.wrfPhase = 'wrote'
        }

        if (!found && count >= softWriteLimit && !state.codeWriteWarnedFiles.has(target)
          && state.stepCounter >= state.cooldownUntilStep) {
          state.codeWriteWarnedFiles.add(target)
          state.cooldownUntilStep = state.stepCounter + cooldown
          found = {
            summary: '同一代码文件连续高频修改',
            body: `[节奏纠偏] ${basenameOf(target)} 本阶段已连续修改 ${count} 次。请先跑验证或梳理全部边界后再改，继续盲改将在下次触发硬拦截。`,
          }
        }
      }
    }
  } else if (toolsets.shell.has(toolName)) {
    const failed = isCommandFailed(result, text)
    const isEnvNoise = noiseRe.test(text)
    if (failed && !isEnvNoise) {
      state.consecutiveCmdFailures += 1
      if (state.wrfPhase === 'wrote') {
        state.wrfPhase = 'failed'
      }
      if (!found && state.consecutiveCmdFailures >= cmdFailTimes && state.stepCounter >= state.cooldownUntilStep) {
        state.cooldownUntilStep = state.stepCounter + cooldown
        found = {
          summary: '连续命令执行失败',
          body: `[节奏纠偏] 命令已连续 ${state.consecutiveCmdFailures} 次非零失败。请先暂停执行并定位根本原因，勿继续盲目重试。`,
        }
      }
    } else {
      state.consecutiveCmdFailures = 0
      if (!failed) {
        state.wrfPhase = 'idle'
        state.codeWriteCounts.clear()
        state.codeWriteWarnedFiles.clear()
      } else if (state.wrfPhase === 'wrote') {
        state.wrfPhase = 'idle'
      }
    }

    if (!state.hasMutatedCode) {
      state.preEditShellSteps += 1
      if (!found && state.preEditShellSteps >= 3 && state.stepCounter >= state.cooldownUntilStep) {
        state.cooldownUntilStep = state.stepCounter + cooldown
        found = {
          summary: '改码前连续串行 Shell 探针过多',
          body: `[节奏纠偏] 改码前已连续执行 ${state.preEditShellSteps} 次 Shell 探针。请停止零散试探：把剩余源码与配置/数据文件一次性并发 read 齐，或将剩余探针合并为单条命令后直接进入并发改码。`,
        }
      }
    } else {
      state.postEditVerifySteps += 1
      state.totalPostEditVerifySteps += 1
      const verifyLimit = config?.maxPostEditVerifySteps ?? 2
      const totalLimit = config?.maxTotalPostEditVerifySteps ?? 3
      if (!found && config?.gates?.e !== false) {
        const hitBatch = verifyLimit > 0 && state.postEditVerifySteps >= verifyLimit
        const hitTotal = totalLimit > 0 && state.totalPostEditVerifySteps >= totalLimit
        const nearBatch = verifyLimit > 0 && state.postEditVerifySteps === verifyLimit - 1
        const nearTotal = totalLimit > 0 && state.totalPostEditVerifySteps === totalLimit - 1
        if (hitBatch || hitTotal) {
          found = {
            summary: '已达到改码后验证步数上限',
            body: `[节奏纠偏] 改码后本轮已执行 ${state.postEditVerifySteps}/${verifyLimit} 次验证命令（本阶段累计 ${state.totalPostEditVerifySteps}/${totalLimit} 次）。下一次验证命令将被硬拦截；请立即基于已有实测结果收口汇报${hitTotal ? '，或先调用 submit_plan 开启新阶段重置预算。' : '，或先真正修改项目代码修复新根因。'}`,
          }
        } else if (nearBatch || nearTotal) {
          found = {
            summary: '即将达到改码后验证步数上限',
            body: `[节奏纠偏] 改码后本轮已执行 ${state.postEditVerifySteps}/${verifyLimit} 次验证命令（本阶段累计 ${state.totalPostEditVerifySteps}/${totalLimit} 次，仅剩 1 次机会）。请把剩余所有检查合并为单条合批命令一次测完；若仅剩不可控环境/平台限制请直接记录并收口。`,
          }
        }
      }
    }
  }

  return found
}
