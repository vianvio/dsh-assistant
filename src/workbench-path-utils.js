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
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'

export const HIDDEN_ASSISTANT_DIR_NAME = '.assistant-workspace'
export const HIDDEN_ANALYSIS_DIR_NAME = '.analysis-workspace'
export const HIDDEN_ROUTINE_DIR_NAME = '.routine-workspace'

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

/**
 * 确保固定隐藏目录已创建且具备读写权限（启动探针）：
 *  - POSIX 创建权限 0o700；
 *  - 写入并删除探针文件验证无杀软/TCC/ACL 写拦截；
 *  - Windows 上 best-effort 设置 +H（隐藏）与 +I（免索引，避免 Windows Search 抢句柄）。
 */
export function ensureHiddenAssistantDir(dirPath, {
  platform = process.platform,
  logger = console,
  runAttrib = true,
} = {}) {
  const target = String(dirPath ?? '').trim()
  if (!target) {
    return { ok: false, dir: '', writable: false, hiddenApplied: false, error: '未解析出有效目录' }
  }
  try {
    mkdirSync(target, platform === 'win32' ? { recursive: true } : { recursive: true, mode: 0o700 })
  } catch (err) {
    const msg = err?.message ?? String(err)
    logger?.warn?.(`dsh-assistant: 创建隐藏工作目录失败（${target}）: ${msg}`)
    return { ok: false, dir: target, writable: false, hiddenApplied: false, code: err?.code ?? 'MKDIR_FAILED', error: msg }
  }

  const probeFile = join(target, `.write-probe-${process.pid}-${Date.now()}`)
  try {
    writeFileSync(probeFile, 'ok', 'utf8')
    unlinkSync(probeFile)
  } catch (err) {
    const msg = err?.message ?? String(err)
    logger?.warn?.(`dsh-assistant: 隐藏工作目录写权限自检失败（${target}）: ${msg}`)
    return { ok: false, dir: target, writable: false, hiddenApplied: false, code: err?.code ?? 'WRITE_DENIED', error: msg }
  }

  let hiddenApplied = platform !== 'win32'
  if (platform === 'win32' && runAttrib) {
    try {
      execFile('attrib', ['+H', '+I', target], { windowsHide: true, timeout: 4000 }, (err) => {
        if (err) logger?.debug?.(`dsh-assistant: Windows 设置目录隐藏属性降级（${target}）: ${err.message}`)
      })
      hiddenApplied = true
    } catch (err) {
      logger?.debug?.(`dsh-assistant: Windows 调用 attrib 降级（${target}）: ${err?.message ?? err}`)
    }
  }
  return { ok: true, dir: target, writable: true, hiddenApplied, error: null }
}
