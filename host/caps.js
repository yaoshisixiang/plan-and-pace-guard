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
  ['systemPromptSection', (c) => typeof readOptionalService(c, 'systemPrompt')?.section === 'function'],
  ['toolsRegister', (c) => typeof c?.tools?.register === 'function'],
  ['toolsGet', (c) => typeof c?.tools?.get === 'function'],
  ['toolsExecutable', (c) => typeof c?.tools?.executable === 'function'],
  ['toolsGuard', (c) => typeof c?.tools?.guard === 'function'],
  ['toolsDefinitions', (c) => typeof c?.tools?.definitions === 'function'],
  ['toolsSchemas', (c) => typeof c?.tools?.schemas === 'function'],
  ['onPreExecute', (c) => typeof c?.on === 'function'],
  ['onPostExecute', (c) => typeof c?.on === 'function'],
  ['llmCreateUserMessage', (c) => typeof c?.llm?.createUserMessage === 'function'],
  // 可选服务必须走 ctx.get，不能用属性访问：未在 inject 里声明时 cordis 会直接抛
  ['webServerRoute', (c) => typeof readOptionalService(c, 'webServer')?.register === 'function'],
]

/**
 * 读一个**可选**服务。顺序固定：
 *   1. `ctx.get(name)` —— cordis 官方的「无 inject 读法」，服务缺失时安静返回 undefined，
 *      也是 `startSideEffects` 读可选服务用的同一入口。首选。
 *   2. `ctx[name]` 属性访问 —— 只对手写测试桩有效。真 cordis 上访问未声明且未提供的
 *      服务会抛 `cannot get property "x" without inject`，所以必须留在最后并包起来。
 *
 * 之所以不把这些服务写进 `inject`：inject 里的是硬依赖，缺了 cordis 根本不加载本插件；
 * 而这些能力（HTTP 路由、数据目录）在无头宿主上本来就该缺。
 *
 * @returns {any} 服务实例，或 undefined
 */
export function readOptionalService(ctx, name) {
  try {
    const got = ctx?.get?.(name)
    if (got !== undefined && got !== null) return got
  } catch { /* fall through */ }
  try {
    const value = ctx?.[name]
    if (value !== undefined && value !== null) return value
  } catch { /* noop */ }
  return undefined
}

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
 *
 * 顺带探测数据目录：宿主的 ctx 上没有统一的 plugin-data 助手，只能按
 * `DSH_HOME/plugin-data/<插件名>` 拼。探测不到就让 `dataDir` 为 null，
 * 调用方据此降级为纯内存态。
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
    dataDir: probeDataDir(ctx),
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

/**
 * 数据目录探测。两种来源语义不同，必须分开：
 *   - `ctx.pluginDataDir` / `ctx.paths.pluginData` 已经指向「本插件的数据目录」，原样采用；
 *   - `DSH_HOME` 是宿主根目录，需要往下拼 `plugin-data/<插件名>`。
 * 全都拿不到时返回 null，调用方降级为纯内存态。
 *
 * cordis 的 ctx 是代理对象，读未在 `inject` 里声明的属性会**直接抛错**，
 * 所以每一次属性访问都必须单独 try/catch，不能被一处的异常连累整条探测链。
 */
function safeGet(read) {
  try {
    const value = read()
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
  } catch {
    return null
  }
}

function probeDataDir(ctx) {
  for (const direct of [
    safeGet(() => ctx?.pluginDataDir),
    safeGet(() => ctx?.paths?.pluginData),
  ]) {
    if (direct) return direct.replace(/[\\/]+$/, '')
  }
  const homes = [
    safeGet(() => ctx?.env?.DSH_HOME),
    safeGet(() => (typeof process !== 'undefined' ? process?.env?.DSH_HOME : undefined)),
  ]
  for (const home of homes) {
    if (!home) continue
    const root = home.replace(/[\\/]+$/, '')
    if (/plan-and-pace-guard$/.test(root)) return root
    if (/[\\/]plugin-data$/.test(root)) return `${root}${sep()}plan-and-pace-guard`
    return `${root}${sep()}plugin-data${sep()}plan-and-pace-guard`
  }
  return null
}

function sep() {
  return typeof process !== 'undefined' && process.platform === 'win32' ? '\\' : '/'
}

export const CAP_KEYS = PROBES.map(([k]) => k)
