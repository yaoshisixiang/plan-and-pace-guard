import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const here = import.meta.dirname
const plugin = await import(pathToFileURL(path.join(here, 'index.js')).href)
const adapterMod = await import(pathToFileURL(path.join(here, 'host', 'adapter.js')).href)

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log(`  ok   ${label}`)
  } catch (e) {
    failures.push(`${label}: ${e.message}`)
    console.log(`  FAIL ${label}: ${e.message}`)
  }
}

function createHarness(options = {}) {
  const tools = new Map()
  const guards = []
  const preListeners = []
  const postListeners = []
  const sections = []
  const warnings = []
  const errors = []

  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    logger: {
      warn(m) { warnings.push(m) },
      error(m) { errors.push(m) },
    },
    onDispose() {},
    systemPrompt: {
      section(sec) {
        if (options.sectionThrows) throw new Error('prompt section "plan-and-pace-guard" is already registered')
        sections.push(sec)
        return () => {
          const i = sections.indexOf(sec)
          if (i >= 0) sections.splice(i, 1)
        }
      },
    },
    tools: {
      register(def) {
        if (options.registerThrows) throw new TypeError('tool "submit_plan" must declare output { schema, render }')
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
      get(name) {
        return tools.get(name)
      },
      executable(name) {
        if (options.noExecutable) throw new Error('executable() exploded')
        return tools.get(name)
      },
      guard(fn) {
        if (options.guardThrows) throw new Error('guard() exploded')
        guards.push(fn)
        return () => {
          const i = guards.indexOf(fn)
          if (i >= 0) guards.splice(i, 1)
        }
      },
    },
    on(event, fn) {
      if (event === 'tools/post-execute') postListeners.push(fn)
      else if (event === 'tools/pre-execute') preListeners.push(fn)
      return () => {
        const bucket = event === 'tools/post-execute' ? postListeners : preListeners
        const i = bucket.indexOf(fn)
        if (i >= 0) bucket.splice(i, 1)
      }
    },
  }

  if (options.dropGuard) delete ctx.tools.guard
  if (options.dropExecutable) delete ctx.tools.executable
  if (options.dropPostExecute) delete ctx.on

  for (const name of ['read', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'pwsh']) {
    tools.set(name, { name })
  }

  let thrown
  try {
    plugin.apply(ctx)
  } catch (e) {
    thrown = e
  }
  if (thrown) throw thrown

  function runGuard(exec) {
    for (const g of guards) {
      const res = g(exec)
      assert.equal(res instanceof Promise, false, 'guard must be synchronous')
      if (res !== undefined) return res
    }
    return undefined
  }

  async function runPost(exec, result) {
    let idx = 0
    const next = async () => {
      if (idx >= postListeners.length) return { kind: 'accept', additionalContexts: [] }
      const fn = postListeners[idx++]
      return fn(exec, result, next)
    }
    return next()
  }

  return { ctx, tools, sections, guards, postListeners, warnings, errors, runGuard, runPost }
}

const h = createHarness()

await check('inject 声明同时包含 tools 与 systemPrompt', () => {
  assert.ok(Array.isArray(plugin.inject))
  assert.ok(plugin.inject.includes('tools'))
  assert.ok(plugin.inject.includes('systemPrompt'))
})

await check('静态 systemPrompt.section 已注册', () => {
  assert.equal(h.sections.length, 1)
  assert.equal(h.sections[0].name, 'plan-and-pace-guard')
})

await check('未知工具与无 agent 调用必须直接放行', () => {
  const agent = { id: 'a1' }
  assert.equal(h.runGuard({ name: 'nonexistent_tool', arguments: {}, agent }), undefined)
  assert.equal(h.runGuard({ name: 'edit', arguments: { file_path: 'app.py' } }), undefined)
})

await check('反例：修改 settings.json 和 README.md 不拦截', () => {
  const agent = { id: 'a2' }
  assert.equal(h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/settings.json' }, agent }), undefined)
  assert.equal(h.runGuard({ name: 'write', arguments: { file_path: 'fixtures/README.md' }, agent }), undefined)
})

await check('相对路径与绝对路径归一：计划写相对路径，执行写绝对路径不误拦', async () => {
  const agent = { id: 'rel1' }
  const submit = h.tools.get('submit_plan')
  await submit.execute(
    { goal: 'fix', filesToModify: ['m1.py', 'm2.py', 'm3.py', 'm4.py'], verifyCmd: 'pytest' },
    { agent },
  )
  for (const f of ['m1.py', 'm2.py', 'm3.py', 'm4.py']) {
    const abs = path.resolve(f)
    assert.equal(h.runGuard({ name: 'write', arguments: { file_path: abs }, agent }), undefined)
    await h.runPost({ name: 'write', arguments: { file_path: abs }, agent }, { content: [{ type: 'text', text: 'ok' }] })
  }
})

await check('apply_patch 与 str_replace_editor 同样受闸门管辖', () => {
  const agentA = { id: 'ap1' }
  const d1 = h.runGuard({
    name: 'apply_patch',
    arguments: { input: '*** Begin Patch\n*** Update File: fixtures/foo.py\n@@\n*** End Patch' },
    agent: agentA,
  })
  assert.equal(typeof d1, 'string')

  const agentB = { id: 'sr1' }
  const d2 = h.runGuard({
    name: 'str_replace_editor',
    arguments: { path: 'fixtures/bar.js' },
    agent: agentB,
  })
  assert.equal(typeof d2, 'string')
})

await check('filesToModify: [] 空计划不豁免第 3 个代码脚本闸门', async () => {
  const agent = { id: 'empty_plan' }
  const submit = h.tools.get('submit_plan')
  await submit.execute({ goal: 'empty', filesToModify: [], verifyCmd: 'none' }, { agent })
  for (const f of ['e1.py', 'e2.py']) {
    assert.equal(h.runGuard({ name: 'write', arguments: { file_path: f }, agent }), undefined)
    await h.runPost({ name: 'write', arguments: { file_path: f }, agent }, { content: [{ type: 'text', text: 'ok' }] })
  }
  const d3 = h.runGuard({ name: 'write', arguments: { file_path: 'e3.py' }, agent })
  assert.equal(typeof d3, 'string')
})

await check('notice 消息必须带有效 uuid id，满足会话持久化校验', async () => {
  const agent = { id: 'nid1' }
  for (let i = 0; i < 2; i++) {
    await h.runPost({ name: 'read', arguments: { file_path: 'fixtures/s.js' }, agent }, { content: [{ type: 'text', text: 'x' }] })
  }
  const hit = await h.runPost({ name: 'read', arguments: { file_path: 'fixtures/s.js' }, agent }, { content: [{ type: 'text', text: 'x' }] })
  assert.equal(hit.additionalContexts.length, 1)
  assert.equal(typeof hit.additionalContexts[0].id, 'string')
  assert.ok(hit.additionalContexts[0].id.length >= 16)
  assert.equal(hit.additionalContexts[0].timestamp, undefined)
  assert.equal(hit.additionalContexts[0].source.form, 'notice')
  assert.ok(hit.additionalContexts[0].source.summary.length <= 120)
})

await check('被拒写入(isError:true)不污染修改计数', async () => {
  const agent = { id: 'err_skip' }
  await h.runPost({ name: 'write', arguments: { file_path: 'fixtures/a.py' }, agent }, { isError: true, content: [{ type: 'text', text: 'denied' }] })
  for (let i = 0; i < 3; i++) {
    const out = await h.runPost({ name: 'write', arguments: { file_path: 'fixtures/a.py' }, agent }, { content: [{ type: 'text', text: 'ok' }] })
    assert.equal(out.additionalContexts.length, 0)
  }
  const hit = await h.runPost({ name: 'write', arguments: { file_path: 'fixtures/a.py' }, agent }, { content: [{ type: 'text', text: 'ok' }] })
  assert.equal(hit.additionalContexts.length, 1)
  assert.ok(hit.additionalContexts[0].content[0].text.includes('4 次'))
})

const loopAgent = { id: 'loop_gate_agent' }

await check('单阶段第 4 次软提醒仅发 1 次，第 5 次触发硬拦截', async () => {
  const submit = h.tools.get('submit_plan')
  await submit.execute(
    { goal: 'fix loop', filesToModify: ['fixtures/loop.py'], verifyCmd: 'pytest' },
    { agent: loopAgent },
  )
  for (let i = 0; i < 3; i++) {
    assert.equal(h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }), undefined)
    const out = await h.runPost({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }, { content: [{ type: 'text', text: 'ok' }] })
    assert.equal(out.additionalContexts.length, 0)
  }
  assert.equal(h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }), undefined)
  const hit4 = await h.runPost({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }, { content: [{ type: 'text', text: 'ok' }] })
  assert.equal(hit4.additionalContexts.length, 1)
  assert.ok(hit4.additionalContexts[0].content[0].text.includes('4 次'))

  const blocked = h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent })
  assert.equal(typeof blocked, 'string')
  assert.ok(blocked.includes('连续盲改拦截'))

  const noDup = await h.runPost({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }, { content: [{ type: 'text', text: 'ok' }] })
  assert.equal(noDup.additionalContexts.length, 0)
})

await check('失败的 Shell 命令与环境噪音报错不解锁硬拦截', async () => {
  await h.runPost(
    { name: 'pwsh', arguments: { command: 'pytest' }, agent: loopAgent },
    { isError: true, content: [{ type: 'text', text: 'AssertionError [exit code: 1]' }] },
  )
  const stillBlocked1 = h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent })
  assert.equal(typeof stillBlocked1, 'string')
  assert.ok(stillBlocked1.includes('连续盲改拦截'))

  await h.runPost(
    { name: 'pwsh', arguments: { command: 'pytest' }, agent: loopAgent },
    { isError: true, content: [{ type: 'text', text: 'ModuleNotFoundError: No module named foo [exit code: 1]' }] },
  )
  const stillBlocked2 = h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent })
  assert.equal(typeof stillBlocked2, 'string')
  assert.ok(stillBlocked2.includes('连续盲改拦截'))
})

await check('成功的 Shell 命令（exit 0）重置计数并解除硬拦截', async () => {
  await h.runPost(
    { name: 'pwsh', arguments: { command: 'pytest' }, agent: loopAgent },
    { content: [{ type: 'text', text: 'Ran 10 tests OK [exit code: 0]' }] },
  )
  for (let i = 0; i < 3; i++) {
    assert.equal(h.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }), undefined)
    const out = await h.runPost({ name: 'edit', arguments: { file_path: 'fixtures/loop.py' }, agent: loopAgent }, { content: [{ type: 'text', text: 'ok' }] })
    assert.equal(out.additionalContexts.length, 0)
  }
})

await check('重新 submit_plan 重置计数并解除硬拦截', async () => {
  const agent = { id: 'replan_gate_agent' }
  const submit = h.tools.get('submit_plan')
  await submit.execute(
    { goal: 'phase 1', filesToModify: ['fixtures/replan.py'], verifyCmd: 'pytest' },
    { agent },
  )
  for (let i = 0; i < 4; i++) {
    assert.equal(h.runGuard({ name: 'write', arguments: { file_path: 'fixtures/replan.py' }, agent }), undefined)
    await h.runPost({ name: 'write', arguments: { file_path: 'fixtures/replan.py' }, agent }, { content: [{ type: 'text', text: 'ok' }] })
  }
  const blocked = h.runGuard({ name: 'write', arguments: { file_path: 'fixtures/replan.py' }, agent })
  assert.equal(typeof blocked, 'string')
  assert.ok(blocked.includes('连续盲改拦截'))

  await submit.execute(
    { goal: 'phase 2', filesToModify: ['fixtures/replan.py'], verifyCmd: 'pytest' },
    { agent },
  )
  for (let i = 0; i < 3; i++) {
    assert.equal(h.runGuard({ name: 'write', arguments: { file_path: 'fixtures/replan.py' }, agent }), undefined)
    const out = await h.runPost({ name: 'write', arguments: { file_path: 'fixtures/replan.py' }, agent }, { content: [{ type: 'text', text: 'ok' }] })
    assert.equal(out.additionalContexts.length, 0)
  }
})

// —— 新增：adapter 单点异常必须降级，不得抛到 apply 之外 ——
await check('adapter 异常降级：register/guard/section 全抛也不许让 apply 抛出', async () => {
  const broken = createHarness({ registerThrows: true, guardThrows: true, sectionThrows: true })
  assert.ok(broken.errors.some((m) => m.includes('plan tool registration failed')))
  assert.ok(broken.errors.some((m) => m.includes('guard registration failed')))
  assert.ok(broken.warnings.some((m) => m.includes('section registration failed')))
  // 工具没注册上，但 post-execute 仍应挂上，纠偏链路不受牵连
  assert.equal(broken.tools.has('submit_plan'), false)
  assert.equal(broken.sections.length, 0)
  assert.equal(broken.postListeners.length, 1)
  // 没有 guard 时 runGuard 不应崩
  assert.equal(broken.runGuard({ name: 'edit', arguments: { file_path: 'x.py' }, agent: { id: 'z' } }), undefined)

  // tools.executable 抛错时按「未知工具」放行，且不抛出
  const execThrows = createHarness({ noExecutable: true })
  assert.equal(execThrows.runGuard({ name: 'edit', arguments: { file_path: 'y.py' }, agent: { id: 'q' } }), undefined)
})

// —— 新增：非对象状态键（session.id 字符串 / rootCallId / no key）—— 
await check('非对象 agent 键：session.id 字符串仍维持同一份状态，无键调用不拦截', async () => {
  const keyed = createHarness()
  const execBase = { name: 'edit', arguments: { file_path: 'fixtures/sess.py' }, session: { id: 'sess-abc' } }
  // 第一次未定盘 → 闸门 A 拦一次
  assert.equal(typeof keyed.runGuard({ ...execBase }), 'string')
  // 第二次：planGateFired 已置位，不再拦（证明两次调用共享同一 state）
  assert.equal(keyed.runGuard({ ...execBase }), undefined)

  const submit = keyed.tools.get('submit_plan')
  await submit.execute({ goal: 'g', filesToModify: ['fixtures/sess.py'], verifyCmd: 'x' }, { session: { id: 'sess-abc' } })
  for (let i = 0; i < 4; i++) {
    await keyed.runPost({ ...execBase }, { content: [{ type: 'text', text: 'ok' }] })
  }
  const blocked = keyed.runGuard({ ...execBase })
  assert.equal(typeof blocked, 'string')
  assert.ok(blocked.includes('连续盲改拦截'))

  // 不同 session id 不复用状态
  const other = keyed.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/sess.py' }, session: { id: 'sess-other' } })
  assert.equal(typeof other, 'string')

  // rootCallId 作为字符串键同样可用
  const viaCall = keyed.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/rc.py' }, rootCallId: 'call-1' })
  assert.equal(typeof viaCall, 'string')
  assert.equal(keyed.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/rc.py' }, rootCallId: 'call-1' }), undefined)

  // 完全无归属键 → 放行（不与其他会话共享状态）
  assert.equal(keyed.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/nokey.py' } }), undefined)

  // keyOf 的降级链顺序固定
  const agentObj = { id: 'A' }
  assert.equal(adapterMod.keyOf({ agent: agentObj, session: { id: 's' }, rootCallId: 'r' }), agentObj)
  assert.equal(adapterMod.keyOf({ session: { id: 's' }, rootCallId: 'r' }), 's')
  assert.equal(adapterMod.keyOf({ rootCallId: 'r' }), 'r')
  assert.equal(adapterMod.keyOf({}), adapterMod.SINGLETON_KEY)
})

console.log(failures.length === 0 ? '\nALL PASS' : `\n${failures.length} FAILED:\n` + failures.join('\n'))
process.exit(failures.length === 0 ? 0 : 1)
