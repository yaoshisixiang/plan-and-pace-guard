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

function rmDirForce(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    try {
      const clearRo = (cur) => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name)
          try { fs.chmodSync(full, 0o777) } catch { /* noop */ }
          if (entry.isDirectory()) clearRo(full)
        }
      }
      clearRo(dir)
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch { /* noop */ }
  }
}

const tempDirs = []
function cleanupTempDirs() {
  while (tempDirs.length > 0) {
    rmDirForce(tempDirs.pop())
  }
}
process.on('exit', cleanupTempDirs)

function makeTempDir(prefix = 'ppg-selftest-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function defaultDataDir() {
  // 每次进程一份临时目录：不碰真实 DSH_HOME，也不会在仓库里留文件
  return makeTempDir('ppg-selftest-')
}

const activeAdapters = []
function createHarness(options = {}) {
  const tools = new Map()
  const guards = []
  const preListeners = []
  const postListeners = []
  const turnStopListeners = []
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
      else if (event === 'agent/turn-stopping') turnStopListeners.push(fn)
      return () => {
        const bucket = event === 'tools/post-execute'
          ? postListeners
          : event === 'agent/turn-stopping'
            ? turnStopListeners
            : preListeners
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
  if (adapter) activeAdapters.push(adapter)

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

  return { ctx, tools, sections, guards, postListeners, turnStopListeners, warnings, errors, routes, adapter, runGuard, runPost }
}

const h = createHarness()

await check('inject 声明为 [tools]（不再强制硬依赖 systemPrompt）', () => {
  assert.deepEqual(plugin.inject, ['tools'])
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
function createHttpStub(body, options = {}) {
  let _method = options.method || 'GET'
  const req = {
    headers: { ...(options.headers || {}) },
    get method() {
      return _method
    },
    set method(value) {
      _method = value
      const upper = String(value || '').toUpperCase()
      if ((upper === 'POST' || upper === 'PUT') && !options.omitContentType && req.headers['content-type'] === undefined) {
        req.headers['content-type'] = 'application/json'
      }
    },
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
  req.method = _method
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
  const expectedVersion = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version
  assert.equal(body.version, expectedVersion)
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
  const dir = makeTempDir('ppg-persist-')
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
  const dir = makeTempDir('ppg-merge-')
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ cmdFailureTimes: 6 }), 'utf8')
  const harness = createHarness({ dataDir: dir, config: { microReadTimes: 5, cmdFailureTimes: 9 } })
  // patch 提供 microReadTimes（文件没写）与 cmdFailureTimes（文件覆盖它）
  assert.equal(harness.adapter.runtime.config.microReadTimes, 5)
  assert.equal(harness.adapter.runtime.config.cmdFailureTimes, 6)
  // 两边都没有的字段落回默认值
  assert.equal(harness.adapter.runtime.config.maxScriptWrites, 4)
})

await check('数据目录不可写时安全降级：仅内存生效，PUT 仍返回 200 并标记 persisted:false', async () => {
  const base = makeTempDir('ppg-degrade-')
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
  const dir = makeTempDir('ppg-corrupt-')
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
  const { extractTargetPaths, isCodeFile, basenameOf, normalizePath } = await import(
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
  assert.equal(basenameOf('/one/app.py'), basenameOf('/two/app.py'))
  assert.notEqual(normalizePath('/one/app.py'), normalizePath('/two/app.py'), '/one 与 /two 路径不同，basename 相同但全路径必须可区分')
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

await check('client/index.js 双基底档案主题、无障碍焦点与 IP 隔离契约', () => {
  const src = fs.readFileSync(path.join(here, 'client', 'index.js'), 'utf8')
  assert.ok(src.includes('#F7F7E6') && src.includes('#181818'), '必须声明 Paper #F7F7E6 与 Ink #181818 双基底变量')
  assert.ok(src.includes('data-ds-dark-theme') && src.includes('color-scheme'), '必须跟随宿主 data-ds-dark-theme 并声明 color-scheme')
  assert.ok(src.includes('tabular-nums'), '数字要等宽对齐')
  assert.ok(src.includes(':focus-visible'), '必须定义可见焦点环')
  assert.ok(src.includes('aria-invalid') && src.includes('aria-describedby'), '必须绑定无障碍错误语义')
  assert.ok(src.includes('prefers-reduced-motion'), '动效必须包裹在 prefers-reduced-motion 中')
  assert.ok(src.includes('linear(') && src.includes('cubic-bezier('), '必须包含物理弹簧 linear() 缓动与标准回退')
  assert.ok(src.includes('ppg-capsule-stage') && src.includes('ppg-capsule-burst'), '必须分层隔离内部裁切舞台与外部非裁切粒子爆发层')
  const capWrapCss = src.match(/\.ppg-capsule-wrap\s*\{[^}]*\}/)?.[0] || ''
  assert.equal(/overflow\s*:\s*hidden/.test(capWrapCss), false, '.ppg-capsule-wrap 不得对自身设置 overflow: hidden 以免裁切焦点环')
  assert.ok(src.includes('CAPSULE_COMMIT_DEBOUNCE_MS'), '必须包含胶囊切换防抖提交常量')
  assert.ok(src.includes('ppg:capsule-sfx') && src.includes('AudioContext'), '必须包含胶囊机械音效持久化键与受保护的 AudioContext 合成')
  assert.ok(src.includes("ev.key === 'Escape'"), '必须支持 Escape 关闭悬浮 HUD')
  const thumbInnerCss = src.match(/\.ppg-capsule-thumb-inner\s*\{[^}]*\}/)?.[0] || ''
  assert.ok(/display\s*:\s*block/.test(thumbInnerCss), '.ppg-capsule-thumb-inner 必须显式声明 display: block 防止折叠导致选中项反色隐身')
  assert.ok(src.includes("key: 'stage'") && !src.includes('key: `stage-'), '.ppg-capsule-stage 必须使用稳定 key 避免打断滑块弹簧过渡')
  assert.equal(src.includes('lowpass.frequency.setValueAtTime(210'), false, 'strict 档位音效不得再将高频 sawtooth 压入 210Hz 低通')
  assert.ok(src.includes('skipFx'), 'commitProfile 必须支持 skipFx 避免拖动跨档松手双响')
  assert.ok(src.includes('ppg-help-btn') && src.includes('ppg-capsule-help-legend') && src.includes('ppg-help-sheet'), '必须包含问号图例开关与内嵌中文说明面板')
  assert.ok(src.includes('Worker') && src.includes('Review') && src.includes('L1–L3') && src.includes('A–E'), '图例面板必须完整说明 A–E / L1–L3 / W / R / SFX')
  assert.equal(/(?:Rhine Lab|Trimounts|Horizon Arc|Friston|莱茵生命|孤星)/i.test(src), false, '不得包含任何受保护专名')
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
  assert.equal(revAnchor.body.messages.at(-1).role, 'user')
  assert.equal(revAnchor.body.messages.at(-1).content, `[Runtime Guard] ${DEFAULT_REVIEW_ANCHOR_TEXT}`)

  const keepRes = rewritePayload('openai-completions', raw, { forcePlan: true, forcePlanEffort: 'keep' })
  assert.equal(keepRes.modified, true)
  assert.equal(keepRes.body.reasoning_effort, 'high')
  assert.equal(keepRes.body.messages.at(-1).role, 'user')

  while (activeAdapters.length > 0) {
    try { activeAdapters.pop().dispose() } catch { /* noop */ }
  }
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
  assert.ok(globalThis.fetch[Symbol.for('plan-and-pace-guard.fetchDispatcher')])
  assert.ok(routes.some((r) => r.path === TURBO_DIAG_ROUTE))
  const rt2 = createTurboRuntime({ ctx: fakeCtx, config: { enabled: true } })
  rt2.mount(fakeCtx)
  rt.dispose()
  assert.notEqual(globalThis.fetch, origFetch, '还有活跃 Turbo 实例时不应过早还原 globalThis.fetch')
  rt2.dispose()
  assert.equal(globalThis.fetch, origFetch, '全部实例 dispose 后必须干净还原 globalThis.fetch')
})

await check('v1.3.0: 三档模式、正交子代理/审查配置与对话中途热切换', async () => {
  const { DEFAULT_CONFIG, getEffectiveConfig, validateConfigPatch } = await import('./core/config.js')
  const { renderGuidance } = await import('./core/guidance.js')

  const defEff = getEffectiveConfig(DEFAULT_CONFIG)
  assert.equal(defEff.activeProfile, 'standard')
  assert.equal(defEff.gates.a, true)
  assert.equal(defEff.turbo.forcePlanEffort, 'keep')
  assert.equal(defEff.turbo.periodicAnchorEveryN, 0)
  assert.equal(defEff.subagents.maxWorkerSubagents, 2)
  assert.equal(defEff.subagents.reviewSubagentCount, 1)
  assert.equal(defEff.reviewTier, 'L2')

  // 局部切换 activeProfile，不能覆盖用户自定义的子代理数量与审查深度
  const customPatch = validateConfigPatch({
    profiles: {
      light: {
        subagents: { maxWorkerSubagents: 1, reviewSubagentCount: 2 },
        reviewTier: 'L3',
      },
    },
  })
  assert.equal(customPatch.ok, true)

  const h3 = createHarness()
  const invoke = async (method, payload) => {
    const stub = createHttpStub(JSON.stringify(payload))
    stub.req.method = method
    await routeOf(h3).handler(stub.req, stub.res)
    return { status: stub.response.statusCode, body: stub.json() }
  }

  const switch1 = await invoke('PUT', {
    profiles: customPatch.patch.profiles,
    activeProfile: 'strict',
  })
  assert.equal(switch1.status, 200)
  assert.equal(switch1.body.effective.activeProfile, 'strict')
  assert.equal(switch1.body.effective.gates.a, true)

  // 对话中途从严格切到轻量，立即生效且保留自定义的 light 子代理与审查深度
  const switch2 = await invoke('POST', { activeProfile: 'light' })
  assert.equal(switch2.status, 200)
  assert.equal(switch2.body.effective.activeProfile, 'light')
  assert.equal(switch2.body.effective.gates.a, false)
  assert.equal(switch2.body.effective.turbo.forcePlanMode, 'off')
  assert.equal(switch2.body.effective.subagents.maxWorkerSubagents, 1)
  assert.equal(switch2.body.effective.subagents.reviewSubagentCount, 2)
  assert.equal(switch2.body.effective.reviewTier, 'L3')

  const guideText = renderGuidance(switch2.body.effective)
  assert.ok(guideText.includes('当前任务档位：轻量'))
  assert.ok(guideText.includes('执行子代理上限：最多并行派生 1 个'))
  assert.ok(guideText.includes('独立审查子代理数：最多 2 个'))
  assert.ok(guideText.includes('L3（严格对抗审查'))

  // 越界校验
  const bad = validateConfigPatch({
    activeProfile: 'ultra',
    profiles: { light: { subagents: { maxWorkerSubagents: 99 }, reviewTier: 'L9' } },
  })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.length >= 3)
  h3.adapter.dispose()
})

await check('v1.3.0+GateDE: 防临时脚本乒乓与改码后验证循环熔断', async () => {
  const { getEffectiveConfig, DEFAULT_CONFIG } = await import('./core/config.js')
  const stdEff = getEffectiveConfig(DEFAULT_CONFIG)
  assert.equal(stdEff.activeProfile, 'standard')
  assert.equal(stdEff.turbo.forcePlanMode, 'off')
  assert.equal(stdEff.maxPostEditVerifySteps, 2)
  assert.equal(stdEff.maxTotalPostEditVerifySteps, 3)

  const h = createHarness({
    config: {
      activeProfile: 'strict',
    },
  })
  const eff = h.adapter.runtime.effective
  assert.equal(eff.activeProfile, 'strict')
  assert.equal(eff.gates.d, true)
  assert.equal(eff.gates.e, true)
  assert.equal(eff.turbo.forcePlanMode, 'off')
  assert.equal(eff.maxPostEditVerifySteps, 2)
  assert.equal(eff.maxTotalPostEditVerifySteps, 4)
  assert.equal(eff.turbo.periodicAnchorEveryN, 0)

  const agentObj = { id: 'gate-de-agent' }

  // 1. 闸门 D：禁止写 Temp 目录临时脚本（且不应消耗闸门 A 的 planGateFired）
  const tempScript = path.join(os.tmpdir(), 'probe-temp.mjs')
  const dBlock = h.runGuard({
    agent: agentObj,
    name: 'write',
    arguments: JSON.stringify({ file_path: tempScript, content: 'console.log(1)' }),
  })
  assert.ok(typeof dBlock === 'string' && dBlock.includes('禁止先写临时测试/探针脚本'))

  // 1.5 改码前连续 3 次 pwsh 探针应触发纠偏提醒（前 2 次不误报）
  const preShell1 = { agent: agentObj, name: 'pwsh', arguments: JSON.stringify({ command: 'echo probe-1' }) }
  const preShell2 = { agent: agentObj, name: 'pwsh', arguments: JSON.stringify({ command: 'echo probe-2' }) }
  const preShell3 = { agent: agentObj, name: 'pwsh', arguments: JSON.stringify({ command: 'echo probe-3' }) }
  await h.runPost(preShell1, { isError: false, content: [{ type: 'text', text: 'ok' }] })
  const preShellRes2 = await h.runPost(preShell2, { isError: false, content: [{ type: 'text', text: 'ok' }] })
  assert.equal(preShellRes2.additionalContexts?.length || 0, 0)
  const preShellRes3 = await h.runPost(preShell3, { isError: false, content: [{ type: 'text', text: 'ok' }] })
  assert.ok(preShellRes3.additionalContexts?.[0]?.source?.summary?.includes('改码前连续串行 Shell 探针过多'))

  // 1.6 已读过的项目文件即使漏在非空 submit_plan 外，闸门 B 也不误拦并发批；未读的第 3 个新脚本仍拦
  const readB1 = path.join(process.cwd(), 'b1.mjs')
  const readB2 = path.join(process.cwd(), 'b2.mjs')
  const readExtra = path.join(process.cwd(), 'extra-read.mjs')
  const unreadNew = path.join(process.cwd(), 'unread-new.mjs')
  await h.runPost({ agent: agentObj, name: 'read', arguments: JSON.stringify({ file_path: readExtra }) }, { isError: false, content: [{ type: 'text', text: 'code' }] })

  // 2. 先 submit_plan 再改项目代码，进入改码后验证阶段
  const planTool = h.tools.get('submit_plan')
  await planTool.execute({
    goal: 'fix bug',
    filesToRead: ['a.mjs', 'extra-read.mjs'],
    filesToModify: ['a.mjs', 'b1.mjs', 'b2.mjs'],
    verifyCmd: 'node -e "console.log(1)"',
  }, { agent: agentObj })

  const projScript = path.join(process.cwd(), 'a.mjs')
  for (const f of [projScript, readB1, readB2, readExtra]) {
    assert.equal(h.runGuard({
      agent: agentObj,
      name: 'edit',
      arguments: JSON.stringify({ file_path: f }),
    }), undefined, `已读文件 ${path.basename(f)} 不应被闸门 B 误拦`)
    await h.runPost({
      agent: agentObj,
      name: 'edit',
      arguments: JSON.stringify({ file_path: f }),
    }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
  }
  const unreadBlock = h.runGuard({
    agent: agentObj,
    name: 'write',
    arguments: JSON.stringify({ file_path: unreadNew }),
  })
  assert.ok(typeof unreadBlock === 'string' && unreadBlock.includes('未纳入原计划'))

  // 3. 闸门 E：strict 本轮上限 2 次（全会话总预算 4 次），第 1 次警告，第 2 次达到本轮上限，第 3 次硬拦截
  for (let i = 1; i <= 2; i++) {
    const execShell = {
      agent: agentObj,
      name: 'pwsh',
      arguments: JSON.stringify({ command: `echo check-${i}` }),
    }
    assert.equal(h.runGuard(execShell), undefined, `第 ${i} 次验证应放行`)
    const res = await h.runPost(execShell, { isError: false, content: [{ type: 'text', text: '[exit code: 0]' }] })
    if (i === 1) {
      assert.ok(res.additionalContexts?.[0]?.source?.summary?.includes('即将达到改码后验证步数上限'))
    } else if (i === 2) {
      assert.ok(res.additionalContexts?.[0]?.source?.summary?.includes('已达到改码后验证步数上限'))
    }
  }

  const eBlock = h.runGuard({
    agent: agentObj,
    name: 'pwsh',
    arguments: JSON.stringify({ command: 'echo check-3' }),
  })
  assert.ok(typeof eBlock === 'string' && eBlock.includes('验证循环熔断'))

  // 4. 若再次真实修改项目代码，本轮 postEditVerifySteps 重置，但 totalPostEditVerifySteps 继续累计至 4 后硬拦截
  for (let round = 0; round < 2; round++) {
    assert.equal(h.runGuard({
      agent: agentObj,
      name: 'edit',
      arguments: JSON.stringify({ file_path: projScript }),
    }), undefined)
    await h.runPost({
      agent: agentObj,
      name: 'edit',
      arguments: JSON.stringify({ file_path: projScript }),
    }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    const cmd = {
      agent: agentObj,
      name: 'pwsh',
      arguments: JSON.stringify({ command: `echo total-${round}` }),
    }
    assert.equal(h.runGuard(cmd), undefined)
    await h.runPost(cmd, { isError: false, content: [{ type: 'text', text: '[exit code: 0]' }] })
  }

  // 此时 totalPostEditVerifySteps 已达 3 + 3 = 6，即使再改代码也不得重置总预算
  await h.runPost({
    agent: agentObj,
    name: 'edit',
    arguments: JSON.stringify({ file_path: projScript }),
  }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
  const eTotalBlock = h.runGuard({
    agent: agentObj,
    name: 'pwsh',
    arguments: JSON.stringify({ command: 'echo over-total' }),
  })
  assert.ok(typeof eTotalBlock === 'string' && eTotalBlock.includes('本阶段改码后验证总预算'))

  h.adapter.dispose()
})

await check('v1.3.4+Version: SemVer 解析、GitHub 检测、包/Git 双模式自更新与前端语法校验', async () => {
  const { execFileSync } = await import('node:child_process')
  const { parseSemver, compareSemver, parseGitHubRepo, decideVersionStatus } = await import('./core/version.js')
  const { createUpdater } = await import('./host/updater.js')

  // 1. pure core/version.js
  assert.deepEqual(parseSemver('v1.3.4')?.raw, '1.3.4')
  assert.equal(parseSemver('bad-ver'), null)
  assert.equal(compareSemver('1.4.0', '1.3.9'), 1)
  assert.equal(compareSemver('v1.3.0', '1.3.0'), 0)
  assert.equal(compareSemver('1.3.0-beta.1', '1.3.0'), -1)
  assert.equal(parseGitHubRepo('git+https://github.com/yaoshisixiang/plan-and-pace-guard.git')?.repo, 'plan-and-pace-guard')
  assert.equal(parseGitHubRepo('git@github.com:yaoshisixiang/plan-and-pace-guard.git')?.owner, 'yaoshisixiang')
  assert.equal(decideVersionStatus({ runningVersion: '1.3.0', diskVersion: '1.3.0', latestVersion: '1.4.0' }), 'update-available')
  assert.equal(decideVersionStatus({ runningVersion: '1.3.0', diskVersion: '1.4.0', latestVersion: '1.4.0' }), 'pending-reload')
  assert.equal(decideVersionStatus({ runningVersion: '1.3.0', diskVersion: '1.3.0', latestVersion: '1.2.0' }), 'ahead')
  assert.equal(decideVersionStatus({ runningVersion: '1.3.0', diskVersion: '1.3.0', latestVersion: '1.3.0', isGitBehind: true }), 'update-available')

  // 2. adapter 注册 VERSION_ROUTE 与 UPDATE_ROUTE 并随 dispose 清理
  const hRoutes = createHarness()
  assert.ok(hRoutes.routes.some((r) => r.path === adapterMod.VERSION_ROUTE))
  assert.ok(hRoutes.routes.some((r) => r.path === adapterMod.UPDATE_ROUTE))
  hRoutes.adapter.dispose()
  assert.equal(hRoutes.routes.some((r) => r.path === adapterMod.VERSION_ROUTE), false)
  assert.equal(hRoutes.routes.some((r) => r.path === adapterMod.UPDATE_ROUTE), false)

  // 3. client/index.js 语法有效（零构建 UMD 可直接被浏览器解析）
  const clientSrc = fs.readFileSync(path.join(here, 'client/index.js'), 'utf8')
  assert.doesNotThrow(() => new Function(clientSrc))

  // 4. package 模式端到端检测 + 预检拦截 + 覆盖更新 + HMR 热重载调度
  const pkgRoot = makeTempDir('ppg-pkg-mode-')
  try {
    const appDir = path.join(pkgRoot, 'installed')
    const buildDir = path.join(pkgRoot, 'build')
    fs.mkdirSync(path.join(appDir, 'client'), { recursive: true })
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({
      name: 'plan-and-pace-guard',
      version: '1.3.0',
      repository: 'https://github.com/yaoshisixiang/plan-and-pace-guard.git',
    }))
    fs.writeFileSync(path.join(appDir, 'index.js'), 'export function apply() {}\n')
    fs.writeFileSync(path.join(appDir, 'client/index.js'), '// old\n')

    const makeTgz = (name, ver, entryCode) => {
      const stage = path.join(buildDir, name)
      fs.mkdirSync(path.join(stage, 'package', 'client'), { recursive: true })
      fs.writeFileSync(path.join(stage, 'package', 'package.json'), JSON.stringify({
        name: 'plan-and-pace-guard',
        version: ver,
      }))
      fs.writeFileSync(path.join(stage, 'package', 'index.js'), entryCode)
      fs.writeFileSync(path.join(stage, 'package', 'client', 'index.js'), `// ${ver}\n`)
      const tgz = path.join(buildDir, `${name}.tgz`)
      execFileSync('tar', ['-czf', tgz, '-C', stage, 'package'], { windowsHide: true })
      return fs.readFileSync(tgz)
    }

    const goodTgz = makeTgz('good', '9.9.9', 'export function apply() { return true }\n')
    const badTgz = makeTgz('bad', '9.9.9', 'export function apply() { const x = ; }\n')
    let activeTgz = goodTgz
    let fetchCalls = 0
    const mockFetch = async (url) => {
      fetchCalls += 1
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              tag_name: 'v9.9.9',
              html_url: 'https://github.com/yaoshisixiang/plan-and-pace-guard/releases/tag/v9.9.9',
              body: 'New release notes',
              assets: [{ name: 'plan-and-pace-guard-9.9.9.tgz', browser_download_url: 'https://objects.githubusercontent.com/test/good.tgz' }],
            }
          },
        }
      }
      if (url.includes('/contents/package.json')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ version: '1.2.0' }) } }
      }
      if (url === 'https://objects.githubusercontent.com/test/good.tgz') {
        return { ok: true, status: 200, async arrayBuffer() { return activeTgz } }
      }
      return { ok: false, status: 404, async text() { return 'not found' } }
    }

    let hmrReconciled = 0
    const mockCtx = {
      get(name) {
        if (name !== 'hmr') return undefined
        return {
          async runExclusive(fn) { return fn() },
          async reconcileProfile() { hmrReconciled += 1 },
        }
      },
    }

    const updater = createUpdater({ pluginDir: appDir, runningVersion: '1.3.0', ctx: mockCtx, fetchImpl: mockFetch })
    const c1 = await updater.checkForUpdate()
    assert.equal(c1.ok, true)
    assert.equal(c1.status, 'update-available')
    assert.equal(c1.latestVersion, '9.9.9')
    assert.equal(c1.canAutoUpdate, true)

    // 缓存命中（不重复请求）
    const callsBeforeCache = fetchCalls
    const c2 = await updater.checkForUpdate()
    assert.equal(c2.cached, true)
    assert.equal(fetchCalls, callsBeforeCache)

    // 坏包预检拦截，不破坏现网文件
    activeTgz = badTgz
    const badRes = await updater.performUpdate()
    assert.equal(badRes.ok, false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version, '1.3.0')

    // 好包更新成功 + 调度 HMR
    activeTgz = goodTgz
    const okRes = await updater.performUpdate()
    assert.equal(okRes.ok, true)
    assert.equal(okRes.updated, true)
    assert.equal(okRes.toVersion, '9.9.9')
    assert.equal(okRes.reloadMode, 'hmr')
    assert.equal(JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version, '9.9.9')
    assert.ok(fs.readFileSync(path.join(appDir, 'client/index.js'), 'utf8').includes('9.9.9'))
    okRes.scheduleReload?.()
    await new Promise((r) => setTimeout(r, 350))
    assert.equal(hmrReconciled, 1)
  } finally {
    rmDirForce(pkgRoot)
  }

  // 5. git 模式：脏工作区拒绝自动更新，干净后 git pull --ff-only 成功更新
  const gitRoot = makeTempDir('ppg-git-mode-')
  try {
    const bare = path.join(gitRoot, 'remote.git')
    const seed = path.join(gitRoot, 'seed')
    const local = path.join(gitRoot, 'local')
    execFileSync('git', ['init', '--bare', bare], { windowsHide: true })
    execFileSync('git', ['clone', bare, seed], { windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: seed, windowsHide: true })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seed, windowsHide: true })
    execFileSync('git', ['checkout', '-B', 'main'], { cwd: seed, windowsHide: true })
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'plan-and-pace-guard', version: '1.3.0' }))
    execFileSync('git', ['add', '.'], { cwd: seed, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'v1.3.0'], { cwd: seed, windowsHide: true })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seed, windowsHide: true })

    execFileSync('git', ['clone', '--branch', 'main', bare, local], { windowsHide: true })

    // 远端推入 v1.4.0
    fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'plan-and-pace-guard', version: '1.4.0' }))
    execFileSync('git', ['add', '.'], { cwd: seed, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'v1.4.0'], { cwd: seed, windowsHide: true })
    execFileSync('git', ['push', 'origin', 'main'], { cwd: seed, windowsHide: true })

    const gitFetch = async (url) => {
      if (url.includes('/releases/latest')) return { ok: false, status: 404, async text() { return '' } }
      if (url.includes('/contents/package.json')) return { ok: true, status: 200, async text() { return JSON.stringify({ version: '1.4.0' }) } }
      return { ok: false, status: 404, async text() { return '' } }
    }
    const gitUpdater = createUpdater({ pluginDir: local, runningVersion: '1.3.0', fetchImpl: gitFetch })

    // 脏工作区：拒绝更新
    fs.writeFileSync(path.join(local, 'dirty.txt'), 'uncommitted')
    const dirtyCheck = await gitUpdater.checkForUpdate({ force: true })
    assert.equal(dirtyCheck.installMode, 'git')
    assert.equal(dirtyCheck.gitDirty, true)
    assert.equal(dirtyCheck.canAutoUpdate, false)
    const dirtyRes = await gitUpdater.performUpdate()
    assert.equal(dirtyRes.ok, false)
    assert.equal(dirtyRes.statusCode, 409)

    // 清理后：git pull --ff-only 成功升级到 1.4.0
    fs.rmSync(path.join(local, 'dirty.txt'))
    const cleanRes = await gitUpdater.performUpdate()
    assert.equal(cleanRes.ok, true)
    assert.equal(cleanRes.updated, true)
    assert.equal(cleanRes.toVersion, '1.4.0')
    assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'package.json'), 'utf8')).version, '1.4.0')
  } finally {
    rmDirForce(gitRoot)
  }
})

await check('v1.3.5+ClientSlots & Async webServer inject: 列表槽位 id/order 与延迟 webServer 路由注册', async () => {
  // 1. client/index.js 槽位注册规范：plugins.bundle.config 用 key，conversation.input.left 用 id + order
  const clientSrc = fs.readFileSync(new URL('./client/index.js', import.meta.url), 'utf8')
  const mod = { exports: {} }
  const fn = new Function('module', 'exports', 'window', clientSrc)
  fn(mod, mod.exports, {})
  assert.equal(mod.exports.id, 'plan-and-pace-guard')
  const registeredSlots = []
  let disposedCount = 0
  const mockReact = {
    createElement: () => null,
    useCallback: (f) => f,
    useEffect: () => {},
    useMemo: (f) => f(),
    useRef: (v) => ({ current: v }),
    useState: (v) => [v, () => {}],
  }
  const mockClientCtx = {
    slots: {
      inject(slotName, factory) {
        return factory()
      },
      register(descriptor, component) {
        registeredSlots.push({ descriptor, component })
        return () => { disposedCount += 1 }
      },
    },
    effect(cb) {
      return cb()
    },
  }
  const clientPlugin = mod.exports.factory((name) => (name === 'react' ? mockReact : null))
  clientPlugin.apply(mockClientCtx)
  const configSlot = registeredSlots.find((s) => s.descriptor.name === 'plugins.bundle.config')
  const capsuleSlot = registeredSlots.find((s) => s.descriptor.name === 'conversation.input.left')
  assert.ok(configSlot, '应注册 plugins.bundle.config')
  assert.equal(configSlot.descriptor.key, 'plan-and-pace-guard')
  assert.ok(capsuleSlot, '应注册 conversation.input.left')
  assert.equal(capsuleSlot.descriptor.id, 'plan-and-pace-guard-profile-capsule')
  assert.equal(typeof capsuleSlot.descriptor.order, 'number')
  assert.equal(capsuleSlot.descriptor.key, undefined, '列表槽位不应传入 key')

  // 2. host/adapter.js 与 host/turbo.js 延迟 webServer 注入：冷启动时 webServer 尚未就绪，就绪后自动补挂 4 条路由
  const { TURBO_DIAG_ROUTE } = await import('./host/turbo.js')
  const injectCallbacks = []
  const asyncRoutes = []
  const routeDisposeCalls = []
  let injectDisposed = 0
  const scopedEffectCleanups = []
  const mockAsyncCtx = {
    pluginDataDir: defaultDataDir(),
    tools: { register() { return () => {} }, guard() { return () => {} } },
    systemPrompt: { section() { return () => {} } },
    on() { return () => {} },
    effect() {},
    get() { return undefined },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        injectCallbacks.push(cb)
        return () => {
          injectDisposed += 1
          while (scopedEffectCleanups.length > 0) {
            const cleanup = scopedEffectCleanups.pop()
            if (typeof cleanup === 'function') cleanup()
          }
        }
      }
      return () => {}
    },
  }
  const asyncAdapter = adapterMod.createAdapter(mockAsyncCtx, {})
  assert.equal(injectCallbacks.length, 2, 'adapter 与 turbo 均应通过 ctx.inject([webServer]) 订阅延迟就绪')
  assert.equal(asyncRoutes.length, 0, 'webServer 未就绪前不应提前注册路由')
  const scopedCtx = {
    get(name) {
      if (name !== 'webServer') return undefined
      return {
        register(spec) {
          asyncRoutes.push(spec)
          return () => { routeDisposeCalls.push(spec.path) }
        },
      }
    },
    effect(cb) {
      scopedEffectCleanups.push(cb())
    },
  }
  for (const cb of injectCallbacks) cb(scopedCtx)
  assert.ok(asyncRoutes.some((r) => r.path === adapterMod.CONFIG_ROUTE))
  assert.ok(asyncRoutes.some((r) => r.path === adapterMod.VERSION_ROUTE))
  assert.ok(asyncRoutes.some((r) => r.path === adapterMod.UPDATE_ROUTE))
  assert.ok(asyncRoutes.some((r) => r.path === TURBO_DIAG_ROUTE))
  assert.equal(asyncRoutes.length, 4)
  asyncAdapter.dispose()
  assert.equal(injectDisposed, 2)
  assert.equal(routeDisposeCalls.length, 4)
})

await check('v1.3.6+AuditFixes: 安全守卫、Turbo 400/Anthropic、配置裁剪与路径边界回归测试', async () => {
  const { parseGitHubRepo } = await import('./core/version.js')
  const { createUpdater } = await import('./host/updater.js')
  const { resolveConfig, validateConfigPatch } = await import('./core/config.js')
  const { rewritePayload } = await import('./core/turbo-rewriter.js')
  const { createTurboRuntime } = await import('./host/turbo.js')
  const { extractTargetPaths, isTempScriptPath, normalizePath } = await import('./core/classify.js')
  const { createState } = await import('./core/state.js')
  const { applyPlan } = await import('./core/gates.js')

  // 1. allowLocalRequest 本机同源与 Content-Type 守卫
  const checkLocal = (headers, opts) => {
    const stub = createHttpStub()
    stub.req.headers = headers
    const allowed = adapterMod.allowLocalRequest({}, stub.req, stub.res, opts)
    return { allowed, status: stub.response.statusCode }
  }
  assert.deepEqual(checkLocal({ host: 'evil.example:53227' }), { allowed: false, status: 403 })
  assert.deepEqual(checkLocal({ host: '127.0.0.1:53227', 'sec-fetch-site': 'cross-site' }), { allowed: false, status: 403 })
  assert.deepEqual(checkLocal({ host: '127.0.0.1:53227', origin: 'https://evil.example' }), { allowed: false, status: 403 })
  assert.deepEqual(
    checkLocal({ host: '127.0.0.1:53227', 'content-type': 'text/plain' }, { checkContentType: true }),
    { allowed: false, status: 415 },
  )
  assert.deepEqual(
    checkLocal(
      {
        host: '127.0.0.1:53227',
        'sec-fetch-site': 'same-origin',
        origin: 'http://127.0.0.1:53227',
        'content-type': 'application/json',
      },
      { checkContentType: true },
    ),
    { allowed: true, status: 0 },
  )

  // 2. parseGitHubRepo 拒绝路径穿越段
  assert.equal(parseGitHubRepo('https://github.com/../evil'), null)
  assert.equal(parseGitHubRepo('github.com/owner/..'), null)

  // 3. updater.js 拒绝非 GitHub 白名单域名 downloadUrl
  const evilPkgDir = makeTempDir('ppg-evil-url-')
  try {
    fs.writeFileSync(path.join(evilPkgDir, 'package.json'), JSON.stringify({
      name: 'plan-and-pace-guard',
      version: '1.3.0',
      repository: 'https://github.com/yaoshisixiang/plan-and-pace-guard.git',
    }))
    let evilFetched = false
    const evilFetch = async (url) => {
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              tag_name: 'v9.9.9',
              assets: [{ name: 'plan-and-pace-guard-9.9.9.tgz', browser_download_url: 'https://evil.example/a.tgz' }],
            }
          },
        }
      }
      if (url.includes('/contents/package.json')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ version: '1.3.0' }) } }
      }
      evilFetched = true
      return { ok: false, status: 500, async text() { return 'should not fetch' } }
    }
    const evilUpdater = createUpdater({ pluginDir: evilPkgDir, runningVersion: '1.3.0', fetchImpl: evilFetch })
    const updRes = await evilUpdater.performUpdate()
    assert.equal(updRes.ok, false)
    assert.ok(updRes.error.includes('不在允许列表'))
    assert.equal(evilFetched, false)
  } finally {
    rmDirForce(evilPkgDir)
  }

  // 4. resolveConfig 与 validateConfigPatch 边界与作用域校验
  assert.equal(resolveConfig({ maxScriptWrites: 0 }).maxScriptWrites, 1)
  assert.equal(
    validateConfigPatch({ profiles: { light: { turbo: { whitelistHosts: ['x.com'] } } } }).ok,
    false,
  )
  assert.equal(validateConfigPatch(null).ok, false)

  // 5. rewritePayload('deepseek-anthropic', ...) 与 Turbo 400 回退
  const anthropicMsgs = [
    { role: 'user', content: '修复 runner.mjs 缺陷' },
    { role: 'assistant', content: '正在查看代码' },
    { role: 'user', content: '继续' },
  ]
  const rwAnchor = rewritePayload('deepseek-anthropic', { messages: anthropicMsgs }, { midSystemAnchor: true })
  assert.equal(rwAnchor.modified, true)
  assert.equal(rwAnchor.reason, 'anthropic-anchor')
  assert.equal(rwAnchor.body.messages.at(-1).role, 'user', 'Anthropic 末条为 user 时不追加末尾 role: system')
  assert.ok(Array.isArray(rwAnchor.body.messages.at(-1).content) && rwAnchor.body.messages.at(-1).content.length === 2)

  const rwThinking = rewritePayload(
    'deepseek-anthropic',
    {
      messages: anthropicMsgs,
      thinking: { type: 'enabled' },
      tools: [{ name: 'submit_plan' }],
    },
    { forcePlan: true },
  )
  assert.equal(rwThinking.modified, true)
  assert.equal(rwThinking.reason, 'anthropic-anchor-forced')
  assert.equal(rwThinking.body.tool_choice, undefined)
  assert.equal(rwThinking.body.messages.at(-1).role, 'user')

  // Turbo 400 回退重试原始请求体
  const prevFetch = globalThis.fetch
  const fetchBodies = []
  globalThis.fetch = async (_url, init) => {
    fetchBodies.push(JSON.parse(init.body))
    if (fetchBodies.length === 1) {
      return new Response('bad request', { status: 400 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  let llmHandler = null
  const turboCtx = {
    on(ev, fn) {
      if (ev === 'llm/stream') llmHandler = fn
      return () => {}
    },
    get() { return undefined },
  }
  const turboRt = createTurboRuntime({
    ctx: turboCtx,
    config: { enabled: true, forcePlanMode: 'first-step', whitelistHosts: ['api.commandcode.ai'] },
  })
  try {
    turboRt.mount(turboCtx)
    assert.equal(typeof llmHandler, 'function')
    const res400 = await llmHandler({ sessionId: 's-400' }, async () => {
      return globalThis.fetch('https://api.commandcode.ai/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          messages: [{ role: 'user', content: '修复 bug' }],
          tools: [{ type: 'function', function: { name: 'submit_plan' } }],
        }),
      })
    })
    assert.equal(res400.status, 200)
    assert.equal(fetchBodies.length, 2)
    assert.ok(fetchBodies[0].tool_choice, '首次请求应被改写注入 tool_choice')
    assert.equal(fetchBodies[1].tool_choice, undefined, '400 回退重试必须使用原始请求体')
    assert.equal(turboRt.getDiag().stats.fallbackCount, 1)
  } finally {
    turboRt.dispose()
    globalThis.fetch = prevFetch
  }

  // 6. extractTargetPaths 数组入参 & isTempScriptPath 非系统 Temp 目录边界
  const multi = extractTargetPaths({ path: ['a.js', 'b.ts'] }, 'multiedit')
  assert.deepEqual(multi, [normalizePath('a.js'), normalizePath('b.ts')])
  assert.equal(isTempScriptPath('F:\\repo\\src\\temp\\helper.js'), false)

  // 7. applyPlan 重置 totalPostEditVerifySteps
  const st = createState()
  st.totalPostEditVerifySteps = 3
  st.postEditVerifySteps = 2
  applyPlan(st, { filesToModify: ['a.js'] })
  assert.equal(st.totalPostEditVerifySteps, 0)
  assert.equal(st.postEditVerifySteps, 0)
  assert.equal(st.planned, true)
})

await check('v1.3.7+P1/P2: 客户端注入/版本校验/配置上限/Turbo消费与422/HTTP防护/预检与tar回归', async () => {
  const { execFileSync } = await import('node:child_process')
  const { parseSemver, parseGitHubRepo } = await import('./core/version.js')
  const { validateConfigPatch } = await import('./core/config.js')
  const { evaluateGate, applyPlan } = await import('./core/gates.js')
  const { buildToolsets } = await import('./core/classify.js')
  const { createState } = await import('./core/state.js')
  const { rewritePayload, isReadOnlyReviewContext } = await import('./core/turbo-rewriter.js')
  const { createTurboRuntime, TURBO_DIAG_ROUTE } = await import('./host/turbo.js')
  const { createUpdater } = await import('./host/updater.js')

  // 1. package.json dsh.client.inject 声明与 client/index.js 槽位注册一致性
  const pkgJson = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'))
  const clientInject = pkgJson?.dsh?.client?.inject ?? []
  assert.ok(clientInject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'))
  assert.ok(clientInject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  const clientSrc = fs.readFileSync(path.join(here, 'client', 'index.js'), 'utf8')
  assert.ok(clientSrc.includes("slots.inject('plugins.bundle.config'"))
  assert.ok(clientSrc.includes("slots.inject('conversation.input.left'"))

  // 2. core/version.js: 拒绝 ... 仓库段、超过 MAX_SAFE_INTEGER 的 semver 及大数字 prerelease 精确比较
  const { compareSemver } = await import('./core/version.js')
  assert.equal(parseGitHubRepo('https://github.com/owner/...'), null)
  assert.equal(parseGitHubRepo('https://github.com/.../repo'), null)
  assert.equal(parseSemver('9007199254740992.0.0'), null)
  assert.equal(parseSemver('1.9007199254740992.0'), null)
  assert.equal(parseSemver('1.0.9007199254740992'), null)
  assert.equal(compareSemver('1.0.0-9007199254740993', '1.0.0-9007199254740992'), 1)
  assert.equal(compareSemver('1.0.0-01', '1.0.0-1'), 0)

  // 3. core/config.js: 拒绝未知档位 id、先去重再判上限、resolveConfig 同样限流
  const { resolveConfig } = await import('./core/config.js')
  assert.equal(validateConfigPatch({ profiles: { enterprise: { guidance: false } } }).ok, false)
  assert.equal(
    validateConfigPatch({ envNoisePatterns: Array.from({ length: 51 }, (_, i) => `err_${i}`) }).ok,
    false,
  )
  assert.equal(validateConfigPatch({ envNoisePatterns: Array.from({ length: 60 }, () => 'DUP_SSL') }).ok, true)
  assert.equal(validateConfigPatch({ envNoisePatterns: ['x'.repeat(201)] }).ok, false)
  assert.equal(resolveConfig({ envNoisePatterns: Array.from({ length: 70 }, (_, i) => `p_${i}`) }).envNoisePatterns.length, 50)

  // 4. core/gates.js: applyPlan 重置本阶段验证预算，闸门 E 提示含「本阶段累计」
  const gateState = createState()
  gateState.hasMutatedCode = true
  gateState.postEditVerifySteps = 2
  gateState.totalPostEditVerifySteps = 3
  const gateDenial = evaluateGate({
    state: gateState,
    exec: { name: 'pwsh', arguments: { command: 'node -v' } },
    config: { maxPostEditVerifySteps: 2, maxTotalPostEditVerifySteps: 3, gates: { e: true } },
    toolsets: buildToolsets({}),
  })
  assert.equal(typeof gateDenial, 'string')
  assert.ok(gateDenial.includes('本阶段累计'))
  applyPlan(gateState, { filesToModify: ['a.js'] })
  assert.equal(gateState.postEditVerifySteps, 0)
  assert.equal(gateState.totalPostEditVerifySteps, 0)

  // 5. core/turbo-rewriter.js & host/turbo.js: 只读判定、anthropic-anchor-forced 单次消费与 422 回退
  assert.equal(
    isReadOnlyReviewContext([{ role: 'user', content: '只读审查' }], [{ name: 'mcp__fs__edit_file' }, { name: 'read_file' }]),
    false,
  )
  assert.equal(
    isReadOnlyReviewContext([{ role: 'user', content: '只读审查' }], [{ name: 'pwsh' }, { name: 'read_file' }]),
    true,
  )

  const prevFetch = globalThis.fetch
  const seenAnthropicBodies = []
  let force422Phase = false
  let fallbackFetchBodies = []
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(init.body)
    if (String(url).includes('api.deepseek.com')) {
      seenAnthropicBodies.push(parsed)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (force422Phase) {
      fallbackFetchBodies.push(parsed)
      if (fallbackFetchBodies.length === 1) {
        return new Response('unprocessable entity', { status: 422 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  let llmHandler = null
  const registeredTurboRoutes = []
  const turboCtx = {
    on(ev, fn) {
      if (ev === 'llm/stream') llmHandler = fn
      return () => {}
    },
    get(name) {
      if (name === 'webServer') {
        return { register: (spec) => { registeredTurboRoutes.push(spec); return () => {} } }
      }
      return undefined
    },
  }
  const turboRt = createTurboRuntime({
    ctx: turboCtx,
    config: {
      enabled: true,
      forcePlanMode: 'first-step',
      periodicAnchorEveryN: 0,
      whitelistHosts: ['api.deepseek.com', 'api.commandcode.ai'],
    },
  })
  try {
    turboRt.mount(turboCtx)
    const antReqBody = {
      messages: [
        { role: 'user', content: '修复 runner.mjs 缺陷' },
        { role: 'assistant', content: '正在分析' },
        { role: 'user', content: '请继续' },
      ],
      thinking: { type: 'enabled' },
      tools: [{ name: 'submit_plan' }],
    }
    // 第一次触发 anthropic-anchor-forced 并消费
    await llmHandler({ sessionId: 's-ant-once' }, async () =>
      globalThis.fetch('https://api.deepseek.com/anthropic/v1/messages', {
        method: 'POST',
        body: JSON.stringify(antReqBody),
      }))
    // 第二次同会话不再重复注入 forcePlan 锚点
    await llmHandler({ sessionId: 's-ant-once' }, async () =>
      globalThis.fetch('https://api.deepseek.com/anthropic/v1/messages', {
        method: 'POST',
        body: JSON.stringify(antReqBody),
      }))
    assert.equal(seenAnthropicBodies.length, 2)
    assert.equal(seenAnthropicBodies[0].messages.at(-1).role, 'user')
    assert.ok(Array.isArray(seenAnthropicBodies[0].messages.at(-1).content), '首次应就地注入末条 user content')
    assert.deepEqual(seenAnthropicBodies[1], antReqBody, 'anthropic-anchor-forced 单次消费后不得重复注入')
    assert.equal(turboRt.getDiag().stats.forcePlanCalls, 1)

    // 422 回退重试原始请求体
    force422Phase = true
    const res422 = await llmHandler({ sessionId: 's-422' }, async () =>
      globalThis.fetch('https://api.commandcode.ai/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          messages: [{ role: 'user', content: '修复 bug' }],
          tools: [{ type: 'function', function: { name: 'submit_plan' } }],
        }),
      }))
    assert.equal(res422.status, 200)
    assert.equal(fallbackFetchBodies.length, 2)
    assert.ok(fallbackFetchBodies[0].tool_choice)
    assert.equal(fallbackFetchBodies[1].tool_choice, undefined, '422 回退必须重试原始请求体')
    assert.equal(turboRt.getDiag().stats.fallbackCount, 1)

    // allowLocalTurboReq 拦截恶意 Host (403)
    const diagRoute = registeredTurboRoutes.find((r) => r.path === TURBO_DIAG_ROUTE)
    assert.ok(diagRoute)
    const badHostStub = createHttpStub()
    badHostStub.req.headers = { host: 'evil.example:53227' }
    diagRoute.handler(badHostStub.req, badHostStub.res)
    assert.equal(badHostStub.response.statusCode, 403)
  } finally {
    turboRt.dispose()
    globalThis.fetch = prevFetch
  }

  // 6. host/adapter.js: allowLocalRequest 拦截缺失 Content-Type 的 POST (415)、含逗号 Host (403) 与超限 body (413)
  const hSec = createHarness()
  const noCtStub = createHttpStub(JSON.stringify({ maxScriptWrites: 3 }), { omitContentType: true })
  noCtStub.req.method = 'POST'
  noCtStub.req.headers = { host: '127.0.0.1:53227' }
  await routeOf(hSec).handler(noCtStub.req, noCtStub.res)
  assert.equal(noCtStub.response.statusCode, 415)

  const commaHostStub = createHttpStub()
  commaHostStub.req.headers = { host: '127.0.0.1:53227, evil.example' }
  assert.equal(adapterMod.allowLocalRequest({}, commaHostStub.req, commaHostStub.res), false)
  assert.equal(commaHostStub.response.statusCode, 403)

  const bigStub = createHttpStub(JSON.stringify({ note: 'x'.repeat(70 * 1024) }))
  bigStub.req.method = 'PUT'
  await routeOf(hSec).handler(bigStub.req, bigStub.res)
  assert.equal(bigStub.response.statusCode, 413)

  // 7. host/updater.js: preflight(ELECTRON_RUN_AS_NODE=1 & PREFLIGHT_OK)、无 apply 坏包拦截、20MB 上限与 tar -tvzf 失败不吞错
  const updDir = makeTempDir('ppg-updater-p2-')
  const installedDir = path.join(updDir, 'installed')
  const stageSrc = path.join(updDir, 'src', 'package')
  fs.mkdirSync(installedDir, { recursive: true })
  fs.mkdirSync(stageSrc, { recursive: true })
  fs.writeFileSync(path.join(installedDir, 'package.json'), JSON.stringify({
    name: 'plan-and-pace-guard',
    version: '1.3.0',
    repository: 'https://github.com/yaoshisixiang/plan-and-pace-guard.git',
  }))
  fs.writeFileSync(path.join(installedDir, 'index.js'), 'export function apply() {}\n')

  // 无 apply 导出的坏包（语法合法但缺少 apply）在真实 Electron-as-Node 子进程预检中被拦截
  fs.writeFileSync(path.join(stageSrc, 'package.json'), JSON.stringify({
    name: 'plan-and-pace-guard',
    version: '9.9.9',
  }))
  fs.writeFileSync(path.join(stageSrc, 'index.js'), 'export const notApply = 1\n')
  const noApplyTgz = path.join(updDir, 'no-apply.tgz')
  execFileSync('tar', ['-czf', noApplyTgz, '-C', path.join(updDir, 'src'), 'package'], { windowsHide: true })
  const noApplyBuf = fs.readFileSync(noApplyTgz)

  const makeUpdaterFetch = (tgzBuf, headers) => async (url) => {
    if (url.includes('/releases/latest')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            tag_name: 'v9.9.9',
            assets: [{ name: 'plan-and-pace-guard-9.9.9.tgz', browser_download_url: 'https://objects.githubusercontent.com/test/u.tgz' }],
          }
        },
      }
    }
    if (url.includes('/contents/package.json')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ version: '1.2.0' }) } }
    }
    if (url === 'https://objects.githubusercontent.com/test/u.tgz') {
      return { ok: true, status: 200, headers, async arrayBuffer() { return tgzBuf } }
    }
    return { ok: false, status: 404, async text() { return '' } }
  }

  const realNoApplyUpdater = createUpdater({
    pluginDir: installedDir,
    runningVersion: '1.3.0',
    fetchImpl: makeUpdaterFetch(noApplyBuf),
  })
  const noApplyRes = await realNoApplyUpdater.performUpdate()
  assert.equal(noApplyRes.ok, false)
  assert.ok(noApplyRes.error.includes('apply'), 'Electron-as-Node 预检应拦截缺少 apply 导出的包')

  // Content-Length 超 20 MB 被中止
  const bigHeaderUpdater = createUpdater({
    pluginDir: installedDir,
    runningVersion: '1.3.0',
    fetchImpl: makeUpdaterFetch(noApplyBuf, new Headers({ 'content-length': String(21 * 1024 * 1024) })),
  })
  const bigDlRes = await bigHeaderUpdater.performUpdate()
  assert.equal(bigDlRes.ok, false)
  assert.ok(bigDlRes.error.includes('20 MB'))

  // tar -tvzf 失败不被静默吞掉
  const tvzfFailUpdater = createUpdater({
    pluginDir: installedDir,
    runningVersion: '1.3.0',
    fetchImpl: makeUpdaterFetch(noApplyBuf),
    execImpl: async (cmd, args) => {
      if (cmd === 'tar' && args[0] === '-tvzf') throw new Error('tvzf corrupted')
      if (cmd === 'tar' && args[0] === '-tzf') return { stdout: 'package/package.json\npackage/index.js\n', stderr: '' }
      return { stdout: '', stderr: '' }
    },
  })
  const tvzfRes = await tvzfFailUpdater.performUpdate()
  assert.equal(tvzfRes.ok, false)
  assert.ok(tvzfRes.error.includes('校验更新包条目权限失败'))

  // preflight 传入 ELECTRON_RUN_AS_NODE=1 且要求输出 PREFLIGHT_OK
  fs.writeFileSync(path.join(stageSrc, 'index.js'), 'export function apply() { return true }\n')
  const okTgz = path.join(updDir, 'ok.tgz')
  execFileSync('tar', ['-czf', okTgz, '-C', path.join(updDir, 'src'), 'package'], { windowsHide: true })
  const okBuf = fs.readFileSync(okTgz)
  const seenPreflights = []
  const preflightSpyUpdater = createUpdater({
    pluginDir: installedDir,
    runningVersion: '1.3.0',
    fetchImpl: makeUpdaterFetch(okBuf),
    execImpl: async (cmd, args, opts) => {
      if (cmd === 'tar') {
        const stdout = execFileSync(cmd, args, { windowsHide: true, encoding: 'utf8' })
        return { stdout, stderr: '' }
      }
      seenPreflights.push({ cmd, args, env: opts?.env })
      return { stdout: 'NO_OK_MARKER', stderr: '' }
    },
  })
  const preflightMissingOk = await preflightSpyUpdater.performUpdate()
  assert.equal(seenPreflights.length, 1)
  assert.equal(seenPreflights[0].env?.ELECTRON_RUN_AS_NODE, '1')
  assert.ok(String(seenPreflights[0].args?.join(' ')).includes('PREFLIGHT_OK'))
  assert.equal(preflightMissingOk.ok, false)
  assert.ok(preflightMissingOk.error.includes('PREFLIGHT_OK'))

  // 8. client/index.js: envNoisePatterns 仅按换行切分保留逗号、onReset 剥离 activeProfile、activateProfileOnly 与 syncDraftsFromConfig 清错
  assert.match(clientSrc, /splitList\(listDrafts\.envNoisePatterns,\s*true\)/)
  const splitMatch = /function splitList\(text, linesOnly(?:\s*=\s*false)?\)\s*\{[\s\S]*?\n\}/.exec(clientSrc)
  assert.ok(splitMatch, 'client/index.js 必须存在 splitList 函数')
  const splitListFn = new Function(`${splitMatch[0]}; return splitList;`)()
  assert.deepEqual(splitListFn('foo,bar\n  a{1,2}  \r\nfoo,bar', true), ['foo,bar', 'a{1,2}'])
  assert.match(clientSrc, /const onReset = useCallback\(\(\)\s*=>\s*\{[\s\S]*?const\s*\{\s*activeProfile:\s*_omitted,\s*\.\.\.resetPayload\s*\}\s*=\s*defaults[\s\S]*?save\(resetPayload\)/)
  assert.ok(clientSrc.includes('activateProfileOnly'), '必须存在保留未保存草稿的 activateProfileOnly')
  assert.match(clientSrc, /syncDraftsFromConfig[\s\S]*?updateFieldErrors\(\{\}\)/)

  // 9. core/turbo-rewriter.js: 带 shell 的只读审查提示词判定 + Anthropic prefill 首条 user 合并
  assert.equal(
    isReadOnlyReviewContext(
      [{ role: 'user', content: '请进行只读审查，按 Blocker / Major 输出结论' }],
      [{ type: 'function', function: { name: 'pwsh' } }, { type: 'function', function: { name: 'read_file' } }],
    ),
    true,
  )
  assert.equal(
    isReadOnlyReviewContext(
      [{ role: 'user', content: '任务目标：修复项目缺陷；可派生 2 个只读审查子代理。' }],
      [{ type: 'function', function: { name: 'pwsh' } }, { type: 'function', function: { name: 'read_file' } }],
    ),
    false,
  )
  const prefillPayload = {
    model: 'deepseek-chat',
    messages: [
      { role: 'user', content: '审查这段代码' },
      { role: 'assistant', content: '好的，我先看：' },
    ],
  }
  const prefillRes = rewritePayload('deepseek-anthropic', prefillPayload, { midSystemAnchor: true, anchorText: '[ANCHOR]' })
  assert.equal(prefillRes.modified, true)
  assert.equal(prefillRes.body.messages.some((m) => m.role === 'system'), false)
  assert.ok(Array.isArray(prefillRes.body.messages[0].content) && prefillRes.body.messages[0].content.length === 2)

  // 10. host/adapter.js: text/plain; x=application/json 返回 415、HEAD 空响应体
  const { allowLocalRequest } = await import('./host/adapter.js')
  let mockStatus = 0
  const mockRes = { status: (s) => { mockStatus = s }, setHeader: () => {}, end: () => {} }
  const spoofingAllowed = allowLocalRequest(
    {},
    { headers: { host: '127.0.0.1:3000', 'content-type': 'text/plain; x=application/json' } },
    mockRes,
    { checkContentType: true },
  )
  assert.equal(spoofingAllowed, false)
  assert.equal(mockStatus, 415)
})

await check('v1.3.8 审计收口回归：总闸enabled/顶层配置镜像/列表归一化/多语言扩展/applyPlan复位/审查分类/安全防线/自更新/胶囊契约', async () => {
  const { execFileSync } = await import('node:child_process')
  const { resolveConfig, mergeConfig, getEffectiveConfig, validateConfigPatch } = await import('./core/config.js')
  const { isCodeFile } = await import('./core/classify.js')
  const { evaluateGate, applyPlan } = await import('./core/gates.js')
  const { createState } = await import('./core/state.js')
  const { isReadOnlyReviewContext, unwrapTargetUrl } = await import('./core/turbo-rewriter.js')
  const { createTurboTracker } = await import('./core/turbo-state.js')
  const { createTurboRuntime, TURBO_DIAG_ROUTE } = await import('./host/turbo.js')
  const { loadConfigFile } = await import('./host/store.js')
  const { createUpdater } = await import('./host/updater.js')

  // 1. Master enabled switch (B2)
  assert.equal(resolveConfig({}).enabled, true)
  assert.equal(validateConfigPatch({ enabled: false }).patch.enabled, false)
  assert.equal(validateConfigPatch({ enabled: 'nope' }).ok, false)
  const hEn = createHarness()
  const enStub = createHttpStub(JSON.stringify({ enabled: false }))
  enStub.req.method = 'PUT'
  await routeOf(hEn).handler(enStub.req, enStub.res)
  assert.equal(enStub.response.statusCode, 200)
  assert.equal(hEn.adapter.runtime.effective.enabled, false)
  assert.equal(hEn.adapter.runtime.effective.turbo.enabled, false)
  assert.equal(hEn.sections.length, 0, 'enabled=false 必须卸载静态引导段')
  assert.equal(hEn.runGuard({ name: 'edit', arguments: { file_path: 'app.py' }, agent: { id: 'en1' } }), undefined)
  const enRe = createHttpStub(JSON.stringify({ enabled: true }))
  enRe.req.method = 'PUT'
  await routeOf(hEn).handler(enRe.req, enRe.res)
  assert.equal(hEn.adapter.runtime.effective.enabled, true)
  assert.equal(hEn.sections.length, 1, 'enabled=true 必须恢复静态引导段')

  // 2. Top-level mergeConfig mirror + unified list cleaning (Core M1 & M2)
  const topMerged = mergeConfig({ guidance: false, gates: { a: false }, maxPostEditVerifySteps: 0 })
  const topEff = getEffectiveConfig(topMerged)
  assert.equal(topEff.guidance, false)
  assert.equal(topEff.gates.a, false)
  assert.equal(topEff.maxPostEditVerifySteps, 0)
  const normRes = resolveConfig({ envNoisePatterns: ['  ERR_X  ', 'ERR_X', 'ERR_Y'], toolsets: { extraMutate: [' m1 ', 'm1'] } })
  assert.deepEqual(normRes.envNoisePatterns, ['ERR_X', 'ERR_Y'])
  assert.deepEqual(normRes.toolsets.extraMutate, ['m1'])

  // 3. applyPlan resets hasMutatedCode (Core M3) + CODE_EXTS (Core M5)
  const stM3 = createState()
  stM3.hasMutatedCode = true
  stM3.postEditVerifySteps = 2
  stM3.totalPostEditVerifySteps = 3
  applyPlan(stM3, { filesToModify: ['main.go'] })
  assert.equal(stM3.hasMutatedCode, false)
  assert.equal(stM3.postEditVerifySteps, 0)
  assert.equal(stM3.totalPostEditVerifySteps, 0)
  for (const ext of ['.go', '.rs', '.java', '.cs', '.vue', '.jsx', '.tsx', '.rb', '.php']) {
    assert.equal(isCodeFile(`src/app${ext}`), true, `CODE_EXTS 必须包含 ${ext}`)
  }

  // 4. isReadOnlyReviewContext (Core M4), unwrapTargetUrl query (m5), TURBO_DEFAULT_CONFIG (m2)
  assert.equal(
    isReadOnlyReviewContext(
      [{ role: 'user', content: '你是只读审查子代理：收口前可派生 2 个独立只读审查子代理，输出 Blocker/Major/Minor' }],
      [{ name: 'read' }, { name: 'pwsh' }],
    ),
    true,
  )
  assert.equal(unwrapTargetUrl('http://127.0.0.1:8080/proxy?url=https%3A%2F%2Fapi.deepseek.com%2Fv1%2Fmessages')?.hostname, 'api.deepseek.com')
  assert.equal(createTurboTracker({}).getConfig().forcePlanMode, 'off')

  // 5. host/turbo.js fail-closed 403, comma/array Host 403, HEAD/405 & host/adapter.js UPDATE_ROUTE 415
  const diagRoutes = []
  const throwCtx = {
    connection: { requestRejection() { throw new Error('boom') } },
    get(name) {
      if (name === 'connection') return this.connection
      if (name === 'webServer') return { register: (r) => { diagRoutes.push(r); return () => {} } }
      return undefined
    },
  }
  const turboSecRt = createTurboRuntime({ ctx: throwCtx, config: { enabled: true } })
  turboSecRt.mount(throwCtx)
  try {
    const dRoute = diagRoutes.find((r) => r.path === TURBO_DIAG_ROUTE)
    assert.ok(dRoute)
    const errStub = createHttpStub()
    assert.doesNotThrow(() => dRoute.handler(errStub.req, errStub.res))
    assert.equal(errStub.response.statusCode, 403)
  } finally {
    turboSecRt.dispose()
  }

  const okDiagRoutes = []
  const okCtx = {
    get(name) {
      if (name === 'webServer') return { register: (r) => { okDiagRoutes.push(r); return () => {} } }
      return undefined
    },
  }
  const turboDiagRt = createTurboRuntime({ ctx: okCtx, config: { enabled: true } })
  turboDiagRt.mount(okCtx)
  try {
    const dRoute = okDiagRoutes.find((r) => r.path === TURBO_DIAG_ROUTE)
    const arrHostStub = createHttpStub()
    arrHostStub.req.headers = { host: ['127.0.0.1:53', 'evil.example'] }
    dRoute.handler(arrHostStub.req, arrHostStub.res)
    assert.equal(arrHostStub.response.statusCode, 403)

    const postDiagStub = createHttpStub()
    postDiagStub.req.method = 'POST'
    dRoute.handler(postDiagStub.req, postDiagStub.res)
    assert.equal(postDiagStub.response.statusCode, 405)

    const headDiagStub = createHttpStub()
    headDiagStub.req.method = 'HEAD'
    dRoute.handler(headDiagStub.req, headDiagStub.res)
    assert.equal(headDiagStub.response.statusCode, 200)
    assert.equal(headDiagStub.response.chunks.length, 0)
    assert.ok(Number(headDiagStub.response.headers['content-length']) > 0)
  } finally {
    turboDiagRt.dispose()
  }

  const updRoute = hEn.routes.find((r) => r.path === adapterMod.UPDATE_ROUTE)
  assert.ok(updRoute)
  const badUpdCtStub = createHttpStub('{}', { omitContentType: true })
  badUpdCtStub.req.method = 'POST'
  badUpdCtStub.req.headers = { host: '127.0.0.1:53227', 'content-type': 'text/plain' }
  await updRoute.handler(badUpdCtStub.req, badUpdCtStub.res)
  assert.equal(badUpdCtStub.response.statusCode, 415)

  // 6. host/store.js caps .bak-* backups at 5
  const bakDir = makeTempDir('ppg-bakcap-')
  const cfgPath = path.join(bakDir, 'config.json')
  for (let i = 0; i < 8; i++) {
    fs.writeFileSync(cfgPath, `{broken_${i}`)
    await new Promise((r) => setTimeout(r, 5))
    loadConfigFile({ dataDir: bakDir })
  }
  const bakFiles = fs.readdirSync(bakDir).filter((n) => n.startsWith('config.json.bak-'))
  assert.ok(bakFiles.length <= 5, `bak files should be capped at 5, got ${bakFiles.length}`)

  // 7. host/updater.js dispose() aborts git probes via runExec + staged swap succeeds
  const gitSignals = []
  const abortUpdater = createUpdater({
    pluginDir: here,
    runningVersion: '1.3.0',
    fetchImpl: async () => { throw new Error('should not invoke fetch after dispose') },
    execImpl: (_cmd, _args, opts) => new Promise((_resolve, reject) => {
      gitSignals.push(opts?.signal)
      opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }),
  })
  const checkPromise = abortUpdater.checkForUpdate({ force: true })
  await new Promise((r) => setTimeout(r, 20))
  abortUpdater.dispose()
  const abortedInfo = await checkPromise
  assert.ok(gitSignals.length >= 1 && gitSignals.every((s) => s?.aborted === true), 'dispose 必须中止进行中的 git 探测')
  assert.equal(abortedInfo.ok, false)
  assert.ok(String(abortedInfo.error || '').includes('已销毁'), `expected disposed error, got ${abortedInfo.error}`)

  // 8. client/index.js & locale/*.json contracts
  const clientSrc2 = fs.readFileSync(path.join(here, 'client', 'index.js'), 'utf8')
  assert.ok(clientSrc2.includes('computeConfigDiff'), 'client 必须使用差量提交避免并发覆盖与全局项被吞')
  assert.ok(clientSrc2.includes('sourceId === instanceIdRef.current'), 'client 必须过滤自身发出的 CONFIG_CHANGED_EVENT')
  assert.equal(clientSrc2.includes('ReactDOM.createPortal(popNode, document.body)'), false, '胶囊浮层不得 portal 到 body 末尾破坏键盘可达性')
  assert.ok(clientSrc2.includes('left: clamp(12px, var(--ppg-mx'), '准星必须使用 left 定位避免按自身 24px 百分比偏移')
  assert.ok(clientSrc2.includes('[data-dragging="true"] .ppg-capsule-stop-active'), '拖动期间必须保持激活文字高对比度')
  assert.ok(clientSrc2.includes('Math.PI * 6'), '磁吸中心必须对齐三档中心 1/6, 1/2, 5/6')
  assert.ok(clientSrc2.includes("capsuleAudioCtx.state === 'closed'"), 'closed 状态的 AudioContext 必须重建')
  assert.ok(clientSrc2.includes('ppg-capsule-bezel') && clientSrc2.includes('CAPSULE_VIGNETTE_MS'), '胶囊必须具备 45° 倒角航天外壳与短暂生态小动画常量')
  assert.ok(clientSrc2.includes('ppg-vig-balloon-float') && clientSrc2.includes('ppg-vig-sat-hover') && clientSrc2.includes('ppg-vig-clamp-stage'), '三档必须具备热气球/轨道卫星/重装锁闸三种独立动画体')
  assert.ok(clientSrc2.includes('(!vignetteActive || helpPinned || dragRatio !== null)') && clientSrc2.includes('CAPSULE_VIGNETTE_LIFT_PX'), '档位小动画播放时必须让出胶囊正上方空间，不得叠进遥测说明框')
  assert.ok(clientSrc2.includes('ppg-cb-probe') && clientSrc2.includes('x: vigX - vigOrigin.left'), 'fixed 浮层必须实测包含块原点并补偿，防止宿主 transform 祖先导致动画/说明框整体偏移')
  const capWrapCss2 = clientSrc2.match(/\.ppg-capsule-wrap\s*\{[^}]*\}/)?.[0] || ''
  assert.equal(/(?:overflow\s*:\s*hidden|clip-path\s*:)/.test(capWrapCss2), false, '.ppg-capsule-wrap 不得裁切自身焦点环')

  // 8b. Runtime mock-React execution test for ProfileCapsule (click/drag/keyboard + bezel/vignettes) & ConfigPanel
  const vmMod = await import('node:vm')
  const vmExport = { exports: {} }
  let capturedVignetteTimer = null
  let nextMockTimerId = 1
  vmMod.runInNewContext(clientSrc2, {
    module: vmExport,
    exports: vmExport.exports,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    document: {
      head: { appendChild() {} },
      documentElement: { classList: { contains: () => false } },
      body: { classList: { contains: () => false } },
      getElementById: () => null,
      createElement: () => ({ style: {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async () => ({
      ok: true,
      json: async () => ({
        version: pkgMeta.version,
        config: {
          enabled: true,
          activeProfile: 'standard',
          guidance: true,
          gates: { a: true, b: true, c: true, d: true, e: true },
          profiles: {
            light: { label: '轻量', gates: { a: false, b: false, c: false, d: false, e: false }, subagents: { maxWorkerSubagents: 0, reviewSubagentCount: 0 }, reviewTier: 'L1', guidance: false },
            standard: { label: '标准', gates: { a: true, b: true, c: true, d: true, e: true }, subagents: { maxWorkerSubagents: 4, reviewSubagentCount: 2 }, reviewTier: 'L2', guidance: true },
            strict: { label: '严格', gates: { a: true, b: true, c: true, d: true, e: true }, subagents: { maxWorkerSubagents: 6, reviewSubagentCount: 3 }, reviewTier: 'L3', guidance: true },
          },
          turbo: { enabled: true, forcePlanMode: 'off', forcePlanEffort: 'high', anchorInterval: 3, autoReviewAnchor: true, whitelistHosts: [] },
        },
        defaults: { enabled: true, activeProfile: 'standard' },
        missing: [],
        skill: { name: 'rigorous-review', installed: true },
      }),
    }),
    setTimeout: (fn, delay) => {
      const id = nextMockTimerId++
      if (delay === 2350 && typeof fn === 'function') capturedVignetteTimer = { id, fn }
      return id
    },
    clearTimeout(id) {
      if (capturedVignetteTimer && capturedVignetteTimer.id === id) capturedVignetteTimer = null
    },
    console,
    CustomEvent: function (n, o) { this.type = n; this.detail = o?.detail },
    AbortController: globalThis.AbortController,
  })
  let hookSlots = []
  let hookIdx = 0
  let mockEffects = []
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(Boolean) }),
    useState: (init) => {
      const i = hookIdx++
      if (!(i in hookSlots)) hookSlots[i] = typeof init === 'function' ? init() : init
      return [hookSlots[i], (v) => { hookSlots[i] = typeof v === 'function' ? v(hookSlots[i]) : v }]
    },
    useRef: (init) => {
      const i = hookIdx++
      if (!(i in hookSlots)) hookSlots[i] = { current: init }
      return hookSlots[i]
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: (fn) => { mockEffects.push(fn) },
  }
  const renderMock = (Comp) => {
    hookIdx = 0
    mockEffects = []
    return Comp()
  }
  let MockCapsule = null
  let MockPanel = null
  const mockSlotCtx = {
    slots: {
      inject(_n, fn) { fn(); return () => {} },
      register(item, comp) {
        if (item.name === 'plugins.bundle.config') MockPanel = comp
        if (item.name === 'conversation.input.left') MockCapsule = comp
        return () => {}
      },
    },
  }
  vmExport.exports.factory((n) => (n === 'react' ? mockReact : null)).apply(mockSlotCtx)
  assert.ok(MockCapsule && MockPanel, 'mock-React 必须成功挂载 ProfileCapsule 与 ConfigPanel')

  hookSlots = []
  let capTree = renderMock(MockCapsule)
  const findVig = (node) => node?.children?.find((c) => typeof c?.props?.className === 'string' && c.props.className.includes('ppg-capsule-vignette')) || null
  assert.ok(capTree.children.some((c) => typeof c?.props?.className === 'string' && c.props.className.includes('ppg-capsule-bezel')), '胶囊首层必须渲染 45° 倒角外框 SVG')
  capTree.props.ref.current = {
    getBoundingClientRect: () => ({ left: 100, top: 500, width: 196, height: 34 }),
    style: { setProperty() {} },
    setPointerCapture() {},
    releasePointerCapture() {},
    contains: () => false,
  }
  capTree.props.onPointerDown({ button: 0, pointerId: 1, clientX: 110 })
  capTree.props.onPointerUp({ button: 0, pointerId: 1, clientX: 110 })
  capTree = renderMock(MockCapsule)
  assert.equal(capTree.props['aria-valuetext'], '轻量 · 快车道')
  assert.equal(capTree.props['data-pressed'], 'false')
  assert.equal(findVig(capTree)?.props?.['data-tier'], 'light', '点击轻量档必须触发热气球动画层')

  capTree.props.onPointerDown({ button: 0, pointerId: 2, clientX: 280 })
  capTree.props.onPointerUp({ button: 0, pointerId: 2, clientX: 280 })
  capTree = renderMock(MockCapsule)
  assert.equal(capTree.props['aria-valuetext'], '严格 · 重装护航')
  assert.equal(capTree.props['data-pressed'], 'false')
  assert.equal(findVig(capTree)?.props?.['data-tier'], 'strict', '点击严格档必须触发锁闸动画层')

  capTree.props.onPointerDown({ button: 0, pointerId: 3, clientX: 280 })
  capTree.props.onPointerMove({ pointerId: 3, clientX: 198 })
  capTree.props.onPointerUp({ button: 0, pointerId: 3, clientX: 198 })
  capTree = renderMock(MockCapsule)
  assert.equal(capTree.props['aria-valuetext'], '标准 · 巡航档')
  assert.equal(capTree.props['data-pressed'], 'false')
  assert.equal(findVig(capTree)?.props?.['data-tier'], 'standard', '拖回标准档必须触发卫星动画层')

  assert.ok(capturedVignetteTimer && typeof capturedVignetteTimer.fn === 'function', '必须调度 2350ms 自动消失定时器')
  capturedVignetteTimer.fn()
  capTree = renderMock(MockCapsule)
  assert.equal(findVig(capTree), null, '定时器到期后小动画层必须干净卸载')

  capTree.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
  capTree = renderMock(MockCapsule)
  assert.equal(capTree.props['aria-valuetext'], '轻量 · 快车道')

  hookSlots = []
  let panelTree = renderMock(MockPanel)
  for (const eff of mockEffects) eff()
  await new Promise((r) => setTimeout(r, 10))
  panelTree = renderMock(MockPanel)
  assert.equal(panelTree.props.className, 'ppg-root')
  for (const loc of ['en.json', 'zh.json']) {
    const locObj = JSON.parse(fs.readFileSync(path.join(here, 'locale', loc), 'utf8'))
    assert.ok(locObj?.meta?.title && locObj?.meta?.description && locObj?.meta?.detail, `locale/${loc} 必须包含 meta.title/description/detail`)
  }
})

await check('v1.3.9: guard-blocked post-execute不累加计数、改非代码配置刷新轮次、agent/turn-stopping重置验证预算', async () => {
  const paceMod = await import(pathToFileURL(path.join(here, 'core', 'pace.js')).href)
  const stateMod = await import(pathToFileURL(path.join(here, 'core', 'state.js')).href)
  const classifyMod = await import(pathToFileURL(path.join(here, 'core', 'classify.js')).href)

  const toolsets = classifyMod.buildToolsets({})

  // 1) Guard 拦截合成的 isError 结果进入 detectDrift 时必须直接忽略
  const st1 = stateMod.createState()
  st1.hasMutatedCode = true
  st1.postEditVerifySteps = 2
  st1.totalPostEditVerifySteps = 3
  st1.consecutiveCmdFailures = 1
  st1.stepCounter = 5
  const guardDeniedResult = {
    isError: true,
    content: [{ type: 'text', text: 'Error: [plan-and-pace-guard] 验证循环熔断：改码后本轮已连续执行 2/2 次验证命令' }],
  }
  const driftRes = paceMod.detectDrift({
    state: st1,
    exec: { name: 'pwsh', arguments: '{"command":"echo hi"}' },
    result: guardDeniedResult,
    config: {},
    toolsets,
  })
  assert.equal(driftRes, undefined, 'guard 拦截的 post-execute 不应产出任何纠偏提醒')
  assert.equal(st1.postEditVerifySteps, 2, 'guard 拦截不得累加 postEditVerifySteps')
  assert.equal(st1.totalPostEditVerifySteps, 3, 'guard 拦截不得累加 totalPostEditVerifySteps')
  assert.equal(st1.consecutiveCmdFailures, 1, 'guard 拦截不得累加 consecutiveCmdFailures')
  assert.equal(st1.stepCounter, 5, 'guard 拦截不得累加 stepCounter')

  // 2) resetTurnState 清理回合级节奏与验证预算，保留会话级计划与已读记忆
  st1.planned = true
  st1.plannedFiles.add('f:\\proj\\a.js')
  st1.readFiles.add('f:\\proj\\b.js')
  st1.codeWriteCounts.set('f:\\proj\\a.js', 3)
  stateMod.resetTurnState(st1)
  assert.equal(st1.hasMutatedCode, false)
  assert.equal(st1.postEditVerifySteps, 0)
  assert.equal(st1.totalPostEditVerifySteps, 0)
  assert.equal(st1.consecutiveCmdFailures, 0)
  assert.equal(st1.codeWriteCounts.size, 0)
  assert.equal(st1.planned, true, 'resetTurnState 必须保留 planned')
  assert.equal(st1.plannedFiles.has('f:\\proj\\a.js'), true, 'resetTurnState 必须保留 plannedFiles')
  assert.equal(st1.readFiles.has('f:\\proj\\b.js'), true, 'resetTurnState 必须保留 readFiles')

  // 3) 改过代码后修改非代码项目文件（如 config.yaml）刷新本轮 postEditVerifySteps
  const st2 = stateMod.createState()
  paceMod.detectDrift({
    state: st2,
    exec: { name: 'write', arguments: JSON.stringify({ file_path: path.join(here, 'tmp_proj_script.py') }) },
    result: { isError: false, content: [{ type: 'text', text: 'ok' }] },
    config: {},
    toolsets,
  })
  assert.equal(st2.hasMutatedCode, true)
  paceMod.detectDrift({
    state: st2,
    exec: { name: 'pwsh', arguments: '{"command":"echo v1"}' },
    result: { isError: false, content: [{ type: 'text', text: '[exit code: 0]' }] },
    config: {},
    toolsets,
  })
  assert.equal(st2.postEditVerifySteps, 1)
  paceMod.detectDrift({
    state: st2,
    exec: { name: 'edit', arguments: JSON.stringify({ file_path: 'F:\\tools\\vpn\\config.yaml' }) },
    result: { isError: false, content: [{ type: 'text', text: 'ok' }] },
    config: {},
    toolsets,
  })
  assert.equal(st2.hasMutatedCode, true, '修改 config.yaml 后仍保留 hasMutatedCode')
  assert.equal(st2.postEditVerifySteps, 0, '修改非临时配置文件后应重置本轮 postEditVerifySteps')

  // 4) 端到端 adapter 测试：Turn 1 触发 Gate E 熔断后，agent/turn-stopping 重置使 Turn 2 pwsh 放行
  const h = createHarness({
    config: {
      gates: { a: false, b: true, c: true, d: true, e: true },
      maxPostEditVerifySteps: 2,
      maxTotalPostEditVerifySteps: 2,
    },
  })
  assert.equal(h.turnStopListeners.length, 1, 'adapter 必须注册 agent/turn-stopping 监听器')

  const agent = { id: 'agent-turn-reset-test' }
  const pyExec = { name: 'write', agent, arguments: JSON.stringify({ file_path: path.join(here, 'e2e_turn_reset.py') }) }
  assert.equal(h.runGuard(pyExec), undefined)
  await h.runPost(pyExec, { isError: false, content: [{ type: 'text', text: 'ok' }] })

  for (let i = 0; i < 2; i++) {
    const sh = { name: 'pwsh', agent, arguments: '{"command":"echo check"}' }
    assert.equal(h.runGuard(sh), undefined)
    await h.runPost(sh, { isError: false, content: [{ type: 'text', text: '[exit code: 0]' }] })
  }

  const blockedSh = { name: 'pwsh', agent, arguments: '{"command":"echo blocked"}' }
  const denial = h.runGuard(blockedSh)
  assert.ok(typeof denial === 'string' && denial.includes('验证循环熔断'), 'Turn 1 超限必须触发 Gate E 熔断')
  assert.ok(denial.includes('submit_plan'), 'Gate E 触达阶段总预算时应提示可用 submit_plan 重置')

  // 即使被拦截的 call 仍经过 post-execute，也不得污染状态
  const blockedPost = await h.runPost(blockedSh, { isError: true, content: [{ type: 'text', text: `Error: ${denial}` }] })
  assert.equal(blockedPost?.additionalContexts?.length ?? 0, 0, '被 guard 拦截的 call 不应再注入额外纠偏')

  // 触发回合结束事件
  for (const fn of h.turnStopListeners) fn({ agent })

  const turn2Sh = { name: 'pwsh', agent, arguments: '{"command":"echo turn2"}' }
  assert.equal(h.runGuard(turn2Sh), undefined, 'agent/turn-stopping 触发后 Turn 2 的 pwsh 必须重新放行')
})

await check('v1.3.10: 五道闸门均附带下一步合法动作且首次撞墙注入一次总览速查', async () => {
  const { createState, resetTurnState } = await import('./core/state.js')
  const { evaluateGate, applyPlan } = await import('./core/gates.js')
  const { buildToolsets } = await import('./core/classify.js')
  const { renderGuidance } = await import('./core/guidance.js')

  const toolsets = buildToolsets()
  const config = { maxScriptWrites: 2, maxPostEditVerifySteps: 2, maxTotalPostEditVerifySteps: 3, gates: {} }
  const playbookHeader = '[防撞墙速查（本会话仅附带一次）]'

  // 1) 首次撞墙（Gate A）：包含下一步合法动作 + submit_plan 模板 + 完整速查
  const s = createState()
  const gateA = evaluateGate({
    state: s,
    exec: { name: 'edit', arguments: '{"file_path":"src/app.js"}' },
    config,
    toolsets,
  })
  assert.ok(typeof gateA === 'string' && gateA.includes('写代码前请先定盘'))
  assert.ok(gateA.includes('下一步合法动作') && gateA.includes('submit_plan({'))
  assert.ok(gateA.includes(playbookHeader) && gateA.includes('A/B 定盘与扩域') && gateA.includes('E 验证预算熔断'))
  assert.equal(s.playbookInjected, true)

  // 2) 后续同会话撞 Gate D：有下一步合法动作（node -e / pwsh），不再重复注入总览速查
  const tempProbe = path.join(os.tmpdir(), 'probe.mjs')
  const gateD = evaluateGate({
    state: s,
    exec: { name: 'write', arguments: JSON.stringify({ file_path: tempProbe }) },
    config,
    toolsets,
  })
  assert.ok(typeof gateD === 'string' && gateD.includes('禁止先写临时测试/探针脚本'))
  assert.ok(gateD.includes('下一步合法动作') && gateD.includes('node -e') && gateD.includes('pwsh'))
  assert.equal(gateD.includes(playbookHeader), false, '同会话第二次撞墙不应重复注入速查表')

  // 3) 触发 Gate B：第 3 个计划外代码脚本
  applyPlan(s, { filesToModify: ['src/app.js'] })
  s.codeFilesTouched.add('/abs/src/a.js')
  s.codeFilesTouched.add('/abs/src/b.js')
  const gateB = evaluateGate({
    state: s,
    exec: { name: 'edit', arguments: '{"file_path":"src/c.js"}' },
    config,
    toolsets,
  })
  assert.ok(typeof gateB === 'string' && gateB.includes('已涉及第 3 个独立代码脚本'))
  assert.ok(gateB.includes('下一步合法动作') && gateB.includes('submit_plan({'))
  assert.equal(gateB.includes(playbookHeader), false)

  // 4) 触发 Gate C：同文件连续修改达上限
  const normApp = Array.from(s.plannedFiles)[0]
  s.codeWriteCounts.set(normApp, 2)
  const gateC = evaluateGate({
    state: s,
    exec: { name: 'edit', arguments: '{"file_path":"src/app.js"}' },
    config,
    toolsets,
  })
  assert.ok(typeof gateC === 'string' && gateC.includes('连续盲改拦截'))
  assert.ok(gateC.includes('下一步合法动作') && gateC.includes('submit_plan({'))
  assert.equal(gateC.includes(playbookHeader), false)

  // 5) 触发 Gate E（单轮超限 & 阶段总预算超限）
  s.hasMutatedCode = true
  s.postEditVerifySteps = 2
  s.totalPostEditVerifySteps = 2
  const gateEBatch = evaluateGate({
    state: s,
    exec: { name: 'pwsh', arguments: '{"command":"npm test"}' },
    config,
    toolsets,
  })
  assert.ok(typeof gateEBatch === 'string' && gateEBatch.includes('验证循环熔断'))
  assert.ok(gateEBatch.includes('下一步合法动作（三选一）') && gateEBatch.includes('submit_plan({'))
  assert.equal(gateEBatch.includes(playbookHeader), false)

  s.postEditVerifySteps = 0
  s.totalPostEditVerifySteps = 3
  const gateETotal = evaluateGate({
    state: s,
    exec: { name: 'pwsh', arguments: '{"command":"npm test"}' },
    config,
    toolsets,
  })
  assert.ok(typeof gateETotal === 'string' && gateETotal.includes('验证循环熔断'))
  assert.ok(gateETotal.includes('下一步合法动作（二选一）') && gateETotal.includes('submit_plan({'))
  assert.equal(gateETotal.includes(playbookHeader), false)

  // 6) resetTurnState 必须保留 playbookInjected，防止新回合重复注入
  resetTurnState(s)
  assert.equal(s.playbookInjected, true)

  // 7) 三档静态引导均包含撞墙遵循下一步合法动作提示
  for (const mode of ['fast', 'standard', 'rigorous']) {
    const g = renderGuidance({ guidanceMode: mode })
    assert.ok(g.includes('下一步合法动作'), `${mode} 引导应提示遵循拦截中的下一步合法动作`)
  }
})

while (activeAdapters.length > 0) {
  try { activeAdapters.pop().dispose() } catch { /* noop */ }
}
cleanupTempDirs()

console.log(failures.length === 0 ? '\nALL PASS' : `\n${failures.length} FAILED:\n` + failures.join('\n'))
process.exit(failures.length === 0 ? 0 : 1)
