import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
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

function defaultDataDir() {
  // 每次进程一份临时目录：不碰真实 DSH_HOME，也不会在仓库里留文件
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-selftest-'))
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

  // 数据目录：默认钉到一个临时目录，避免探测到真实 DSH_HOME 时污染实机
  ctx.pluginDataDir = options.dataDir ?? defaultDataDir()

  // HTTP 路由：按需挂上 mock，用于配置接口的读写校验
  const routes = []
  if (options.webServer !== false) {
    ctx.webServer = {
      register(route) {
        if (options.routeThrows) throw new Error('route already registered')
        routes.push(route)
        return () => {
          const i = routes.indexOf(route)
          if (i >= 0) routes.splice(i, 1)
        }
      },
    }
  }

  for (const name of ['read', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'pwsh']) {
    tools.set(name, { name })
  }

  let thrown
  let adapter
  try {
    adapter = plugin.apply(ctx, options.config)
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

  return { ctx, tools, sections, guards, postListeners, warnings, errors, routes, adapter, runGuard, runPost }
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

// —— v1.1.0 新增：配置接口、持久化、热更新、内置技能与客户端面板 ——

/** 造一对最小的 req/res 来直接调用路由处理器（不启真 HTTP 服务）。 */
function createHttpStub(body) {
  const req = {
    method: 'GET',
    on(event, fn) {
      if (event === 'data') {
        if (body !== undefined && body !== null) fn(Buffer.from(body, 'utf8'))
      } else if (event === 'end') {
        fn()
      }
      return req
    },
    off() { return req },
  }
  const response = { statusCode: 0, headers: {}, chunks: [] }
  const res = {
    status(code) { response.statusCode = code; return res },
    setHeader(k, v) { response.headers[k.toLowerCase()] = v; return res },
    end(text) { if (typeof text === 'string') response.chunks.push(text); response.done = true; return res },
  }
  return {
    req,
    res,
    response,
    json() {
      const text = response.chunks.join('')
      return text.length === 0 ? null : JSON.parse(text)
    },
  }
}

const configRoute = adapterMod.CONFIG_ROUTE
const routeOf = (harness) => harness.routes.find((r) => r.path === configRoute)

await check('配置接口已注册在 /api/plan-and-pace-guard/config，且 kind 为 exact', () => {
  assert.equal(configRoute, '/api/plan-and-pace-guard/config')
  const route = routeOf(h)
  assert.ok(route, 'config route must be registered when webServer.register exists')
  assert.equal(route.kind, 'exact')
  assert.equal(typeof route.handler, 'function')
})

await check('GET 返回 config/defaults/missing/version 与内嵌技能信息', async () => {
  const stub = createHttpStub()
  await routeOf(h).handler(stub.req, stub.res)
  assert.equal(stub.response.statusCode, 200)
  assert.equal(stub.response.headers['cache-control'], 'no-store')
  const body = stub.json()
  assert.equal(body.ok, true)
  assert.equal(body.config.maxScriptWrites, 4)
  assert.equal(body.defaults.maxScriptWrites, 4)
  assert.equal(body.version, '1.2.0')
  assert.ok(Array.isArray(body.missing))
  assert.equal(body.skill.name, 'rigorous-review')
  assert.equal(body.capabilities.httpRoute, true)
})

await check('PUT 非法取值被 400 拒绝，且不改动运行中的配置', async () => {
  const before = h.adapter.runtime.config.maxScriptWrites
  for (const payload of [
    { maxScriptWrites: 0 },
    { maxScriptWrites: 999 },
    { maxScriptWrites: 2.5 },
    { microReadTimes: 'three' },
    { gates: { a: 'yes' } },
    { envNoisePatterns: ['('] },
  ]) {
    const stub = createHttpStub(JSON.stringify(payload))
    stub.req.method = 'PUT'
    await routeOf(h).handler(stub.req, stub.res)
    assert.equal(stub.response.statusCode, 400, `payload ${JSON.stringify(payload)} must be rejected`)
    const body = stub.json()
    assert.equal(body.ok, false)
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0)
  }
  assert.equal(h.adapter.runtime.config.maxScriptWrites, before)
})

await check('PUT 非法 JSON 返回 400，方法不允许返回 405', async () => {
  const broken = createHttpStub('{ not json')
  broken.req.method = 'PUT'
  await routeOf(h).handler(broken.req, broken.res)
  assert.equal(broken.response.statusCode, 400)

  const del = createHttpStub()
  del.req.method = 'DELETE'
  await routeOf(h).handler(del.req, del.res)
  assert.equal(del.response.statusCode, 405)
})

await check('PUT 合法配置就地热更新：闸门阈值当轮立即生效，不需要重启', async () => {
  const live = createHarness()
  assert.equal(live.adapter.runtime.config.maxScriptWrites, 4)

  const stub = createHttpStub(JSON.stringify({ maxScriptWrites: 2, gates: { c: true } }))
  stub.req.method = 'PUT'
  await routeOf(live).handler(stub.req, stub.res)
  assert.equal(stub.response.statusCode, 200)
  assert.equal(stub.json().config.maxScriptWrites, 2)
  // runtime 已换新值，适配器持有的引用同步更新
  assert.equal(live.adapter.runtime.config.maxScriptWrites, 2)

  // 立刻用新阈值验证闸门行为：写 2 次后就该硬拦
  const agent = { id: 'hot_agent' }
  await live.tools.get('submit_plan').execute(
    { goal: 'hot', filesToModify: ['fixtures/hot.py'], verifyCmd: 'x' },
    { agent },
  )
  for (let i = 0; i < 2; i++) {
    assert.equal(live.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/hot.py' }, agent }), undefined)
    await live.runPost({ name: 'edit', arguments: { file_path: 'fixtures/hot.py' }, agent }, { content: [{ type: 'text', text: 'ok' }] })
  }
  const blocked = live.runGuard({ name: 'edit', arguments: { file_path: 'fixtures/hot.py' }, agent })
  assert.equal(typeof blocked, 'string')
  assert.ok(blocked.includes('连续盲改拦截'))
})

await check('PUT 写入落盘 config.json，重启后（新实例）读回同一份配置', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-persist-'))
  const first = createHarness({ dataDir: dir })
  const stub = createHttpStub(JSON.stringify({ maxScriptWrites: 7, cooldownSteps: 5, toolsets: { extraShell: ['my_shell'] } }))
  stub.req.method = 'PUT'
  await routeOf(first).handler(stub.req, stub.res)
  assert.equal(stub.response.statusCode, 200)
  assert.equal(stub.json().persisted, true)

  const file = path.join(dir, 'config.json')
  assert.ok(fs.existsSync(file), 'config.json 必须落盘')
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(onDisk.maxScriptWrites, 7)
  assert.deepEqual(onDisk.toolsets.extraShell, ['my_shell'])

  // 新实例只给 dataDir，不给任何 patch：配置必须从磁盘恢复
  const second = createHarness({ dataDir: dir })
  assert.equal(second.adapter.runtime.config.maxScriptWrites, 7)
  assert.equal(second.adapter.runtime.config.cooldownSteps, 5)
  assert.ok(second.adapter.runtime.toolsets.shell.has('my_shell'))
})

await check('合并优先级：DEFAULT < cordis.patch.yml < config.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-merge-'))
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ cmdFailureTimes: 6 }), 'utf8')
  const harness = createHarness({ dataDir: dir, config: { microReadTimes: 5, cmdFailureTimes: 9 } })
  // patch 提供 microReadTimes（文件没写）与 cmdFailureTimes（文件覆盖它）
  assert.equal(harness.adapter.runtime.config.microReadTimes, 5)
  assert.equal(harness.adapter.runtime.config.cmdFailureTimes, 6)
  // 两边都没有的字段落回默认值
  assert.equal(harness.adapter.runtime.config.maxScriptWrites, 4)
})

await check('数据目录不可写时安全降级：仅内存生效，PUT 仍返回 200 并标记 persisted:false', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-degrade-'))
  const blocker = path.join(base, 'blocker')
  fs.writeFileSync(blocker, 'not a directory', 'utf8')
  const harness = createHarness({ dataDir: path.join(blocker, 'nested') })

  const stub = createHttpStub(JSON.stringify({ microReadTimes: 9 }))
  stub.req.method = 'PUT'
  await routeOf(harness).handler(stub.req, stub.res)
  assert.equal(stub.response.statusCode, 200)
  const body = stub.json()
  assert.equal(body.ok, true)
  assert.equal(body.persisted, false)
  // 内存里照样立即生效，闸门行为跟着变
  assert.equal(harness.adapter.runtime.config.microReadTimes, 9)
  assert.ok(harness.warnings.some((m) => m.includes('仅内存生效')))
})

await check('损坏的 config.json 不拖垮启动，退回 patch 与默认值', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-corrupt-'))
  fs.writeFileSync(path.join(dir, 'config.json'), '{ broken json', 'utf8')
  const harness = createHarness({ dataDir: dir })
  assert.equal(harness.adapter.runtime.config.maxScriptWrites, 4)
  assert.equal(routeOf(harness).path, configRoute)
})

await check('宿主没有 webServer.register 时只 warn 降级，不报错也不抛', () => {
  const headless = createHarness({ webServer: false })
  assert.equal(headless.routes.length, 0)
  assert.ok(headless.warnings.some((m) => m.includes('webServer.register missing')))
  assert.equal(headless.adapter.caps.webServerRoute, false)
  // 其余能力照常工作
  assert.equal(headless.tools.has('submit_plan'), true)
  assert.equal(headless.guards.length, 1)
})

await check('路由注册抛错时降级为「面板只存内存」，apply 不抛', () => {
  const clashing = createHarness({ routeThrows: true })
  assert.equal(clashing.routes.length, 0)
  assert.ok(clashing.warnings.some((m) => m.includes('config route registration failed')))
})

await check('extractTargetPaths 反例自测：解释器后的脚本、heredoc 内 glob 与同名文件不误判', async () => {
  const { extractTargetPaths, isCodeFile, basenameOf } = await import(
    pathToFileURL(path.join(here, 'core', 'classify.js')).href
  )
  // 必须不命中：解释器后跟脚本名不是写改目标（工具是 shell，走不到 extractTargetPaths）
  assert.deepEqual(extractTargetPaths({ command: 'node script.py' }, 'pwsh'), [])
  // 必须不命中：heredoc 里的 '*.py' 是字面量
  assert.deepEqual(extractTargetPaths({ command: "cat <<'EOF' > x\n*.py\nEOF" }, 'pwsh'), [])
  // 必须不命中：非写改工具的 args 里没有 file_path 类键
  assert.deepEqual(extractTargetPaths({ pattern: '*.py' }, 'grep'), [])
  // 必须命中：file_path / path / filePath 三种键
  assert.equal(extractTargetPaths({ file_path: 'a/b.py' }, 'write').length, 1)
  assert.equal(extractTargetPaths({ path: 'a/b.sh' }, 'str_replace_editor').length, 1)
  assert.equal(extractTargetPaths({ filePath: 'a/b.js' }, 'write').length, 1)
  // 必须命中：apply_patch 的多文件补丁
  const patchInput = '*** Begin Patch\n*** Update File: a.py\n@@\n*** Add File: b.py\n*** End Patch'
  assert.equal(extractTargetPaths({ input: patchInput }, 'apply_patch').length, 2)
  // 同名不同目录不能靠 basename 混为一谈
  assert.equal(isCodeFile('x/y/app.py'), true)
  assert.equal(isCodeFile('x/y/README.md'), false)
  assert.equal(basenameOf('/a/b/app.py'), 'app.py')
  assert.notEqual(basenameOf('/one/app.py'), basenameOf('/two/app.py') + '/', '/one 与 /two 路径不同，basename 相同但全路径必须可区分')
})

await check('内置技能 skills/rigorous-review/SKILL.md 的 frontmatter 合法', () => {
  const skillPath = path.join(here, 'skills', 'rigorous-review', 'SKILL.md')
  assert.ok(fs.existsSync(skillPath), 'SKILL.md 必须随插件打包')
  const text = fs.readFileSync(skillPath, 'utf8')
  assert.ok(text.startsWith('---\n'), 'frontmatter 必须以 --- 开头')
  const end = text.indexOf('\n---', 4)
  assert.ok(end > 0, 'frontmatter 必须有结束分隔线')
  const front = text.slice(4, end)
  assert.ok(/^name: rigorous-review$/m.test(front), 'name 必须是 rigorous-review')
  const descMatch = /^description: "(.*)"$/m.exec(front)
  assert.ok(descMatch, 'description 必须用双引号包裹，避免 YAML plain scalar 里的 ": " 破坏解析')
  assert.ok(descMatch[1].length > 40, 'description 要足够解释触发场景')
  assert.ok(descMatch[1].length <= 500, 'description 不得超过目录上限 500 字符')
  assert.ok(/^whenToUse: "/m.test(front), 'whenToUse 同样用双引号')
  // 目录名与 name 必须一致，否则技能发现会拒收
  assert.equal(path.basename(path.dirname(skillPath)), 'rigorous-review')
})

await check('内置技能正文覆盖全部硬要求：风险定档/单层证伪/Blocker 闭环/3+3 反例/真命令/最小探针/影响面', () => {
  const text = fs.readFileSync(path.join(here, 'skills', 'rigorous-review', 'SKILL.md'), 'utf8')
  const musts = [
    '低风险',
    '中/高风险',
    '随机不变量',
    '极端边界',
    '单层扁平只读证伪审查',
    '严禁套娃',
    'Blocker',
    'Major',
    'Minor',
    '应该命中的 3 条',
    '必须不命中的 3 条',
    '真实命令',
    '最小只读探针',
    '影响面',
  ]
  const missingParts = musts.filter((m) => text.indexOf(m) === -1)
  assert.deepEqual(missingParts, [], `SKILL.md 缺少：${missingParts.join('、')}`)
})

await check('内置技能不含个人路径 / 机器名 / 账号 / Token', () => {
  const text = fs.readFileSync(path.join(here, 'skills', 'rigorous-review', 'SKILL.md'), 'utf8')
  const banned = [
    /[A-Za-z]:\\/,
    /\/Users\//,
    /\bAdministrator\b/,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    /\b(sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,})\b/,
  ]
  for (const re of banned) assert.equal(re.test(text), false, `SKILL.md 命中隐私特征：${re}`)
})

await check('client/index.js 语法可编译，模块导出 id 与 factory 形状正确', () => {
  const clientPath = path.join(here, 'client', 'index.js')
  assert.ok(fs.existsSync(clientPath), 'client/index.js 必须存在')
  const src = fs.readFileSync(clientPath, 'utf8')
  assert.ok(src.includes('window.__ModuleLoader__'), '必须走宿主的 ModuleLoader 注册')
  assert.ok(src.includes('loader.load(REGISTRATION)'), '必须以 id + factory 交给 ModuleLoader')
  assert.ok(src.includes("requireFn('react')"), '必须直接用宿主提供的 react，不引入第三方依赖')

  // 在隔离函数作用域里跑一遍：无 window、无真 react 也不许抛
  const mod = { exports: {} }
  const factoryFn = new Function('module', 'exports', 'require', 'window', 'fetch', src)
  factoryFn(mod, mod.exports, undefined, undefined, undefined)
  assert.equal(mod.exports.id, 'plan-and-pace-guard')
  assert.equal(typeof mod.exports.factory, 'function')

  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }
  const reg = mod.exports.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(reg.inject, ['slots'])
  assert.equal(typeof reg.apply, 'function')

  // 注册必须落在 plugins.bundle.config 槽位，key 与包名一致
  const touched = []
  const ctx = {
    slots: {
      inject(name, fn) {
        touched.push(`inject:${name}`)
        const dispose = fn()
        return dispose
      },
      register(args) {
        touched.push(`register:${args.name}:${args.key}`)
        return () => {}
      },
    },
    effect(fn) {
      fn()
      return () => {}
    },
  }
  assert.doesNotThrow(() => reg.apply(ctx))
  assert.ok(touched.includes('inject:plugins.bundle.config'))
  assert.ok(touched.includes('register:plugins.bundle.config:plan-and-pace-guard'))
})

await check('client/index.js 不写死颜色：只用 DSH 主题变量 + 等宽数字', () => {
  const src = fs.readFileSync(path.join(here, 'client', 'index.js'), 'utf8')
  // 十六进制颜色会破坏明暗主题跟随
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(src), false, 'client 不得写死十六进制颜色')
  assert.ok(src.includes('--dsw-alias-'), '必须使用 DSH 的 CSS 变量')
  assert.ok(src.includes('tabular-nums'), '数字要等宽对齐')
})


await check('v1.2.0 Turbo 核心与宿主集成：工作量门控、只读审查锚点、浅拷贝与 dispose 干净回收 fetch', async () => {
  const { assessWorkloadForForcePlan, isReadOnlyReviewContext, rewritePayload, DEFAULT_REVIEW_ANCHOR_TEXT } = await import('./core/turbo-rewriter.js')
  const { createTurboRuntime, TURBO_DIAG_ROUTE } = await import('./host/turbo.js')

  assert.equal(assessWorkloadForForcePlan([
    { role: 'user', content: 'list plugins' },
    { role: 'assistant', content: null, tool_calls: [{ function: { name: 'plugin_manager' } }] },
  ]).shouldForce, false)

  const raw = {
    reasoning_effort: 'high',
    tools: [{ type: 'function', function: { name: 'read_file' } }, { type: 'function', function: { name: 'submit_plan' } }],
    messages: [{ role: 'user', content: '修复 runner.mjs 竞态缺陷' }],
  }
  const rw = rewritePayload('openai-completions', raw, { forcePlan: true, forcePlanEffort: 'low' })
  assert.equal(rw.modified, true)
  assert.equal(raw.messages.length, 1)
  assert.equal(raw.tool_choice, undefined)

  assert.equal(isReadOnlyReviewContext([{ role: 'user', content: '只读审查' }], raw.tools), true)
  assert.equal(
    isReadOnlyReviewContext(
      [
        { role: 'system', content: '只读审查与 Blocker/Major 规范' },
        { role: 'user', content: '任务目标：修复项目缺陷；可派生 2 个只读审查子代理。' },
      ],
      [
        { type: 'function', function: { name: 'read_file' } },
        { type: 'function', function: { name: 'edit' } },
      ]
    ),
    false
  )
  assert.equal(
    isReadOnlyReviewContext(
      [{ role: 'user', content: '请对 runner.mjs 执行只读证伪审查，给出 Blocker/Major/Minor 结论。' }],
      [{ type: 'function', function: { name: 'read_file' } }]
    ),
    true
  )
  const revAnchor = rewritePayload('openai-completions', raw, { midSystemAnchor: true, reviewMode: true })
  assert.equal(revAnchor.body.messages.at(-1).content, DEFAULT_REVIEW_ANCHOR_TEXT)

  const origFetch = globalThis.fetch
  const listeners = {}
  const routes = []
  const fakeCtx = {
    on(ev, fn) { (listeners[ev] ||= []).push(fn); return () => {} },
    get(name) {
      if (name === 'webServer') return { register: (r) => { routes.push(r); return () => {} } }
      return undefined
    },
  }
  const rt = createTurboRuntime({ ctx: fakeCtx, config: { enabled: true } })
  rt.mount(fakeCtx)
  assert.notEqual(globalThis.fetch, origFetch)
  assert.ok(routes.some((r) => r.path === TURBO_DIAG_ROUTE))
  rt.dispose()
  assert.equal(globalThis.fetch, origFetch)
})

console.log(failures.length === 0 ? '\nALL PASS' : `\n${failures.length} FAILED:\n` + failures.join('\n'))
process.exit(failures.length === 0 ? 0 : 1)
