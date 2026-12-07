/**
 * 5 秒契约金丝雀。
 *
 * 运行方式（必须用随装 DSH 的 node，才能读 asar）：
 *   $env:ELECTRON_RUN_AS_NODE='1'
 *   & '<dsh-install-dir>\DeepSeek Harness.exe' test/canary.mjs
 *
 * 目标：升级 DSH 之后 5 秒内知道「插件还能不能工作」。
 * 证的是「契约形状没变」，不是「guard 真的拦住了模型」；后者要跑一次真实会话。
 *
 * 退出码 0 = 15 条断言全绿；1 = 有失败，读 canary-report.json。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const START = Date.now()
const BUDGET_MS = 5000
const here = import.meta.dirname
const pkgRoot = path.resolve(here, '..')

/** 默认从当前可执行文件推导随装运行时，避免把本机绝对路径写进发布包。 */
function defaultInstallDir() {
  const exeDir = path.dirname(process.execPath)
  return path.join(exeDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
}

const INSTALL_DIR = process.env.DSH_INSTALL_DIR || defaultInstallDir()

const results = []
let runtimeVersion = 'unknown'
let ctx = null
let plugin = null
let hostCalls = null

function record(id, ok, detail) {
  results.push({ id, ok, detail })
  const mark = ok ? 'ok  ' : 'FAIL'
  console.log(`  ${mark} ${id}  ${detail}`)
}

async function assert(id, fn) {
  let detail = ''
  try {
    detail = await fn()
    record(id, true, detail ?? '')
  } catch (e) {
    record(id, false, e?.message ?? String(e))
  }
}

// —— 被切断的宿主替身：所有调用都被计数，dispose 后必须归零 ——
function createHost(dataDir) {
  const registered = new Map()
  const guards = []
  const postListeners = []
  const sections = []
  const disposers = []
  const warnings = []

  const ctx = {
    pluginDataDir: dataDir,
    effect(fn) {
      const d = fn()
      const release = typeof d === 'function' ? d : () => {}
      disposers.push(release)
      return release
    },
    logger: { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
    systemPrompt: {
      section(sec) {
        if (!Number.isFinite(sec.order)) throw new TypeError('order must be finite')
        sections.push(sec)
        return () => {
          const i = sections.indexOf(sec)
          if (i >= 0) sections.splice(i, 1)
        }
      },
    },
    tools: {
      register(def, options) {
        const out = def?.output
        if (!out || typeof out !== 'object' || typeof out.render !== 'function') {
          throw new TypeError(`tool "${def?.name}" must declare output { schema, render }`)
        }
        registered.set(def.name, def)
        void options
        return () => registered.delete(def.name)
      },
      get(name) {
        return registered.get(name)
      },
      executable(name) {
        return registered.get(name)
      },
      definitions() {
        return [...registered.values()]
      },
      schemas() {
        return [...registered.values()].map((d) => ({ name: d.name }))
      },
      guard(fn) {
        guards.push(fn)
        return () => {
          const i = guards.indexOf(fn)
          if (i >= 0) guards.splice(i, 1)
        }
      },
    },
    on(event, fn) {
      if (event === 'tools/post-execute') postListeners.push(fn)
      return () => {
        const i = postListeners.indexOf(fn)
        if (i >= 0) postListeners.splice(i, 1)
      }
    },
  }

  for (const name of ['read', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'pwsh', 'submit_plan']) {
    if (name !== 'submit_plan') registered.set(name, { name })
  }

  const calls = {
    registerCount: 0,
    guardCount: 0,
    sectionCount: 0,
    postCount: 0,
    firstDefinition: null,
  }

  const origRegister = ctx.tools.register
  ctx.tools.register = (def, options) => {
    calls.registerCount += 1
    if (!calls.firstDefinition) calls.firstDefinition = def
    return origRegister(def, options)
  }
  const origGuard = ctx.tools.guard
  ctx.tools.guard = (fn) => {
    calls.guardCount += 1
    return origGuard(fn)
  }
  const origSection = ctx.systemPrompt.section
  ctx.systemPrompt.section = (sec) => {
    calls.sectionCount += 1
    return origSection(sec)
  }
  const origOn = ctx.on
  ctx.on = (event, fn) => {
    if (event === 'tools/post-execute') calls.postCount += 1
    return origOn(event, fn)
  }

  return { ctx, calls, registered, guards, postListeners, sections, disposers, warnings }
}

function runGuard(host, exec) {
  let out
  for (const g of host.guards) {
    const res = g(exec)
    if (res instanceof Promise) throw new Error('guard must be synchronous')
    if (res !== undefined) { out = res; break }
  }
  return out
}

async function runPost(host, exec, result) {
  let idx = 0
  const next = async () => {
    if (idx >= host.postListeners.length) return { kind: 'accept', additionalContexts: [] }
    const fn = host.postListeners[idx++]
    return fn(exec, result, next)
  }
  return next()
}

async function main(dataDir) {
  // —— C01 运行时解析 ——
  let Context = null
  await assert('C01', async () => {
    const cordisUrl = pathToFileURL(path.join(path.resolve(INSTALL_DIR, '..'), 'cordis', 'lib', 'index.js')).href
    const mod = await import(cordisUrl)
    Context = mod.Context
    if (typeof Context !== 'function') throw new Error('Context is not a constructor')
    const pkg = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8'))
    runtimeVersion = pkg.version
    return `cordis Context ok, runtime ${runtimeVersion}`
  })

  plugin = await import(pathToFileURL(path.join(pkgRoot, 'index.js')).href)

  await assert('C02', async () => {
    if (!Array.isArray(plugin.inject)) throw new Error('inject is not an array')
    if (!plugin.inject.includes('tools')) throw new Error('inject missing tools')
    if (plugin.inject.includes('systemPrompt')) throw new Error('inject should not hard-require systemPrompt')
    return `inject = [${plugin.inject.join(', ')}]`
  })

  const prevFetch = globalThis.fetch
  const host = createHost(dataDir)
  hostCalls = host.calls

  let applyThrew = null
  try {
    plugin.apply(host.ctx, {})
  } catch (e) {
    applyThrew = e
  }
  if (applyThrew) throw new Error(`apply threw: ${applyThrew.message}`)

  await assert('C03', async () => {
    if (host.calls.registerCount < 1) throw new Error('tools.register was not called')
    const def = host.calls.firstDefinition
    if (!def?.output || typeof def.output !== 'object') throw new Error('definition.output missing')
    if (typeof def.output.render !== 'function') throw new Error('definition.output.render missing')
    if (!def.output.schema || typeof def.output.schema !== 'object') throw new Error('definition.output.schema missing')
    return `register x${host.calls.registerCount}, output { schema, render } present`
  })

  await assert('C04', async () => {
    const def = host.calls.firstDefinition
    if (typeof def.execute !== 'function') throw new Error('definition.execute is not a function')
    if (!def.parameters || typeof def.parameters !== 'object') throw new Error('definition.parameters is not an object')
    if (typeof def.name !== 'string' || def.name.length === 0) throw new Error('definition.name missing')
    return `${def.name}: execute/parameters ok`
  })

  await assert('C05', async () => {
    if (host.calls.guardCount !== 1) throw new Error(`tools.guard called ${host.calls.guardCount} times, expected 1`)
    const unknown = runGuard(host, { name: 'definitely_not_a_tool', arguments: {}, agent: { id: 'c05' } })
    if (unknown !== undefined) throw new Error('guard denied an unknown tool')
    return 'guard registered once, unknown tool allowed'
  })

  await assert('C06', async () => {
    const denial = runGuard(host, { name: 'write', arguments: { file_path: 'canary-fixtures/canary_gate_a.py' }, agent: { id: 'c06' } })
    if (typeof denial !== 'string' || denial.length === 0) throw new Error('gate A returned no denial')
    if (!denial.includes('submit_plan')) throw new Error('denial does not mention submit_plan')
    return denial.split('\n')[0].slice(0, 80)
  })

  await assert('C07', async () => {
    if (host.calls.sectionCount !== 1) throw new Error(`systemPrompt.section called ${host.calls.sectionCount} times`)
    const sec = host.sections[0]
    if (!Number.isFinite(sec.order)) throw new Error('section.order is not finite')
    const text = typeof sec.text === 'function' ? sec.text({}) : sec.text
    if (typeof text !== 'string' || !text.includes('submit_plan')) throw new Error('section text missing submit_plan')
    return `section "${sec.name}" order=${sec.order}`
  })

  await assert('C08', async () => {
    if (host.calls.postCount !== 1) throw new Error(`tools/post-execute registered ${host.calls.postCount} listeners`)
    return 'tools/post-execute listener registered once'
  })

  await assert('C09', async () => {
    const agent = { id: 'c09' }
    for (let i = 0; i < 2; i++) {
      await runPost(host, { name: 'read', arguments: { file_path: 'canary-fixtures/canary_micro.js' }, agent }, { content: [{ type: 'text', text: 'short' }] })
    }
    const hit = await runPost(host, { name: 'read', arguments: { file_path: 'canary-fixtures/canary_micro.js' }, agent }, { content: [{ type: 'text', text: 'short' }] })
    const list = hit?.additionalContexts
    if (!Array.isArray(list) || list.length !== 1) throw new Error('no additionalContexts produced')
    const notice = list[0]
    if (notice.role !== 'user') throw new Error(`role=${notice.role}`)
    if (notice.content?.[0]?.type !== 'text') throw new Error('content[0].type is not text')
    if (notice.source?.form !== 'notice') throw new Error('source.form is not notice')
    if (typeof notice.source.summary !== 'string') throw new Error('source.summary missing')
    if (notice.source.summary.length > 120) throw new Error(`summary too long: ${notice.source.summary.length}`)
    return `notice ok, summary ${notice.source.summary.length} chars`
  })

  await assert('C10', async () => {
    const agent = { id: 'c10' }
    const hit = await (async () => {
      await runPost(host, { name: 'read', arguments: { file_path: 'canary-fixtures/canary_id.py' }, agent }, { content: [{ type: 'text', text: 'x' }] })
      await runPost(host, { name: 'read', arguments: { file_path: 'canary-fixtures/canary_id.py' }, agent }, { content: [{ type: 'text', text: 'x' }] })
      return runPost(host, { name: 'read', arguments: { file_path: 'canary-fixtures/canary_id.py' }, agent }, { content: [{ type: 'text', text: 'x' }] })
    })()
    const notice = hit.additionalContexts?.[0]
    if (!notice) throw new Error('notice missing')
    if (typeof notice.id !== 'string' || notice.id.length < 16) throw new Error(`notice.id invalid: ${notice.id}`)
    return `id is string (${notice.id.length} chars)`
  })

  await assert('C11', async () => {
    const agent = { id: 'c11' }
    const fail = { isError: true, content: [{ type: 'text', text: 'AssertionError [exit code: 1]' }] }
    const ok = { content: [{ type: 'text', text: 'Ran 3 tests OK [exit code: 0]' }] }
    const first = await runPost(host, { name: 'pwsh', arguments: { command: 'pytest' }, agent }, fail)
    if ((first.additionalContexts ?? []).length !== 0) throw new Error('notice fired after a single failure')
    const second = await runPost(host, { name: 'pwsh', arguments: { command: 'pytest' }, agent }, fail)
    if ((second.additionalContexts ?? []).length !== 1) throw new Error('no notice after 2 consecutive failures')
    const okAgent = { id: 'c11ok' }
    const a = await runPost(host, { name: 'pwsh', arguments: { command: 'echo' }, agent: okAgent }, ok)
    const b = await runPost(host, { name: 'pwsh', arguments: { command: 'echo' }, agent: okAgent }, ok)
    if ((a.additionalContexts ?? []).length !== 0 || (b.additionalContexts ?? []).length !== 0) {
      throw new Error('successful result produced a notice')
    }
    return '2 failures -> notice, success -> none'
  })

  await assert('C12', async () => {
    const agent = { id: 'c12' }
    const submit = host.registered.get('submit_plan')
    if (!submit) throw new Error('submit_plan not registered')
    await submit.execute({ goal: 'canary', filesToModify: ['canary-fixtures/canary_c.py'], verifyCmd: 'echo' }, { agent })
    for (let i = 0; i < 4; i++) {
      const denied = runGuard(host, { name: 'edit', arguments: { file_path: 'canary-fixtures/canary_c.py' }, agent })
      if (denied !== undefined) throw new Error(`blocked too early at write #${i + 1}`)
      await runPost(host, { name: 'edit', arguments: { file_path: 'canary-fixtures/canary_c.py' }, agent }, { content: [{ type: 'text', text: 'ok' }] })
    }
    const fifth = runGuard(host, { name: 'edit', arguments: { file_path: 'canary-fixtures/canary_c.py' }, agent })
    if (typeof fifth !== 'string' || !fifth.includes('连续盲改拦截')) {
      throw new Error('5th write was not blocked: agent-scoped state lost')
    }
    return 'state per agent persisted, 5th write blocked'
  })

  await assert('C13', async () => {
    for (const d of host.disposers.splice(0)) {
      try { d() } catch { /* dispose 失败也算失败 */ }
    }
    if (host.registered.has('submit_plan')) throw new Error('submit_plan still registered')
    if (host.guards.length !== 0) throw new Error(`${host.guards.length} guards leaked`)
    if (host.sections.length !== 0) throw new Error(`${host.sections.length} sections leaked`)
    if (host.postListeners.length !== 0) throw new Error(`${host.postListeners.length} post listeners leaked`)
    if (globalThis.fetch !== prevFetch) throw new Error('globalThis.fetch was not restored after dispose')
    return 'register/guard/section/post-execute/fetch all released'
  })

  await assert('C14', async () => {
    const brokenDisposers = []
    const broken = {
      pluginDataDir: dataDir,
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') brokenDisposers.push(d)
        return () => {}
      },
      tools: {
        register() { throw new TypeError('output contract tightened') },
        get() { throw new Error('get exploded') },
        guard() { throw new Error('guard exploded') },
      },
      systemPrompt: {
        section() { throw new Error('duplicate section') },
      },
      on() { throw new Error('event bus exploded') },
    }
    try {
      plugin.apply(broken, {})
      plugin.apply({}, {})
      plugin.apply(undefined, undefined)
    } finally {
      while (brokenDisposers.length > 0) {
        try { brokenDisposers.pop()() } catch { /* noop */ }
      }
      if (globalThis.fetch !== prevFetch) {
        globalThis.fetch = prevFetch
      }
    }
    return 'apply survived 3 hostile hosts'
  })

  await assert('C15', async () => {
    const elapsed = Date.now() - START
    if (elapsed >= BUDGET_MS) throw new Error(`elapsed ${elapsed} ms >= ${BUDGET_MS} ms`)
    return `${elapsed} ms < ${BUDGET_MS} ms`
  })
}

const watchdog = setTimeout(() => {
  console.error(`\nCANARY TIMEOUT: exceeded ${BUDGET_MS} ms`)
  writeReport()
  process.exit(1)
}, BUDGET_MS)

function writeReport() {
  const failed = results.filter((r) => !r.ok)
  const report = {
    ranAt: new Date().toISOString(),
    runtimeVersion,
    caps: hostCalls,
    results,
    firstFailure: failed[0]?.id ?? null,
  }
  try {
    fs.writeFileSync(path.join(here, 'canary-report.json'), JSON.stringify(report, null, 2))
  } catch { /* 报告写不出不影响判定 */ }
}

const canaryDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-canary-'))
try {
  await main(canaryDataDir)
} catch (e) {
  record('FATAL', false, e?.message ?? String(e))
} finally {
  try { fs.rmSync(canaryDataDir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* noop */ }
}

clearTimeout(watchdog)

const failed = results.filter((r) => !r.ok)
writeReport()
console.log(`\n${results.length} assertions, ${results.length - failed.length} ok, ${failed.length} failed`)
console.log(failed.length === 0 ? '\nCANARY PASS' : `\nCANARY FAIL\n${failed.map((f) => `${f.id}: ${f.detail}`).join('\n')}`)
process.exit(failed.length === 0 ? 0 : 1)
