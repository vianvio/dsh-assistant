/**
 * 听觉与个人助理架构重构全量验证：
 *  1. 零 PyTorch 本地声纹提取（scripts/local-asr-worker.py --extract-voiceprint + 样本 WAV 裁剪）
 *  2. Schema v10 -> v11 无损迁移、L1 append-only 不可变约束（overlay 署名回填）、配置单源化同步
 *  3. 声纹主动学习闭环（聚类去重 -> 确认本人 -> 指定人物+与我关系落 L2 mem_people/mem_relations -> 忽略路人 -> 自动级联 -> Range 音频回放 -> 工具与 HTTP）
 *  4. 动态语义切段（rolling_window / speaker_shift / silence_gap）+ 场景分诊（meeting / voice_memo / skipped_ambient）+ 说话人身份感知 Digest
 *  5. 滚动现场上下文（GET /audio/live-context）+ 口头待办自动入库/承诺一键采纳 + 工作台 UI 声纹标注与会议副驾驶端到端闭环
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { mountWorkbench } from '../src/workbench-view.js'
import { createEpisodeDigester } from '../src/workbench-episode-digest.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { cosineSimilarity, l2Normalize } from '../src/workbench-audio-voiceprint.js'
import {
  classifyAudioScene,
  evaluateLiveEpisodeBoundary,
  extractOralTodoCandidates,
  splitTranscriptEventsIntoEpisodes,
} from '../src/workbench-audio-intelligence.js'

const execFileAsync = promisify(execFile)
const silentLogger = { info() {}, warn() {}, error() {} }
const WORKER_SCRIPT = resolve('scripts/local-asr-worker.py')
const VENV_PYTHON = join(homedir(), '.cache', 'dsh-assistant', 'asr-venv', 'bin', 'python')

function makeUnitVec(seed, dim = 64, jitter = 0) {
  const arr = new Array(dim).fill(0)
  for (let i = 0; i < dim; i++) {
    const base = Math.sin((seed + 1) * (i + 1) * 1.73205) + Math.cos((seed + 3) * (i + 2) * 0.61803)
    const noise = jitter ? Math.sin((i + 11) * 7.13 + jitter * 19.7) * jitter : 0
    arr[i] = base + noise
  }
  return l2Normalize(arr)
}

function makeSyntheticWav(filePath, { durationSec = 3.0, f0 = 150, f1 = 550, f2 = 1650, gain = 0.45, phase = 0 } = {}) {
  const sampleRate = 16000
  const numSamples = Math.floor(sampleRate * durationSec)
  const pcm = Buffer.alloc(numSamples * 2)
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate
    // 模拟真实人声包络（含起音/呼吸调制，避免纯恒定正弦）
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 2.2 * t + phase)
    const sig = (
      0.5 * Math.sin(2 * Math.PI * f0 * t + phase)
      + 0.3 * Math.sin(2 * Math.PI * f1 * t + phase * 1.3)
      + 0.2 * Math.sin(2 * Math.PI * f2 * t + phase * 0.7)
    ) * env * gain
    const clamped = Math.max(-1, Math.min(1, sig))
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return writeFile(filePath, Buffer.concat([header, pcm]))
}

/** 构造支持声纹向量与 WAV 样本裁剪的仿真常驻 ASR worker（纯 Node 进程） */
async function writeVoiceprintFakeAsrWorker(dir) {
  const scriptPath = join(dir, 'fake-vp-asr-worker.mjs')
  const code = `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function l2(v) {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0))
  return n > 0 ? v.map((x) => Number((x / n).toFixed(6))) : v
}
function spkVec(tag, jitter = 0) {
  const seeds = { SPK_A: 1, SPK_B: 7, SPK_C: 19, SPK_D: 31, SPK_NEW: 43 }
  const seed = seeds[tag] ?? 5
  const out = new Array(64).fill(0)
  for (let i = 0; i < 64; i++) {
    const b = Math.sin((seed + 1) * (i + 1) * 1.73205) + Math.cos((seed + 3) * (i + 2) * 0.61803)
    const j = jitter ? Math.sin((i + 7) * 5.3 + jitter * 13.1) * jitter : 0
    out[i] = b + j
  }
  return l2(out)
}
function writeTinyWav(filePath) {
  const samples = 16000 * 3 // 3 秒 16kHz PCM16
  const pcm = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 220 * (i / 16000)) * 8000), i * 2)
  }
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  writeFileSync(filePath, Buffer.concat([h, pcm]))
}

const streams = new Map()
let sampleSeq = 0
let modelLoaded = true
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
send({ ok: true, event: 'ready', protocol: 1, model: 'fake-vp-asr', vadLoaded: true, idleUnloadSec: 180 })

rl.on('line', (line) => {
  const raw = line.trim()
  if (!raw) return
  let req
  try { req = JSON.parse(raw) } catch { return }
  const { id, cmd } = req
  if (cmd === 'ping') { send({ id, ok: true, pong: true, modelLoaded, activeStreams: streams.size }); return }
  if (cmd === 'warmup') { modelLoaded = true; send({ id, ok: true, warmed: true, modelLoaded, model: req.model || 'fake' }); return }
  if (cmd === 'stream_open') {
    streams.set(req.streamId, { voiceSampleDir: req.voiceSampleDir || null, cursorMs: 0, seq: 0 })
    send({ id, ok: true, streamId: req.streamId, activeStreams: streams.size })
    return
  }
  if (cmd === 'stream_pcm') {
    const st = streams.get(req.streamId)
    const rawText = Buffer.from(req.pcmBase64 || '', 'base64').toString('utf8')
    const segments = []
    if (rawText.startsWith('VP:')) {
      // 格式：VP:<SPK_TAG>|<DURATION_MS>|<JITTER>|<TEXT>
      const [spkTag, durStr, jitStr, ...rest] = rawText.slice(3).split('|')
      const text = rest.join('|')
      const durMs = Number(durStr) || 3800
      const jitter = Number(jitStr) || 0
      const startMs = st ? st.cursorMs : 0
      const endMs = startMs + durMs
      if (st) { st.cursorMs = endMs + 400; st.seq += 1 }
      let sampleAudioPath = null
      if (st?.voiceSampleDir) {
        mkdirSync(st.voiceSampleDir, { recursive: true })
        sampleSeq += 1
        sampleAudioPath = join(st.voiceSampleDir, 'vp_sample_' + sampleSeq + '.wav')
        writeTinyWav(sampleAudioPath)
      }
      segments.push({
        startMs,
        endMs,
        text,
        speaker: '发言人',
        speakerEmbedding: spkVec(spkTag, jitter),
        embeddingDim: 64,
        embeddingEngine: 'acoustic-fallback-v1',
        sampleAudioPath,
        sampleDurationMs: durMs,
        sampleRms: 0.14 + (durMs / 50000),
      })
    }
    send({ id, ok: true, streamId: req.streamId, speechActive: segments.length > 0, modelLoaded, segments })
    return
  }
  if (cmd === 'stream_flush' || cmd === 'stream_close') {
    if (cmd === 'stream_close') streams.delete(req.streamId)
    send({ id, ok: true, streamId: req.streamId, modelLoaded, activeStreams: streams.size, segments: [] })
    return
  }
  if (cmd === 'unload') {
    modelLoaded = false
    send({ id, ok: true, unloaded: true, modelLoaded })
    return
  }
  if (cmd === 'shutdown') {
    send({ id, ok: true, shutdown: true })
    setImmediate(() => process.exit(0))
    return
  }
  send({ id, ok: false, error: 'unknown cmd: ' + cmd })
})
`
  await writeFile(scriptPath, code, 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

// 轻量无头 DOM（用于端到端挂载真实 workbench-view.js）
class FakeNode {
  constructor() { this.parentNode = null }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.nodeType = 3; this.textContent = String(text ?? '') }
}
class FakeElement extends FakeNode {
  constructor(tag) {
    super()
    this.nodeType = 1
    this.tagName = String(tag).toUpperCase()
    this.childNodes = []
    this.attributes = new Map()
    this.dataset = {}
    this.style = {}
    this.listeners = new Map()
    this.className = ''
    this.hidden = false
    this.disabled = false
    this.value = ''
    this.checked = false
    this.scrollTop = 0
    this.scrollHeight = 0
    this.clientHeight = 0
    this.shadowRoot = null
  }
  get children() { return this.childNodes.filter((n) => n instanceof FakeElement) }
  get firstChild() { return this.childNodes[0] ?? null }
  get textContent() { return this.childNodes.map((n) => n.textContent).join('') }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = v === '' || v === null || v === undefined ? [] : [new FakeText(String(v))]
    for (const c of this.childNodes) c.parentNode = this
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue
      const node = n instanceof FakeNode ? n : new FakeText(String(n))
      node.remove()
      node.parentNode = this
      this.childNodes.push(node)
    }
  }
  appendChild(node) { this.append(node); return node }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    this.append(...nodes)
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'class') this.className = String(v) }
  getAttribute(k) { return this.attributes.get(k) ?? null }
  hasAttribute(k) { return this.attributes.has(k) }
  removeAttribute(k) { this.attributes.delete(k) }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(fn)
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
  attachShadow() { this.shadowRoot = new FakeElement('shadow-root'); return this.shadowRoot }
  dispatch(type, extra = {}) {
    const ev = { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...extra }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
  }
  click() { if (!this.disabled) this.dispatch('click') }
  walk(predicate, acc = []) {
    if (predicate(this)) acc.push(this)
    if (this.shadowRoot) this.shadowRoot.walk(predicate, acc)
    for (const c of this.children) c.walk(predicate, acc)
    return acc
  }
}

function installMiniDom() {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    Element: globalThis.Element,
    Node: globalThis.Node,
  }
  const winListeners = new Map()
  const body = new FakeElement('body')
  const docEl = new FakeElement('html')
  globalThis.Node = FakeNode
  globalThis.Element = FakeElement
  globalThis.document = {
    body,
    documentElement: docEl,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeText(t),
    getSelection: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.window = {
    addEventListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set())
      winListeners.get(t).add(fn)
    },
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  return {
    restore() {
      globalThis.document = prev.document
      globalThis.window = prev.window
      globalThis.Element = prev.Element
      globalThis.Node = prev.Node
    },
  }
}

const waitTick = (ms = 60) => new Promise((r) => setTimeout(r, ms))

test('Zero-PyTorch Python voiceprint extraction: L2-normalized embedding, speaker separation, and sample WAV clip', async (t) => {
  const workerSource = readFileSync(WORKER_SCRIPT, 'utf8')
  assert.equal(/^\s*(?:import|from)\s+torch\b/m.test(workerSource), false, 'local-asr-worker.py 严禁引入 PyTorch')

  if (!existsSync(VENV_PYTHON)) {
    t.skip(`未找到本地 asr-venv Python (${VENV_PYTHON})`)
    return
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-vp-py-'))
  const sampleDir = join(dir, 'samples')
  await mkdir(sampleDir, { recursive: true })
  try {
    const wavA1 = join(dir, 'spkA_1.wav')
    const wavA2 = join(dir, 'spkA_2.wav')
    const wavB = join(dir, 'spkB.wav')
    await makeSyntheticWav(wavA1, { durationSec: 3.4, f0: 135, f1: 520, f2: 1620, gain: 0.45, phase: 0 })
    await makeSyntheticWav(wavA2, { durationSec: 3.0, f0: 138, f1: 530, f2: 1640, gain: 0.38, phase: 0.8 })
    await makeSyntheticWav(wavB, { durationSec: 3.4, f0: 275, f1: 1050, f2: 2950, gain: 0.45, phase: 0.3 })

    // 单次启动常驻 Python 进程（--server）并通过 extract_voiceprint RPC 批量验证
    const child = spawn(VENV_PYTHON, [WORKER_SCRIPT, '--server'], {
      env: { ...process.env, HOME: dir, DSH_ASSISTANT_DISABLE_VP_DOWNLOAD: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const pendingRpc = new Map()
    let readyResolve
    const readyPromise = new Promise((r) => { readyResolve = r })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const raw = line.trim()
      if (!raw) return
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      if (msg.event === 'ready') { readyResolve(); return }
      if (msg.id && pendingRpc.has(msg.id)) {
        const { resolve, reject } = pendingRpc.get(msg.id)
        pendingRpc.delete(msg.id)
        if (msg.ok) resolve(msg)
        else reject(new Error(msg.error || 'rpc failed'))
      }
    })
    let rpcSeq = 0
    const callRpc = (cmd, params = {}) => new Promise((resolve, reject) => {
      const id = `vp_${++rpcSeq}`
      pendingRpc.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n')
    })

    try {
      await readyPromise
      const rA1 = await callRpc('extract_voiceprint', { audioPath: wavA1, voiceSampleDir: sampleDir })
      const rA2 = await callRpc('extract_voiceprint', { audioPath: wavA2, voiceSampleDir: sampleDir })
      const rB = await callRpc('extract_voiceprint', { audioPath: wavB, voiceSampleDir: sampleDir })

      assert.equal(rA1.embeddingEngine, 'acoustic-fallback-v1')
      assert.equal(rA1.embeddingDim, 64)
      assert.equal(rA1.embedding.length, 64)
      const normA1 = Math.sqrt(rA1.embedding.reduce((s, x) => s + x * x, 0))
      assert.ok(Math.abs(normA1 - 1) < 1e-3, `声纹向量必须 L2 归一化，实际 norm=${normA1}`)

      assert.ok(rA1.sampleAudioPath && existsSync(rA1.sampleAudioPath), '应裁剪保存清晰的 WAV 试听样本')
      const wavHead = readFileSync(rA1.sampleAudioPath).subarray(0, 4).toString('ascii')
      assert.equal(wavHead, 'RIFF', '试听样本应为标准 WAV 音频')
      assert.ok(rA1.durationMs >= 2500 && rA1.durationMs <= 8200)

      const sameCos = cosineSimilarity(rA1.embedding, rA2.embedding)
      const diffCos = cosineSimilarity(rA1.embedding, rB.embedding)
      assert.ok(sameCos > diffCos + 0.15, `同声源余弦相似度 (${sameCos.toFixed(3)}) 应显著高于不同声源 (${diffCos.toFixed(3)})`)

      await callRpc('shutdown')
    } finally {
      rl.close()
      if (!child.killed) child.kill('SIGTERM')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Schema v10 -> v11 lossless migration, L1 append-only overlay attribution, and unified audioSources config sync', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v11-mig-'))
  const dbPath = join(dir, 'workbench.sqlite')
  try {
    // 1. 先建最新库再回退为 v10（删除 v11 新表并降版本号）
    const init = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    init.appendEpisodicEvents({
      source: { id: 'recording:legacy-v10', kind: 'recording', title: 'v10 遗留录音', status: 'ready' },
      events: [{
        eventId: 'ev:recording:legacy-v10:v1:1',
        sourceId: 'recording:legacy-v10',
        sourceVersion: 1,
        sourceSeq: 1,
        eventType: 'transcript_segment',
        role: '发言人',
        authority: 'meeting_participant',
        content: 'v10 录音原文不可丢弃且不可物理篡改',
        occurredAt: new Date().toISOString(),
      }],
    })
    init.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS event_speaker_attributions;
      DROP TABLE IF EXISTS voiceprint_pending;
      DROP TABLE IF EXISTS voiceprint_profiles;
      PRAGMA user_version = 10;
    `)
    raw.close()

    // 2. 用 v11 打开：应自动备份 .v10.bak、创建 3 张新表并无损保留历史事件
    const store = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(WORKBENCH_SCHEMA_VERSION, 13)
      assert.equal(existsSync(`${dbPath}.v10.bak`), true, 'v10 -> v11 升级前应自动备份 .v10.bak')
      assert.equal(store.getEvent('ev:recording:legacy-v10:v1:1')?.content, 'v10 录音原文不可丢弃且不可物理篡改')

      // 3. 验证 L1 episodic_events 物理不可篡改（append-only trigger 仍然严格生效）
      assert.throws(() => {
        store.db.prepare(`UPDATE episodic_events SET role = '篡改' WHERE event_id = 'ev:recording:legacy-v10:v1:1'`).run()
      }, /append-only/i)

      // 4. 验证通过 event_speaker_attributions 覆盖层回填署名与权威等级，读取侧无缝生效
      const attrRes = store.applySpeakerAttribution(['ev:recording:legacy-v10:v1:1'], {
        role: '我',
        authority: 'user_direct',
        profileId: 'vp_owner_test',
        relationToOwner: '本人',
        isOwner: true,
        attributedBy: 'voiceprint_owner_confirm',
      })
      assert.equal(attrRes.updated, 1)

      const ev = store.getEvent('ev:recording:legacy-v10:v1:1')
      assert.equal(ev.role, '我')
      assert.equal(ev.authority, 'user_direct')
      assert.equal(ev.locator.isOwner, true)
      assert.equal(ev.locator.voiceprintProfileId, 'vp_owner_test')

      const recent = store.listRecentRecordingEvents({ limit: 10 })
      assert.equal(recent[0].speaker, '我')
      assert.equal(recent[0].authority, 'user_direct')
      assert.equal(recent[0].isOwner, true)

      // 5. 验证 recordingEnabled 与 audioSources.dingtalkDws.enabled 双向统一同步
      assert.equal(store.settings().recordingEnabled, false)
      assert.equal(store.settings().audioSources.dingtalkDws.enabled, false)

      store.updateSettings({ recordingEnabled: true })
      assert.equal(store.settings().recordingEnabled, true)
      assert.equal(store.settings().audioSources.dingtalkDws.enabled, true)

      store.updateSettings({ audioSources: { dingtalkDws: { enabled: false } } })
      assert.equal(store.settings().recordingEnabled, false)
      assert.equal(store.settings().audioSources.dingtalkDws.enabled, false)
    } finally {
      store.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Dynamic semantic segmentation, scene triage, and speaker-aware episode digest', async () => {
  // 1. 单元测试：动态边界判定（rolling_window + speaker_shift + silence_gap）
  const baseMs = Date.parse('2026-11-30T10:00:00.000Z')
  const rollingCut = evaluateLiveEpisodeBoundary(
    {
      uncoveredSegmentCount: 4,
      lastSegmentEndMs: 15 * 60_000,
      currentWindowStartMs: 0,
      currentWindowSpeakers: new Set(['owner']),
    },
    [{ startMs: 16 * 60_000, speakerIsOwner: true, role: '我' }],
    { rollingMaxMs: 15 * 60_000 },
  )
  assert.equal(rollingCut.shouldCut, true, '超过 rollingMaxMs（15 分钟）应主动滚动切段')
  assert.equal(rollingCut.reason, 'rolling_window')

  const shiftSplit = evaluateLiveEpisodeBoundary(
    {
      uncoveredSegmentCount: 2,
      lastSegmentEndMs: 10_000,
      currentWindowStartMs: 0,
      currentWindowSpeakers: new Set(['vp:vp_b']),
    },
    [{ startMs: 110_000, speakerProfileId: 'vp_c', role: '李华' }],
    { speakerShiftPauseMs: 90_000 },
  )
  assert.equal(shiftSplit.shouldCut, true)
  assert.equal(shiftSplit.reason, 'speaker_shift')

  const splitBatches = splitTranscriptEventsIntoEpisodes([
    { sourceSeq: 1, occurredAt: new Date(baseMs).toISOString(), role: '我', content: '上午第一场同步先定目标' },
    { sourceSeq: 2, occurredAt: new Date(baseMs + 10_000).toISOString(), role: '张明', content: '好的我这边按计划推进' },
    { sourceSeq: 3, occurredAt: new Date(baseMs + 400_000).toISOString(), role: '李华', content: '下午新话题我们看下测试覆盖率' },
  ], { silenceSplitMs: 300_000 })
  assert.equal(splitBatches.length, 2, '离线长录音遇到 >5 分钟静默应切分为 2 个语义 Episode')

  // 2. 单元测试：场景分诊（voice_memo / meeting / ambient_noise）
  assert.equal(
    classifyAudioScene([
      { content: '明天上午十点跟华东团队对齐接口字段，先把架构图更新一版发群里', role: '我', authority: 'user_direct', locator: { isOwner: true } },
    ]).scene,
    'voice_memo',
  )
  assert.equal(
    classifyAudioScene([
      { content: '今天我们评审一下声纹方案的上线节奏', role: '我', authority: 'user_direct', locator: { isOwner: true, voiceprintProfileId: 'vp_owner' } },
      { content: '没问题，我负责把合作方这边的测试样例准备好', role: '张明', authority: 'meeting_participant', locator: { voiceprintProfileId: 'vp_zm' } },
    ]).scene,
    'meeting',
  )
  assert.equal(
    classifyAudioScene([
      { content: '欢迎收看今日新闻联播，下面为您播报天气预报', role: '背景声源', authority: 'external_system', locator: { voiceprintIgnored: true } },
    ]).scene,
    'ambient_noise',
  )

  // 3. 说话人身份感知 Digest：验证传给模型的 prompt 明确携带本人/人物关系/权威级别且过滤忽略声源
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  store.updateSettings({ provider: 'stub', model: 'stub-1' })
  try {
    store.appendEpisodicEvents({
      source: { id: 'recording:digest-spk', kind: 'recording', title: '华东合作架构对齐', status: 'ready' },
      events: [
        {
          eventId: 'ev:recording:digest-spk:v1:1',
          sourceId: 'recording:digest-spk',
          sourceVersion: 1,
          sourceSeq: 1,
          eventType: 'transcript_segment',
          role: '我',
          authority: 'user_direct',
          content: '我们敲定周五前交付声纹模块第一版，由我来验收核心指标。',
          locator: { isOwner: true, relationToOwner: '本人', voiceprintProfileId: 'vp_owner' },
          occurredAt: new Date(baseMs).toISOString(),
        },
        {
          eventId: 'ev:recording:digest-spk:v1:2',
          sourceId: 'recording:digest-spk',
          sourceVersion: 1,
          sourceSeq: 2,
          eventType: 'transcript_segment',
          role: '张明',
          authority: 'meeting_participant',
          content: '合作方这边我会同步把标注好的音频评测集整理发给你。',
          locator: { isOwner: false, relationToOwner: '华东合作方', personId: 'per:zm', voiceprintProfileId: 'vp_zm' },
          occurredAt: new Date(baseMs + 5000).toISOString(),
        },
        {
          eventId: 'ev:recording:digest-spk:v1:3',
          sourceId: 'recording:digest-spk',
          sourceVersion: 1,
          sourceSeq: 3,
          eventType: 'transcript_segment',
          role: '背景声源',
          authority: 'external_system',
          content: '广告插播这段背景噪音绝对不能进记忆提示词',
          locator: { voiceprintIgnored: true },
          occurredAt: new Date(baseMs + 8000).toISOString(),
        },
      ],
    })
    const { episode: ep } = store.createEpisode({
      sourceId: 'recording:digest-spk',
      sourceVersion: 1,
      fromSeq: 1,
      toSeq: 3,
      episodeKind: 'meeting',
      title: '华东合作架构对齐',
      eventIds: [
        'ev:recording:digest-spk:v1:1',
        'ev:recording:digest-spk:v1:2',
        'ev:recording:digest-spk:v1:3',
      ],
      startedAt: new Date(baseMs).toISOString(),
      endedAt: new Date(baseMs + 8000).toISOString(),
    })

    let capturedPrompt = ''
    const telemetry1 = createTelemetry({
      store,
      logger: silentLogger,
      transport: async ({ prompt }) => {
        capturedPrompt = prompt
        return {
          text: JSON.stringify({
            nothingNew: true,
            episodeSummary: '敲定周五前交付声纹模块，张明（华东合作方）负责整理评测集。',
          }),
          usage: { inputTokens: 100, outputTokens: 50 },
        }
      },
    })
    const digester = createEpisodeDigester({
      store,
      telemetry: telemetry1,
      logger: silentLogger,
    })
    const res = await digester.digestEpisode(ep.episodeId)
    assert.equal(res.episodeId, ep.episodeId)
    assert.equal(res.episodeKind, 'meeting')
    assert.equal(store.getEpisode(ep.episodeId)?.status, 'digested')
    assert.equal(capturedPrompt.includes('我(本人·user_direct)'), true, 'Prompt 应明确标出本人最高权威')
    assert.equal(capturedPrompt.includes('张明(华东合作方·meeting_participant)'), true, 'Prompt 应明确携带人物身份与主人关系')
    assert.equal(capturedPrompt.includes('广告插播这段背景噪音'), false, '被忽略声纹的背景噪声行应从模型提示词过滤掉')

    // 同时验证 voice_memo 也被正常消化（而非被误拒）
    store.appendEpisodicEvents({
      source: { id: 'recording:memo-1', kind: 'recording', title: '语音备忘', status: 'ready' },
      events: [{
        eventId: 'ev:recording:memo-1:v1:1',
        sourceId: 'recording:memo-1',
        sourceVersion: 1,
        sourceSeq: 1,
        eventType: 'transcript_segment',
        role: '我',
        authority: 'user_direct',
        content: '记录一下个人想法，下周把声纹阈值调优一下。',
        locator: { isOwner: true, relationToOwner: '本人' },
        occurredAt: new Date(baseMs + 20_000).toISOString(),
      }],
    })
    const { episode: memoEp } = store.createEpisode({
      sourceId: 'recording:memo-1',
      sourceVersion: 1,
      fromSeq: 1,
      toSeq: 1,
      episodeKind: 'voice_memo',
      title: '本人语音备忘',
      eventIds: ['ev:recording:memo-1:v1:1'],
    })
    let memoPrompt = ''
    const telemetry2 = createTelemetry({
      store,
      logger: silentLogger,
      transport: async ({ prompt }) => {
        memoPrompt = prompt
        return {
          text: JSON.stringify({ nothingNew: true, episodeSummary: '下周调优声纹阈值' }),
          usage: { inputTokens: 50, outputTokens: 20 },
        }
      },
    })
    const memoDigester = createEpisodeDigester({
      store,
      telemetry: telemetry2,
      logger: silentLogger,
    })
    const memoRes = await memoDigester.digestEpisode(memoEp.episodeId)
    assert.equal(memoRes.episodeId, memoEp.episodeId)
    assert.equal(memoRes.episodeKind, 'voice_memo')
    assert.equal(store.getEpisode(memoEp.episodeId)?.status, 'digested')
    assert.equal(memoPrompt.includes('语音备忘'), true)
  } finally {
    store.close()
  }
})

test('Full E2E: Voiceprint active learning loop + liveContext + oral todos + HTTP/Tool + Workbench UI', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-vp-e2e-'))
  const archiveDir = join(rootDir, 'recordings')
  const assistantDir = join(rootDir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  let server
  let capture
  let disposeTools
  let disposeView
  const dom = installMiniDom()
  const origFetch = globalThis.fetch

  try {
    // 预置一个带跨源冲突的 L2 活跃事情，验证实时上下文能毫秒级命中并显示在会议副驾驶
    store.appendEpisodicEvents({
      source: { id: 'session:seed-alpha-1', kind: 'session', title: '华东合作立项会', status: 'ready' },
      events: [{
        eventId: 'ev:session:seed-alpha-1:v1:1',
        sourceId: 'session:seed-alpha-1',
        sourceVersion: 1,
        sourceSeq: 1,
        eventType: 'user_message',
        role: '参会人A',
        authority: 'meeting_participant',
        content: '推进星海协作平台，初步讨论定在周五发布。',
        occurredAt: new Date().toISOString(),
      }],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:seed-alpha-2', kind: 'session', title: '华东接口联调同步', status: 'ready' },
      events: [{
        eventId: 'ev:session:seed-alpha-2:v1:1',
        sourceId: 'session:seed-alpha-2',
        sourceVersion: 1,
        sourceSeq: 1,
        eventType: 'user_message',
        role: '参会人B',
        authority: 'meeting_participant',
        content: '星海协作平台接口还在联调，建议改到下周一发布。',
        occurredAt: new Date().toISOString(),
      }],
    })
    const planRes1 = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        matters: [{
          ref: 'm_alpha',
          identityAttrs: { topic: '星海协作平台' },
          title: '星海协作平台',
          summary: '与华东团队联合推进接口联调与声纹标注',
          lifecycleStatus: 'active',
          evidence: [{ eventId: 'ev:session:seed-alpha-1:v1:1', quote: '推进星海协作平台', polarity: 'support' }],
        }],
        claims: [{
          subjectKind: 'matter',
          subjectRef: 'm_alpha',
          claimKind: 'decision',
          attribute: '发布日期',
          value: '周五发布',
          evidence: [{ eventId: 'ev:session:seed-alpha-1:v1:1', quote: '定在周五发布', polarity: 'support' }],
        }],
      },
    })
    assert.equal(planRes1.ok, true)
    const seededMatter = store.listMatters().find((m) => m.title === '星海协作平台')
    assert.ok(seededMatter, '应成功预置 L2 活跃事情')
    const alphaMatterId = seededMatter.matterId
    const planRes2 = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        claims: [{
          subjectKind: 'matter',
          subjectRef: alphaMatterId,
          claimKind: 'decision',
          attribute: '发布日期',
          value: '下周一发布',
          evidence: [{ eventId: 'ev:session:seed-alpha-2:v1:1', quote: '改到下周一发布', polarity: 'support' }],
        }],
      },
    })
    assert.equal(planRes2.ok, true)

    const fakeWorker = await writeVoiceprintFakeAsrWorker(rootDir)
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
    store.setBinding({ sessionId: 'ses:assistant', title: '小助理', cwd: assistantDir, dedicated: true }, 0)
    const toolCtx = (callId) => ({ agent: { id: 'ses:assistant' }, callId })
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

    const pushChunk = async (streamId, spkTag, durMs, jitter, text) => {
      const payload = `VP:${spkTag}|${durMs}|${jitter}|${text}`
      return (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(streamId)}/chunk`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from(payload, 'utf8'),
      })).json()
    }

    // 1. 开启实时流，未知说话人 SPK_A 连续说 3 句 -> 必须聚类成 1 条待确认声纹（绝不刷屏 3 条！）
    const st1 = await (await origFetch(`${base}/audio/ingest/stream/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '星海协作平台周会', clientName: 'a1-test' }),
    })).json()
    assert.equal(st1.ok, true)

    await pushChunk(st1.streamId, 'SPK_A', 2200, 0.01, '我们先对齐一下星海协作平台的联调进展')
    await pushChunk(st1.streamId, 'SPK_A', 4800, 0.02, '这段五秒左右声音最清晰用来当试听样本')
    await pushChunk(st1.streamId, 'SPK_A', 3000, 0.015, '大家看看发布节奏要不要定在周五')

    const vpList1 = await (await origFetch(`${base}/voiceprints`)).json()
    assert.equal(vpList1.pending.length, 1, '同一未知说话人的 3 句话应聚合为 1 条待确认声纹，绝不刷屏')
    const ownerPending = vpList1.pending[0]
    assert.equal(ownerPending.sampleCount, 3)
    assert.equal(ownerPending.eventCount, 3)
    assert.equal(ownerPending.hasAudio, true)
    assert.ok(ownerPending.sampleText.includes('声音最清晰'), '应自动挑选 3-8 秒信噪比/时长最佳的试听样本')

    // 2. 测试试听样本音频端点（带 HTTP Range 206 回放）
    const audioRangeRes = await origFetch(`${base}/voiceprints/samples/${encodeURIComponent(ownerPending.pendingId)}/audio`, {
      headers: { range: 'bytes=0-63' },
    })
    assert.equal(audioRangeRes.status, 206, '试听声纹样本应支持 HTTP 206 Range 流式播放')
    const audioSlice = Buffer.from(await audioRangeRes.arrayBuffer())
    assert.equal(audioSlice.length, 64)
    assert.equal(audioSlice.subarray(0, 4).toString('ascii'), 'RIFF')

    // 3. 主人标注 SPK_A 为「是我本人」-> 建立 Owner 质心 + 回填 3 条历史 L1 为 role='我' & authority='user_direct'
    const ownerRes = await (await origFetch(`${base}/voiceprints/pending/${encodeURIComponent(ownerPending.pendingId)}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'owner', isOwner: true }),
    })).json()
    assert.equal(ownerRes.ok, true)
    assert.equal(ownerRes.profile.isOwner, true)
    assert.equal(ownerRes.backfilledEvents, 3)

    const backfilledEvs = store.listSourceEvents(st1.sourceId)
    assert.equal(backfilledEvs.length, 3)
    assert.equal(backfilledEvs.every((e) => e.role === '我' && e.authority === 'user_direct'), true, '确认本人后应回填全部关联 L1 事件为 我 + user_direct')

    // 4. SPK_A 再说口头待办指令 + 承诺句 -> 自动识别为本人 + 自动创建今日待办（幂等）+ 生成承诺建议
    await pushChunk(st1.streamId, 'SPK_A', 3500, 0.01, '小助理记一下，明天下午三点给星海协作平台发接口文档')
    // 重复同一句，验证幂等不重复创建
    await pushChunk(st1.streamId, 'SPK_A', 3500, 0.01, '小助理记一下，明天下午三点给星海协作平台发接口文档')
    // 主人承诺句 -> 生成副驾驶一键采纳建议
    await pushChunk(st1.streamId, 'SPK_A', 3600, 0.02, '好的我今晚来整理星海协作平台的上线清单')

    const todayTodos = store.listDailyTodos({ includeDeleted: false })
    const oralCreated = todayTodos.filter((t) => t.metadata?.capturedFrom === 'oral_command')
    assert.equal(oralCreated.length, 1, '口头明确待办指令应幂等自动创建 1 条今日待办')
    assert.equal(oralCreated[0].title.includes('接口文档'), true)
    assert.equal(oralCreated[0].matterId, alphaMatterId, '口头待办应自动关联到命中的 L2 活跃事情')

    // 确认 SPK_A 没有再产生新的 pending 声纹
    assert.equal((await (await origFetch(`${base}/voiceprints/pending`)).json()).count, 0)

    // 5. SPK_B 说话 -> 通过 dsh_assistant_recordings 工具标注为「张明 + 华东合作方」-> 落库 L2 mem_people & mem_relations
    await pushChunk(st1.streamId, 'SPK_B', 4000, 0.01, '没问题我负责把星海协作平台的联调环境准备好')
    const recTool = registeredTools.get('dsh_assistant_recordings')
    assert.ok(recTool)

    const vpToolList = await recTool.execute({ action: 'voiceprints' }, toolCtx('vp1'))
    assert.equal(vpToolList.enabled, true)
    assert.equal(vpToolList.pending.length, 1)
    const spkBPendingId = vpToolList.pending[0].pendingId

    const vpToolResolve = await recTool.execute({
      action: 'resolve_voiceprint',
      pendingId: spkBPendingId,
      personName: '张明',
      relationToOwner: '华东合作方',
    }, toolCtx('vp2'))
    assert.equal(vpToolResolve.ok, true)
    assert.equal(vpToolResolve.profile.displayName, '张明')
    assert.equal(vpToolResolve.profile.relationToOwner, '华东合作方')
    assert.ok(vpToolResolve.personId, '应自动新建并关联 L2 mem_people')

    const l2People = store.listPeople()
    const zm = l2People.find((p) => p.personId === vpToolResolve.personId)
    assert.ok(zm && zm.label === '张明')
    const l2Rels = store.listRelations().filter((r) => r.relationKind === 'owner_relation' && r.toId === zm.personId)
    assert.equal(l2Rels.length, 1, '应在 L2 mem_relations 持久化主人关系 owner_relation（我 -> 人物）')
    assert.equal(l2Rels[0].conditionText, '华东合作方')

    // SPK_B 再说一句 -> 自动匹配张明（华东合作方），不再进待确认
    await pushChunk(st1.streamId, 'SPK_B', 3200, 0.02, '明天上午十点前我会发给你们确认')
    const recentAfterB = capture.recentHeard({ sinceMinutes: 30, limit: 20 })
    const lastSegB = recentAfterB.segments[recentAfterB.segments.length - 1]
    assert.equal(lastSegB.speaker, '张明')
    assert.equal(lastSegB.relationToOwner, '华东合作方')
    assert.equal(lastSegB.personId, zm.personId)

    // 6. SPK_C（背景电视/路人）说话 -> 忽略后，后续同声源静默跳过不打扰
    await pushChunk(st1.streamId, 'SPK_C', 3600, 0.01, '欢迎收看财经频道晚间新闻播报')
    const pendC = (await (await origFetch(`${base}/voiceprints/pending`)).json()).pending[0]
    assert.ok(pendC)
    const igRes = await (await origFetch(`${base}/voiceprints/pending/${encodeURIComponent(pendC.pendingId)}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'ignore' }),
    })).json()
    assert.equal(igRes.ok, true)
    assert.equal(igRes.profile.status, 'ignored')

    await pushChunk(st1.streamId, 'SPK_C', 3400, 0.015, '接下来播报明日天气情况')
    assert.equal((await (await origFetch(`${base}/voiceprints/pending`)).json()).count, 0, '已忽略声源再次发声不得再次入待确认队列')

    // 验证全忽略声源的新流在结束时被分诊为 skipped_ambient（0 LLM）
    const stAmb = await (await origFetch(`${base}/audio/ingest/stream/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '电视背景音测试', clientName: 'a1-test' }),
    })).json()
    await pushChunk(stAmb.streamId, 'SPK_C', 3400, 0.01, '新闻广告背景播放内容')
    await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(stAmb.streamId)}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'done' }),
    })).json()
    const ambEps = store.listEpisodes({ limit: 20 }).filter((e) => e.sourceId === stAmb.sourceId)
    assert.equal(ambEps.length, 1)
    assert.equal(ambEps[0].status, 'skipped_ambient', '纯忽略声源应被场景分诊为 skipped_ambient，不消耗 LLM')

    // 7. 验证滚动现场上下文 GET /audio/live-context 与工具 live_context
    const liveCtx = await (await origFetch(`${base}/audio/live-context?windowMinutes=10`)).json()
    assert.equal(liveCtx.isListeningLive, true)
    assert.equal(liveCtx.participants.some((p) => p.isOwner && p.name === '我'), true)
    assert.equal(liveCtx.participants.some((p) => p.name === '张明' && p.relationToOwner === '华东合作方'), true)
    assert.equal(liveCtx.relatedMatters.some((m) => m.matterId === alphaMatterId && m.contestedClaims.length >= 1), true, '现场上下文应毫秒级命中相关 L2 活跃事情与待拍板冲突')
    assert.equal(liveCtx.oralTodos.some((o) => o.created === true && o.title.includes('接口文档')), true)
    assert.equal(liveCtx.oralTodos.some((o) => o.created === false && o.title.includes('上线清单')), true)

    const toolLiveCtx = await recTool.execute({ action: 'live_context', windowMinutes: 10 }, toolCtx('vp3'))
    assert.equal(toolLiveCtx.isListeningLive, true)
    assert.equal(toolLiveCtx.relatedMatters[0].matterId, alphaMatterId)

    // 8. 推入第 4 个未知声源 SPK_NEW，供 Workbench UI 端到端验证顶栏徽标 + 会议副驾驶 + 试听标注 + 一键采纳口头待办
    await pushChunk(st1.streamId, 'SPK_NEW', 4200, 0.01, '我这边也补充一句星海协作平台的测试排期')

    globalThis.fetch = (url, init) => {
      const target = String(url).startsWith('http')
        ? url
        : `http://127.0.0.1:${server.address().port}${url}`
      return origFetch(target, init)
    }

    const container = document.createElement('div')
    disposeView = mountWorkbench(container, {})
    await waitTick(180)

    // 8a. 顶栏麦克风入口应显示待确认声纹角标「1」
    const topbarMic = container.walk((n) => n.tagName === 'BUTTON' && n.dataset?.liveTranscriptEntry === 'true')[0]
    assert.ok(topbarMic, '应渲染顶栏实时转录入口')
    const vpBadge = topbarMic.walk((n) => n.dataset?.liveVpBadge === 'true')[0]
    assert.ok(vpBadge && vpBadge.textContent === '1', '顶栏麦克风按钮应展示待确认声纹数量徽标 1')

    // 8b. 打开实时转录抽屉 -> 验证会议副驾驶（说话人 + 冲突事情 + 口头待办一键采纳）与试听标注横幅
    topbarMic.click()
    await waitTick(180)
    const drawer = container.walk((n) => String(n.className).includes('wb-transcript-drawer'))[0]
    assert.ok(drawer && drawer.hidden === false)

    const copilotStrip = drawer.walk((n) => n.dataset?.liveCopilot === 'drawer')[0]
    assert.ok(copilotStrip && copilotStrip.hidden === false, '实时抽屉应展示会议副驾驶现场上下文条')
    assert.equal(copilotStrip.textContent.includes('我 · 本人'), true)
    assert.equal(copilotStrip.textContent.includes('张明 · 华东合作方'), true)
    assert.equal(copilotStrip.textContent.includes('星海协作平台'), true)
    assert.equal(copilotStrip.textContent.includes('处冲突'), true)

    // 点击一键采纳口头承诺待办 -> 验证成功写入今日待办
    const adoptBtn = copilotStrip.walk((n) => n.tagName === 'BUTTON' && Boolean(n.dataset?.adoptOralTodo))[0]
    assert.ok(adoptBtn, '会议副驾驶应提供口头承诺一键加入今日待办按钮')
    adoptBtn.click()
    await waitTick(160)
    assert.equal(store.listDailyTodos({ includeDeleted: false }).some((t) => t.title.includes('上线清单')), true, '点击一键采纳后应写入今日待办')

    // 8c. 展开抽屉内声纹试听标注面板 -> 验证 <audio> 播放器存在 -> 填写姓名与关系并确认标注
    const vpBanner = drawer.walk((n) => n.dataset?.liveVoiceprintBanner === 'drawer')[0]
    assert.ok(vpBanner && vpBanner.hidden === false)
    const expandVpBtn = vpBanner.walk((n) => n.tagName === 'BUTTON' && n.dataset?.toggleVpDrawerPane === 'drawer')[0]
    assert.ok(expandVpBtn)
    expandVpBtn.click()
    await waitTick(120)

    const vpPane = drawer.walk((n) => n.dataset?.liveVoiceprintPane === 'drawer')[0]
    assert.ok(vpPane && vpPane.hidden === false)
    const audioPlayer = vpPane.walk((n) => n.tagName === 'AUDIO')[0]
    assert.ok(audioPlayer && String(audioPlayer.src || audioPlayer.getAttribute('src') || '').includes('/voiceprints/samples/'), '待确认声纹卡片应提供可播放的 <audio> 试听控件')

    const nameInput = vpPane.walk((n) => n.tagName === 'INPUT' && Boolean(n.dataset?.vpInputName))[0]
    const relInput = vpPane.walk((n) => n.tagName === 'INPUT' && Boolean(n.dataset?.vpInputRelation))[0]
    const confirmPersonBtn = vpPane.walk((n) => n.tagName === 'BUTTON' && n.dataset?.vpAction === 'person')[0]
    assert.ok(nameInput && relInput && confirmPersonBtn)

    nameInput.value = '王芳'
    nameInput.dispatch('input')
    relInput.value = '项目负责人'
    relInput.dispatch('input')
    confirmPersonBtn.click()
    await waitTick(240)

    // 验证确认后待确认清零、字幕行实时刷新为「王芳 · 项目负责人」
    assert.equal((await (await origFetch(`${base}/voiceprints/pending`)).json()).count, 0)
    const drawerFeed = drawer.walk((n) => n.dataset?.liveTranscriptFeed === 'drawer')[0]
    assert.equal(drawerFeed.textContent.includes('王芳 · 项目负责人'), true, '标注确认后实时转录行应立即回填显示「王芳 · 项目负责人」')

    // 8d. 切换到来源页 -> 验证声纹中心与已建档人物列表，且全页严禁出现内部工程术语
    const sourcesBtn = container.walk((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === '来源与同步')[0]
    sourcesBtn.click()
    await waitTick(180)
    const vpCenter = container.walk((n) => n.dataset?.voiceprintCenter === 'true')[0]
    assert.ok(vpCenter, '来源页应渲染声纹与说话人确认卡片')
    assert.equal(vpCenter.textContent.includes('本人声纹已建立'), true)
    assert.equal(vpCenter.textContent.includes('王芳'), true)
    assert.equal(vpCenter.textContent.includes('张明'), true)

    const allUiText = container.textContent
    for (const forbidden of ['0 LLM', 'user_calibration', 'L1 ', 'L2 ', 'L3 ']) {
      assert.equal(allUiText.includes(forbidden), false, `界面文本不得泄漏内部术语: ${forbidden}`)
    }

    // 9. 验证删除声纹档案接口（DELETE /voiceprints/:profileId）
    const delRes = await (await origFetch(`${base}/voiceprints/${encodeURIComponent(igRes.profile.profileId)}`, {
      method: 'DELETE',
    })).json()
    assert.equal(delRes.ok, true)

    await (await origFetch(`${base}/audio/ingest/stream/${encodeURIComponent(st1.streamId)}/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'test_complete' }),
    })).json()
  } finally {
    await capture?.stop?.().catch(() => {})
    globalThis.fetch = origFetch
    disposeView?.()
    dom.restore()
    disposeTools?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})
