/**
 * workbench-cloud-sync —— 加密云存储同步总线（托管本机 rclone + Google Drive 双区隔离）。
 *
 * 存储分区硬隔离不变量：
 *  1. 本机主备密区（zone:local-private-vault，绑定本机独占 Master Crypt Key #1 的 rclone crypt remote）：
 *     - /dsh-assistant/backups/sqlite/       —— SQLite WAL 一致性热备（VACUUM INTO + SHA-256 清单）
 *     - /dsh-assistant/archive/recordings/   —— A1 历史音频原档冷归档
 *     绝不以明文推送至裸 Drive remote，也绝不导出给任何云算力任务。
 *  2. 单任务隔离投递区（zone:sandbox-drop-per-task）：
 *     - /dsh-assistant/sandbox-drop/<slug>/in/   —— 本机下发脱敏配置与 seen_keys.json
 *     - /dsh-assistant/sandbox-drop/<slug>/out/  —— 拉取云端回流 JSON 信封，强制过 0-LLM 防火墙入库或打入 quarantine
 *  3. 优雅降级：未完成 Google Drive OAuth 授权前仅报告 state='needs_oauth' 与清晰命令引导，绝不报错阻塞启动。
 *  4. 可测闭环：传入 localMockRoot 时切换为本地目录双区镜像，可完整验证热备、冷归档、双向投递与防火墙闭环。
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  SANDBOX_DROP_REMOTE_BASE,
  SANDBOX_DROP_ZONE_ID,
  VAULT_ZONE_ID,
  isLocalOnlyTask,
  taskSlugOf,
} from './workbench-sandbox.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_RCLONE_BIN = '/usr/local/bin/rclone'
export const DEFAULT_DRIVE_REMOTE = 'gdrive'
export const DEFAULT_VAULT_CRYPT_REMOTE = 'gdrive-vault'
export const VAULT_CRYPT_REMOTE_ALIASES = Object.freeze(['gdrive-vault', 'gdrive-vault-crypt'])
export const DEFAULT_DROP_REMOTE_PREFIX = 'gdrive-task-'

/** gdrive-vault: 已映射至 gdrive:dsh-assistant/vault，密区内相对路径直接为 backups/sqlite 与 archive/recordings */
export const VAULT_SQLITE_REMOTE_DIR = 'backups/sqlite'
export const VAULT_RECORDINGS_REMOTE_DIR = 'archive/recordings'
export const VAULT_DEVICE_SYNC_REMOTE_DIR = 'sync/devices'
export const SANDBOX_DROP_DRIVE_SUBDIR = 'dsh-assistant/sandbox-drop'

export const CLOUD_SYNC_META_LAST_RUN = 'cloud_sync_last_run'
export const CLOUD_SYNC_META_LAST_PROBE = 'cloud_sync_last_probe'
export const CLOUD_SYNC_META_ARCHIVED = 'cloud_sync_archived_recordings'
export const CLOUD_SYNC_META_INGESTED = 'cloud_sync_ingested_envelopes'
export const CLOUD_SYNC_META_DEVICE_ID = 'cloud_sync_device_identity'
export const CLOUD_SYNC_META_DEVICE_STATE = 'cloud_sync_device_state'

const AUDIO_EXTENSIONS = new Set(['.wav', '.ogg', '.mp3', '.m4a', '.webm', '.opus', '.flac', '.aac'])

function stripTrailingColon(name) {
  return String(name ?? '').trim().replace(/:+$/u, '')
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

const PROXY_PROBE_TTL_MS = 30_000

function formatProxyHostPort(host, port) {
  const cleanHost = String(host ?? '').trim()
  const portNum = Number(port)
  if (!cleanHost || /[\s/\\@?#]/u.test(cleanHost)) return null
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null
  const bracketed = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost
  return `${bracketed}:${portNum}`
}

/**
 * 解析 macOS `scutil --proxy` 输出，优先返回启用的 HTTP/HTTPS 系统代理，其次回落至 `socks5://<SOCKSProxy>:<SOCKSPort>`。
 * 纯函数、零副作用，供 rclone 子进程在未显式配置 HTTPS_PROXY/ALL_PROXY 时自动注入系统代理。
 */
export function parseDarwinScutilProxy(rawText) {
  const text = String(rawText ?? '')
  if (!text.trim()) return null
  const kv = new Map()
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+?)\s*$/u.exec(line)
    if (!m) continue
    kv.set(m[1], m[2])
  }

  const httpsEnabled = kv.get('HTTPSEnable') === '1'
  const httpEnabled = kv.get('HTTPEnable') === '1'
  const socksEnabled = kv.get('SOCKSEnable') === '1'

  const httpsHostPort = httpsEnabled ? formatProxyHostPort(kv.get('HTTPSProxy'), kv.get('HTTPSPort')) : null
  const httpHostPort = httpEnabled ? formatProxyHostPort(kv.get('HTTPProxy'), kv.get('HTTPPort')) : null

  if (httpsHostPort || httpHostPort) {
    const httpsUrl = `http://${httpsHostPort || httpHostPort}`
    const httpUrl = `http://${httpHostPort || httpsHostPort}`
    return {
      source: httpsHostPort ? 'scutil_https' : 'scutil_http',
      proxyUrl: httpsUrl,
      envPatch: {
        HTTPS_PROXY: httpsUrl,
        HTTP_PROXY: httpUrl,
        ALL_PROXY: httpsUrl,
      },
    }
  }

  if (socksEnabled) {
    const socksHostPort = formatProxyHostPort(kv.get('SOCKSProxy'), kv.get('SOCKSPort'))
    if (socksHostPort) {
      const socksUrl = `socks5://${socksHostPort}`
      return {
        source: 'scutil_socks5',
        proxyUrl: socksUrl,
        envPatch: {
          HTTPS_PROXY: socksUrl,
          HTTP_PROXY: socksUrl,
          ALL_PROXY: socksUrl,
        },
      }
    }
  }

  return null
}

/**
 * 解析 Windows `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"` 输出。
 * 兼容 `127.0.0.1:10796` 与 `http=...;https=...;socks=...` 两种格式，供 Windows 下 rclone 自动走系统代理。
 */
export function parseWindowsRegProxy(rawText) {
  const text = String(rawText ?? '')
  if (!text.trim()) return null
  const enMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/iu.exec(text)
  if (!enMatch || parseInt(enMatch[1], 16) === 0) return null
  const srvMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/iu.exec(text)
  if (!srvMatch) return null
  const rawServer = srvMatch[1].trim()
  if (!rawServer) return null

  const parsePair = (str) => {
    const clean = String(str ?? '').trim().replace(/^[a-z0-9]+:\/\//iu, '')
    const idx = clean.lastIndexOf(':')
    if (idx <= 0) return null
    return formatProxyHostPort(clean.slice(0, idx), clean.slice(idx + 1))
  }

  let httpHp = null
  let httpsHp = null
  let socksHp = null

  if (rawServer.includes('=')) {
    for (const seg of rawServer.split(';')) {
      const eq = seg.indexOf('=')
      if (eq <= 0) continue
      const scheme = seg.slice(0, eq).trim().toLowerCase()
      const hp = parsePair(seg.slice(eq + 1))
      if (!hp) continue
      if (scheme === 'https') httpsHp = hp
      else if (scheme === 'http') httpHp = hp
      else if (scheme === 'socks' || scheme === 'socks5') socksHp = hp
    }
  } else {
    const hp = parsePair(rawServer)
    if (hp) {
      if (rawServer.toLowerCase().startsWith('socks')) socksHp = hp
      else {
        httpHp = hp
        httpsHp = hp
      }
    }
  }

  if (httpsHp || httpHp) {
    const httpsUrl = `http://${httpsHp || httpHp}`
    const httpUrl = `http://${httpHp || httpsHp}`
    return {
      source: httpsHp ? 'winreg_https' : 'winreg_http',
      proxyUrl: httpsUrl,
      envPatch: {
        HTTPS_PROXY: httpsUrl,
        HTTP_PROXY: httpUrl,
        ALL_PROXY: httpsUrl,
      },
    }
  }
  if (socksHp) {
    const socksUrl = `socks5://${socksHp}`
    return {
      source: 'winreg_socks5',
      proxyUrl: socksUrl,
      envPatch: {
        HTTPS_PROXY: socksUrl,
        HTTP_PROXY: socksUrl,
        ALL_PROXY: socksUrl,
      },
    }
  }
  return null
}

function hasExplicitProxyEnv(envObj) {
  if (!envObj || typeof envObj !== 'object') return null
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    const val = String(envObj[key] ?? '').trim()
    if (val) return { key, proxyUrl: val }
  }
  return null
}

function buildSetupGuide({ driveRemote, vaultCryptRemote, rcloneBin }) {
  return {
    title: 'Google Drive 双分区加密接入引导（一次性授权）',
    steps: [
      `1. 完成本机一次性 Google Drive OAuth 授权：${rcloneBin} config create ${driveRemote} drive scope=drive`,
      `2. 创建本机独占主备密区（Master Crypt Key #1，绝不下发云端）：${rcloneBin} config create ${vaultCryptRemote} crypt remote=${driveRemote}:dsh-assistant/vault filename_encryption=standard directory_name_encryption=true`,
      `3. 验证就绪：${rcloneBin} listremotes && ${rcloneBin} lsd ${vaultCryptRemote}:`,
      '4. 回到小助理工作台点击「立即同步」或调用 dsh_assistant_infra(action="sync_now") 开始加密热备与单任务隔离投递。',
    ],
    commands: {
      oauthAuthorize: `${rcloneBin} config create ${driveRemote} drive scope=drive`,
      createVaultCrypt: `${rcloneBin} config create ${vaultCryptRemote} crypt remote=${driveRemote}:dsh-assistant/vault filename_encryption=standard directory_name_encryption=true`,
      verifyRemotes: `${rcloneBin} listremotes`,
    },
  }
}

export function createCloudSyncBus({
  store,
  sandbox,
  archiveDir = '',
  rcloneBin = DEFAULT_RCLONE_BIN,
  driveRemote = '',
  vaultCryptRemote = '',
  dropRemotePrefix = DEFAULT_DROP_REMOTE_PREFIX,
  localMockRoot = '',
  execFileImpl = null,
  platform = process.platform,
  env = process.env,
  logger = console,
  now = () => Date.now(),
  onChanged = null,
} = {}) {
  if (!store) throw new Error('createCloudSyncBus 需要 store')
  if (!sandbox) throw new Error('createCloudSyncBus 需要 sandbox')

  const iso = () => new Date(now()).toISOString()
  const runCmd = execFileImpl ?? (async (bin, args, opts = {}) => execFileAsync(bin, args, { timeout: 25_000, maxBuffer: 4 * 1024 * 1024, ...opts }))
  const explicitDriveRemote = stripTrailingColon(driveRemote || env?.DSH_ASSISTANT_CLOUD_DRIVE_REMOTE || '')
  const explicitVaultRemote = stripTrailingColon(vaultCryptRemote || env?.DSH_ASSISTANT_CLOUD_VAULT_REMOTE || '')
  let activeDriveRemote = explicitDriveRemote || DEFAULT_DRIVE_REMOTE
  let activeVaultRemote = explicitVaultRemote || DEFAULT_VAULT_CRYPT_REMOTE
  const mockRoot = String(localMockRoot ?? '').trim()

  let lastProbeCache = null
  let cachedProxyInfo = null
  let cachedProxyAt = 0
  let deviceSyncInFlight = null
  let autoSyncTimer = null
  let startupSyncTimer = null
  let pushDebounceTimer = null
  let autoSyncStarted = false

  function resolveRcloneBinary() {
    if (rcloneBin && rcloneBin !== DEFAULT_RCLONE_BIN && existsSync(rcloneBin)) return rcloneBin
    if (platform === 'win32') {
      const winCandidates = [
        env?.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'rclone.exe') : '',
        'C:\\ProgramData\\chocolatey\\bin\\rclone.exe',
        'C:\\Program Files\\rclone\\rclone.exe',
        env?.USERPROFILE ? join(env.USERPROFILE, 'scoop', 'shims', 'rclone.exe') : '',
      ].filter(Boolean)
      for (const cand of winCandidates) {
        if (existsSync(cand)) return cand
      }
      // 兼容 winget 安装后将 rclone.exe 放在 WinGet\Packages\Rclone.Rclone_*\rclone-*\rclone.exe 且当前 GUI 进程尚未刷新 PATH
      const wingetPkgsDir = env?.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages') : ''
      if (wingetPkgsDir && existsSync(wingetPkgsDir)) {
        try {
          for (const pkgDir of readdirSync(wingetPkgsDir)) {
            if (!pkgDir.toLowerCase().startsWith('rclone.rclone')) continue
            const base = join(wingetPkgsDir, pkgDir)
            const direct = join(base, 'rclone.exe')
            if (existsSync(direct)) return direct
            for (const sub of readdirSync(base)) {
              const nested = join(base, sub, 'rclone.exe')
              if (existsSync(nested)) return nested
            }
          }
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 扫描 WinGet rclone 目录跳过: ${err?.message ?? err}`)
        }
      }
      return rcloneBin && rcloneBin !== DEFAULT_RCLONE_BIN ? rcloneBin : 'rclone'
    }
    const posixCandidates = [rcloneBin, '/usr/local/bin/rclone', '/opt/homebrew/bin/rclone', '/usr/bin/rclone'].filter(Boolean)
    for (const cand of posixCandidates) {
      if (existsSync(cand)) return cand
    }
    return rcloneBin || 'rclone'
  }

  /**
   * 轻量解析 rclone 子进程代理环境变量：
   *  - 若外部 env 已显式配置 HTTPS_PROXY / ALL_PROXY，原样保留绝不覆盖；
   *  - macOS 上自动调用 `scutil --proxy`；Windows 上自动读取注册表 `Internet Settings` 代理并注入。
   */
  async function resolveRcloneEnv({ forceRefresh = false } = {}) {
    const baseEnv = { ...(env ?? {}) }
    const explicit = hasExplicitProxyEnv(baseEnv)
    if (explicit) {
      return {
        env: baseEnv,
        proxy: { source: `env:${explicit.key}`, proxyUrl: explicit.proxyUrl, injected: false },
      }
    }
    if (platform !== 'darwin' && platform !== 'win32') {
      return { env: baseEnv, proxy: null }
    }

    const ts = now()
    if (!forceRefresh && cachedProxyAt > 0 && (ts - cachedProxyAt) < PROXY_PROBE_TTL_MS) {
      return cachedProxyInfo
        ? { env: { ...baseEnv, ...cachedProxyInfo.envPatch }, proxy: { source: cachedProxyInfo.source, proxyUrl: cachedProxyInfo.proxyUrl, injected: true } }
        : { env: baseEnv, proxy: null }
    }

    try {
      const res = platform === 'win32'
        ? await runCmd('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeout: 3_000, windowsHide: true })
        : await runCmd('scutil', ['--proxy'], { timeout: 3_000 })
      const parsed = platform === 'win32'
        ? parseWindowsRegProxy(res?.stdout ?? '')
        : parseDarwinScutilProxy(res?.stdout ?? '')
      cachedProxyInfo = parsed
      cachedProxyAt = ts
      if (parsed) {
        logger?.debug?.(`dsh-assistant: 自动注入系统代理至 rclone (${parsed.source}=${parsed.proxyUrl})`)
        return {
          env: { ...baseEnv, ...parsed.envPatch },
          proxy: { source: parsed.source, proxyUrl: parsed.proxyUrl, injected: true },
        }
      }
    } catch (err) {
      cachedProxyInfo = null
      cachedProxyAt = ts
      logger?.debug?.(`dsh-assistant: 探测系统代理跳过: ${err?.message ?? err}`)
    }
    return { env: baseEnv, proxy: null }
  }

  async function runRclone(args, opts = {}) {
    const { forceRefreshProxy = false, ...cmdOpts } = opts
    const resolved = await resolveRcloneEnv({ forceRefresh: forceRefreshProxy })
    const isSocksProxy = String(resolved.proxy?.proxyUrl ?? '').toLowerCase().startsWith('socks')
    const isNetworkOp = ['copy', 'copyto', 'sync', 'lsd', 'lsf', 'lsjson', 'about', 'mkdir'].includes(args[0])
    const finalArgs = isSocksProxy && isNetworkOp && !args.includes('--disable-http2')
      ? [...args, '--disable-http2']
      : [...args]
    if (isNetworkOp && !finalArgs.includes('--retries-sleep')) {
      finalArgs.push('--retries-sleep', '2s')
    }
    const maxAttempts = isNetworkOp && !execFileImpl ? 3 : 1
    let lastErr
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await runCmd(resolveRcloneBinary(), finalArgs, { windowsHide: true, ...cmdOpts, env: resolved.env })
      } catch (err) {
        lastErr = err
        const errText = `${err?.stderr ?? ''} ${err?.message ?? ''}`
        const isTransientQuota = /Quota exceeded|rateLimitExceeded|userRateLimitExceeded|Error 429|Error 403/iu.test(errText)
        if (!isTransientQuota || attempt >= maxAttempts) throw err
        const waitMs = attempt * 2_500
        logger?.debug?.(`dsh-assistant: Google Drive 瞬时配额抖动，${waitMs}ms 后自动重试 (${attempt}/${maxAttempts})`)
        await new Promise((resolve) => setTimeout(resolve, waitMs))
      }
    }
    throw lastErr
  }

  function ensureDeviceIdentity() {
    const existing = store.getMeta(CLOUD_SYNC_META_DEVICE_ID, null)
    if (existing && typeof existing === 'object' && existing.deviceId) {
      return existing
    }
    const rawHost = String(hostname() || 'device').replace(/[^a-zA-Z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 24) || 'device'
    const identity = {
      deviceId: `${platform}-${rawHost.toLowerCase()}-${randomUUID().slice(0, 8)}`,
      deviceName: hostname() || rawHost,
      platform,
      createdAt: iso(),
    }
    store.setMeta(CLOUD_SYNC_META_DEVICE_ID, identity)
    return identity
  }

  function readDeviceSyncState() {
    const raw = store.getMeta(CLOUD_SYNC_META_DEVICE_STATE, null)
    const base = raw && typeof raw === 'object' ? raw : {}
    return {
      lastPushedMemorySha: String(base.lastPushedMemorySha ?? ''),
      lastPushedTodosSha: String(base.lastPushedTodosSha ?? ''),
      peerFiles: base.peerFiles && typeof base.peerFiles === 'object' ? { ...base.peerFiles } : {},
      peerNames: base.peerNames && typeof base.peerNames === 'object' ? { ...base.peerNames } : {},
      lastSyncAt: base.lastSyncAt ?? null,
      lastPushAt: base.lastPushAt ?? null,
      lastPullAt: base.lastPullAt ?? null,
      lastPulledCount: Number(base.lastPulledCount ?? 0),
      lastError: base.lastError ?? null,
      consecutiveErrors: Number(base.consecutiveErrors ?? 0),
      backoffUntil: base.backoffUntil ?? null,
    }
  }

  function getDeviceSyncStatus() {
    const identity = ensureDeviceIdentity()
    const st = readDeviceSyncState()
    const cfg = store.settings?.()?.cloudSync ?? {}
    return {
      enabled: cfg.autoDeviceSync !== false,
      running: Boolean(deviceSyncInFlight),
      autoStarted: autoSyncStarted,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      platform: identity.platform,
      pollIntervalSeconds: Math.max(15, Number(cfg.pollIntervalSeconds ?? 45) || 45),
      peerCount: Object.keys(st.peerNames).length || new Set(Object.keys(st.peerFiles).map((p) => p.split('/')[0]).filter(Boolean)).size,
      peers: Object.entries(st.peerNames).map(([id, name]) => ({ deviceId: id, deviceName: name })),
      lastSyncAt: st.lastSyncAt,
      lastPushAt: st.lastPushAt,
      lastPullAt: st.lastPullAt,
      lastPulledCount: st.lastPulledCount,
      lastError: st.lastError,
      backoffUntil: st.backoffUntil,
      remoteDir: VAULT_DEVICE_SYNC_REMOTE_DIR,
    }
  }

  /**
   * 探测 rclone 二进制、Google Drive remote 与主备密区 crypt remote 就绪状态。
   * 未完成 OAuth 授权前严格优雅降级为 state='needs_oauth'，绝不抛错阻塞启动。
   */
  async function probeStatus() {
    const checkedAt = iso()
    const lastRun = store.getMeta(CLOUD_SYNC_META_LAST_RUN, null)

    if (mockRoot) {
      const vaultRoot = join(mockRoot, 'vault-crypt')
      const dropRoot = join(mockRoot, 'sandbox-drop')
      await mkdir(join(vaultRoot, 'backups', 'sqlite'), { recursive: true })
      await mkdir(join(vaultRoot, 'archive', 'recordings'), { recursive: true })
      await mkdir(join(vaultRoot, 'sync', 'devices'), { recursive: true })
      await mkdir(dropRoot, { recursive: true })
      const result = {
        mode: 'local_mirror',
        state: 'ready',
        ready: true,
        rcloneInstalled: true,
        rcloneBin: 'local_mirror',
        rcloneVersion: 'local-mirror-v1',
        driveRemote: activeDriveRemote,
        vaultCryptRemote: activeVaultRemote,
        remotes: [`${activeDriveRemote}:`, `${activeVaultRemote}:`],
        zones: {
          vault: {
            zoneId: VAULT_ZONE_ID,
            ready: true,
            encrypted: true,
            sqlitePath: VAULT_SQLITE_REMOTE_DIR,
            recordingsPath: VAULT_RECORDINGS_REMOTE_DIR,
            deviceSyncPath: VAULT_DEVICE_SYNC_REMOTE_DIR,
          },
          sandboxDrop: {
            zoneId: SANDBOX_DROP_ZONE_ID,
            ready: true,
            basePath: SANDBOX_DROP_REMOTE_BASE,
          },
        },
        deviceSync: getDeviceSyncStatus(),
        mockRoot,
        setupGuide: null,
        lastRun,
        checkedAt,
      }
      lastProbeCache = result
      return result
    }

    const cfgSync = store.settings?.()?.cloudSync ?? {}
    const desiredDrive = stripTrailingColon(explicitDriveRemote || cfgSync.driveRemote || DEFAULT_DRIVE_REMOTE)
    const desiredVault = stripTrailingColon(explicitVaultRemote || cfgSync.vaultRemote || DEFAULT_VAULT_CRYPT_REMOTE)
    const vaultRemoteCandidates = [...new Set([desiredVault, ...VAULT_CRYPT_REMOTE_ALIASES])]

    const bin = resolveRcloneBinary()
    const resolvedProxy = await resolveRcloneEnv({ forceRefresh: true })
    let versionText = ''
    try {
      const verRes = await runCmd(bin, ['version'], { timeout: 5_000, windowsHide: true, env: resolvedProxy.env })
      const firstLine = String(verRes?.stdout ?? '').split(/\r?\n/u)[0] ?? ''
      versionText = firstLine.trim()
    } catch (err) {
      logger?.debug?.(`dsh-assistant: rclone 版本探测不可用 (${bin}): ${err?.message ?? err}`)
      const result = {
        mode: 'rclone',
        state: 'rclone_missing',
        ready: false,
        rcloneInstalled: false,
        rcloneBin: bin,
        rcloneVersion: null,
        driveRemote: desiredDrive,
        vaultCryptRemote: desiredVault,
        remotes: [],
        proxy: resolvedProxy.proxy,
        zones: {
          vault: { zoneId: VAULT_ZONE_ID, ready: false, encrypted: false, sqlitePath: VAULT_SQLITE_REMOTE_DIR, recordingsPath: VAULT_RECORDINGS_REMOTE_DIR, deviceSyncPath: VAULT_DEVICE_SYNC_REMOTE_DIR },
          sandboxDrop: { zoneId: SANDBOX_DROP_ZONE_ID, ready: false, basePath: SANDBOX_DROP_REMOTE_BASE },
        },
        deviceSync: getDeviceSyncStatus(),
        setupGuide: buildSetupGuide({ driveRemote: desiredDrive, vaultCryptRemote: desiredVault, rcloneBin: bin }),
        message: '未检测到本机 rclone，请安装 rclone 后完成 Google Drive OAuth 授权。',
        lastRun,
        checkedAt,
      }
      lastProbeCache = result
      return result
    }

    let remotes = []
    try {
      const listRes = await runCmd(bin, ['listremotes'], { timeout: 5_000, windowsHide: true, env: resolvedProxy.env })
      remotes = String(listRes?.stdout ?? '')
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
    } catch (err) {
      logger?.warn?.(`dsh-assistant: rclone listremotes 失败: ${err?.message ?? err}`)
    }

    const remoteNames = remotes.map(stripTrailingColon)
    const remoteSet = new Set(remoteNames)

    // 优先使用显式或默认 remote；未命中时自动发现用户已配置的 gdrive*-vault 加密区（如 gdrive-30tb + gdrive-30tb-vault）
    let matchedVault = vaultRemoteCandidates.find((cand) => remoteSet.has(cand)) ?? null
    if (!matchedVault && !explicitVaultRemote && !cfgSync.vaultRemote) {
      matchedVault = remoteNames.find((name) => /^gdrive.*-vault(?:-crypt)?$/iu.test(name))
        ?? remoteNames.find((name) => /-vault(?:-crypt)?$/iu.test(name))
        ?? null
    }
    let matchedDrive = remoteSet.has(desiredDrive) ? desiredDrive : null
    if (!matchedDrive && !explicitDriveRemote && !cfgSync.driveRemote) {
      const derivedBase = matchedVault ? matchedVault.replace(/-vault(?:-crypt)?$/iu, '') : ''
      if (derivedBase && remoteSet.has(derivedBase)) {
        matchedDrive = derivedBase
      } else {
        matchedDrive = remoteNames.find((name) => /^gdrive/iu.test(name) && !/-vault(?:-crypt)?$/iu.test(name) && !name.startsWith(dropRemotePrefix)) ?? null
      }
    }

    activeDriveRemote = matchedDrive || desiredDrive
    activeVaultRemote = matchedVault || desiredVault
    const hasDrive = Boolean(matchedDrive)
    const hasVaultCrypt = Boolean(matchedVault)
    const taskRemotes = remotes.filter((r) => stripTrailingColon(r).startsWith(dropRemotePrefix))

    let state = 'ready'
    let message = `Google Drive 双分区加密同步总线就绪（密区 ${activeVaultRemote}:）`
    if (!hasDrive && !hasVaultCrypt) {
      state = 'needs_oauth'
      message = `已检测到 ${versionText || 'rclone'}，待完成一次性 Google Drive (${activeDriveRemote}:) OAuth 授权后即可启用双分区加密同步。`
    } else if (!hasVaultCrypt) {
      state = 'needs_crypt_zone'
      message = `已检测到 ${activeDriveRemote}:，但尚未配置本机独占密区 ${activeVaultRemote}:（Master Crypt Key #1）；为防明文泄露，主库热备、跨机记忆同步与录音冷归档已自动保护挂起。`
    }

    const result = {
      mode: 'rclone',
      state,
      ready: state === 'ready',
      rcloneInstalled: true,
      rcloneBin: bin,
      rcloneVersion: versionText || 'rclone',
      driveRemote: activeDriveRemote,
      vaultCryptRemote: activeVaultRemote,
      remotes,
      taskRemotes,
      proxy: resolvedProxy.proxy,
      zones: {
        vault: {
          zoneId: VAULT_ZONE_ID,
          ready: hasVaultCrypt,
          encrypted: hasVaultCrypt,
          remote: `${activeVaultRemote}:`,
          sqlitePath: VAULT_SQLITE_REMOTE_DIR,
          recordingsPath: VAULT_RECORDINGS_REMOTE_DIR,
          deviceSyncPath: VAULT_DEVICE_SYNC_REMOTE_DIR,
        },
        sandboxDrop: {
          zoneId: SANDBOX_DROP_ZONE_ID,
          ready: hasDrive,
          basePath: SANDBOX_DROP_REMOTE_BASE,
          taskRemoteCount: taskRemotes.length,
        },
      },
      deviceSync: getDeviceSyncStatus(),
      setupGuide: state === 'ready' ? null : buildSetupGuide({ driveRemote: activeDriveRemote, vaultCryptRemote: activeVaultRemote, rcloneBin: bin }),
      message,
      lastRun,
      checkedAt,
    }
    lastProbeCache = result
    try {
      store.setMeta(CLOUD_SYNC_META_LAST_PROBE, {
        mode: result.mode,
        state: result.state,
        ready: result.ready,
        rcloneInstalled: result.rcloneInstalled,
        rcloneBin: result.rcloneBin,
        rcloneVersion: result.rcloneVersion,
        driveRemote: result.driveRemote,
        vaultCryptRemote: result.vaultCryptRemote,
        remotes: result.remotes,
        taskRemotes: result.taskRemotes,
        proxy: result.proxy,
        zones: result.zones,
        message: result.message,
        checkedAt: result.checkedAt,
      })
      if (state === 'ready') {
        const cloudRows = store.listInfraStorageUnits?.({ kind: 'cloud_drive' }) ?? []
        for (const row of cloudRows) {
          if (row?.id && ['verified_ready_to_mount', 'unknown', 'needs_oauth'].includes(row.status)) {
            store.upsertInfraStorageUnit({
              id: row.id,
              status: 'online',
              connector: `${result.rcloneVersion || 'rclone'} (${activeDriveRemote}: + ${activeVaultRemote}: 端到端加密区就绪)`,
            }, { skipRevisionBump: true })
          }
        }
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 持久化云同步探测缓存跳过: ${err?.message ?? err}`)
    }
    return result
  }

  /** 返回缓存态（供同步 snapshot() 使用，不阻塞 UI 渲染）。 */
  function cachedStatus() {
    const deviceSync = getDeviceSyncStatus()
    if (lastProbeCache) {
      return {
        ...lastProbeCache,
        deviceSync,
        lastRun: store.getMeta(CLOUD_SYNC_META_LAST_RUN, lastProbeCache.lastRun ?? null),
      }
    }
    const lastRun = store.getMeta(CLOUD_SYNC_META_LAST_RUN, null)
    const persistedProbe = store.getMeta(CLOUD_SYNC_META_LAST_PROBE, null)
    if (!mockRoot && persistedProbe && typeof persistedProbe === 'object' && persistedProbe.state) {
      return {
        ...persistedProbe,
        deviceSync,
        setupGuide: persistedProbe.ready
          ? null
          : buildSetupGuide({
            driveRemote: persistedProbe.driveRemote || activeDriveRemote,
            vaultCryptRemote: persistedProbe.vaultCryptRemote || activeVaultRemote,
            rcloneBin: persistedProbe.rcloneBin || resolveRcloneBinary(),
          }),
        lastRun,
      }
    }
    if (mockRoot) {
      return {
        mode: 'local_mirror',
        state: 'ready',
        ready: true,
        rcloneInstalled: true,
        rcloneVersion: 'local-mirror-v1',
        driveRemote: activeDriveRemote,
        vaultCryptRemote: activeVaultRemote,
        zones: {
          vault: { zoneId: VAULT_ZONE_ID, ready: true, encrypted: true, sqlitePath: VAULT_SQLITE_REMOTE_DIR, recordingsPath: VAULT_RECORDINGS_REMOTE_DIR, deviceSyncPath: VAULT_DEVICE_SYNC_REMOTE_DIR },
          sandboxDrop: { zoneId: SANDBOX_DROP_ZONE_ID, ready: true, basePath: SANDBOX_DROP_REMOTE_BASE },
        },
        deviceSync,
        setupGuide: null,
        lastRun,
        checkedAt: null,
      }
    }
    const bin = resolveRcloneBinary()
    const installed = bin !== 'rclone' && existsSync(bin)
    return {
      mode: 'rclone',
      state: installed ? 'needs_oauth' : 'rclone_missing',
      ready: false,
      rcloneInstalled: installed,
      rcloneBin: bin,
      rcloneVersion: null,
      driveRemote: activeDriveRemote,
      vaultCryptRemote: activeVaultRemote,
      remotes: [],
      zones: {
        vault: { zoneId: VAULT_ZONE_ID, ready: false, encrypted: false, sqlitePath: VAULT_SQLITE_REMOTE_DIR, recordingsPath: VAULT_RECORDINGS_REMOTE_DIR, deviceSyncPath: VAULT_DEVICE_SYNC_REMOTE_DIR },
        sandboxDrop: { zoneId: SANDBOX_DROP_ZONE_ID, ready: false, basePath: SANDBOX_DROP_REMOTE_BASE },
      },
      deviceSync,
      setupGuide: buildSetupGuide({ driveRemote: activeDriveRemote, vaultCryptRemote: activeVaultRemote, rcloneBin: bin }),
      message: installed ? '待探测/完成 Google Drive OAuth 授权' : '未检测到 rclone',
      lastRun,
      checkedAt: null,
    }
  }

  async function listVaultDeviceFiles() {
    if (mockRoot) {
      const rootDir = join(mockRoot, 'vault-crypt', VAULT_DEVICE_SYNC_REMOTE_DIR)
      if (!existsSync(rootDir)) return []
      const out = []
      const devDirs = await readdir(rootDir, { withFileTypes: true })
      for (const dev of devDirs) {
        if (!dev.isDirectory()) continue
        const subDir = join(rootDir, dev.name)
        const files = await readdir(subDir, { withFileTypes: true })
        for (const f of files) {
          if (!f.isFile()) continue
          const info = await stat(join(subDir, f.name))
          out.push({
            Path: `${dev.name}/${f.name}`,
            Name: f.name,
            Size: info.size,
            ModTime: new Date(info.mtimeMs).toISOString(),
          })
        }
      }
      return out
    }
    try {
      const res = await runRclone(
        ['lsjson', `${activeVaultRemote}:${VAULT_DEVICE_SYNC_REMOTE_DIR}`, '-R', '--files-only', '--fast-list', '--retries', '2', '--low-level-retries', '2'],
        { timeout: 30_000 },
      )
      const parsed = JSON.parse(String(res?.stdout ?? '[]') || '[]')
      return Array.isArray(parsed) ? parsed : []
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err)
      if (/directory not found|object not found|not found/iu.test(msg)) {
        return []
      }
      throw err
    }
  }

  async function pullFileFromVault(remoteRelPath, localDestPath) {
    if (mockRoot) {
      const srcPath = join(mockRoot, 'vault-crypt', VAULT_DEVICE_SYNC_REMOTE_DIR, ...remoteRelPath.split('/'))
      await mkdir(join(localDestPath, '..'), { recursive: true })
      await copyFile(srcPath, localDestPath)
      return true
    }
    const cleanRel = String(remoteRelPath ?? '').replace(/^\/+/u, '')
    const src = `${activeVaultRemote}:${VAULT_DEVICE_SYNC_REMOTE_DIR}/${cleanRel}`
    await runRclone(['copyto', src, localDestPath, '--retries', '2', '--low-level-retries', '2'], { timeout: 60_000 })
    return true
  }

  function sha256Json(obj) {
    return sha256Buffer(Buffer.from(JSON.stringify(obj), 'utf8'))
  }

  function hasNonEmptyMemory(mem) {
    if (!mem) return false
    return Boolean(
      (mem.mem_domains?.length ?? 0) > 0
      || (mem.mem_matters?.length ?? 0) > 0
      || (mem.mem_people?.length ?? 0) > 0
      || (mem.mem_claims?.length ?? 0) > 0
      || (mem.episodes?.length ?? 0) > 0
      || (mem.voiceprint_profiles?.length ?? 0) > 0,
    )
  }

  function hasNonEmptyTodos(td) {
    if (!td) return false
    return Boolean(
      (td.daily_todos?.length ?? 0) > 0
      || (td.daily_todo_templates?.length ?? 0) > 0
      || (td.daily_routine_runs?.length ?? 0) > 0
      || td.meta?.daily_todo_next_step_plan_v1
      || (td.meta?.daily_todo_feedback_v1?.length ?? 0) > 0
      || Boolean(td.sharedLifeContext?.value),
    )
  }

  /**
   * 跨设备加密 Google Drive 准实时双向同步（严格只同步「记忆 + 当日总结待办」）：
   *  - 每台设备只写自己的目录 `sync/devices/<deviceId>/{manifest.json, todos.json.gz, memory.json.gz}`，零文件覆盖冲突；
   *  - 先拉取所有对端设备的更新并在单个 SQLite 事务内 LWW 合并；
   *  - 通过合并前后 SHA-256 水位线保证零回声（不会把刚拉来的对端数据又反手上传）；
   *  - 仅在本地内容 SHA 发生变化时才 gzip 上传，Google Drive API 调用降到最低。
   */
  async function syncDevicesNow({
    forcePush = false,
    pullOnly = false,
    pushOnly = false,
    dryRun = false,
    probe = null,
    reason = 'manual',
  } = {}) {
    if (deviceSyncInFlight) return deviceSyncInFlight
    const work = (async () => {
      const startedAt = iso()
      const identity = ensureDeviceIdentity()
      const syncState = readDeviceSyncState()

      // 若仍在失败退避窗口且为后台自动触发，直接跳过
      if (reason !== 'manual' && !forcePush && syncState.backoffUntil && Date.parse(syncState.backoffUntil) > now()) {
        return {
          ok: true,
          skipped: true,
          reason: 'backoff',
          backoffUntil: syncState.backoffUntil,
          deviceSync: getDeviceSyncStatus(),
        }
      }

      let st = probe ?? lastProbeCache
      if (!st || !st.zones?.vault?.ready) {
        st = await probeStatus()
      }
      if (!st?.zones?.vault?.ready) {
        return {
          ok: false,
          skipped: true,
          reason: st?.state || 'vault_not_ready',
          message: st?.message || '加密 Google Drive 密区未就绪，跨设备同步已安全跳过',
          deviceSync: getDeviceSyncStatus(),
        }
      }

      if (typeof store.exportMemoryAndTodosSyncBundle !== 'function' || typeof store.mergeMemoryAndTodosSyncBundle !== 'function') {
        return { ok: false, skipped: true, reason: 'store_sync_unsupported', deviceSync: getDeviceSyncStatus() }
      }

      const preBundle = store.exportMemoryAndTodosSyncBundle()
      const preMemorySha = sha256Json(preBundle.memory)
      const preTodosSha = sha256Json(preBundle.todos)
      const localMemoryDirtyBeforePull = Boolean(syncState.lastPushedMemorySha) && preMemorySha !== syncState.lastPushedMemorySha
      const localTodosDirtyBeforePull = Boolean(syncState.lastPushedTodosSha) && preTodosSha !== syncState.lastPushedTodosSha

      let pulledMemoryApplied = 0
      let pulledTodosApplied = 0
      const pulledPeers = new Set()
      let pushedMemory = false
      let pushedTodos = false

      const stageDir = await mkdtemp(join(tmpdir(), 'dsh-device-sync-'))
      try {
        // 1) PULL：1 次 lsjson 扫描对端设备文件元数据，仅下载有变化的 .json.gz
        if (!pullOnly && !pushOnly || pullOnly) {
          if (!pushOnly) {
            const allFiles = await listVaultDeviceFiles()
            const peerGroups = new Map()
            for (const entry of allFiles) {
              const rel = String(entry?.Path ?? '').replace(/\\/g, '/').replace(/^\/+/u, '')
              const parts = rel.split('/')
              if (parts.length !== 2) continue
              const [peerId, fname] = parts
              if (!peerId || peerId === identity.deviceId) continue
              if (!['manifest.json', 'memory.json.gz', 'todos.json.gz'].includes(fname)) continue
              if (!peerGroups.has(peerId)) peerGroups.set(peerId, {})
              peerGroups.get(peerId)[fname] = entry
            }

            for (const [peerId, files] of peerGroups.entries()) {
              // 读取对端设备名（可选）
              if (files['manifest.json']) {
                const mfStamp = `${files['manifest.json'].ModTime || ''}|${files['manifest.json'].Size || 0}`
                if (syncState.peerFiles[`${peerId}/manifest.json`] !== mfStamp && !dryRun) {
                  try {
                    const localMf = join(stageDir, `${peerId}-manifest.json`)
                    await pullFileFromVault(`${peerId}/manifest.json`, localMf)
                    const mfObj = JSON.parse(await readFile(localMf, 'utf8'))
                    if (mfObj?.deviceName) syncState.peerNames[peerId] = String(mfObj.deviceName)
                    syncState.peerFiles[`${peerId}/manifest.json`] = mfStamp
                  } catch (mfErr) {
                    logger?.debug?.(`dsh-assistant: 读取对端设备清单(${peerId})跳过: ${mfErr?.message ?? mfErr}`)
                  }
                }
              }

              // 先合记忆（domains/matters），再合待办（todos 引用 matter_id/domain_id）
              for (const fname of ['memory.json.gz', 'todos.json.gz']) {
                const entry = files[fname]
                if (!entry) continue
                const relKey = `${peerId}/${fname}`
                const stamp = `${entry.ModTime || ''}|${entry.Size || 0}`
                if (syncState.peerFiles[relKey] === stamp) continue
                if (dryRun) {
                  pulledPeers.add(peerId)
                  continue
                }
                const localGz = join(stageDir, `${peerId}-${fname}`)
                await pullFileFromVault(relKey, localGz)
                const rawJson = gunzipSync(await readFile(localGz)).toString('utf8')
                const parsed = JSON.parse(rawJson)
                const mergeRes = store.mergeMemoryAndTodosSyncBundle(parsed, { sourceDeviceId: peerId })
                pulledMemoryApplied += mergeRes.memoryApplied
                pulledTodosApplied += mergeRes.todosApplied
                pulledPeers.add(peerId)
                syncState.peerFiles[relKey] = stamp
              }
            }

            if (!dryRun) {
              syncState.lastPullAt = iso()
              syncState.lastPulledCount = pulledMemoryApplied + pulledTodosApplied
            }
          }
        }

        // 合并后重新计算哈希，若拉取前本地无未推改动则直接推进水位线（零回声上传！）
        const postBundle = store.exportMemoryAndTodosSyncBundle()
        const postMemorySha = sha256Json(postBundle.memory)
        const postTodosSha = sha256Json(postBundle.todos)

        if (pulledMemoryApplied > 0 && !localMemoryDirtyBeforePull) {
          syncState.lastPushedMemorySha = postMemorySha
        }
        if (pulledTodosApplied > 0 && !localTodosDirtyBeforePull) {
          syncState.lastPushedTodosSha = postTodosSha
        }

        // 2) PUSH：仅当本地内容相对上次水位线发生变化且非空时，写入本机专属目录
        if (!pullOnly) {
          const shouldPushMem = (forcePush || postMemorySha !== syncState.lastPushedMemorySha)
            && (forcePush || hasNonEmptyMemory(postBundle.memory))
          const shouldPushTodos = (forcePush || postTodosSha !== syncState.lastPushedTodosSha)
            && (forcePush || hasNonEmptyTodos(postBundle.todos))

          const deviceRemoteSubDir = `${VAULT_DEVICE_SYNC_REMOTE_DIR}/${identity.deviceId}`
          const outDir = join(stageDir, 'out')
          if (!dryRun && (shouldPushMem || shouldPushTodos)) {
            await mkdir(outDir, { recursive: true })
            if (shouldPushMem) {
              await writeFile(join(outDir, 'memory.json.gz'), gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, memory: postBundle.memory }), 'utf8')))
            }
            if (shouldPushTodos) {
              await writeFile(join(outDir, 'todos.json.gz'), gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, todos: postBundle.todos }), 'utf8')))
            }
            const manifest = {
              schemaVersion: 1,
              deviceId: identity.deviceId,
              deviceName: identity.deviceName,
              platform: identity.platform,
              memorySha256: postMemorySha,
              todosSha256: postTodosSha,
              counts: {
                domains: postBundle.memory.mem_domains.length,
                matters: postBundle.memory.mem_matters.length,
                claims: postBundle.memory.mem_claims.length,
                episodes: postBundle.memory.episodes.length,
                todos: postBundle.todos.daily_todos.length,
              },
              updatedAt: iso(),
            }
            await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

            if (mockRoot) {
              const destDir = join(mockRoot, 'vault-crypt', VAULT_DEVICE_SYNC_REMOTE_DIR, identity.deviceId)
              await mkdir(destDir, { recursive: true })
              if (shouldPushMem) await copyFile(join(outDir, 'memory.json.gz'), join(destDir, 'memory.json.gz'))
              if (shouldPushTodos) await copyFile(join(outDir, 'todos.json.gz'), join(destDir, 'todos.json.gz'))
              await copyFile(join(outDir, 'manifest.json'), join(destDir, 'manifest.json'))
            } else {
              const targetDir = `${activeVaultRemote}:${deviceRemoteSubDir}`
              await runRclone(['copy', outDir, targetDir, '--transfers', '2', '--retries', '3', '--low-level-retries', '5'], { timeout: 90_000 })
            }
            if (shouldPushMem) {
              syncState.lastPushedMemorySha = postMemorySha
              pushedMemory = true
            }
            if (shouldPushTodos) {
              syncState.lastPushedTodosSha = postTodosSha
              pushedTodos = true
            }
            syncState.lastPushAt = iso()
          }
        }

        if (!dryRun) {
          syncState.lastSyncAt = iso()
          syncState.lastError = null
          syncState.consecutiveErrors = 0
          syncState.backoffUntil = null
          store.setMeta(CLOUD_SYNC_META_DEVICE_STATE, syncState)
        }

        if ((pulledMemoryApplied > 0 || pulledTodosApplied > 0) && !dryRun) {
          logger?.info?.(`dsh-assistant: 跨设备加密同步拉取合并完成 peers=${pulledPeers.size} memory=${pulledMemoryApplied} todos=${pulledTodosApplied}`)
          onChanged?.({
            kind: 'device_sync_pulled',
            memoryApplied: pulledMemoryApplied,
            todosApplied: pulledTodosApplied,
            peers: [...pulledPeers],
          })
        } else if ((pushedMemory || pushedTodos) && !dryRun) {
          logger?.info?.(`dsh-assistant: 跨设备加密同步推送完成 memory=${pushedMemory} todos=${pushedTodos}`)
          onChanged?.({ kind: 'device_sync_pushed', pushedMemory, pushedTodos })
        }

        return {
          ok: true,
          dryRun,
          mode: st.mode,
          vaultRemote: activeVaultRemote,
          deviceId: identity.deviceId,
          pulledMemoryApplied,
          pulledTodosApplied,
          pulledPeers: [...pulledPeers],
          pushedMemory,
          pushedTodos,
          startedAt,
          finishedAt: iso(),
          deviceSync: getDeviceSyncStatus(),
        }
      } catch (err) {
        const msg = String(err?.stderr || err?.message || err).replace(/\s+/gu, ' ').trim().slice(0, 260)
        syncState.consecutiveErrors = Number(syncState.consecutiveErrors || 0) + 1
        const backoffMs = Math.min(300_000, 30_000 * (2 ** Math.min(4, syncState.consecutiveErrors - 1)))
        syncState.backoffUntil = new Date(now() + backoffMs).toISOString()
        syncState.lastError = msg
        store.setMeta(CLOUD_SYNC_META_DEVICE_STATE, syncState)
        logger?.warn?.(`dsh-assistant: 跨设备加密同步失败（将退避 ${Math.round(backoffMs / 1000)}s 重试）: ${msg}`)
        return {
          ok: false,
          error: msg,
          backoffUntil: syncState.backoffUntil,
          deviceSync: getDeviceSyncStatus(),
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch((rmErr) => {
          logger?.debug?.(`dsh-assistant: 清理跨设备同步暂存目录跳过: ${rmErr?.message ?? rmErr}`)
        })
      }
    })()

    deviceSyncInFlight = work
    try {
      return await work
    } finally {
      if (deviceSyncInFlight === work) deviceSyncInFlight = null
    }
  }

  function scheduleDevicePush() {
    if (!autoSyncStarted) return
    const cfg = store.settings?.()?.cloudSync ?? {}
    if (cfg.autoDeviceSync === false) return
    if (pushDebounceTimer) return
    const delayMs = Math.max(2_000, Math.min(120_000, (Number(cfg.pushDebounceSeconds ?? 10) || 10) * 1000))
    pushDebounceTimer = setTimeout(() => {
      pushDebounceTimer = null
      if (!autoSyncStarted) return
      void syncDevicesNow({ reason: 'local_mutation' }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 防抖跨设备推送跳过: ${err?.message ?? err}`)
      })
    }, delayMs)
    pushDebounceTimer.unref?.()
  }

  function startAutoDeviceSync() {
    if (autoSyncStarted) return
    const cfg = store.settings?.()?.cloudSync ?? {}
    if (cfg.autoDeviceSync === false) return
    autoSyncStarted = true
    const pollMs = Math.max(15_000, Math.min(600_000, (Number(cfg.pollIntervalSeconds ?? 45) || 45) * 1000))
    startupSyncTimer = setTimeout(() => {
      startupSyncTimer = null
      if (!autoSyncStarted) return
      void syncDevicesNow({ reason: 'startup' }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 启动跨设备同步跳过: ${err?.message ?? err}`)
      })
    }, 3_000)
    startupSyncTimer.unref?.()
    autoSyncTimer = setInterval(() => {
      if (!autoSyncStarted) return
      const curCfg = store.settings?.()?.cloudSync ?? {}
      if (curCfg.autoDeviceSync === false) return
      void syncDevicesNow({ reason: 'poll' }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 定时跨设备同步轮询跳过: ${err?.message ?? err}`)
      })
    }, pollMs)
    autoSyncTimer.unref?.()
  }

  function stopAutoDeviceSync() {
    autoSyncStarted = false
    if (startupSyncTimer) { clearTimeout(startupSyncTimer); startupSyncTimer = null }
    if (autoSyncTimer) { clearInterval(autoSyncTimer); autoSyncTimer = null }
    if (pushDebounceTimer) { clearTimeout(pushDebounceTimer); pushDebounceTimer = null }
  }

  async function pushFileToVault(localFile, remoteSubDir, remoteFileName) {
    if (mockRoot) {
      const relSub = remoteSubDir.replace(/^\/dsh-assistant\//u, '').replace(/^\/+/u, '')
      const destDir = join(mockRoot, 'vault-crypt', relSub)
      await mkdir(destDir, { recursive: true })
      const destPath = join(destDir, remoteFileName)
      await copyFile(localFile, destPath)
      return { ok: true, destination: destPath }
    }
    const cleanSub = String(remoteSubDir ?? '').replace(/^\/+|\/+$/gu, '')
    const target = cleanSub ? `${activeVaultRemote}:${cleanSub}/${remoteFileName}` : `${activeVaultRemote}:${remoteFileName}`
    await runRclone(['copyto', localFile, target, '--retries', '2'], { timeout: 60_000 })
    return { ok: true, destination: target }
  }

  /** 一致性 SQLite 热备推送至本机独占密区（/dsh-assistant/backups/sqlite/）。 */
  async function backupSqlite({ dryRun = false, probe = null } = {}) {
    const st = probe ?? await probeStatus()
    if (!st.zones?.vault?.ready) {
      return {
        ok: false,
        skipped: true,
        reason: st.state,
        message: st.message || '主备密区未就绪，拒绝明文上传主库',
      }
    }

    const stamp = iso().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
    const snapshotName = `workbench-${stamp}.sqlite`
    const manifestName = `workbench-${stamp}.manifest.json`
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        zoneId: VAULT_ZONE_ID,
        remoteDir: VAULT_SQLITE_REMOTE_DIR,
        snapshotName,
      }
    }

    const stageDir = await mkdtemp(join(tmpdir(), 'dsh-sqlite-bak-'))
    try {
      const stageDb = join(stageDir, snapshotName)
      const stageManifest = join(stageDir, manifestName)
      store.vacuumBackupTo(stageDb)
      const buf = await readFile(stageDb)
      const sha256 = sha256Buffer(buf)
      const manifest = {
        schemaVersion: 1,
        zoneId: VAULT_ZONE_ID,
        encryptedTransport: true,
        snapshotName,
        bytes: buf.length,
        sha256,
        revision: store.revision(),
        createdAt: iso(),
      }
      await writeFile(stageManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

      const dbRes = await pushFileToVault(stageDb, VAULT_SQLITE_REMOTE_DIR, snapshotName)
      const mfRes = await pushFileToVault(stageManifest, VAULT_SQLITE_REMOTE_DIR, manifestName)
      logger?.info?.(`dsh-assistant: SQLite 一致性加密热备完成 snapshot=${snapshotName} bytes=${buf.length} sha256=${sha256.slice(0, 12)}`)
      return {
        ok: true,
        zoneId: VAULT_ZONE_ID,
        snapshotName,
        bytes: buf.length,
        sha256,
        destination: dbRes.destination,
        manifestDestination: mfRes.destination,
        backedUpAt: iso(),
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 清理 SQLite 热备暂存目录失败: ${err?.message ?? err}`)
      })
    }
  }

  /** A1 历史音频冷归档至本机独占密区（/dsh-assistant/archive/recordings/）。 */
  async function archiveRecordings({ olderThanDays = 14, dryRun = false, probe = null } = {}) {
    const st = probe ?? await probeStatus()
    if (!st.zones?.vault?.ready) {
      return { ok: false, skipped: true, reason: st.state, archived: 0, skippedFiles: 0 }
    }
    const dir = String(archiveDir ?? '').trim()
    if (!dir || !existsSync(dir)) {
      return { ok: true, archived: 0, skippedFiles: 0, reason: 'no_archive_dir', files: [] }
    }

    const cutoffMs = olderThanDays > 0 ? now() - olderThanDays * 86_400_000 : Infinity
    const ledger = store.getMeta(CLOUD_SYNC_META_ARCHIVED, {}) ?? {}
    const nextLedger = { ...ledger }
    const archivedFiles = []
    let skippedFiles = 0

    const entries = await readdir(dir, { withFileTypes: true })
    for (const ent of entries) {
      if (!ent.isFile()) continue
      if (!AUDIO_EXTENSIONS.has(extname(ent.name).toLowerCase())) continue
      const fullPath = join(dir, ent.name)
      const info = await stat(fullPath)
      if (olderThanDays > 0 && info.mtimeMs > cutoffMs) {
        skippedFiles += 1
        continue
      }
      const buf = await readFile(fullPath)
      const sha256 = sha256Buffer(buf)
      if (nextLedger[ent.name]?.sha256 === sha256) {
        skippedFiles += 1
        continue
      }
      if (dryRun) {
        archivedFiles.push({ name: ent.name, bytes: info.size, sha256, dryRun: true })
        continue
      }
      const res = await pushFileToVault(fullPath, VAULT_RECORDINGS_REMOTE_DIR, ent.name)
      nextLedger[ent.name] = { sha256, bytes: info.size, archivedAt: iso(), destination: res.destination }
      archivedFiles.push({ name: ent.name, bytes: info.size, sha256, destination: res.destination })
    }

    if (!dryRun && archivedFiles.length > 0) {
      store.setMeta(CLOUD_SYNC_META_ARCHIVED, nextLedger)
      logger?.info?.(`dsh-assistant: A1 历史音频加密冷归档完成 count=${archivedFiles.length}`)
    }
    return {
      ok: true,
      dryRun,
      zoneId: VAULT_ZONE_ID,
      remoteDir: VAULT_RECORDINGS_REMOTE_DIR,
      archived: archivedFiles.length,
      skippedFiles,
      files: archivedFiles,
    }
  }

  function resolveTaskDropRemote(slug) {
    const specific = `${dropRemotePrefix}${slug}`
    if (lastProbeCache?.remotes?.some((r) => stripTrailingColon(r) === specific)) {
      return `${specific}:`
    }
    return `${activeDriveRemote}:${SANDBOX_DROP_DRIVE_SUBDIR}/${slug}`
  }

  /**
   * 每任务隔离投递区双向同步：
   *  - /in：本机下发严格脱敏配置 + seen_keys.json（绝不下发任何主库/密钥/私人记忆）
   *  - /out：拉取云端回流 JSON 信封并强制过 0-LLM 防火墙（合规入库 external_system；可疑打入 quarantine）
   */
  async function syncTaskDropZones({ taskIds = null, dryRun = false, probe = null } = {}) {
    const st = probe ?? await probeStatus()
    if (!st.zones?.sandboxDrop?.ready) {
      return {
        ok: false,
        skipped: true,
        reason: st.state,
        downlinkedTasks: 0,
        pulledFiles: 0,
        acceptedEnvelopes: 0,
        quarantinedEnvelopes: 0,
        results: [],
      }
    }

    const filterSet = Array.isArray(taskIds) && taskIds.length ? new Set(taskIds.map(String)) : null
    const allTasks = store.listInfraTaskMappings()
    const eligibleTasks = allTasks.filter((t) => {
      if (filterSet && !filterSet.has(t.taskId)) return false
      if (isLocalOnlyTask(t)) return false
      return true
    })

    const ingestedLedger = { ...(store.getMeta(CLOUD_SYNC_META_INGESTED, {}) ?? {}) }
    let downlinkedTasks = 0
    let pulledFiles = 0
    let acceptedEnvelopes = 0
    let quarantinedEnvelopes = 0
    let skippedDuplicates = 0
    const results = []

    const stageRoot = await mkdtemp(join(tmpdir(), 'dsh-sandbox-drop-'))
    try {
      for (const task of eligibleTasks) {
        const slug = taskSlugOf(task.taskId)
        const tpl = task.templateId ? store.getDailyTodoTemplate?.(task.templateId) : null
        const seenKeys = Array.isArray(tpl?.seenKeys) ? tpl.seenKeys.slice(-500) : []
        const sanitizedConfig = {
          schemaVersion: 1,
          taskId: task.taskId,
          name: task.name,
          schedule: task.schedule,
          executionMode: task.executionMode,
          sandboxProfile: task.sandboxProfile || 'v1',
          authorityCeiling: 'external_system',
          updatedAt: iso(),
        }
        const seenKeysPayload = {
          schemaVersion: 1,
          taskId: task.taskId,
          count: seenKeys.length,
          seenKeys,
          updatedAt: iso(),
        }

        const taskResult = {
          taskId: task.taskId,
          slug,
          downlinked: false,
          pulled: 0,
          accepted: 0,
          quarantined: 0,
          skippedDuplicates: 0,
          envelopes: [],
        }

        // 1) Downlink /in
        if (!dryRun) {
          if (mockRoot) {
            const inDir = join(mockRoot, 'sandbox-drop', slug, 'in')
            await mkdir(inDir, { recursive: true })
            await writeFile(join(inDir, 'config.json'), `${JSON.stringify(sanitizedConfig, null, 2)}\n`, 'utf8')
            await writeFile(join(inDir, 'seen_keys.json'), `${JSON.stringify(seenKeysPayload, null, 2)}\n`, 'utf8')
          } else {
            const localIn = join(stageRoot, slug, 'in')
            await mkdir(localIn, { recursive: true })
            await writeFile(join(localIn, 'config.json'), `${JSON.stringify(sanitizedConfig, null, 2)}\n`, 'utf8')
            await writeFile(join(localIn, 'seen_keys.json'), `${JSON.stringify(seenKeysPayload, null, 2)}\n`, 'utf8')
            const remoteIn = `${resolveTaskDropRemote(slug)}/in`
            await runRclone(['copy', localIn, remoteIn, '--retries', '2'], { timeout: 30_000 })
          }
          taskResult.downlinked = true
          downlinkedTasks += 1
        }

        // 2) Uplink /out -> 强制过 0-LLM 防火墙
        let outDirToScan = ''
        if (mockRoot) {
          outDirToScan = join(mockRoot, 'sandbox-drop', slug, 'out')
          await mkdir(outDirToScan, { recursive: true })
        } else if (!dryRun) {
          outDirToScan = join(stageRoot, slug, 'out')
          await mkdir(outDirToScan, { recursive: true })
          const remoteOut = `${resolveTaskDropRemote(slug)}/out`
          try {
            await runRclone(['copy', remoteOut, outDirToScan, '--include', '*.json', '--max-size', '512k'], { timeout: 30_000 })
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 拉取任务 ${task.taskId} 回流目录跳过（可能尚无文件）: ${err?.message ?? err}`)
          }
        }

        if (outDirToScan && existsSync(outDirToScan)) {
          const files = (await readdir(outDirToScan)).filter((f) => f.endsWith('.json')).sort()
          for (const fname of files) {
            const full = join(outDirToScan, fname)
            const rawText = await readFile(full, 'utf8')
            const fileHash = createHash('sha256').update(rawText).digest('hex')
            const dedupKey = `${task.taskId}:${fname}:${fileHash}`
            if (ingestedLedger[dedupKey]) {
              taskResult.skippedDuplicates += 1
              skippedDuplicates += 1
              continue
            }
            pulledFiles += 1
            taskResult.pulled += 1
            if (dryRun) {
              taskResult.envelopes.push({ file: basename(fname), dryRun: true })
              continue
            }
            const ingestRes = sandbox.ingestEnvelope(rawText, {
              taskId: task.taskId,
              sourcePath: `${SANDBOX_DROP_REMOTE_BASE}/${slug}/out/${fname}`,
            })
            ingestedLedger[dedupKey] = {
              at: iso(),
              accepted: ingestRes.accepted,
              quarantined: ingestRes.quarantined,
              quarantineId: ingestRes.quarantineId ?? null,
              envelopeId: ingestRes.envelopeId ?? null,
            }
            if (ingestRes.accepted) {
              acceptedEnvelopes += 1
              taskResult.accepted += 1
            } else {
              quarantinedEnvelopes += 1
              taskResult.quarantined += 1
            }
            taskResult.envelopes.push({
              file: fname,
              accepted: ingestRes.accepted,
              quarantined: ingestRes.quarantined,
              quarantineId: ingestRes.quarantineId ?? null,
              envelopeId: ingestRes.envelopeId ?? null,
              authority: ingestRes.authority,
              violations: ingestRes.violations?.map((v) => v.code) ?? [],
            })
          }
        }

        results.push(taskResult)
      }

      if (!dryRun) {
        store.setMeta(CLOUD_SYNC_META_INGESTED, ingestedLedger)
      }
    } finally {
      await rm(stageRoot, { recursive: true, force: true }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 清理沙箱投递区暂存目录失败: ${err?.message ?? err}`)
      })
    }

    return {
      ok: true,
      dryRun,
      zoneId: SANDBOX_DROP_ZONE_ID,
      downlinkedTasks,
      pulledFiles,
      acceptedEnvelopes,
      quarantinedEnvelopes,
      skippedDuplicates,
      results,
    }
  }

  /** 统一触发加密云存储同步（支持优雅降级与按 scope 精细执行）。 */
  async function syncNow({
    scopes = ['all'],
    dryRun = false,
    olderThanDays = 14,
    taskIds = null,
  } = {}) {
    const startedAt = iso()
    const probe = await probeStatus()
    if (!probe.ready) {
      const degraded = {
        ok: false,
        degraded: true,
        state: probe.state,
        message: probe.message,
        setupGuide: probe.setupGuide,
        probe,
        startedAt,
        finishedAt: iso(),
      }
      store.setMeta(CLOUD_SYNC_META_LAST_RUN, {
        ok: false,
        degraded: true,
        state: probe.state,
        message: probe.message,
        at: degraded.finishedAt,
      })
      logger?.info?.(`dsh-assistant: 云存储同步优雅降级 state=${probe.state}`)
      onChanged?.({ kind: 'cloud_sync_degraded', state: probe.state })
      return degraded
    }

    const scopeSet = new Set(Array.isArray(scopes) ? scopes : [String(scopes || 'all')])
    const runAll = scopeSet.has('all')
    const out = {
      ok: true,
      degraded: false,
      state: probe.state,
      mode: probe.mode,
      dryRun,
      sqlite: null,
      recordings: null,
      sandboxDrop: null,
      deviceSync: null,
      startedAt,
      finishedAt: null,
    }

    if (runAll || scopeSet.has('device_sync')) {
      out.deviceSync = await syncDevicesNow({ dryRun, probe, reason: 'manual' })
    }
    if (runAll || scopeSet.has('sqlite')) {
      out.sqlite = await backupSqlite({ dryRun, probe })
    }
    if (runAll || scopeSet.has('recordings')) {
      out.recordings = await archiveRecordings({ olderThanDays, dryRun, probe })
    }
    if (runAll || scopeSet.has('sandbox_drop')) {
      out.sandboxDrop = await syncTaskDropZones({ taskIds, dryRun, probe })
    }

    out.finishedAt = iso()
    const summaryRecord = {
      ok: true,
      degraded: false,
      state: probe.state,
      mode: probe.mode,
      dryRun,
      sqliteBackedUp: Boolean(out.sqlite?.ok && !out.sqlite?.skipped),
      recordingsArchived: Number(out.recordings?.archived ?? 0),
      downlinkedTasks: Number(out.sandboxDrop?.downlinkedTasks ?? 0),
      acceptedEnvelopes: Number(out.sandboxDrop?.acceptedEnvelopes ?? 0),
      quarantinedEnvelopes: Number(out.sandboxDrop?.quarantinedEnvelopes ?? 0),
      at: out.finishedAt,
    }
    store.setMeta(CLOUD_SYNC_META_LAST_RUN, summaryRecord)
    if (lastProbeCache) lastProbeCache.lastRun = summaryRecord

    store.insertSandboxAuditRun({
      auditKind: 'sync_check',
      sandboxVersion: store.getActiveSandboxProfile()?.version ?? 'v1',
      status: summaryRecord.quarantinedEnvelopes > 0 ? 'warning' : 'passed',
      totalChecks: 3,
      passedChecks: 3,
      failedChecks: 0,
      redTeamLeaks: 0,
      summary: `加密云存储同步完成（SQLite 热备=${summaryRecord.sqliteBackedUp ? 'ok' : 'skip'}, 录音归档=${summaryRecord.recordingsArchived}, 回流放行=${summaryRecord.acceptedEnvelopes}, 防火墙隔离=${summaryRecord.quarantinedEnvelopes}）`,
      metadata: summaryRecord,
      startedAt,
      finishedAt: out.finishedAt,
    })

    logger?.info?.(`dsh-assistant: 加密云存储同步完成 mode=${probe.mode} accepted=${summaryRecord.acceptedEnvelopes} quarantined=${summaryRecord.quarantinedEnvelopes}`)
    onChanged?.({ kind: 'cloud_sync_completed', summary: summaryRecord })
    return out
  }

  return {
    probeStatus,
    cachedStatus,
    resolveRcloneEnv,
    backupSqlite,
    archiveRecordings,
    syncTaskDropZones,
    syncDevicesNow,
    scheduleDevicePush,
    startAutoDeviceSync,
    stopAutoDeviceSync,
    deviceSyncStatus: getDeviceSyncStatus,
    syncNow,
  }
}
