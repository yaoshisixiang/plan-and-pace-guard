/**
 * submit_plan 的输出契约（DSH 0.2.2-rc.5 起 output {schema, render} 必填）。纯数据 + 纯函数。
 */

export const PLAN_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    message: { type: 'string' },
  },
  required: ['ok', 'message'],
}

export function renderPlanOutput(_args, value) {
  const message = value && typeof value.message === 'string' ? value.message : ''
  return [{ type: 'text', text: message }]
}
