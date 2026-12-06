/**
 * 配置持久化：读写 `<DSH_HOME>/plugin-data/plan-and-pace-guard/config.json`。
 *
 * 属于 host/ 层，允许碰 fs 与环境变量；不碰 ctx 之外的主机服务。
 * 所有失败都软降级：读不到就退回只有内存态，写不进就只热更新内存，
 * 一律只打 warning，绝不抛给 apply。
 *
 * 路径来源按顺序探测：
 *   1. 显式传入的 dataDir（测试注入）
 *   2. `process.env.DSH_HOME`
 *   3. `~/.dsh`
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PLUGIN_ID = 'plan-and-pace-guard'
export const DATA_DIR_NAME = 'plugin-data'
export const CONFIG_FILE_NAME = 'config.json'

/** 解析 DSH 根目录；返回 null 表示无法确定。 */
function resolveDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (fromEnv) return fromEnv
  try {
    const home = os.homedir()
    if (typeof home === 'string' && home.length > 0) return path.join(home, '.dsh')
  } catch { /* noop */ }
  return null
}

/**
 * 解析本插件的配置目录。
 * @param {string} [dataDir] 显式覆盖（测试用），应指向 `.../plugin-data/plan-and-pace-guard`
 * @returns {string | null}
 */
export function resolveDataDir(dataDir) {
  if (typeof dataDir === 'string' && dataDir.trim().length > 0) return path.resolve(dataDir.trim())
  const home = resolveDshHome()
  if (!home) return null
  return path.join(path.resolve(home), DATA_DIR_NAME, PLUGIN_ID)
}

/**
 * 读取磁盘上的配置补丁。
 * @param {{dataDir?: string, log?: {warn: Function}}} [options]
 * @returns {{config: object | null, path: string | null, error: string | null}}
 *   `config` 为 null 表示没有可用文件（不存在 / 不可读 / 不是合法对象）。
 */
export function loadConfigFile(options = {}) {
  const warn = typeof options.log?.warn === 'function' ? options.log.warn : () => {}
  const dir = resolveDataDir(options.dataDir)
  if (!dir) return { config: null, path: null, error: 'no dsh home' }
  const file = path.join(dir, CONFIG_FILE_NAME)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    // ENOENT 是首次运行的正常状态，不吵
    if (e?.code !== 'ENOENT') warn(`[${PLUGIN_ID}] 读取 ${CONFIG_FILE_NAME} 失败，改用内存态：${e?.message}`)
    return { config: null, path: file, error: e?.code === 'ENOENT' ? null : (e?.message ?? 'read failed') }
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warn(`[${PLUGIN_ID}] ${CONFIG_FILE_NAME} 不是对象，忽略`)
      return { config: null, path: file, error: 'not an object' }
    }
    return { config: parsed, path: file, error: null }
  } catch (e) {
    warn(`[${PLUGIN_ID}] ${CONFIG_FILE_NAME} 解析失败，忽略：${e?.message}`)
    return { config: null, path: file, error: e?.message ?? 'parse failed' }
  }
}

/**
 * 原子写入配置补丁：先写临时文件再 rename，避免半截 JSON。
 * @param {object} config 已归一化的完整配置
 * @param {{dataDir?: string, log?: {warn: Function}}} [options]
 * @returns {{ok: boolean, path: string | null, error: string | null}}
 */
export function saveConfigFile(config, options = {}) {
  const warn = typeof options.log?.warn === 'function' ? options.log.warn : () => {}
  const dir = resolveDataDir(options.dataDir)
  if (!dir) return { ok: false, path: null, error: 'no dsh home' }
  const file = path.join(dir, CONFIG_FILE_NAME)
  const tmp = `${file}.tmp-${process.pid}`
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true, path: file, error: null }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* noop */ }
    warn(`[${PLUGIN_ID}] 写入 ${CONFIG_FILE_NAME} 失败，仅内存生效：${e?.message}`)
    return { ok: false, path: file, error: e?.message ?? 'write failed' }
  }
}
