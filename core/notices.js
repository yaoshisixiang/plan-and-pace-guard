/**
 * 提醒消息构造：把一段描述变成一个宿主可消费的 UserMessage 形状。
 * 纯函数，不接触宿主。
 *
 * id 必须是字符串：宿主 createUserMessage 的入参禁止传 id，但 DSH 0.2.2-rc.5
 * 的会话持久化校验要求 user 消息带有效 id，所以由生产者自己补齐。
 */

import { randomUUID } from 'node:crypto'

const SUMMARY_MAX = 110

export function makeNotice(summary, body, opts = {}) {
  const text = typeof summary === 'string' ? summary : String(summary ?? '')
  const cleanSummary = text.length > SUMMARY_MAX ? text.slice(0, SUMMARY_MAX) : text
  const id = typeof opts.id === 'string' && opts.id.length > 0 ? opts.id : randomUUID()
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind: 'plan-and-pace-guard', form: 'notice', summary: cleanSummary },
  }
}

export const NOTICE_SUMMARY_MAX = SUMMARY_MAX
