/**
 * workbench-audio-arbiter —— 「无感连续双耳」正交双轨自动仲裁状态机。
 *
 * 正交双轨架构（物理环境麦互斥 × Mac 系统音频独立常驻并行，默认启用，零多余开关）：
 *  1. `MAC_FALLBACK`：不同地 / A1 BLE 未连接 / 休眠 / 断连 / 待自然开录 → Mac `mic_and_system`（内置麦+系统音频混音）兜底；
 *  2. `A1_SYNCING_MAC_COVER`：同地连上 BLE 且检测到未同步数据 → Make-Before-Break 先确保 Mac `mic_and_system` 出流承接 →
 *     经 0x0100 暂歇 A1 封口 → 专心拉完离线录音并实时报进度 → 清零后经 0x0100 拉起 A1 新实时流；
 *  3. `A1_LIVE_PRIMARY`：同地且未同步为 0，收到 A1 实时流首帧 0x0117 后保持 ~500ms 重叠防丢字 →
 *     立即将 Mac 热切换为 `system_only`（瞬间释放 Mac 内置麦克风灭系统橙点，同时保持 Process Tap 系统音频不断流，
 *     与 A1 物理环境收音双轨并行）；A1 空闲停录且未静音时自动经 0x0100 保活；
 *  4. `MUTED`：一键临时静音态 → 立即释放 Mac 麦克风与系统音频（`off`）并抑制实时流落库，一键恢复自动仲裁。
 *
 * 容错与安全降级：
 *  - A1 断连或实时流中断 1–2 秒内自动回切 `MAC_FALLBACK`（热切回 `mic_and_system`，不重启 Process Tap）；
 *  - 若系统不支持 Process Tap 或未授权系统音频，`system_only` 优雅待命不报错，不影响 A1 主耳与 Mac 麦兜底；
 *  - 若硬件固件拒收 0x0100 远程启停，自动记录并降级为等待卡片自然停录/开录后切耳，绝不卡死或漏录。
 */

export const ARBITER_STATES = Object.freeze({
  MAC_FALLBACK: 'MAC_FALLBACK',
  A1_SYNCING_MAC_COVER: 'A1_SYNCING_MAC_COVER',
  A1_LIVE_PRIMARY: 'A1_LIVE_PRIMARY',
  MUTED: 'MUTED',
})

const REASON_LABELS = Object.freeze({
  startup_mac_fallback: 'Mac 本机耳朵自动兜底就绪',
  a1_disconnected: 'A1 蓝牙已断开，已瞬切 Mac 兜底',
  a1_stream_stalled: 'A1 实时流中断，已瞬切 Mac 兜底',
  a1_unsynced_files: '检测到 A1 卡内有未同步录音，Mac 顶班承接中',
  a1_midstream_head_gap: '检测到当前录音存在断连开头缺口，Mac 顶班并封口补齐中',
  a1_post_stream_sync: 'A1 录音结束，Mac 顶班补拉未同步段',
  a1_live_handoff: 'A1 负责现场收音（已释放 Mac 麦克风）',
  a1_sync_complete_handoff: 'A1 离线同步已清零，已切回 A1 主耳（已释放 Mac 麦克风）',
  a1_remote_start_unsupported: 'A1 固件暂不支持远程开录，Mac 持续兜底直至卡片开始录音',
  a1_remote_stop_unsupported: 'A1 固件暂不支持远程停录，待卡片自然停录后自动同步',
  a1_standby_mac_cover: 'A1 已连接待机，Mac 耳朵持续承接现场',
  a1_idle_keepalive_retry: 'A1 停录待机，已尝试自动续录并由 Mac 兜底承接',
  manual_mute: '已手动临时静音（麦克风与系统音频已释放）',
  manual_unmute: '已恢复自动双耳仲裁',
  mac_power_suspended: '锁屏/合盖已自动挂起（麦克风与系统音频已释放）',
})

function labelForState(state, activeEar, parallelSystemAudioActive = false) {
  if (state === ARBITER_STATES.MUTED) return '已静音'
  if (state === ARBITER_STATES.A1_LIVE_PRIMARY) {
    return parallelSystemAudioActive ? 'A1 卡片（现场）+ Mac 系统音频（并行）' : 'A1 卡片'
  }
  if (state === ARBITER_STATES.A1_SYNCING_MAC_COVER) return 'Mac 顶班同步中'
  if (activeEar === 'a1-ble') {
    return parallelSystemAudioActive ? 'A1 卡片（现场）+ Mac 系统音频（并行）' : 'A1 卡片'
  }
  return 'Mac 兜底'
}

export function createAudioArbiter({
  getA1Controls = () => null,
  getMacControls = () => null,
  onStateChange = () => {},
  logger = console,
  now = () => Date.now(),
  overlapMs = 500,
  recordStopWaitMs = 3_000,
  recordStartWaitMs = 4_000,
  inventoryGraceMs = 800,
  streamStallMs = 4_500,
  headGapThresholdMs = 15_000,
  headGapSeqThreshold = 400,
  keepaliveCooldownMs = 3_000,
  watchdogIntervalMs = 600,
  macReconcileCooldownMs = 2_000,
} = {}) {
  const iso = (ms = now()) => new Date(ms).toISOString()

  let started = false
  let state = ARBITER_STATES.MAC_FALLBACK
  let activeEar = 'mac-audio'
  let reason = 'startup_mac_fallback'
  let muted = false
  let handoffInProgress = false
  let syncInFlight = false
  let deferredSyncWaitingNaturalStop = false
  let remoteRecordControlSupported = null // null=unknown, true=supported, false=unsupported
  let syncProgress = null
  let lastSwitchAt = null
  let lastA1PcmWallMs = 0
  let stalledAtPcmMs = 0
  let lastKeepaliveAt = 0
  let lastMacReconcileAt = 0
  let lastWatchdogRealWallMs = 0
  let watchdogActionInFlight = false
  let macCoverInFlight = false
  let generation = 0

  let overlapTimer = null
  let inventoryTimer = null
  let watchdogTimer = null
  let streamStopWaiters = []
  let firstFrameWaiters = []

  const handledHeadGapFids = new Set()
  const pendingHeadGapFids = new Set()
  const recentTransitions = []
  const unsubscribers = []

  function clearOverlapTimer() {
    if (overlapTimer) {
      clearTimeout(overlapTimer)
      overlapTimer = null
    }
    handoffInProgress = false
  }

  function clearInventoryTimer() {
    if (inventoryTimer) {
      clearTimeout(inventoryTimer)
      inventoryTimer = null
    }
  }

  function resolveWaiters(list, value) {
    const items = list.splice(0, list.length)
    for (const w of items) {
      clearTimeout(w.timer)
      w.resolve(value)
    }
  }

  function waitForA1StreamStop(timeoutMs) {
    const a1 = getA1Controls()
    if (!a1 || !a1.isStreaming()) return Promise.resolve(true)
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          streamStopWaiters = streamStopWaiters.filter((w) => w !== entry)
          resolve(false)
        }, timeoutMs),
      }
      entry.timer.unref?.()
      streamStopWaiters.push(entry)
    })
  }

  function waitForA1FirstFrame(timeoutMs) {
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: setTimeout(() => {
          firstFrameWaiters = firstFrameWaiters.filter((w) => w !== entry)
          resolve(false)
        }, timeoutMs),
      }
      entry.timer.unref?.()
      firstFrameWaiters.push(entry)
    })
  }

  function transition(nextState, nextEar, nextReason, extra = {}) {
    const changed = state !== nextState || activeEar !== nextEar || reason !== nextReason
    const prevState = state
    state = nextState
    activeEar = nextEar
    reason = nextReason
    if (changed) {
      lastSwitchAt = iso()
      recentTransitions.push({
        at: lastSwitchAt,
        from: prevState,
        to: nextState,
        activeEar: nextEar,
        reason: nextReason,
        ...extra,
      })
      if (recentTransitions.length > 12) recentTransitions.shift()
      logger?.info?.(`dsh-assistant: 双耳仲裁状态切换 ${prevState} -> ${nextState}（主耳=${nextEar}，原因=${nextReason}）`)
    }
    onStateChange(status())
  }

  function detectMidStreamHeadGap({ fid, startedAt, firstSequence }) {
    if (!fid || handledHeadGapFids.has(Number(fid))) return false
    const startMs = startedAt ? Date.parse(startedAt) : NaN
    const ageMs = Number.isFinite(startMs) ? (now() - startMs) : 0
    const highSeq = Number.isFinite(Number(firstSequence)) && Number(firstSequence) > headGapSeqThreshold
    const oldStart = ageMs > headGapThresholdMs
    return oldStart && (firstSequence === null || firstSequence === undefined || highSeq)
  }

  async function ensureMacCovering(coverReason) {
    const mac = getMacControls()
    if (!mac || muted) return { ok: false, capturing: false }
    if (typeof mac.setCaptureMode === 'function') {
      const curMode = mac.captureMode?.()
      const micOn = typeof mac.isMicActive === 'function' ? Boolean(mac.isMicActive()) : Boolean(mac.isCapturing?.())
      if (curMode === 'mic_and_system' && micOn) {
        return { ok: true, capturing: true, captureMode: 'mic_and_system' }
      }
      macCoverInFlight = true
      try {
        return await mac.setCaptureMode('mic_and_system', { reason: coverReason, enableSystemAudio: true })
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 切换 Mac 至内置麦+系统音频兜底失败（${coverReason}）: ${err?.message ?? err}`)
        return { ok: false, capturing: false, error: err?.message ?? String(err) }
      } finally {
        macCoverInFlight = false
      }
    }
    if (mac.isCapturing?.()) return { ok: true, capturing: true }
    macCoverInFlight = true
    try {
      return await mac.startCapture({ reason: coverReason, enableSystemAudio: true })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 启动 Mac 耳朵兜底失败（${coverReason}）: ${err?.message ?? err}`)
      return { ok: false, capturing: false, error: err?.message ?? String(err) }
    } finally {
      macCoverInFlight = false
    }
  }

  function isMacMicStillOpen(mac) {
    if (!mac) return false
    if (typeof mac.isMicActive === 'function' && mac.isMicActive()) return true
    if (typeof mac.captureMode === 'function' && mac.captureMode() === 'mic_and_system') return true
    return false
  }

  /**
   * 进入 A1_LIVE_PRIMARY 时立刻释放 Mac 内置麦克风（灭系统橙点），
   * 同时将 Mac 热切换至 `system_only` 保持系统音频 Process Tap 不断流并行监听；
   * 若底层采集器不支持 `setCaptureMode`，安全降级为 `stopCapture`。
   */
  async function switchMacToSystemOnly(releaseReason) {
    const mac = getMacControls()
    if (!mac || muted) return { ok: false, skipped: 'unavailable_or_muted' }
    if (typeof mac.setCaptureMode === 'function') {
      try {
        const res = await mac.setCaptureMode('system_only', { reason: releaseReason, enableSystemAudio: true })
        if (res && res.ok === false && !res.skipped && !res.muted) {
          logger?.warn?.(`dsh-assistant: 切换 Mac 至仅系统音频模式返回失败（${releaseReason}）: ${res.error || res.errorCode || 'unknown'}`)
        }
        return res
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 切换 Mac 至仅系统音频模式失败（${releaseReason}）: ${err?.message ?? err}`)
        return { ok: false, error: err?.message ?? String(err) }
      }
    }
    try {
      return await mac.stopCapture({ reason: releaseReason })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 释放 Mac 麦克风失败（${releaseReason}）: ${err?.message ?? err}`)
      return { ok: false, error: err?.message ?? String(err) }
    }
  }

  /**
   * Make-Before-Break 切入 A1 主耳：
   * 已收到 A1 首帧 0x0117 后保留 overlapMs (~500ms) 重叠防丢字，
   * 随后释放 Mac 内置麦克风（灭橙点）并热切 Mac 至 `system_only` 并行监听系统音频。
   */
  function scheduleHandoffToA1Primary(handoffReason = 'a1_live_handoff') {
    if (!started || muted || syncInFlight) return
    const a1 = getA1Controls()
    if (!a1?.isConnected?.() || !a1?.isStreaming?.()) return
    if (state === ARBITER_STATES.A1_LIVE_PRIMARY && !handoffInProgress) return
    if (overlapTimer) return

    const myGen = generation
    handoffInProgress = true
    onStateChange(status())

    const finishHandoff = async () => {
      overlapTimer = null
      handoffInProgress = false
      if (!started || muted || syncInFlight || myGen !== generation) return
      const curA1 = getA1Controls()
      if (!curA1?.isConnected?.() || !curA1?.isStreaming?.()) return
      lastA1PcmWallMs = now()
      transition(ARBITER_STATES.A1_LIVE_PRIMARY, 'a1-ble', handoffReason)
      await switchMacToSystemOnly('handoff_to_a1')
      onStateChange(status())
    }

    if (overlapMs <= 0) {
      void finishHandoff()
      return
    }
    overlapTimer = setTimeout(() => {
      void finishHandoff()
    }, overlapMs)
    overlapTimer.unref?.()
  }

  /**
   * 核心 Make-Before-Break 离线同步编排：
   *  1. 先确保 Mac 耳朵已出流承接现场；
   *  2. 若 A1 正在录则经 0x0100 暂歇封口使未同步段闭环落盘（固件拒收则平滑降级）；
   *  3. 专心拉完所有未同步段并实时更新进度；
   *  4. 同步清零后经 0x0100 立即拉起 A1 新实时流并等首帧 + 重叠后切回 A1_LIVE_PRIMARY。
   */
  async function runSyncWithMacCover({ syncReason = 'a1_unsynced_files', sealActiveStream = false, targetHeadGapFid = null } = {}) {
    if (!started || muted || syncInFlight) return
    const a1 = getA1Controls()
    if (!a1?.isConnected?.()) return

    const myGen = generation
    syncInFlight = true
    clearOverlapTimer()
    clearInventoryTimer()
    deferredSyncWaitingNaturalStop = false

    try {
      // Step 1: Make-Before-Break — 先建后断，确保 Mac 耳朵先承接现场
      transition(ARBITER_STATES.A1_SYNCING_MAC_COVER, 'mac-audio', syncReason)
      await ensureMacCovering('a1_sync_cover')
      if (!started || muted || myGen !== generation || !a1.isConnected()) {
        if (!muted && started && myGen === generation) {
          transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
        }
        return
      }

      // Step 2: 若 A1 正在录音，先发 0x0100 暂歇封口（固件不接受则安全降级，绝不卡死）
      if (sealActiveStream || a1.isStreaming()) {
        const stopRes = await a1.recordStop({ reason: 'arbiter_sync_seal' })
        if (!started || muted || myGen !== generation) return
        if (stopRes?.unsupported) {
          remoteRecordControlSupported = false
          deferredSyncWaitingNaturalStop = true
          if (targetHeadGapFid) pendingHeadGapFids.add(Number(targetHeadGapFid))
          logger?.info?.('dsh-assistant: A1 固件暂不支持远程停录，平滑降级为等待自然停录后同步')
          syncInFlight = false
          if (a1.isConnected() && a1.isStreaming()) {
            scheduleHandoffToA1Primary('a1_remote_stop_unsupported')
          } else {
            transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_remote_stop_unsupported')
          }
          return
        }
        if (stopRes?.accepted || stopRes?.alreadyInState) {
          remoteRecordControlSupported = true
          if (targetHeadGapFid) handledHeadGapFids.add(Number(targetHeadGapFid))
          await waitForA1StreamStop(recordStopWaitMs)
        }
      }

      if (!started || muted || myGen !== generation) return
      if (!a1.isConnected()) {
        transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
        return
      }

      // 如果卡片仍然在流中（例如硬件按键又开了录），避免硬撞 409，延后到自然停录
      if (a1.isStreaming()) {
        deferredSyncWaitingNaturalStop = true
        syncInFlight = false
        scheduleHandoffToA1Primary('a1_live_handoff')
        return
      }

      // Step 3: 专心拉完所有未同步离线录音
      const syncRes = await a1.syncOffline({ reason: syncReason })
      syncProgress = null
      if (!started || muted || myGen !== generation) return

      if (!a1.isConnected()) {
        transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
        return
      }

      if (syncRes?.deferred === 'recording_conflict' || syncRes?.deferred === 'streaming_active') {
        deferredSyncWaitingNaturalStop = true
        syncInFlight = false
        if (a1.isStreaming()) scheduleHandoffToA1Primary('a1_live_handoff')
        else transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_standby_mac_cover')
        return
      }

      if (targetHeadGapFid) {
        pendingHeadGapFids.delete(Number(targetHeadGapFid))
        handledHeadGapFids.add(Number(targetHeadGapFid))
      }

      // Step 4: 同步清零后立即经 0x0100 拉起 A1 新实时流，等首帧 + ~500ms 重叠后释放 Mac
      syncInFlight = false
      await promoteA1ToPrimary({ promoteReason: 'a1_sync_complete_handoff' })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 双耳同步编排异常（已由 Mac 兜底）: ${err?.message ?? err}`)
      syncProgress = null
      syncInFlight = false
      if (started && !muted && myGen === generation) {
        await ensureMacCovering('a1_sync_error_fallback')
        transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_standby_mac_cover')
      }
    } finally {
      syncInFlight = false
    }
  }

  /**
   * 尝试将 A1 拉入主耳实时流（若空闲则经 0x0100 启动录音；若固件拒收则由 Mac 继续安全兜底）。
   */
  async function promoteA1ToPrimary({ promoteReason = 'a1_live_handoff' } = {}) {
    if (!started || muted || syncInFlight) return
    const a1 = getA1Controls()
    if (!a1?.isConnected?.()) {
      await ensureMacCovering('a1_not_connected')
      transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
      return
    }

    const myGen = generation
    if (a1.isStreaming()) {
      scheduleHandoffToA1Primary(promoteReason)
      return
    }

    // 卡片连接但空闲：若未确认固件拒收，尝试经 0x0100 自动拉起录音
    if (remoteRecordControlSupported !== false) {
      const waitFrame = waitForA1FirstFrame(recordStartWaitMs)
      lastKeepaliveAt = now()
      const startRes = await a1.recordStart({ reason: promoteReason })
      if (!started || muted || myGen !== generation) return

      if (startRes?.unsupported) {
        remoteRecordControlSupported = false
        logger?.info?.('dsh-assistant: A1 固件暂不支持远程开录，保持 Mac 耳朵兜底等待卡片开录')
        await ensureMacCovering('a1_remote_start_unsupported')
        transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_remote_start_unsupported')
        return
      }
      if (startRes?.accepted || startRes?.alreadyInState) {
        remoteRecordControlSupported = true
        const gotFrame = await waitFrame
        if (!started || muted || myGen !== generation) return
        if (gotFrame || a1.isStreaming()) {
          scheduleHandoffToA1Primary(promoteReason)
          return
        }
      }
    }

    // 卡片仍未出流：保持 Mac 兜底，绝不出现失聪空窗
    await ensureMacCovering('a1_standby_mac_cover')
    transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_standby_mac_cover')
  }

  function handleA1Event(ev) {
    if (!started || !ev) return
    const a1 = getA1Controls()

    switch (ev.kind) {
      case 'connected': {
        if (muted) return
        clearInventoryTimer()
        // 等待 native-a1 连接后自动发出的 offline_inventory；若旧采集器未发则兜底检查
        inventoryTimer = setTimeout(() => {
          inventoryTimer = null
          if (!started || muted || syncInFlight) return
          if (!a1?.isConnected?.()) return
          if (a1.isStreaming()) {
            scheduleHandoffToA1Primary('a1_live_handoff')
          } else {
            void promoteA1ToPrimary({ promoteReason: 'a1_live_handoff' })
          }
        }, inventoryGraceMs)
        inventoryTimer.unref?.()
        break
      }

      case 'offline_inventory': {
        clearInventoryTimer()
        if (muted || syncInFlight) return
        const inv = ev.inventory ?? {}
        const pending = Number(inv.pendingCount ?? 0)
        if (inv.ok && pending > 0) {
          void runSyncWithMacCover({
            syncReason: inv.triggerReason === 'post_stream_stop' ? 'a1_post_stream_sync' : 'a1_unsynced_files',
            sealActiveStream: Boolean(inv.streaming || a1?.isStreaming?.()),
          })
          return
        }
        if (inv.conflict && a1?.isStreaming?.()) {
          // 录音态查列表遇 409：若远程停录可用且怀疑有历史缺口则暂不动，保持实时流并在自然停录后补拉
          deferredSyncWaitingNaturalStop = true
          scheduleHandoffToA1Primary('a1_live_handoff')
          return
        }
        // 未同步清零：若正在流则切入 A1 主耳，否则自动拉起 A1 录音
        if (a1?.isConnected?.()) {
          void promoteA1ToPrimary({ promoteReason: 'a1_live_handoff' })
        }
        break
      }

      case 'offline_sync_progress': {
        syncProgress = ev.progress ? { ...ev.progress } : null
        onStateChange(status())
        break
      }

      case 'offline_sync_result': {
        syncProgress = null
        onStateChange(status())
        break
      }

      case 'stream_start': {
        lastA1PcmWallMs = now()
        stalledAtPcmMs = 0
        if (muted) return
        if (syncInFlight) return
        // 检测当前正在录的 fid 是否存在断连期间的开头缺口
        if (detectMidStreamHeadGap({ fid: ev.fid, startedAt: ev.startedAt, firstSequence: ev.firstSequence })) {
          if (remoteRecordControlSupported !== false) {
            void runSyncWithMacCover({
              syncReason: 'a1_midstream_head_gap',
              sealActiveStream: true,
              targetHeadGapFid: ev.fid,
            })
            return
          }
          pendingHeadGapFids.add(Number(ev.fid))
          deferredSyncWaitingNaturalStop = true
        }
        break
      }

      case 'first_pcm_frame': {
        lastA1PcmWallMs = now()
        stalledAtPcmMs = 0
        resolveWaiters(firstFrameWaiters, true)
        if (muted || syncInFlight) return
        if (detectMidStreamHeadGap({ fid: ev.fid, startedAt: null, firstSequence: ev.firstSequence })) {
          if (remoteRecordControlSupported !== false) {
            void runSyncWithMacCover({
              syncReason: 'a1_midstream_head_gap',
              sealActiveStream: true,
              targetHeadGapFid: ev.fid,
            })
            return
          }
          pendingHeadGapFids.add(Number(ev.fid))
          deferredSyncWaitingNaturalStop = true
        }
        scheduleHandoffToA1Primary('a1_live_handoff')
        break
      }

      case 'pcm_heartbeat': {
        const atMs = Number.isFinite(Number(ev.atMs)) ? Number(ev.atMs) : now()
        lastA1PcmWallMs = Math.max(lastA1PcmWallMs, atMs)
        if (muted || syncInFlight) return
        if (
          state === ARBITER_STATES.MAC_FALLBACK
          && !handoffInProgress
          && a1?.isConnected?.()
          && a1?.isStreaming?.()
          && (stalledAtPcmMs === 0 || lastA1PcmWallMs > stalledAtPcmMs)
        ) {
          stalledAtPcmMs = 0
          scheduleHandoffToA1Primary('a1_live_handoff')
        }
        break
      }

      case 'stream_stop': {
        clearOverlapTimer()
        stalledAtPcmMs = 0
        resolveWaiters(streamStopWaiters, true)
        if (muted) return
        if (syncInFlight) return

        const isDisconnect = ev.reason === 'disconnect' || ev.reason === 'collector_exit' || !a1?.isConnected?.()
        if (isDisconnect) {
          void (async () => {
            await ensureMacCovering('a1_disconnect_failover')
            if (started && !muted) {
              transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
            }
          })()
          return
        }

        // A1 仍连着但停录了：先立即开 Mac 兜底，防止任何失聪空窗
        void (async () => {
          const myGen = generation
          await ensureMacCovering('a1_stream_stop_cover')
          if (!started || muted || myGen !== generation) return

          const hadGaps = Number(ev.gapCount ?? 0) > 0
          const hadHeadGap = ev.fid && pendingHeadGapFids.has(Number(ev.fid))
          if (deferredSyncWaitingNaturalStop || hadGaps || hadHeadGap) {
            deferredSyncWaitingNaturalStop = false
            await runSyncWithMacCover({
              syncReason: 'a1_post_stream_sync',
              sealActiveStream: false,
              targetHeadGapFid: hadHeadGap ? ev.fid : null,
            })
            return
          }

          // 若 A1 空闲停录且未处于手动静音态，自动经 0x0100 保持录音态（带防抖冷却）
          if (remoteRecordControlSupported !== false && (now() - lastKeepaliveAt) >= keepaliveCooldownMs) {
            transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_idle_keepalive_retry')
            await promoteA1ToPrimary({ promoteReason: 'a1_live_handoff' })
            return
          }

          transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_standby_mac_cover')
        })()
        break
      }

      case 'disconnected': {
        generation += 1
        clearOverlapTimer()
        clearInventoryTimer()
        syncProgress = null
        syncInFlight = false
        stalledAtPcmMs = 0
        resolveWaiters(streamStopWaiters, false)
        resolveWaiters(firstFrameWaiters, false)
        if (muted) {
          onStateChange(status())
          return
        }
        void (async () => {
          await ensureMacCovering('a1_disconnect_failover')
          if (started && !muted) {
            transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
          }
        })()
        break
      }

      default:
        break
    }
  }

  function handleMacEvent(ev) {
    if (!started || !ev) return
    if (ev.kind === 'system_power_event') {
      if (ev.suspended && state === ARBITER_STATES.MAC_FALLBACK) {
        reason = 'mac_power_suspended'
      } else if (!ev.suspended && reason === 'mac_power_suspended') {
        reason = 'startup_mac_fallback'
      }
      onStateChange(status())
      return
    }
    if (ev.kind === 'state' || ev.kind === 'ready' || ev.kind === 'capture_ready') {
      const a1 = getA1Controls()
      const mac = getMacControls()
      if (
        state === ARBITER_STATES.A1_LIVE_PRIMARY
        && !muted
        && !syncInFlight
        && !handoffInProgress
        && !watchdogActionInFlight
        && !macCoverInFlight
        && a1?.isConnected?.()
        && a1?.isStreaming?.()
        && mac?.isNativeEnabled?.()
        && isMacMicStillOpen(mac)
        && (now() - lastMacReconcileAt) >= macReconcileCooldownMs
      ) {
        lastMacReconcileAt = now()
        watchdogActionInFlight = true
        void (async () => {
          try {
            await switchMacToSystemOnly('mac_event_reconcile_system_only')
            if (started) onStateChange(status())
          } finally {
            watchdogActionInFlight = false
          }
        })()
      }
      onStateChange(status())
    }
  }

  function runWatchdogTick({ fromInterval = false } = {}) {
    if (fromInterval) {
      const realWall = Date.now()
      const drift = lastWatchdogRealWallMs > 0 ? (realWall - lastWatchdogRealWallMs) : 0
      lastWatchdogRealWallMs = realWall
      // 若宿主休眠或事件循环卡顿刚恢复，给 A1 一个缓冲窗口送达排队帧，避免假判流中断
      if (drift > Math.max(3_000, watchdogIntervalMs * 4)) {
        lastA1PcmWallMs = now()
        return
      }
    }
    if (!started || muted || syncInFlight || watchdogActionInFlight) return

    const a1 = getA1Controls()
    const mac = getMacControls()
    const primary = a1?.getPrimaryStatus?.() ?? null
    const lastPcmFromDevice = primary?.lastPcmAt ? Date.parse(primary.lastPcmAt) : 0
    const latestPcmMs = Math.max(lastA1PcmWallMs, Number.isFinite(lastPcmFromDevice) ? lastPcmFromDevice : 0)

    if (state === ARBITER_STATES.A1_LIVE_PRIMARY) {
      if (!a1?.isConnected?.()) {
        logger?.info?.('dsh-assistant: 看门狗检测到 A1 断连，立即回切 Mac 本机兜底')
        watchdogActionInFlight = true
        void (async () => {
          try {
            await ensureMacCovering('a1_watchdog_disconnect')
            if (started && !muted && state === ARBITER_STATES.A1_LIVE_PRIMARY) {
              transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_disconnected')
            }
          } finally {
            watchdogActionInFlight = false
          }
        })()
        return
      }

      if (!a1.isStreaming() || (latestPcmMs > 0 && (now() - latestPcmMs) > streamStallMs)) {
        stalledAtPcmMs = latestPcmMs || now()
        logger?.info?.(`dsh-assistant: 看门狗检测到 A1 实时流中断（>${streamStallMs}ms 无新帧），无缝回切 Mac 兜底`)
        watchdogActionInFlight = true
        void (async () => {
          try {
            await ensureMacCovering('a1_watchdog_stall')
            if (started && !muted && state === ARBITER_STATES.A1_LIVE_PRIMARY) {
              transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'a1_stream_stalled')
            }
          } finally {
            watchdogActionInFlight = false
          }
        })()
        return
      }

      // A1 主耳健康推流期间，若 Mac 仍滞留在 mic_and_system / 占用麦克风（例如切换超时或重启回落），主动纠偏切回 system_only
      if (!handoffInProgress && mac?.isNativeEnabled?.() && isMacMicStillOpen(mac) && (now() - lastMacReconcileAt) >= macReconcileCooldownMs) {
        lastMacReconcileAt = now()
        logger?.warn?.('dsh-assistant: A1 实时推流期间检测到 Mac 仍占用麦克风，自动纠偏切换至 system_only')
        watchdogActionInFlight = true
        void (async () => {
          try {
            await switchMacToSystemOnly('arbiter_reconcile_system_only')
            if (started) onStateChange(status())
          } finally {
            watchdogActionInFlight = false
          }
        })()
      }
      return
    }

    // 处于 MAC_FALLBACK 时，若 A1 已恢复持续推流且有比上次中断更新的新鲜 PCM 帧，自动收回 A1_LIVE_PRIMARY 并释放 Mac 麦克风
    if (
      state === ARBITER_STATES.MAC_FALLBACK
      && !handoffInProgress
      && a1?.isConnected?.()
      && a1?.isStreaming?.()
      && latestPcmMs > 0
      && (now() - latestPcmMs) <= streamStallMs
      && (stalledAtPcmMs === 0 || latestPcmMs > stalledAtPcmMs)
    ) {
      stalledAtPcmMs = 0
      logger?.info?.('dsh-assistant: 看门狗检测到 A1 实时流持续活跃，自动收回 A1_LIVE_PRIMARY 并热切 Mac 至 system_only')
      scheduleHandoffToA1Primary('a1_live_handoff')
    }
  }

  async function setMuted(nextMuted, { muteReason = null } = {}) {
    const target = Boolean(nextMuted)
    generation += 1
    clearOverlapTimer()
    clearInventoryTimer()
    resolveWaiters(streamStopWaiters, false)
    resolveWaiters(firstFrameWaiters, false)

    const a1 = getA1Controls()
    const mac = getMacControls()

    if (target) {
      muted = true
      syncInFlight = false
      syncProgress = null
      a1?.setLiveIngestSuppressed?.(true)
      await mac?.setMute?.(true, { reason: muteReason || 'manual_mute' })
      transition(ARBITER_STATES.MUTED, 'none', muteReason || 'manual_mute')
      return status()
    }

    muted = false
    a1?.setLiveIngestSuppressed?.(false)
    await mac?.setMute?.(false, { reason: muteReason || 'manual_unmute' })

    if (!started) {
      transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'manual_unmute')
      return status()
    }

    // 恢复自动双耳仲裁：立刻根据当前 A1 状态决定走主耳、同步顶班还是 Mac 兜底
    if (a1?.isConnected?.()) {
      const inv = await a1.listOffline({ reason: 'unmute_check' }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 恢复收音时检查 A1 离线列表异常: ${err?.message ?? err}`)
        return { ok: false, pendingCount: 0 }
      })
      if (inv?.ok && Number(inv.pendingCount ?? 0) > 0) {
        void runSyncWithMacCover({ syncReason: 'a1_unsynced_files', sealActiveStream: Boolean(a1.isStreaming()) })
        return status()
      }
      if (a1.isStreaming()) {
        lastA1PcmWallMs = now()
        transition(ARBITER_STATES.A1_LIVE_PRIMARY, 'a1-ble', 'manual_unmute')
        await switchMacToSystemOnly('unmute_a1_already_live')
        onStateChange(status())
        return status()
      }
      await ensureMacCovering('unmute_promote_cover')
      transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'manual_unmute')
      void promoteA1ToPrimary({ promoteReason: 'a1_live_handoff' })
      return status()
    }

    await ensureMacCovering('unmute_mac_fallback')
    transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'manual_unmute')
    return status()
  }

  async function start() {
    if (started) return
    started = true
    const a1 = getA1Controls()
    const mac = getMacControls()
    if (a1?.subscribe) unsubscribers.push(a1.subscribe(handleA1Event))
    if (mac?.subscribe) unsubscribers.push(mac.subscribe(handleMacEvent))

    lastWatchdogRealWallMs = Date.now()
    watchdogTimer = setInterval(() => runWatchdogTick({ fromInterval: true }), watchdogIntervalMs)
    watchdogTimer.unref?.()

    if (muted) {
      transition(ARBITER_STATES.MUTED, 'none', 'manual_mute')
      return
    }
    if (a1?.isConnected?.() && a1?.isStreaming?.()) {
      lastA1PcmWallMs = now()
      transition(ARBITER_STATES.A1_LIVE_PRIMARY, 'a1-ble', 'a1_live_handoff')
      if (mac?.isNativeEnabled?.()) {
        await switchMacToSystemOnly('startup_a1_already_live')
        onStateChange(status())
      }
      return
    }
    transition(ARBITER_STATES.MAC_FALLBACK, 'mac-audio', 'startup_mac_fallback')
    if (mac?.isNativeEnabled?.()) {
      await ensureMacCovering('startup_mac_fallback')
    }
  }

  async function stop() {
    started = false
    generation += 1
    clearOverlapTimer()
    clearInventoryTimer()
    if (watchdogTimer) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    resolveWaiters(streamStopWaiters, false)
    resolveWaiters(firstFrameWaiters, false)
    while (unsubscribers.length) {
      const off = unsubscribers.pop()
      try { off?.() } catch (err) {
        logger?.debug?.(`dsh-assistant: 取消双耳仲裁订阅异常: ${err?.message ?? err}`)
      }
    }
  }

  function status() {
    const a1 = getA1Controls()
    const mac = getMacControls()
    const a1Primary = a1?.getPrimaryStatus?.() ?? null
    const liveProgress = syncProgress ?? a1?.getSyncProgress?.() ?? null
    const macCapturing = Boolean(mac?.isCapturing?.())
    const macCaptureMode = typeof mac?.captureMode === 'function'
      ? String(mac.captureMode() || 'off')
      : (macCapturing ? 'mic_and_system' : 'off')
    const macMicActive = typeof mac?.isMicActive === 'function'
      ? Boolean(mac.isMicActive())
      : (macCaptureMode === 'mic_and_system' && macCapturing)
    const macSystemAudioActive = Boolean(mac?.isSystemAudioActive?.())
    const parallelSystemAudioActive = Boolean(
      !muted
      && state === ARBITER_STATES.A1_LIVE_PRIMARY
      && macCaptureMode === 'system_only'
      && macSystemAudioActive,
    )
    let reasonLabel = REASON_LABELS[reason] ?? reason
    if (parallelSystemAudioActive) {
      reasonLabel = 'A1 负责现场收音（Mac 麦克风已释放），Mac 系统音频并行监听中'
    }
    return {
      enabled: true,
      started,
      state,
      activeEar,
      activeEarLabel: labelForState(state, activeEar, parallelSystemAudioActive),
      muted,
      reason,
      reasonLabel,
      handoffInProgress,
      syncInFlight,
      remoteRecordControlSupported: remoteRecordControlSupported ?? a1Primary?.remoteRecordControlSupported ?? null,
      a1Connected: Boolean(a1?.isConnected?.()),
      a1Streaming: Boolean(a1?.isStreaming?.()),
      macNativeEnabled: Boolean(mac?.isNativeEnabled?.()),
      macCapturing,
      macCaptureMode,
      macMicActive,
      macSystemAudioActive,
      parallelSystemAudioActive,
      macSuspended: Boolean(mac?.isSuspended?.()),
      syncProgress: liveProgress,
      lastSwitchAt,
      recentTransitions: [...recentTransitions],
    }
  }

  return {
    start,
    stop,
    setMuted,
    isMuted: () => muted,
    status,
    triggerSyncWithCover: (opts) => runSyncWithMacCover(opts),
    // 测试/内部观测钩子
    notifyA1Event: handleA1Event,
    notifyMacEvent: handleMacEvent,
    tickWatchdog: runWatchdogTick,
  }
}
