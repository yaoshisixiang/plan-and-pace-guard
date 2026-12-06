/**
 * 静态节奏引导文案。纯函数，不接触宿主。
 */

export const GUIDANCE_LINES = [
  '工作节奏规范：',
  '1) 同时查多个互不相关的文件时，在同一条消息里并发发出多个只读调用，不要一轮只读一个。',
  '2) 通过 write/edit/apply_patch/str_replace_editor 修改或新建代码文件（.py/.js/.mjs/.ts/.ps1/.sh 等）前，先调用 submit_plan 简要定盘（目标、待读、拟改文件、验收命令）再动手。',
  '3) 若收到节奏纠偏提示，立即停步复盘根因或合并批处理，不要连续试错或碎步读取。',
  '4) 合并同类或互不依赖的验证命令到单条 Shell 脚本一次执行，避免“先重定向到日志文件、下一轮再读取”的拆步串行。',
  '5) 同一报错换两种修法仍失败时，立即停手列出共同假设并跑最小只读探针验证真假，禁止盲目第三次试错；声称修好或完成前必须附真实命令与输出证据。',
]

export const STATIC_GUIDANCE = GUIDANCE_LINES.join('\n')

export function renderGuidance(_config) {
  return STATIC_GUIDANCE
}
