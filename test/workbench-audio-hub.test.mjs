/**
 * test/workbench-audio-hub.test.mjs —— 多源听觉中枢（小助理的耳朵）单元与端到端集成测试：
 *  1. 常驻本地 ASR Worker 流式协议 + 共享串行互斥锁（防并发争抢）+ L2 热词归一 + 空闲卸载；
 *  2. 实时音频流低延迟增量入库 L1/FTS5（边录边可查）+ 长静音自动切段 + stream_stop 自动切 Episode；
 *  3. 严格跨源确定性去重（A1 实时流 ↔ A1 离线拉取 ↔ 钉钉 DWS 云端 ↔ 本机推流）与来源谱系融合、有丢包时离线无损升级；
 *  4. 内置托管 A1 原生采集器生命周期：多设备发现、严格禁止泄漏 device_secret、实时收音/离线同步/崩溃退避自愈/优雅退出与优雅降级；
 *  5. 标准化本机回环 HTTP 推流与导入端点 + 扩展 dsh_assistant_recordings 工具 + AGENTS.md + 工作台 UI 呈现。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { waitFor } from './helpers/pet-harness.mjs'
import {
  buildA1DedupKeys,
  defineAudioSourceProvider,
  formatLocalRecordingStamp,
  textJaccardSimilarity,
} from '../src/workbench-audio-hub.js'
import {
  discoverA1DeviceConfigs,
  inspectA1DeviceConfigFile,
  defaultA1HelperPath,
  probeA1Helper,
} from '../src/workbench-audio-a1.js'

function installMiniDom() {
  class FakeNode {
    constructor(nodeType = 1) {
      this.nodeType = nodeType
      this.children = []
      this.parentElement = null
      this.listeners = new Map()
    }
    appendChild(child) {
      if (!child) return child
      child.parentElement = this
      this.children.push(child)
      return child
    }
    append(...items) {
      for (const item of items) {
        if (item == null || item === false) continue
        this.appendChild(typeof item === 'string' || typeof item === 'number' ? new FakeText(String(item)) : item)
      }
    }
    replaceChildren(...items) {
      this.children = []
      this.append(...items)
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
        this.parentElement = null
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
    dispatch(type, event = {}) {
      const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event }
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
    }
    click() { this.dispatch('click') }
    contains(other) {
      if (other === this) return true
      return this.children.some((c) => c.contains?.(other))
    }
    get textContent() {
      const own = this._text ?? ''
      const kids = this.children.map((c) => c.textContent).join('')
      const sr = this.shadowRoot ? this.shadowRoot.textContent : ''
      return own + kids + sr
    }
    set textContent(v) { this._text = String(v ?? ''); this.children = [] }
  }
  class FakeText extends FakeNode {
    constructor(text) { super(3); this._text = String(text ?? '') }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super(1)
      this.tagName = String(tag).toUpperCase()
      this.attrs = new Map()
      this.dataset = {}
      this.style = { cssText: '' }
      this.hidden = false
      this.value = ''
      this.checked = false
      this.disabled = false
      this.className = ''
      this.scrollTop = 0
      this.shadowRoot = null
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('#shadow')
      this.shadowRoot.host = this
      return this.shadowRoot
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
    }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    getBoundingClientRect() { return { left: 20, top: 20, width: 1000, height: 700 } }
    walk(pred, out = []) {
      if (pred(this)) out.push(this)
      for (const c of this.children) if (c instanceof FakeElement) c.walk(pred, out)
      if (this.shadowRoot) this.shadowRoot.walk(pred, out)
      return out
    }
    querySelector(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1)
        return this.walk((n) => String(n.className).split(/\s+/).includes(cls))[0] ?? null
      }
      return null
    }
  }
  const prev = {
    Node: globalThis.Node,
    Element: globalThis.Element,
    document: globalThis.document,
    fetch: globalThis.fetch,
  }
  globalThis.Node = FakeNode
  globalThis.Element = FakeElement
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeText(t),
    getSelection: () => null,
  }
  return {
    FakeElement,
    restore() {
      globalThis.Node = prev.Node
      globalThis.Element = prev.Element
      globalThis.document = prev.document
      globalThis.fetch = prev.fetch
    },
  }
}

const silentLogger = { info() {}, debug() {}, warn() {}, error() {} }

/** 生成一个最小合法的 OggS 测试载荷（用于魔数嗅探与归档校验）。 */
function makeOggPayload(tag = 'test') {
  return Buffer.concat([Buffer.from('OggS\x00\x02', 'binary'), Buffer.from(tag, 'utf8'), Buffer.alloc(64, 0x11)])
}

/** 构造模拟常驻 ASR Worker 脚本（严格遵循 local-asr-worker.py --server JSONL 协议）。 */
async function writeFakeResidentAsrScript(dir) {
  const scriptPath = join(dir, 'fake-asr-server.mjs')
  const code = `
import { createInterface } from 'node:readline'

let modelLoaded = false
const streams = new Map()
const rl = createInterface({ input: process.stdin })

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

send({ ok: true, event: 'ready', protocol: 1, model: 'fake-mlx', vadLoaded: true, idleUnloadSec: 180 })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try { req = JSON.parse(trimmed) } catch { return }
  const id = req.id
  if (req.cmd === 'ping') {
    send({ id, ok: true, pong: true, modelLoaded, activeStreams: streams.size })
    return
  }
  if (req.cmd === 'stream_open') {
    streams.set(req.streamId, { chunks: 0, hotwords: req.hotwords || [], pendingText: '' })
    send({ id, ok: true, streamId: req.streamId, activeStreams: streams.size })
    return
  }
  if (req.cmd === 'stream_pcm') {
    const st = streams.get(req.streamId)
    if (!st) { send({ id, ok: false, error: 'unknown stream' }); return }
    st.chunks += 1
    modelLoaded = true
    const raw = Buffer.from(req.pcmBase64 || '', 'base64').toString('utf8')
    // 约定：若测试负载含 "UTTER:" 则立刻产出一段话；若含 "GAP_UTTER:" 则带 12 分钟后的时间戳
    const segments = []
    if (raw.includes('GAP_UTTER:')) {
      const text = raw.split('GAP_UTTER:')[1].trim()
      segments.push({ startMs: 750_000, endMs: 753_000, speaker: '发言人', text, asrSec: 0.05 })
    } else if (raw.includes('UTTER:')) {
      const text = raw.split('UTTER:')[1].trim()
      segments.push({ startMs: st.chunks * 1000, endMs: st.chunks * 1000 + 2500, speaker: '发言人', text, asrSec: 0.05 })
    } else if (raw.includes('TAIL:')) {
      st.pendingText = raw.split('TAIL:')[1].trim()
    }
    send({ id, ok: true, streamId: req.streamId, speechActive: segments.length > 0, modelLoaded, segments })
    return
  }
  if (req.cmd === 'stream_close') {
    const st = streams.get(req.streamId)
    streams.delete(req.streamId)
    const segments = st?.pendingText
      ? [{ startMs: 760_000, endMs: 762_000, speaker: '发言人', text: st.pendingText, asrSec: 0.03 }]
      : []
    send({ id, ok: true, streamId: req.streamId, modelLoaded, activeStreams: streams.size, segments })
    return
  }
  if (req.cmd === 'transcribe_file') {
    modelLoaded = true
    // 稍微延迟以便测试共享串行互斥锁
    await new Promise((r) => setTimeout(r, 40))
    send({
      id,
      ok: true,
      engine: 'mlx-audio-resident',
      model: req.model || 'fake-mlx',
      audioPath: req.audioPath,
      audioDurationMs: 60000,
      speechDurationMs: 25000,
      silenceRatio: 0.58,
      chunkCount: 1,
      hotwordsUsed: req.hotwords || [],
      segmentCount: 1,
      timings: { totalSec: 0.04 },
      segments: [{ index: 1, startMs: 1000, endMs: 5000, gapBeforeMs: 0, speaker: '发言人', text: '离线归档讨论 flowengine 和 memcore 进度' }],
    })
    return
  }
  if (req.cmd === 'unload') {
    modelLoaded = false
    send({ id, ok: true, unloaded: true, modelLoaded })
    return
  }
  if (req.cmd === 'shutdown') {
    send({ id, ok: true, shutdown: true })
    process.exit(0)
  }
})
`
  await writeFile(scriptPath, code, 'utf8')
  return scriptPath
}

/** 构造模拟原生 A1 BLE 采集器脚本（验证 NDJSON 协议、实时流、离线拉取、崩溃自愈与优雅退出）。 */
async function writeFakeA1CollectorScript(dir, { crashFirstRun = false, markerFile = '' } = {}) {
  const scriptPath = join(dir, 'fake-a1-collector.mjs')
  const code = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
const outDir = argVal('--out-dir') || process.cwd()
mkdirSync(outDir, { recursive: true })
const deviceId = argVal('--device-id') || 'a1-default'
const marker = ${JSON.stringify(markerFile)}
const crashFirst = ${JSON.stringify(crashFirstRun)}

function emit(kind, fields = {}) {
  process.stdout.write(JSON.stringify({ v: 1, kind, ts: Date.now(), ...fields }) + '\\n')
}

if (crashFirst && marker && !existsSync(marker)) {
  writeFileSync(marker, 'crashed-once', 'utf8')
  emit('state', { deviceId, state: 'starting' })
  setTimeout(() => process.exit(17), 30)
} else {
  const sn = '2010TEST00001N009999'
  const fid = 1774845600
  const oggPath = join(outDir, 'a1_' + sn + '_' + fid + '.ogg')
  emit('ready', { version: '0.5.0', headless: false, deviceId, serialNumber: sn, bluetoothAuth: 'allowed' })
  emit('state', { deviceId, serialNumber: sn, state: 'connected', connected: true, deviceName: 'DingTalk A1 Test' })
  emit('device_status', { deviceId, serialNumber: sn, deviceName: 'DingTalk A1 Test', connected: true, batteryPercent: 86, charging: false, firmwareVersion: 'V1.6.88' })

  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    let cmd
    try { cmd = JSON.parse(line) } catch { return }
    if (cmd.kind === 'ping') {
      emit('pong', { requestId: cmd.requestId || '', deviceId, connected: true, streaming: false })
    } else if (cmd.kind === 'sync_offline') {
      const known = new Set((cmd.knownFids || []).map(Number))
      const offlineFid = 1774850000
      let downloaded = 0
      let skipped = 0
      if (known.has(offlineFid)) {
        skipped += 1
      } else {
        const offlinePath = join(outDir, 'a1_' + sn + '_' + offlineFid + '.ogg')
        writeFileSync(offlinePath, Buffer.concat([Buffer.from('OggS\\x00\\x02', 'binary'), Buffer.from('offline-audio'), Buffer.alloc(64, 0x22)]))
        downloaded += 1
        emit('offline_file', {
          deviceId,
          serialNumber: sn,
          fid: offlineFid,
          oggPath: offlinePath,
          archiveBytes: 83,
          durationMs: 45000,
          occurredAt: new Date(offlineFid * 1000).toISOString(),
        })
      }
      emit('offline_sync_result', { requestId: cmd.requestId || '', deviceId, ok: true, listed: 1, downloaded, skipped })
    } else if (cmd.kind === 'shutdown') {
      emit('goodbye', { deviceId, reason: cmd.reason || 'shutdown' })
      process.exit(0)
    }
  })

  // 延迟 60ms 自动推一段实时流（含 1 句语音 + 结束）
  setTimeout(() => {
    writeFileSync(oggPath, Buffer.concat([Buffer.from('OggS\\x00\\x02', 'binary'), Buffer.from('live-a1-stream'), Buffer.alloc(64, 0x33)]))
    emit('stream_start', {
      deviceId,
      serialNumber: sn,
      fid,
      streamId: 'a1:' + sn + ':' + fid,
      sampleRate: 16000,
      channels: 1,
      encoding: 'pcm_s16le',
      oggPath,
      startedAt: new Date(fid * 1000).toISOString(),
    })
    emit('pcm_chunk', {
      deviceId,
      serialNumber: sn,
      fid,
      streamId: 'a1:' + sn + ':' + fid,
      seq: 1,
      startMs: 0,
      durationMs: 200,
      pcmBase64: Buffer.from('UTTER:今天讨论 flowengine 和 memcore 联调安排', 'utf8').toString('base64'),
    })
    setTimeout(() => {
      emit('stream_stop', {
        deviceId,
        serialNumber: sn,
        fid,
        streamId: 'a1:' + sn + ':' + fid,
        oggPath,
        archiveBytes: 84,
        durationMs: 90000,
        packetCount: 4500,
        gapCount: 0,
        reason: 'record_stop',
      })
    }, 80)
  }, 60)
}
`
  await writeFile(scriptPath, code, { encoding: 'utf8', mode: 0o755 })
  return scriptPath
}

test('Resident local ASR worker: streaming VAD + L2 hotword hints + shared serial mutex + idle unload', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-asr-resident-'))
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    // 写入 L2 实体用于热词归一
    store.appendEpisodicEvents({
      source: { id: 'session:seed', kind: 'session', title: 'seed', version: 1 },
      events: [{ eventId: 'ev:s:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '推进 FlowEngine 和 MemCore 项目' }],
    })
    store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [
          { ref: 'd1', name: 'FlowEngine', definition: '平台', evidence: [{ eventId: 'ev:s:1', quote: 'FlowEngine', polarity: 'support' }] },
          { ref: 'd2', name: 'MemCore', definition: '记忆', evidence: [{ eventId: 'ev:s:1', quote: 'MemCore', polarity: 'support' }] },
        ],
      },
    })

    const fakeWorker = await writeFakeResidentAsrScript(rootDir)
    const fakeAudio = join(rootDir, 'sample.ogg')
    await writeFile(fakeAudio, makeOggPayload('batch-file'))

    const runner = createLocalAsrRunner({
      store,
      pythonPath: process.execPath,
      workerScript: fakeWorker,
      useResidentWorker: true,
      logger: silentLogger,
    })

    try {
      assert.equal(runner.isAvailable(), true)
      const opened = await runner.openStream({ streamId: 'live-1', sampleRate: 16000 })
      assert.equal(opened.ok, true)
      assert.ok(opened.hotwordsCount >= 2)

      // 并发发起批量转写与实时流推片，验证共享串行锁不会重叠失败且复用同一常驻模型
      const [batchRes, streamRes] = await Promise.all([
        runner.transcribe({ audioPath: fakeAudio }),
        runner.pushStreamPcm('live-1', Buffer.from('UTTER:刚刚确认 flowengine 上线节奏', 'utf8')),
      ])

      assert.equal(batchRes.ok, true)
      assert.equal(batchRes.segments[0].text, '离线归档讨论 FlowEngine 和 MemCore 进度')
      assert.equal(batchRes.segments[0].rawText, '离线归档讨论 flowengine 和 memcore 进度')

      assert.equal(streamRes.ok, true)
      assert.equal(streamRes.segments.length, 1)
      assert.equal(streamRes.segments[0].text, '刚刚确认 FlowEngine 上线节奏')
      assert.equal(streamRes.segments[0].rawText, '刚刚确认 flowengine 上线节奏')
      assert.equal(runner.workerStatus().modelLoaded, true)

      // 推送尾段并在 closeStream 时冲刷
      await runner.pushStreamPcm('live-1', Buffer.from('TAIL:最后补充 memcore 指标', 'utf8'))
      const closed = await runner.closeStream('live-1')
      assert.equal(closed.segments.length, 1)
      assert.equal(closed.segments[0].text, '最后补充 MemCore 指标')

      // 主动卸载模型释放内存
      const unloaded = await runner.unloadModel()
      assert.equal(unloaded.ok, true)
      assert.equal(runner.workerStatus().modelLoaded, false)
    } finally {
      await runner.stop()
      assert.equal(runner.workerStatus().running, false)
    }
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('AudioIngestHub: live incremental L1/FTS5 + silence-gap Episode split + 3-tier cross-source dedup & lossless upgrade', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-audio-hub-'))
  const archiveDir = join(rootDir, 'recordings')
  const store = createMemoryStore({ filePath: ':memory:' })
  const enqueuedEpisodes = []
  let dwsDownloadCount = 0

  try {
    const fakeWorker = await writeFakeResidentAsrScript(rootDir)
    const localAsr = createLocalAsrRunner({
      store,
      pythonPath: process.execPath,
      workerScript: fakeWorker,
      useResidentWorker: true,
      logger: silentLogger,
    })

    const baseEpoch = Math.floor(Date.now() / 1000) - 180
    await mkdir(archiveDir, { recursive: true })
    const fakeDws = {
      async listMinutes() {
        return {
          rows: [
            // 与 A1 实时流时间差 15s、时长相近的同一段录音（云端带更好标题）
            {
              taskUuid: 'dws-task-dup-1',
              title: '周二产品架构评审会',
              occurredAt: new Date((baseEpoch + 15) * 1000).toISOString(),
              durationMs: 92_000,
              status: 15,
            },
            // 另一段只在云端存在的全新录音
            {
              taskUuid: 'dws-task-only-2',
              title: '客户回访记录',
              occurredAt: new Date((baseEpoch + 7200) * 1000).toISOString(),
              durationMs: 60_000,
              status: 15,
            },
          ],
        }
      },
      async archiveRecording({ taskUuid, dir, base }) {
        dwsDownloadCount += 1
        const p = join(dir, `${base}.ogg`)
        await writeFile(p, makeOggPayload(taskUuid))
        return { status: 'archived', path: p, mediaType: 'audio/ogg', bytes: 80, sha256: `sha_${taskUuid}` }
      },
    }

    store.updateSettings({ recordingEnabled: true, recordingTranscriptMode: 'local_asr', localAsrGapSplitMinutes: 10 })

    const capture = createCapture({
      store,
      dws: fakeDws,
      localAsr,
      archiveDir,
      defaultA1ConfigPath: '',
      logger: silentLogger,
      onEpisodeEnqueued: (ep) => enqueuedEpisodes.push(ep),
    })

    try {
      // 1. 模拟 A1 实时音频流开始 -> 边录边增量写 L1（实时可检索！）
      const sn = '2010A3E254301N001082'
      const liveOgg = join(archiveDir, `a1_${sn}_${baseEpoch}.ogg`)
      await capture.audioHub.handleStreamStart({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${baseEpoch}`,
        externalId: `a1_${sn}_${baseEpoch}`,
        dedupKeys: buildA1DedupKeys({ serialNumber: sn, fid: baseEpoch }),
        deviceSn: sn,
        fid: baseEpoch,
        startedAt: new Date(baseEpoch * 1000).toISOString(),
        archivePath: liveOgg,
      })

      await capture.audioHub.handleStreamPcm({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${baseEpoch}`,
        pcmBuffer: Buffer.from('UTTER:上午先对齐量子路由方案和灰度指标', 'utf8'),
      })

      // 录音尚未停止时，FTS5 与 recentHeard 已经能立刻查到刚刚说的话！
      const midSearch = store.searchRecordingTranscripts('量子路由')
      assert.equal(midSearch.length, 1, '实时收音期间必须边录边可检索')
      assert.equal(midSearch[0].providerId, 'a1-ble')
      const midRecent = capture.recentHeard({ limit: 10 })
      assert.equal(midRecent.isListeningLive, true)
      assert.equal(midRecent.segments.some((s) => s.text.includes('量子路由')), true)

      // 2. 间隔超过 10 分钟后继续说话 -> 自动将上一段切出第一个 meeting Episode
      await capture.audioHub.handleStreamPcm({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${baseEpoch}`,
        pcmBuffer: Buffer.from('GAP_UTTER:下午补充压测验收门槛', 'utf8'),
      })
      assert.equal(enqueuedEpisodes.length, 1, '超过静音切段阈值应自动切出第一段 meeting Episode')
      assert.equal(enqueuedEpisodes[0].episodeKind, 'meeting')

      // 3. 结束实时流 -> 切出第二段 meeting Episode，且无重叠区间冲突
      await writeFile(liveOgg, makeOggPayload('live-final'))
      const stopRes = await capture.audioHub.handleStreamStop({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${baseEpoch}`,
        archivePath: liveOgg,
        durationMs: 90_000,
        packetCount: 4500,
        gapCount: 0,
        reason: 'record_stop',
      })
      assert.equal(stopRes.ok, true)
      assert.equal(stopRes.episodes, 1)
      assert.equal(enqueuedEpisodes.length, 2, 'stream_stop 应切出剩余未覆盖片段为独立 Episode')

      // 4. Tier 1 跨源去重：同一 fid 经由 A1 离线拉取再次到达 -> 绝不重复新建源或重复转写
      const offlineDup = await capture.audioHub.ingestArchivedRecording({
        providerId: 'a1-ble',
        ingestMode: 'sync_pull',
        externalId: `a1_${sn}_${baseEpoch}`,
        dedupKeys: buildA1DedupKeys({ serialNumber: sn, fid: baseEpoch }),
        occurredAt: new Date(baseEpoch * 1000).toISOString(),
        durationMs: 90_000,
        audioPath: liveOgg,
      })
      assert.equal(offlineDup.ok, true)
      assert.equal(offlineDup.queuedForAsr, false)
      assert.equal(store.listSources().filter((s) => s.kind === 'recording').length, 1)

      // 5. Tier 3 跨源去重：DWS 同步看到同一时段相近时长的云端录音 -> 不下载重复音频、合并谱系并升级标题！
      const syncRes = await capture.captureRecordings({ skipAsr: true })
      assert.equal(syncRes.ok, true)
      assert.equal(syncRes.deduplicated, 1, 'DWS 重复录音应命中跨源去重')
      assert.equal(dwsDownloadCount, 1, '命中跨源去重的 DWS 录音不得重复下载音频，仅下载全新录音')

      const allRecs = store.listSources().filter((s) => s.kind === 'recording')
      assert.equal(allRecs.length, 2, '跨源去重后只应保留 2 条规范录音源（1 条融合 + 1 条 DWS 独有）')
      const canonicalA1 = store.getSource(`recording:a1_${sn}_${baseEpoch}`)
      assert.equal(canonicalA1.title, '周二产品架构评审会', '应无损合并 DWS 的高质量标题')
      assert.equal(canonicalA1.metadata.dedupKeys.includes('dws:dws-task-dup-1'), true)
      assert.equal(canonicalA1.metadata.provenance.length >= 3, true, '应完整保留实时流 + 离线拉取 + DWS 三路来源谱系')

      // 6. Tier 2 音频内容 SHA-256 去重：通过本机推流导入完全相同内容的 Ogg 文件 -> 命中去重
      const pushDup = await capture.audioHub.ingestArchivedRecording({
        providerId: 'loopback-push',
        ingestMode: 'push_ingest',
        externalId: 'push-same-bytes',
        occurredAt: new Date((baseEpoch + 10000) * 1000).toISOString(),
        audioPath: liveOgg,
      })
      assert.equal(pushDup.deduplicated, true)
      assert.equal(pushDup.matchTier, 'audio_sha256')

      // 7. 实时流存在丢包（gapCount > 0）时，离线拉取到无损文件应触发归档升级与无损重转写
      const gappedFid = baseEpoch + 300
      const gappedOgg = join(archiveDir, `a1_${sn}_${gappedFid}.ogg`)
      const losslessOgg = join(archiveDir, `a1_${sn}_${gappedFid}_lossless.ogg`)
      await writeFile(gappedOgg, makeOggPayload('gapped'))
      await writeFile(losslessOgg, makeOggPayload('lossless-complete'))
      await capture.audioHub.handleStreamStart({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${gappedFid}`,
        externalId: `a1_${sn}_${gappedFid}`,
        dedupKeys: buildA1DedupKeys({ serialNumber: sn, fid: gappedFid }),
        deviceSn: sn,
        fid: gappedFid,
        archivePath: gappedOgg,
      })
      await capture.audioHub.handleStreamStop({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${gappedFid}`,
        archivePath: gappedOgg,
        durationMs: 30_000,
        gapCount: 3,
      })
      const upgraded = await capture.audioHub.ingestArchivedRecording({
        providerId: 'a1-ble',
        ingestMode: 'sync_pull',
        externalId: `a1_${sn}_${gappedFid}_offline`,
        dedupKeys: buildA1DedupKeys({ serialNumber: sn, fid: gappedFid }),
        audioPath: losslessOgg,
        skipAsr: true,
      })
      assert.equal(upgraded.upgradedLossless, true, '实时流有丢包时离线拉取应无损升级归档')
      assert.equal(store.getSource(`recording:a1_${sn}_${gappedFid}`).metadata.audioPath, losslessOgg)

      // 8. 自定义第 4 路 Provider 可插拔注册（验证可扩展性）
      let customStarted = false
      capture.registerAudioProvider(defineAudioSourceProvider({
        id: 'ios-a1core-companion',
        name: 'iPhone A1Core 伴侣',
        kind: 'push_gateway',
        modes: ['push_ingest', 'realtime_stream'],
        async start() { customStarted = true },
        async stop() { customStarted = false },
        status: () => ({ state: customStarted ? 'connected' : 'idle' }),
      }))
      assert.equal(capture.audioStatus().providers.some((p) => p.id === 'ios-a1core-companion'), true)
      assert.ok(textJaccardSimilarity('今天评审量子路由上线方案', '今天评审了量子路由的上线方案！') >= 0.5)
    } finally {
      await capture.stop()
    }
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Managed A1 BLE provider: multi-device discovery, zero secret leakage, crash backoff recovery & live/offline ingest', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-a1-managed-'))
  const archiveDir = join(rootDir, 'recordings')
  const store = createMemoryStore({ filePath: ':memory:' })
  const logs = []
  const captureLogger = {
    info: (m) => logs.push(String(m)),
    debug: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)),
  }

  try {
    const fakeSecret = 'SYNTHETIC_SECRET_NEVER_LEAK_123456'
    const cfg1Path = join(rootDir, 'device-default.json')
    const cfg2Path = join(rootDir, 'device-second.json')
    await writeFile(cfg1Path, JSON.stringify({
      did: 'did-test-1',
      corp_id: 'corp-test-1',
      device_secret: fakeSecret,
      serial_number: '2010TEST00001N009999',
      model: 'DingTalk A1 Lite',
    }), 'utf8')
    await writeFile(cfg2Path, JSON.stringify({
      did: 'did-test-2',
      corp_id: 'corp-test-2',
      device_secret: 'ANOTHER_SYNTHETIC_SECRET_654321',
      serial_number: '2010TEST00001N008888',
      model: 'DingTalk A1 Pro',
    }), 'utf8')

    // 验证配置元信息检查与多设备发现绝不暴露 device_secret
    const meta1 = inspectA1DeviceConfigFile(cfg1Path, captureLogger)
    assert.equal(meta1.valid, true)
    assert.equal(meta1.hasSecret, true)
    assert.equal(JSON.stringify(meta1).includes(fakeSecret), false, 'inspectA1DeviceConfigFile 不得包含真实密钥')

    const discovered = discoverA1DeviceConfigs({
      audioSources: {
        a1Ble: {
          autoDiscoverDefaultConfig: true,
          devices: [{ id: 'a1-pro', label: '会议室卡片', configPath: cfg2Path, enabled: true }],
        },
      },
    }, { defaultConfigPath: cfg1Path, logger: captureLogger })
    assert.equal(discovered.length, 2, '应同时发现默认设备与工作台扩展设备')
    assert.equal(JSON.stringify(discovered).includes(fakeSecret), false)
    assert.equal(JSON.stringify(discovered).includes('ANOTHER_SYNTHETIC_SECRET_654321'), false)

    // 测试内置采集器进程托管：首次崩溃 -> 自动退避重启 -> 实时流 + 离线同步 + 绝不泄漏密钥
    const crashMarker = join(rootDir, 'crashed.flag')
    const fakeCollector = await writeFakeA1CollectorScript(rootDir, { crashFirstRun: true, markerFile: crashMarker })
    const fakeAsrWorker = await writeFakeResidentAsrScript(rootDir)

    const localAsr = createLocalAsrRunner({
      store,
      pythonPath: process.execPath,
      workerScript: fakeAsrWorker,
      useResidentWorker: true,
      logger: captureLogger,
    })

    const capture = createCapture({
      store,
      localAsr,
      archiveDir,
      defaultA1ConfigPath: cfg1Path,
      a1HelperPath: fakeCollector,
      logger: captureLogger,
    })

    // 缩减退避以便单测在 1s 内验证真实崩溃重启自愈
    const a1Provider = capture.audioHub.getProvider('a1-ble')
    assert.ok(a1Provider)

    try {
      await capture.start()
      // 等待首次崩溃（30ms）+ 退避重启（2s）+ 实时流完成
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const rec = store.getSource('recording:a1_2010TEST00001N009999_1774845600')
        if (rec && rec.metadata?.asrStatus === 'completed') break
        await new Promise((r) => setTimeout(r, 60))
      }

      assert.equal(existsSync(crashMarker), true, '应先触发首次崩溃')
      const liveSource = store.getSource('recording:a1_2010TEST00001N009999_1774845600')
      assert.ok(liveSource, '崩溃退避自愈后应成功接收并入库 A1 实时录音')
      assert.equal(liveSource.metadata.asrStatus, 'completed')

      const st = capture.audioStatus()
      const a1Status = st.providers.find((p) => p.id === 'a1-ble')
      assert.equal(a1Status.connected, true)
      assert.equal(a1Status.batteryPercent, 86)
      assert.equal(a1Status.firmwareVersion, 'V1.6.88')

      // 触发按源离线拉取同步
      const syncOut = await capture.captureRecordings({ providerId: 'a1-ble' })
      assert.equal(syncOut.ok, true)
      assert.equal(syncOut.archived, 1, '离线同步应拉下新的离线录音')

      // 再次触发离线同步：因为 knownFids 已包含 offlineFid，应跳过不重复下载
      const syncOut2 = await capture.captureRecordings({ providerId: 'a1-ble' })
      assert.equal(syncOut2.ok, true)
      assert.equal(syncOut2.providers['a1-ble'].skipped, 1)

      // 全量审计：状态、数据库、日志均不得含任何密钥字符
      const serialized = JSON.stringify({ status: st, sources: store.listSources(), logs })
      assert.equal(serialized.includes(fakeSecret), false, '任何状态、数据库与日志严禁泄漏 deviceSecret')
    } finally {
      await capture.stop()
    }

    // 优雅降级验证：无设备配置且无 helper 时 start() 不抛错、不阻塞
    const degradedStore = createMemoryStore({ filePath: ':memory:' })
    const degradedCapture = createCapture({
      store: degradedStore,
      archiveDir,
      defaultA1ConfigPath: join(rootDir, 'nonexistent-device.json'),
      a1HelperPath: join(rootDir, 'nonexistent-bin'),
      logger: silentLogger,
    })
    try {
      await degradedCapture.start()
      const degStatus = degradedCapture.audioStatus().providers.find((p) => p.id === 'a1-ble')
      assert.equal(degStatus.state, 'unavailable')
    } finally {
      await degradedCapture.stop()
      degradedStore.close()
    }
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Loopback push endpoints + extended dsh_assistant_recordings tool + AGENTS.md + Workbench UI rendering', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-audio-e2e-'))
  const archiveDir = join(rootDir, 'recordings')
  const assistantDir = join(rootDir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:' })
  let server
  let capture
  let disposeTools
  let disposeView
  const dom = installMiniDom()
  const origFetch = globalThis.fetch

  try {
    const fakeWorker = await writeFakeResidentAsrScript(rootDir)
    const localAsr = createLocalAsrRunner({
      store,
      pythonPath: process.execPath,
      workerScript: fakeWorker,
      useResidentWorker: true,
      logger: silentLogger,
    })
    capture = createCapture({
      store,
      localAsr,
      archiveDir,
      defaultA1ConfigPath: '',
      logger: silentLogger,
    })
    const core = createWorkbenchCore({
      ctx: {},
      store,
      capture,
      defaultAssistantWorkspace: assistantDir,
      logger: silentLogger,
    })

    // 绑定专属小助理会话以便测试工具与 AGENTS.md
    store.setBinding({ sessionId: 'ses:assistant', title: '小助理', cwd: assistantDir, dedicated: true }, 0)
    await core.syncAssistantInstructions()
    const agentsMd = readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8')
    assert.equal(agentsMd.includes('耳朵'), true, 'AGENTS.md 应明确赋予小助理内置听觉（耳朵）能力')
    assert.equal(agentsMd.includes('dsh_assistant_recordings'), true)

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
    const handler = createWorkbenchHandler(() => core, { archiveDir, logger: silentLogger })
    server = createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/plugins/dsh-assistant/workbench`

    // 1. 查询听觉源状态
    const statusRes = await (await origFetch(`${base}/audio/sources`)).json()
    assert.equal(statusRes.providers.length >= 3, true)

    // 2. 通过本机回环 HTTP 推流端点推送一条实时流（混合 JSON + 二进制 application/octet-stream PCM）
    const started = await (await origFetch(`${base}/audio/ingest/stream/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Mac 麦克风即时备忘', clientName: 'mac-mic-bridge', sampleRate: 16000 }),
    })).json()
    assert.equal(started.ok, true)
    assert.ok(started.streamId)

    const binChunk = await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(started.streamId)}/chunk`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('UTTER:周五前完成小助理听觉中枢灰度发布', 'utf8'),
    })).json()
    assert.equal(binChunk.ok, true)
    assert.equal(binChunk.segments, 1)

    const stopped = await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(started.streamId)}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'user_done' }),
    })).json()
    assert.equal(stopped.ok, true)
    assert.equal(stopped.episodes, 1)

    // 3. 通过本机导入端点导入 Ogg 文件 & 拒绝伪造 XML 错误体
    const badFile = await origFetch(`${base}/audio/ingest/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '坏文件', audioBase64: Buffer.from('<Error>expired</Error>').toString('base64') }),
    })
    assert.equal(badFile.status, 400)

    const goodFile = await (await origFetch(`${base}/audio/ingest/file`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        externalId: 'ios-companion-001',
        title: 'iPhone 伴侣同步录音',
        audioBase64: makeOggPayload('ios-a1core').toString('base64'),
        skipAsr: true,
      }),
    })).json()
    assert.equal(goodFile.ok, true)

    // 4. 测试独立启停开关接口
    const toggledOff = await (await origFetch(`${base}/audio/sources/loopback-push/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })).json()
    assert.equal(toggledOff.ok, true)
    assert.equal(toggledOff.enabled, false)
    const blockedPush = await origFetch(`${base}/audio/ingest/stream/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '应被拒绝' }),
    })
    assert.equal(blockedPush.status, 403)
    await origFetch(`${base}/audio/sources/loopback-push/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })

    // 5. 测试扩展后的 dsh_assistant_recordings 工具（status / recent / search / list）
    const recTool = registeredTools.get('dsh_assistant_recordings')
    assert.ok(recTool)
    const toolStatus = await recTool.execute({ action: 'status' }, { agent: { id: 'ses:assistant' }, callId: 't1' })
    assert.equal(toolStatus.providers.some((p) => p.id === 'a1-ble'), true)
    const toolRecent = await recTool.execute({ action: 'recent', limit: 10 }, { agent: { id: 'ses:assistant' }, callId: 't2' })
    assert.equal(toolRecent.segments.some((s) => s.text.includes('听觉中枢灰度发布')), true)
    const toolSearch = await recTool.execute({ action: 'search', query: '灰度发布' }, { agent: { id: 'ses:assistant' }, callId: 't3' })
    assert.equal(toolSearch.hits.length, 1)
    assert.equal(toolSearch.hits[0].providerId, 'loopback-push')

    // 6. 测试工作台 UI「来源与同步」渲染听觉源状态与开关（且不泄漏内部工程术语）
    const baseOrigin = `http://127.0.0.1:${server.address().port}`
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${baseOrigin}${input}` : input
      return origFetch(url, init)
    }
    const { mountWorkbench } = await import('../src/workbench-view.js')
    const container = new dom.FakeElement('div')
    disposeView = mountWorkbench(container)
    const waitTick = (ms = 80) => new Promise((r) => setTimeout(r, ms))
    await waitTick(120)

    const sourcesTab = container.walk((n) => n.tagName === 'BUTTON').find((b) => (
      b.textContent.includes('来源') || String(b.getAttribute('aria-label') || '').includes('来源')
    ))
    assert.ok(sourcesTab, '顶部导航应包含来源入口')
    sourcesTab.click()
    await waitTick(60)
    const txt = container.textContent
    assert.equal(txt.includes('听觉源'), true, '来源页应渲染听觉源卡片')
    assert.equal(txt.includes('实时转录'), true, '来源页听觉源下方应直接内嵌实时转录阅读面板')
    assert.equal(txt.includes('钉钉 A1 蓝牙听记卡'), true, '应展示 A1 蓝牙听觉源')
    assert.equal(txt.includes('钉钉云端听记'), true, '应展示钉钉云端听觉源')
    assert.equal(txt.includes('本机推流与导入接入'), true, '应展示本机推流接入源')

    // 7. 验证历史录音逐字稿可展开查看（GET /recordings/:id/transcript）
    const recToggleBtn = container.walk((n) => n.tagName === 'BUTTON').find((b) => b.dataset?.toggleRecordingTranscript === started.sourceId)
    assert.ok(recToggleBtn, '录音与转写列表应提供「查看逐字稿」入口')
    recToggleBtn.click()
    await waitTick(100)
    const expandedBody = container.walk((n) => n.dataset?.recordingTranscriptBody === started.sourceId)[0]
    assert.ok(expandedBody, '点击后应展开单条录音的逐字稿容器')
    assert.equal(expandedBody.textContent.includes('听觉中枢灰度发布'), true, '展开后应能看到历史录音的完整转写逐字稿')

    // 8. 验证实时推流期间：顶栏一键入口自动亮起「收音中」、独立抽屉秒级增量刷新且不打断滚动
    const live2 = await (await origFetch(`${base}/audio/ingest/stream/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '实时字幕真机仿真会议', clientName: 'mac-mic' }),
    })).json()
    assert.equal(live2.ok, true)

    await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(live2.streamId)}/chunk`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pcmBase64: Buffer.from('UTTER:第一句实时字幕验收测试', 'utf8').toString('base64'),
      }),
    })).json()
    await waitTick(160)

    const topbarMicBtn = container.walk((n) => n.tagName === 'BUTTON').find((b) => b.dataset?.liveTranscriptEntry === 'true')
    assert.ok(topbarMicBtn, '顶部 wb-topbar 应有听觉/实时转录一键入口按钮')
    assert.equal(topbarMicBtn.dataset.listening, 'true', '有活跃实时音频流时顶栏入口应自动亮起收音状态')
    assert.equal(topbarMicBtn.textContent.includes('收音中'), true)

    // 点击顶栏入口打开独立抽屉
    topbarMicBtn.click()
    await waitTick(140)
    const drawer = container.walk((n) => String(n.className).includes('wb-transcript-drawer'))[0]
    assert.ok(drawer && drawer.hidden === false, '点击顶栏麦克风按钮应打开实时转录面板')
    const drawerFeed = drawer.walk((n) => n.dataset?.liveTranscriptFeed === 'drawer')[0]
    assert.ok(drawerFeed, '独立抽屉内应包含实时字幕流容器')
    assert.equal(drawerFeed.textContent.includes('第一句实时字幕验收测试'), true, '实时转录面板应展示刚说出的字幕文本')
    // 验证本地时间格式 HH:MM:SS
    assert.match(drawerFeed.textContent, /\d{2}:\d{2}:\d{2}/, '每条字幕应展示本地时区 HH:MM:SS 时间')

    // 记录已有行节点引用，验证后续增量刷新不会销毁重建已有 DOM、也不会打断用户手动翻看
    const firstRowBefore = drawerFeed.walk((n) => String(n.className).includes('wb-transcript-row'))[0]
    assert.ok(firstRowBefore)
    drawerFeed.scrollHeight = 800
    drawerFeed.clientHeight = 200
    drawerFeed.scrollTop = 40
    drawerFeed.dispatch('scroll')
    const jumpBtn = drawer.walk((n) => n.dataset?.liveTranscriptJump === 'true')[0]
    assert.ok(jumpBtn && jumpBtn.hidden === false, '用户手动上滑翻看时应暂停自动滚底并显示「回到最新」按钮')

    // 继续推入第二句实时字幕 -> 验证增量追加、保持滚动位置不变、已有行 DOM 复用
    await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(live2.streamId)}/chunk`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pcmBase64: Buffer.from('UTTER:第二句实时字幕不打断滚动', 'utf8').toString('base64'),
      }),
    })).json()
    await waitTick(180)
    assert.equal(drawerFeed.textContent.includes('第二句实时字幕不打断滚动'), true, '增量刷新应自动追加新字幕')
    assert.equal(drawerFeed.scrollTop, 40, '暂停自动滚底期间增量刷新不得打断用户当前滚动位置')
    const firstRowAfter = drawerFeed.walk((n) => String(n.className).includes('wb-transcript-row'))[0]
    assert.equal(firstRowAfter, firstRowBefore, '增量追加不得销毁重建已有字幕行')
    assert.equal(jumpBtn.textContent.includes('+1'), true, '「回到最新」按钮应提示未读新增条数')

    // 点击「回到最新」恢复自动滚底
    jumpBtn.click()
    assert.equal(drawerFeed.scrollTop, 800, '点击「回到最新」应滚到底部')
    assert.equal(jumpBtn.hidden, true, '回到底部后应隐藏「回到最新」按钮')

    // 关键词过滤验证
    const filterInput = drawer.walk((n) => n.tagName === 'INPUT')[0]
    assert.ok(filterInput, '实时转录面板应提供关键词过滤输入框')
    filterInput.value = '不打断滚动'
    filterInput.dispatch('input')
    assert.equal(drawerFeed.textContent.includes('第二句实时字幕不打断滚动'), true)
    assert.equal(drawerFeed.textContent.includes('第一句实时字幕验收测试'), false, '关键词过滤应仅显示匹配句子')

    // 结束推流 -> 验证收音绿点恢复待机
    await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(live2.streamId)}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'test_done' }),
    })).json()
    const topbarAfterStop = () => container.walk((n) => n.tagName === 'BUTTON').find((b) => b.dataset?.liveTranscriptEntry === 'true')
    assert.ok(await waitFor(() => topbarAfterStop()?.dataset?.listening === 'false', { timeoutMs: 1500 }),
      '推流结束后顶栏入口应恢复非收音态')

    const finalTxt = container.textContent
    for (const banned of ['0 LLM', 'user_calibration', 'L1 ', 'L2 ', 'L3 ']) {
      assert.equal(finalTxt.includes(banned), false, `工作台界面不应泄露内部工程术语「${banned}」`)
    }
  } finally {
    await capture?.stop?.().catch(() => {})
    globalThis.fetch = origFetch
    disposeView?.()
    dom.restore()
    disposeTools?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((done) => server.close(done))
    }
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Bug #1 regression: mid-stream join uses wall-clock occurredAt, recent filter checks recordedAt, and default titles use local timezone', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-audio-bug1-'))
  const archiveDir = join(rootDir, 'recordings')
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    // 验证本地时区标题格式化函数（严禁直接截 UTC）
    assert.equal(formatLocalRecordingStamp('2026-11-30T03:26:36.000Z', 'Asia/Shanghai'), '11-30 11:26')
    assert.equal(formatLocalRecordingStamp('2026-11-30T03:26:36.000Z', 'UTC'), '11-30 03:26')

    // 模拟真实场景：卡片 fid 开始于 4 小时前（UTC 03:26:36 = 北京时间 11:26:36），我们在北京时间 15:39:00 中途连上收音
    const fidStartMs = Date.parse('2026-11-30T03:26:36.000Z')
    const joinWallMs = Date.parse('2026-11-30T07:39:00.000Z') // 北京时间 15:39:00
    let fakeClock = joinWallMs
    store.updateSettings({ timezone: 'Asia/Shanghai' })

    const fakeWorker = await writeFakeResidentAsrScript(rootDir)
    const localAsr = createLocalAsrRunner({
      store,
      pythonPath: process.execPath,
      workerScript: fakeWorker,
      useResidentWorker: true,
      logger: silentLogger,
    })
    const capture = createCapture({
      store,
      localAsr,
      archiveDir,
      defaultA1ConfigPath: '',
      logger: silentLogger,
      now: () => fakeClock,
    })

    try {
      const sn = '2010A3E254301N001082'
      const fid = Math.floor(fidStartMs / 1000)
      await capture.audioHub.handleStreamStart({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${fid}`,
        externalId: `a1_${sn}_${fid}`,
        dedupKeys: buildA1DedupKeys({ serialNumber: sn, fid }),
        deviceSn: sn,
        fid,
        startedAt: new Date(fidStartMs).toISOString(),
      })

      const src = store.getSource(`recording:a1_${sn}_${fid}`)
      assert.equal(src.title, 'A1 实时录音 11-30 11:26', '默认标题应按本地时区（11:26）格式化，而非 UTC（03:26）')
      assert.equal(src.metadata.fidStartedAt, '2026-11-30T03:26:36.000Z', '应保留原始 fidStartedAt 供归档与去重参考')
      assert.equal(src.metadata.midStreamJoined, true, '偏差超过 60 秒时应标记 midStreamJoined')
      assert.equal(src.metadata.streamJoinedAt, new Date(joinWallMs).toISOString())

      fakeClock = joinWallMs + 12_000
      await capture.audioHub.handleStreamPcm({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${fid}`,
        pcmBuffer: Buffer.from('UTTER:中途接入的实时语音必须带当前壁钟时间', 'utf8'),
      })

      const evs = store.listSourceEvents(`recording:a1_${sn}_${fid}`)
      assert.equal(evs.length, 1)
      const segMs = Date.parse(evs[0].occurredAt)
      assert.equal(Math.abs(segMs - (joinWallMs + 1000)) < 5000, true, `实时分片 occurredAt 应基于接入壁钟时间，而非 4 小时前；实际=${evs[0].occurredAt}`)

      // recentHeard(sinceMinutes=30) 必须 100% 查到刚说出的内容
      const recent = capture.recentHeard({ sinceMinutes: 30, limit: 20 })
      assert.equal(recent.segments.some((s) => s.text.includes('中途接入的实时语音')), true, 'recent(sinceMinutes=30) 应查到中途接入刚转录的句子')

      // 兼容已有历史遗留的实时流脏数据（occurred_at 仍是 4 小时前，但 recorded_at 是刚刚写入的）
      store.appendEpisodicEvents({
        source: {
          id: 'recording:a1_legacy_skew',
          kind: 'recording',
          title: 'A1 实时录音 遗留测试',
          occurredAt: '2026-11-30T03:26:36.000Z',
          status: 'ready',
          metadata: { providerId: 'a1-ble', ingestMode: 'realtime_stream' },
        },
        events: [{
          eventId: 'ev:recording:a1_legacy_skew:v1:1',
          sourceId: 'recording:a1_legacy_skew',
          sourceVersion: 1,
          sourceSeq: 1,
          eventType: 'transcript_segment',
          role: '发言人',
          authority: 'meeting_participant',
          content: '历史遗留时间戳偏移的实时片段',
          locator: { providerId: 'a1-ble', ingestMode: 'realtime_stream', startMs: 0, endMs: 2000 },
          occurredAt: '2026-11-30T03:26:36.000Z',
        }],
      })
      // 同时写入一条 2 天前的离线同步录音（不应误入 recent 30 分钟）
      store.appendEpisodicEvents({
        source: {
          id: 'recording:offline_old_2d',
          kind: 'recording',
          title: '两天前离线会议',
          occurredAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
          status: 'ready',
          metadata: { providerId: 'dingtalk-dws', ingestMode: 'sync_pull' },
        },
        events: [{
          eventId: 'ev:recording:offline_old_2d:v1:1',
          sourceId: 'recording:offline_old_2d',
          sourceVersion: 1,
          sourceSeq: 1,
          eventType: 'transcript_segment',
          role: '发言人',
          authority: 'meeting_participant',
          content: '两天前的离线旧录音内容',
          locator: { providerId: 'dingtalk-dws', ingestMode: 'sync_pull' },
          occurredAt: new Date(Date.now() - 48 * 3600_000).toISOString(),
        }],
      })

      const since30MinReal = new Date(Date.now() - 30 * 60_000).toISOString()
      const recentFromStore = store.listRecentRecordingEvents({ since: since30MinReal, limit: 30 })
      assert.equal(recentFromStore.some((s) => s.text.includes('历史遗留时间戳偏移的实时片段')), true, 'listRecentRecordingEvents 应对 realtime_stream 兼容按 recorded_at 筛选')
      assert.equal(recentFromStore.some((s) => s.text.includes('两天前的离线旧录音内容')), false, '两天前的离线同步录音不应误入最近 30 分钟实时列表')

      await capture.audioHub.handleStreamStop({
        providerId: 'a1-ble',
        streamId: `a1:${sn}:${fid}`,
        reason: 'test_done',
      })
    } finally {
      await capture.stop()
    }
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Bundled macOS native dsh-assistant-a1.app passes --headless protocol handshake', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('仅在 macOS 验证原生 A1 .app 二进制')
    return
  }
  assert.equal(existsSync(defaultA1HelperPath), true, 'runtime/bin/darwin/dsh-assistant-a1.app 应已编译存在')
  const probe = await probeA1Helper(defaultA1HelperPath, { timeoutMs: 15_000 })
  assert.equal(probe.ok, true, `A1 原生采集器 --headless 握手应通过，实际: ${JSON.stringify(probe)}`)
  assert.equal(probe.seen.includes('ready'), true)
  assert.equal(probe.seen.includes('pong'), true)
  assert.equal(probe.seen.includes('offline_sync_result'), true)
})
