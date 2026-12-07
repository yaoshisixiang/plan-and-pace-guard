/**
 * 版本检测与一键自更新：属于 host/ 层，允许访问 fs / child_process / fetch / ctx.hmr。
 *
 * 支持两种安装形态：
 *   1. Git 仓库（link: 指向本地 clone）：检测脏工作区，干净时走 `git fetch` + `git pull --ff-only`。
 *   2. 插件包目录（npm / tarball 解压安装）：下载 Release .tgz 或 main tarball，在临时目录解压并
 *      通过动态 import() 预检 `apply()`，再带备份回滚地覆盖更新到插件目录。
 * 更新完成后若宿主提供 `ctx.hmr.reconcileProfile`，在 HTTP 响应发出后延迟触发无重启热重载。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'

import { readOptionalService } from './caps.js'
import { compareSemver, decideVersionStatus, parseGitHubRepo, parseSemver } from '../core/version.js'

const execFileAsync = promisify(execFile)

const CACHE_TTL_MS = 60 * 1000
const FETCH_TIMEOUT_MS = 10 * 1000
const DOWNLOAD_TIMEOUT_MS = 45 * 1000
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
const MAX_REDIRECT_HOPS = 5
const DEFAULT_REPO = { owner: 'yaoshisixiang', repo: 'plan-and-pace-guard', htmlUrl: 'https://github.com/yaoshisixiang/plan-and-pace-guard' }

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
  'release-assets.githubusercontent.com',
])

const DEFAULT_PAYLOAD_ENTRIES = [
  'package.json',
  'index.js',
  'cordis.patch.yml',
  'LICENSE',
  'README.md',
  'README.zh.md',
  'client',
  'core',
  'host',
  'schema',
  'skills',
  'assets',
  'templates',
  'selftest.mjs',
  'loadertest.mjs',
  'test',
]

function readPackageMeta(pluginDir) {
  try {
    const raw = fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw)
    const version = typeof pkg?.version === 'string' ? pkg.version.trim() : null
    const repo = parseGitHubRepo(pkg?.repository) || DEFAULT_REPO
    return { name: pkg?.name || 'plan-and-pace-guard', version, repo }
  } catch {
    return { name: 'plan-and-pace-guard', version: null, repo: DEFAULT_REPO }
  }
}

function defaultExec(cmd, args, opts = {}) {
  return execFileAsync(cmd, args, {
    windowsHide: true,
    timeout: opts.timeout ?? 15000,
    maxBuffer: 4 * 1024 * 1024,
    cwd: opts.cwd,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
}

function buildGitHubHeaders(runningVersion, extra = {}, { includeAuth = true } = {}) {
  const headers = {
    'user-agent': `plan-and-pace-guard/${runningVersion || '0.0.0'}`,
    accept: 'application/vnd.github+json',
    ...extra,
  }
  if (includeAuth) {
    const token = typeof process !== 'undefined' && typeof process.env?.GITHUB_TOKEN === 'string'
      ? process.env.GITHUB_TOKEN.trim()
      : ''
    if (token) headers.authorization = `Bearer ${token}`
  }
  return headers
}

function parseAllowedDownloadUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || ''))
  } catch {
    throw new Error(`非法的更新包地址：${rawUrl}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`更新包地址必须使用 HTTPS：${parsed.protocol}`)
  }
  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_DOWNLOAD_HOSTS.has(host)) {
    throw new Error(`更新包域名不在允许列表中：${host}`)
  }
  return parsed
}

function validateTarEntryPath(entry) {
  const clean = String(entry || '').trim()
  if (!clean) return
  if (/^[\\/]/.test(clean)) {
    throw new Error(`更新包包含绝对路径条目：${clean}`)
  }
  if (/^[a-zA-Z]:/.test(clean)) {
    throw new Error(`更新包包含盘符路径条目：${clean}`)
  }
  const segments = clean.split(/[\\/]/)
  if (segments.includes('..')) {
    throw new Error(`更新包包含越界路径条目：${clean}`)
  }
}

function pathExists(targetPath) {
  try {
    fs.lstatSync(targetPath)
    return true
  } catch {
    return false
  }
}

function assertNoSymlinks(targetPath) {
  const stat = fs.lstatSync(targetPath)
  if (stat.isSymbolicLink()) {
    throw new Error(`更新包包含符号链接：${targetPath}`)
  }
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(targetPath)) {
      assertNoSymlinks(path.join(targetPath, child))
    }
  }
}

function resolvePayloadEntries(nextPkg) {
  if (!Array.isArray(nextPkg?.files) || nextPkg.files.length === 0) {
    return [...DEFAULT_PAYLOAD_ENTRIES]
  }
  const set = new Set(['package.json', 'index.js'])
  for (const raw of nextPkg.files) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim().replace(/^[./\\]+/, '').replace(/[\\/]+$/, '').replace(/\\/g, '/')
    if (!clean || clean.includes('..') || /^[a-zA-Z]:/.test(clean)) continue
    set.add(clean)
  }
  const sorted = [...set].sort((a, b) => a.length - b.length)
  const result = []
  for (const item of sorted) {
    if (!result.some((parent) => item === parent || item.startsWith(`${parent}/`))) {
      result.push(item)
    }
  }
  return result
}

function summarizeNotes(text, maxLen = 280) {
  if (typeof text !== 'string') return ''
  const clean = text.replace(/\r\n/g, '\n').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function findExtractedRoot(stageDir) {
  const pkgDir = path.join(stageDir, 'package')
  if (fs.existsSync(path.join(pkgDir, 'package.json'))) return pkgDir
  if (fs.existsSync(path.join(stageDir, 'package.json'))) return stageDir
  const entries = fs.readdirSync(stageDir, { withFileTypes: true }).filter((e) => e.isDirectory())
  for (const entry of entries) {
    const candidate = path.join(stageDir, entry.name)
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
  }
  return null
}

/**
 * 创建版本检测与更新器实例。
 * @param {{ pluginDir: string, runningVersion: string, ctx?: object, logger?: { warn: Function }, fetchImpl?: Function, execImpl?: Function }} options
 */
export function createUpdater(options) {
  const pluginDir = path.resolve(options.pluginDir)
  const runningVersion = typeof options.runningVersion === 'string' ? options.runningVersion : '0.0.0'
  const ctx = options.ctx
  const warn = typeof options.logger?.warn === 'function' ? options.logger.warn : () => {}
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const execImpl = options.execImpl || defaultExec

  let cachedCheck = null
  let cachedAt = 0
  let cacheGeneration = 0
  let updating = false
  let hmrTimer = null
  let disposed = false
  const activeControllers = new Set()

  const runExec = async (cmd, args, opts = {}) => {
    if (disposed) throw new Error('更新器已销毁')
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    if (controller) activeControllers.add(controller)
    try {
      return await execImpl(cmd, args, {
        ...opts,
        ...(controller ? { signal: controller.signal } : {}),
      })
    } finally {
      if (controller) activeControllers.delete(controller)
    }
  }

  const trackedFetch = async (url, reqOptions = {}, timeoutMs = FETCH_TIMEOUT_MS) => {
    if (disposed) throw new Error('更新器已销毁')
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    if (controller) activeControllers.add(controller)
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
    try {
      return await fetchImpl(url, {
        ...reqOptions,
        signal: controller ? controller.signal : undefined,
      })
    } finally {
      if (timer) clearTimeout(timer)
      if (controller) activeControllers.delete(controller)
    }
  }

  const inspectGit = async () => {
    const isGit = fs.existsSync(path.join(pluginDir, '.git'))
    if (!isGit) {
      return { installMode: 'package', gitBranch: null, gitHead: null, gitDirty: false }
    }
    try {
      const [branchRes, headRes, statusRes] = await Promise.all([
        runExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: pluginDir, timeout: 5000 }),
        runExec('git', ['rev-parse', '--short', 'HEAD'], { cwd: pluginDir, timeout: 5000 }),
        runExec('git', ['status', '--porcelain'], { cwd: pluginDir, timeout: 5000 }),
      ])
      return {
        installMode: 'git',
        gitBranch: String(branchRes.stdout || '').trim() || null,
        gitHead: String(headRes.stdout || '').trim() || null,
        gitDirty: String(statusRes.stdout || '').trim().length > 0,
      }
    } catch (e) {
      warn(`[plan-and-pace-guard] git status probe failed: ${e?.message}`)
      return { installMode: 'git', gitBranch: null, gitHead: null, gitDirty: false }
    }
  }

  const fetchReleaseInfo = async (repo) => {
    const url = `https://api.github.com/repos/${repo.owner}/${repo.repo}/releases/latest`
    const res = await trackedFetch(url, { headers: buildGitHubHeaders(runningVersion) })
    if (res.status === 404) return { ok: true, missing: true }
    if (!res.ok) throw new Error(`GitHub Release 接口返回 HTTP ${res.status}`)
    const data = await res.json()
    const tag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : ''
    const parsed = parseSemver(tag)
    const assets = Array.isArray(data?.assets) ? data.assets : []
    const tgzAsset = assets.find((a) => typeof a?.name === 'string' && a.name.endsWith('.tgz') && typeof a?.browser_download_url === 'string')
    return {
      ok: true,
      missing: false,
      version: parsed ? parsed.raw : null,
      tag: tag || null,
      htmlUrl: typeof data?.html_url === 'string' ? data.html_url : repo.htmlUrl,
      publishedAt: typeof data?.published_at === 'string' ? data.published_at : null,
      notes: summarizeNotes(data?.body || ''),
      downloadUrl: tgzAsset?.browser_download_url || (typeof data?.tarball_url === 'string' ? data.tarball_url : null),
    }
  }

  const fetchBranchPackage = async (repo) => {
    const apiUrl = `https://api.github.com/repos/${repo.owner}/${repo.repo}/contents/package.json`
    try {
      const res = await trackedFetch(apiUrl, {
        headers: buildGitHubHeaders(runningVersion, { accept: 'application/vnd.github.raw+json' }),
      })
      if (res.ok) {
        const pkg = JSON.parse(await res.text())
        const parsed = parseSemver(pkg?.version)
        if (parsed) return { ok: true, version: parsed.raw }
      }
    } catch { /* fallback to raw.githubusercontent.com */ }

    const rawUrl = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/main/package.json`
    const res2 = await trackedFetch(rawUrl, {
      headers: { 'user-agent': `plan-and-pace-guard/${runningVersion}` },
    })
    if (!res2.ok) throw new Error(`GitHub main package.json 返回 HTTP ${res2.status}`)
    const pkg2 = JSON.parse(await res2.text())
    const parsed2 = parseSemver(pkg2?.version)
    return { ok: true, version: parsed2 ? parsed2.raw : null }
  }

  const checkGitBehind = async (repo, gitInfo) => {
    if (gitInfo.installMode !== 'git' || !gitInfo.gitHead) return false
    try {
      const res = await trackedFetch(
        `https://api.github.com/repos/${repo.owner}/${repo.repo}/commits/main`,
        { headers: buildGitHubHeaders(runningVersion) },
        6000,
      )
      if (!res.ok) return false
      const data = await res.json()
      const sha = typeof data?.sha === 'string' ? data.sha.trim() : ''
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) return false
      if (sha.startsWith(gitInfo.gitHead)) return false
      // 仅当远端最新 commit 与本地 HEAD 不同且本地未领先时提示；用 git rev-list 检查是否在本地历史中
      try {
        await runExec('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: pluginDir, timeout: 4000 })
        return false
      } catch {
        return true
      }
    } catch {
      return false
    }
  }

  const checkForUpdate = async ({ force = false } = {}) => {
    if (!force && cachedCheck && Date.now() - cachedAt < CACHE_TTL_MS) {
      return { ...cachedCheck, cached: true }
    }

    const gen = cacheGeneration
    const meta = readPackageMeta(pluginDir)
    const diskVersion = meta.version || runningVersion
    const repo = meta.repo
    const gitInfo = await inspectGit()
    const checkedAt = new Date().toISOString()

    if (typeof fetchImpl !== 'function') {
      return {
        ok: false,
        status: 'error',
        error: '当前运行环境不支持 fetch，无法检测版本。',
        runningVersion,
        diskVersion,
        ...gitInfo,
        repo,
        checkedAt,
        cached: false,
      }
    }

    const [relRes, branchRes] = await Promise.allSettled([
      fetchReleaseInfo(repo),
      fetchBranchPackage(repo),
    ])

    const release = relRes.status === 'fulfilled' ? relRes.value : null
    const branch = branchRes.status === 'fulfilled' ? branchRes.value : null

    if (!release && !branch) {
      const errMsg = relRes.reason?.message || branchRes.reason?.message || '无法连接 GitHub 仓库'
      return {
        ok: false,
        status: 'error',
        error: `检测失败：${errMsg}`,
        runningVersion,
        diskVersion,
        ...gitInfo,
        repo,
        checkedAt,
        cached: false,
      }
    }

    const relVer = release && !release.missing ? release.version : null
    const branchVer = branch ? branch.version : null

    let latestVersion = null
    let latestSource = null
    let downloadUrl = null
    let releaseTag = null
    let releaseUrl = repo.htmlUrl
    let publishedAt = null
    let releaseNotes = ''

    const cmpRelBranch = relVer && branchVer ? compareSemver(relVer, branchVer) : null
    if (relVer && (!branchVer || (cmpRelBranch !== null && cmpRelBranch >= 0))) {
      latestVersion = relVer
      latestSource = 'release'
      downloadUrl = release.downloadUrl
      releaseTag = release.tag
      releaseUrl = release.htmlUrl
      publishedAt = release.publishedAt
      releaseNotes = release.notes
    } else if (branchVer) {
      latestVersion = branchVer
      latestSource = 'branch'
      downloadUrl = `https://api.github.com/${'repos'}/${repo.owner}/${repo.repo}/tarball/main`
      releaseTag = 'main'
      releaseUrl = repo.htmlUrl
    }

    let isGitBehind = false
    if (latestVersion && compareSemver(latestVersion, diskVersion) === 0 && gitInfo.installMode === 'git') {
      isGitBehind = await checkGitBehind(repo, gitInfo)
    }

    const status = decideVersionStatus({
      runningVersion,
      diskVersion,
      latestVersion,
      isGitBehind,
    })

    let blockedReason = null
    if (gitInfo.installMode === 'git' && gitInfo.gitDirty) {
      blockedReason = '本地 Git 仓库存在未提交改动，为避免覆盖代码已禁用自动更新；请先提交或暂存。'
    } else if (gitInfo.installMode === 'git' && gitInfo.gitBranch && gitInfo.gitBranch !== 'main') {
      blockedReason = `当前处于分支 ${gitInfo.gitBranch}（非 main），请切回 main 后再自动更新。`
    } else if (gitInfo.installMode === 'package' && status === 'update-available' && !downloadUrl) {
      blockedReason = '未找到可下载的更新包地址。'
    }

    const canAutoUpdate = status === 'update-available' && blockedReason === null

    const result = {
      ok: true,
      status,
      runningVersion,
      diskVersion,
      latestVersion,
      latestSource,
      releaseTag,
      releaseUrl,
      publishedAt,
      releaseNotes,
      downloadUrl,
      ...gitInfo,
      canAutoUpdate,
      blockedReason,
      repo,
      checkedAt,
      cached: false,
    }

    if (gen === cacheGeneration) {
      cachedCheck = result
      cachedAt = Date.now()
    }
    return result
  }

  const scheduleHmrReload = () => {
    const hmr = readOptionalService(ctx, 'hmr')
    const canHmr = Boolean(hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function')
    if (!canHmr) return { canHmr: false, scheduleReload: null }
    return {
      canHmr: true,
      scheduleReload: () => {
        if (disposed) return
        if (hmrTimer) clearTimeout(hmrTimer)
        hmrTimer = setTimeout(() => {
          hmrTimer = null
          if (disposed) return
          Promise.resolve(hmr.runExclusive(() => hmr.reconcileProfile())).catch((e) => {
            warn(`[plan-and-pace-guard] HMR reload failed: ${e?.message}`)
          })
        }, 150)
      },
    }
  }

  const updateViaGit = async () => {
    const statusRes = await runExec('git', ['status', '--porcelain'], { cwd: pluginDir, timeout: 5000 })
    if (String(statusRes.stdout || '').trim().length > 0) {
      return { ok: false, statusCode: 409, error: '本地 Git 仓库存在未提交改动，已中止更新。' }
    }
    await runExec('git', ['fetch', 'origin', '--tags'], { cwd: pluginDir, timeout: 30000 })
    await runExec('git', ['pull', '--ff-only', 'origin', 'main'], { cwd: pluginDir, timeout: 30000 })
    const afterMeta = readPackageMeta(pluginDir)
    return { ok: true, toVersion: afterMeta.version || runningVersion }
  }

  const downloadTarball = async (downloadUrl) => {
    if (disposed) throw new Error('更新器已销毁')
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    if (controller) activeControllers.add(controller)
    const timer = controller ? setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS) : null
    try {
      let currentUrl = parseAllowedDownloadUrl(downloadUrl).href
      let res = null
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (disposed || controller?.signal?.aborted) {
          throw new Error('下载更新包已中止')
        }
        const parsed = parseAllowedDownloadUrl(currentUrl)
        const includeAuth = parsed.hostname.toLowerCase() === 'api.github.com'
        res = await fetchImpl(parsed.href, {
          headers: buildGitHubHeaders(runningVersion, { accept: 'application/octet-stream' }, { includeAuth }),
          redirect: 'manual',
          signal: controller ? controller.signal : undefined,
        })
        if (res.status >= 300 && res.status < 400) {
          try { await res.body?.cancel?.() } catch { /* noop */ }
          if (hop >= MAX_REDIRECT_HOPS) {
            throw new Error('下载更新包重定向次数过多')
          }
          const location = typeof res.headers?.get === 'function'
            ? res.headers.get('location')
            : res.headers?.location
          if (!location) {
            throw new Error(`下载更新包重定向缺少 Location（HTTP ${res.status}）`)
          }
          currentUrl = parseAllowedDownloadUrl(new URL(String(location), parsed.href).href).href
          res = null
          continue
        }
        if (!res.ok) {
          try { await res.body?.cancel?.() } catch { /* noop */ }
          throw new Error(`下载更新包失败（HTTP ${res.status}）`)
        }
        break
      }
      if (!res) {
        throw new Error('下载更新包重定向次数过多')
      }

      const rawLen = typeof res.headers?.get === 'function'
        ? res.headers.get('content-length')
        : res.headers?.['content-length']
      if (rawLen !== undefined && rawLen !== null && rawLen !== '') {
        const contentLen = Number(rawLen)
        if (Number.isFinite(contentLen) && contentLen > MAX_DOWNLOAD_BYTES) {
          try { await res.body?.cancel?.() } catch { /* noop */ }
          controller?.abort()
          throw new Error('更新包体积超过 20 MB 上限，已中止')
        }
      }

      if (typeof res.body?.getReader === 'function') {
        const reader = res.body.getReader()
        const chunks = []
        let total = 0
        try {
          while (true) {
            if (disposed || controller?.signal?.aborted) {
              try { await reader.cancel?.() } catch { /* noop */ }
              throw new Error('下载更新包已中止')
            }
            const { done, value } = await reader.read()
            if (done) break
            if (value) {
              const buf = Buffer.from(value)
              total += buf.byteLength
              if (total > MAX_DOWNLOAD_BYTES) {
                try { await reader.cancel?.() } catch { /* noop */ }
                controller?.abort()
                throw new Error('更新包体积超过 20 MB 上限，已中止')
              }
              chunks.push(buf)
            }
          }
        } finally {
          try { reader.releaseLock?.() } catch { /* noop */ }
        }
        return Buffer.concat(chunks, total)
      }

      const ab = await res.arrayBuffer()
      const buf = Buffer.from(ab)
      if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error('更新包体积超过 20 MB 上限，已中止')
      }
      return buf
    } finally {
      if (timer) clearTimeout(timer)
      if (controller) activeControllers.delete(controller)
    }
  }

  const updateViaPackage = async (downloadUrl) => {
    parseAllowedDownloadUrl(downloadUrl)
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ppg-update-'))
    const tgzPath = path.join(tmpRoot, 'update.tgz')
    const stageDir = path.join(tmpRoot, 'stage')
    const backupDir = path.join(os.tmpdir(), `ppg-backup-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
    fs.mkdirSync(stageDir, { recursive: true })
    fs.mkdirSync(backupDir, { recursive: true })

    let updateSucceeded = false
    let rollbackComplete = false
    let backupStarted = false
    const backedUp = []
    try {
      const tarballBuf = await downloadTarball(downloadUrl)
      fs.writeFileSync(tgzPath, tarballBuf)

      const listRes = await runExec('tar', ['-tzf', tgzPath], { timeout: 15000 })
      const entries = String(listRes?.stdout || '').split(/\r?\n/).filter((l) => l.trim().length > 0)
      for (const entry of entries) {
        validateTarEntryPath(entry)
      }
      let verboseRes
      try {
        verboseRes = await runExec('tar', ['-tvzf', tgzPath], { timeout: 15000 })
      } catch (e) {
        throw new Error(`校验更新包条目权限失败：${e?.stderr || e?.message || String(e)}`)
      }
      const verboseLines = String(verboseRes?.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      for (const line of verboseLines) {
        if (/^[lh]/i.test(line)) {
          throw new Error(`更新包包含不允许的链接条目：${line}`)
        }
      }

      await runExec('tar', ['-xzf', tgzPath, '-C', stageDir], { timeout: 20000 })
      const extractedRoot = findExtractedRoot(stageDir)
      if (!extractedRoot) throw new Error('更新包内缺少 package.json')

      const realStage = fs.realpathSync(stageDir)
      const realRoot = fs.realpathSync(extractedRoot)
      if (realRoot !== realStage && !realRoot.startsWith(realStage + path.sep)) {
        throw new Error('更新包解压路径越界')
      }

      const nextPkg = JSON.parse(fs.readFileSync(path.join(extractedRoot, 'package.json'), 'utf8'))
      if (nextPkg?.name !== 'plan-and-pace-guard') throw new Error(`包名不匹配：${nextPkg?.name}`)
      const nextEntry = path.join(extractedRoot, 'index.js')
      if (!fs.existsSync(nextEntry)) throw new Error('更新包缺少入口文件 index.js')

      const payloadEntries = resolvePayloadEntries(nextPkg)
      for (const entry of payloadEntries) {
        const srcPath = path.join(extractedRoot, entry)
        if (pathExists(srcPath)) assertNoSymlinks(srcPath)
      }

      // 预检：在独立子进程中加载新入口，确认语法与 apply 导出正常后再替换现网目录
      const entryUrl = pathToFileURL(nextEntry).href
      const preflightCode = `const mod = await import(${JSON.stringify(entryUrl)}); if (typeof mod?.apply !== 'function') throw new Error('missing apply export'); process.stdout.write('PREFLIGHT_OK');`
      try {
        const preflightRes = await runExec(process.execPath, ['--input-type=module', '-e', preflightCode], {
          cwd: extractedRoot,
          timeout: 15000,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        })
        const out = typeof preflightRes === 'string'
          ? preflightRes
          : preflightRes && typeof preflightRes === 'object' && 'stdout' in preflightRes
            ? String(preflightRes.stdout || '')
            : ''
        if (options?.skipPreflightOutputCheck !== true && !String(out).includes('PREFLIGHT_OK')) {
          throw new Error('preflight process exited without PREFLIGHT_OK')
        }
      } catch (e) {
        throw new Error(`更新包未导出有效的 apply() 函数或存在语法错误：${e?.stderr || e?.message || String(e)}`)
      }

      backupStarted = true
      const addedEntries = []
      for (const entry of payloadEntries) {
        const curPath = path.join(pluginDir, entry)
        if (entry === 'cordis.patch.yml' && pathExists(curPath)) continue
        if (pathExists(curPath)) {
          const bkPath = path.join(backupDir, entry)
          fs.mkdirSync(path.dirname(bkPath), { recursive: true })
          fs.cpSync(curPath, bkPath, { recursive: true })
          backedUp.push(entry)
        }
      }

      rollbackComplete = false
      const tempStaged = []
      try {
        for (const entry of payloadEntries) {
          const srcPath = path.join(extractedRoot, entry)
          const dstPath = path.join(pluginDir, entry)
          if (entry === 'cordis.patch.yml' && pathExists(dstPath)) continue
          if (pathExists(srcPath)) {
            if (pathExists(dstPath)) {
              const swapTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
              const newPath = `${dstPath}.ppg-new-${swapTag}`
              const oldPath = `${dstPath}.ppg-old-${swapTag}`
              tempStaged.push(newPath, oldPath)
              fs.mkdirSync(path.dirname(dstPath), { recursive: true })
              fs.cpSync(srcPath, newPath, { recursive: true, force: true })
              try {
                fs.renameSync(dstPath, oldPath)
                fs.renameSync(newPath, dstPath)
                try { fs.rmSync(oldPath, { recursive: true, force: true }) } catch { /* noop */ }
              } catch (swapErr) {
                if (!pathExists(dstPath) && pathExists(oldPath)) {
                  try { fs.renameSync(oldPath, dstPath) } catch { /* noop */ }
                }
                try { fs.rmSync(newPath, { recursive: true, force: true }) } catch { /* noop */ }
                throw swapErr
              }
            } else {
              addedEntries.push(entry)
              fs.mkdirSync(path.dirname(dstPath), { recursive: true })
              fs.cpSync(srcPath, dstPath, { recursive: true, force: true })
            }
          }
        }
      } catch (copyErr) {
        for (const tp of tempStaged) {
          try { fs.rmSync(tp, { recursive: true, force: true }) } catch { /* noop */ }
        }
        const rollbackFailures = []
        for (const entry of addedEntries) {
          try {
            fs.rmSync(path.join(pluginDir, entry), { recursive: true, force: true })
          } catch (e) { rollbackFailures.push(e) }
        }
        for (const entry of backedUp) {
          try {
            const dstPath = path.join(pluginDir, entry)
            fs.rmSync(dstPath, { recursive: true, force: true })
            fs.mkdirSync(path.dirname(dstPath), { recursive: true })
            fs.cpSync(path.join(backupDir, entry), dstPath, { recursive: true, force: true })
          } catch (e) { rollbackFailures.push(e) }
        }
        if (rollbackFailures.length === 0) {
          rollbackComplete = true
          try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch { /* noop */ }
          throw new Error(`覆盖文件失败（已完整回滚旧版本）：${copyErr?.message}`)
        }
        throw new Error(`覆盖文件失败（可能被系统占用），备份目录保留在 ${backupDir}：${copyErr?.message}`)
      }

      updateSucceeded = true
      return { ok: true, toVersion: String(nextPkg.version || '').trim() || runningVersion }
    } catch (err) {
      if (backupStarted && backedUp.length > 0 && !rollbackComplete && !String(err?.message || '').includes(backupDir)) {
        throw new Error(`${err?.message || String(err)}（备份目录保留在 ${backupDir}）`)
      }
      throw err
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* noop */ }
      if (updateSucceeded || rollbackComplete || !backupStarted || backedUp.length === 0) {
        try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch { /* noop */ }
      }
    }
  }

  const performUpdate = async () => {
    if (updating) {
      return { ok: false, statusCode: 409, error: '正在更新中，请稍候。' }
    }
    updating = true
    try {
      const check = await checkForUpdate({ force: true })
      if (!check.ok) {
        return { ok: false, statusCode: 502, error: check.error }
      }
      if (check.status !== 'update-available') {
        if (check.status === 'pending-reload') {
          const { canHmr, scheduleReload } = scheduleHmrReload()
          return {
            ok: true,
            updated: false,
            status: check.status,
            fromVersion: runningVersion,
            toVersion: check.diskVersion,
            reloadMode: canHmr ? 'hmr' : 'restart-required',
            scheduleReload,
            message: canHmr
              ? `磁盘已是新版本 v${check.diskVersion}，正在热重载使之生效。`
              : `磁盘已是新版本 v${check.diskVersion}，请重启或手动重载 DSH 使之生效。`,
          }
        }
        return {
          ok: true,
          updated: false,
          status: check.status,
          fromVersion: runningVersion,
          toVersion: check.latestVersion,
          message: check.status === 'ahead' ? '当前本地版本高于仓库最新，无需更新。' : '当前已是最新版本，无需更新。',
        }
      }

      if (!check.canAutoUpdate) {
        return { ok: false, statusCode: 409, error: check.blockedReason || '当前状态不允许自动更新。' }
      }

      const applied = check.installMode === 'git'
        ? await updateViaGit()
        : await updateViaPackage(check.downloadUrl)

      if (!applied.ok) return applied

      cacheGeneration += 1
      cachedCheck = null
      cachedAt = 0
      const { canHmr, scheduleReload } = scheduleHmrReload()
      const toVersion = applied.toVersion || check.latestVersion || runningVersion
      return {
        ok: true,
        updated: true,
        status: canHmr ? 'reloading' : 'pending-reload',
        fromVersion: runningVersion,
        toVersion,
        installMode: check.installMode,
        reloadMode: canHmr ? 'hmr' : 'restart-required',
        scheduleReload,
        message: canHmr
          ? `已更新到 v${toVersion}，正在热重载插件；刷新页面可加载最新前端界面。`
          : `已更新到 v${toVersion}，请重启或手动重载 DSH 使新版本生效。`,
      }
    } catch (e) {
      return { ok: false, statusCode: 500, error: `更新失败：${e?.message || String(e)}` }
    } finally {
      updating = false
    }
  }

  const dispose = () => {
    disposed = true
    if (hmrTimer) {
      clearTimeout(hmrTimer)
      hmrTimer = null
    }
    for (const controller of activeControllers) {
      try { controller.abort() } catch { /* noop */ }
    }
    activeControllers.clear()
  }

  return {
    checkForUpdate,
    performUpdate,
    dispose,
  }
}
