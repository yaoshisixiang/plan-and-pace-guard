// 运行方式：$env:ELECTRON_RUN_AS_NODE='1'; & '<dsh-install-dir>\DeepSeek Harness.exe' loadertest.mjs 2>&1 | Out-String
//
// 真 cordis Context + 兄弟插件提供 mock 服务，验证 inject 声明、注册与 dispose 回收。
// 默认指向随装运行时（可用 DSH_INSTALL_DIR 覆盖），不再指向 surfcore 里的旧拷贝。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 默认从当前可执行文件推导随装运行时，避免把本机绝对路径写进发布包。 */
function defaultInstallDir() {
  const exeDir = path.dirname(process.execPath)
  const candidate = path.join(exeDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
  return candidate
}

const INSTALL = process.env.DSH_INSTALL_DIR || defaultInstallDir()
if (!fs.existsSync(INSTALL)) {
  console.error(`未找到 DSH 运行时目录：${INSTALL}\n请通过环境变量 DSH_INSTALL_DIR 指定 @deepseek-ai/dsh 目录。`)
  process.exit(1)
}
const pkgRoot = path.resolve(INSTALL, '..')

const { Context } = await import(pathToFileURL(path.join(pkgRoot, 'cordis', 'lib', 'index.js')).href)
const plugin = await import(pathToFileURL(path.join(import.meta.dirname, 'index.js')).href)
const pluginPkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'package.json'), 'utf8'))
const runtimeVersion = JSON.parse(fs.readFileSync(path.join(INSTALL, 'package.json'), 'utf8')).version

const failures = []
function check(label, fn) {
  try {
    fn()
    console.log(`  ok   ${label}`)
  } catch (e) {
    failures.push(`${label}: ${e.message}`)
    console.log(`  FAIL ${label}: ${e.message}`)
  }
}

const registered = new Map()
const guards = new Set()
const sections = new Set()
const postListeners = new Set()

const toolsService = {
  register(def) {
    registered.set(def.name, def)
    return () => registered.delete(def.name)
  },
  get(name, _scope, _toolSet) {
    return registered.get(name)
  },
  executable(name, _scope, _toolSet) {
    return registered.get(name)
  },
  guard(fn) {
    guards.add(fn)
    return () => guards.delete(fn)
  },
}

const systemPromptService = {
  section(sec) {
    sections.add(sec)
    return () => sections.delete(sec)
  },
}

const root = new Context()
// 使用兄弟插件提供服务（而非 root.provide），真实验证 plugin.inject 声明完整
root.plugin({
  name: 'mock-host-services',
  apply(c) {
    c.provide('tools', toolsService)
    c.provide('systemPrompt', systemPromptService)
    c.on('tools/post-execute', (exec, result, next) => next())
  },
})

const fiber = root.plugin(plugin, {})
await fiber
await new Promise((r) => setTimeout(r, 50))

check(`运行时版本已加载（${runtimeVersion}）`, () => {
  assert.equal(typeof runtimeVersion, 'string')
})

check('package.json 声明了有效的 engines.dsh 兼容范围', () => {
  assert.equal(typeof pluginPkg?.engines?.dsh, 'string')
  assert.ok(pluginPkg.engines.dsh.trim().length > 0 && />=\s*\d+\.\d+\.\d+/.test(pluginPkg.engines.dsh))
})

check('apply 后注册 submit_plan、guard 与 static section', () => {
  assert.ok(registered.has('submit_plan'))
  assert.equal(guards.size, 1)
  assert.equal(sections.size, 1)
  const def = registered.get('submit_plan')
  assert.equal(typeof def.execute, 'function')
  assert.equal(typeof def.output?.render, 'function')
  assert.equal(typeof def.output?.schema, 'object')
})

await fiber.dispose()
await new Promise((r) => setTimeout(r, 50))

check('dispose 后 submit_plan、guard 与 section 全部干净回收', () => {
  assert.ok(!registered.has('submit_plan'))
  assert.equal(guards.size, 0)
  assert.equal(sections.size, 0)
})

console.log(failures.length === 0 ? '\nLOADER PASS' : `\n${failures.length} FAILED:\n` + failures.join('\n'))
process.exit(failures.length === 0 ? 0 : 1)
