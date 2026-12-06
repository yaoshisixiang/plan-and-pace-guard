/**
 * 能力探测：只做「存在性 + 形状」，不做「行为」。
 * 行为验证交给 test/canary.mjs。
 *
 * 本文件属于 host/ 层，是允许出现 ctx.tools / ctx.on( / ctx.systemPrompt 的地方之一。
 * 所有探测都必须吞掉异常：探测本身失败等同于「能力缺失」，不得抛给宿主。
 */

const PROBES = [
  ['effect', (c) => typeof c?.effect === 'function'],
  ['logger', (c) => typeof c?.logger?.warn === 'function'],
  ['systemPromptSection', (c) => typeof c?.systemPrompt?.section === 'function'],
  ['toolsRegister', (c) => typeof c?.tools?.register === 'function'],
  ['toolsGet', (c) => typeof c?.tools?.get === 'function'],
  ['toolsExecutable', (c) => typeof c?.tools?.executable === 'function'],
  ['toolsGuard', (c) => typeof c?.tools?.guard === 'function'],
  ['toolsDefinitions', (c) => typeof c?.tools?.definitions === 'function'],
  ['toolsSchemas', (c) => typeof c?.tools?.schemas === 'function'],
  ['onPreExecute', (c) => typeof c?.on === 'function'],
  ['onPostExecute', (c) => typeof c?.on === 'function'],
  ['llmCreateUserMessage', (c) => typeof c?.llm?.createUserMessage === 'function'],
]

/**
 * @returns {{caps: Record<string, boolean>, missing: string[]}}
 */
export function probeCaps(ctx) {
  const caps = {}
  const missing = []
  for (const [key, probe] of PROBES) {
    let value = false
    try {
      value = probe(ctx) === true
    } catch {
      value = false
    }
    caps[key] = value
    if (!value) missing.push(key)
  }
  return { caps, missing }
}

/**
 * 组装一个不会抛的 logger。宿主 logger 缺失时退到 console，且 console 也被包住。
 */
export function createLogger(ctx) {
  const viaHost = (level) => (message) => {
    try {
      const fn = ctx?.logger?.[level]
      if (typeof fn === 'function') {
        fn.call(ctx.logger, message)
        return
      }
    } catch { /* fall through */ }
  }
  const warn = viaHost('warn')
  const error = viaHost('error')
  return {
    warn(message) {
      warn(message)
      try { globalThis.console?.warn?.(message) } catch { /* noop */ }
    },
    error(message) {
      error(message)
      try { globalThis.console?.error?.(message) } catch { /* noop */ }
    },
  }
}

export const CAP_KEYS = PROBES.map(([k]) => k)
