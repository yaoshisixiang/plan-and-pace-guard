/**
 * submit_plan 的参数与输出 schema。纯数据。
 */

export const PLAN_TOOL = 'submit_plan'

export const PLAN_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goal: { type: 'string', description: '本次修改或排查的明确目标（1-2句话）' },
    filesToRead: {
      type: 'array',
      items: { type: 'string' },
      description: '动手前需要先并行读取核对的文件列表（可选）',
    },
    filesToModify: {
      type: 'array',
      items: { type: 'string' },
      description: '计划修改或新建的代码文件路径列表',
    },
    verifyCmd: { type: 'string', description: '改完后用于一次验收的真实命令或方法' },
  },
  required: ['goal', 'filesToModify', 'verifyCmd'],
}

export const PLAN_DESCRIPTION = '通过 write/edit/apply_patch/str_replace_editor 修改或新建代码文件前，提交简短执行计划（目标、待读文件、拟改文件、验收命令）。'

export const PLAN_MESSAGE = 'Plan recorded. Proceed with batched reads/edits and run your verification command.'
