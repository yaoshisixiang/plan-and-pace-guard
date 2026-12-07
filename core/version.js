/**
 * 纯函数版本解析与比较工具。不接触宿主、文件系统或网络。
 */

const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * 解析 SemVer 字符串。
 * @param {string} input
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[], raw: string } | null}
 */
export function parseSemver(input) {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  const m = SEMVER_RE.exec(trimmed)
  if (!m) return null
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  return {
    major,
    minor,
    patch,
    prerelease: m[4] ? m[4].split('.') : [],
    raw: `${major}.${minor}.${patch}${m[4] ? `-${m[4]}` : ''}`,
  }
}

function cmpId(a, b) {
  const aNum = /^\d+$/.test(a)
  const bNum = /^\d+$/.test(b)
  if (aNum && bNum) {
    const sa = a.replace(/^0+/, '') || '0'
    const sb = b.replace(/^0+/, '') || '0'
    if (sa.length !== sb.length) return sa.length > sb.length ? 1 : -1
    return sa === sb ? 0 : sa > sb ? 1 : -1
  }
  if (aNum) return -1
  if (bNum) return 1
  if (a === b) return 0
  return a > b ? 1 : -1
}

/**
 * 比较两个 SemVer 版本：a > b 返回 1，a < b 返回 -1，相等返回 0；任一非法返回 null。
 * @param {string | object} a
 * @param {string | object} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemver(a, b) {
  const pa = typeof a === 'object' && a !== null && typeof a.major === 'number' ? a : parseSemver(a)
  const pb = typeof b === 'object' && b !== null && typeof b.major === 'number' ? b : parseSemver(b)
  if (!pa || !pb) return null

  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
  }

  const preA = Array.isArray(pa.prerelease) ? pa.prerelease : []
  const preB = Array.isArray(pb.prerelease) ? pb.prerelease : []
  if (preA.length === 0 && preB.length === 0) return 0
  if (preA.length === 0) return 1
  if (preB.length === 0) return -1

  const len = Math.max(preA.length, preB.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= preA.length) return -1
    if (i >= preB.length) return 1
    const c = cmpId(preA[i], preB[i])
    if (c !== 0) return c
  }
  return 0
}

/**
 * 解析 package.json repository 字段中的 GitHub 仓库 owner / repo。
 * @param {string | { url?: string } | null | undefined} repoField
 * @returns {{ owner: string, repo: string, htmlUrl: string } | null}
 */
export function parseGitHubRepo(repoField) {
  const raw = typeof repoField === 'string'
    ? repoField.trim()
    : repoField && typeof repoField.url === 'string'
      ? repoField.url.trim()
      : ''
  if (!raw) return null

  const cleaned = raw.replace(/^git\+/, '')
  let m = /^(?:https?:\/\/)?github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i.exec(cleaned)
  if (!m) m = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(cleaned)
  if (!m) m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned)
  if (!m) return null

  const owner = m[1]
  const repo = m[2].replace(/\.git$/i, '')
  const SEG_RE = /^[A-Za-z0-9_.-]+$/
  const isValidSeg = (seg) => Boolean(seg) && SEG_RE.test(seg) && !/^\.+$/.test(seg) && !seg.includes('..')
  if (!isValidSeg(owner) || !isValidSeg(repo)) {
    return null
  }
  return {
    owner,
    repo,
    htmlUrl: `https://github.com/${owner}/${repo}`,
  }
}

/**
 * 根据运行中版本、磁盘版本与远端最新版本判定插件当前版本状态。
 * @param {{ runningVersion?: string, diskVersion?: string, latestVersion?: string | null, isGitBehind?: boolean }} params
 * @returns {'pending-reload' | 'update-available' | 'ahead' | 'up-to-date' | 'unknown'}
 */
export function decideVersionStatus({ runningVersion, diskVersion, latestVersion, isGitBehind = false }) {
  if (diskVersion && runningVersion) {
    const diskCmp = compareSemver(diskVersion, runningVersion)
    if (diskCmp !== null && diskCmp > 0) return 'pending-reload'
  }
  if (!latestVersion) return 'unknown'
  const baseVersion = diskVersion || runningVersion
  const cmp = compareSemver(latestVersion, baseVersion)
  if (cmp === null) return 'unknown'
  if (cmp > 0) return 'update-available'
  if (cmp < 0) return 'ahead'
  return isGitBehind === true ? 'update-available' : 'up-to-date'
}
