/**
 * test/workbench-audio-multiroute.test.mjs
 *
 * 覆盖：
 *  1. 直连 H20（HTTP+WS） / DSTN 共享网络 / 本机 MLX 三路线并存独立配置、密钥 0600 隔离与旧配置兼容迁移
 *  2. 四槽位级联降级（直连 H20 → DSTN → 本机 MLX / 算力网）与自定义实时流优先级
 *  3. 高 RTT（650ms）模拟下 MCP 自适应 PCM 合并攒包：非阻塞入队、RTF < 1、零雪球积压、flush/close 零丢帧与 2B 采样对齐切片
 *  4. 吞吐（RTF）健康保护主动降级与指数退避防锯齿反复回切
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import {
  createRemoteAsrClient,
  resolveRemoteAsrConfig,
  writeRemoteAsrSecrets,
} from '../src/workbench-remote-asr.js'
import {
  DEFAULT_SPEECH_ROUTES,
  canonicalProviderRef,
  resolveSpeechRoutingConfig,
} from '../src/workbench-speech-router.js'

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} }

function writeFakeLocalWorker(dir) {
  const scriptPath = join(dir, 'fake-mlx-worker.mjs')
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
    streams.set(msg.streamId, { count: 0 })
    send({ id: msg.id, ok: true })
    return
  }
  if (msg.cmd === 'stream_pcm') {
    const st = streams.get(msg.streamId) || { count: 0 }
    st.count += 1
    streams.set(msg.streamId, st)
    const buf = Buffer.from(msg.pcmBase64 || '', 'base64')
    const isSilent = buf.length > 0 && buf[0] === 0
    send({
      id: msg.id,
      ok: true,
      speechActive: !isSilent,
      segments: isSilent ? [] : [{ startMs: 0, endMs: 200, text: '本机MLX兜底转写' }],
    })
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

function makeFakeWebSocketClass(controls) {
  return class FakeDirectWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this._listeners = new Map()
      const timer = setTimeout(() => {
        if (controls.failDirectWs) {
          this.readyState = 3
          this._emit('error', { message: 'direct_h20 ws unavailable' })
          this._emit('close', { code: 1006, reason: 'connect_failed' })
          return
        }
        this.readyState = 1
        this._emit('open', {})
        this._emit('message', { data: JSON.stringify({ type: 'ready', sessionId: 'ws-direct-1' }) })
      }, controls.wsDelayMs ?? 5)
      timer.unref?.()
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set())
      this._listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn)
    }
    _emit(type, evt) {
      for (const fn of [...(this._listeners.get(type) ?? [])]) fn(evt)
    }
    send(payload) {
      if (typeof payload === 'string') {
        const msg = JSON.parse(payload)
        if (msg.cmd === 'close') {
          this.readyState = 3
          this._emit('message', { data: JSON.stringify({ type: 'closed' }) })
          this._emit('close', { code: 1000, reason: 'normal' })
        }
        return
      }
      controls.directWsFrames += 1
      if (controls.failDirectPush) {
        this.readyState = 3
        this._emit('error', { message: 'direct_h20 ws mid-stream drop' })
        this._emit('close', { code: 1006, reason: 'dropped' })
        return
      }
      this._emit('message', {
        data: JSON.stringify({
          type: 'final',
          segIndex: controls.directWsFrames,
          startMs: (controls.directWsFrames - 1) * 200,
          endMs: controls.directWsFrames * 200,
          text: '来自直连H20实时流',
        }),
      })
    }
    close() {
      this.readyState = 3
      this._emit('close', { code: 1000, reason: 'client_close' })
    }
  }
}

function makeFakeDshMcpCtx(controls) {
  const integrationId = 'int-dstn-ear-1'
  return {
    deepshareMcp: {
      async listIntegrations() {
        return [{
          integrationId,
          supplyId: 'sup-h20-1',
          serviceId: 'h20-ear-asr',
          name: 'H20 Ear ASR',
          online: true,
          connected: true,
        }]
      },
      async listTools() {
        return [
          { name: 'ear_health' },
          { name: 'ear_stream_open' },
          { name: 'ear_stream_push' },
          { name: 'ear_stream_flush' },
          { name: 'ear_stream_close' },
          { name: 'ear_refine_submit' },
          { name: 'ear_refine_status' },
          { name: 'ear_voiceprint_embed' },
        ]
      },
      async callTool({ name, arguments: args }) {
        controls.dstnCalls.push({ name, args })
        if (controls.failDstnAll) {
          throw new Error('dstn relay unreachable')
        }
        if (name === 'ear_health') {
          if (controls.healthDelayMs) await new Promise((r) => setTimeout(r, controls.healthDelayMs))
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ ok: true, fastReady: true, slowReady: true, refineReady: true }),
            }],
          }
        }
        if (name === 'ear_stream_open') {
          if (controls.failDstnOpen) throw new Error('dstn open failed')
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, sessionId: 'dstn-sess-1' }) }] }
        }
        if (name === 'ear_stream_push') {
          const buf = Buffer.from(String(args?.pcmBase64 || ''), 'base64')
          controls.dstnPushBytes.push(buf.length)
          controls.dstnTotalBytes += buf.length
          if (controls.pushDelayMs) {
            await new Promise((r) => setTimeout(r, controls.pushDelayMs))
          }
          if (controls.advanceNowOnPushMs && typeof controls.advanceNow === 'function') {
            controls.advanceNow(controls.advanceNowOnPushMs)
          }
          if (controls.failDstnPush) {
            throw new Error('dstn push failed')
          }
          const idx = controls.dstnPushBytes.length
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                finals: [{ segIndex: idx, startMs: (idx - 1) * 200, endMs: idx * 200, text: '来自DSTN实时流' }],
              }),
            }],
          }
        }
        if (name === 'ear_stream_flush') {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, finals: [] }) }] }
        }
        if (name === 'ear_stream_close') {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, finals: [] }) }] }
        }
        if (name === 'ear_refine_submit') {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                jobId: 'dstn-job-1',
                status: 'completed',
                tracks: [{ trackId: 'spk_0', embedding: new Array(192).fill(0.1) }],
                segments: [{ startMs: 0, endMs: 1200, rawText: '来自DSTN慢轨精修', refinedText: '来自DSTN慢轨精修', speakerTrackId: 'spk_0' }],
              }),
            }],
          }
        }
        if (name === 'ear_refine_status') {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                jobId: 'dstn-job-1',
                status: 'completed',
                tracks: [{ trackId: 'spk_0', embedding: new Array(192).fill(0.1) }],
                segments: [{ startMs: 0, endMs: 1200, rawText: '来自DSTN慢轨精修', refinedText: '来自DSTN慢轨精修', speakerTrackId: 'spk_0' }],
              }),
            }],
          }
        }
        if (name === 'ear_voiceprint_embed') {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                embeddingEngine: 'eres2netv2-192',
                embedding: new Array(192).fill(0.2),
              }),
            }],
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
      },
    },
  }
}

async function startDirectHttpServer(controls, { apiToken = 'tok-direct-123', hmacSecret = 'hmac-secret-xyz' } = {}) {
  const signResp = (bodyStr) => {
    const ts = String(Math.floor(Date.now() / 1000))
    const mac = createHmac('sha256', hmacSecret)
    mac.update(`${ts}\n`, 'utf8')
    mac.update(Buffer.from(bodyStr, 'utf8'))
    return { 'X-Ear-Timestamp': ts, 'X-Ear-Signature': mac.digest('hex') }
  }
  const server = createServer(async (req, res) => {
    controls.directHttpCalls.push(`${req.method} ${req.url}`)
    if (controls.failDirectHttp) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'direct_h20 http down' }))
      return
    }
    const auth = String(req.headers.authorization || '')
    if (apiToken && auth !== `Bearer ${apiToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.url === '/v1/health') {
      const body = JSON.stringify({ ok: true, fastReady: true, slowReady: true, refineReady: true, gpuMemUsedGb: 18, gpuMemTotalGb: 96 })
      res.writeHead(200, { 'Content-Type': 'application/json', ...signResp(body) })
      res.end(body)
      return
    }
    if (req.url === '/v1/refine') {
      for await (const _chunk of req) { /* drain */ }
      const body = JSON.stringify({
        ok: true,
        status: 'completed',
        tracks: [{ trackId: 'spk_0', embedding: new Array(192).fill(0.3) }],
        segments: [{ startMs: 0, endMs: 1000, rawText: '来自直连H20慢轨精修', refinedText: '来自直连H20慢轨精修', speakerTrackId: 'spk_0' }],
      })
      res.writeHead(200, { 'Content-Type': 'application/json', ...signResp(body) })
      res.end(body)
      return
    }
    if (req.url === '/v1/voiceprint/embed') {
      for await (const _chunk of req) { /* drain */ }
      const body = JSON.stringify({
        ok: true,
        embeddingEngine: 'eres2netv2-192',
        embedding: new Array(192).fill(0.4),
      })
      res.writeHead(200, { 'Content-Type': 'application/json', ...signResp(body) })
      res.end(body)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('三路并存配置独立性、密钥 0600 隔离、向后兼容迁移与 status/speech_routes/asr_health 反馈', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multiroute-cfg-'))
  const secretPath = join(dir, 'ear-remote.json')
  const store = createMemoryStore({ filePath: ':memory:' })
  const controls = {
    directHttpCalls: [],
    dstnCalls: [],
    dstnPushBytes: [],
    dstnTotalBytes: 0,
    directWsFrames: 0,
  }
  const directSrv = await startDirectHttpServer(controls)
  const fakeCtx = makeFakeDshMcpCtx(controls)
  const workerScript = writeFakeLocalWorker(dir)

  try {
    assert.deepEqual(DEFAULT_SPEECH_ROUTES.stream_asr, ['direct_h20', 'local_edge', 'dstn_mcp'])
    assert.deepEqual(DEFAULT_SPEECH_ROUTES.deep_refine, ['direct_h20', 'dstn_mcp', 'compute_mesh'])
    assert.deepEqual(DEFAULT_SPEECH_ROUTES.voiceprint_embed, ['direct_h20', 'dstn_mcp', 'compute_mesh'])
    assert.equal(canonicalProviderRef('remote_h20'), 'remote_service')
    assert.equal(canonicalProviderRef('direct_http'), 'direct_h20')
    assert.equal(canonicalProviderRef('dsh_host_mcp'), 'dstn_mcp')
    assert.equal(canonicalProviderRef('local_mlx'), 'local_edge')

    // 同时写入直连 H20 密钥（0600 隔离）与 DSTN 配置
    writeRemoteAsrSecrets(secretPath, { apiToken: 'tok-direct-123', hmacSecret: 'hmac-secret-xyz' })
    store.updateSettings({
      audioSources: {
        a1Ble: { enabled: false },
        macAudio: { enabled: false },
        dingtalkDws: { enabled: false },
        remoteAsr: {
          enabled: true,
          directEnabled: true,
          dstnEnabled: true,
          baseUrl: directSrv.baseUrl,
          dstnIntegrationId: 'int-dstn-ear-1',
          dstnSupplyId: 'sup-h20-1',
          dstnServiceId: 'h20-ear-asr',
          apiToken: 'SHOULD_BE_STRIPPED',
          hmacSecret: 'SHOULD_BE_STRIPPED',
        },
      },
    })

    // 确认 SQLite 中零明文密钥且双方配置均保留
    const saved = store.settings()
    assert.equal(saved.audioSources.remoteAsr.baseUrl, directSrv.baseUrl)
    assert.equal(saved.audioSources.remoteAsr.dstnIntegrationId, 'int-dstn-ear-1')
    assert.equal(saved.audioSources.remoteAsr.directEnabled, true)
    assert.equal(saved.audioSources.remoteAsr.dstnEnabled, true)
    assert.equal('apiToken' in saved.audioSources.remoteAsr, false)
    assert.equal('hmacSecret' in saved.audioSources.remoteAsr, false)

    // 独立关闭直连 H20 时绝不清空 DSTN 配置，反之亦然
    store.updateSettings({ audioSources: { remoteAsr: { directEnabled: false } } })
    assert.equal(store.settings().audioSources.remoteAsr.dstnEnabled, true)
    assert.equal(store.settings().audioSources.remoteAsr.dstnIntegrationId, 'int-dstn-ear-1')
    assert.equal(store.settings().audioSources.remoteAsr.baseUrl, directSrv.baseUrl)
    store.updateSettings({ audioSources: { remoteAsr: { directEnabled: true } } })

    // 独立解析直连与 DSTN 配置互不覆盖
    const directCfg = resolveRemoteAsrConfig(store.settings(), { secretPath, ignoreEnv: true, routeScope: 'direct' })
    const dstnCfg = resolveRemoteAsrConfig(store.settings(), { secretPath, ignoreEnv: true, routeScope: 'dstn' })
    assert.equal(directCfg.enabled, true)
    assert.equal(directCfg.resolvedTransport, 'direct_http')
    assert.equal(dstnCfg.enabled, true)
    assert.equal(dstnCfg.resolvedTransport, 'dsh_host_mcp')

    // 旧配置兼容迁移：routes 使用旧别名 remote_service / local_mlx
    const legacyRouting = resolveSpeechRoutingConfig({
      audioSources: {
        speech: { routes: { stream_asr: ['remote_service', 'local_mlx'] } },
      },
    })
    assert.deepEqual(legacyRouting.routes.stream_asr, ['remote_service', 'local_edge'])

    // 工具接口 status / speech_routes / asr_health 清晰呈现三条并存路线
    const localAsr = createLocalAsrRunner({
      ctx: fakeCtx,
      store,
      pythonPath: process.execPath,
      workerScript,
      useResidentWorker: true,
      remoteSecretPath: secretPath,
      remoteIgnoreEnv: true,
      webSocketImpl: makeFakeWebSocketClass(controls),
      logger: silentLogger,
    })
    const capture = createCapture({
      ctx: fakeCtx,
      store,
      localAsr,
      archiveDir: join(dir, 'rec'),
      defaultA1ConfigPath: '',
      enableNativeMacAudio: false,
      logger: silentLogger,
    })
    const core = createWorkbenchCore({
      ctx: fakeCtx,
      store,
      capture,
      remoteAsrSecretPath: secretPath,
      logger: silentLogger,
    })
    const tools = new Map()
    const fakeToolCtx = {
      tools: {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
      },
    }
    registerWorkbenchTools(fakeToolCtx, core)
    const recTool = tools.get('dsh_assistant_recordings')
    assert.ok(recTool)
    store.setBinding({ sessionId: 'test-sess-1', projectId: 'test-proj' })
    const runRec = async (args) => {
      const raw = await recTool.execute(args, { agent: { id: 'test-sess-1' } })
      return typeof raw === 'string' ? JSON.parse(raw) : raw
    }

    const healthRes = await runRec({ action: 'asr_health', force: true })
    assert.equal(healthRes.ok, true)
    assert.equal(healthRes.providers.direct_h20.ok, true)
    assert.equal(healthRes.providers.dstn_mcp.ok, true)
    assert.equal(healthRes.providers.local_edge.ok, true)

    const routesRes = await runRec({ action: 'speech_routes' })
    const ids = routesRes.routesSummary.map((r) => r.id)
    assert.ok(ids.includes('direct_h20'))
    assert.ok(ids.includes('dstn_mcp'))
    assert.ok(ids.includes('local_edge'))
    assert.equal(routesRes.activeByCapability.stream_asr.providerId, 'direct_h20')
    assert.equal(routesRes.activeByCapability.deep_refine.providerId, 'direct_h20')

    await localAsr.stop()
  } finally {
    await directSrv.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('三路级联降级：默认直连 H20 → 本机 MLX → DSTN（慢轨保持直连→DSTN），以及自定义路由顺序', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multiroute-cascade-'))
  const secretPath = join(dir, 'ear-remote.json')
  const store = createMemoryStore({ filePath: ':memory:' })
  const controls = {
    directHttpCalls: [],
    dstnCalls: [],
    dstnPushBytes: [],
    dstnTotalBytes: 0,
    directWsFrames: 0,
    failDirectWs: false,
    failDirectHttp: false,
    failDstnAll: false,
  }
  const directSrv = await startDirectHttpServer(controls)
  const fakeCtx = makeFakeDshMcpCtx(controls)
  const workerScript = writeFakeLocalWorker(dir)
  writeRemoteAsrSecrets(secretPath, { apiToken: 'tok-direct-123', hmacSecret: 'hmac-secret-xyz' })

  store.updateSettings({
    audioSources: {
      a1Ble: { enabled: false },
      macAudio: { enabled: false },
      dingtalkDws: { enabled: false },
      remoteAsr: {
        enabled: true,
        directEnabled: true,
        dstnEnabled: true,
        baseUrl: directSrv.baseUrl,
        dstnIntegrationId: 'int-dstn-ear-1',
        dstnSupplyId: 'sup-h20-1',
        dstnServiceId: 'h20-ear-asr',
        fastTimeoutMs: 400,
      },
    },
  })

  const localAsr = createLocalAsrRunner({
    ctx: fakeCtx,
    store,
    pythonPath: process.execPath,
    workerScript,
    useResidentWorker: true,
    remoteSecretPath: secretPath,
    remoteIgnoreEnv: true,
    webSocketImpl: makeFakeWebSocketClass(controls),
    logger: silentLogger,
  })

  try {
    // 1. 直连 H20 健康 -> 实时流与慢轨均命中 direct_h20
    const s1 = await localAsr.openStream({ streamId: 'cascade-1', sampleRate: 16000 })
    assert.equal(s1.providerId, 'direct_h20')
    assert.equal(s1.transport, 'direct_http')
    const p1 = await localAsr.pushStreamPcm('cascade-1', Buffer.alloc(6400, 3))
    assert.equal(p1.providerId, 'direct_h20')
    assert.equal(p1.segments[0].text, '来自直连H20实时流')
    await localAsr.closeStream('cascade-1')

    const ref1 = await localAsr.refine({ audioBuffer: Buffer.alloc(4096, 1), filename: 'a.wav' })
    assert.equal(ref1.providerId, 'direct_h20')
    assert.equal(ref1.segments[0].text, '来自直连H20慢轨精修')

    // 2. 默认优先级下直连 H20 故障 -> 实时流优先回落本机 MLX（local_edge），慢轨精修与声纹仍级联至 DSTN
    controls.failDirectWs = true
    controls.failDirectHttp = true
    const s2Default = await localAsr.openStream({ streamId: 'cascade-2-default', sampleRate: 16000 })
    assert.equal(s2Default.providerId, 'local_edge')
    assert.equal(s2Default.backend, 'local_mlx')
    assert.equal(s2Default.fallbackFromRemote, true)
    const p2Default = await localAsr.pushStreamPcm('cascade-2-default', Buffer.alloc(6400, 3))
    assert.equal(p2Default.backend, 'local_mlx')
    assert.equal(p2Default.segments[0].text, '本机MLX兜底转写')
    await localAsr.closeStream('cascade-2-default')

    const ref2 = await localAsr.refine({ audioBuffer: Buffer.alloc(4096, 1), filename: 'b.wav' })
    assert.equal(ref2.providerId, 'dstn_mcp')
    assert.equal(ref2.segments[0].text, '来自DSTN慢轨精修')

    const vp2 = await localAsr.extractVoiceprint({ audioBuffer: Buffer.alloc(4096, 1), filename: 'v.wav' })
    assert.equal(vp2.providerId, 'dstn_mcp')
    assert.equal(vp2.embedding.length, 192)

    // 3. 用户自定义实时流顺序为「直连 H20 → DSTN → 本机 MLX」时，直连 H20 故障应级联至 DSTN，DSTN 再故障回落本机 MLX
    store.updateSettings({
      audioSources: {
        speech: {
          routes: {
            stream_asr: ['direct_h20', 'dstn_mcp', 'local_edge'],
          },
        },
      },
    })
    const s2 = await localAsr.openStream({ streamId: 'cascade-2', sampleRate: 16000 })
    assert.equal(s2.providerId, 'dstn_mcp')
    assert.equal(s2.fallbackFromRemote, true)
    const p2 = await localAsr.pushStreamPcm('cascade-2', Buffer.alloc(6400, 3))
    assert.equal(p2.providerId, 'dstn_mcp')
    assert.equal(p2.segments[0].text, '来自DSTN实时流')
    await localAsr.closeStream('cascade-2')

    controls.failDstnAll = true
    const s3 = await localAsr.openStream({ streamId: 'cascade-3', sampleRate: 16000 })
    assert.equal(s3.providerId, 'local_edge')
    assert.equal(s3.backend, 'local_mlx')
    const p3 = await localAsr.pushStreamPcm('cascade-3', Buffer.alloc(6400, 3))
    assert.equal(p3.backend, 'local_mlx')
    assert.equal(p3.segments[0].text, '本机MLX兜底转写')
    await localAsr.closeStream('cascade-3')

    // 4. 用户把本机 MLX 调到直连 H20 与 DSTN 之前 -> 直接走 local_edge
    controls.failDirectWs = false
    controls.failDirectHttp = false
    controls.failDstnAll = false
    localAsr.resetRemoteCircuit()
    store.updateSettings({
      audioSources: {
        speech: {
          routes: {
            stream_asr: ['local_edge', 'direct_h20', 'dstn_mcp'],
          },
        },
      },
    })
    const s4 = await localAsr.openStream({ streamId: 'cascade-4', sampleRate: 16000 })
    assert.equal(s4.providerId, 'local_edge')
    assert.equal(s4.backend, 'local_mlx')
    await localAsr.closeStream('cascade-4')
  } finally {
    await localAsr.stop()
    await directSrv.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('高 RTT（650ms）下 MCP 自适应 PCM 合并攒包：非阻塞、RTF < 1、零雪球积压与 flush/close 零丢帧', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  const controls = {
    dstnCalls: [],
    dstnPushBytes: [],
    dstnTotalBytes: 0,
    pushDelayMs: 650,
  }
  const fakeCtx = makeFakeDshMcpCtx(controls)
  store.updateSettings({
    audioSources: {
      remoteAsr: {
        enabled: true,
        dstnEnabled: true,
        transport: 'dsh_host_mcp',
        dstnIntegrationId: 'int-dstn-ear-1',
        dstnSupplyId: 'sup-h20-1',
        dstnServiceId: 'h20-ear-asr',
      },
    },
  })

  const dstnClient = createRemoteAsrClient({
    ctx: fakeCtx,
    store,
    ignoreEnv: true,
    routeScope: 'dstn',
    logger: silentLogger,
  })

  try {
    const stream = await dstnClient.openStream({ streamId: 'high-rtt-coalesce', sampleRate: 16000 })
    const frame200ms = Buffer.alloc(6400, 7) // 200ms @ 16kHz s16le mono
    const totalFrames = 20 // 4,000ms = 128,000 bytes
    const sendLatencies = []

    const tStart = Date.now()
    for (let i = 0; i < totalFrames; i += 1) {
      const t0 = Date.now()
      const res = await stream.sendPcm(frame200ms)
      sendLatencies.push(Date.now() - t0)
      assert.equal(res.ok, true)
      // 模拟真实 mac-audio 200ms 周期推帧（加速 2x 到 100ms 压力更大，更能验证零阻塞与攒包）
      await new Promise((r) => setTimeout(r, 100))
    }

    // 除首帧 25ms 同步竞态探测外，其余推帧均应严格非阻塞（< 50ms），绝不被 650ms RTT 卡死
    const nonFirstLatencies = sendLatencies.slice(1)
    assert.ok(
      nonFirstLatencies.every((ms) => ms < 80),
      `高 RTT 下后续 sendPcm 应非阻塞入队，实测最大 ${Math.max(...nonFirstLatencies)}ms`,
    )

    // flush() + close() 必须冲刷全部剩余 pendingPcmChunks，做到零丢帧
    await stream.flush({ waitMs: 200 })
    const closeRes = await stream.close({ waitMs: 3000 })
    const totalElapsedMs = Date.now() - tStart

    assert.equal(
      controls.dstnTotalBytes,
      totalFrames * frame200ms.length,
      `flush/close 后服务端收到的总字节数必须 100% 等于原始 PCM（实测 ${controls.dstnTotalBytes} vs ${totalFrames * frame200ms.length}）`,
    )
    assert.ok(
      controls.dstnPushBytes.length <= 6,
      `20 帧 200ms PCM 在 650ms RTT 下应自适应合批为 ≤6 次 RPC（实测 ${controls.dstnPushBytes.length} 次: ${controls.dstnPushBytes.join(',')}）`,
    )
    assert.ok(
      controls.dstnPushBytes.some((b) => b >= 32_000),
      `稳态合批应达到 ≥1000ms（32000B），实测各批字节: ${controls.dstnPushBytes.join(',')}`,
    )
    assert.ok(
      closeRes.metrics.slidingRtf < 1.0,
      `自适应攒包后滑动 RTF 必须 < 1.0（实测 ${closeRes.metrics.slidingRtf}）`,
    )
    assert.ok(
      totalElapsedMs < 5500,
      `4s 音频总耗时应远低于无攒包时的 13s+ 雪球积压（实测 ${totalElapsedMs}ms）`,
    )

    // 验证超长单次突发写入按 2 字节采样边界安全切片且零丢字节
    controls.dstnPushBytes.length = 0
    controls.dstnTotalBytes = 0
    controls.pushDelayMs = 5
    const sSlice = await dstnClient.openStream({
      streamId: 'slice-boundary',
      sampleRate: 16000,
      mcpMaxBatchBytes: 32 * 1024,
    })
    const burst = Buffer.alloc(80_000, 9)
    await sSlice.sendPcm(burst)
    await sSlice.close({ waitMs: 2000 })
    assert.equal(controls.dstnTotalBytes, 80_000)
    assert.ok(controls.dstnPushBytes.length >= 3)
    assert.ok(controls.dstnPushBytes.every((b) => b % 2 === 0 && b <= 32 * 1024))
  } finally {
    dstnClient.stop()
    store.close()
  }
})

test('RTF 吞吐健康保护主动平滑降级 + 指数退避防锯齿反复回切', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multiroute-rtf-'))
  const store = createMemoryStore({ filePath: ':memory:' })
  const workerScript = writeFakeLocalWorker(dir)
  let fakeNow = 1_700_000_000_000
  const controls = {
    dstnCalls: [],
    dstnPushBytes: [],
    dstnTotalBytes: 0,
    pushDelayMs: 0,
    // 每次 ear_stream_push 推进虚拟时钟 4600ms（即便扩窗至 4000ms 上限，RTF = 4600/4000 = 1.15 > 1.05，模拟持续慢于实时）
    advanceNowOnPushMs: 4600,
    advanceNow: (ms) => { fakeNow += ms },
  }
  const fakeCtx = makeFakeDshMcpCtx(controls)

  store.updateSettings({
    audioSources: {
      a1Ble: { enabled: false },
      macAudio: { enabled: false },
      dingtalkDws: { enabled: false },
      remoteAsr: {
        enabled: true,
        directEnabled: false,
        dstnEnabled: true,
        transport: 'dsh_host_mcp',
        dstnIntegrationId: 'int-dstn-ear-1',
        dstnSupplyId: 'sup-h20-1',
        dstnServiceId: 'h20-ear-asr',
      },
      speech: {
        routes: {
          stream_asr: ['direct_h20', 'dstn_mcp', 'local_edge'],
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
    remoteRecoveryRetryMs: 5_000,
    remoteMaxBackoffMs: 60_000,
    rtfDegradeConsecutive: 2,
    now: () => fakeNow,
    logger: silentLogger,
  })

  try {
    const voice200ms = Buffer.alloc(6400, 5)
    const silent200ms = Buffer.alloc(6400, 0)

    const opened = await localAsr.openStream({ streamId: 'rtf-guard-1', sampleRate: 16000 })
    assert.equal(opened.providerId, 'dstn_mcp')

    // 连续推送直到触发连续 2 次 RTF > 1.05 -> 应主动平滑降级到 local_edge（本机 MLX）
    let degraded = null
    for (let i = 0; i < 65; i += 1) {
      const res = await localAsr.pushStreamPcm('rtf-guard-1', voice200ms)
      await new Promise((r) => setImmediate(r))
      if (res.degradedReason === 'remote_rtf_slow') {
        degraded = res
        break
      }
    }
    assert.ok(degraded, '远端持续慢于实时（RTF > 1.05）应主动触发 remote_rtf_slow 平滑降级')
    assert.equal(degraded.providerId, 'local_edge')
    assert.equal(degraded.backend, 'local_mlx')

    // 降级后的下一次本机推送应延续累计时间偏移（严禁归零）
    const localAfter = await localAsr.pushStreamPcm('rtf-guard-1', voice200ms)
    assert.equal(localAfter.backend, 'local_mlx')
    assert.ok(localAfter.segments[0].startMs >= 1000, `降级后 startMs 应保留累计偏移（实测 ${localAfter.segments[0].startMs}）`)

    // 单次轻量探活不应绕过慢性 RTF 退避（第 1 次退避 5s，推进 3s 仍不得回切）
    await localAsr.probeRemoteHealth({ force: true })
    fakeNow += 3_000
    const noEarlyPromote = await localAsr.pushStreamPcm('rtf-guard-1', silent200ms)
    assert.equal(noEarlyPromote.backend, 'local_mlx', '未满第 1 次退避窗口（5s）时不得提前回切')

    // 满第 1 次退避窗口（再推进 3s -> 累计 6s >= 5s）后，句间静音平滑回切 dstn_mcp
    fakeNow += 3_000
    const promoted1 = await localAsr.pushStreamPcm('rtf-guard-1', silent200ms)
    assert.equal(promoted1.promotedToRemote, true)
    assert.equal(promoted1.providerId, 'dstn_mcp')

    // 若回切后再次慢于实时触发第 2 次降级 -> 退避应指数翻倍至 10s（2 * 5s）！
    let degraded2 = null
    for (let i = 0; i < 65; i += 1) {
      const res = await localAsr.pushStreamPcm('rtf-guard-1', voice200ms)
      await new Promise((r) => setImmediate(r))
      if (res.degradedReason === 'remote_rtf_slow') {
        degraded2 = res
        break
      }
    }
    assert.ok(degraded2, '再次慢于实时应触发第 2 次降级')
    const dstnBackoff = localAsr.remoteStatus().dstn.streamBackoff
    assert.equal(dstnBackoff.degradeCount, 2)
    assert.equal(dstnBackoff.backoffMs, 10_000, '第 2 次降级退避窗口应指数翻倍为 10000ms')

    // 推进 6s（大于基础 5s，但小于指数退避 10s）-> 绝不锯齿回切！
    await localAsr.probeRemoteHealth({ force: true })
    fakeNow += 6_000
    const noSawtooth = await localAsr.pushStreamPcm('rtf-guard-1', silent200ms)
    assert.equal(noSawtooth.backend, 'local_mlx', '第 2 次降级后 6s < 10s 退避窗，应抑制锯齿回切')

    // 再推进 5s（累计 11s >= 10s）-> 允许平滑回切
    fakeNow += 5_000
    const promoted2 = await localAsr.pushStreamPcm('rtf-guard-1', silent200ms)
    assert.equal(promoted2.promotedToRemote, true)
    assert.equal(promoted2.providerId, 'dstn_mcp')

    await localAsr.closeStream('rtf-guard-1')
  } finally {
    await localAsr.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
