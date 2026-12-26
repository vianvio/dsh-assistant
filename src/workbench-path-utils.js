/**
 * workbench-path-utils —— 跨 OS 固定隐藏目录解析、权限探针与路径安全归一化。
 *
 * 设计目标：
 *  1. 固定隐藏目录，不再暴露给用户手动挑选：
 *     - 优先挂在宿主已校验可写的 DSH_PROFILE_DIR 下；
 *     - Windows 优先 %LOCALAPPDATA%\dsh\profiles\<profile>\.assistant-workspace（避开 Roaming/OneDrive/Documents 受控目录）；
 *     - macOS 优先 ~/.dsh/profiles/<profile>/.assistant-workspace（避开 ~/Documents / ~/Desktop 触发 TCC 弹窗）；
 *     - Linux 优先 ${XDG_DATA_HOME:-~/.local/share}/dsh/profiles/<profile>/.assistant-workspace（0o700）。
 *  2. Windows 下 best-effort 设置隐藏 + 禁索引属性（attrib +H +I），失败静默降级不阻塞启动。
 *  3. 统一跨平台路径比较（分隔符、realpath、Windows 盘符与大小写折叠），杜绝隔离失效或白名单漏匹配。
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'

export const HIDDEN_ASSISTANT_DIR_NAME = '.assistant-workspace'
export const HIDDEN_ANALYSIS_DIR_NAME = '.analysis-workspace'
export const HIDDEN_ROUTINE_DIR_NAME = '.routine-workspace'
export const HIDDEN_INTERNAL_DIR_NAMES = Object.freeze([
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
])

/** 推断路径字符串的操作系统风格（用于跨端映射，允许在 macOS 上校验 Windows 路径，反之亦然）。 */
export function detectPathPlatform(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (!s) return null
  if (/^[a-zA-Z]:[\\/]/u.test(s) || /^\\\\[^\\]+\\[^\\]+/u.test(s) || /^\/\/[^/]+\/[^/]+/u.test(s)) {
    return 'win32'
  }
  if (s.startsWith('/')) return 'posix'
  return null
}

/** 跨平台绝对路径校验：接受 POSIX (`/Users/...`) 或 Windows (`C:\...` / `D:/...` / `\\host\share`) 绝对路径。 */
export function isAnyAbsolutePath(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (!s || /[\x00-\x1f]/u.test(s)) return false
  return detectPathPlatform(s) !== null
}

/**
 * 跨平台归一化路径（纯字符串，不触碰文件系统）：
 *  - Windows 路径：统一为正斜杠、去除末尾分隔符（保留 `c:/`）、全量小写折叠；
 *  - POSIX 路径：`posix.normalize`、去除末尾分隔符（保留 `/`）、保持大小写。
 */
export function normalizeCrossPlatformPath(rawPath) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return ''
  const detected = detectPathPlatform(raw)
  if (detected === 'win32') {
    const normalized = win32.normalize(raw.replace(/\//g, '\\'))
    const slashed = normalized.replace(/\\/g, '/')
    const stripped = /^[a-zA-Z]:\/$/.test(slashed) ? slashed : slashed.replace(/\/+$/u, '')
    return stripped.toLowerCase()
  }
  const normalized = posix.normalize(raw.replace(/\\/g, '/'))
  return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized
}

/** 跨平台判断 candidate 是否等于或位于 root 目录之内（POSIX 与 Windows 路径互不相交）。 */
export function isCrossPlatformPathInside(candidate, root) {
  const pC = detectPathPlatform(candidate)
  const pR = detectPathPlatform(root)
  if (pC && pR && pC !== pR) return false
  const c = normalizeCrossPlatformPath(candidate)
  const r = normalizeCrossPlatformPath(root)
  if (!c || !r) return false
  if (c === r) return true
  if (r.endsWith('/')) return c.startsWith(r)
  return c.startsWith(`${r}/`)
}

/** 归一化跨端等价小助理路径列表（去重、去空、本机 `~` 展开，保留异端原始风格路径）。 */
export function normalizeAssistantAliasPaths(rawList, { platform = process.platform, homeDir = homedir() } = {}) {
  const items = Array.isArray(rawList)
    ? rawList
    : (typeof rawList === 'string' ? rawList.split(/\r?\n/u) : [])
  const seen = new Set()
  const out = []
  for (const item of items) {
    const trimmed = String(item ?? '').trim()
    if (!trimmed) continue
    let cleaned = trimmed
    if (trimmed === '~' || trimmed.startsWith('~/') || (platform === 'win32' && trimmed.startsWith('~\\'))) {
      cleaned = expandUserPath(trimmed, { platform, homeDir })
    } else if (detectPathPlatform(trimmed) === 'win32') {
      const normalized = win32.normalize(trimmed.replace(/\//g, '\\'))
      cleaned = /^[a-zA-Z]:[\\/]+$/u.test(normalized)
        ? `${normalized.slice(0, 2)}\\`
        : normalized.replace(/[\\/]+$/u, '')
    } else if (detectPathPlatform(trimmed) === 'posix') {
      const normalized = posix.normalize(trimmed.replace(/\\/g, '/'))
      cleaned = normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized
    }
    const key = normalizeCrossPlatformPath(cleaned)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
  }
  return out
}

/** 判断路径是否属于小助理工单 worktree 隔离目录（含本机与跨端路径）。 */
export function isHiddenWorktreePath(rawPath, worktreeBaseDir = '') {
  const norm = normalizeCrossPlatformPath(rawPath)
  if (!norm) return false
  if (worktreeBaseDir && isCrossPlatformPathInside(norm, worktreeBaseDir)) return true
  if (/(?:^|\/)dsh-assistant\/worktrees(?:\/|$)/iu.test(norm)) return true
  return false
}

/** 判断路径是否属于任意固定隐藏目录（.assistant-workspace / .analysis-workspace / .routine-workspace）。 */
export function hasHiddenInternalDirSegment(rawPath) {
  const norm = normalizeCrossPlatformPath(rawPath)
  if (!norm) return false
  return HIDDEN_INTERNAL_DIR_NAMES.some((seg) => (
    norm.endsWith(`/${seg}`) || norm.includes(`/${seg}/`) || norm === seg
  ))
}

/** 识别路径对应的平台标签（用于跨端统一会话 UI 徽章展示）。 */
export function describePathPlatform(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (!s) return ''
  if (detectPathPlatform(s) === 'win32') return 'Windows'
  if (/^\/Users\//u.test(s)) return 'macOS'
  if (/^\/(?:home|root)\//u.test(s)) return 'Linux'
  return detectPathPlatform(s) === 'posix' ? 'POSIX' : ''
}

export function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function pathApi(platform = process.platform) {
  return platform === 'win32' ? win32 : posix
}

/** 解析当前 OS 无权限障碍的 DSH Profile 根目录。 */
export function resolveProfileRoot(env = process.env, platform = process.platform, homeDir = homedir()) {
  const explicit = String(env.DSH_PROFILE_DIR ?? '').trim()
  if (explicit) return explicit
  const profile = String(env.DSH_PROFILE ?? '').trim() || 'desktop'
  const api = pathApi(platform)
  const dshHome = String(env.DSH_HOME ?? '').trim()
  if (dshHome) return api.join(dshHome, 'profiles', profile)

  if (platform === 'win32') {
    const localAppData = String(env.LOCALAPPDATA ?? '').trim()
      || (String(env.USERPROFILE ?? '').trim() ? api.join(String(env.USERPROFILE).trim(), 'AppData', 'Local') : '')
      || api.join(homeDir, 'AppData', 'Local')
    return api.join(localAppData, 'dsh', 'profiles', profile)
  }
  if (platform === 'linux') {
    const xdgData = String(env.XDG_DATA_HOME ?? '').trim() || api.join(homeDir, '.local', 'share')
    return api.join(xdgData, 'dsh', 'profiles', profile)
  }
  return api.join(homeDir, '.dsh', 'profiles', profile)
}

/** 工作台 SQLite 主库路径。 */
export function resolveWorkbenchDataPath(env = process.env, platform = process.platform, homeDir = homedir()) {
  const api = pathApi(platform)
  return api.join(resolveProfileRoot(env, platform, homeDir), 'dsh-assistant', 'workbench.sqlite')
}

/** 固定隐藏的小助理专属工作目录路径（系统硬不变量，永久隔离出业务采集）。 */
export function resolveAssistantWorkspaceDir(env = process.env, platform = process.platform, homeDir = homedir()) {
  const api = pathApi(platform)
  return api.join(resolveProfileRoot(env, platform, homeDir), 'dsh-assistant', HIDDEN_ASSISTANT_DIR_NAME)
}

/** 固定隐藏的后台分析专属工作目录路径（与小助理日常对话空间及业务工作区完全隔离，永久排除出采集）。 */
export function resolveAnalysisWorkspaceDir(env = process.env, platform = process.platform, homeDir = homedir()) {
  const api = pathApi(platform)
  return api.join(resolveProfileRoot(env, platform, homeDir), 'dsh-assistant', HIDDEN_ANALYSIS_DIR_NAME)
}

/** 固定隐藏的助理每日代办隔离目录路径（永久排除出 L1/L2 业务采集，不挂 L2 写工具）。 */
export function resolveRoutineWorkspaceDir(env = process.env, platform = process.platform, homeDir = homedir()) {
  const api = pathApi(platform)
  return api.join(resolveProfileRoot(env, platform, homeDir), 'dsh-assistant', HIDDEN_ROUTINE_DIR_NAME)
}

/**
 * 归一化路径用于比较：
 *  - Windows：反斜杠与正斜杠统一、盘符与路径大小写折叠、移除尾部分隔符（保留根目录 `c:/`）；
 *  - POSIX：规范化路径并移除尾部 `/`（保留 `/`）；
 *  - 当 resolveReal=true 且目录存在于本机时，尝试 realpathSync.native 消除 symlink / junction / 8.3 短路径差异。
 */
export function normalizePathForCompare(rawPath, {
  platform = process.platform,
  resolveReal = false,
  logger = null,
} = {}) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return ''
  let target = raw
  if (resolveReal && platform === process.platform) {
    try {
      if (existsSync(raw)) target = realpathSync.native(raw)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 解析真实路径降级（${raw}）: ${err?.message ?? err}`)
    }
  }
  if (platform === 'win32') {
    // 兼容 Windows 混合斜杠与 UNC 路径
    const normalized = win32.normalize(target.replace(/\//g, '\\'))
    const slashed = normalized.replace(/\\/g, '/')
    const stripped = /^[a-zA-Z]:\/$/.test(slashed) ? slashed : slashed.replace(/\/+$/u, '')
    return stripped.toLowerCase()
  }
  const normalized = posix.normalize(target.replace(/\\/g, '/'))
  return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized
}

/** 判断 candidate 是否等于或位于 root 目录之内（跨平台安全）。 */
export function isPathInside(candidate, root, opts = {}) {
  const c = normalizePathForCompare(candidate, opts)
  const r = normalizePathForCompare(root, opts)
  if (!c || !r) return false
  if (c === r) return true
  if (r.endsWith('/')) return c.startsWith(r)
  return c.startsWith(`${r}/`)
}

/** 提取路径末尾可读目录名（兼容 Windows 反斜杠与 POSIX 斜杠）。 */
export function basenameForDisplay(rawPath) {
  const s = String(rawPath ?? '').trim().replace(/[\\/]+$/u, '')
  if (!s) return ''
  const parts = s.split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] || s
}

/** 展开用户输入的自定义目录路径（支持 `~` / `~/` 前缀，清理多余尾部斜杠）。 */
export function expandUserPath(rawPath, { platform = process.platform, homeDir = homedir() } = {}) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return ''
  const api = pathApi(platform)
  let expanded = raw
  if (raw === '~') {
    expanded = homeDir
  } else if (raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) {
    expanded = api.join(homeDir, raw.slice(2))
  }
  const normalized = api.normalize(expanded)
  if (platform === 'win32') {
    if (/^[a-zA-Z]:[\\/]+$/u.test(normalized)) return `${normalized.slice(0, 2)}\\`
    return normalized.length > 1 ? normalized.replace(/[\\/]+$/u, '') : normalized
  }
  return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized
}

/** 判断路径是否为合法绝对路径（禁止控制字符与空字节）。 */
export function isAbsoluteUserPath(rawPath, platform = process.platform) {
  const s = String(rawPath ?? '').trim()
  if (!s || /[\x00-\x1f]/u.test(s)) return false
  if (platform === 'win32') {
    return /^[a-zA-Z]:[\\/]/u.test(s) || /^\\\\[^\\]+\\[^\\]+/u.test(s)
  }
  return s.startsWith('/')
}

const BLOCKED_POSIX_SYSTEM_DIRS = Object.freeze([
  '/',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/system',
  '/library',
  '/private/etc',
  '/private/var/db',
  '/private/var/root',
  '/var/db',
  '/applications',
])

const BLOCKED_WIN32_ROOT_SUBDIRS = Object.freeze([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
])

const BLOCKED_CREDENTIAL_SEGMENTS = new Set([
  '.sciverse',
  '.ssh',
  '.aws',
  '.azure',
  '.gcloud',
  '.gnupg',
  '.kube',
  '.docker',
])

/** 检查目录是否属于系统敏感目录或凭据目录（对齐星河启智安全边界，禁止设为小助理会话目录）。 */
export function isBlockedAssistantDir(dirPath, { platform = process.platform, homeDir = homedir() } = {}) {
  const norm = normalizePathForCompare(dirPath, { platform, resolveReal: false })
  if (!norm) return true
  const lower = norm.toLowerCase()
  if (platform === 'win32') {
    if (/^[a-z]:\/?$/u.test(lower)) return true
    const m = /^[a-z]:\/([^/]+)/u.exec(lower)
    if (m && BLOCKED_WIN32_ROOT_SUBDIRS.includes(m[1])) return true
  } else {
    if (BLOCKED_POSIX_SYSTEM_DIRS.includes(lower)) return true
  }
  const normHome = normalizePathForCompare(homeDir, { platform, resolveReal: false }).toLowerCase()
  if (normHome && lower === normHome) return false
  const segs = lower.split('/').filter(Boolean)
  if (segs.some((seg) => BLOCKED_CREDENTIAL_SEGMENTS.has(seg))) return true
  return false
}

/**
 * 只读检查目录中星河启智（SciVerse）`.agent/project.json` 元数据状态。
 * - `clean`：不存在 `.agent/project.json`（普通 DSH 与星河启智 ephemeral 均正常可用）；
 * - `local` / `cloud`：有效绑定的星河启智项目目录；
 * - `detached`：曾绑定但在星河启智中被解绑/迁移（`detached: true`），发消息会被星河启智拦截为 `PROJECT_NOT_FOUND` 且新会话会被立即归档。
 */
export function inspectSciverseProjectMetadata(dirPath) {
  const target = String(dirPath ?? '').trim()
  if (!target) return { present: false, detached: false, state: 'clean', filePath: '' }
  const filePath = join(target, '.agent', 'project.json')
  if (!existsSync(filePath)) {
    return { present: false, detached: false, state: 'clean', filePath }
  }
  try {
    const raw = readFileSync(filePath, 'utf8')
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object') {
      return { present: true, detached: false, invalid: true, state: 'invalid', filePath, error: 'project.json 内容格式无效' }
    }
    const detached = data.detached === true
    const type = typeof data.type === 'string' ? data.type : null
    return {
      present: true,
      detached,
      invalid: false,
      state: detached ? 'detached' : (type === 'CLOUD' ? 'cloud' : 'local'),
      type,
      name: typeof data.name === 'string' ? data.name : null,
      localId: typeof data.localId === 'string' ? data.localId : null,
      cloudProjectId: typeof data.cloud?.projectId === 'string' ? data.cloud.projectId : null,
      machineId: data.cloud?.machineId != null ? String(data.cloud.machineId) : null,
      filePath,
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { present: false, detached: false, state: 'clean', filePath }
    }
    return {
      present: true,
      detached: false,
      invalid: true,
      state: 'invalid',
      filePath,
      error: err?.message ?? String(err),
    }
  }
}

/**
 * 无损修复星河启智中失效的 `detached: true` `.agent/project.json`：
 * 将旧文件重命名备份为 `.agent/project.json.detached-<timestamp>.bak`（不删除任何归档或业务文件），
 * 使星河启智将其视作干净的本地临时工作目录，不再抛出 `PROJECT_NOT_FOUND` 或循环归档新会话。
 */
export function healDetachedSciverseProjectMetadata(dirPath, { logger = console, now = () => Date.now() } = {}) {
  const info = inspectSciverseProjectMetadata(dirPath)
  if (!info.present || !info.detached) {
    return { healed: false, reason: info.present ? 'not_detached' : 'not_present', info }
  }
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const backupPath = `${info.filePath}.detached-${stamp}.bak`
  try {
    renameSync(info.filePath, backupPath)
    logger?.info?.(
      `dsh-assistant: 已无损备份并解除星河启智失效的 detached 项目元数据（${info.filePath} -> ${backupPath}）`,
    )
    return {
      healed: true,
      backupPath,
      previousProjectId: info.cloudProjectId,
      previousLocalId: info.localId,
      info: inspectSciverseProjectMetadata(dirPath),
    }
  } catch (err) {
    const msg = err?.message ?? String(err)
    logger?.warn?.(`dsh-assistant: 修复 detached 项目元数据失败（${info.filePath}）: ${msg}`)
    return { healed: false, reason: 'rename_failed', error: msg, info }
  }
}

/**
 * 确保小助理工作目录已创建、具备读写权限，并检查星河启智项目元数据健康状态：
 *  - 默认内部隐藏目录（`isCustom = false`）：POSIX 创建权限 0o700，Windows best-effort `+H +I`，并自动无损自愈失效的星河启智 `detached` 元数据；
 *  - 用户自定义目录（`isCustom = true`）：不施加隐藏属性、不擅自改动用户 `.agent/project.json`，仅探测并上报 `detached` 风险（除非显式传入 `healDetachedSciverse: true`）。
 */
export function ensureHiddenAssistantDir(dirPath, {
  platform = process.platform,
  logger = console,
  runAttrib = true,
  isCustom = false,
  healDetachedSciverse = !isCustom,
} = {}) {
  const target = String(dirPath ?? '').trim()
  if (!target) {
    return { ok: false, dir: '', writable: false, hiddenApplied: false, isCustom: Boolean(isCustom), sciverse: null, error: '未解析出有效目录' }
  }
  try {
    mkdirSync(target, (platform === 'win32' || isCustom) ? { recursive: true } : { recursive: true, mode: 0o700 })
  } catch (err) {
    const msg = err?.message ?? String(err)
    logger?.warn?.(`dsh-assistant: 创建小助理工作目录失败（${target}）: ${msg}`)
    return { ok: false, dir: target, writable: false, hiddenApplied: false, isCustom: Boolean(isCustom), sciverse: null, code: err?.code ?? 'MKDIR_FAILED', error: msg }
  }

  const probeFile = join(target, `.write-probe-${process.pid}-${Date.now()}`)
  try {
    writeFileSync(probeFile, 'ok', 'utf8')
    unlinkSync(probeFile)
  } catch (err) {
    const msg = err?.message ?? String(err)
    logger?.warn?.(`dsh-assistant: 小助理工作目录写权限自检失败（${target}）: ${msg}`)
    return { ok: false, dir: target, writable: false, hiddenApplied: false, isCustom: Boolean(isCustom), sciverse: null, code: err?.code ?? 'WRITE_DENIED', error: msg }
  }

  let sciverse = inspectSciverseProjectMetadata(target)
  let sciverseHealed = null
  if (sciverse.detached && healDetachedSciverse) {
    const res = healDetachedSciverseProjectMetadata(target, { logger })
    if (res.healed) {
      sciverseHealed = { backupPath: res.backupPath, previousProjectId: res.previousProjectId }
      sciverse = res.info
    }
  }

  let hiddenApplied = isCustom ? false : platform !== 'win32'
  if (!isCustom && platform === 'win32' && runAttrib) {
    try {
      execFile('attrib', ['+H', '+I', target], { windowsHide: true, timeout: 4000 }, (err) => {
        if (err) logger?.debug?.(`dsh-assistant: Windows 设置目录隐藏属性降级（${target}）: ${err.message}`)
      })
      hiddenApplied = true
    } catch (err) {
      logger?.debug?.(`dsh-assistant: Windows 调用 attrib 降级（${target}）: ${err?.message ?? err}`)
    }
  }

  if (sciverse.detached) {
    return {
      ok: false,
      dir: target,
      writable: true,
      hiddenApplied,
      isCustom: Boolean(isCustom),
      sciverse,
      sciverseHealed,
      code: 'SCIVERSE_PROJECT_DETACHED',
      error: '该目录在星河启智中处于已解绑（detached）状态，直接对话会触发 PROJECT_NOT_FOUND；请更换目录或修复其解绑元数据。',
    }
  }

  return {
    ok: true,
    dir: target,
    writable: true,
    hiddenApplied,
    isCustom: Boolean(isCustom),
    sciverse,
    sciverseHealed,
    error: null,
  }
}
