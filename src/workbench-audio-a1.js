/**
 * workbench-audio-a1 —— 内置托管钉钉 A1 BLE 原生听觉源 Provider（小助理的蓝牙耳朵）。
 *
 * 架构与安全硬约束：
 *  1. 零外部运维：由 dsh-assistant 插件随 DSH 自动拉起 `runtime/bin/darwin/dsh-assistant-a1.app`，
 *     通过 stdin/stdout NDJSON 协议双向通信、心跳保活、指数退避自愈、随 DSH 优雅退出（零僵尸进程）。
 *  2. 严格只读 + 绝不泄漏凭据：仅读取配置文件中的非敏感元信息（serial_number / device_id / model）
 *     用于展示与去重，严禁将 `device_secret` 读入 JS 状态、SQLite、接口返回或日志！
 *  3. 多设备支持：自动兼容发现 `~/.config/a1sync/device.json` 作为默认设备源，并支持在工作台配置
 *     `settings.audioSources.a1Ble.devices` 扩展多台设备；无设备配置、非 macOS 或蓝牙未授权时优雅降级，
 *     绝不阻塞 DSH 启动。
 *  4. 双模职责：同时承载 `realtime_stream`（0x0116/0x0117 实时收音 + 增量本地 ASR）与 `sync_pull`
 *     （连上后/按需拉取 A1 卡内离线录音并交由 AudioIngestHub 跨源去重）。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  buildA1DedupKeys,
  defineAudioSourceProvider,
  formatLocalRecordingStamp,
  maskSerial,
  sanitizeAudioToken,
} from './workbench-audio-hub.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

export const defaultA1HelperPath = resolve(
  packageRoot,
  'runtime',
  'bin',
  'darwin',
  'dsh-assistant-a1.app',
  'Contents',
  'MacOS',
  'dsh-assistant-a1',
)

export const DEFAULT_A1_CONFIG_PATH = resolve(homedir(), '.config', 'a1sync', 'device.json')

export function resolveA1HelperPath(explicit) {
  return explicit || process.env.DSH_ASSISTANT_A1_HELPER || defaultA1HelperPath
}

export function a1HelperAvailable(helperPath = resolveA1HelperPath()) {
  return Boolean(helperPath) && existsSync(helperPath)
}

export function isA1ProviderEnabled(cfg = {}) {
  const explicit = cfg?.audioSources?.a1Ble?.enabled
  if (typeof explicit === 'boolean') return explicit
  return true
}

function expandHomePath(rawPath) {
  const s = String(rawPath ?? '').trim()
  if (!s) return ''
  if (s === '~') return homedir()
  if (s.startsWith('~/')) return resolve(homedir(), s.slice(2))
  return resolve(s)
}

/**
 * 读取 A1 设备配置文件的非敏感元信息（严禁返回或保留 device_secret！）。
 */
export function inspectA1DeviceConfigFile(configPath, logger = console) {
  const resolved = expandHomePath(configPath)
  if (!resolved || !existsSync(resolved)) {
    return { exists: false, valid: false, configPath: resolved, reason: 'missing' }
  }
  try {
    const raw = JSON.parse(readFileSync(resolved, 'utf8'))
    const serialNumber = String(raw?.serial_number ?? raw?.serialNumber ?? '').trim()
    const deviceId = String(raw?.device_id ?? raw?.deviceId ?? '').trim()
    const model = String(raw?.model ?? 'DingTalk A1').trim()
    const hasSecret = typeof raw?.device_secret === 'string' && raw.device_secret.length >= 16
    const hasDid = typeof raw?.did === 'string' && raw.did.length > 0
    const hasCorpId = typeof raw?.corp_id === 'string' && raw.corp_id.length > 0
    const valid = hasSecret && hasDid && hasCorpId
    return {
      exists: true,
      valid,
      configPath: resolved,
      serialNumber,
      serialMasked: maskSerial(serialNumber),
      deviceId,
      model,
      hasSecret,
      reason: valid ? null : 'incomplete_credentials',
    }
  } catch (err) {
    logger?.warn?.(`dsh-assistant: 解析 A1 设备配置元信息失败（${resolved}）: ${err?.message ?? err}`)
    return { exists: true, valid: false, configPath: resolved, reason: 'invalid_json' }
  }
}

/**
 * 发现全部有效 A1 设备配置：自动兼容 ~/.config/a1sync/device.json + 工作台多设备数组。
 */
export function discoverA1DeviceConfigs(settings = {}, { defaultConfigPath = DEFAULT_A1_CONFIG_PATH, logger = console } = {}) {
  const cfg = settings?.audioSources?.a1Ble ?? {}
  const autoDiscover = cfg.autoDiscoverDefaultConfig !== false
  const configuredList = Array.isArray(cfg.devices) ? cfg.devices : []
  const seenPaths = new Set()
  const out = []

  const addEntry = ({ id, label, configPath, enabled = true, autoDiscovered = false }) => {
    const resolved = expandHomePath(configPath)
    if (!resolved || seenPaths.has(resolved)) return
    seenPaths.add(resolved)
    const info = inspectA1DeviceConfigFile(resolved, logger)
    const devId = String(id || (info.serialNumber ? `a1-${info.serialNumber.slice(-4)}` : `a1-${out.length + 1}`)).trim()
    out.push({
      id: sanitizeAudioToken(devId),
      label: String(label || (info.serialMasked ? `钉钉 A1 (${info.serialMasked})` : '钉钉 A1')).trim(),
      configPath: resolved,
      enabled: enabled !== false,
      autoDiscovered,
      exists: info.exists,
      valid: info.valid,
      serialNumber: info.serialNumber || '',
      serialMasked: info.serialMasked || '',
      model: info.model || 'DingTalk A1',
      reason: info.reason ?? null,
    })
  }

  for (const item of configuredList) {
    if (!item || typeof item !== 'object') continue
    if (!item.configPath) continue
    addEntry({
      id: item.id,
      label: item.label,
      configPath: item.configPath,
      enabled: item.enabled !== false,
      autoDiscovered: false,
    })
  }

  if (autoDiscover && defaultConfigPath && existsSync(expandHomePath(defaultConfigPath))) {
    addEntry({
      id: 'a1-default',
      label: '',
      configPath: defaultConfigPath,
      enabled: true,
      autoDiscovered: true,
    })
  }

  return out
}

/**
 * 自检工具：以 `--headless` 模式启动原生 `dsh-assistant-a1` 并完成协议握手 + ping/pong + shutdown。
 */
export function probeA1Helper(helperPath = resolveA1HelperPath(), { timeoutMs = 10_000, spawnImpl = spawn } = {}) {
  return new Promise((resolveProbe) => {
    if (!a1HelperAvailable(helperPath)) {
      resolveProbe({ ok: false, reason: 'helper-missing', seen: [] })
      return
    }
    const child = spawnImpl(helperPath, ['--headless'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const seen = []
    let settled = false
    let rl = null
    const safeWrite = (payload) => {
      const stdin = child?.stdin
      if (!child || child.exitCode !== null || child.killed || !stdin || !stdin.writable || stdin.destroyed || stdin.writableEnded) {
        return false
      }
      try {
        stdin.write(JSON.stringify(payload) + '\n', 'utf8', () => {})
        return true
      } catch {
        return false
      }
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      let closeWarning
      if (rl) {
        try { rl.close() } catch (err) { closeWarning = err?.message ?? String(err) }
        rl = null
      }
      try { child.kill('SIGTERM') } catch { return resolveProbe(closeWarning ? { ...result, closeWarning } : result) }
      resolveProbe(closeWarning ? { ...result, closeWarning } : result)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', seen }), timeoutMs)
    timer.unref?.()
    child.stdin?.on('error', () => { /* 探测阶段忽略 EPIPE/管道断裂，不冒泡未捕获异常 */ })
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.on('error', (error) => finish({ ok: false, reason: error.message, seen }))
    rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (!msg?.kind) return
      seen.push(msg.kind)
      if (msg.kind === 'ready') {
        safeWrite({ v: 1, kind: 'hello', knownFids: [1700000001], syncLookbackDays: 7 })
        safeWrite({ v: 1, kind: 'ping', requestId: 'probe-1' })
        safeWrite({ v: 1, kind: 'sync_offline', requestId: 'probe-2', knownFids: [1700000001] })
        if (Array.isArray(msg.supportedCommands) && msg.supportedCommands.includes('record_start')) {
          safeWrite({ v: 1, kind: 'record_start', requestId: 'probe-3' })
          safeWrite({ v: 1, kind: 'cancel_sync', requestId: 'probe-4' })
        }
      }
      if (msg.kind === 'offline_sync_result' && msg.requestId === 'probe-2') {
        safeWrite({ v: 1, kind: 'shutdown', reason: 'probe' })
      }
      if (msg.kind === 'goodbye') {
        finish({ ok: seen.includes('ready') && seen.includes('pong') && seen.includes('offline_sync_result'), seen })
      }
    })
  })
}

export function createA1BleAudioProvider({
  helperPath = '',
  defaultConfigPath = DEFAULT_A1_CONFIG_PATH,
  platform = process.platform,
  spawnImpl = spawn,
  arbiterManaged = false,
  defaultSyncLookbackDays = 7,
  heartbeatIntervalMs = 20_000,
  initialBackoffMs = 2_000,
  maxBackoffMs = 30_000,
  maxRapidFailures = 6,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const iso = (ms = now()) => new Date(ms).toISOString()

  let hubCtx = null
  let started = false
  const workers = new Map() // deviceId -> ManagedWorker
  let lastDiscovered = []
  let lastSyncAt = null
  let liveIngestSuppressed = false
  const eventListeners = new Set()

  function emitA1Event(ev) {
    for (const fn of [...eventListeners]) {
      try {
        fn(ev)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: a1-ble 事件监听回调异常: ${err?.message ?? err}`)
      }
    }
  }

  function effectiveHelperPath() {
    return resolveA1HelperPath(helperPath)
  }

  function createDeviceWorker(device) {
    let child = null
    let rl = null
    let stopped = false
    let restartTimer = null
    let heartbeatTimer = null
    let rapidFailures = 0
    let backoffMs = initialBackoffMs
    let lastPongAt = 0
    let lastHeartbeatTickAt = 0
    let pendingSyncResolvers = new Map()
    let pendingRecordOptResolvers = new Map()
    let pendingInventoryResolvers = new Map()
    let pendingCancelResolvers = new Map()
    const inFlightOfflineIngests = new Set()
    let reqCounter = 1
    let activeStreamId = null
    let activeStreamFid = null
    let activeStreamFirstFrameSeen = false
    let lastPcmChunkKey = ''
    let lastPcmHeartbeatWallMs = 0
    let supportedCommands = new Set()

    const devState = {
      id: device.id,
      label: device.label,
      configPath: device.configPath,
      autoDiscovered: device.autoDiscovered,
      serialNumber: device.serialNumber,
      serialMasked: device.serialMasked,
      deviceName: device.model || 'DingTalk A1',
      state: 'starting',
      connected: false,
      streaming: false,
      batteryPercent: null,
      charging: null,
      firmwareVersion: null,
      bluetoothAuth: null,
      suggestPhoneCheck: false,
      remoteRecordControlSupported: null,
      pendingOfflineCount: 0,
      pendingOfflineDurationSec: 0,
      skippedWindowCount: 0,
      syncProgress: null,
      lastEventAt: null,
      lastSyncAt: null,
      lastStreamAt: null,
      lastPcmAt: null,
      reconnectCount: 0,
      packetsReceived: 0,
      gapsDetected: 0,
      detail: null,
      lastError: null,
    }

    function isProcAlive(proc) {
      return Boolean(proc && proc.exitCode === null && !proc.killed)
    }

    function sendCommand(payload, { onWriteError } = {}) {
      const proc = child
      const stdin = proc?.stdin
      if (!isProcAlive(proc) || !stdin || !stdin.writable || stdin.destroyed || stdin.writableEnded) {
        return false
      }
      try {
        stdin.write(JSON.stringify({ v: 1, ...payload }) + '\n', 'utf8', (err) => {
          if (!err) return
          logger?.debug?.(`dsh-assistant: 向 A1 采集器异步写入失败（${device.id}，${err?.code ?? err?.message ?? err}）`)
          onWriteError?.(err)
        })
        return true
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 向 A1 采集器发送指令失败（${device.id}）: ${err?.message ?? err}`)
        onWriteError?.(err)
        return false
      }
    }

    function clearTimers() {
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    }

    function resolveAllPendingSyncs(result) {
      for (const [id, entry] of pendingSyncResolvers.entries()) {
        clearTimeout(entry.timer)
        entry.resolve(result)
        pendingSyncResolvers.delete(id)
      }
      for (const [id, entry] of pendingRecordOptResolvers.entries()) {
        clearTimeout(entry.timer)
        entry.resolve({ ok: false, accepted: false, unsupported: false, detail: result?.error?.message || 'disconnected' })
        pendingRecordOptResolvers.delete(id)
      }
      for (const [id, entry] of pendingInventoryResolvers.entries()) {
        clearTimeout(entry.timer)
        entry.resolve({ ok: false, totalListed: 0, pendingCount: 0, pendingFids: [], pendingDurationSec: 0, error: result?.error?.message || 'disconnected' })
        pendingInventoryResolvers.delete(id)
      }
      for (const [id, entry] of pendingCancelResolvers.entries()) {
        clearTimeout(entry.timer)
        entry.resolve({ ok: false, cancelled: false })
        pendingCancelResolvers.delete(id)
      }
    }

    function startHeartbeat() {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      lastPongAt = now()
      lastHeartbeatTickAt = now()
      heartbeatTimer = setInterval(() => {
        if (stopped || !isProcAlive(child)) return
        const current = now()
        const drift = current - lastHeartbeatTickAt
        lastHeartbeatTickAt = current
        // 若宿主自身休眠/卡顿，不误判采集器假死
        if (drift > heartbeatIntervalMs * 2.5) {
          lastPongAt = current
          sendCommand({ kind: 'ping', requestId: `hb_${reqCounter++}` })
          return
        }
        if (current - lastPongAt > heartbeatIntervalMs * 2.5) {
          logger?.warn?.(`dsh-assistant: A1 采集器心跳超时（${device.id}），准备重启自愈`)
          devState.lastError = { code: 'heartbeat_timeout', message: 'A1 采集器心跳超时，正在重启', at: iso() }
          try { child.kill('SIGTERM') } catch (err) { logger?.debug?.(`dsh-assistant: 重启心跳超时 A1 采集器异常: ${err?.message ?? err}`) }
          return
        }
        sendCommand({ kind: 'ping', requestId: `hb_${reqCounter++}` })
      }, heartbeatIntervalMs)
      heartbeatTimer.unref?.()
    }

    function effectiveLookbackDays() {
      const configured = Number(hubCtx?.settings?.()?.audioSources?.a1Ble?.syncLookbackDays)
      if (Number.isFinite(configured) && configured >= 0) return Math.trunc(configured)
      return defaultSyncLookbackDays
    }

    function pushKnownFids() {
      const knownFids = hubCtx?.knownA1Fids?.() ?? []
      if (!child) return false
      if (supportedCommands.size > 0 && !supportedCommands.has('set_known_fids')) return false
      return sendCommand({
        kind: 'set_known_fids',
        knownFids,
        syncLookbackDays: effectiveLookbackDays(),
      })
    }

    function handleEvent(msg) {
      if (!msg || typeof msg !== 'object') return
      devState.lastEventAt = iso()

      switch (msg.kind) {
        case 'ready': {
          rapidFailures = 0
          backoffMs = initialBackoffMs
          lastPongAt = now()
          supportedCommands = new Set(Array.isArray(msg.supportedCommands) ? msg.supportedCommands.map(String) : [])
          if (msg.bluetoothAuth) devState.bluetoothAuth = msg.bluetoothAuth
          if (msg.serialNumber && !devState.serialNumber) {
            devState.serialNumber = String(msg.serialNumber)
            devState.serialMasked = maskSerial(devState.serialNumber)
          }
          const knownFids = hubCtx?.knownA1Fids?.() ?? []
          sendCommand({
            kind: 'hello',
            knownFids,
            syncLookbackDays: effectiveLookbackDays(),
          })
          startHeartbeat()
          emitA1Event({ kind: 'ready', deviceId: device.id, supportedCommands: [...supportedCommands] })
          hubCtx?.notify?.({ deviceId: device.id, state: devState.state })
          break
        }

        case 'pong':
          lastPongAt = now()
          if (typeof msg.connected === 'boolean') devState.connected = msg.connected
          if (typeof msg.streaming === 'boolean') devState.streaming = msg.streaming
          break

        case 'state': {
          const prevConnected = devState.connected
          if (msg.state) devState.state = String(msg.state)
          if (typeof msg.connected === 'boolean') devState.connected = msg.connected
          if (typeof msg.streaming === 'boolean') devState.streaming = msg.streaming
          if (msg.deviceName) devState.deviceName = String(msg.deviceName)
          if (msg.bluetoothAuth) devState.bluetoothAuth = String(msg.bluetoothAuth)
          if (typeof msg.suggestPhoneCheck === 'boolean') devState.suggestPhoneCheck = msg.suggestPhoneCheck
          if (msg.connected === true) devState.suggestPhoneCheck = false
          if (msg.detail !== undefined) {
            devState.detail = msg.detail ? String(msg.detail) : null
          } else if (devState.state !== 'syncing') {
            // 清除历史同步完成后的残影文案
            if (devState.detail && /离线录音列表|正在同步离线录音/.test(devState.detail)) {
              devState.detail = null
            }
          }
          if (devState.state !== 'syncing') {
            devState.syncProgress = null
          }
          if (msg.state === 'unauthorized' || msg.state === 'powered_off' || msg.state === 'degraded') {
            devState.lastError = { code: msg.state, message: String(msg.detail || msg.state), at: iso() }
          } else if (msg.state === 'connected' || msg.state === 'streaming' || msg.state === 'scanning' || msg.state === 'connecting') {
            devState.lastError = null
          }
          if (!prevConnected && devState.connected) {
            pushKnownFids()
            emitA1Event({ kind: 'connected', deviceId: device.id, state: { ...devState } })
          } else if (prevConnected && !devState.connected) {
            devState.syncProgress = null
            emitA1Event({ kind: 'disconnected', deviceId: device.id, detail: devState.detail, state: { ...devState } })
          }
          emitA1Event({ kind: 'state', deviceId: device.id, state: { ...devState } })
          hubCtx?.notify?.({ deviceId: device.id, state: devState.state })
          break
        }

        case 'device_status':
          if (typeof msg.connected === 'boolean') devState.connected = msg.connected
          if (typeof msg.streaming === 'boolean') devState.streaming = msg.streaming
          if (msg.deviceName) devState.deviceName = String(msg.deviceName)
          if (msg.bluetoothAuth) devState.bluetoothAuth = String(msg.bluetoothAuth)
          if (Number.isFinite(Number(msg.batteryPercent))) devState.batteryPercent = Number(msg.batteryPercent)
          if (typeof msg.charging === 'boolean') devState.charging = msg.charging
          if (msg.firmwareVersion) devState.firmwareVersion = String(msg.firmwareVersion)
          emitA1Event({ kind: 'device_status', deviceId: device.id, recordingActive: msg.recordingActive, state: { ...devState } })
          hubCtx?.notify?.({ deviceId: device.id, batteryPercent: devState.batteryPercent })
          break

        case 'offline_inventory': {
          const inv = {
            ok: Boolean(msg.ok),
            totalListed: Number(msg.totalListed ?? 0),
            pendingCount: Number(msg.pendingCount ?? 0),
            downloadPendingCount: Number(msg.downloadPendingCount ?? msg.pendingCount ?? 0),
            existingOnDiskCount: Number(msg.existingOnDiskCount ?? 0),
            pendingFids: Array.isArray(msg.pendingFids) ? msg.pendingFids.map(Number).filter(Number.isFinite) : [],
            pendingDurationSec: Number(msg.pendingDurationSec ?? 0),
            skippedKnown: Number(msg.skippedKnown ?? 0),
            skippedWindow: Number(msg.skippedWindow ?? 0),
            streaming: Boolean(msg.streaming ?? devState.streaming),
            activeStreamingFid: Number(msg.activeStreamingFid ?? 0) || null,
            conflict: Boolean(msg.conflict),
            triggerReason: msg.triggerReason ? String(msg.triggerReason) : null,
            error: msg.error ? String(msg.error) : null,
          }
          if (inv.ok) {
            devState.pendingOfflineCount = inv.pendingCount
            devState.pendingOfflineDurationSec = inv.pendingDurationSec
            devState.skippedWindowCount = inv.skippedWindow
          }
          const reqId = String(msg.requestId ?? '')
          if (reqId && pendingInventoryResolvers.has(reqId)) {
            const entry = pendingInventoryResolvers.get(reqId)
            pendingInventoryResolvers.delete(reqId)
            clearTimeout(entry.timer)
            entry.resolve(inv)
          }
          emitA1Event({ kind: 'offline_inventory', deviceId: device.id, inventory: inv })
          hubCtx?.notify?.({ deviceId: device.id, pendingOfflineCount: devState.pendingOfflineCount })
          break
        }

        case 'offline_sync_progress': {
          const progress = {
            fid: Number(msg.fid ?? 0) || null,
            fileIndex: Number(msg.fileIndex ?? 0),
            totalFiles: Number(msg.totalFiles ?? 0),
            bytesReceived: Number(msg.bytesReceived ?? 0),
            totalBytes: Number(msg.totalBytes ?? 0),
            percent: Math.max(0, Math.min(100, Number(msg.percent ?? 0))),
            overallPercent: Math.max(0, Math.min(100, Number(msg.overallPercent ?? msg.percent ?? 0))),
            resumedFromBytes: Number(msg.resumedFromBytes ?? 0),
            detail: msg.detail ? String(msg.detail) : null,
            updatedAt: iso(),
          }
          devState.state = 'syncing'
          devState.syncProgress = progress
          if (progress.detail) devState.detail = progress.detail
          emitA1Event({ kind: 'offline_sync_progress', deviceId: device.id, progress })
          hubCtx?.notify?.({ kind: 'audio_sync_progress', deviceId: device.id, syncProgress: progress })
          break
        }

        case 'record_opt_result': {
          const res = {
            ok: Boolean(msg.ok),
            action: String(msg.action || ''),
            accepted: Boolean(msg.accepted),
            alreadyInState: Boolean(msg.alreadyInState),
            unsupported: Boolean(msg.unsupported),
            code: msg.code !== undefined ? Number(msg.code) : null,
            detail: msg.detail ? String(msg.detail) : '',
          }
          if (res.unsupported) devState.remoteRecordControlSupported = false
          else if (res.accepted || res.alreadyInState) devState.remoteRecordControlSupported = true
          const reqId = String(msg.requestId ?? '')
          if (reqId && pendingRecordOptResolvers.has(reqId)) {
            const entry = pendingRecordOptResolvers.get(reqId)
            pendingRecordOptResolvers.delete(reqId)
            clearTimeout(entry.timer)
            entry.resolve(res)
          }
          emitA1Event({ kind: 'record_opt_result', deviceId: device.id, result: res })
          break
        }

        case 'cancel_sync_result': {
          const res = {
            ok: Boolean(msg.ok),
            cancelled: Boolean(msg.cancelled),
            deviceAcked: Boolean(msg.deviceAcked),
            fid: Number(msg.fid ?? 0) || null,
          }
          const reqId = String(msg.requestId ?? '')
          if (reqId && pendingCancelResolvers.has(reqId)) {
            const entry = pendingCancelResolvers.get(reqId)
            pendingCancelResolvers.delete(reqId)
            clearTimeout(entry.timer)
            entry.resolve(res)
          }
          emitA1Event({ kind: 'cancel_sync_result', deviceId: device.id, result: res })
          break
        }

        case 'stream_start': {
          const sn = String(msg.serialNumber || devState.serialNumber || '').trim()
          const fid = msg.fid
          const streamId = String(msg.streamId || `a1:${sn || device.id}:${fid}`)
          activeStreamId = streamId
          activeStreamFid = fid != null ? Number(fid) : null
          activeStreamFirstFrameSeen = false
          lastPcmChunkKey = ''
          lastPcmHeartbeatWallMs = 0
          devState.connected = true
          devState.streaming = true
          devState.state = 'streaming'
          devState.syncProgress = null
          devState.lastStreamAt = iso()
          devState.lastPcmAt = iso()
          const startedAt = msg.startedAt || iso()
          const firstSequence = Number.isFinite(Number(msg.firstSequence)) ? Number(msg.firstSequence) : null
          const externalId = `a1_${sanitizeAudioToken(sn || device.id)}_${fid}`
          const dedupKeys = buildA1DedupKeys({ serialNumber: sn, fid, deviceId: device.id })
          emitA1Event({
            kind: 'stream_start',
            deviceId: device.id,
            streamId,
            fid: activeStreamFid,
            startedAt,
            firstSequence,
          })
          if (!liveIngestSuppressed) {
            void hubCtx?.onStreamStart?.({
              providerId: 'a1-ble',
              streamId,
              externalId,
              dedupKeys,
              deviceSn: sn,
              deviceId: device.id,
              fid,
              sampleRate: Number(msg.sampleRate ?? 16000),
              channels: Number(msg.channels ?? 1),
              encoding: String(msg.encoding ?? 'pcm_s16le'),
              startedAt,
              archivePath: msg.oggPath || null,
              metadata: {
                deviceName: devState.deviceName,
                frameBytes: msg.frameBytes ?? 84,
                ...(firstSequence != null ? { firstSequence } : {}),
              },
            })
          }
          break
        }

        case 'pcm_chunk': {
          const streamId = String(msg.streamId || activeStreamId || '')
          if (!streamId || !msg.pcmBase64) break
          if (msg.seq != null && msg.startMs != null) {
            const chunkKey = `${streamId}:${msg.seq}:${msg.startMs}:${msg.durationMs ?? ''}`
            if (chunkKey === lastPcmChunkKey) break
            lastPcmChunkKey = chunkKey
          }
          const nowMs = now()
          devState.connected = true
          devState.streaming = true
          devState.packetsReceived += 1
          devState.lastPcmAt = iso(nowMs)
          const isFirst = !activeStreamFirstFrameSeen || msg.firstFrame === true
          if (isFirst) {
            activeStreamFirstFrameSeen = true
            lastPcmHeartbeatWallMs = nowMs
            emitA1Event({
              kind: 'first_pcm_frame',
              deviceId: device.id,
              streamId,
              fid: msg.fid != null ? Number(msg.fid) : activeStreamFid,
              firstSequence: Number.isFinite(Number(msg.firstSequence)) ? Number(msg.firstSequence) : null,
            })
          } else if ((nowMs - lastPcmHeartbeatWallMs) >= 1_000) {
            lastPcmHeartbeatWallMs = nowMs
            emitA1Event({
              kind: 'pcm_heartbeat',
              deviceId: device.id,
              streamId,
              fid: msg.fid != null ? Number(msg.fid) : activeStreamFid,
              atMs: nowMs,
            })
          }
          if (!liveIngestSuppressed) {
            void hubCtx?.onStreamPcm?.({
              providerId: 'a1-ble',
              streamId,
              pcmBase64: msg.pcmBase64,
              startMs: msg.startMs ?? null,
              durationMs: msg.durationMs ?? null,
              seq: msg.seq ?? null,
              gapCount: msg.gapCount ?? null,
              packetCount: msg.packetCount ?? null,
            })
          }
          break
        }

        case 'stream_stop': {
          const streamId = String(msg.streamId || activeStreamId || '')
          const stoppedFid = msg.fid != null ? Number(msg.fid) : activeStreamFid
          if (activeStreamId === streamId) {
            activeStreamId = null
            activeStreamFid = null
            activeStreamFirstFrameSeen = false
            lastPcmChunkKey = ''
          }
          devState.streaming = false
          devState.state = devState.connected ? 'connected' : 'scanning'
          devState.gapsDetected += Number(msg.gapCount ?? 0)
          emitA1Event({
            kind: 'stream_stop',
            deviceId: device.id,
            streamId,
            fid: stoppedFid,
            reason: msg.reason || 'stream_stop',
            gapCount: Number(msg.gapCount ?? 0),
          })
          if (streamId) {
            void hubCtx?.onStreamStop?.({
              providerId: 'a1-ble',
              streamId,
              endedAt: msg.endedAt || iso(),
              archivePath: msg.oggPath || null,
              archiveBytes: msg.archiveBytes ?? null,
              durationMs: msg.durationMs ?? null,
              packetCount: msg.packetCount ?? null,
              gapCount: msg.gapCount ?? 0,
              reason: msg.reason || 'stream_stop',
            })
          }
          break
        }

        case 'offline_file': {
          const sn = String(msg.serialNumber || devState.serialNumber || '').trim()
          const fid = msg.fid
          const externalId = `a1_${sanitizeAudioToken(sn || device.id)}_${fid}`
          const dedupKeys = buildA1DedupKeys({ serialNumber: sn, fid, deviceId: device.id })
          const occurredAt = msg.occurredAt || (Number(fid) > 1_600_000_000 ? new Date(Number(fid) * 1000).toISOString() : iso())
          const localStamp = formatLocalRecordingStamp(occurredAt, hubCtx?.settings?.()?.timezone)
          const title = `A1 离线录音 ${localStamp || occurredAt.slice(5, 16).replace('T', ' ')}`
          const ingestJob = Promise.resolve(hubCtx?.onArchivedRecording?.({
            providerId: 'a1-ble',
            ingestMode: 'sync_pull',
            externalId,
            dedupKeys,
            title,
            occurredAt,
            durationMs: msg.durationMs ?? null,
            audioPath: msg.oggPath || null,
            audioMime: 'audio/ogg',
            audioBytes: msg.archiveBytes ?? null,
            metadata: {
              fid,
              deviceSn: sn || null,
              deviceSnMasked: maskSerial(sn),
              deviceId: device.id,
              deviceName: devState.deviceName,
              hardware: true,
            },
          })).catch((err) => {
            logger?.warn?.(`dsh-assistant: 入库 A1 离线录音失败（fid=${fid}）: ${err?.message ?? err}`)
          })
          inFlightOfflineIngests.add(ingestJob)
          void ingestJob.finally(() => inFlightOfflineIngests.delete(ingestJob))
          break
        }

        case 'offline_sync_result': {
          devState.lastSyncAt = iso()
          lastSyncAt = devState.lastSyncAt
          devState.syncProgress = null
          if (devState.state === 'syncing') {
            devState.state = devState.streaming ? 'streaming' : (devState.connected ? 'connected' : 'scanning')
          }
          if (devState.detail && /离线录音列表|正在同步离线录音/.test(devState.detail)) {
            devState.detail = null
          }
          const reqId = String(msg.requestId ?? '')
          const resultObj = {
            ok: Boolean(msg.ok),
            listed: Number(msg.listed ?? 0),
            downloaded: Number(msg.downloaded ?? 0),
            skipped: Number(msg.skipped ?? 0),
            skippedWindow: Number(msg.skippedWindow ?? 0),
            remaining: Number(msg.remaining ?? 0),
            cancelled: Boolean(msg.cancelled),
            busy: Boolean(msg.busy),
            deferred: msg.deferred ?? null,
            error: msg.error ? { code: 'a1_offline_sync_failed', message: String(msg.error) } : null,
          }
          if (resultObj.ok && !resultObj.busy && !resultObj.deferred) {
            devState.pendingOfflineCount = resultObj.remaining
            if (resultObj.remaining === 0) devState.pendingOfflineDurationSec = 0
            devState.skippedWindowCount = resultObj.skippedWindow
          }
          emitA1Event({ kind: 'offline_sync_result', deviceId: device.id, result: resultObj })
          if (reqId && pendingSyncResolvers.has(reqId)) {
            const entry = pendingSyncResolvers.get(reqId)
            pendingSyncResolvers.delete(reqId)
            clearTimeout(entry.timer)
            void Promise.allSettled([...inFlightOfflineIngests]).finally(() => {
              entry.resolve(resultObj)
            })
          }
          hubCtx?.notify?.({ deviceId: device.id, lastSyncAt: devState.lastSyncAt, syncProgress: null })
          break
        }

        case 'error':
          devState.lastError = { code: String(msg.code || 'a1_error'), message: String(msg.message || 'A1 采集器错误'), at: iso() }
          logger?.warn?.(`dsh-assistant: A1 采集器错误（${device.id}）: ${devState.lastError.message}`)
          hubCtx?.notify?.({ deviceId: device.id, error: devState.lastError })
          break

        default:
          break
      }
    }

    function scheduleRestart() {
      if (stopped || restartTimer || isProcAlive(child)) return
      rapidFailures += 1
      devState.reconnectCount += 1
      if (rapidFailures > maxRapidFailures) {
        devState.state = 'degraded'
        devState.lastError = {
          code: 'restart_backoff_limit',
          message: `A1 采集器连续退出 ${rapidFailures} 次，已进入 60 秒冷却后重试`,
          at: iso(),
        }
        logger?.warn?.(`dsh-assistant: ${devState.lastError.message}（${device.id}）`)
        restartTimer = setTimeout(() => {
          restartTimer = null
          rapidFailures = 0
          backoffMs = initialBackoffMs
          if (!stopped) spawnCollector()
        }, 60_000)
        restartTimer.unref?.()
        return
      }
      const delay = backoffMs
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2)
      devState.state = 'degraded'
      restartTimer = setTimeout(() => {
        restartTimer = null
        if (!stopped) spawnCollector()
      }, delay)
      restartTimer.unref?.()
    }

    function spawnCollector() {
      if (stopped || !hubCtx) return
      if (restartTimer) {
        clearTimeout(restartTimer)
        restartTimer = null
      }
      if (isProcAlive(child)) return
      const bin = effectiveHelperPath()
      if (!a1HelperAvailable(bin)) {
        devState.state = 'unavailable'
        devState.lastError = { code: 'helper_missing', message: '缺少原生 A1 蓝牙采集器（运行 npm run build:a1 构建）', at: iso() }
        return
      }

      const cfg = hubCtx.settings()?.audioSources?.a1Ble ?? {}
      const outDir = hubCtx.archiveDir || resolve(homedir(), '.dsh', 'recordings')
      try {
        mkdirSync(outDir, { recursive: true })
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 创建录音归档目录失败（${outDir}）: ${err?.message ?? err}`)
      }
      const args = [
        '--config', device.configPath,
        '--out-dir', outDir,
        '--device-id', device.id,
        '--chunk-ms', '200',
        '--lookback-days', String(effectiveLookbackDays()),
      ]
      if (cfg.syncOfflineOnConnect === false) args.push('--no-sync-offline')
      if (arbiterManaged) args.push('--arbiter-managed')

      devState.state = 'starting'
      logger?.info?.(`dsh-assistant: 启动内置 A1 BLE 采集器（device=${device.id}，sn=${device.serialMasked || 'auto'}）`)

      let proc
      try {
        proc = spawnImpl(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
      } catch (err) {
        devState.state = 'error'
        devState.lastError = { code: 'spawn_failed', message: err?.message ?? String(err), at: iso() }
        logger?.warn?.(`dsh-assistant: 拉起 A1 采集器失败（${device.id}）: ${devState.lastError.message}`)
        scheduleRestart()
        return
      }

      child = proc
      proc.stdin?.on('error', (err) => {
        const code = err?.code || err?.message || String(err)
        logger?.debug?.(`dsh-assistant: A1 采集器 stdin 错误（${device.id}，已忽略）: ${code}`)
      })
      proc.stdout?.on('error', (err) => {
        logger?.debug?.(`dsh-assistant: A1 采集器 stdout 错误（${device.id}）: ${err?.message ?? err}`)
      })
      proc.stderr?.on('error', (err) => {
        logger?.debug?.(`dsh-assistant: A1 采集器 stderr 错误（${device.id}）: ${err?.message ?? err}`)
      })
      proc.stderr?.on('data', (buf) => {
        const text = String(buf).trim()
        if (text) logger?.debug?.(`dsh-assistant: [a1-collector:${device.id}] ${text.slice(-300)}`)
      })

      const procRl = createInterface({ input: proc.stdout })
      rl = procRl
      procRl.on('line', (line) => {
        if (child !== proc) return
        let msg
        try {
          msg = JSON.parse(line)
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 忽略非 JSON A1 采集行: ${err?.message ?? err}`)
          return
        }
        handleEvent(msg)
      })

      proc.on('error', (err) => {
        if (child !== proc) return
        devState.lastError = { code: 'process_error', message: err.message, at: iso() }
        logger?.warn?.(`dsh-assistant: A1 采集器进程异常（${device.id}）: ${err.message}`)
      })

      proc.on('exit', (code, signal) => {
        try { procRl.close() } catch (err) { logger?.debug?.(`dsh-assistant: 关闭 A1 readline 异常: ${err?.message ?? err}`) }
        if (rl === procRl) rl = null
        if (child !== proc) return
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
        child = null
        devState.connected = false
        devState.streaming = false
        devState.syncProgress = null
        if (activeStreamId) {
          const dangling = activeStreamId
          activeStreamId = null
          activeStreamFid = null
          activeStreamFirstFrameSeen = false
          void hubCtx?.onStreamStop?.({ providerId: 'a1-ble', streamId: dangling, reason: 'collector_exit' })
        }
        emitA1Event({ kind: 'disconnected', deviceId: device.id, detail: `collector_exit(${code ?? signal})`, state: { ...devState } })
        resolveAllPendingSyncs({ ok: false, listed: 0, downloaded: 0, skipped: 0, error: { code: 'collector_exited', message: `采集器退出 (code=${code}, signal=${signal})` } })
        if (!stopped) {
          logger?.warn?.(`dsh-assistant: A1 采集器意外退出（device=${device.id}，code=${code}，signal=${signal}），准备退避重连`)
          scheduleRestart()
          hubCtx?.notify?.({ deviceId: device.id, state: devState.state })
        }
      })
    }

    async function requestOfflineSync({ timeoutMs = 120_000, fullSync = false, lookbackDays = null, maxFiles = null } = {}) {
      if (!child || !devState.connected) {
        return {
          ok: false,
          listed: 0,
          downloaded: 0,
          skipped: 0,
          skippedWindow: 0,
          error: { code: 'device_not_connected', message: `设备 ${device.label} 当前未连接蓝牙` },
        }
      }
      const reqId = `sync_${reqCounter++}`
      const knownFids = hubCtx?.knownA1Fids?.() ?? []
      const effectiveLb = lookbackDays !== null && lookbackDays !== undefined
        ? Number(lookbackDays)
        : effectiveLookbackDays()
      return new Promise((resolveSync) => {
        const timer = setTimeout(() => {
          pendingSyncResolvers.delete(reqId)
          devState.syncProgress = null
          resolveSync({
            ok: false,
            listed: 0,
            downloaded: 0,
            skipped: 0,
            skippedWindow: 0,
            error: { code: 'sync_timeout', message: 'A1 蓝牙离线同步超时' },
          })
        }, timeoutMs)
        timer.unref?.()
        pendingSyncResolvers.set(reqId, { resolve: resolveSync, timer })
        const cmd = {
          kind: 'sync_offline',
          requestId: reqId,
          knownFids,
          fullSync: Boolean(fullSync),
          lookbackDays: Number.isFinite(effectiveLb) ? Math.max(0, Math.trunc(effectiveLb)) : defaultSyncLookbackDays,
          ...(Number.isFinite(Number(maxFiles)) && Number(maxFiles) > 0 ? { maxFiles: Math.trunc(Number(maxFiles)) } : {}),
        }
        const failSync = (message = '无法向 A1 采集器发送同步指令') => {
          const entry = pendingSyncResolvers.get(reqId)
          if (!entry) return
          clearTimeout(entry.timer)
          pendingSyncResolvers.delete(reqId)
          entry.resolve({
            ok: false,
            listed: 0,
            downloaded: 0,
            skipped: 0,
            skippedWindow: 0,
            error: { code: 'send_failed', message },
          })
        }
        if (!sendCommand(cmd, { onWriteError: (err) => failSync(`向 A1 采集器写入同步指令失败(${err?.code ?? 'write_error'})`) })) {
          failSync()
        }
      })
    }

    async function requestOfflineInventory({ timeoutMs = 15_000, fullSync = false, lookbackDays = null, reason = 'arbiter' } = {}) {
      if (!isProcAlive(child) || !devState.connected) {
        return { ok: false, totalListed: 0, pendingCount: 0, pendingFids: [], pendingDurationSec: 0, error: 'device_not_connected' }
      }
      if (supportedCommands.size > 0 && !supportedCommands.has('list_offline')) {
        return { ok: false, unsupported: true, totalListed: 0, pendingCount: 0, pendingFids: [], pendingDurationSec: 0 }
      }
      const reqId = `inv_${reqCounter++}`
      const knownFids = hubCtx?.knownA1Fids?.() ?? []
      const effectiveLb = lookbackDays !== null && lookbackDays !== undefined ? Number(lookbackDays) : effectiveLookbackDays()
      return new Promise((resolveInv) => {
        const failInv = (errorCode = 'send_failed') => {
          const entry = pendingInventoryResolvers.get(reqId)
          if (!entry) return
          clearTimeout(entry.timer)
          pendingInventoryResolvers.delete(reqId)
          entry.resolve({ ok: false, totalListed: 0, pendingCount: 0, pendingFids: [], pendingDurationSec: 0, error: errorCode })
        }
        const timer = setTimeout(() => {
          failInv('inventory_timeout')
        }, timeoutMs)
        timer.unref?.()
        pendingInventoryResolvers.set(reqId, { resolve: resolveInv, timer })
        if (!sendCommand({ kind: 'list_offline', requestId: reqId, knownFids, fullSync: Boolean(fullSync), lookbackDays: effectiveLb, reason }, {
          onWriteError: (err) => failInv(`send_failed(${err?.code ?? 'write_error'})`),
        })) {
          failInv('send_failed')
        }
      })
    }

    async function requestRecordOpt(action, { reason = 'arbiter', timeoutMs = 8_000 } = {}) {
      const kind = action === 'stop' ? 'record_stop' : 'record_start'
      if (!isProcAlive(child) || !devState.connected) {
        return { ok: false, action, accepted: false, unsupported: false, detail: 'device_not_connected' }
      }
      if (supportedCommands.size > 0 && !supportedCommands.has(kind)) {
        devState.remoteRecordControlSupported = false
        return { ok: false, action, accepted: false, unsupported: true, detail: 'collector_command_unsupported' }
      }
      const reqId = `rec_${reqCounter++}`
      return new Promise((resolveOpt) => {
        const failOpt = (detail = 'send_failed', unsupported = false) => {
          const entry = pendingRecordOptResolvers.get(reqId)
          if (!entry) return
          clearTimeout(entry.timer)
          pendingRecordOptResolvers.delete(reqId)
          entry.resolve({ ok: false, action, accepted: false, unsupported, detail })
        }
        const timer = setTimeout(() => {
          failOpt('record_opt_timeout', true)
        }, timeoutMs)
        timer.unref?.()
        pendingRecordOptResolvers.set(reqId, { resolve: resolveOpt, timer })
        if (!sendCommand({ kind, requestId: reqId, reason }, {
          onWriteError: (err) => failOpt(`send_failed(${err?.code ?? 'write_error'})`),
        })) {
          failOpt('send_failed')
        }
      })
    }

    async function requestCancelSync({ reason = 'arbiter_cancel', timeoutMs = 5_000 } = {}) {
      if (!isProcAlive(child)) return { ok: true, cancelled: false }
      if (supportedCommands.size > 0 && !supportedCommands.has('cancel_sync')) {
        return { ok: false, cancelled: false, unsupported: true }
      }
      const reqId = `cancel_${reqCounter++}`
      return new Promise((resolveCancel) => {
        const failCancel = (errorCode = 'send_failed') => {
          const entry = pendingCancelResolvers.get(reqId)
          if (!entry) return
          clearTimeout(entry.timer)
          pendingCancelResolvers.delete(reqId)
          entry.resolve({ ok: false, cancelled: false, error: errorCode })
        }
        const timer = setTimeout(() => {
          failCancel('cancel_timeout')
        }, timeoutMs)
        timer.unref?.()
        pendingCancelResolvers.set(reqId, { resolve: resolveCancel, timer })
        if (!sendCommand({ kind: 'cancel_sync', requestId: reqId, reason }, {
          onWriteError: (err) => failCancel(`send_failed(${err?.code ?? 'write_error'})`),
        })) {
          failCancel('send_failed')
        }
      })
    }

    async function stopWorker() {
      stopped = true
      clearTimers()
      resolveAllPendingSyncs({ ok: false, listed: 0, downloaded: 0, skipped: 0, error: { code: 'stopped', message: '听觉源已停止' } })
      const proc = child
      if (!proc) return
      sendCommand({ kind: 'shutdown', reason: 'host_stop' })
      await Promise.race([
        new Promise((done) => proc.once('exit', done)),
        new Promise((done) => setTimeout(done, 2_500)),
      ])
      if (proc.exitCode === null && !proc.killed) {
        try { proc.kill('SIGTERM') } catch (err) { logger?.debug?.(`dsh-assistant: 终止 A1 采集器 SIGTERM 异常: ${err?.message ?? err}`) }
      }
      if (child === proc) {
        child = null
        if (rl) {
          try { rl.close() } catch (err) {
            logger?.debug?.(`dsh-assistant: 关闭 A1 readline 异常: ${err?.message ?? err}`)
          }
          rl = null
        }
      }
    }

    return {
      device,
      start: spawnCollector,
      stop: stopWorker,
      requestOfflineSync,
      requestOfflineInventory,
      requestRecordOpt,
      requestCancelSync,
      pushKnownFids,
      status: () => ({ ...devState }),
    }
  }

  async function reconcileWorkers(cfg) {
    lastDiscovered = discoverA1DeviceConfigs(cfg, { defaultConfigPath, logger })
    const enabled = started && isA1ProviderEnabled(cfg) && platform === 'darwin' && a1HelperAvailable(effectiveHelperPath())
    const desired = enabled
      ? lastDiscovered.filter((d) => d.enabled && d.valid)
      : []
    const desiredById = new Map(desired.map((d) => [d.id, d]))

    // 停掉不再需要或配置路径已变更的设备进程
    for (const [id, worker] of workers.entries()) {
      const nextDev = desiredById.get(id)
      if (!nextDev || nextDev.configPath !== worker.device.configPath) {
        workers.delete(id)
        await worker.stop()
      }
    }

    // 拉起新增设备进程
    for (const dev of desired) {
      if (!workers.has(dev.id)) {
        const w = createDeviceWorker(dev)
        workers.set(dev.id, w)
        w.start()
      }
    }
  }

  function aggregateState(cfg) {
    if (!isA1ProviderEnabled(cfg)) return 'disabled'
    if (platform !== 'darwin') return 'unavailable'
    if (!a1HelperAvailable(effectiveHelperPath())) return 'unavailable'
    const activeWorkers = [...workers.values()].map((w) => w.status())
    if (!activeWorkers.length) {
      if (lastDiscovered.some((d) => d.enabled && !d.valid)) return 'degraded'
      return 'idle'
    }
    if (activeWorkers.some((d) => d.state === 'streaming')) return 'streaming'
    if (activeWorkers.some((d) => d.state === 'syncing')) return 'syncing'
    if (activeWorkers.some((d) => d.connected || d.state === 'connected')) return 'connected'
    if (activeWorkers.some((d) => d.state === 'unauthorized')) return 'degraded'
    if (activeWorkers.some((d) => d.state === 'powered_off')) return 'degraded'
    if (activeWorkers.some((d) => d.state === 'scanning' || d.state === 'connecting' || d.state === 'starting')) return 'scanning'
    return 'degraded'
  }

  return defineAudioSourceProvider({
    id: 'a1-ble',
    name: '钉钉 A1 蓝牙听记卡',
    kind: 'hardware_ble',
    modes: ['realtime_stream', 'sync_pull'],
    description: '内置原生蓝牙直连自有钉钉 A1 卡片，实时收音并自动补齐离线录音（严格只读）',
    isEnabled: isA1ProviderEnabled,
    async start(ctx) {
      hubCtx = ctx
      started = true
      await reconcileWorkers(ctx.settings())
    },
    async stop() {
      started = false
      const list = [...workers.values()]
      workers.clear()
      await Promise.allSettled(list.map((w) => w.stop()))
    },
    async refreshSettings(cfg, ctx) {
      if (ctx) hubCtx = ctx
      await reconcileWorkers(cfg)
    },
    async sync(opts = {}, ctx) {
      const activeCtx = ctx ?? hubCtx
      if (!activeCtx) return { ok: false, error: { code: 'not_started', message: 'A1 听觉源未启动' } }
      if (!isA1ProviderEnabled(activeCtx.settings())) {
        return { ok: true, skipped: 'disabled', listed: 0, downloaded: 0, skippedCount: 0 }
      }
      if (!workers.size) {
        return { ok: true, skipped: 'no_active_devices', listed: 0, downloaded: 0, skippedCount: 0 }
      }
      const syncOpts = {
        fullSync: Boolean(opts?.fullSync),
        lookbackDays: opts?.sinceDays ?? opts?.lookbackDays ?? null,
        maxFiles: opts?.limit ?? opts?.maxFiles ?? null,
        ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      }
      let listed = 0
      let downloaded = 0
      let skippedCount = 0
      let skippedWindow = 0
      let anyOk = false
      let firstError = null
      for (const w of workers.values()) {
        const res = await w.requestOfflineSync(syncOpts)
        if (res.ok) anyOk = true
        else if (!firstError && res.error) firstError = res.error
        listed += Number(res.listed ?? 0)
        downloaded += Number(res.downloaded ?? 0)
        skippedCount += Number(res.skipped ?? 0)
        skippedWindow += Number(res.skippedWindow ?? 0)
      }
      return {
        ok: anyOk,
        listed,
        downloaded,
        archived: downloaded,
        skipped: skippedCount,
        skippedWindow,
        ...(firstError && !anyOk ? { error: firstError } : {}),
      }
    },
    status() {
      const cfg = hubCtx?.settings?.() ?? {}
      const liveDevices = [...workers.values()].map((w) => w.status())
      const liveIds = new Set(liveDevices.map((d) => d.id))
      const inactiveDevices = lastDiscovered
        .filter((d) => !liveIds.has(d.id))
        .map((d) => ({
          id: d.id,
          label: d.label,
          configPath: d.configPath,
          autoDiscovered: d.autoDiscovered,
          serialMasked: d.serialMasked,
          deviceName: d.model,
          state: !d.enabled ? 'disabled' : (d.valid ? 'idle' : 'degraded'),
          connected: false,
          streaming: false,
          lastError: d.reason ? { code: d.reason, message: d.reason === 'missing' ? '配置文件不存在' : '设备凭据不完整' } : null,
        }))

      const allDevices = [...liveDevices, ...inactiveDevices]
      const primary = liveDevices.find((d) => d.connected || d.streaming) ?? liveDevices[0] ?? allDevices[0] ?? null
      return {
        state: aggregateState(cfg),
        helperAvailable: platform === 'darwin' && a1HelperAvailable(effectiveHelperPath()),
        configuredDeviceCount: lastDiscovered.filter((d) => d.valid).length,
        connected: liveDevices.some((d) => d.connected),
        streaming: liveDevices.some((d) => d.streaming),
        batteryPercent: primary?.batteryPercent ?? null,
        charging: primary?.charging ?? null,
        firmwareVersion: primary?.firmwareVersion ?? null,
        deviceName: primary?.deviceName ?? null,
        serialMasked: primary?.serialMasked ?? null,
        bluetoothAuth: primary?.bluetoothAuth ?? null,
        suggestPhoneCheck: Boolean(primary?.suggestPhoneCheck),
        remoteRecordControlSupported: primary?.remoteRecordControlSupported ?? null,
        pendingOfflineCount: primary?.pendingOfflineCount ?? 0,
        pendingOfflineDurationSec: primary?.pendingOfflineDurationSec ?? 0,
        skippedWindowCount: primary?.skippedWindowCount ?? 0,
        syncProgress: primary?.syncProgress ?? null,
        detail: primary?.detail ?? null,
        packetsReceived: primary?.packetsReceived ?? 0,
        gapsDetected: primary?.gapsDetected ?? 0,
        lastSyncAt,
        lastStreamAt: primary?.lastStreamAt ?? null,
        lastPcmAt: primary?.lastPcmAt ?? null,
        lastError: primary?.lastError ?? null,
        devices: allDevices,
      }
    },
    controls: {
      hasConfiguredDevices: () => lastDiscovered.some((d) => d.enabled && d.valid),
      isConnected: () => [...workers.values()].some((w) => w.status().connected),
      isStreaming: () => [...workers.values()].some((w) => w.status().streaming),
      getSyncProgress: () => [...workers.values()].map((w) => w.status().syncProgress).find(Boolean) ?? null,
      getPrimaryStatus: () => {
        const list = [...workers.values()].map((w) => w.status())
        return list.find((d) => d.connected || d.streaming) ?? list[0] ?? null
      },
      async recordStart(opts = {}) {
        const target = [...workers.values()].find((w) => w.status().connected) ?? [...workers.values()][0]
        if (!target) return { ok: false, action: 'start', accepted: false, unsupported: false, detail: 'no_worker' }
        return target.requestRecordOpt('start', opts)
      },
      async recordStop(opts = {}) {
        const target = [...workers.values()].find((w) => w.status().connected) ?? [...workers.values()][0]
        if (!target) return { ok: false, action: 'stop', accepted: false, unsupported: false, detail: 'no_worker' }
        return target.requestRecordOpt('stop', opts)
      },
      async listOffline(opts = {}) {
        const target = [...workers.values()].find((w) => w.status().connected) ?? [...workers.values()][0]
        if (!target) return { ok: false, totalListed: 0, pendingCount: 0, pendingFids: [], pendingDurationSec: 0 }
        return target.requestOfflineInventory(opts)
      },
      async syncOffline(opts = {}) {
        const target = [...workers.values()].find((w) => w.status().connected) ?? [...workers.values()][0]
        if (!target) return { ok: false, listed: 0, downloaded: 0, skipped: 0, error: { code: 'no_worker', message: '无活跃 A1 设备' } }
        return target.requestOfflineSync(opts)
      },
      async cancelSync(opts = {}) {
        const target = [...workers.values()].find((w) => w.status().connected) ?? [...workers.values()][0]
        if (!target) return { ok: true, cancelled: false }
        return target.requestCancelSync(opts)
      },
      pushKnownFids() {
        let pushed = false
        for (const w of workers.values()) {
          if (w.pushKnownFids()) pushed = true
        }
        return pushed
      },
      setLiveIngestSuppressed(flag) {
        liveIngestSuppressed = Boolean(flag)
      },
      subscribe(fn) {
        eventListeners.add(fn)
        return () => eventListeners.delete(fn)
      },
    },
  })
}
