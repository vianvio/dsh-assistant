/**
 * test/workbench-audio-dual-ear.test.mjs —— 「无感连续双耳」全链路单测与集成测试：
 *  1. AudioArbiter 4 态自动仲裁状态机（MAC_FALLBACK ↔ A1_SYNCING_MAC_COVER ↔ A1_LIVE_PRIMARY ↔ MUTED）、
 *     Make-Before-Break 严格时序、~500ms 交接重叠、断连/流中断瞬切、空闲 0x0100 保活、断连开头缺口检测；
 *  2. 硬件固件拒收 0x0100 远程启停时的安全平滑降级（绝不卡死、等自然停/开录后切耳）；
 *  3. AudioIngestHub 跨源交接实时去重（Mac ↔ A1 ~500ms 重叠段零重复入 L1）+
 *     Mac 兜底实时段 vs A1 离线同步回流同窗去重与高保真 A1 归档升级（绝不重复写 L1/L2）+ 非重复保护；
 *  4. 端到端双原生采集进程托管集成（ready 注入数据库 knownFids + 7 天窗口、实时 offline_sync_progress、
 *     完成后清除 detail 残影、Mac 锁屏挂起事件、跨耳交接）；
 *  5. HTTP /audio/mute、dsh_assistant_recordings(status/mute/unmute/fullSync) 与工作台 UI 极简可观测性；
 *  6. macOS 原生 dsh-assistant-mac-audio.app --headless 协议握手验证。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { ARBITER_STATES, createAudioArbiter } from '../src/workbench-audio-arbiter.js'
import { buildA1DedupKeys, createAudioIngestHub } from '../src/workbench-audio-hub.js'
import { defaultMacAudioHelperPath, probeMacAudioHelper } from '../src/workbench-audio-mac.js'

const silentLogger = { info() {}, debug() {}, warn() {}, error() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeOggPayload(tag = 'a1-hifi') {
  return Buffer.concat([Buffer.from('OggS\x00\x02', 'binary'), Buffer.from(tag, 'utf8'), Buffer.alloc(128, 0x22)])
}

function makeWavPayload(tag = 'mac-wav') {
  const hdr = Buffer.alloc(44)
  hdr.write('RIFF', 0, 4, 'ascii')
  hdr.writeUInt32LE(36 + 64, 4)
  hdr.write('WAVE', 8, 4, 'ascii')
  hdr.write('fmt ', 12, 4, 'ascii')
  hdr.writeUInt32LE(16, 16)
  hdr.writeUInt16LE(1, 20)
  hdr.writeUInt16LE(1, 22)
  hdr.writeUInt32LE(16000, 24)
  hdr.writeUInt32LE(32000, 28)
  hdr.writeUInt16LE(2, 32)
  hdr.writeUInt16LE(16, 34)
  hdr.write('data', 36, 4, 'ascii')
  hdr.writeUInt32LE(64, 40)
  return Buffer.concat([hdr, Buffer.from(tag.padEnd(64, '0').slice(0, 64), 'utf8')])
}

/** 构造内存态可编程 A1/Mac 控制器桩，精确验证 Make-Before-Break 时序与全部状态流转。 */
function createMockDualEarControls({
  recordStopResult = { ok: true, accepted: true, unsupported: false, code: 200 },
  recordStartResult = { ok: true, accepted: true, unsupported: false, code: 200 },
  syncDurationMs = 20,
} = {}) {
  const timeline = []
  const a1Subs = new Set()
  const macSubs = new Set()

  let a1Connected = false
  let a1Streaming = false
  let a1Suppressed = false
  let a1LastPcmAt = null
  let a1SyncProgress = null
  let a1RemoteSupported = null

  let macCapturing = false
  let macMuted = false
  let macSuspended = false

  const emitA1 = (ev) => { for (const fn of [...a1Subs]) fn(ev) }
  const emitMac = (ev) => { for (const fn of [...macSubs]) fn(ev) }

  const a1Controls = {
    isConnected: () => a1Connected,
    isStreaming: () => a1Streaming,
    getSyncProgress: () => a1SyncProgress,
    getPrimaryStatus: () => ({
      connected: a1Connected,
      streaming: a1Streaming,
      lastPcmAt: a1LastPcmAt,
      remoteRecordControlSupported: a1RemoteSupported,
    }),
    setLiveIngestSuppressed(flag) {
      a1Suppressed = Boolean(flag)
      timeline.push(`a1:suppress:${a1Suppressed}`)
    },
    async recordStop(opts) {
      timeline.push(`a1:recordStop:${opts?.reason ?? ''}`)
      if (recordStopResult.unsupported) {
        a1RemoteSupported = false
        return { ...recordStopResult }
      }
      if (recordStopResult.accepted) {
        a1RemoteSupported = true
        if (a1Streaming) {
          a1Streaming = false
          setTimeout(() => emitA1({ kind: 'stream_stop', reason: 'record_stop', gapCount: 0 }), 10)
        }
      }
      return { ...recordStopResult }
    },
    async recordStart(opts) {
      timeline.push(`a1:recordStart:${opts?.reason ?? ''}`)
      if (recordStartResult.unsupported) {
        a1RemoteSupported = false
        return { ...recordStartResult }
      }
      if (recordStartResult.accepted) {
        a1RemoteSupported = true
        a1Streaming = true
        a1LastPcmAt = new Date().toISOString()
        setTimeout(() => {
          emitA1({ kind: 'stream_start', fid: 1775000999, startedAt: new Date().toISOString(), firstSequence: 1 })
          emitA1({ kind: 'first_pcm_frame', fid: 1775000999, firstSequence: 1 })
        }, 12)
      }
      return { ...recordStartResult }
    },
    async listOffline() {
      timeline.push('a1:listOffline')
      return { ok: true, pendingCount: 0, pendingFids: [], pendingDurationSec: 0 }
    },
    async syncOffline() {
      timeline.push('a1:syncOffline:start')
      a1SyncProgress = { fid: 1775000100, fileIndex: 1, totalFiles: 2, bytesReceived: 5000, totalBytes: 10000, percent: 50, overallPercent: 25, detail: '正在同步离线录音 1/2（50%）' }
      emitA1({ kind: 'offline_sync_progress', progress: a1SyncProgress })
      await sleep(syncDurationMs)
      a1SyncProgress = null
      timeline.push('a1:syncOffline:done')
      emitA1({ kind: 'offline_sync_result', result: { ok: true, listed: 2, downloaded: 2, skipped: 0, remaining: 0 } })
      return { ok: true, listed: 2, downloaded: 2, skipped: 0, remaining: 0 }
    },
    async cancelSync() {
      timeline.push('a1:cancelSync')
      return { ok: true, cancelled: true }
    },
    subscribe(fn) {
      a1Subs.add(fn)
      return () => a1Subs.delete(fn)
    },
  }

  const macControls = {
    isNativeEnabled: () => true,
    isCapturing: () => macCapturing,
    isCaptureReady: () => macCapturing,
    isMuted: () => macMuted,
    isSuspended: () => macSuspended,
    async startCapture(opts) {
      timeline.push(`mac:startCapture:${opts?.reason ?? ''}`)
      if (!macMuted) macCapturing = true
      emitMac({ kind: 'capture_ready' })
      return { ok: true, capturing: macCapturing, captureReady: macCapturing }
    },
    async stopCapture(opts) {
      timeline.push(`mac:stopCapture:${opts?.reason ?? ''}`)
      macCapturing = false
      return { ok: true, capturing: false }
    },
    async setMute(flag, opts) {
      timeline.push(`mac:setMute:${Boolean(flag)}:${opts?.reason ?? ''}`)
      macMuted = Boolean(flag)
      if (macMuted) macCapturing = false
      return { ok: true, capturing: macCapturing, muted: macMuted }
    },
    subscribe(fn) {
      macSubs.add(fn)
      return () => macSubs.delete(fn)
    },
  }

  return {
    timeline,
    a1Controls,
    macControls,
    emitA1,
    emitMac,
    setA1Connected(v) { a1Connected = v },
    setA1Streaming(v) { a1Streaming = v; if (v) a1LastPcmAt = new Date().toISOString() },
    setA1LastPcmAt(isoStr) { a1LastPcmAt = isoStr },
    isA1Suppressed: () => a1Suppressed,
    isMacCapturing: () => macCapturing,
  }
}

test('AudioArbiter 4-state transitions: Make-Before-Break sync, ~500ms overlap handoff, disconnect/stall failover & mute', async () => {
  let fakeNow = Date.parse('2026-12-03T10:00:00.000Z')
  const mocks = createMockDualEarControls({ syncDurationMs: 25 })
  const seenStates = []

  const arbiter = createAudioArbiter({
    getA1Controls: () => mocks.a1Controls,
    getMacControls: () => mocks.macControls,
    onStateChange: (st) => seenStates.push({ state: st.state, ear: st.activeEar, handoff: st.handoffInProgress, prog: st.syncProgress?.percent ?? null }),
    logger: silentLogger,
    now: () => fakeNow,
    overlapMs: 60,
    recordStopWaitMs: 300,
    recordStartWaitMs: 300,
    streamStallMs: 1200,
    watchdogIntervalMs: 60_000, // manually ticked via tickWatchdog
  })

  try {
    // 1. 启动时 A1 未连 -> 自动进入 MAC_FALLBACK 并拉起 Mac 耳朵
    await arbiter.start()
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK)
    assert.equal(arbiter.status().activeEar, 'mac-audio')
    assert.equal(mocks.isMacCapturing(), true, 'MAC_FALLBACK 应自动启动 Mac 本机耳朵')

    // 2. A1 同地连上且正在录音，同时检测到卡内有 2 条未同步录音 -> A1_SYNCING_MAC_COVER (Make-Before-Break)
    mocks.timeline.length = 0
    mocks.setA1Connected(true)
    mocks.setA1Streaming(true)
    mocks.emitA1({
      kind: 'offline_inventory',
      inventory: { ok: true, pendingCount: 2, pendingFids: [1775000100, 1775000200], pendingDurationSec: 180, streaming: true },
    })

    // 等待：Mac 承接 -> A1 0x0100 停录封口 -> 拉完离线 -> A1 0x0100 开录 -> 首帧 + 60ms 重叠 -> 释放 Mac -> A1_LIVE_PRIMARY
    const deadline = Date.now() + 2000
    while (Date.now() < deadline && arbiter.status().state !== ARBITER_STATES.A1_LIVE_PRIMARY) {
      await sleep(15)
    }
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY, '同步清零并收到首帧+重叠后应切入 A1_LIVE_PRIMARY')
    assert.equal(arbiter.status().activeEar, 'a1-ble')
    assert.equal(mocks.isMacCapturing(), false, '切入 A1_LIVE_PRIMARY 后必须立即释放 Mac 麦克风（灭系统橙点）')

    // 验证同步期间观测到了 A1_SYNCING_MAC_COVER 与进度百分比，且严格遵循先停 A1 同步再开录再停 Mac
    assert.equal(seenStates.some((s) => s.state === ARBITER_STATES.A1_SYNCING_MAC_COVER && s.prog === 50), true, '应实时暴露同步进度')
    const idxStop = mocks.timeline.findIndex((x) => x.startsWith('a1:recordStop'))
    const idxSyncStart = mocks.timeline.indexOf('a1:syncOffline:start')
    const idxSyncDone = mocks.timeline.indexOf('a1:syncOffline:done')
    const idxStart = mocks.timeline.findIndex((x) => x.startsWith('a1:recordStart'))
    const idxMacRelease = mocks.timeline.findIndex((x) => x === 'mac:stopCapture:handoff_to_a1')
    assert.ok(idxStop >= 0 && idxStop < idxSyncStart, '必须先 0x0100 停录封口再拉离线文件')
    assert.ok(idxSyncDone > idxSyncStart && idxStart > idxSyncDone, '必须等离线同步清零后再 0x0100 拉起 A1 新实时流')
    assert.ok(idxMacRelease > idxStart, '必须等 A1 新实时流首帧到达并完成重叠后再释放 Mac 麦克风')

    // 3. 看门狗检测 A1 流中断（>1200ms 无新帧）-> 1-2s 内无缝回切 MAC_FALLBACK
    mocks.setA1LastPcmAt(new Date(fakeNow).toISOString())
    fakeNow += 1500
    arbiter.tickWatchdog()
    await sleep(30)
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK, 'A1 实时流中断后应无缝回切 MAC_FALLBACK')
    assert.equal(arbiter.status().reason, 'a1_stream_stalled')
    assert.equal(mocks.isMacCapturing(), true, '回切 MAC_FALLBACK 后 Mac 兜底应立即恢复')

    // 4. A1 再次发出首帧 -> 切回 A1_LIVE_PRIMARY，然后验证断连瞬切
    mocks.emitA1({ kind: 'first_pcm_frame', fid: 1775001000, firstSequence: 1 })
    await sleep(100)
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY)
    assert.equal(mocks.isMacCapturing(), false)

    mocks.setA1Connected(false)
    mocks.setA1Streaming(false)
    mocks.emitA1({ kind: 'disconnected', detail: 'out_of_range' })
    await sleep(30)
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK, 'A1 断连后应瞬切 MAC_FALLBACK')
    assert.equal(arbiter.status().reason, 'a1_disconnected')
    assert.equal(mocks.isMacCapturing(), true)

    // 5. 一键临时静音 -> 立即进入 MUTED、释放 Mac 麦克风并抑制 A1 实时入库；恢复后自动回到双耳仲裁
    const mutedSt = await arbiter.setMuted(true)
    assert.equal(mutedSt.state, ARBITER_STATES.MUTED)
    assert.equal(mutedSt.muted, true)
    assert.equal(mocks.isMacCapturing(), false, '静音后必须立即释放 Mac 麦克风')
    assert.equal(mocks.isA1Suppressed(), true, '静音后应抑制 A1 实时流写入')

    const unmutedSt = await arbiter.setMuted(false)
    assert.equal(unmutedSt.muted, false)
    assert.equal(unmutedSt.state, ARBITER_STATES.MAC_FALLBACK)
    assert.equal(mocks.isMacCapturing(), true, '取消静音后应自动恢复 Mac 兜底')
    assert.equal(mocks.isA1Suppressed(), false)
  } finally {
    await arbiter.stop()
  }
})

test('AudioArbiter safe degradation when firmware rejects 0x0100 remote record start/stop + mid-stream head-gap sync', async () => {
  const nowMs = Date.parse('2026-12-03T11:00:00.000Z')
  const mocks = createMockDualEarControls({
    recordStopResult: { ok: false, accepted: false, unsupported: true, code: 405, detail: 'unsupported' },
    recordStartResult: { ok: false, accepted: false, unsupported: true, code: 405, detail: 'unsupported' },
    syncDurationMs: 15,
  })

  const arbiter = createAudioArbiter({
    getA1Controls: () => mocks.a1Controls,
    getMacControls: () => mocks.macControls,
    logger: silentLogger,
    now: () => nowMs,
    overlapMs: 30,
    watchdogIntervalMs: 60_000,
  })

  try {
    await arbiter.start()
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK)

    // A1 连上且已在录音（固件拒收 0x0100 stop），卡内另有未同步文件 -> 不卡死，先维持实时流，待自然停录后立即同步
    mocks.setA1Connected(true)
    mocks.setA1Streaming(true)
    mocks.emitA1({
      kind: 'offline_inventory',
      inventory: { ok: true, pendingCount: 1, pendingFids: [1775000500], pendingDurationSec: 60, streaming: true },
    })
    await sleep(80)
    assert.equal(arbiter.status().remoteRecordControlSupported, false, '固件拒收 0x0100 后应记录不支持远程启停')
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY, '拒收远程停录时不应卡死，平滑维持 A1 实时流')

    // 卡片自然停录 -> 立即由 Mac 顶班并自动补拉之前延后的离线录音，同步完成后因固件不支持远程开录而保持 Mac 兜底
    mocks.setA1Streaming(false)
    mocks.emitA1({ kind: 'stream_stop', fid: 1775000600, reason: 'record_stop', gapCount: 0 })
    await sleep(120)
    assert.equal(mocks.timeline.includes('a1:syncOffline:done'), true, '自然停录后应自动完成之前延后的离线同步')
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK, '不支持远程开录时应由 Mac 安全兜底等待自然开录')
    assert.equal(mocks.isMacCapturing(), true)

    // 用户再次按下卡片开录 -> 收到首帧后自动切回 A1_LIVE_PRIMARY 并释放 Mac
    mocks.setA1Streaming(true)
    mocks.emitA1({ kind: 'first_pcm_frame', fid: 1775000700, firstSequence: 1 })
    await sleep(80)
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY)
    assert.equal(mocks.isMacCapturing(), false)
  } finally {
    await arbiter.stop()
  }

  // 独立验证：支持 0x0100 时，检测到正在录的 fid 存在断连开头缺口（startedAt 在 5 分钟前且 firstSequence=15000）-> 自动 Mac 顶班封口补齐
  const gapMocks = createMockDualEarControls({ syncDurationMs: 15 })
  const gapArbiter = createAudioArbiter({
    getA1Controls: () => gapMocks.a1Controls,
    getMacControls: () => gapMocks.macControls,
    logger: silentLogger,
    now: () => nowMs,
    overlapMs: 30,
    watchdogIntervalMs: 60_000,
  })
  try {
    await gapArbiter.start()
    gapMocks.setA1Connected(true)
    gapMocks.setA1Streaming(true)
    gapMocks.emitA1({
      kind: 'stream_start',
      fid: 1775000111,
      startedAt: new Date(nowMs - 5 * 60_000).toISOString(),
      firstSequence: 15_000,
    })
    await sleep(160)
    assert.equal(gapMocks.timeline.some((x) => x.startsWith('a1:recordStop')), true, '检测到断连开头缺口时应经 0x0100 暂歇封口')
    assert.equal(gapMocks.timeline.includes('a1:syncOffline:done'), true, '封口后应拉回完整录音补齐缺口')
    assert.equal(gapArbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY, '补齐后应切回 A1 主耳新流')
  } finally {
    await gapArbiter.stop()
  }
})

test('AudioIngestHub cross-ear live handover dedup + Mac fallback vs A1 offline high-fidelity archive upgrade (zero duplicate L1)', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-dual-ear-dedup-'))
  const store = createMemoryStore({ filePath: ':memory:' })
  let fakeNow = Date.parse('2026-12-03T12:00:00.000Z')

  try {
    const hub = createAudioIngestHub({
      store,
      archiveDir: rootDir,
      logger: silentLogger,
      now: () => fakeNow,
    })

    // 1. 验证 Mac ↔ A1 ~500ms 交接重叠段实时去重：同一句话不双写 L1
    const macWav = join(rootDir, 'mac_cover.wav')
    const a1Ogg = join(rootDir, 'a1_hifi.ogg')
    await writeFile(macWav, makeWavPayload('mac-fallback-audio'))
    await writeFile(a1Ogg, makeOggPayload('a1-lossless-opus'))

    await hub.handleStreamStart({
      providerId: 'mac-audio',
      streamId: 'mac:builtin:1001',
      externalId: 'mac_builtin_1001',
      startedAt: new Date(fakeNow).toISOString(),
      archivePath: macWav,
      metadata: { fallbackEar: true },
    })
    const macIns = hub.handleDirectTranscriptChunk({
      providerId: 'mac-audio',
      streamId: 'mac:builtin:1001',
      segments: [{ startMs: 0, endMs: 2000, speaker: '我', isOwner: true, text: '今天下午三点同步无感双耳方案' }],
    })
    assert.equal(macIns.inserted, 1)

    // 450ms 后 A1 实时流在重叠窗口内产出同一句话 -> 应命中跨耳交接实时去重，不写入重复 L1
    fakeNow += 450
    await hub.handleStreamStart({
      providerId: 'a1-ble',
      streamId: 'a1:SN001:1775100000',
      externalId: 'a1_SN001_1775100000',
      fid: 1775100000,
      deviceSn: 'SN001',
      startedAt: new Date(fakeNow).toISOString(),
    })
    const a1DupIns = hub.handleDirectTranscriptChunk({
      providerId: 'a1-ble',
      streamId: 'a1:SN001:1775100000',
      segments: [{ startMs: 0, endMs: 2000, speaker: '发言人', text: '今天下午三点同步无感双耳方案！' }],
    })
    assert.equal(a1DupIns.inserted, 0, '500ms 交接重叠窗内相同语句绝不应重复写入 L1')
    assert.equal(hub.status().metrics.liveHandoverDedupCount, 1)

    // A1 后续新句子照常入库
    const a1FreshIns = hub.handleDirectTranscriptChunk({
      providerId: 'a1-ble',
      streamId: 'a1:SN001:1775100000',
      segments: [{ startMs: 3000, endMs: 5500, speaker: '发言人', text: '接下来看离线同步断点续传设计' }],
    })
    assert.equal(a1FreshIns.inserted, 1)

    // 结束 Mac 流（持续 60s）
    fakeNow += 60_000
    await hub.handleStreamStop({
      providerId: 'mac-audio',
      streamId: 'mac:builtin:1001',
      archivePath: macWav,
      durationMs: 60_000,
      reason: 'handoff_to_a1',
    })
    await hub.handleStreamStop({
      providerId: 'a1-ble',
      streamId: 'a1:SN001:1775100000',
      durationMs: 6000,
      reason: 'test_end',
    })

    // 2. 验证 Mac 兜底实时段（60s，融合 Mac 1句 + A1 1句 = 2条事件，重复交接句已被过滤）
    //    vs A1 稍后离线同步回来的同一 60s 时段 -> 命中 Tier-3 temporal_overlap，升级为 A1 高保真归档且绝不重复写 L1
    const beforeEvents = store.listSourceEvents('recording:mac_builtin_1001').length
    assert.equal(beforeEvents, 2, 'Mac 与 A1 实时交接应无缝融合为 2 条去重后的连续 L1 事件（跳过重叠重复句）')

    const a1Backfill = await hub.ingestArchivedRecording({
      providerId: 'a1-ble',
      ingestMode: 'sync_pull',
      externalId: 'a1_SN001_1775099999',
      dedupKeys: buildA1DedupKeys({ serialNumber: 'SN001', fid: 1775099999 }),
      occurredAt: new Date(Date.parse('2026-12-03T12:00:02.000Z')).toISOString(),
      durationMs: 58_000,
      audioPath: a1Ogg,
      audioMime: 'audio/ogg',
      metadata: { fid: 1775099999, deviceSn: 'SN001' },
    })
    assert.equal(a1Backfill.ok, true)
    assert.equal(a1Backfill.deduplicated, true, 'Mac 兜底段与 A1 同窗同步段应命中跨源去重')
    assert.equal(a1Backfill.sourceId, 'recording:mac_builtin_1001')
    assert.equal(a1Backfill.upgradedHighFidelity, true, '应优先用 A1 高质量 .ogg 升级归档')
    assert.equal(a1Backfill.queuedForAsr, false, 'Mac 已完整转写入库时不应重复转写/重复写 L1')

    const upgraded = store.getSource('recording:mac_builtin_1001')
    assert.equal(upgraded.metadata.audioPath, a1Ogg, '规范 Source 音频应已升级为 A1 高保真文件')
    assert.equal(upgraded.metadata.fallbackMacAudioPath, macWav, '应保留原 Mac 兜底路径记录')
    assert.equal(upgraded.metadata.archiveUpgradedToA1, true)
    assert.equal(store.listSourceEvents('recording:mac_builtin_1001').length, beforeEvents, '绝不重复写入 L1 情景事件')

    // 3. 验证不会误吞真正的长离线录音（30 分钟 A1 录音 vs 仅 60s 的 Mac 兜底段 -> 重叠占比 < 5%，必须保留为独立录音）
    const longA1Ogg = join(rootDir, 'a1_long_30m.ogg')
    await writeFile(longA1Ogg, makeOggPayload('a1-30m-meeting'))
    const longRes = await hub.ingestArchivedRecording({
      providerId: 'a1-ble',
      ingestMode: 'sync_pull',
      externalId: 'a1_SN001_1775098888',
      dedupKeys: buildA1DedupKeys({ serialNumber: 'SN001', fid: 1775098888 }),
      occurredAt: new Date(Date.parse('2026-12-03T11:31:00.000Z')).toISOString(),
      durationMs: 30 * 60_000,
      audioPath: longA1Ogg,
      audioMime: 'audio/ogg',
      skipAsr: true,
      metadata: { fid: 1775098888, deviceSn: 'SN001' },
    })
    assert.equal(longRes.deduplicated, false, '30 分钟 A1 离线录音绝不能被 60 秒 Mac 片段误吞')
    assert.equal(longRes.sourceId, 'recording:a1_SN001_1775098888')
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('End-to-end dual-ear managed collectors: DB knownFids injection on ready, live syncProgress, detail ghost fix, /audio/mute & UI', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-dual-ear-e2e-'))
  const archiveDir = join(rootDir, 'recordings')
  const store = createMemoryStore({ filePath: ':memory:' })
  let server
  let capture
  let disposeTools

  try {
    // 预置一条经 dingtalk-dws 去重入库的历史录音（含 a1_fid:1770000001），验证 ready 时即注入 knownFids
    store.putSource({
      id: 'recording:dws_old_001',
      kind: 'recording',
      title: '上周云端已同步会议',
      occurredAt: '2026-11-28T08:00:00.000Z',
      status: 'ready',
      capturedSeq: 5,
      metadata: {
        providerId: 'dingtalk-dws',
        taskUuid: 'dws_old_001',
        dedupKeys: ['dws:dws_old_001', 'a1_fid:1770000001'],
        asrStatus: 'completed',
      },
    })

    const cfgPath = join(rootDir, 'a1-device.json')
    await writeFile(cfgPath, JSON.stringify({
      did: 'did-e2e',
      corp_id: 'corp-e2e',
      device_secret: 'SYNTHETIC_DUAL_EAR_SECRET_999999',
      serial_number: '2010TEST00001N001082',
      model: 'DingTalk A1 Lite',
    }), 'utf8')

    const seenHelloPath = join(rootDir, 'a1-hello.json')
    const newOggPath = join(archiveDir, 'a1_2010TEST00001N001082_1770000002.ogg')

    // 假 A1 采集器：记录收到的 hello(knownFids)，触发 offline_inventory -> sync_offline(带实时进度) -> record_start -> first_pcm_frame
    const fakeA1Path = join(rootDir, 'fake-a1.mjs')
    await writeFile(fakeA1Path, `
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const send = (kind, fields = {}) => process.stdout.write(JSON.stringify({ v: 1, kind, ts: Date.now(), ...fields }) + '\\n')
let known = new Set()

send('ready', {
  version: '0.6.0',
  deviceId: 'a1-default',
  serialNumber: '2010TEST00001N001082',
  bluetoothAuth: 'allowed',
  supportedCommands: ['hello', 'ping', 'status', 'set_known_fids', 'list_offline', 'sync_offline', 'cancel_sync', 'record_start', 'record_stop', 'shutdown'],
})

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let cmd
  try { cmd = JSON.parse(line) } catch { return }
  if (cmd.kind === 'hello') {
    for (const f of (cmd.knownFids || [])) known.add(Number(f))
    writeFileSync(${JSON.stringify(seenHelloPath)}, JSON.stringify({ knownFids: [...known], syncLookbackDays: cmd.syncLookbackDays }))
    send('state', { state: 'connected', connected: true, streaming: false, deviceName: 'DingTalk A1 Lite', detail: '已连接并认证成功' })
    const pending = [1770000001, 1770000002].filter((f) => !known.has(f))
    send('offline_inventory', { ok: true, totalListed: 2, pendingCount: pending.length, pendingFids: pending, pendingDurationSec: pending.length * 40, skippedKnown: 2 - pending.length, skippedWindow: 0, streaming: false })
  } else if (cmd.kind === 'ping') {
    send('pong', { requestId: cmd.requestId, connected: true, streaming: false })
  } else if (cmd.kind === 'sync_offline') {
    for (const f of (cmd.knownFids || [])) known.add(Number(f))
    send('state', { state: 'syncing', connected: true, detail: '正在检查 A1 设备离线录音列表' })
    send('offline_sync_progress', { requestId: cmd.requestId, fid: 1770000002, fileIndex: 1, totalFiles: 1, bytesReceived: 4096, totalBytes: 8192, percent: 50, overallPercent: 50, detail: '正在同步离线录音 1/1（50%）' })
    setTimeout(() => {
      mkdirSync(dirname(${JSON.stringify(newOggPath)}), { recursive: true })
      writeFileSync(${JSON.stringify(newOggPath)}, Buffer.concat([Buffer.from('OggS\\x00\\x02', 'binary'), Buffer.alloc(64, 0x33)]))
      known.add(1770000002)
      send('offline_file', { fid: 1770000002, oggPath: ${JSON.stringify(newOggPath)}, archiveBytes: 70, durationMs: 40000, occurredAt: '2026-12-03T04:00:00.000Z' })
      send('state', { state: 'connected', connected: true, streaming: false, detail: '' })
      send('offline_sync_result', { requestId: cmd.requestId, ok: true, listed: 2, downloaded: 1, skipped: 1, skippedWindow: 0, remaining: 0 })
    }, 30)
  } else if (cmd.kind === 'record_start') {
    send('record_opt_result', { requestId: cmd.requestId, action: 'start', ok: true, accepted: true, code: 200, unsupported: false })
    send('stream_start', { fid: 1770000099, streamId: 'a1:2010TEST00001N001082:1770000099', startedAt: new Date().toISOString(), firstSequence: 1 })
    send('pcm_chunk', { fid: 1770000099, streamId: 'a1:2010TEST00001N001082:1770000099', seq: 1, startMs: 0, durationMs: 200, firstFrame: true, firstSequence: 1, pcmBase64: Buffer.alloc(64).toString('base64') })
  } else if (cmd.kind === 'record_stop') {
    send('record_opt_result', { requestId: cmd.requestId, action: 'stop', ok: true, accepted: true, code: 200, unsupported: false })
  } else if (cmd.kind === 'list_offline') {
    send('offline_inventory', { requestId: cmd.requestId, ok: true, totalListed: 2, pendingCount: 0, pendingFids: [], pendingDurationSec: 0, skippedKnown: 2, skippedWindow: 0 })
  } else if (cmd.kind === 'shutdown') {
    send('goodbye', { reason: cmd.reason || 'shutdown' })
    process.exit(0)
  }
})
`, 'utf8')

    // 假 Mac 采集器：完整模拟 3 态正交热切换（mic_and_system <-> system_only <-> off）、内置麦释放灭橙点与静音释放
    const fakeMacPath = join(rootDir, 'fake-mac.mjs')
    await writeFile(fakeMacPath, `
import { createInterface } from 'node:readline'
const send = (kind, fields = {}) => process.stdout.write(JSON.stringify({ v: 1, kind, ts: Date.now(), ...fields }) + '\\n')
let captureMode = 'off'
let desiredMode = 'off'
let muted = false
const isCapturing = () => captureMode !== 'off'
const isMicActive = () => captureMode === 'mic_and_system'
const isSysActive = () => captureMode === 'mic_and_system' || captureMode === 'system_only'
send('ready', {
  version: '0.6.0',
  micAuth: 'authorized',
  builtInMicAvailable: true,
  builtInMicName: 'MacBook Pro 内置麦克风',
  micTransportType: 'built_in',
  systemAudioSupported: true,
  supportedCommands: ['hello', 'ping', 'status', 'set_capture_mode', 'start_capture', 'stop_capture', 'set_mute', 'shutdown'],
})
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let cmd
  try { cmd = JSON.parse(line) } catch { return }
  if (cmd.kind === 'hello') {
    send('state', { state: isCapturing() ? 'listening' : 'standby', capturing: isCapturing(), captureMode, desiredCaptureMode: desiredMode, micActive: isMicActive(), muted, suspended: false, micDeviceName: 'MacBook Pro 内置麦克风', systemAudioSupported: true, systemAudioActive: isSysActive() })
  } else if (cmd.kind === 'ping') {
    send('pong', { requestId: cmd.requestId, capturing: isCapturing(), captureMode, micActive: isMicActive(), muted, suspended: false, systemAudioActive: isSysActive() })
  } else if (cmd.kind === 'set_capture_mode' || cmd.kind === 'start_capture') {
    const next = cmd.kind === 'start_capture' ? 'mic_and_system' : (cmd.mode || 'off')
    desiredMode = next
    captureMode = muted ? 'off' : next
    if (isCapturing()) send('capture_ready', { capturing: true, captureMode, micActive: isMicActive(), micDeviceName: isMicActive() ? 'MacBook Pro 内置麦克风' : '', systemAudioActive: isSysActive() })
    send('capture_result', { requestId: cmd.requestId, ok: true, capturing: isCapturing(), captureReady: isCapturing(), captureMode, desiredCaptureMode: desiredMode, micActive: isMicActive(), micDeviceName: isMicActive() ? 'MacBook Pro 内置麦克风' : '', systemAudioSupported: true, systemAudioActive: isSysActive(), muted })
    send('state', { state: muted ? 'muted' : (isCapturing() ? 'listening' : 'standby'), capturing: isCapturing(), captureMode, desiredCaptureMode: desiredMode, micActive: isMicActive(), muted, suspended: false, micDeviceName: 'MacBook Pro 内置麦克风', systemAudioSupported: true, systemAudioActive: isSysActive() })
  } else if (cmd.kind === 'stop_capture') {
    desiredMode = 'off'
    captureMode = 'off'
    send('capture_result', { requestId: cmd.requestId, ok: true, capturing: false, captureMode: 'off', micActive: false, systemAudioActive: false })
    send('state', { state: muted ? 'muted' : 'standby', capturing: false, captureMode: 'off', micActive: false, muted, suspended: false, micDeviceName: 'MacBook Pro 内置麦克风', systemAudioSupported: true, systemAudioActive: false })
  } else if (cmd.kind === 'set_mute') {
    muted = Boolean(cmd.muted)
    captureMode = muted ? 'off' : desiredMode
    send('capture_result', { requestId: cmd.requestId, ok: true, capturing: isCapturing(), captureMode, micActive: isMicActive(), systemAudioActive: isSysActive(), muted })
    send('state', { state: muted ? 'muted' : (isCapturing() ? 'listening' : 'standby'), capturing: isCapturing(), captureMode, micActive: isMicActive(), systemAudioActive: isSysActive(), muted, suspended: false })
  } else if (cmd.kind === 'shutdown') {
    send('goodbye', { reason: cmd.reason || 'shutdown' })
    process.exit(0)
  }
})
`, 'utf8')

    const { spawn } = await import('node:child_process')
    const nodeSpawn = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts)
    capture = createCapture({
      store,
      archiveDir,
      defaultA1ConfigPath: cfgPath,
      a1HelperPath: fakeA1Path,
      a1SpawnImpl: nodeSpawn,
      macAudioHelperPath: fakeMacPath,
      macAudioSpawnImpl: nodeSpawn,
      enableNativeMacAudio: true,
      arbiterManagedA1: true,
      arbiterOptions: { overlapMs: 40, inventoryGraceMs: 200 },
      logger: silentLogger,
    })

    const core = createWorkbenchCore({
      ctx: {},
      store,
      capture,
      logger: silentLogger,
    })
    store.setBinding({ sessionId: 'ses:a', title: '小助理', cwd: rootDir, dedicated: true }, 0)
    const registeredTools = new Map()
    disposeTools = registerWorkbenchTools({
      tools: {
        register(def) {
          registeredTools.set(def.name, def)
          return () => registeredTools.delete(def.name)
        },
      },
    }, core)

    await capture.start()

    // 等待自动编排完成：Mac 顶班 -> 拉完未同步 fid=1770000002 -> 开 A1 新实时流 -> 切入 A1_LIVE_PRIMARY + Mac system_only 并行
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const st = capture.audioStatus()
      if (st.arbiter?.state === ARBITER_STATES.A1_LIVE_PRIMARY && st.arbiter.macCaptureMode === 'system_only' && !st.arbiter.macMicActive) break
      await sleep(30)
    }

    const helloDump = JSON.parse(await (await import('node:fs/promises')).readFile(seenHelloPath, 'utf8'))
    assert.equal(helloDump.knownFids.includes(1770000001), true, 'ready 时应立即向 native-a1 注入数据库全部已知 fid（含 DWS 去重入库的）')
    assert.equal(helloDump.syncLookbackDays, 7, '应注入默认 7 天增量回溯窗口')

    const st = capture.audioStatus()
    assert.equal(st.arbiter.state, ARBITER_STATES.A1_LIVE_PRIMARY, '端到端同步完成后应自动切入 A1_LIVE_PRIMARY')
    assert.equal(st.arbiter.activeEar, 'a1-ble')
    assert.equal(st.arbiter.macCaptureMode, 'system_only', 'A1 接管后 Mac 应热切为 system_only 并行监听系统音频')
    assert.equal(st.arbiter.macMicActive, false, 'A1 接管后 Mac 内置麦克风必须已释放（灭系统橙点）')
    assert.equal(st.arbiter.macSystemAudioActive, true, 'A1 接管后 Mac 系统音频应持续保持并行运行')
    assert.equal(st.arbiter.parallelSystemAudioActive, true)
    assert.equal(st.arbiter.activeEarLabel, 'A1 卡片（现场）+ Mac 系统音频（并行）')

    const a1Prov = st.providers.find((p) => p.id === 'a1-ble')
    assert.equal(a1Prov.syncProgress, null, '同步完成后 syncProgress 必须清零')
    assert.equal(Boolean(a1Prov.detail && a1Prov.detail.includes('正在检查 A1 设备离线录音列表')), false, '同步完成后不得残留旧 detail 残影')

    // 验证离线文件 1770000002 已入库且未重复拉取已知的 1770000001
    assert.ok(store.getSource('recording:a1_2010TEST00001N001082_1770000002'), '未同步离线录音应已拉取入库')

    // 验证 HTTP /audio/mute 与 dsh_assistant_recordings(status/mute/unmute)
    const handler = createWorkbenchHandler(() => core, { archiveDir, logger: silentLogger })
    server = createServer((req, res) => { void handler(req, res) })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}/plugins/dsh-assistant/workbench`

    const muteResp = await (await fetch(`${base}/audio/mute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ muted: true }),
    })).json()
    assert.equal(muteResp.ok, true)
    assert.equal(muteResp.arbiter.state, ARBITER_STATES.MUTED)

    const recTool = registeredTools.get('dsh_assistant_recordings')
    const toolStatus = await recTool.execute({ action: 'status' }, { agent: { id: 'ses:a' }, callId: 'c1' })
    assert.equal(toolStatus.arbiter.state, ARBITER_STATES.MUTED)
    assert.equal(toolStatus.arbiter.activeEarLabel, '已静音')

    const toolUnmute = await recTool.execute({ action: 'unmute' }, { agent: { id: 'ses:a' }, callId: 'c2' })
    assert.equal(toolUnmute.ok, true)
    assert.equal(toolUnmute.muted, false)

    // 验证前端极简可观测性：顶栏静音开关 + 来源页双耳主耳条 + 一键临时静音交互 + 无内部术语泄漏
    const dom = (() => {
      class FakeNode {
        constructor(nodeType = 1) { this.nodeType = nodeType; this.children = []; this.parentElement = null; this.listeners = new Map() }
        appendChild(child) { if (!child) return child; child.parentElement = this; this.children.push(child); return child }
        append(...items) { for (const item of items) { if (item == null || item === false) continue; this.appendChild(typeof item === 'string' || typeof item === 'number' ? new FakeText(String(item)) : item) } }
        replaceChildren(...items) { this.children = []; this.append(...items) }
        remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter((c) => c !== this); this.parentElement = null } }
        addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn) }
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
        dispatch(type, event = {}) { const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event }; for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev) }
        click() { this.dispatch('click') }
        contains(other) { return other === this || this.children.some((c) => c.contains?.(other)) }
        get textContent() { return (this._text ?? '') + this.children.map((c) => c.textContent).join('') + (this.shadowRoot ? this.shadowRoot.textContent : '') }
        set textContent(v) { this._text = String(v ?? ''); this.children = [] }
      }
      class FakeText extends FakeNode { constructor(t) { super(3); this._text = String(t ?? '') } }
      class FakeElement extends FakeNode {
        constructor(tag) { super(1); this.tagName = String(tag).toUpperCase(); this.attrs = new Map(); this.dataset = {}; this.style = { cssText: '' }; this.hidden = false; this.value = ''; this.checked = false; this.disabled = false; this.className = ''; this.scrollTop = 0; this.shadowRoot = null }
        attachShadow() { this.shadowRoot = new FakeElement('#shadow'); this.shadowRoot.host = this; return this.shadowRoot }
        setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'class') this.className = String(v) }
        getAttribute(k) { return this.attrs.get(k) ?? null }
        getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 700 } }
        walk(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c instanceof FakeElement) c.walk(pred, out); if (this.shadowRoot) this.shadowRoot.walk(pred, out); return out }
      }
      const prev = { Node: globalThis.Node, Element: globalThis.Element, document: globalThis.document, fetch: globalThis.fetch }
      globalThis.Node = FakeNode
      globalThis.Element = FakeElement
      globalThis.document = { createElement: (t) => new FakeElement(t), createElementNS: (_n, t) => new FakeElement(t), createTextNode: (t) => new FakeText(t), getSelection: () => null }
      return { FakeElement, prev, restore() { Object.assign(globalThis, prev) } }
    })()

    let disposeView
    try {
      const origin = `http://127.0.0.1:${server.address().port}`
      globalThis.fetch = (input, init) => {
        const url = typeof input === 'string' && input.startsWith('/') ? `${origin}${input}` : input
        return dom.prev.fetch(url, init)
      }
      const { mountWorkbench } = await import('../src/workbench-view.js')
      const container = new dom.FakeElement('div')
      disposeView = mountWorkbench(container)
      await sleep(160)

      // 切到「来源与同步」检查双耳状态条与 Mac 本机耳朵展示
      const sourcesBtn = container.walk((n) => n.tagName === 'BUTTON').find((b) => String(b.getAttribute('aria-label') || '').includes('来源'))
      assert.ok(sourcesBtn)
      sourcesBtn.click()
      await sleep(100)
      const txtBefore = container.textContent
      assert.equal(txtBefore.includes('A1 卡片（现场）+ Mac 系统音频（并行）'), true, '来源页应展示「A1 卡片（现场）+ Mac 系统音频（并行）」双轨状态')
      assert.equal(txtBefore.includes('麦克风已释放 · 仅监听系统音频'), true, '来源页 Mac 本机耳朵应明确展示麦克风已释放且仅监听系统音频')
      assert.equal(txtBefore.includes('Mac 本机耳朵'), true, '来源页应展示 Mac 本机耳朵')

      // 点击顶栏一键临时静音按钮 -> 状态切为已静音，按钮文案变为「恢复收音」
      const topMuteBtn = container.walk((n) => n.tagName === 'BUTTON').find((b) => b.dataset?.topbarMute === 'true')
      assert.ok(topMuteBtn, '顶栏应提供一键临时静音按钮')
      topMuteBtn.click()
      await sleep(140)
      const topMuteAfter = container.walk((n) => n.tagName === 'BUTTON').find((b) => b.dataset?.topbarMute === 'true')
      assert.equal(topMuteAfter?.dataset?.muted, 'true', '点击静音后顶栏按钮应进入已静音态')
      assert.equal(topMuteAfter?.textContent.includes('恢复收音'), true)
      assert.equal(container.textContent.includes('已临时静音'), true)

      // 再次点击恢复收音
      topMuteAfter.click()
      await sleep(140)
      const topMuteRestored = container.walk((n) => n.tagName === 'BUTTON').find((b) => b.dataset?.topbarMute === 'true')
      assert.equal(topMuteRestored?.dataset?.muted, 'false', '再次点击应一键恢复自动双耳收音')
    } finally {
      disposeView?.()
      dom.restore()
    }
  } finally {
    await capture?.stop?.().catch(() => {})
    disposeTools?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Orthogonal 3-state hot-switching (mic_and_system <-> system_only <-> off) never restarts Process Tap and degrades gracefully', async () => {
  const a1Listeners = new Set()
  const a1State = { connected: false, streaming: false, suppressed: false }
  const a1 = {
    state: a1State,
    emit(ev) { for (const fn of a1Listeners) fn(ev) },
    isConnected: () => a1State.connected,
    isStreaming: () => a1State.streaming,
    setLiveIngestSuppressed: (flag) => { a1State.suppressed = Boolean(flag) },
    getPrimaryStatus: () => ({ connected: a1State.connected, streaming: a1State.streaming, lastPcmAt: new Date().toISOString() }),
    getSyncProgress: () => null,
    async listOffline() { return { ok: true, pendingCount: 0 } },
    async syncOffline() { return { ok: true, downloaded: 0 } },
    async recordStart() { return { ok: true, accepted: true } },
    async recordStop() { return { ok: true, accepted: true } },
    subscribe(fn) { a1Listeners.add(fn); return () => a1Listeners.delete(fn) },
  }
  let captureMode = 'off'
  let micActive = false
  let systemAudioActive = false
  let systemAudioSupported = true
  let muted = false
  let processTapStartCount = 0
  let processTapStopCount = 0
  const modeHistory = []
  const listeners = new Set()

  const mac = {
    isNativeEnabled: () => true,
    captureMode: () => captureMode,
    isCapturing: () => micActive || systemAudioActive,
    isMicActive: () => micActive,
    isSystemAudioActive: () => systemAudioActive,
    isMuted: () => muted,
    isSuspended: () => false,
    async setCaptureMode(mode, { reason } = {}) {
      modeHistory.push({ mode, reason })
      if (muted) return { ok: true, capturing: false, captureMode: 'off', micActive: false, systemAudioActive: false, muted: true }
      if (mode === 'off') {
        micActive = false
        if (systemAudioActive) {
          systemAudioActive = false
          processTapStopCount += 1
        }
        captureMode = 'off'
      } else if (mode === 'mic_and_system') {
        micActive = true
        if (systemAudioSupported && !systemAudioActive) {
          systemAudioActive = true
          processTapStartCount += 1
        }
        captureMode = 'mic_and_system'
      } else if (mode === 'system_only') {
        // Release ONLY Built-in Mic; NEVER restart an already-running Process Tap!
        micActive = false
        if (systemAudioSupported && !systemAudioActive) {
          systemAudioActive = true
          processTapStartCount += 1
        }
        captureMode = 'system_only'
      }
      for (const fn of listeners) fn({ kind: 'state', captureMode, micActive, systemAudioActive })
      return { ok: true, capturing: micActive || systemAudioActive, captureMode, micActive, systemAudioActive, degraded: mode === 'system_only' && !systemAudioActive }
    },
    async setMute(nextMuted) {
      muted = Boolean(nextMuted)
      if (muted) {
        micActive = false
        if (systemAudioActive) {
          systemAudioActive = false
          processTapStopCount += 1
        }
        captureMode = 'off'
      }
      return { ok: true, muted, captureMode, micActive, systemAudioActive }
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }

  const arbiter = createAudioArbiter({
    getA1Controls: () => a1,
    getMacControls: () => mac,
    overlapMs: 20,
    inventoryGraceMs: 40,
    logger: silentLogger,
  })

  try {
    await arbiter.start()
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK)
    assert.equal(captureMode, 'mic_and_system')
    assert.equal(micActive, true)
    assert.equal(systemAudioActive, true)
    assert.equal(processTapStartCount, 1)
    assert.equal(processTapStopCount, 0)

    // A1 connects & streams -> transitions to A1_LIVE_PRIMARY, hot-switches Mac to system_only (mic OFF, Process Tap NEVER restarted!)
    a1.state.connected = true
    a1.state.streaming = true
    a1.emit({ kind: 'first_pcm_frame', fid: 1001, firstSequence: 1 })
    await sleep(60)

    const liveSt = arbiter.status()
    assert.equal(liveSt.state, ARBITER_STATES.A1_LIVE_PRIMARY)
    assert.equal(liveSt.macCaptureMode, 'system_only')
    assert.equal(liveSt.macMicActive, false, 'A1 主耳接管后 Mac 麦克风必须立即释放（灭橙点）')
    assert.equal(liveSt.macSystemAudioActive, true, 'Mac 系统音频 Process Tap 必须保持常驻并行')
    assert.equal(liveSt.parallelSystemAudioActive, true)
    assert.equal(liveSt.activeEarLabel, 'A1 卡片（现场）+ Mac 系统音频（并行）')
    assert.equal(processTapStartCount, 1, 'mic_and_system -> system_only 绝不能重启 Process Tap')
    assert.equal(processTapStopCount, 0)

    // A1 disconnects -> hot-switches Mac back to mic_and_system (mic ON, Process Tap STILL never restarted!)
    a1.state.connected = false
    a1.state.streaming = false
    a1.emit({ kind: 'disconnected' })
    await sleep(40)
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK)
    assert.equal(captureMode, 'mic_and_system')
    assert.equal(micActive, true)
    assert.equal(systemAudioActive, true)
    assert.equal(processTapStartCount, 1, 'system_only -> mic_and_system 绝不能重启 Process Tap')
    assert.equal(processTapStopCount, 0)

    // Mute -> stops BOTH mic and Process Tap
    await arbiter.setMuted(true)
    assert.equal(arbiter.status().state, ARBITER_STATES.MUTED)
    assert.equal(micActive, false)
    assert.equal(systemAudioActive, false)
    assert.equal(processTapStopCount, 1)

    // Graceful degradation: when Process Tap is unsupported/unauthorized, A1_LIVE_PRIMARY stays clean without error
    systemAudioSupported = false
    a1.state.connected = true
    a1.state.streaming = true
    await arbiter.setMuted(false)
    await sleep(30)
    const degradedSt = arbiter.status()
    assert.equal(degradedSt.state, ARBITER_STATES.A1_LIVE_PRIMARY)
    assert.equal(degradedSt.macCaptureMode, 'system_only')
    assert.equal(degradedSt.macMicActive, false)
    assert.equal(degradedSt.macSystemAudioActive, false)
    assert.equal(degradedSt.parallelSystemAudioActive, false)
    assert.equal(degradedSt.activeEarLabel, 'A1 卡片')
  } finally {
    await arbiter.stop()
  }
})

test('Dual-stream parallelism (A1 live + Mac system_only): strict streamId/sourceId isolation, bidirectional speaker-out echo dedup, and voiceprint anti-pollution', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-dual-parallel-'))
  const store = createMemoryStore(join(rootDir, 'memory.sqlite'))

  // Multi-stream stateful fake resident ASR worker verifying strict per-streamId isolation
  const openedStreams = new Map()
  const localAsr = {
    isAvailable: () => true,
    workerStatus: () => ({ available: true, running: true, modelLoaded: true, activeStreams: openedStreams.size }),
    async openStream({ streamId, voiceSampleDir }) {
      openedStreams.set(streamId, { voiceSampleDir: voiceSampleDir ?? null, chunks: 0 })
      return { ok: true, streamId }
    },
    async pushStreamPcm(streamId, pcmInput) {
      const entry = openedStreams.get(streamId)
      assert.ok(entry, `ASR worker should have isolated session for ${streamId}`)
      entry.chunks += 1
      // Decode scripted JSON payload carried inside base64 PCM buffer for deterministic dual-stream testing
      const textPayload = JSON.parse(Buffer.from(String(pcmInput), 'base64').toString('utf8'))
      return { ok: true, streamId, speechActive: true, segments: textPayload.segments ?? [] }
    },
    async closeStream(streamId) {
      openedStreams.delete(streamId)
      return { ok: true, streamId, segments: [] }
    },
  }

  let clock = Date.parse('2026-12-03T10:00:00.000Z')
  const hub = createAudioIngestHub({
    store,
    localAsr,
    archiveDir: join(rootDir, 'recordings'),
    logger: silentLogger,
    now: () => clock,
    onEpisodeEnqueued: () => {},
  })

  try {
    const t0 = new Date(clock).toISOString()

    // 1. Open BOTH A1 live room stream AND Mac system_only video stream at the exact same second
    const a1Start = await hub.handleStreamStart({
      providerId: 'a1-ble',
      streamId: 'a1:live:dual_1',
      externalId: 'a1_dual_1',
      title: 'A1 实时录音 12-03 18:00',
      startedAt: t0,
    })
    const sysStart = await hub.handleStreamStart({
      providerId: 'mac-audio',
      streamId: 'mac:system:dual_1',
      externalId: 'mac_sys_dual_1',
      title: 'Mac 系统音频 12-03 18:00',
      startedAt: t0,
      captureMode: 'system_only',
      metadata: { captureMode: 'system_only', mediaSource: 'system_audio', fallbackEar: false, systemAudioActive: true },
    })

    assert.equal(a1Start.ok, true)
    assert.equal(sysStart.ok, true)
    assert.notEqual(a1Start.sourceId, sysStart.sourceId, 'system_only 独立媒体轨绝不能在 Tier-3 与 a1-ble 合并成同一 sourceId')
    assert.equal(hub.status().activeStreams.length, 2, '应同时存在 2 路活跃实时流（a1-ble + mac-audio system_only）')
    assert.equal(openedStreams.size, 2, '常驻 ASR Worker 应为两路 streamId 严格维护独立会话')
    assert.equal(openedStreams.get('mac:system:dual_1').voiceSampleDir, null, 'system_only 不应向 ASR 传递声纹样本落盘目录')
    assert.ok(openedStreams.get('a1:live:dual_1').voiceSampleDir, 'a1-ble 现场麦应正常启用声纹样本目录')

    const encodeSeg = (segments) => Buffer.from(JSON.stringify({ segments }), 'utf8').toString('base64')
    const narratorEmb = [0.91, 0.12, 0.25, 0.31, 0.08, 0.14, 0.05, 0.02]
    const colleagueEmb = [0.05, 0.88, 0.14, 0.09, 0.37, 0.22, 0.11, 0.04]

    // 2. Headphones scenario: completely different content on both streams -> BOTH preserved 100%, ZERO echo dedup, ZERO narrator pending voiceprints, ZERO fake oral todos
    await hub.handleStreamPcm({
      providerId: 'mac-audio',
      streamId: 'mac:system:dual_1',
      pcmBase64: encodeSeg([{
        startMs: 500,
        endMs: 4200,
        speaker: '发言人',
        text: '今天视频我们来深入讲解缩放点积注意力的矩阵并行计算原理，小助理帮我记一下买咖啡',
        speakerEmbedding: narratorEmb,
        sampleDurationMs: 3700,
        sampleRms: 0.08,
      }]),
    })
    clock += 1000
    await hub.handleStreamPcm({
      providerId: 'a1-ble',
      streamId: 'a1:live:dual_1',
      pcmBase64: encodeSeg([{
        startMs: 1500,
        endMs: 4800,
        speaker: '发言人',
        text: '下午三点的架构评审会议你记得把双耳状态机图带上一起过一下',
        speakerEmbedding: colleagueEmb,
        sampleDurationMs: 3300,
        sampleRms: 0.09,
      }]),
    })

    // Voiceprint anti-pollution check: ONLY the live room colleague enters pending voiceprints; video narrator is skipped!
    const vpList = hub.voiceprints.listVoiceprints()
    assert.equal(vpList.pending.length, 1, '视频主播声纹必须跳过待确认入队，仅现场未知说话人入队')
    assert.equal(vpList.pending[0].sourceId, a1Start.sourceId, '待确认声纹应仅来自 A1 现场麦')
    assert.equal(hub.status().metrics.systemAudioVoiceprintSkippedCount, 1)
    assert.equal(hub.status().metrics.oralTodosCreated, 0, '视频里出现「小助理帮我记一下」不得误建今日待办')

    // 3. Speaker-out echo Order A: Mac system_only digital arrives FIRST, A1 picks up speaker echo 1.5s LATER -> A1 echo suppressed!
    clock += 8000
    await hub.handleStreamPcm({
      providerId: 'mac-audio',
      streamId: 'mac:system:dual_1',
      pcmBase64: encodeSeg([{
        startMs: 10000,
        endMs: 13500,
        speaker: '发言人',
        text: '接下来我们看看多头注意力在长上下文推理中的显存占用优化策略',
        speakerEmbedding: narratorEmb,
        sampleDurationMs: 3500,
        sampleRms: 0.08,
      }]),
    })
    clock += 1500
    const echoOrderARes = await hub.handleStreamPcm({
      providerId: 'a1-ble',
      streamId: 'a1:live:dual_1',
      pcmBase64: encodeSeg([{
        startMs: 11500,
        endMs: 14800,
        speaker: '发言人',
        text: '接下来我们看看多头注意力在长上下文推理中的显存占用优化策略',
        speakerEmbedding: narratorEmb,
        sampleDurationMs: 3300,
        sampleRms: 0.07,
      }]),
    })
    assert.equal(echoOrderARes.segments, 0, '外放看视频时 A1 晚到拾到的回声片段应被直接抑制，不重复入 L1')
    assert.equal(hub.status().metrics.systemEchoDedupCount, 1)

    // 4. Speaker-out echo Order B: A1 arrives 1.2s BEFORE Mac system_only digital finishes -> digital mac-audio kept, A1 echo append-only superseded!
    clock += 10000
    const a1EarlyRes = await hub.handleStreamPcm({
      providerId: 'a1-ble',
      streamId: 'a1:live:dual_1',
      pcmBase64: encodeSeg([{
        startMs: 21000,
        endMs: 24500,
        speaker: '发言人',
        text: '最后总结一下量化推理在苹果芯片统一内存上的吞吐表现',
      }]),
    })
    assert.equal(a1EarlyRes.segments, 1)
    clock += 1200
    const sysDigitalRes = await hub.handleStreamPcm({
      providerId: 'mac-audio',
      streamId: 'mac:system:dual_1',
      pcmBase64: encodeSeg([{
        startMs: 22200,
        endMs: 25600,
        speaker: '发言人',
        text: '最后总结一下量化推理在苹果芯片统一内存上的吞吐表现',
      }]),
    })
    assert.equal(sysDigitalRes.segments, 1, '更清晰的数字直采系统音频应正常入库')
    assert.equal(hub.status().metrics.systemEchoDedupCount, 2, '反向到达的外放回声也应计入 systemEchoDedupCount')

    // Verify recentHeard has ZERO duplicate echo lines and exposes captureMode='system_only' + mediaSource='system_audio'
    const recent = hub.recentHeard({ limit: 20, sinceMinutes: 30 })
    const echoMatches = recent.segments.filter((s) => s.text.includes('量化推理在苹果芯片统一内存上的吞吐表现'))
    assert.equal(echoMatches.length, 1, 'recentHeard 应只保留清晰数字系统音频，自动隐藏被替代的 A1 外放回声')
    assert.equal(echoMatches[0].providerId, 'mac-audio')
    assert.equal(echoMatches[0].captureMode, 'system_only')
    assert.equal(echoMatches[0].mediaSource, 'system_audio')
    assert.equal(echoMatches[0].speaker, '系统音频')

    // Verify A1 superseded event respects L1 append-only and is marked excludeFromModel=true
    const a1Events = store.listSourceEvents(a1Start.sourceId, { version: 1 })
    const supersededA1Ev = a1Events.find((e) => e.content.includes('量化推理在苹果芯片统一内存上的吞吐表现'))
    assert.ok(supersededA1Ev)
    assert.equal(supersededA1Ev.excludeFromModel, true, '被数字系统音频替代的 A1 回声必须通过叠层标为 excludeFromModel=true')
    assert.equal(supersededA1Ev.locator.echoSuperseded, true)

    // 5. Close both streams -> BOTH settle into independent L2 episodes (system_only is NOT skipped as ambient noise!)
    const a1Stop = await hub.handleStreamStop({ providerId: 'a1-ble', streamId: 'a1:live:dual_1' })
    const sysStop = await hub.handleStreamStop({ providerId: 'mac-audio', streamId: 'mac:system:dual_1' })
    assert.equal(a1Stop.episodes, 1)
    assert.equal(sysStop.episodes, 1, 'Mac 系统音频应正常结算进入 L2 记忆，不得被误判为环境噪声跳过')
    assert.equal(hub.status().activeStreams.length, 0)
  } finally {
    await hub.stop().catch(() => {})
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Bundled macOS native dsh-assistant-mac-audio.app passes --headless 3-state set_capture_mode handshake', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('仅在 macOS 验证原生 Mac 音频采集器 .app 二进制')
    return
  }
  if (!existsSync(defaultMacAudioHelperPath)) {
    t.skip('尚未执行 npm run build:mac-audio 构建原生二进制')
    return
  }
  const probe = await probeMacAudioHelper(defaultMacAudioHelperPath, { timeoutMs: 15_000 })
  assert.equal(probe.ok, true, `Mac 原生音频采集器 --headless 握手应通过，实际: ${JSON.stringify(probe)}`)
  assert.equal(probe.seen.includes('ready'), true)
  assert.equal(probe.seen.includes('pong'), true)
  assert.equal(probe.seen.includes('capture_result'), true)
  assert.equal(probe.modeChecks?.micAndSystem?.captureMode, 'mic_and_system')
  assert.equal(probe.modeChecks?.micAndSystem?.micActive, true)
  assert.equal(probe.modeChecks?.systemOnly?.captureMode, 'system_only')
  assert.equal(probe.modeChecks?.systemOnly?.micActive, false)
  assert.equal(probe.modeChecks?.off?.capturing, false)
})

test('Mac realtime wall-clock anchor eliminates occurred_at inversion after VAD silence skip while preserving exact file locator offsets & cross-ear echo dedup', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-mac-drift-'))
  const archiveDir = join(rootDir, 'recordings')
  const store = createMemoryStore({ filePath: ':memory:' })

  const baseWallMs = Date.parse('2026-12-10T02:41:00.000Z')
  let fakeNow = baseWallMs
  const pcm200ms = Buffer.alloc(6400, 0x11) // 200ms @ 16kHz mono s16le

  // 模拟 ASR：按流独立维护音频偏移，且支持对特定 chunk 返回带 200ms Silero 前置 pad 的语音段
  let pendingSegmentsByStream = new Map()
  const mockAsr = {
    isAvailable: () => true,
    async openStream({ streamId }) {
      return { ok: true, streamId, backend: 'local_mlx', asrEngine: 'mlx-audio' }
    },
    async pushStreamPcm(streamId) {
      const queued = pendingSegmentsByStream.get(streamId)
      if (queued && queued.length) {
        pendingSegmentsByStream.set(streamId, [])
        return { ok: true, backend: 'local_mlx', speechActive: false, segments: queued }
      }
      return { ok: true, backend: 'local_mlx', speechActive: false, segments: [] }
    },
    async closeStream() {
      return { ok: true, segments: [] }
    },
  }

  const hub = createAudioIngestHub({
    store,
    localAsr: mockAsr,
    archiveDir,
    logger: silentLogger,
    now: () => fakeNow,
  })

  try {
    // 1. 同时开启 Mac（含 VAD 静音跳过）与 A1（连续流）
    const macStart = await hub.handleStreamStart({
      providerId: 'mac-audio',
      streamId: 'mac:system:drift_1',
      externalId: 'mac_sys_drift_1',
      captureMode: 'system_only',
      startedAt: new Date(baseWallMs).toISOString(),
    })
    const a1Start = await hub.handleStreamStart({
      providerId: 'a1-ble',
      streamId: 'a1:live:drift_1',
      externalId: 'a1_live_drift_1',
      startedAt: new Date(baseWallMs).toISOString(),
    })

    // 2. 前 10 秒连续说话（50 块 × 200ms = 10,000ms），壁钟同步前进 10 秒
    for (let i = 0; i < 50; i += 1) {
      fakeNow = baseWallMs + (i + 1) * 200
      await hub.handleStreamPcm({
        providerId: 'mac-audio',
        streamId: 'mac:system:drift_1',
        pcmBuffer: pcm200ms,
        startMs: i * 200,
        durationMs: 200,
        capturedAtMs: fakeNow,
      })
    }

    // 3. 模拟线上会议 100 秒静音停顿（MacAudioVadGate 抑制静音帧，0 块写入 WAV / ASR；壁钟跳到 +110s）
    fakeNow = baseWallMs + 110_000

    // 4. 远端发言人在 +110s 恢复讲话（音频文件偏移仍从 10,000ms 续写！），并推送 5 秒语音
    //    同时模拟本地 MLX 推理耗时 6 秒才回调，且 Silero VAD 向前 pad 了 100ms（startMs=9900 跨过静音跳点）
    for (let i = 0; i < 25; i += 1) {
      const chunkWall = baseWallMs + 110_000 + (i + 1) * 200
      fakeNow = chunkWall
      if (i === 24) {
        pendingSegmentsByStream.set('mac:system:drift_1', [{
          startMs: 9_900,
          endMs: 14_800,
          text: '第四轮迭代拆分为两个小模型后窗口长度可以大幅拉长',
          asrEngine: 'mlx-audio',
        }])
        // 模拟 ASR 排队 6 秒后才返回这段话（不应把 occurredAt 错算成 +121s，更不能倒挂成 +9.9s）
        fakeNow = chunkWall + 6_000
      }
      await hub.handleStreamPcm({
        providerId: 'mac-audio',
        streamId: 'mac:system:drift_1',
        pcmBuffer: pcm200ms,
        startMs: 10_000 + i * 200,
        durationMs: 200,
        capturedAtMs: chunkWall,
      })
    }

    const macEvents = store.listSourceEvents(macStart.sourceId, { version: 1 })
    assert.equal(macEvents.length, 1)
    // 校验 1：locator.startMs/endMs 必须严格保持 WAV 文件内偏移，不破坏回放与慢轨精修对齐
    assert.equal(macEvents[0].locator.startMs, 9_900, 'locator.startMs 必须保留精确 WAV 文件内偏移')
    assert.equal(macEvents[0].locator.endMs, 14_800, 'locator.endMs 必须保留精确 WAV 文件内偏移')
    // 校验 2：occurred_at 必须贴合真实说话壁钟（baseWallMs + 110s 附近，容差 ≤ 1s），绝不倒挂 100s
    const macOccMs = Date.parse(macEvents[0].occurredAt)
    assert.ok(
      Math.abs(macOccMs - (baseWallMs + 110_000)) <= 1_000,
      `Mac 实时段 occurredAt 应校准到真实壁钟 +110s（实测偏差 ${macOccMs - (baseWallMs + 110_000)}ms）`,
    )

    // 5. 校验跨耳外放回声去重（A1 连续流在 +110.5s 拾到同一句话，模拟本机 MLX 推理排队晚 24s 才返回，
    //    尽管 recordedAt 相差 > 14s 超出 wallMs ±6s 窗，但校准后的 occurredAt 对齐在 0.5s 内仍精准命中 ±6s 窗）
    const origPush = mockAsr.pushStreamPcm
    mockAsr.pushStreamPcm = async (streamId, payload) => {
      if (streamId === 'a1:live:drift_1') {
        fakeNow += 24_000 // 模拟 A1 本地 MLX 排队 24 秒后才吐出转写结果
      }
      return origPush(streamId, payload)
    }
    fakeNow = baseWallMs + 110_700
    pendingSegmentsByStream.set('a1:live:drift_1', [{
      startMs: 110_500,
      endMs: 115_200,
      text: '第四轮迭代拆分为两个小模型后窗口长度可以大幅拉长',
      asrEngine: 'mlx-audio',
    }])
    const a1EchoRes = await hub.handleStreamPcm({
      providerId: 'a1-ble',
      streamId: 'a1:live:drift_1',
      pcmBuffer: pcm200ms,
      startMs: 110_500,
      durationMs: 200,
      capturedAtMs: baseWallMs + 110_700,
    })
    assert.equal(a1EchoRes.segments, 0, '校准后双耳 occurredAt 对齐在 0.5s 内，A1 外放回声应精准命中去重（不重复入 L1）')
    assert.equal(hub.status().metrics.systemEchoDedupCount, 1)

    await hub.handleStreamStop({ providerId: 'mac-audio', streamId: 'mac:system:drift_1' })
    await hub.handleStreamStop({ providerId: 'a1-ble', streamId: 'a1:live:drift_1' })
    assert.ok(a1Start.sourceId)
  } finally {
    await hub.stop().catch(() => {})
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('AudioArbiter self-heals from transient a1_stream_stalled on continuing A1 stream (pcm_heartbeat + watchdog) and reconciles Mac system_only drift', async () => {
  let fakeNow = Date.parse('2026-12-10T02:20:00.000Z')
  const a1Listeners = new Set()
  const macListeners = new Set()
  const a1State = { connected: true, streaming: true, lastPcmAt: new Date(fakeNow).toISOString() }
  let captureMode = 'mic_and_system'
  let micActive = true
  let systemAudioActive = true
  const modeCalls = []

  const a1 = {
    isConnected: () => a1State.connected,
    isStreaming: () => a1State.streaming,
    getSyncProgress: () => null,
    getPrimaryStatus: () => ({ ...a1State }),
    setLiveIngestSuppressed() {},
    async listOffline() { return { ok: true, pendingCount: 0 } },
    async syncOffline() { return { ok: true, downloaded: 0 } },
    async recordStart() { return { ok: true, accepted: true } },
    async recordStop() { return { ok: true, accepted: true } },
    subscribe(fn) { a1Listeners.add(fn); return () => a1Listeners.delete(fn) },
    emit(ev) { for (const fn of [...a1Listeners]) fn(ev) },
  }

  const mac = {
    isNativeEnabled: () => true,
    captureMode: () => captureMode,
    isCapturing: () => captureMode !== 'off',
    isMicActive: () => micActive,
    isSystemAudioActive: () => systemAudioActive,
    isMuted: () => false,
    isSuspended: () => false,
    async setCaptureMode(mode, { reason } = {}) {
      modeCalls.push({ mode, reason })
      captureMode = mode
      micActive = mode === 'mic_and_system'
      systemAudioActive = mode !== 'off'
      for (const fn of [...macListeners]) fn({ kind: 'state', captureMode, micActive, systemAudioActive })
      return { ok: true, capturing: mode !== 'off', captureMode, micActive, systemAudioActive }
    },
    async setMute() { return { ok: true } },
    subscribe(fn) { macListeners.add(fn); return () => macListeners.delete(fn) },
    emit(ev) { for (const fn of [...macListeners]) fn(ev) },
  }

  const arbiter = createAudioArbiter({
    getA1Controls: () => a1,
    getMacControls: () => mac,
    logger: silentLogger,
    now: () => fakeNow,
    overlapMs: 25,
    streamStallMs: 4_500,
    macReconcileCooldownMs: 500,
    watchdogIntervalMs: 60_000, // manually ticked
  })

  try {
    // 1. 启动时 A1 已在实时推流 -> 进入 A1_LIVE_PRIMARY 且 Mac 切入 system_only（灭麦）
    await arbiter.start()
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY)
    assert.equal(captureMode, 'system_only')
    assert.equal(micActive, false)

    // 2. 模拟短暂 BLE 抖动（2.5s < 默认 4.5s 阈值）-> 绝不误切回 Mac mic_and_system！
    fakeNow += 2_500
    arbiter.tickWatchdog()
    await sleep(30)
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY, '2.5s BLE 抖动不应误触发 a1_stream_stalled')
    assert.equal(captureMode, 'system_only')

    // 3. 模拟真正超时（再过 3s，累计 5.5s > 4.5s）-> 安全兜底切入 MAC_FALLBACK + mic_and_system
    fakeNow += 3_000
    arbiter.tickWatchdog()
    await sleep(30)
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK)
    assert.equal(arbiter.status().reason, 'a1_stream_stalled')
    assert.equal(captureMode, 'mic_and_system')
    assert.equal(micActive, true)

    // 4. 关键回归：同一条 A1 长流恢复推帧（无新 first_pcm_frame，仅 pcm_heartbeat）-> 自动收回 A1_LIVE_PRIMARY 并热切 Mac 回 system_only！
    fakeNow += 500
    a1State.lastPcmAt = new Date(fakeNow).toISOString()
    a1.emit({ kind: 'pcm_heartbeat', streamId: 'a1:live:long_1', fid: 1796868828, atMs: fakeNow })
    await sleep(60)
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY, '同一条 A1 流恢复推帧后必须自动收回主耳，不得永久滞留 MAC_FALLBACK')
    assert.equal(captureMode, 'system_only')
    assert.equal(micActive, false)

    // 5. 再次触发 stall 后仅更新 lastPcmAt 并走看门狗轮询（无事件兜底路径）-> 同样自动收回 A1_LIVE_PRIMARY
    fakeNow += 5_000
    arbiter.tickWatchdog()
    await sleep(30)
    assert.equal(arbiter.status().state, ARBITER_STATES.MAC_FALLBACK)
    assert.equal(captureMode, 'mic_and_system')

    fakeNow += 400
    a1State.lastPcmAt = new Date(fakeNow).toISOString()
    arbiter.tickWatchdog()
    await sleep(60)
    assert.equal(arbiter.status().state, ARBITER_STATES.A1_LIVE_PRIMARY, '看门狗轮询检测到 A1 新鲜 PCM 帧后也应自动收回主耳')
    assert.equal(captureMode, 'system_only')
    assert.equal(micActive, false)

    // 6. 模拟 A1_LIVE_PRIMARY 期间 Mac 意外漂移回 mic_and_system（如子进程重启/早先切换超时）-> 自动纠偏回 system_only
    fakeNow += 1_000
    a1State.lastPcmAt = new Date(fakeNow).toISOString()
    captureMode = 'mic_and_system'
    micActive = true
    arbiter.tickWatchdog()
    await sleep(40)
    assert.equal(captureMode, 'system_only', 'A1 持续推流期间检测到 Mac 滞留 mic_and_system 应自动纠偏至 system_only')
    assert.equal(micActive, false)
    assert.ok(modeCalls.some((c) => c.reason === 'arbiter_reconcile_system_only'))
  } finally {
    await arbiter.stop()
  }
})
