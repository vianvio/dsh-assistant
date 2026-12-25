/**
 * workbench-audio-mac —— Mac 本机耳朵原生听觉源 Provider（Provider: `mac-audio`）。
 *
 * 架构与安全约束：
 *  1. 独立 `.app` 壳托管（`runtime/bin/darwin/dsh-assistant-mac-audio.app`），承载独立的
 *     NSMicrophoneUsageDescription / NSAudioCaptureUsageDescription，绝不干扰 A1 蓝牙 TCC 签名；
 *  2. 强制锁定 Mac 内置麦克风（Built-in Mic），绝不触发蓝牙耳机/AirPods HFP 8kHz 糊音；
 *  3. 默认启用 macOS 14.2+ Core Audio Process Tap 系统音频回环混音，在低版本或未授权时
 *     零阻塞自动降级为纯内置麦克风；
 *  4. 原生端内置轻量本地能量/VAD 门控与锁屏/合盖自动挂起（安静时不推送分片、不唤醒 MLX ASR、
 *     不落巨大静音 .wav）；由 AudioArbiter 统一控制启停与临时静音，停采即刻释放麦克风（灭系统橙点）。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  defineAudioSourceProvider,
  formatLocalRecordingStamp,
  sanitizeAudioToken,
} from './workbench-audio-hub.js'
import { DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS } from './workbench-memory-store.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

export const defaultMacAudioHelperPath = resolve(
  packageRoot,
  'runtime',
  'bin',
  'darwin',
  'dsh-assistant-mac-audio.app',
  'Contents',
  'MacOS',
  'dsh-assistant-mac-audio',
)

export function resolveMacAudioHelperPath(explicit) {
  return explicit || process.env.DSH_ASSISTANT_MAC_AUDIO_HELPER || defaultMacAudioHelperPath
}

export function macAudioHelperAvailable(helperPath = resolveMacAudioHelperPath()) {
  return Boolean(helperPath) && existsSync(helperPath)
}

export function isMacAudioProviderEnabled(cfg = {}) {
  const explicit = cfg?.audioSources?.macAudio?.enabled
  if (typeof explicit === 'boolean') return explicit
  return true
}

export const MAC_CAPTURE_MODES = Object.freeze({
  OFF: 'off',
  SYSTEM_ONLY: 'system_only',
  MIC_AND_SYSTEM: 'mic_and_system',
})

function normalizeCaptureMode(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === MAC_CAPTURE_MODES.SYSTEM_ONLY) return MAC_CAPTURE_MODES.SYSTEM_ONLY
  if (s === MAC_CAPTURE_MODES.MIC_AND_SYSTEM) return MAC_CAPTURE_MODES.MIC_AND_SYSTEM
  return MAC_CAPTURE_MODES.OFF
}

/**
 * 自检工具：以 `--headless` 模式启动原生 `dsh-assistant-mac-audio` 完成协议握手与 3 态模式/静音验证。
 */
export function probeMacAudioHelper(helperPath = resolveMacAudioHelperPath(), { timeoutMs = 10_000, spawnImpl = spawn } = {}) {
  return new Promise((resolveProbe) => {
    if (!macAudioHelperAvailable(helperPath)) {
      resolveProbe({ ok: false, reason: 'helper-missing', seen: [] })
      return
    }
    const child = spawnImpl(helperPath, ['--headless'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const seen = []
    const modeChecks = {}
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
      try { child.kill('SIGTERM') } catch (err) {
        return resolveProbe({ ...result, ...(closeWarning ? { closeWarning } : {}), killWarning: err?.message ?? String(err) })
      }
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
        safeWrite({ v: 1, kind: 'hello' })
        safeWrite({ v: 1, kind: 'ping', requestId: 'mac-probe-1' })
        safeWrite({ v: 1, kind: 'set_capture_mode', requestId: 'mac-probe-2', mode: 'mic_and_system', enableSystemAudio: true })
      }
      if (msg.kind === 'capture_result' && msg.requestId === 'mac-probe-2') {
        modeChecks.micAndSystem = { captureMode: msg.captureMode, micActive: Boolean(msg.micActive), systemAudioActive: Boolean(msg.systemAudioActive) }
        safeWrite({ v: 1, kind: 'set_capture_mode', requestId: 'mac-probe-3', mode: 'system_only' })
      }
      if (msg.kind === 'capture_result' && msg.requestId === 'mac-probe-3') {
        modeChecks.systemOnly = { captureMode: msg.captureMode, micActive: Boolean(msg.micActive), systemAudioActive: Boolean(msg.systemAudioActive) }
        safeWrite({ v: 1, kind: 'stop_capture', requestId: 'mac-probe-4' })
      }
      if (msg.kind === 'capture_result' && msg.requestId === 'mac-probe-4') {
        modeChecks.off = { captureMode: msg.captureMode, micActive: Boolean(msg.micActive), capturing: Boolean(msg.capturing) }
        safeWrite({ v: 1, kind: 'set_mute', requestId: 'mac-probe-5', muted: true })
      }
      if (msg.kind === 'capture_result' && msg.requestId === 'mac-probe-5') {
        safeWrite({ v: 1, kind: 'shutdown', reason: 'probe' })
      }
      if (msg.kind === 'goodbye') {
        const ok = seen.includes('ready')
          && seen.includes('pong')
          && seen.includes('capture_result')
          && modeChecks.micAndSystem?.captureMode === 'mic_and_system'
          && modeChecks.systemOnly?.captureMode === 'system_only'
          && modeChecks.systemOnly?.micActive === false
          && modeChecks.off?.capturing === false
        finish({ ok, seen, modeChecks })
      }
    })
  })
}

export function createMacAudioProvider({
  helperPath = '',
  platform = process.platform,
  spawnImpl = spawn,
  enableNativeCapture = false,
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
  let stopped = true
  let child = null
  let rl = null
  let restartTimer = null
  let heartbeatTimer = null
  let rapidFailures = 0
  let backoffMs = initialBackoffMs
  let lastPongAt = 0
  let lastHeartbeatTickAt = 0
  let reqCounter = 1
  let activeStreamId = null
  let desiredMode = MAC_CAPTURE_MODES.OFF
  let desiredMuted = false
  let desiredSystemAudio = true
  let helperSupportsSetCaptureMode = true
  let helperSupportsSystemAudioFilter = false
  let lastFilterSignature = ''

  const pendingRequests = new Map() // requestId -> { resolve, timer }
  const eventListeners = new Set()

  const devState = {
    state: 'idle',
    available: false,
    helperAvailable: false,
    nativeEnabled: Boolean(enableNativeCapture),
    ready: false,
    capturing: false,
    captureReady: false,
    captureMode: MAC_CAPTURE_MODES.OFF,
    desiredCaptureMode: MAC_CAPTURE_MODES.OFF,
    micActive: false,
    armed: false,
    muted: false,
    suspended: false,
    suspendReason: null,
    streaming: false,
    micAuth: null,
    micDeviceName: null,
    micTransportType: null,
    systemAudioSupported: null,
    systemAudioActive: false,
    systemAudioDetail: null,
    systemAudioFallbackReason: null,
    excludeMusicApps: true,
    excludedApps: [],
    excludedProcessCount: 0,
    excludedSystemAudioApps: [...DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS],
    vadActive: false,
    packetsReceived: 0,
    reconnectCount: 0,
    lastEventAt: null,
    lastStreamAt: null,
    detail: null,
    lastError: null,
  }

  function effectiveHelperPath() {
    return resolveMacAudioHelperPath(helperPath)
  }

  function resolveSystemAudioFilter(cfg = hubCtx?.settings?.() ?? {}) {
    const macCfg = cfg?.audioSources?.macAudio ?? {}
    const excludeMusicApps = macCfg.excludeMusicApps !== false
    const rawList = Array.isArray(macCfg.excludedSystemAudioApps)
      ? macCfg.excludedSystemAudioApps
      : [...DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS]
    const excludedBundleIds = [...new Set(rawList.map((s) => String(s ?? '').trim()).filter(Boolean))]
    return { excludeMusicApps, excludedBundleIds }
  }

  function syncFilterStateFromSettings(cfg = hubCtx?.settings?.() ?? {}) {
    const filter = resolveSystemAudioFilter(cfg)
    devState.excludeMusicApps = filter.excludeMusicApps
    devState.excludedSystemAudioApps = filter.excludedBundleIds
    return filter
  }

  function applyFilterStatusFields(msg) {
    if (typeof msg.excludeMusicApps === 'boolean') devState.excludeMusicApps = msg.excludeMusicApps
    if (Array.isArray(msg.excludedApps)) devState.excludedApps = msg.excludedApps.map((s) => String(s)).filter(Boolean)
    if (Number.isFinite(Number(msg.excludedProcessCount))) devState.excludedProcessCount = Math.max(0, Math.round(Number(msg.excludedProcessCount)))
  }

  function emitListenerEvent(ev) {
    for (const fn of [...eventListeners]) {
      try {
        fn(ev)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: mac-audio 事件监听回调异常: ${err?.message ?? err}`)
      }
    }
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
        logger?.debug?.(`dsh-assistant: 向 Mac 音频采集器异步写入失败（${err?.code ?? err?.message ?? err}）`)
        onWriteError?.(err)
      })
      return true
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 向 Mac 音频采集器发送指令失败: ${err?.message ?? err}`)
      onWriteError?.(err)
      return false
    }
  }

  function sendRequest(payload, { timeoutMs = 6_000 } = {}) {
    const proc = child
    const stdin = proc?.stdin
    if (!isProcAlive(proc) || !stdin || !stdin.writable || stdin.destroyed || stdin.writableEnded) {
      return Promise.resolve({ ok: false, capturing: false, error: 'collector_not_running' })
    }
    const reqId = `mac_${reqCounter++}`
    return new Promise((resolveReq) => {
      const failPending = (errorCode) => {
        const entry = pendingRequests.get(reqId)
        if (!entry) return
        clearTimeout(entry.timer)
        pendingRequests.delete(reqId)
        entry.resolve({ ok: false, capturing: devState.capturing, error: errorCode })
      }
      const timer = setTimeout(() => {
        failPending('request_timeout')
      }, timeoutMs)
      timer.unref?.()
      pendingRequests.set(reqId, { resolve: resolveReq, timer })
      const ok = sendCommand({ ...payload, requestId: reqId }, {
        onWriteError: (err) => failPending(`send_failed(${err?.code ?? 'write_error'})`),
      })
      if (!ok) {
        failPending('send_failed')
      }
    })
  }

  function resolveAllPending(result) {
    for (const [id, entry] of pendingRequests.entries()) {
      clearTimeout(entry.timer)
      entry.resolve(result)
      pendingRequests.delete(id)
    }
  }

  function clearTimers() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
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
      if (drift > heartbeatIntervalMs * 2.5) {
        lastPongAt = current
        sendCommand({ kind: 'ping', requestId: `hb_${reqCounter++}` })
        return
      }
      if (current - lastPongAt > heartbeatIntervalMs * 2.5) {
        logger?.warn?.('dsh-assistant: Mac 音频采集器心跳超时，准备重启自愈')
        devState.lastError = { code: 'heartbeat_timeout', message: 'Mac 音频采集器心跳超时，正在重启', at: iso() }
        try { child.kill('SIGTERM') } catch (err) {
          logger?.debug?.(`dsh-assistant: 重启心跳超时 Mac 音频采集器异常: ${err?.message ?? err}`)
        }
        return
      }
      sendCommand({ kind: 'ping', requestId: `hb_${reqCounter++}` })
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()
  }

  function handleEvent(msg) {
    if (!msg || typeof msg !== 'object') return
    devState.lastEventAt = iso()

    switch (msg.kind) {
      case 'ready': {
        rapidFailures = 0
        backoffMs = initialBackoffMs
        lastPongAt = now()
        devState.ready = true
        devState.available = true
        helperSupportsSetCaptureMode = Array.isArray(msg.supportedCommands) && msg.supportedCommands.includes('set_capture_mode')
        helperSupportsSystemAudioFilter = Array.isArray(msg.supportedCommands) && msg.supportedCommands.includes('set_system_audio_filter')
        if (msg.micAuth) devState.micAuth = String(msg.micAuth)
        if (msg.builtInMicName) devState.micDeviceName = String(msg.builtInMicName)
        if (msg.micTransportType) devState.micTransportType = String(msg.micTransportType)
        if (typeof msg.systemAudioSupported === 'boolean') devState.systemAudioSupported = msg.systemAudioSupported
        const filterCfg = syncFilterStateFromSettings()
        lastFilterSignature = JSON.stringify(filterCfg)
        sendCommand({
          kind: 'hello',
          excludeMusicApps: filterCfg.excludeMusicApps,
          excludedBundleIds: filterCfg.excludedBundleIds,
        })
        startHeartbeat()
        // If Arbiter already set desired mode before helper became ready (or after crash restart), apply it immediately!
        if (desiredMuted) {
          sendCommand({ kind: 'set_mute', muted: true, reason: 'sync_state_on_ready' })
        } else if (desiredMode !== MAC_CAPTURE_MODES.OFF) {
          if (helperSupportsSetCaptureMode) {
            sendCommand({
              kind: 'set_capture_mode',
              mode: desiredMode,
              enableSystemAudio: desiredSystemAudio,
              excludeMusicApps: filterCfg.excludeMusicApps,
              excludedBundleIds: filterCfg.excludedBundleIds,
              reason: 'sync_state_on_ready',
            })
          } else if (desiredMode === MAC_CAPTURE_MODES.MIC_AND_SYSTEM) {
            sendCommand({ kind: 'start_capture', enableSystemAudio: desiredSystemAudio, reason: 'sync_state_on_ready' })
          }
        }
        emitListenerEvent({ kind: 'ready', state: { ...devState } })
        hubCtx?.notify?.({ kind: 'mac_audio_ready', state: devState.state })
        break
      }

      case 'pong':
        lastPongAt = now()
        if (typeof msg.capturing === 'boolean') devState.capturing = msg.capturing
        if (msg.captureMode) devState.captureMode = normalizeCaptureMode(msg.captureMode)
        if (typeof msg.micActive === 'boolean') devState.micActive = msg.micActive
        if (typeof msg.muted === 'boolean') devState.muted = msg.muted
        if (typeof msg.suspended === 'boolean') devState.suspended = msg.suspended
        if (typeof msg.systemAudioActive === 'boolean') devState.systemAudioActive = msg.systemAudioActive
        break

      case 'state':
      case 'device_status':
        if (msg.state) devState.state = String(msg.state)
        if (typeof msg.capturing === 'boolean') {
          devState.capturing = msg.capturing
          if (!msg.capturing) devState.captureReady = false
        }
        if (msg.captureMode) devState.captureMode = normalizeCaptureMode(msg.captureMode)
        if (msg.desiredCaptureMode) devState.desiredCaptureMode = normalizeCaptureMode(msg.desiredCaptureMode)
        if (typeof msg.micActive === 'boolean') devState.micActive = msg.micActive
        else if (typeof msg.capturing === 'boolean' && !msg.capturing) devState.micActive = false
        if (typeof msg.armed === 'boolean') devState.armed = msg.armed
        if (typeof msg.muted === 'boolean') devState.muted = msg.muted
        if (typeof msg.suspended === 'boolean') devState.suspended = msg.suspended
        if (msg.suspendReason !== undefined) devState.suspendReason = msg.suspendReason ? String(msg.suspendReason) : null
        if (msg.micAuth) devState.micAuth = String(msg.micAuth)
        if (msg.micDeviceName) devState.micDeviceName = String(msg.micDeviceName)
        if (msg.micTransportType) devState.micTransportType = String(msg.micTransportType)
        if (typeof msg.systemAudioSupported === 'boolean') devState.systemAudioSupported = msg.systemAudioSupported
        if (typeof msg.systemAudioActive === 'boolean') devState.systemAudioActive = msg.systemAudioActive
        if (msg.systemAudioDetail !== undefined) devState.systemAudioDetail = msg.systemAudioDetail ? String(msg.systemAudioDetail) : null
        if (msg.systemAudioFallbackReason !== undefined) devState.systemAudioFallbackReason = msg.systemAudioFallbackReason ? String(msg.systemAudioFallbackReason) : null
        applyFilterStatusFields(msg)
        if (typeof msg.vadActive === 'boolean') devState.vadActive = msg.vadActive
        if (msg.detail !== undefined) devState.detail = msg.detail ? String(msg.detail) : null
        if (devState.state === 'unauthorized' || devState.state === 'degraded') {
          devState.lastError = { code: devState.state, message: devState.detail || devState.state, at: iso() }
        } else if (['listening', 'streaming', 'standby', 'muted', 'suspended'].includes(devState.state)) {
          devState.lastError = null
        }
        emitListenerEvent({ kind: 'state', state: { ...devState } })
        hubCtx?.notify?.({ kind: 'mac_audio_state', state: devState.state })
        break

      case 'capture_ready':
        devState.capturing = true
        devState.captureReady = true
        if (msg.captureMode) devState.captureMode = normalizeCaptureMode(msg.captureMode)
        if (typeof msg.micActive === 'boolean') devState.micActive = msg.micActive
        if (msg.micDeviceName) devState.micDeviceName = String(msg.micDeviceName)
        if (typeof msg.systemAudioActive === 'boolean') devState.systemAudioActive = msg.systemAudioActive
        emitListenerEvent({ kind: 'capture_ready', state: { ...devState } })
        hubCtx?.notify?.({ kind: 'mac_audio_capture_ready', capturing: true })
        break

      case 'capture_result': {
        if (typeof msg.capturing === 'boolean') {
          devState.capturing = msg.capturing
          if (msg.captureReady === true) devState.captureReady = true
          if (!msg.capturing) devState.captureReady = false
        }
        if (msg.captureMode) devState.captureMode = normalizeCaptureMode(msg.captureMode)
        if (msg.desiredCaptureMode) devState.desiredCaptureMode = normalizeCaptureMode(msg.desiredCaptureMode)
        if (typeof msg.micActive === 'boolean') devState.micActive = msg.micActive
        else if (typeof msg.capturing === 'boolean' && !msg.capturing) devState.micActive = false
        if (typeof msg.muted === 'boolean') devState.muted = msg.muted
        if (typeof msg.suspended === 'boolean') devState.suspended = msg.suspended
        if (msg.micAuth) devState.micAuth = String(msg.micAuth)
        if (msg.micDeviceName) devState.micDeviceName = String(msg.micDeviceName)
        if (typeof msg.systemAudioSupported === 'boolean') devState.systemAudioSupported = msg.systemAudioSupported
        if (typeof msg.systemAudioActive === 'boolean') devState.systemAudioActive = msg.systemAudioActive
        if (msg.systemAudioDetail !== undefined) devState.systemAudioDetail = msg.systemAudioDetail ? String(msg.systemAudioDetail) : null
        if (msg.systemAudioFallbackReason !== undefined) devState.systemAudioFallbackReason = msg.systemAudioFallbackReason ? String(msg.systemAudioFallbackReason) : null
        applyFilterStatusFields(msg)
        const reqId = String(msg.requestId ?? '')
        if (reqId && pendingRequests.has(reqId)) {
          const entry = pendingRequests.get(reqId)
          pendingRequests.delete(reqId)
          clearTimeout(entry.timer)
          entry.resolve({
            ok: Boolean(msg.ok),
            capturing: Boolean(msg.capturing),
            captureReady: Boolean(msg.captureReady || msg.capturing),
            captureMode: msg.captureMode ? normalizeCaptureMode(msg.captureMode) : devState.captureMode,
            micActive: typeof msg.micActive === 'boolean' ? msg.micActive : devState.micActive,
            degraded: Boolean(msg.degraded),
            muted: Boolean(msg.muted),
            suspended: Boolean(msg.suspended),
            micDeviceName: msg.micDeviceName || devState.micDeviceName,
            systemAudioActive: Boolean(msg.systemAudioActive),
            systemAudioFallbackReason: msg.systemAudioFallbackReason ?? null,
            error: msg.error ? String(msg.error) : null,
            errorCode: msg.errorCode ? String(msg.errorCode) : null,
          })
        }
        emitListenerEvent({ kind: 'state', state: { ...devState } })
        break
      }

      case 'filter_result': {
        applyFilterStatusFields(msg)
        const reqId = String(msg.requestId ?? '')
        if (reqId && pendingRequests.has(reqId)) {
          const entry = pendingRequests.get(reqId)
          pendingRequests.delete(reqId)
          clearTimeout(entry.timer)
          entry.resolve({
            ok: Boolean(msg.ok),
            excludeMusicApps: devState.excludeMusicApps,
            excludedApps: [...devState.excludedApps],
            excludedProcessCount: devState.excludedProcessCount,
          })
        }
        emitListenerEvent({ kind: 'filter_result', state: { ...devState } })
        hubCtx?.notify?.({ kind: 'mac_audio_filter', excludeMusicApps: devState.excludeMusicApps, excludedApps: [...devState.excludedApps] })
        break
      }

      case 'system_power_event':
        if (typeof msg.suspended === 'boolean') devState.suspended = msg.suspended
        if (msg.reason !== undefined) devState.suspendReason = msg.reason ? String(msg.reason) : null
        emitListenerEvent({ kind: 'system_power_event', event: msg.event, suspended: devState.suspended, reason: devState.suspendReason })
        hubCtx?.notify?.({ kind: 'mac_audio_power', event: msg.event, suspended: devState.suspended })
        break

      case 'stream_start': {
        const streamId = String(msg.streamId || `mac:builtin:${now()}`)
        const streamCaptureMode = msg.captureMode
          ? normalizeCaptureMode(msg.captureMode)
          : (streamId.startsWith('mac:system:') ? MAC_CAPTURE_MODES.SYSTEM_ONLY : (devState.captureMode === MAC_CAPTURE_MODES.SYSTEM_ONLY ? MAC_CAPTURE_MODES.SYSTEM_ONLY : MAC_CAPTURE_MODES.MIC_AND_SYSTEM))
        const isSystemOnly = streamCaptureMode === MAC_CAPTURE_MODES.SYSTEM_ONLY
        activeStreamId = streamId
        devState.streaming = true
        devState.capturing = true
        devState.captureReady = true
        devState.captureMode = streamCaptureMode
        devState.micActive = !isSystemOnly
        devState.state = 'streaming'
        devState.lastStreamAt = iso()
        const startedAt = msg.startedAt || iso()
        const localStamp = formatLocalRecordingStamp(startedAt, hubCtx?.settings?.()?.timezone)
        const stampText = localStamp || startedAt.slice(5, 16).replace('T', ' ')
        const title = isSystemOnly ? `Mac 系统音频 ${stampText}` : `Mac 实时收音 ${stampText}`
        const externalId = `${isSystemOnly ? 'mac_sys_' : 'mac_'}${sanitizeAudioToken(streamId)}`
        void hubCtx?.onStreamStart?.({
          providerId: 'mac-audio',
          streamId,
          externalId,
          dedupKeys: [`ext:mac-audio:${externalId}`],
          title,
          deviceId: isSystemOnly ? 'mac-system-audio' : 'mac-builtin',
          sampleRate: Number(msg.sampleRate ?? 16000),
          channels: Number(msg.channels ?? 1),
          encoding: String(msg.encoding ?? 'pcm_s16le'),
          startedAt,
          archivePath: msg.wavPath || null,
          captureMode: streamCaptureMode,
          metadata: {
            captureMode: streamCaptureMode,
            mediaSource: isSystemOnly ? 'system_audio' : null,
            fallbackEar: !isSystemOnly,
            micActive: !isSystemOnly,
            micDeviceName: isSystemOnly ? '' : (msg.micDeviceName || devState.micDeviceName || 'Mac 内置麦克风'),
            systemAudioActive: Boolean(msg.systemAudioActive ?? devState.systemAudioActive ?? isSystemOnly),
          },
        })
        emitListenerEvent({ kind: 'stream_start', streamId, startedAt, captureMode: streamCaptureMode })
        break
      }

      case 'pcm_chunk': {
        const streamId = String(msg.streamId || activeStreamId || '')
        if (!streamId || !msg.pcmBase64) break
        devState.packetsReceived += 1
        devState.captureReady = true
        void hubCtx?.onStreamPcm?.({
          providerId: 'mac-audio',
          streamId,
          pcmBase64: String(msg.pcmBase64),
          startMs: msg.startMs ?? null,
          durationMs: msg.durationMs ?? null,
          capturedAtMs: msg.capturedAtMs ?? null,
          packetCount: msg.seq ?? devState.packetsReceived,
          gapCount: 0,
        })
        break
      }

      case 'stream_stop': {
        const streamId = String(msg.streamId || activeStreamId || '')
        if (activeStreamId === streamId) activeStreamId = null
        devState.streaming = false
        devState.state = devState.muted
          ? 'muted'
          : (devState.suspended ? 'suspended' : (devState.capturing ? 'listening' : 'standby'))
        if (streamId) {
          void hubCtx?.onStreamStop?.({
            providerId: 'mac-audio',
            streamId,
            endedAt: msg.endedAt || iso(),
            archivePath: msg.wavPath || null,
            archiveBytes: msg.archiveBytes ?? null,
            durationMs: msg.durationMs ?? null,
            packetCount: msg.packetCount ?? null,
            gapCount: 0,
            reason: msg.reason || 'stream_stop',
          })
        }
        emitListenerEvent({ kind: 'stream_stop', streamId, reason: msg.reason || 'stream_stop' })
        break
      }

      case 'error':
        devState.lastError = { code: String(msg.code || 'mac_audio_error'), message: String(msg.message || 'Mac 音频采集器错误'), at: iso() }
        logger?.warn?.(`dsh-assistant: Mac 音频采集器错误: ${devState.lastError.message}`)
        emitListenerEvent({ kind: 'error', error: devState.lastError })
        hubCtx?.notify?.({ kind: 'mac_audio_error', error: devState.lastError })
        break

      default:
        break
    }
  }

  function scheduleRestart() {
    if (stopped || !enableNativeCapture || restartTimer || isProcAlive(child)) return
    rapidFailures += 1
    devState.reconnectCount += 1
    if (rapidFailures > maxRapidFailures) {
      devState.state = 'degraded'
      devState.lastError = {
        code: 'restart_backoff_limit',
        message: `Mac 音频采集器连续退出 ${rapidFailures} 次，60 秒后重试`,
        at: iso(),
      }
      logger?.warn?.(`dsh-assistant: ${devState.lastError.message}`)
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
    if (stopped || !hubCtx || !enableNativeCapture) return
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (isProcAlive(child)) return
    if (platform !== 'darwin') {
      devState.state = 'unavailable'
      devState.helperAvailable = false
      return
    }
    const bin = effectiveHelperPath()
    const exists = macAudioHelperAvailable(bin)
    devState.helperAvailable = exists
    if (!exists) {
      devState.state = 'unavailable'
      devState.lastError = { code: 'helper_missing', message: '缺少 Mac 原生音频采集器（运行 npm run build:mac-audio 构建）', at: iso() }
      return
    }

    const outDir = hubCtx.archiveDir || resolve(homedir(), '.dsh', 'recordings')
    try {
      mkdirSync(outDir, { recursive: true })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 创建 Mac 录音归档目录失败（${outDir}）: ${err?.message ?? err}`)
    }

    const macCfg = hubCtx.settings?.()?.audioSources?.macAudio ?? {}
    const args = ['--out-dir', outDir, '--chunk-ms', '200']
    if (Number.isFinite(Number(macCfg.vadIdleCloseMs)) && Number(macCfg.vadIdleCloseMs) >= 5_000) {
      args.push('--vad-idle-close-ms', String(Math.round(Number(macCfg.vadIdleCloseMs))))
    }
    devState.state = 'starting'
    logger?.info?.('dsh-assistant: 启动内置 Mac 本机耳朵原生采集器（强制内置麦 + 系统音频回环混音）')

    let proc
    try {
      proc = spawnImpl(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      devState.state = 'error'
      devState.lastError = { code: 'spawn_failed', message: err?.message ?? String(err), at: iso() }
      logger?.warn?.(`dsh-assistant: 拉起 Mac 音频采集器失败: ${devState.lastError.message}`)
      scheduleRestart()
      return
    }

    child = proc
    proc.stdin?.on('error', (err) => {
      const code = err?.code || err?.message || String(err)
      logger?.debug?.(`dsh-assistant: Mac 音频采集器 stdin 错误（已忽略）: ${code}`)
    })
    proc.stdout?.on('error', (err) => {
      logger?.debug?.(`dsh-assistant: Mac 音频采集器 stdout 错误: ${err?.message ?? err}`)
    })
    proc.stderr?.on('error', (err) => {
      logger?.debug?.(`dsh-assistant: Mac 音频采集器 stderr 错误: ${err?.message ?? err}`)
    })
    proc.stderr?.on('data', (buf) => {
      const text = String(buf).trim()
      if (text) logger?.debug?.(`dsh-assistant: [mac-audio] ${text.slice(-300)}`)
    })

    const procRl = createInterface({ input: proc.stdout })
    rl = procRl
    procRl.on('line', (line) => {
      if (child !== proc) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 忽略非 JSON Mac 音频采集行: ${err?.message ?? err}`)
        return
      }
      handleEvent(msg)
    })

    proc.on('error', (err) => {
      if (child !== proc) return
      devState.lastError = { code: 'process_error', message: err.message, at: iso() }
      logger?.warn?.(`dsh-assistant: Mac 音频采集器进程异常: ${err.message}`)
    })

    proc.on('exit', (code, signal) => {
      try { procRl.close() } catch (err) {
        logger?.debug?.(`dsh-assistant: 关闭 Mac 音频 readline 异常: ${err?.message ?? err}`)
      }
      if (rl === procRl) rl = null
      if (child !== proc) return
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
      child = null
      devState.ready = false
      devState.capturing = false
      devState.captureReady = false
      devState.captureMode = MAC_CAPTURE_MODES.OFF
      devState.micActive = false
      devState.systemAudioActive = false
      devState.streaming = false
      if (activeStreamId) {
        const dangling = activeStreamId
        activeStreamId = null
        void hubCtx?.onStreamStop?.({ providerId: 'mac-audio', streamId: dangling, reason: 'collector_exit' })
      }
      resolveAllPending({ ok: false, capturing: false, error: `collector_exited(${code ?? signal})` })
      if (!stopped) {
        logger?.warn?.(`dsh-assistant: Mac 音频采集器意外退出（code=${code}，signal=${signal}），准备退避重连`)
        scheduleRestart()
        emitListenerEvent({ kind: 'collector_exit', code, signal })
        hubCtx?.notify?.({ kind: 'mac_audio_state', state: devState.state })
      }
    })
  }

  async function stopCollector() {
    stopped = true
    clearTimers()
    resolveAllPending({ ok: false, capturing: false, error: 'stopped' })
    const proc = child
    if (!proc) return
    sendCommand({ kind: 'shutdown', reason: 'host_stop' })
    await Promise.race([
      new Promise((done) => proc.once('exit', done)),
      new Promise((done) => setTimeout(done, 2_500)),
    ])
    if (proc.exitCode === null && !proc.killed) {
      try { proc.kill('SIGTERM') } catch (err) {
        logger?.debug?.(`dsh-assistant: 终止 Mac 音频采集器 SIGTERM 异常: ${err?.message ?? err}`)
      }
    }
    if (child === proc) {
      child = null
      if (rl) {
        try { rl.close() } catch (err) {
          logger?.debug?.(`dsh-assistant: 关闭 Mac 音频 readline 异常: ${err?.message ?? err}`)
        }
        rl = null
      }
    }
    devState.ready = false
    devState.capturing = false
    devState.captureReady = false
    devState.streaming = false
    devState.state = 'idle'
  }

  async function setCaptureMode(mode, { reason = 'arbiter', enableSystemAudio = true, timeoutMs = 6_000 } = {}) {
    const targetMode = normalizeCaptureMode(mode)
    desiredMode = targetMode
    devState.desiredCaptureMode = targetMode
    if (enableSystemAudio !== undefined && enableSystemAudio !== null) {
      desiredSystemAudio = enableSystemAudio !== false
    }

    if (targetMode === MAC_CAPTURE_MODES.OFF) {
      return stopCapture({ reason, timeoutMs })
    }
    if (!enableNativeCapture || platform !== 'darwin') {
      return { ok: false, capturing: false, captureMode: MAC_CAPTURE_MODES.OFF, micActive: false, systemAudioActive: false, skipped: 'native_capture_disabled' }
    }
    if (!isMacAudioProviderEnabled(hubCtx?.settings?.() ?? {})) {
      return { ok: false, capturing: false, captureMode: MAC_CAPTURE_MODES.OFF, micActive: false, systemAudioActive: false, skipped: 'disabled' }
    }
    if (desiredMuted) {
      return { ok: true, capturing: false, captureMode: MAC_CAPTURE_MODES.OFF, micActive: false, systemAudioActive: false, muted: true }
    }
    if (!isProcAlive(child) && started && !stopped) {
      spawnCollector()
    }
    if (!isProcAlive(child)) {
      return { ok: false, capturing: false, captureMode: MAC_CAPTURE_MODES.OFF, micActive: false, systemAudioActive: false, error: 'collector_unavailable' }
    }
    if (!helperSupportsSetCaptureMode) {
      if (targetMode === MAC_CAPTURE_MODES.MIC_AND_SYSTEM) {
        return sendRequest({ kind: 'start_capture', reason, enableSystemAudio: desiredSystemAudio }, { timeoutMs })
      }
      // Older helper binary without set_capture_mode: safely release mic to standby
      return sendRequest({ kind: 'stop_capture', reason }, { timeoutMs })
    }
    const filterCfg = syncFilterStateFromSettings()
    return sendRequest({
      kind: 'set_capture_mode',
      mode: targetMode,
      reason,
      enableSystemAudio: desiredSystemAudio,
      excludeMusicApps: filterCfg.excludeMusicApps,
      excludedBundleIds: filterCfg.excludedBundleIds,
    }, { timeoutMs })
  }

  async function setSystemAudioFilter({ excludeMusicApps, excludedBundleIds } = {}, { timeoutMs = 4_000 } = {}) {
    const curFilter = resolveSystemAudioFilter()
    const nextEnabled = typeof excludeMusicApps === 'boolean' ? excludeMusicApps : curFilter.excludeMusicApps
    const nextList = Array.isArray(excludedBundleIds)
      ? [...new Set(excludedBundleIds.map((s) => String(s ?? '').trim()).filter(Boolean))]
      : curFilter.excludedBundleIds
    devState.excludeMusicApps = nextEnabled
    devState.excludedSystemAudioApps = nextList
    lastFilterSignature = JSON.stringify({ excludeMusicApps: nextEnabled, excludedBundleIds: nextList })
    if (!isProcAlive(child) || !helperSupportsSystemAudioFilter) {
      return { ok: true, excludeMusicApps: nextEnabled, excludedApps: [...devState.excludedApps], excludedProcessCount: devState.excludedProcessCount }
    }
    return sendRequest({
      kind: 'set_system_audio_filter',
      excludeMusicApps: nextEnabled,
      excludedBundleIds: nextList,
    }, { timeoutMs })
  }

  async function startCapture({ reason = 'arbiter', enableSystemAudio = true, timeoutMs = 6_000 } = {}) {
    return setCaptureMode(MAC_CAPTURE_MODES.MIC_AND_SYSTEM, { reason, enableSystemAudio, timeoutMs })
  }

  async function stopCapture({ reason = 'arbiter_handoff', timeoutMs = 4_000 } = {}) {
    desiredMode = MAC_CAPTURE_MODES.OFF
    devState.desiredCaptureMode = MAC_CAPTURE_MODES.OFF
    if (!isProcAlive(child)) {
      devState.capturing = false
      devState.captureReady = false
      devState.captureMode = MAC_CAPTURE_MODES.OFF
      devState.micActive = false
      devState.systemAudioActive = false
      devState.streaming = false
      if (!devState.muted) devState.state = 'standby'
      return { ok: true, capturing: false, captureMode: MAC_CAPTURE_MODES.OFF, micActive: false, systemAudioActive: false }
    }
    const res = await sendRequest({ kind: 'stop_capture', reason }, { timeoutMs })
    devState.capturing = false
    devState.captureReady = false
    devState.captureMode = MAC_CAPTURE_MODES.OFF
    devState.micActive = false
    devState.systemAudioActive = false
    return res
  }

  async function setMute(muted, { reason = 'manual_mute', timeoutMs = 4_000 } = {}) {
    desiredMuted = Boolean(muted)
    devState.muted = desiredMuted
    if (desiredMuted) {
      devState.capturing = false
      devState.captureReady = false
      devState.captureMode = MAC_CAPTURE_MODES.OFF
      devState.micActive = false
      devState.systemAudioActive = false
      devState.state = 'muted'
    }
    if (!isProcAlive(child)) {
      return { ok: true, capturing: false, captureMode: MAC_CAPTURE_MODES.OFF, micActive: false, systemAudioActive: false, muted: desiredMuted }
    }
    return sendRequest({ kind: 'set_mute', muted: desiredMuted, reason }, { timeoutMs })
  }

  function reconcile(cfg) {
    const enabled = started && isMacAudioProviderEnabled(cfg) && enableNativeCapture && platform === 'darwin'
    const filterCfg = syncFilterStateFromSettings(cfg)
    const nextSig = JSON.stringify(filterCfg)
    devState.helperAvailable = platform === 'darwin' && macAudioHelperAvailable(effectiveHelperPath())
    if (enabled) {
      if (stopped) {
        stopped = false
        lastFilterSignature = nextSig
        spawnCollector()
      } else if (!isProcAlive(child) && !restartTimer) {
        lastFilterSignature = nextSig
        spawnCollector()
      } else if (isProcAlive(child) && helperSupportsSystemAudioFilter && nextSig !== lastFilterSignature) {
        lastFilterSignature = nextSig
        sendCommand({
          kind: 'set_system_audio_filter',
          excludeMusicApps: filterCfg.excludeMusicApps,
          excludedBundleIds: filterCfg.excludedBundleIds,
        })
      }
    } else if (!stopped || child) {
      void stopCollector()
    }
  }

  return defineAudioSourceProvider({
    id: 'mac-audio',
    name: 'Mac 本机耳朵（内置麦+系统音频）',
    kind: 'native_mac_audio',
    modes: ['realtime_stream'],
    description: '强制锁定 Mac 内置麦克风并混音系统音频回环（抗蓝牙 HFP 降级、静音零唤醒、锁屏自动挂起）',
    isEnabled: isMacAudioProviderEnabled,
    async start(ctx) {
      hubCtx = ctx
      started = true
      reconcile(ctx.settings())
    },
    async stop() {
      started = false
      desiredMode = MAC_CAPTURE_MODES.OFF
      devState.desiredCaptureMode = MAC_CAPTURE_MODES.OFF
      await stopCollector()
    },
    async refreshSettings(cfg, ctx) {
      if (ctx) hubCtx = ctx
      reconcile(cfg)
    },
    status() {
      const cfg = hubCtx?.settings?.() ?? {}
      const enabled = isMacAudioProviderEnabled(cfg)
      const helperOk = platform === 'darwin' && macAudioHelperAvailable(effectiveHelperPath())
      let effectiveState = devState.state
      if (!enabled) effectiveState = 'disabled'
      else if (platform !== 'darwin') effectiveState = 'unavailable'
      else if (enableNativeCapture && !helperOk) effectiveState = 'unavailable'
      else if (!enableNativeCapture) effectiveState = 'idle'
      return {
        ...devState,
        state: effectiveState,
        helperAvailable: helperOk,
      }
    },
    controls: {
      isNativeEnabled: () => Boolean(enableNativeCapture && platform === 'darwin'),
      setCaptureMode,
      setSystemAudioFilter,
      startCapture,
      stopCapture,
      setMute,
      captureMode: () => devState.captureMode,
      isCapturing: () => Boolean(devState.capturing),
      isMicActive: () => Boolean(devState.micActive),
      isSystemAudioActive: () => Boolean(devState.systemAudioActive),
      isCaptureReady: () => Boolean(devState.captureReady || devState.capturing),
      isMuted: () => Boolean(devState.muted),
      isSuspended: () => Boolean(devState.suspended),
      subscribe(fn) {
        eventListeners.add(fn)
        return () => eventListeners.delete(fn)
      },
    },
  })
}
