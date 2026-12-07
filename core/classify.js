/**
 * 工具分类、路径归一、结果文本提取。
 * 纯函数，不接触宿主；允许 node:path / node:crypto 这类纯计算依赖。
 */

import os from 'node:os'
import path from 'node:path'

export const PLAN_TOOL = 'submit_plan'

export const CODE_EXTS = new Set([
  '.py', '.ps1', '.sh', '.bat', '.cmd',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.vbs', '.psm1',
  '.go', '.rs', '.java', '.kt', '.kts', '.cs',
  '.c', '.h', '.cpp', '.cc', '.hpp',
  '.rb', '.php', '.swift', '.scala', '.vue', '.svelte', '.lua', '.dart', '.zig',
])

export const MUTATE_TOOLS = new Set([
  'write', 'edit', 'ops_write', 'ops_write_file', 'ops_edit_file', 'apply_patch', 'str_replace_editor',
])

export const READONLY_TOOLS = new Set([
  'read', 'grep', 'glob', 'read_image', 'list_agents', 'acp_status', 'search_context',
  'mcp__fast__quick_outline', 'mcp__fast__batch_search', 'mcp__fast__read_slices',
])

export const SHELL_TOOLS = new Set([
  'pwsh', 'bash', 'fl_bash', 'ops_bash', 'shell', 'terminal_send', 'run_code', 'exec',
])

export const DEFAULT_ENV_NOISE_RE = /(SSL|EOF occurred|connectionpool|ModuleNotFoundError|No module named|Could not resolve|getaddrinfo|ERR_OUT_OF_RANGE|Temporary failure)/i

/**
 * 把配置里的增量工具名并入内置集合，得到本次运行用的三张表。
 * 内置集合保持为只读常量，不就地修改。
 */
export function buildToolsets(config) {
  const extra = config?.toolsets ?? {}
  const merge = (base, add) => {
    const s = new Set(base)
    for (const name of add ?? []) s.add(name)
    return s
  }
  return {
    mutate: merge(MUTATE_TOOLS, extra.extraMutate),
    readonly: merge(READONLY_TOOLS, extra.extraReadonly),
    shell: merge(SHELL_TOOLS, extra.extraShell),
  }
}

export function buildEnvNoiseRe(config) {
  const patterns = config?.envNoisePatterns
  if (!Array.isArray(patterns) || patterns.length === 0) return DEFAULT_ENV_NOISE_RE
  const valid = patterns.filter((p) => typeof p === 'string' && p.length > 0)
  if (valid.length === 0) return DEFAULT_ENV_NOISE_RE
  try {
    return new RegExp(valid.join('|'), 'i')
  } catch {
    return DEFAULT_ENV_NOISE_RE
  }
}

export function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      return {}
    }
  }
  return {}
}

export function normalizePath(p) {
  if (typeof p !== 'string') return ''
  const trimmed = p.trim()
  if (!trimmed) return ''
  try {
    return path.resolve(trimmed).toLowerCase()
  } catch {
    return ''
  }
}

export function extractTargetPaths(args, toolName) {
  if (toolName === 'apply_patch' && typeof args?.input === 'string') {
    const out = []
    const re = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):\s*(.+)$/gm
    let m
    while ((m = re.exec(args.input)) !== null) {
      const np = normalizePath(m[1])
      if (np) out.push(np)
    }
    return out
  }
  for (const key of ['file_path', 'path', 'filePath', 'target_file', 'filename']) {
    const val = args?.[key]
    if (typeof val === 'string' && val.trim()) {
      const np = normalizePath(val)
      if (np) return [np]
    }
    if (Array.isArray(val)) {
      const out = val
        .filter((item) => typeof item === 'string' && item.trim())
        .map((item) => normalizePath(item))
        .filter(Boolean)
      if (out.length > 0) return out
    }
  }
  return []
}

export function isCodeFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  const ext = path.extname(filePath).toLowerCase()
  return CODE_EXTS.has(ext)
}

export function isTempScriptPath(filePath) {
  if (!isCodeFile(filePath)) return false
  const norm = normalizePath(filePath)
  if (!norm) return false
  const tmpNorm = normalizePath(os.tmpdir())
  if (tmpNorm && (norm === tmpNorm || norm.startsWith(tmpNorm + path.sep))) return true
  return /[\\/]appdata[\\/]local[\\/]temp[\\/]/i.test(norm) || /^\/(?:tmp|var\/tmp)[\\/]/i.test(norm)
}

export function basenameOf(filePath) {
  if (!filePath || typeof filePath !== 'string') return ''
  try {
    return path.basename(filePath)
  } catch {
    return ''
  }
}

export function extractText(result) {
  const c = result?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }
  return ''
}

export function isCommandFailed(result, text) {
  if (result?.isError === true) return true
  const m = /\[exit code:\s*(-?\d+)\]/.exec(typeof text === 'string' ? text : '')
  return m ? m[1] !== '0' : false
}

export function isGuardBlockResult(result, text) {
  if (result?.isError !== true) return false
  if (typeof text === 'string' && text.includes('[plan-and-pace-guard]')) return true
  const errMsg = result?.error?.message
  return typeof errMsg === 'string' && errMsg.includes('[plan-and-pace-guard]')
}
