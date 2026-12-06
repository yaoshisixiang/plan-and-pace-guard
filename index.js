/**
 * plan-and-pace-guard 入口（薄层）。
 *
 * 只做三件事：声明 name / inject、把 config 交给 adapter、让 adapter 自己挂到
 * cordis 生命周期上。业务判断全部在 core/，宿主接触全部在 host/。
 */

import { createAdapter } from './host/adapter.js'

export const name = 'plan-and-pace-guard'
export const inject = ['tools', 'systemPrompt']

export function apply(ctx, config) {
  try {
    const adapter = createAdapter(ctx, config)
    adapter.mount(ctx)
    // 返回值供测试与调试读取运行时状态；cordis 忽略 apply 的返回值
    return adapter
  } catch (e) {
    // 适配器构建失败也不许拖垮宿主启动
    try { globalThis.console?.error?.(`[plan-and-pace-guard] apply failed: ${e?.message}`) } catch { /* noop */ }
    return undefined
  }
}
