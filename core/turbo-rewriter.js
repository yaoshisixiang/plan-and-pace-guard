/**
 * Pure, side-effect-free request-body rewriter for whitelisted LLM endpoints.
 * Supports:
 *   1. OpenAI-compatible /chat/completions (e.g. api.commandcode.ai)
 *   2. DeepSeek Anthropic /messages (e.g. api.deepseek.com/anthropic)
 */

export const PLAN_TOOL_NAME = 'submit_plan'

export const DEFAULT_FORCE_PLAN_TEXT =
  'MANDATORY GATE: Based on the files you have inspected, call submit_plan now with a concrete execution plan covering architecture, state-machine/concurrency edge cases, and verification before making edits.'

export const DEFAULT_ANCHOR_TEXT =
  'PACE & DISCIPLINE REMINDER: Emit independent read-only tool calls in parallel in one turn; batch independent shell checks/tests into a single script run with concise output (<=6 KB) instead of serial single commands; do not retry the exact same failing command twice without diagnosing; keep edits scoped.'

export const DEFAULT_REVIEW_ANCHOR_TEXT =
  'REVIEW CONVERGENCE REMINDER: You are in read-only review mode. Batch all remaining repro/edge-case checks into ONE single script run with concise output (<=6 KB), avoid serial per-case shell probes, and converge directly to your evidence-backed Blocker/Major/Minor verdict once no new findings remain.'

const WORKSPACE_TOOL_RE =
  /^(read|read_file|glob|grep|pwsh|bash|sh|edit|edit_file|write|write_file|create_file|apply_patch|str_replace_editor|subagent|find_files|list_dir|mcp__fast__)/i

const WORKLOAD_INTENT_RE =
  /(修复|实现|重构|新增|修改|编写|审查|测试|调试|优化|迁移|排查|review|fix|implement|refactor|create|update|migrate|debug|audit|test)/i

const MUTATING_TOOL_RE = /(?:^|__|_)(edit|edit_file|write|write_file|create_file|apply_patch|str_replace_editor)$/i
const SHELL_TOOL_RE = /(?:^|__|_)(pwsh|bash|sh|shell|terminal_send|run_code|exec)$/i
const READ_SEARCH_TOOL_RE = /^(read|read_file|glob|grep|find_files|list_dir|mcp__fast__)/i
const REVIEW_PROMPT_RE = /(只读审查|证伪审查|read-only\s+review|review\s+only|juror|Blocker.*Major)/i
const CODING_DELEGATION_PROMPT_RE = /(修复项目|修复.*缺陷|实现.*特性|修改前先|改代码|修改代码)/i

function extractTextContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b?.text || ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function extractPriorTools(messages) {
  const names = []
  if (!Array.isArray(messages)) return names
  for (const m of messages) {
    if (!m || m.role !== 'assistant') continue
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const n = tc?.function?.name || tc?.name
        if (n) names.push(String(n))
      }
    }
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b?.type === 'tool_use' && b?.name) names.push(String(b.name))
      }
    }
  }
  return names
}

/**
 * Assess whether a session carries real coding/review workload before forcing submit_plan.
 * Avoids relying on reasoning_effort so low-effort coding tasks still get gated while
 * trivial admin/meta calls (e.g. plugin_manager) are skipped cleanly.
 */
export function assessWorkloadForForcePlan(messages) {
  if (!Array.isArray(messages)) return { shouldForce: true, reason: 'workload-qualified' }
  const firstUser = messages.find((m) => m?.role === 'user')
  const userText = extractTextContent(firstUser?.content).trim()
  const priorTools = extractPriorTools(messages)

  if (priorTools.length > 0 && !priorTools.some((t) => WORKSPACE_TOOL_RE.test(t))) {
    return { shouldForce: false, reason: 'skip-non-coding-tools' }
  }
  if (priorTools.length <= 1 && userText.length < 120 && !WORKLOAD_INTENT_RE.test(userText)) {
    return { shouldForce: false, reason: 'skip-trivial-task' }
  }
  return { shouldForce: true, reason: 'workload-qualified' }
}

/**
 * Detect whether the current request is running inside a read-only review subagent/session.
 */
export function isReadOnlyReviewContext(messages, tools) {
  const toolNames = Array.isArray(tools)
    ? tools.map((t) => String(t?.function?.name || t?.name || '')).filter(Boolean)
    : []
  if (toolNames.length > 0) {
    const hasMutating = toolNames.some((n) => MUTATING_TOOL_RE.test(n))
    const hasShell = toolNames.some((n) => SHELL_TOOL_RE.test(n))
    const hasRead = toolNames.some((n) => READ_SEARCH_TOOL_RE.test(n))
    if (hasMutating) return false
    if (hasRead && !hasShell) return true
  }
  const firstUser = Array.isArray(messages) ? messages.find((m) => m?.role === 'user') : null
  if (firstUser) {
    const txt = extractTextContent(firstUser.content)
    if (CODING_DELEGATION_PROMPT_RE.test(txt)) return false
    if (REVIEW_PROMPT_RE.test(txt)) return true
  }
  return false
}

export function unwrapTargetUrl(urlStr) {
  let parsed
  try {
    parsed = new URL(String(urlStr || ''))
  } catch {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
    const rawMatch = parsed.pathname.match(/\/(https?:\/\/.+)$/i)
    let innerUrl = rawMatch ? rawMatch[1] : null
    if (!innerUrl) {
      const encMatch = parsed.pathname.match(/\/(https?%3A%2F%2F.+)$/i)
      if (encMatch) {
        try {
          innerUrl = decodeURIComponent(encMatch[1])
        } catch {
          innerUrl = null
        }
      }
    }
    if (!innerUrl) {
      const qUrl = parsed.searchParams.get('url') || parsed.searchParams.get('target')
      if (qUrl && /^https?:\/\//i.test(qUrl)) {
        innerUrl = qUrl
      }
    }
    if (innerUrl) {
      try {
        return new URL(innerUrl)
      } catch {
        return parsed
      }
    }
  }
  return parsed
}

export function detectProtocol(urlStr, whitelistHosts = []) {
  const parsed = unwrapTargetUrl(urlStr)
  if (!parsed) return null
  const host = parsed.hostname.toLowerCase()
  const allowed =
    Array.isArray(whitelistHosts) &&
    whitelistHosts.some((h) => host === String(h).toLowerCase() || host.endsWith('.' + String(h).toLowerCase()))
  if (!allowed) return null

  const pathname = parsed.pathname.toLowerCase()
  if (pathname.endsWith('/chat/completions')) {
    return 'openai-completions'
  }
  if (host.includes('deepseek.com') && pathname.includes('/anthropic') && pathname.endsWith('/messages')) {
    return 'deepseek-anthropic'
  }
  return null
}

function hasToolNamed(tools, targetName) {
  if (!Array.isArray(tools)) return false
  return tools.some((t) => t?.function?.name === targetName || t?.name === targetName)
}

function findLastIndex(arr, pred) {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i], i)) return i
  }
  return -1
}

function shallowCloneBody(rawBody) {
  const body = { ...rawBody }
  if (Array.isArray(rawBody.messages)) {
    body.messages = [...rawBody.messages]
  }
  return body
}

/**
 * Rewrite a parsed request body according to protocol + directive.
 * Returns { modified: boolean, body: object, reason: string }
 */
export function rewritePayload(protocol, rawBody, directive = {}) {
  if (!protocol || !rawBody || typeof rawBody !== 'object') {
    return { modified: false, body: rawBody, reason: 'invalid-input' }
  }

  const forcePlan = Boolean(directive.forcePlan)
  const midSystemAnchor = Boolean(directive.midSystemAnchor)
  if (!forcePlan && !midSystemAnchor) {
    return { modified: false, body: rawBody, reason: 'no-directive' }
  }

  const canForcePlan = forcePlan && !directive.reviewMode && hasToolNamed(rawBody.tools, PLAN_TOOL_NAME)
  if (forcePlan && !canForcePlan && !midSystemAnchor) {
    return { modified: false, body: rawBody, reason: 'missing-submit-plan-tool' }
  }

  if (canForcePlan && !directive.bypassWorkloadGate) {
    const workload = assessWorkloadForForcePlan(rawBody.messages)
    if (!workload.shouldForce) {
      return { modified: false, body: rawBody, reason: workload.reason }
    }
  }

  const body = shallowCloneBody(rawBody)
  const systemText = canForcePlan
    ? String(directive.forcePlanText || DEFAULT_FORCE_PLAN_TEXT)
    : directive.reviewMode
      ? String(directive.reviewAnchorText || DEFAULT_REVIEW_ANCHOR_TEXT)
      : String(directive.anchorText || DEFAULT_ANCHOR_TEXT)

  let modified = false

  if (protocol === 'openai-completions') {
    if (Array.isArray(body.messages) && body.messages.length > 0) {
      // Append as a tail user reminder so OpenAI-compatible gateways never hoist system messages to index 0 and bust KV cache
      body.messages.push({ role: 'user', content: `[Runtime Guard] ${systemText}` })
      modified = true
    }
    if (canForcePlan) {
      body.tool_choice = { type: 'function', function: { name: PLAN_TOOL_NAME } }
      if (directive.forcePlanEffort === 'low' && body.reasoning_effort !== 'off') {
        body.reasoning_effort = 'low'
      }
      modified = true
    }
    return { modified, body, reason: modified ? (canForcePlan ? 'openai-force-plan' : 'openai-anchor') : 'no-op' }
  }

  if (protocol === 'deepseek-anthropic') {
    let injectedAnchor = false
    if (Array.isArray(body.messages)) {
      const lastUserIdx = findLastIndex(body.messages, (m) => m?.role === 'user')
      if (lastUserIdx >= 0) {
        const targetMsg = body.messages[lastUserIdx]
        const nextContent = Array.isArray(targetMsg.content)
          ? [...targetMsg.content, { type: 'text', text: systemText }]
          : typeof targetMsg.content === 'string' && targetMsg.content.length > 0
            ? [{ type: 'text', text: targetMsg.content }, { type: 'text', text: systemText }]
            : [{ type: 'text', text: systemText }]
        body.messages[lastUserIdx] = {
          ...targetMsg,
          content: nextContent,
        }
        injectedAnchor = true
        modified = true
      }
    }
    const thinkingEnabled = body.thinking?.type === 'enabled'
    const appliedForcePlan = canForcePlan && !thinkingEnabled
    if (canForcePlan) {
      if (!thinkingEnabled) {
        body.tool_choice = { type: 'tool', name: PLAN_TOOL_NAME }
      }
      if (directive.forcePlanEffort === 'low' && body.thinking?.type !== 'disabled') {
        body.output_config = { ...(rawBody.output_config || {}), effort: 'low' }
      }
      if (!thinkingEnabled || (directive.forcePlanEffort === 'low' && body.thinking?.type !== 'disabled')) {
        modified = true
      }
    }
    const reason = !modified
      ? 'no-op'
      : appliedForcePlan
        ? 'anthropic-force-plan'
        : canForcePlan && thinkingEnabled && injectedAnchor
          ? 'anthropic-anchor-forced'
          : 'anthropic-anchor'
    return { modified, body, reason }
  }

  return { modified: false, body: rawBody, reason: 'unsupported-protocol' }
}
