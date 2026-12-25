/**
 * test/workbench-audio-low-latency.test.mjs
 *
 * 覆盖听觉低延迟全面优化 4 项增量能力 + 默认路由升级回归：
 *  1. 默认实时流优先级（直连 H20 → 本机 MLX → DSTN）与 0.5.2 历史默认配置无损升级；
 *  2. 快轨「保此刻」超水位跳帧（Hub 消费队列 + MCP 攒包队列）：丢弃陈旧未转写帧、时间轴对齐、遥测统计、原始音频零丢损待慢轨补全；
 *  3. 缩短实时切片粒度（5.5s / 500ms）+ 本地 MLX `livePartial` 流式草稿端到端透出（status / recent / live_context）与 Python StreamingVadSession 验证；
 *  4. 系统音频音乐/媒体过滤（原生 Process Tap 协议握手与热更新 + 歌词/歌声声纹防污染 + L2 业务事项弱关联保护）；
 *  5. A1 实时流同时间戳重复片段（如 88400-89400ms、206200-207200ms）源头 + 入库双保险幂等去重。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import {
  createMemoryStore,
  DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS,
  DEFAULT_FAST_TRACK_SETTINGS,
} from '../src/workbench-memory-store.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createRemoteAsrClient } from '../src/workbench-remote-asr.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { createAudioIngestHub } from '../src/workbench-audio-hub.js'
import { createMacAudioProvider, defaultMacAudioHelperPath } from '../src/workbench-audio-mac.js'
import {
  classifyAudioScene,
  detectMediaLyricsContent,
} from '../src/workbench-audio-intelligence.js'
import { DEFAULT_SPEECH_ROUTES } from '../src/workbench-speech-router.js'

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} }

function writeFakeStreamingLocalWorker(dir) {
  const scriptPath = join(dir, 'fake-streaming-mlx-worker.mjs')
  writeFileSync(scriptPath, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const streams = new Map()
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n') }
send({ event: 'ready', model: 'mlx-community/Fun-ASR-Nano-2512', modelLoaded: true, vadLoaded: true })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.cmd === 'shutdown') {
    send({ id: msg.id, ok: true })
    process.exit(0)
  }
  if (msg.cmd === 'stream_open') {
    streams.set(msg.streamId, {
      totalMs: 0,
      chunkCount: 0,
      openParams: {
        minSilenceMs: msg.minSilenceMs,
        maxUtteranceSec: msg.maxUtteranceSec,
        partialIntervalMs: msg.partialIntervalMs,
      },
    })
    send({ id: msg.id, ok: true, openParams: streams.get(msg.streamId).openParams })
    return
  }
  if (msg.cmd === 'stream_skip') {
    const st = streams.get(msg.streamId)
    if (st) st.totalMs += Math.round(Number(msg.skippedMs || 0))
    send({ id: msg.id, ok: true, skipped: true, totalAudioMs: st?.totalMs ?? 0 })
    return
  }
  if (msg.cmd === 'stream_pcm') {
    const st = streams.get(msg.streamId) || { totalMs: 0, chunkCount: 0 }
    const buf = Buffer.from(msg.pcmBase64 || '', 'base64')
    const durMs = Math.round((buf.length / 2) * 1000 / 16000)
    const startMs = st.totalMs
    st.totalMs += durMs
    st.chunkCount += 1
    streams.set(msg.streamId, st)
    const marker = buf.length > 0 ? buf[0] : 0
    if (marker === 1) {
      // 句中流式草稿（livePartial）
      send({
        id: msg.id,
        ok: true,
        speechActive: true,
        segments: [],
        partial: {
          type: 'partial',
          streamId: msg.streamId,
          segIndex: 0,
          startMs,
          endMs: st.totalMs,
          text: '我们现在核对一下延迟优化',
          latencyMs: 145,
          asrEngine: 'mlx-audio',
        },
        partials: [{
          type: 'partial',
          streamId: msg.streamId,
          segIndex: 0,
          startMs,
          endMs: st.totalMs,
          text: '我们现在核对一下延迟优化',
          latencyMs: 145,
          asrEngine: 'mlx-audio',
        }],
      })
      return
    }
    if (marker === 2) {
      // 句末正式出字
      send({
        id: msg.id,
        ok: true,
        speechActive: false,
        segments: [{
          startMs,
          endMs: st.totalMs,
          text: '我们现在核对一下延迟优化方案。',
        }],
        partial: null,
        partials: [],
      })
      return
    }
    send({ id: msg.id, ok: true, speechActive: false, segments: [], partial: null, partials: [] })
    return
  }
  if (msg.cmd === 'stream_flush' || msg.cmd === 'stream_close') {
    streams.delete(msg.streamId)
    send({ id: msg.id, ok: true, segments: [] })
    return
  }
  send({ id: msg.id, ok: true })
})
`, 'utf8')
  return scriptPath
}

test('默认路由升级：实时流默认 直连 H20 → 本机 MLX → DSTN，历史 0.5.2 未拆分配置自动无损升级', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lowlat-routes-'))
  const store = createMemoryStore({ filePath: ':memory:' })
  const workerScript = writeFakeStreamingLocalWorker(dir)
  const dstnCalls = []
  const fakeCtx = {
    get(key) {
      if (key !== 'deepshareMcp') return undefined
      return {
        listServices: async () => [{
          id: 'h20-ear-asr',
          supplyId: 'sup-h20-1',
          integrationId: 'int-dstn-1',
          online: true,
          connected: true,
        }],
        callTool: async ({ name }) => {
          dstnCalls.push(name)
          if (name === 'ear_health') return { ok: true, fastReady: true, slowReady: true }
          if (name === 'ear_stream_open') return { ok: true, sessionId: 'mcp-s-1' }
          if (name === 'ear_stream_close') return { ok: true, finals: [] }
          return { ok: true, finals: [] }
        },
      }
    },
  }

  // 模拟 0.5.2 升级老用户：settings_json 中保留旧默认 routes.stream_asr = ['remote_service', 'local_edge']
  store.updateSettings({
    audioSources: {
      remoteAsr: {
        enabled: true,
        directEnabled: false,
        dstnEnabled: true,
        transport: 'dsh_host_mcp',
        dstnIntegrationId: 'int-dstn-1',
        dstnSupplyId: 'sup-h20-1',
        dstnServiceId: 'h20-ear-asr',
      },
      speech: {
        routes: {
          stream_asr: ['remote_service', 'local_edge'],
        },
      },
    },
  })

  const localAsr = createLocalAsrRunner({
    ctx: fakeCtx,
    store,
    pythonPath: process.execPath,
    workerScript,
    useResidentWorker: true,
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })

  try {
    assert.deepEqual(DEFAULT_SPEECH_ROUTES.stream_asr, ['direct_h20', 'local_edge', 'dstn_mcp'])
    assert.deepEqual(DEFAULT_SPEECH_ROUTES.deep_refine, ['direct_h20', 'dstn_mcp', 'compute_mesh'])
    assert.deepEqual(DEFAULT_SPEECH_ROUTES.voiceprint_embed, ['direct_h20', 'dstn_mcp', 'compute_mesh'])

    // 0.5.2 升级用户未配置直连 H20、已配 DSTN 且本机 MLX 可用 -> 实时流应自动命中 local_edge（本机 MLX）而非高 RTT 的 DSTN！
    const opened = await localAsr.openStream({ streamId: 'legacy-upgrade-1', sampleRate: 16000 })
    assert.equal(opened.providerId, 'local_edge')
    assert.equal(opened.backend, 'local_mlx')
    assert.equal(dstnCalls.includes('ear_stream_open'), false)
    await localAsr.closeStream('legacy-upgrade-1')

    // 同时 DSTN 凭据与配置完整保留、未遭清空
    const saved = store.settings()
    assert.equal(saved.audioSources.remoteAsr.dstnIntegrationId, 'int-dstn-1')
    assert.equal(saved.audioSources.remoteAsr.dstnEnabled, true)
    assert.equal(saved.audioSources.fastTrack.maxBacklogMs, DEFAULT_FAST_TRACK_SETTINGS.maxBacklogMs)
    assert.equal(saved.audioSources.fastTrack.maxUtteranceSec, DEFAULT_FAST_TRACK_SETTINGS.maxUtteranceSec)
  } finally {
    await localAsr.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('快轨超水位跳帧「保此刻」：Hub 队列 + MCP 攒包双层水位保护，对齐最新窗口且无损保留本地录音待慢轨补全', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lowlat-watermark-'))
  const store = createMemoryStore({ filePath: ':memory:' })
  const archiveFile = join(dir, 'lossless-meeting.wav')
  const rawArchiveContent = Buffer.alloc(16 * 1024, 9)
  writeFileSync(archiveFile, rawArchiveContent)

  const pushedMarkers = []
  const skipEvents = []
  const refineCalls = []
  let releaseFirstPush = null
  let firstPushStarted = false

  const fakeLocalAsr = {
    isAvailable: () => true,
    isRemoteConfigured: () => true,
    isRemoteSlowRefineAvailable: () => true,
    async openStream() {
      return { ok: true, backend: 'local_mlx', providerId: 'local_edge' }
    },
    async skipStreamAudio(streamId, skippedMs) {
      skipEvents.push({ streamId, skippedMs })
      return { ok: true, skippedMs }
    },
    async pushStreamPcm(streamId, pcm) {
      const marker = Buffer.isBuffer(pcm) ? pcm[0] : Buffer.from(String(pcm), 'base64')[0]
      pushedMarkers.push(marker)
      if (!firstPushStarted) {
        firstPushStarted = true
        await new Promise((resolve) => { releaseFirstPush = resolve })
      }
      const totalSkippedMs = skipEvents.reduce((acc, s) => acc + s.skippedMs, 0)
      return {
        ok: true,
        backend: 'local_mlx',
        speechActive: false,
        segments: marker === 25 ? [{
          startMs: totalSkippedMs + 200,
          endMs: totalSkippedMs + 1000,
          text: '此刻最新发言内容',
        }] : [],
      }
    },
    async closeStream() {
      return { ok: true, segments: [] }
    },
    async refine(opts) {
      refineCalls.push(opts)
      return { ok: true, status: 'completed', tracks: [], segments: [] }
    },
    workerStatus: () => ({ available: true, running: true }),
  }

  const hub = createAudioIngestHub({
    store,
    localAsr: fakeLocalAsr,
    archiveDir: dir,
    fastTrackMaxBacklogMs: 3_000, // 3s 紧水位用于快速确定性单测
    logger: silentLogger,
  })

  try {
    await hub.handleStreamStart({
      providerId: 'mac-audio',
      streamId: 'mac:system:wm-1',
      externalId: 'mac_sys_wm_1',
      captureMode: 'system_only',
      archivePath: archiveFile,
    })

    // 连续非阻塞涌入 26 帧 × 200ms = 5.2s（超过 3s 水位），首帧阻塞模拟积压
    const promises = []
    for (let i = 0; i < 26; i += 1) {
      const frame = Buffer.alloc(6400, i) // 200ms @ 16kHz s16le
      promises.push(hub.handleStreamPcm({
        providerId: 'mac-audio',
        streamId: 'mac:system:wm-1',
        pcmBuffer: frame,
        durationMs: 200,
      }))
    }

    // 等待微任务让首帧进入 pushStreamPcm
    await new Promise((r) => setImmediate(r))
    const midStatus = hub.status()
    assert.ok(midStatus.metrics.fastTrackSkippedFrames > 0, '超水位后应立即跳帧清理陈旧未转写帧')
    assert.ok(midStatus.metrics.fastTrackSkippedAudioMs >= 1_000, '应准确记录跳过的音频时长')
    assert.ok(midStatus.activeStreams[0].pendingAudioMs <= 3_000, '跳帧后待处理水位应回落至安全窗口内')

    // 释放首帧，让剩余最新窗口完成转写
    releaseFirstPush?.()
    const results = await Promise.all(promises)
    const skippedCount = results.filter((r) => r?.skipped === true && r?.reason === 'fast_track_backlog_watermark').length
    assert.ok(skippedCount >= 10, `应有大量陈旧帧被跳帧释放（实测 ${skippedCount}）`)
    assert.ok(pushedMarkers.includes(25), '最新一帧（此刻窗口）必须被保留并送达转写')
    assert.ok(pushedMarkers.length < 26, '被跳过的陈旧帧不应再送入慢速 ASR')
    assert.ok(skipEvents.length >= 1, '应通知 ASR 推进跳帧时间轴偏移')

    const stopRes = await hub.handleStreamStop({
      providerId: 'mac-audio',
      streamId: 'mac:system:wm-1',
      archivePath: archiveFile,
      durationMs: 5200,
    })
    // 验证原始录音文件 100% 无损保留在磁盘，且自动入队慢轨精修补全历史
    assert.equal(existsSync(archiveFile), true)
    assert.deepEqual(readFileSync(archiveFile), rawArchiveContent)
    assert.equal(stopRes.refineQueued, true, '流结束后应自动入队慢轨精修无损补全被跳过的历史内容')
    const refineStats = store.taskQueueStats({ types: ['audio_refine'] })
    const totalRefineTasks = (refineStats.queued || 0) + (refineStats.running || 0) + (refineStats.done || 0) + (refineStats.completed || 0)
    assert.ok(totalRefineTasks >= 1 || refineCalls.length >= 1, '慢轨精修任务应已入队或开始执行')

    // 同步验证 MCP 攒包队列自身的水位保护（2B 采样对齐）
    let mcpRelease = null
    const stalledCtx = {
      get(key) {
        if (key !== 'deepshareMcp') return undefined
        return {
          listServices: async () => [{ id: 'h20-ear-asr', supplyId: 'sup-1', integrationId: 'int-1', online: true, connected: true }],
          callTool: async ({ name }) => {
            if (name === 'ear_stream_open') return { ok: true, sessionId: 'wm-mcp-1' }
            if (name === 'ear_stream_push') {
              if (!mcpRelease) {
                await new Promise((r) => { mcpRelease = r })
              }
              return { ok: true, finals: [] }
            }
            return { ok: true, finals: [] }
          },
        }
      },
    }
    store.updateSettings({
      audioSources: {
        remoteAsr: {
          enabled: true,
          dstnEnabled: true,
          transport: 'dsh_host_mcp',
          dstnIntegrationId: 'int-1',
          dstnSupplyId: 'sup-1',
          dstnServiceId: 'h20-ear-asr',
        },
        fastTrack: { maxBacklogMs: 3_000 },
      },
    })
    const remoteClient = createRemoteAsrClient({ ctx: stalledCtx, store, ignoreEnv: true, routeScope: 'dstn', logger: silentLogger })
    const rStream = await remoteClient.openStream({ streamId: 'mcp-wm-1', sampleRate: 16000, maxBacklogMs: 3_000 })
    const frame200 = Buffer.alloc(6400, 3)
    for (let i = 0; i < 25; i += 1) {
      await rStream.sendPcm(frame200)
    }
    const mcpMetrics = rStream.getMetrics()
    assert.ok(mcpMetrics.skipEvents >= 1, 'MCP 攒包队列超水位应触发跳帧')
    assert.ok(mcpMetrics.skippedAudioMs >= 1_000, 'MCP 攒包队列应记录跳过时长')
    assert.ok(mcpMetrics.pendingAudioMs <= 3_000, 'MCP 攒包队列待发水位应压回阈值以内')
    mcpRelease?.()
    await rStream.close({ waitMs: 500 })
  } finally {
    await hub.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('短切片默认参数（5.5s / 500ms）+ 本地 MLX livePartial 端到端透出（status / recent / live_context）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lowlat-partial-'))
  const store = createMemoryStore({ filePath: ':memory:' })
  const workerScript = writeFakeStreamingLocalWorker(dir)

  store.appendEpisodicEvents({
    source: { id: 'session:seed-ear', kind: 'session', title: '听觉优化seed', version: 1, occurredAt: new Date().toISOString() },
    events: [{ eventId: 'ev:session:seed-ear:v1:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '推进延迟优化方案', occurredAt: new Date().toISOString() }],
  })
  store.applyPlan({
    actorAuthority: 'user_direct',
    plan: {
      matters: [{
        ref: 'm_ear',
        title: '延迟优化方案',
        summary: '把听觉实时体感延迟压到 1-3 秒',
        lifecycleStatus: 'active',
        evidence: [{ eventId: 'ev:session:seed-ear:v1:1', quote: '推进延迟优化方案', polarity: 'support' }],
      }],
    },
  })

  const localAsr = createLocalAsrRunner({
    store,
    pythonPath: process.execPath,
    workerScript,
    useResidentWorker: true,
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })
  const capture = createCapture({
    store,
    localAsr,
    archiveDir: join(dir, 'rec'),
    defaultA1ConfigPath: '',
    enableNativeMacAudio: false,
    logger: silentLogger,
  })
  const core = createWorkbenchCore({ store, capture, logger: silentLogger })
  const tools = new Map()
  registerWorkbenchTools({
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
  }, core)

  try {
    const recTool = tools.get('dsh_assistant_recordings')
    assert.ok(recTool)
    store.setBinding({ sessionId: 'test-sess-partial', projectId: 'test-proj' })
    const runRec = async (args) => {
      const raw = await recTool.execute(args, { agent: { id: 'test-sess-partial' } })
      return typeof raw === 'string' ? JSON.parse(raw) : raw
    }

    await capture.audioHub.handleStreamStart({
      providerId: 'mac-audio',
      streamId: 'mac:system:partial-1',
      externalId: 'mac_sys_partial_1',
      captureMode: 'system_only',
    })

    // marker=1 触发本机 MLX 返回 livePartial 草稿
    const pRes = await capture.audioHub.handleStreamPcm({
      providerId: 'mac-audio',
      streamId: 'mac:system:partial-1',
      pcmBuffer: Buffer.alloc(6400, 1),
    })
    assert.equal(pRes.ok, true)
    assert.equal(pRes.partial?.text, '我们现在核对一下延迟优化')
    assert.equal(pRes.partial?.asrEngine, 'mlx-audio')

    // status / recent / live_context 三个入口均应立即可见 livePartial！
    const stRes = await runRec({ action: 'status' })
    assert.equal(stRes.livePartials.length, 1)
    assert.equal(stRes.livePartials[0].text, '我们现在核对一下延迟优化')
    assert.equal(stRes.liveContext.livePartials.length, 1)
    assert.equal(stRes.liveContext.livePartials[0].text, '我们现在核对一下延迟优化')

    const recentRes = await runRec({ action: 'recent', limit: 20 })
    assert.equal(recentRes.livePartials.length, 1)
    assert.equal(recentRes.livePartials[0].text, '我们现在核对一下延迟优化')
    assert.equal(recentRes.livePartials[0].captureMode, 'system_only')

    const ctxRes = await runRec({ action: 'live_context', windowMinutes: 10 })
    assert.equal(ctxRes.livePartials.length, 1)
    assert.equal(ctxRes.livePartials[0].text, '我们现在核对一下延迟优化')

    // marker=2 句末正式出字后，livePartial 清空，正式片段落 L1
    const fRes = await capture.audioHub.handleStreamPcm({
      providerId: 'mac-audio',
      streamId: 'mac:system:partial-1',
      pcmBuffer: Buffer.alloc(6400, 2),
    })
    assert.equal(fRes.segments, 1)
    const afterRecent = await runRec({ action: 'recent', limit: 20 })
    assert.equal(afterRecent.livePartials.length, 0)
    assert.equal(afterRecent.segments.at(-1)?.text, '我们现在核对一下延迟优化方案。')

    await capture.audioHub.handleStreamStop({
      providerId: 'mac-audio',
      streamId: 'mac:system:partial-1',
    })
  } finally {
    await capture.stop()
    await localAsr.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Python local-asr-worker.py StreamingVadSession：5.5s 短切片、~1.2s livePartial 快照与 skip_audio_ms 时间轴对齐', () => {
  const pyCode = `
import importlib.util, json, numpy as np
spec = importlib.util.spec_from_file_location("local_asr_worker", "scripts/local-asr-worker.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class AlwaysSpeechVad:
    def run(self, _outputs, inputs):
        return (np.array([[0.95]], dtype=np.float32), inputs["state"])

sess = mod.StreamingVadSession(AlwaysSpeechVad(), sr=16000)
assert sess.max_utterance_samples == int(16000 * 5.5), f"expected 5.5s default, got {sess.max_utterance_samples}"
assert sess.min_silence_samples == int(16000 * 0.5), f"expected 500ms silence default, got {sess.min_silence_samples}"
assert sess.partial_interval_samples == int(16000 * 1.2), f"expected 1200ms partial interval, got {sess.partial_interval_samples}"

chunk = np.full(3200, 0.2, dtype=np.float32) # 200ms
partials = []
finals = []
for _ in range(30): # 6.0s 连续无停顿人声
    utts = sess.feed(chunk)
    finals.extend(utts)
    if not utts:
        snap = sess.maybe_partial_snapshot()
        if snap is not None:
            partials.append((snap[0], snap[1], snap[2]))

assert len(partials) >= 3, f"expected >=3 partials during 5.5s speech, got {partials}"
assert len(finals) == 1, f"expected 1 forced utterance at ~5.5s, got {len(finals)}"
assert 5400 <= (finals[0][1] - finals[0][0]) <= 5700, f"expected ~5500ms utterance, got {finals[0]}"

# 验证跳帧复位并推进时间基线
new_total = sess.skip_audio_ms(12000)
assert new_total >= 17000, f"expected total timeline >= 17000ms after 12s skip, got {new_total}"
assert not sess.triggered and sess.speech_samples == 0
print(json.dumps({"ok": True, "partials": len(partials), "finalDurMs": finals[0][1] - finals[0][0], "afterSkipMs": new_total}))
`
  const pyBin = existsSync(join(process.env.HOME || '', '.cache/dsh-assistant/asr-venv/bin/python'))
    ? join(process.env.HOME || '', '.cache/dsh-assistant/asr-venv/bin/python')
    : 'python3'
  try {
    const out = execFileSync(pyBin, ['-c', pyCode], { encoding: 'utf8', timeout: 10_000 })
    const parsed = JSON.parse(out.trim().split('\n').pop())
    assert.equal(parsed.ok, true)
    assert.ok(parsed.partials >= 3)
    assert.ok(parsed.finalDurMs >= 5400 && parsed.finalDurMs <= 5700)
  } catch (err) {
    if (String(err?.stderr || err?.message).includes('No module named')) {
      return
    }
    throw err
  }
})

test('系统音频音乐/媒体过滤：原生 Process Tap 协议握手与热更新 + 歌词声纹与弱关联防污染', async () => {
  // 1. 验证默认音乐黑名单包含主流纯音乐播放器且不包含浏览器/会议应用
  assert.ok(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.includes('com.apple.Music'))
  assert.ok(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.includes('com.spotify.client'))
  assert.ok(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.includes('com.netease.163music'))
  assert.ok(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.includes('com.tencent.QQMusicMac'))
  assert.ok(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.some((id) => id.toLowerCase().includes('kugou')))
  assert.equal(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.includes('com.google.Chrome'), false)
  assert.equal(DEFAULT_EXCLUDED_SYSTEM_AUDIO_APPS.includes('com.electron.lark'), false)

  // 2. 验证真实构建出的原生 dsh-assistant-mac-audio.app 支持 set_system_audio_filter 指令
  if (process.platform === 'darwin' && existsSync(defaultMacAudioHelperPath)) {
    const child = spawn(defaultMacAudioHelperPath, ['--headless'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const rl = createInterface({ input: child.stdout })
    const events = []
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('mac-audio headless filter timeout')), 8000)
      rl.on('line', (line) => {
        if (!line.trim()) return
        const msg = JSON.parse(line)
        events.push(msg)
        if (msg.kind === 'ready') {
          assert.ok(msg.supportedCommands.includes('set_system_audio_filter'))
          child.stdin.write(JSON.stringify({
            v: 1,
            kind: 'set_system_audio_filter',
            requestId: 'flt-1',
            excludeMusicApps: true,
            excludedBundleIds: ['com.apple.Music', 'com.spotify.client'],
          }) + '\n')
        } else if (msg.kind === 'filter_result' && msg.requestId === 'flt-1') {
          clearTimeout(timer)
          child.stdin.write(JSON.stringify({ v: 1, kind: 'shutdown' }) + '\n')
          resolve()
        }
      })
    })
    rl.close()
    try { child.kill('SIGTERM') } catch {}
    const fltEvt = events.find((e) => e.kind === 'filter_result')
    assert.equal(fltEvt?.ok, true)
    assert.equal(fltEvt?.excludeMusicApps, true)
    assert.deepEqual(fltEvt?.excludedBundleIds, ['com.apple.Music', 'com.spotify.client'])
  }

  // 3. 验证 workbench-audio-mac Provider 启动发送与 refreshSettings 热同步音乐过滤黑名单
  const sentCommands = []
  const fakeSpawn = () => {
    const stdout = new PassThrough()
    const stdin = new PassThrough()
    const stderr = new PassThrough()
    stdin.on('data', (buf) => {
      for (const line of String(buf).split('\n').filter(Boolean)) {
        const cmd = JSON.parse(line)
        sentCommands.push(cmd)
        if (cmd.kind === 'set_system_audio_filter') {
          stdout.write(JSON.stringify({
            v: 1,
            kind: 'filter_result',
            requestId: cmd.requestId || '',
            ok: true,
            excludeMusicApps: cmd.excludeMusicApps,
            excludedApps: cmd.excludeMusicApps ? ['com.spotify.client'] : [],
            excludedProcessCount: cmd.excludeMusicApps ? 1 : 0,
          }) + '\n')
        }
      }
    })
    const listeners = new Map()
    const proc = {
      stdin,
      stdout,
      stderr,
      exitCode: null,
      killed: false,
      on(ev, fn) { listeners.set(ev, fn) },
      once(ev, fn) { listeners.set(ev, fn) },
      kill() {
        proc.killed = true
        proc.exitCode = 0
        listeners.get('exit')?.(0, 'SIGTERM')
      },
    }
    setTimeout(() => {
      stdout.write(JSON.stringify({
        v: 1,
        kind: 'ready',
        supportedCommands: ['hello', 'ping', 'status', 'set_capture_mode', 'set_system_audio_filter', 'shutdown'],
        systemAudioSupported: true,
      }) + '\n')
    }, 5)
    return proc
  }

  const store = createMemoryStore({ filePath: ':memory:' })
  const macProvider = createMacAudioProvider({
    archiveDir: tmpdir(),
    helperPath: process.execPath,
    spawnImpl: fakeSpawn,
    platform: 'darwin',
    enableNativeCapture: true,
    logger: silentLogger,
  })
  try {
    await macProvider.start({
      settings: () => store.settings(),
      notify: () => {},
    })
    await new Promise((r) => setTimeout(r, 40))
    const helloCmd = sentCommands.find((c) => c.kind === 'hello')
    assert.equal(helloCmd?.excludeMusicApps, true)
    assert.ok(helloCmd?.excludedBundleIds?.includes('com.spotify.client'))

    store.updateSettings({
      audioSources: {
        macAudio: {
          excludeMusicApps: true,
          excludedSystemAudioApps: ['com.spotify.client', 'com.apple.Music'],
        },
      },
    })
    await macProvider.refreshSettings(store.settings())
    await new Promise((r) => setTimeout(r, 30))
    const filterCmd = sentCommands.find((c) => c.kind === 'set_system_audio_filter')
    assert.ok(filterCmd, 'refreshSettings 变更音乐黑名单后应热下发 set_system_audio_filter')
    assert.deepEqual(filterCmd.excludedBundleIds, ['com.spotify.client', 'com.apple.Music'])
    assert.deepEqual(macProvider.status().excludedApps, ['com.spotify.client'])
  } finally {
    await macProvider.stop()
  }

  // 4. 验证歌词/歌声确定性识别、声纹防污染（不入 pending_voiceprints）与 L2 业务事项弱关联保护
  const enLyrics = 'Baby tonight my broken heart is dancing in the moonlight, forever holding your love, tears falling down, baby tonight my broken heart is dancing in the moonlight'
  assert.equal(detectMediaLyricsContent(enLyrics, { isSystemAudio: true }).isLyrics, true)
  assert.equal(detectMediaLyricsContent('♪ 晚风吹过星光，温柔的告白谁来替我爱 ♪', { isSystemAudio: false }).isLyrics, true)
  assert.equal(
    detectMediaLyricsContent('我们今天评审一下听觉延迟优化方案，API 延迟需要压到 2 秒以内，明天上线测试。', { isSystemAudio: true }).isLyrics,
    false,
    '正常中英文工作会议绝不可被误判为歌词',
  )
  assert.equal(
    detectMediaLyricsContent('We need to review the API latency budget and database architecture before tomorrow deployment.', { isSystemAudio: true }).isLyrics,
    false,
    '正常英文技术会议绝不可被误判为歌词',
  )

  store.appendEpisodicEvents({
    source: { id: 'session:seed-lyrics', kind: 'session', title: 'seed', version: 1, occurredAt: new Date().toISOString() },
    events: [{ eventId: 'ev:session:seed-lyrics:v1:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: 'tonight broken 系统', occurredAt: new Date().toISOString() }],
  })
  store.applyPlan({
    actorAuthority: 'user_direct',
    plan: {
      matters: [{
        ref: 'm_lyrics_guard',
        title: 'tonight broken 系统',
        summary: '故意用歌词高频词构造的业务事项，用于测试歌词不误触发弱关联',
        lifecycleStatus: 'active',
        evidence: [{ eventId: 'ev:session:seed-lyrics:v1:1', quote: 'tonight broken 系统', polarity: 'support' }],
      }],
    },
  })

  const hub = createAudioIngestHub({ store, logger: silentLogger })
  try {
    await hub.handleStreamStart({
      providerId: 'a1-ble',
      streamId: 'a1:lyrics-1',
      externalId: 'a1_lyrics_1',
    })
    const fakeEmb = Array.from({ length: 192 }, (_, i) => (i === 5 ? 0.99 : 0.01))
    hub.handleDirectTranscriptChunk({
      providerId: 'a1-ble',
      streamId: 'a1:lyrics-1',
      segments: [{
        startMs: 1000,
        endMs: 6000,
        text: enLyrics,
        speakerEmbedding: fakeEmb,
        embeddingEngine: '3dspeaker-eres2netv2-zh-192',
        sampleDurationMs: 5000,
      }],
    })

    const pendingVps = store.listPendingVoiceprints({ status: 'pending' })
    assert.equal(pendingVps.length, 0, '歌声/歌词片段严禁进入 pending_voiceprints')
    assert.ok(hub.status().metrics.mediaLyricsFilteredCount >= 1)

    const liveCtx = hub.liveContext({ windowMinutes: 10 })
    assert.equal(liveCtx.relatedMatters.length, 0, '歌词片段严禁误触发 L2 业务事项弱匹配')
    assert.equal(liveCtx.scene, 'ambient_noise')

    const scene = classifyAudioScene([{ content: enLyrics, captureMode: 'system_only' }])
    assert.equal(scene.scene, 'ambient_noise')
    assert.equal(scene.skipDigest, true)

    await hub.handleStreamStop({ providerId: 'a1-ble', streamId: 'a1:lyrics-1' })
  } finally {
    await hub.stop()
    store.close()
  }
})

test('A1 实时流同时间戳重复片段修复：远端回调重复 + flush 重复 + 入库幂等去重（零 v1:1/v1:2 双写）', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lowlat-a1-dedup-'))

  let pushSeq = 0
  const dupCtx = {
    get(key) {
      if (key !== 'deepshareMcp') return undefined
      return {
        listServices: async () => [{ id: 'h20-ear-asr', supplyId: 'sup-1', integrationId: 'int-1', online: true, connected: true }],
        callTool: async ({ name }) => {
          if (name === 'ear_stream_open') return { ok: true, sessionId: 'a1-dup-sess-1' }
          if (name === 'ear_stream_push') {
            pushSeq += 1
            if (pushSeq === 1) {
              return {
                ok: true,
                finals: [
                  { segIndex: 1, startMs: 88400, endMs: 89400, text: '如果主要。' },
                  { segIndex: 1, startMs: 88400, endMs: 89400, text: '如果主要。' },
                ],
              }
            }
            if (pushSeq === 2) {
              return {
                ok: true,
                finals: [
                  { segIndex: 1, startMs: 88400, endMs: 89400, text: '如果主要。' },
                  { segIndex: 2, startMs: 206200, endMs: 207200, text: '这个东西。' },
                ],
              }
            }
            return { ok: true, finals: [] }
          }
          if (name === 'ear_stream_flush' || name === 'ear_stream_close') {
            return {
              ok: true,
              finals: [
                { segIndex: 2, startMs: 206200, endMs: 207200, text: '这个东西。' },
              ],
            }
          }
          return { ok: true }
        },
      }
    },
  }

  store.updateSettings({
    audioSources: {
      remoteAsr: {
        enabled: true,
        directEnabled: false,
        dstnEnabled: true,
        transport: 'dsh_host_mcp',
        dstnIntegrationId: 'int-1',
        dstnSupplyId: 'sup-1',
        dstnServiceId: 'h20-ear-asr',
      },
      speech: {
        routes: {
          stream_asr: ['dstn_mcp', 'local_edge'],
        },
      },
    },
  })

  const localAsr = createLocalAsrRunner({
    ctx: dupCtx,
    store,
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })
  const hub = createAudioIngestHub({
    store,
    localAsr,
    archiveDir: dir,
    logger: silentLogger,
  })

  try {
    await hub.handleStreamStart({
      providerId: 'a1-ble',
      streamId: 'a1:SN001:1798183667',
      externalId: 'a1_SN001_1798183667',
      deviceSn: 'SN001',
      fid: 1798183667,
    })

    const frame = Buffer.alloc(6400, 4)
    await hub.handleStreamPcm({ providerId: 'a1-ble', streamId: 'a1:SN001:1798183667', pcmBuffer: frame })
    await new Promise((r) => setTimeout(r, 30))
    await hub.handleStreamPcm({ providerId: 'a1-ble', streamId: 'a1:SN001:1798183667', pcmBuffer: frame })
    await new Promise((r) => setTimeout(r, 30))

    // 即使上层再次直接注入完全相同时间戳（或 ±100ms 微抖动）的重复片段，Hub 入库层也必须幂等拦截
    hub.handleDirectTranscriptChunk({
      providerId: 'a1-ble',
      streamId: 'a1:SN001:1798183667',
      segments: [
        { startMs: 88400, endMs: 89400, text: '如果主要。' },
        { startMs: 206250, endMs: 207220, text: '这个东西。' },
      ],
    })

    await hub.handleStreamStop({ providerId: 'a1-ble', streamId: 'a1:SN001:1798183667' })

    const events = store.listSourceEvents('recording:a1_SN001_1798183667', { version: 1 })
    assert.equal(events.length, 2, `同时间戳重复片段必须被彻底去重，只落盘 2 条（实测 ${events.length}）`)
    assert.equal(events[0].content, '如果主要。')
    assert.equal(events[0].locator.startMs, 88400)
    assert.equal(events[0].locator.endMs, 89400)
    assert.equal(events[1].content, '这个东西。')
    assert.equal(events[1].locator.startMs, 206200)
    assert.equal(events[1].locator.endMs, 207200)
    assert.ok(hub.status().metrics.sameStreamDedupCount >= 2, 'Hub 应记录同源幂等去重计数')
  } finally {
    await hub.stop()
    await localAsr.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
