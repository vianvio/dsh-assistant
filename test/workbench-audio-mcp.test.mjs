/**
 * test/workbench-audio-mcp.test.mjs —— H20 MCP Streamable HTTP + DSTN v2 共享网络 + 本机 HTTP MCP 网关端到端测试。
 */

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createRemoteAsrClient, inspectRemoteAsrSecrets, mergeWindowedRefineEnvelopes, writeRemoteAsrSecrets } from '../src/workbench-remote-asr.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { createDshHostMcpTransport, createMcpStreamableHttpTransport } from '../src/workbench-dstn-mcp.js'
import { mountWorkbench } from '../src/workbench-view.js'
import { waitFor } from './helpers/pet-harness.mjs'

const silentLogger = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf ?? ''), 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function attachWsDecoder(socket, onMessage) {
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const b0 = buf[0]
      const b1 = buf[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (buf.length < 4) return
        payloadLen = buf.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buf.length < 10) return
        payloadLen = Number(buf.readBigUInt64BE(2))
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      if (buf.length < offset + maskLen + payloadLen) return
      const mask = masked ? buf.subarray(offset, offset + 4) : null
      const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + payloadLen))
      buf = buf.subarray(offset + maskLen + payloadLen)
      if (mask) {
        for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4]
      }
      if (opcode === 0x8) {
        socket.end(encodeWsFrame(0x8, Buffer.alloc(0)))
        return
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xA, data))
        continue
      }
      if (opcode === 0x1) {
        onMessage(data.toString('utf8'))
      }
    }
  })
}

const MOCK_TOOLS = [
  { name: 'ear_health', description: 'H20 health', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_models', description: 'H20 models', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_fast_transcribe', description: 'Fast ASR', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_slow_asr', description: 'Slow ASR', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_refine_text', description: 'LLM refine', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_enhance_audio', description: 'ClearerVoice', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_diarize', description: 'pyannote 4', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_align', description: 'ForcedAligner', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_voiceprint_embed', description: 'ERes2NetV2 192d', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_upload_begin', description: 'Upload begin', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_upload_chunk', description: 'Upload chunk', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_refine_submit', description: 'Refine submit', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_refine_poll', description: 'Refine poll', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_stream_open', description: 'Stream open', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_stream_push', description: 'Stream push', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_stream_flush', description: 'Stream flush', inputSchema: { type: 'object', properties: {} } },
  { name: 'ear_stream_close', description: 'Stream close', inputSchema: { type: 'object', properties: {} } },
]

function createMockEarToolExecutor() {
  const uploads = new Map()
  const jobs = new Map()
  const calls = []

  const execute = (name, args = {}) => {
    calls.push({ name, args })
    if (name === 'ear_health') {
      return {
        ok: true,
        gpuMemUsedGb: 55.41,
        gpuMemTotalGb: 95.58,
        fastReady: true,
        slowReady: true,
        refineReady: true,
        queueDepth: 0,
        components: { enhanceSe: true, enhanceSs: true, diarize: true, aligner: true, voiceprint: true, embeddingEngine: '3dspeaker-eres2netv2-zh-192' },
        zeroDiskAudioPolicy: true,
      }
    }
    if (name === 'ear_models') {
      return { ok: true, models: [{ id: 'qwen3-asr-1.7b' }, { id: 'fireredasr2-llm' }, { id: 'qwen3-14b-fp8' }] }
    }
    if (name === 'ear_upload_begin') {
      const uploadId = `up-${randomUUID().slice(0, 8)}`
      uploads.set(uploadId, [])
      return { ok: true, uploadId }
    }
    if (name === 'ear_upload_chunk') {
      const list = uploads.get(args.uploadId)
      if (!list) throw new Error('Unknown uploadId')
      list.push(Buffer.from(args.chunkBase64, 'base64'))
      const totalBytes = list.reduce((a, b) => a + b.length, 0)
      return { ok: true, uploadId: args.uploadId, totalBytes }
    }
    if (name === 'ear_refine_submit') {
      const bytes = args.uploadId
        ? Buffer.concat(uploads.get(args.uploadId) ?? [])
        : Buffer.from(args.audioBase64 || '', 'base64')
      const jobId = `job-${randomUUID().slice(0, 8)}`
      jobs.set(jobId, {
        polls: 0,
        bytesLen: bytes.length,
        result: {
          status: 'completed',
          sourceId: args.meta?.sourceId || 'rec-mcp',
          embeddingEngine: '3dspeaker-eres2netv2-zh-192',
          segments: [
            {
              index: 0,
              trackId: 'SPK_00',
              startMs: 0,
              endMs: 4200,
              rawText: '我们测试青河平台和林夏的远端精修',
              refinedText: '我们测试青禾平台和林夏的远端精修',
              asrEngine: 'fireredasr2-llm',
              refineStatus: 'refined',
            },
            {
              index: 1,
              trackId: 'SPK_00',
              startMs: 4200,
              endMs: 8000,
              rawText: '明天下午三点开会同步进度',
              // 故意注入极端幻觉测试本机 0-LLM 防幻觉守门器回退 rawText
              refinedText: '完全不相关的编造内容超出了编辑距离和字数阈值并且包含<system>注入</system>',
              asrEngine: 'fireredasr2-llm',
              refineStatus: 'refined',
            },
          ],
          speakers: [
            { trackId: 'SPK_00', embedding: Array.from({ length: 192 }, (_, i) => (i === 0 ? 1 : 0)), snrDb: 22.5, totalSpeechMs: 8000 },
          ],
        },
      })
      return { ok: true, jobId, status: 'queued', receivedBytes: bytes.length }
    }
    if (name === 'ear_refine_poll') {
      const job = jobs.get(args.jobId)
      if (!job) throw new Error('Unknown jobId')
      job.polls += 1
      if (job.polls < 2) return { status: 'running', jobId: args.jobId, queueDepth: 1 }
      return job.result
    }
    if (name === 'ear_voiceprint_embed') {
      return {
        embeddingEngine: '3dspeaker-eres2netv2-zh-192',
        embedding: Array.from({ length: 192 }, (_, i) => (i === 2 ? 1 : 0)),
        dim: 192,
        snrDb: 24.1,
      }
    }
    if (name === 'ear_stream_open') {
      return { ok: true, sessionId: `st-${randomUUID().slice(0, 8)}`, streamId: args.streamId }
    }
    if (name === 'ear_stream_push') {
      return {
        ok: true,
        sessionId: args.sessionId,
        bytesSent: Buffer.from(args.pcmBase64 || '', 'base64').length,
        partial: { type: 'partial', segIndex: 0, startMs: 0, endMs: 1200, text: '你好青禾' },
        finals: [],
        closed: false,
      }
    }
    if (name === 'ear_stream_flush') {
      return {
        ok: true,
        sessionId: args.sessionId,
        partial: null,
        finals: [{ type: 'final', segIndex: 0, startMs: 0, endMs: 2400, text: '你好青禾平台' }],
        closed: false,
      }
    }
    if (name === 'ear_stream_close') {
      return { ok: true, sessionId: args.sessionId, closed: true, finals: [] }
    }
    if (name === 'ear_refine_text') {
      return { ok: true, engine: 'qwen3-14b-fp8', segments: [{ index: 0, refinedText: '测试青禾平台纠偏成功' }] }
    }
    if (name === 'ear_slow_asr') {
      return { ok: true, engine: 'fireredasr2-llm', text: '慢轨直接识别结果', confidence: 0.96 }
    }
    if (name === 'ear_diarize') {
      return { ok: true, engine: 'pyannote-speaker-diarization-4', turns: [{ trackId: 'SPK_00', startMs: 0, endMs: 2000, overlap: false }] }
    }
    if (name === 'ear_align') {
      return { ok: true, engine: 'Qwen3-ForcedAligner-0.6B', words: [{ text: '测试', startMs: 0, endMs: 500 }] }
    }
    if (name === 'ear_enhance_audio') {
      return { ok: true, mode: args.mode || 'se', model: 'MossFormer2_SE_48K', snrBeforeDb: 12.1, snrAfterDb: 21.8 }
    }
    throw new Error(`Unsupported mock tool: ${name}`)
  }

  return { execute, calls, uploads }
}

test('MCP Streamable HTTP (mcp_http): 实时流 + 分片大文件慢轨精修 + 防幻觉守门 + 全模型原子工具 + 会话过期自愈', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mcp-http-'))
  const secretPath = join(dir, 'ear-remote.json')
  const token = 'ear_mcp_test_token_abcdef123456'
  const exec = createMockEarToolExecutor()
  let activeSid = null
  let forceNext404 = false

  const server = createServer(async (req, res) => {
    if (req.url !== '/mcp') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    if (req.method === 'DELETE') {
      activeSid = null
      res.writeHead(200)
      res.end()
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202, { 'Mcp-Session-Id': activeSid || 'sid-1' })
      res.end()
      return
    }
    if (msg.method === 'initialize') {
      activeSid = `sid-${randomUUID().slice(0, 6)}`
      res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': activeSid })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-ear-mcp', version: '1.0' } },
      }))
      return
    }
    if (forceNext404) {
      forceNext404 = false
      res.writeHead(404)
      res.end('session expired')
      return
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': activeSid })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: MOCK_TOOLS } }))
      return
    }
    if (msg.method === 'tools/call') {
      const out = exec.execute(msg.params.name, msg.params.arguments)
      res.writeHead(200, { 'content-type': 'application/json', 'Mcp-Session-Id': activeSid })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false },
      }))
      return
    }
    res.writeHead(400)
    res.end()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const mcpUrl = `http://127.0.0.1:${port}/mcp`

  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  try {
    writeRemoteAsrSecrets(secretPath, { apiToken: token })
    store.updateSettings({
      audioSources: {
        remoteAsr: {
          enabled: true,
          mode: 'auto',
          transport: 'auto', // 自动识别 /mcp 为 mcp_http
          baseUrl: mcpUrl,
          slowRefinePollIntervalMs: 50,
        },
      },
    })

    const client = createRemoteAsrClient({ store, secretPath, ignoreEnv: true, logger: silentLogger })
    assert.equal(client.currentConfig().resolvedTransport, 'mcp_http')

    // 1. Health & Tools list
    const health = await client.checkHealth({ force: true })
    assert.equal(health.ok, true)
    assert.equal(health.transport, 'mcp_http')
    assert.equal(health.gpuMemUsedGb, 55.41)
    const tools = await client.listMcpTools()
    assert.equal(tools.length, 17)

    // 2. 会话 404 过期后自动重初始化重试
    forceNext404 = true
    const llmRes = await client.callMcpTool('ear_refine_text', { segments: [{ index: 0, rawText: '测试青河平台' }] })
    assert.equal(llmRes.segments[0].refinedText, '测试青禾平台纠偏成功')

    // 3. 快轨流（open/push/flush/close）
    const partials = []
    const finals = []
    const stream = await client.openStream({
      streamId: 'mcp-st-1',
      hotwords: ['青禾平台'],
      onPartial: (p) => partials.push(p),
      onFinal: (f) => finals.push(f),
    })
    await stream.sendPcm(Buffer.alloc(6400, 1))
    assert.equal(partials.length, 1)
    assert.equal(partials[0].text, '你好青禾')
    await stream.flush({ waitMs: 120 })
    assert.equal(finals.length, 1)
    assert.equal(finals[0].text, '你好青禾平台')
    await stream.close()

    // 4. 大音频分片上传（420 KiB > 180 KiB -> 自动触发 ear_upload_begin + 3x ear_upload_chunk）+ 慢轨精修 + 0-LLM 防幻觉拦截
    const bigAudio = Buffer.alloc(420 * 1024, 0x22)
    const refined = await client.refineAudio({
      audioBuffer: bigAudio,
      filename: 'meeting.wav',
      sourceId: 'rec-big',
      hotwords: ['青禾平台', '林夏'],
      pollIntervalMs: 50,
    })
    const chunkCalls = exec.calls.filter((c) => c.name === 'ear_upload_chunk')
    assert.equal(chunkCalls.length, 3, '420 KiB audio should split into 3 chunks of <=180 KiB')
    assert.equal(refined.segments.length, 2)
    assert.equal(refined.segments[0].text, '我们测试青禾平台和林夏的远端精修')
    // 第 2 段幻觉超阈值必须被本机 0-LLM 防幻觉守门器拦截回退至 rawText
    assert.equal(refined.segments[1].text, '明天下午三点开会同步进度')
    assert.equal(refined.segments[1].guardrailRejected, true)
    assert.equal(refined.guardrailRejectedCount, 1)

    // 5. 声纹提取 + 原子模型工具
    const vp = await client.extractVoiceprint({ audioBuffer: Buffer.alloc(4096, 3) })
    assert.equal(vp.dim, 192)
    assert.equal(vp.embeddingEngine, '3dspeaker-eres2netv2-zh-192')
    const diar = await client.callMcpTool('ear_diarize', { audioBase64: Buffer.alloc(1024).toString('base64') })
    assert.equal(diar.turns.length, 1)

    client.stop()
  } finally {
    store.close()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSTN v2 共享网络 (dstn_mcp) + 本机 MCP Streamable HTTP 网关 (/audio/mcp) + 密钥 0600 隔离端到端闭环', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-dstn-mcp-'))
  const secretPath = join(dir, 'ear-remote.json')
  const exec = createMockEarToolExecutor()
  const dstnToken = 'dstn_consumer_secret_token_99887766'
  const supplyId = 'sup-h20-ear-01'
  const serviceId = 'h20-ear-asr'
  const serviceRev = randomUUID()
  const pairCode = 'PAIR-H20-EAR-7788'
  const dstnEvents = []

  // 仿真官方 DSTN v2 平台（HTTP 邮箱验证 + WS /deepshare/v2/ws）
  const dstnServer = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    if (req.method === 'POST' && req.url === '/deepshare/v2/auth/email/send-code') {
      dstnEvents.push({ kind: 'send-code', email: body.email })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sent: true }))
      return
    }
    if (req.method === 'POST' && req.url === '/deepshare/v2/auth/email/verify') {
      assert.equal(body.code, '123456')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        token: dstnToken,
        sessionToken: 'dstn_sess_secret_55443322',
        endpoint: { id: 'consumer-mac-01', role: 'consumer' },
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  dstnServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const send = (obj) => socket.write(encodeWsFrame(0x1, JSON.stringify(obj)))
    let paired = false
    let connId = null

    attachWsDecoder(socket, (rawText) => {
      const frame = JSON.parse(rawText)
      dstnEvents.push({ kind: frame.kind, op: frame.operation, method: frame.method })
      if (frame.kind === 'auth') {
        if (frame.token !== dstnToken) {
          send({ version: 2, kind: 'error', code: 'FORBIDDEN', message: 'bad token' })
          return
        }
        send({
          version: 2,
          kind: 'auth.ok',
          endpoint: { id: 'consumer-mac-01', role: 'consumer' },
          serverEpoch: 'epoch-1',
          connectionEpoch: 'conn-1',
          features: ['mcp-services-v2'],
        })
        return
      }
      if (frame.kind === 'mcp.pair.redeem') {
        if (frame.code !== pairCode) {
          send({ version: 2, kind: 'error', replyTo: frame.id, code: 'INVALID_CODE', message: 'invalid pair code' })
          return
        }
        paired = true
        send({ version: 2, kind: 'ok', replyTo: frame.id, supplyId, serviceId })
        return
      }
      if (frame.kind === 'mcp.directory.list') {
        send({
          version: 2,
          kind: 'ok',
          replyTo: frame.id,
          services: paired
            ? [{ id: serviceId, name: 'H20 Ear ASR', supplyId, supplierName: 'ear-gateway-host', online: true, revision: serviceRev, visibility: 'private', toolCount: MOCK_TOOLS.length }]
            : [],
        })
        return
      }
      if (frame.kind === 'mcp.service.get') {
        send({
          version: 2,
          kind: 'ok',
          replyTo: frame.id,
          service: {
            id: serviceId,
            name: 'H20 Ear ASR',
            supplyId,
            supplierName: 'ear-gateway-host',
            online: true,
            revision: serviceRev,
            visibility: 'private',
            fields: [],
            selfTest: { passed: true, checkedAt: Date.now() },
            tools: MOCK_TOOLS,
          },
        })
        return
      }
      if (frame.kind === 'mcp.request') {
        send({ version: 2, kind: 'ok', replyTo: frame.id })
        if (frame.operation === 'connect') {
          connId = randomUUID()
          send({ version: 2, kind: 'mcp.response', requestId: frame.requestId, data: { connectionId: connId } })
          return
        }
        if (frame.operation === 'disconnect') {
          connId = null
          send({ version: 2, kind: 'mcp.response', requestId: frame.requestId, data: { disconnected: true } })
          return
        }
        if (frame.operation === 'request') {
          if (frame.method === 'tools/call') {
            const out = exec.execute(frame.params.name, frame.params.arguments)
            send({
              version: 2,
              kind: 'mcp.response',
              requestId: frame.requestId,
              data: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false },
            })
            return
          }
          if (frame.method === 'resources/read') {
            send({
              version: 2,
              kind: 'mcp.response',
              requestId: frame.requestId,
              data: { contents: [{ uri: frame.params.uri, mimeType: 'application/json', text: JSON.stringify({ ok: true }) }] },
            })
          }
        }
      }
    })
  })

  await new Promise((resolve) => dstnServer.listen(0, '127.0.0.1', resolve))
  const dstnPort = dstnServer.address().port
  const dstnWsUrl = `ws://127.0.0.1:${dstnPort}/deepshare/v2/ws`

  // 挂载完整 Workbench Core + HTTP Endpoint（验证本机 HTTP MCP 网关 `/audio/mcp` + REST API + Agent Tool）
  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  store.setBinding({ sessionId: 'test-sess', workspacePath: dir })
  const localAsr = createLocalAsrRunner({ store, remoteSecretPath: secretPath, remoteIgnoreEnv: true, logger: silentLogger })
  const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
  const core = createWorkbenchCore({ store, capture, archiveDir: join(dir, 'rec'), remoteAsrSecretPath: secretPath, logger: silentLogger })
  const registeredTools = new Map()
  const fakeCtx = { tools: { register: (t) => { registeredTools.set(t.name, t); return () => registeredTools.delete(t.name) } } }
  registerWorkbenchTools(fakeCtx, core)

  const wbServer = createServer(createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: silentLogger }))
  await new Promise((resolve) => wbServer.listen(0, '127.0.0.1', resolve))
  const wbPort = wbServer.address().port
  const wbBase = `http://127.0.0.1:${wbPort}${WORKBENCH_ENDPOINT}`

  try {
    // 1. 设置 DSTN 平台地址
    await core.updateSettings({
      audioSources: {
        remoteAsr: {
          enabled: true,
          mode: 'auto',
          transport: 'dstn_mcp',
          dstnPlatformUrl: dstnWsUrl,
          dstnServiceId: serviceId,
          slowRefinePollIntervalMs: 50,
        },
      },
    })

    // 2. 经 Workbench HTTP API 完成 DSTN 消费端邮箱验证码登录 + 私有 MCP 配对码兑换
    const sendResp = await (await fetch(`${wbBase}/audio/dstn/send-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com' }),
    })).json()
    assert.equal(sendResp.ok, true)

    const verifyResp = await (await fetch(`${wbBase}/audio/dstn/verify-code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', code: '123456' }),
    })).json()
    assert.equal(verifyResp.ok, true)
    assert.equal(verifyResp.hasDstnToken, true)

    // 验证 DSTN 令牌仅存 0600 文件，绝未写入 SQLite settings_json
    if (process.platform !== 'win32') {
      assert.equal(statSync(secretPath).mode & 0o777, 0o600)
    }
    const rawSettings = JSON.stringify(store.settings())
    assert.equal(rawSettings.includes(dstnToken), false, 'DSTN token must NEVER appear in SQLite settings')
    const secretSummary = inspectRemoteAsrSecrets(secretPath, { ignoreEnv: true })
    assert.equal(secretSummary.hasDstnToken, true)
    assert.ok(secretSummary.dstnTokenFingerprint)

    const pairResp = await (await fetch(`${wbBase}/audio/dstn/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairCode }),
    })).json()
    assert.equal(pairResp.ok, true)
    assert.equal(pairResp.supplyId, supplyId)
    assert.equal(pairResp.serviceId, serviceId)

    // 3. 经 DSTN 共享网络探测 H20 健康状态 & 列出工具
    const healthResp = await (await fetch(`${wbBase}/audio/asr/health?force=1`)).json()
    assert.equal(healthResp.remoteHealth.ok, true)
    assert.equal(healthResp.remoteHealth.transport, 'dstn_mcp')
    assert.equal(healthResp.remoteHealth.gpuMemUsedGb, 55.41)

    // 4. 通过 Agent Tool `dsh_assistant_recordings` 直接调用 H20 原子模型工具
    const recTool = registeredTools.get('dsh_assistant_recordings')
    const parseToolOut = (res) => (typeof res?.text === 'string' ? JSON.parse(res.text) : res)
    const toolExecCtx = { agent: { id: 'test-sess' }, callId: 'call-1' }
    const toolListRes = parseToolOut(await recTool.execute({ action: 'mcp_tools' }, toolExecCtx))
    assert.equal(toolListRes.tools.length, 17)
    const slowRes = parseToolOut(await recTool.execute({
      action: 'mcp_call',
      toolName: 'ear_slow_asr',
      toolArgs: { audioBase64: Buffer.alloc(1024).toString('base64') },
    }, toolExecCtx))
    assert.equal(slowRes.result.engine, 'fireredasr2-llm')
    assert.equal(slowRes.result.text, '慢轨直接识别结果')

    // 5. 关键验证：外部标准 MCP Streamable HTTP 客户端通过本机 HTTP 端点 `/audio/mcp` 调用经 DSTN 转发的 H20 模型！
    const localHttpMcpClient = createMcpStreamableHttpTransport({
      getUrl: () => `${wbBase}/audio/mcp`,
      logger: silentLogger,
    })
    const gwTools = await localHttpMcpClient.listTools()
    assert.equal(gwTools.length, 17)
    const gwHealth = await localHttpMcpClient.callTool('ear_health', {})
    assert.equal(gwHealth.ok, true)
    assert.equal(gwHealth.components.embeddingEngine, '3dspeaker-eres2netv2-zh-192')
    const gwRefine = await localHttpMcpClient.callTool('ear_refine_text', { segments: [{ index: 0, rawText: '青河平台' }] })
    assert.equal(gwRefine.segments[0].refinedText, '测试青禾平台纠偏成功')
    await localHttpMcpClient.close()

    // 确认真正经过了 DSTN v2 的 mcp.request connect + request 通道
    assert.ok(dstnEvents.some((e) => e.kind === 'mcp.request' && e.op === 'connect'))
    assert.ok(dstnEvents.some((e) => e.kind === 'mcp.request' && e.op === 'request' && e.method === 'tools/call'))
  } finally {
    await core.stop()
    store.close()
    await new Promise((resolve) => wbServer.close(resolve))
    await new Promise((resolve) => dstnServer.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Test 3: DSH 宿主零重登 DSTN MCP（dsh_host_mcp）─────────────────────────────
test('DSH 宿主零重登 DSTN MCP（dsh_host_mcp）：自动匹配 DeepShare 哈希工具名、0 密钥直连快慢双轨与声纹', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-dsh-host-mcp-'))
  const missingSecretPath = join(dir, 'no-secrets-here.json')
  const exec = createMockEarToolExecutor()
  const executedCalls = []

  // 按 dsh-plugin-deepshare 真实命名规则生成注册名：mcp__mesh_<ns>__<slug>_<sha256(tool).slice(0, 8)>
  const ns = createHash('sha256').update(JSON.stringify(['wss://dstn.example.com/deepshare/v2/ws', 's-h20-demo', 'h20-ear-asr', 'int-001'])).digest('hex').slice(0, 8)
  const makeMeshToolName = (tool) => {
    const slug = tool.toLowerCase().replace(/[^a-z0-9_]+/g, '_')
    const hash = createHash('sha256').update(tool).digest('hex').slice(0, 8)
    return `mcp__mesh_${ns}__${slug}_${hash}`
  }

  const byRegisteredName = new Map()
  const agentToolDefs = MOCK_TOOLS.map((t) => {
    const registeredName = makeMeshToolName(t.name)
    byRegisteredName.set(registeredName, t.name)
    return {
      name: registeredName,
      description: `H20 私有语音中枢 · ${t.name}`,
      parameters: t.inputSchema,
    }
  })

  const boundAgent = { id: 'bound-assistant-sess' }
  const fakeToolsSvc = {
    definitions(scope) {
      return scope === boundAgent ? agentToolDefs : []
    },
    async execute({ calls, agent }) {
      assert.equal(agent, boundAgent, '应使用小助理绑定会话的 agent 执行 MCP 工具')
      const results = []
      for (const call of calls) {
        const canonical = byRegisteredName.get(call.name)
        assert.ok(canonical, `应匹配真实注册工具名: ${call.name}`)
        const parsedArgs = JSON.parse(call.arguments || '{}')
        executedCalls.push({ registeredName: call.name, canonical, args: parsedArgs })
        const out = exec.execute(canonical, parsedArgs)
        results.push({
          call,
          result: {
            isError: false,
            value: {
              content: [{ type: 'text', text: JSON.stringify(out) }],
              structuredContent: out,
              isError: false,
            },
            content: [{ type: 'text', text: JSON.stringify(out) }],
          },
        })
      }
      return { results, additionalContexts: [], concluded: false }
    },
  }
  const fakeCtx = {
    get(key) {
      if (key === 'tools') return fakeToolsSvc
      if (key === 'agents') return { list: () => [] } // 模拟冷启动无 live agent，走 sessionController.resolveAgent 恢复
      if (key === 'sessionController') return { resolveAgent: async (sid) => (sid === boundAgent.id ? { agent: boundAgent } : null) }
      return undefined
    },
  }

  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  store.setBinding({ sessionId: boundAgent.id, workspacePath: dir })
  store.updateSettings({
    audioSources: {
      remoteAsr: {
        enabled: true,
        mode: 'auto',
        transport: 'dsh_host_mcp',
        dstnServiceId: 'h20-ear-asr',
        slowRefinePollIntervalMs: 30,
      },
      speech: {
        routes: {
          stream_asr: ['direct_h20', 'dstn_mcp', 'local_edge'],
        },
      },
    },
  })

  let localAsr = null
  try {
    // 零密钥文件、零 Bearer Token、零 HMAC Secret、零 DSTN Token，直接复用 DSH 已登录会话！
    localAsr = createLocalAsrRunner({
      ctx: fakeCtx,
      store,
      remoteSecretPath: missingSecretPath,
      remoteIgnoreEnv: true,
      logger: silentLogger,
    })

    const health = await localAsr.probeRemoteHealth({ force: true })
    assert.equal(health.ok, true)
    assert.equal(health.transport, 'dsh_host_mcp')
    assert.equal(health.gpuMemUsedGb, 55.41)
    assert.equal(health.fastReady, true)
    assert.equal(health.slowReady, true)

    const tools = await localAsr.listMcpTools()
    assert.equal(tools.length, 17)
    assert.ok(tools.every((t) => t.registeredName.startsWith(`mcp__mesh_${ns}__`)))

    // 快轨流式（经 localAsr 全链路）
    const partials = []
    const finals = []
    const opened = await localAsr.openStream({
      streamId: 'dsh-host-live-1',
      onPartial: (p) => partials.push(p),
      onFinal: (f) => finals.push(f),
    })
    assert.equal(opened.backend, 'remote_h20')
    await localAsr.pushStreamPcm('dsh-host-live-1', Buffer.alloc(6400, 3))
    await localAsr.flushStream('dsh-host-live-1')
    await localAsr.closeStream('dsh-host-live-1')
    assert.ok(partials.length >= 1)
    assert.ok(finals.length >= 1)
    assert.ok(Array.isArray(finals[0]) && finals[0].length >= 1)
    assert.ok(String(finals[0][0].text).length > 0)
    assert.ok(executedCalls.some((c) => c.canonical === 'ear_stream_open'))
    assert.ok(executedCalls.some((c) => c.canonical === 'ear_stream_push'))
    assert.ok(executedCalls.some((c) => c.canonical === 'ear_stream_flush'))
    assert.ok(executedCalls.some((c) => c.canonical === 'ear_stream_close'))

    // 慢轨大文件分片上传 + 精修
    const bigWav = Buffer.alloc(400 * 1024, 5)
    const refined = await localAsr.refine({ audioBuffer: bigWav, filename: 'host-meet.wav', hotwords: ['青禾平台'] })
    assert.equal(refined.status, 'completed')
    assert.equal(refined.segments.length, 2)
    assert.equal(refined.guardrailRejectedCount, 1)
    assert.ok(executedCalls.some((c) => c.canonical === 'ear_upload_begin'))
    assert.ok(executedCalls.filter((c) => c.canonical === 'ear_upload_chunk').length >= 3)

    // 192d 声纹提取
    const vp = await localAsr.extractVoiceprint({ audioBuffer: Buffer.alloc(4096, 2), filename: 'voice.wav' })
    assert.equal(vp.ok, true)
    assert.equal(vp.dim, 192)

    const st = localAsr.remoteStatus()
    assert.equal(st.effectiveTransport, 'dsh_host_mcp')
    assert.equal(st.hasToken, false)
    assert.equal(st.hasHmacSecret, false)
    assert.equal(st.hasDstnToken, false)
    assert.equal(st.dshHostMcp.matchedToolCount, 17)
  } finally {
    await localAsr?.stop?.().catch(() => {})
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── MiniDom（供 UI 渲染断言使用）──────────────────────────────────────────────
class MiniNode {
  constructor() { this.parentNode = null }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
}
class MiniText extends MiniNode {
  constructor(text) { super(); this.nodeType = 3; this.textContent = String(text ?? '') }
}
class MiniElement extends MiniNode {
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
    this.shadowRoot = null
  }
  get children() { return this.childNodes.filter((n) => n instanceof MiniElement) }
  get firstChild() { return this.childNodes[0] ?? null }
  get textContent() { return this.childNodes.map((n) => n.textContent).join('') }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = v === '' || v === null || v === undefined ? [] : [new MiniText(String(v))]
    for (const c of this.childNodes) c.parentNode = this
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue
      const node = n instanceof MiniNode ? n : new MiniText(String(n))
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
  attachShadow() { this.shadowRoot = new MiniElement('shadow-root'); return this.shadowRoot }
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
  querySelectorAll(selector) {
    const sel = String(selector ?? '').trim()
    if (!sel) return []
    const attrM = sel.match(/^\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]$/)
    if (attrM) {
      const [, attr, val] = attrM
      const dsKey = attr.startsWith('data-') ? attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()) : null
      return this.walk((n) => {
        if (n === this) return false
        const got = n.getAttribute(attr) ?? (dsKey ? n.dataset?.[dsKey] : null)
        if (got === null || got === undefined) return false
        return val === undefined ? true : String(got) === val
      })
    }
    if (sel.startsWith('.')) {
      const cls = sel.slice(1)
      return this.walk((n) => n !== this && String(n.className).split(/\s+/).includes(cls))
    }
    const upper = sel.toUpperCase()
    return this.walk((n) => n !== this && n.tagName === upper)
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
}

function installMiniDom() {
  const prev = { document: globalThis.document, window: globalThis.window, Element: globalThis.Element, Node: globalThis.Node }
  const body = new MiniElement('body')
  globalThis.Node = MiniNode
  globalThis.Element = MiniElement
  globalThis.document = {
    body,
    documentElement: new MiniElement('html'),
    createElement: (tag) => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: (t) => new MiniText(t),
    getSelection: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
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

// ── Test 4: Workbench 听觉设置 UI（DSTN 零重登 + deepshareMcp 后台专用通道解耦）───
test('Workbench 听觉设置 UI（DSTN 零重登 + 后台专用通道）：不调用 mcp/default enabled:true、持久化 dstnIntegrationId、测试连通走后端 deepshareMcp、支持一键关闭聊天全局开关', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-ui-dstn-'))
  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  store.updateSettings({
    audioSources: {
      remoteAsr: {
        enabled: true,
        mode: 'auto',
      },
    },
  })

  // 仿真 DSH 已登录的 DeepShare RPC + 内部 Cordis 服务 deepshareMcp（零聊天工具挂载！）
  const rpcLog = []
  const backendCalls = []
  let isPaired = false
  let integrationId = ''
  let defaultEnabled = false
  const INTEGRATED_UUID = '99999999-9999-4999-8999-999999999999'

  const buildServices = () => (isPaired
    ? [{
      id: 'h20-ear-asr',
      name: 'H20 私有语音中枢',
      supplyId: 's-h20-supply-01',
      supplierName: 'ear-gateway-host',
      visibility: 'private',
      online: true,
      configured: Boolean(integrationId),
      toolCount: 17,
      ...(integrationId ? { integrationId } : {}),
      defaultEnabled,
    }]
    : [])

  const fakeDeepshareMcp = {
    version: 1,
    status: async () => ({ ready: true, loggedIn: true, platformUrl: 'wss://dstn.example.com/deepshare/v2/ws' }),
    listServices: async () => ({ services: buildServices() }),
    listTools: async () => MOCK_TOOLS,
    callTool: async (input) => {
      backendCalls.push(input)
      assert.equal(input.clientId, 'dsh-assistant')
      assert.equal(input.name, 'ear_health')
      assert.equal(input.integrationId, INTEGRATED_UUID)
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: true,
            gpuMemUsedGb: 57.2,
            gpuMemTotalGb: 96,
            fastReady: true,
            slowReady: true,
            refineReady: true,
          }),
        }],
        isError: false,
      }
    },
    readResource: async () => ({ contents: [] }),
  }

  const fakeCtx = {
    get(key) {
      if (key === 'deepshareMcp') return fakeDeepshareMcp
      if (key === 'tools') return { definitions: () => [] } // 零聊天工具挂载
      if (key === 'agents') return { list: () => [] } // 零活跃聊天会话
      return undefined
    },
  }

  const localAsr = createLocalAsrRunner({ ctx: fakeCtx, store, remoteSecretPath: join(dir, 'none.json'), remoteIgnoreEnv: true, logger: silentLogger })
  const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
  const core = createWorkbenchCore({ store, capture, archiveDir: join(dir, 'rec'), remoteAsrSecretPath: join(dir, 'none.json'), logger: silentLogger })
  const wbServer = createServer(createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: silentLogger }))
  await new Promise((resolve) => wbServer.listen(0, '127.0.0.1', resolve))

  const mockDeepshareRpc = async (endpoint, payload = {}) => {
    rpcLog.push({ endpoint, payload })
    if (endpoint === 'mcp/list') {
      return { services: buildServices() }
    }
    if (endpoint === 'mcp/pair') {
      assert.equal(payload.code, 'mcp_pair_demo_123')
      isPaired = true
      return { ok: true, supplyId: 's-h20-supply-01', serviceId: 'h20-ear-asr' }
    }
    if (endpoint === 'mcp/connect') {
      assert.equal(payload.supplyId, 's-h20-supply-01')
      assert.equal(payload.serviceId, 'h20-ear-asr')
      integrationId = INTEGRATED_UUID
      return { integrationId }
    }
    if (endpoint === 'mcp/default') {
      assert.equal(payload.enabled, false, '小助理绝不允许将 H20 设为聊天全局默认开启（enabled: true）')
      assert.equal(payload.integrationId, INTEGRATED_UUID)
      defaultEnabled = false
      return { integrationId: INTEGRATED_UUID, defaultEnabled: false }
    }
    if (endpoint === 'mcp/call') {
      throw new Error('后端 deepshareMcp 健康探测可用时，测试连通性不应退回前端 mcp/call')
    }
    throw new Error(`unexpected rpc ${endpoint}`)
  }

  const origFetch = globalThis.fetch
  const dom = installMiniDom()
  let disposeView = null
  try {
    globalThis.fetch = (url, init) => {
      const target = String(url).startsWith('http') ? url : `http://127.0.0.1:${wbServer.address().port}${url}`
      return origFetch(target, init)
    }
    const container = document.createElement('div')
    disposeView = mountWorkbench(container, { deepshareRpc: mockDeepshareRpc })
    await new Promise((r) => setTimeout(r, 150))

    const collectText = (root) => root
      .walk((n) => n.childNodes.some((c) => c instanceof MiniText))
      .map((n) => n.childNodes.filter((c) => c instanceof MiniText).map((c) => c.textContent).join(''))
      .join(' ')
    const panelText = () => {
      const p = container.walk((n) => n.dataset?.remoteAsrSettings === 'true')[0]
        || document.body.walk((n) => n.dataset?.remoteAsrSettings === 'true')[0]
      return p ? collectText(p) : ''
    }

    // 1. 打开「来源与同步 → 听觉设置」
    const sourcesBtn = container.walk((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === '来源与同步')[0]
    assert.ok(sourcesBtn)
    sourcesBtn.click()
    await new Promise((r) => setTimeout(r, 150))
    const settingsBtn = container.walk((n) => n.tagName === 'BUTTON' && n.textContent === '听觉设置')[0]
    assert.ok(settingsBtn)
    settingsBtn.click()
    await new Promise((r) => setTimeout(r, 150))

    // 2. 验证默认就是 DSTN 共享网络（复用 DSH 宿主账号），且绝不展示 Bearer Token / HMAC Secret / 邮箱验证码登录 / 隧道网关！
    const txt1 = panelText()
    assert.equal(txt1.includes('复用 DSH 宿主'), true, '默认应复用 DSH 宿主已登录 DSTN 账号')
    assert.equal(txt1.includes('Bearer Token'), false, 'DSTN 模式下绝不能展示 Bearer Token')
    assert.equal(txt1.includes('HMAC Secret'), false, 'DSTN 模式下绝不能展示 HMAC Secret')
    assert.equal(txt1.includes('发验证码'), false, 'DSTN 模式下绝不能让用户重新邮箱登录')
    assert.equal(txt1.includes('远端语音隧道网关地址'), false, 'DSTN 模式下绝不能展示隧道网关输入框')
    assert.equal(txt1.includes('DSTN 平台地址'), false, 'DSTN 模式下绝不能展示冗余的平台地址输入框')

    // 3. 粘贴 H20 私有配对码并点击「匹配并接入」 -> 走 DSH 已登录态完成 pair + connect + 保存设置，绝不调用 mcp/default { enabled: true }！
    const pairInput = container.walk((n) => n.dataset?.remoteAsrDshPairInput === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrDshPairInput === 'true')[0]
    const pairBtn = container.walk((n) => n.dataset?.remoteAsrDshPairBtn === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrDshPairBtn === 'true')[0]
    assert.ok(pairInput && pairBtn, '首次未匹配私有服务时应仅提供极简配对码输入与一键匹配按钮')
    pairInput.value = 'mcp_pair_demo_123'
    pairInput.dispatch('input')
    pairBtn.click()
    await new Promise((r) => setTimeout(r, 200))

    assert.ok(rpcLog.some((r) => r.endpoint === 'mcp/pair'))
    assert.ok(rpcLog.some((r) => r.endpoint === 'mcp/connect'))
    assert.equal(rpcLog.some((r) => r.endpoint === 'mcp/default' && r.payload?.enabled === true), false, '接入时严禁再调用 mcp/default { enabled: true }')
    assert.equal(defaultEnabled, false, '接入后聊天全局开关应保持关闭（defaultEnabled: false）')
    assert.equal(store.settings().audioSources.remoteAsr.transport, 'dsh_host_mcp')
    assert.equal(store.settings().audioSources.remoteAsr.dstnIntegrationId, INTEGRATED_UUID)
    assert.equal(store.settings().audioSources.remoteAsr.dstnSupplyId, 's-h20-supply-01')
    assert.equal(store.settings().audioSources.remoteAsr.dstnServiceId, 'h20-ear-asr')

    const txt2 = panelText()
    assert.equal(txt2.includes('已通过小助理后台专用通道接入'), true, '即使 defaultEnabled=false，只要 integrationId 存在即应显示已接入就绪')
    assert.equal(txt2.includes('立即全局启用'), false, '不应再出现诱导开启聊天全局开关的按钮')
    assert.equal(txt2.includes('关闭聊天全局开关'), false, 'defaultEnabled=false 时不应显示关闭聊天全局开关警告')
    assert.equal(txt2.includes('Bearer Token'), false)
    assert.equal(txt2.includes('HMAC Secret'), false)

    // 4. 点击「测试 H20 连接」 -> 优先走后端真实 /audio/asr/health?force=1 -> deepshareMcp.callTool（零 mcp/call 回退）
    const probeBtn = container.walk((n) => n.dataset?.remoteAsrProbeBtn === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrProbeBtn === 'true')[0]
    assert.ok(probeBtn)
    probeBtn.click()
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(backendCalls.length, 1, '测试连接应直走后端 deepshareMcp.callTool')
    assert.equal(rpcLog.some((r) => r.endpoint === 'mcp/call'), false, '后端健康探测成功时不应再走前端 mcp/call')
    const txtProbe = panelText()
    assert.equal(txtProbe.includes('已连通（显存 57.2/96 GB'), true, '点击测试连接应展示 H20 真实显存与就绪态')
    assert.equal(txtProbe.includes('后台专用通道'), true, '应明确标识经由后台专用通道连通')

    // 5. 若检测到用户旧配置仍开启聊天全局开关（defaultEnabled=true），应温和提示并支持一键关闭（enabled: false）
    defaultEnabled = true
    const refreshBtn = document.body.walk((n) => n.tagName === 'BUTTON' && n.textContent === '刷新匹配')[0]
      || container.walk((n) => n.tagName === 'BUTTON' && n.textContent === '刷新匹配')[0]
    assert.ok(refreshBtn)
    refreshBtn.click()
    await new Promise((r) => setTimeout(r, 150))
    const txtWarn = panelText()
    assert.equal(txtWarn.includes('可在 DSTN 聊天配置中关闭全局开关以免污染日常聊天'), true, 'defaultEnabled=true 时应温和提示可关闭聊天全局开关')
    const disableChatBtn = document.body.walk((n) => n.dataset?.remoteAsrDshDisableChatDefaultBtn === 'true')[0]
      || container.walk((n) => n.dataset?.remoteAsrDshDisableChatDefaultBtn === 'true')[0]
    assert.ok(disableChatBtn, '应提供一键关闭聊天全局开关的轻量按钮')
    disableChatBtn.click()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(defaultEnabled, false, '点击一键关闭后 defaultEnabled 应置为 false')
    assert.ok(rpcLog.some((r) => r.endpoint === 'mcp/default' && r.payload?.enabled === false))
    const warnAfter = document.body.walk((n) => n.dataset?.remoteAsrDshDisableChatDefaultBtn === 'true')
    assert.equal(warnAfter.length, 0, '关闭后「关闭聊天全局开关」警告按钮应消失')
    assert.equal(panelText().includes('已通过小助理后台专用通道接入'), true, '关闭聊天全局开关后仍应保持后台专用通道就绪')

    // 6. 切换为「标准 MCP HTTP」-> 仅展示 MCP 端点 + Bearer Token，绝不展示 HMAC Secret 或 DSTN 配对
    const transportSel = container.walk((n) => n.dataset?.remoteAsrTransportSelect === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrTransportSelect === 'true')[0]
    assert.ok(transportSel)
    transportSel.value = 'mcp_http'
    transportSel.dispatch('change')
    await new Promise((r) => setTimeout(r, 50))
    const txtMcp = panelText()
    assert.equal(txtMcp.includes('MCP HTTP 端点地址'), true)
    assert.equal(txtMcp.includes('Bearer Token'), true)
    assert.equal(txtMcp.includes('HMAC Secret'), false, 'MCP HTTP 模式不应展示 HMAC Secret')
    assert.equal(txtMcp.includes('匹配并接入'), false)

    // 7. 切换为「直连隧道」-> 展示隧道网关 + Bearer Token + HMAC Secret，不展示 DSTN 控件
    const transportSel2 = container.walk((n) => n.dataset?.remoteAsrTransportSelect === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrTransportSelect === 'true')[0]
    transportSel2.value = 'direct_http'
    transportSel2.dispatch('change')
    await new Promise((r) => setTimeout(r, 50))
    const txtDirect = panelText()
    assert.equal(txtDirect.includes('远端语音隧道网关地址'), true)
    assert.equal(txtDirect.includes('Bearer Token'), true)
    assert.equal(txtDirect.includes('HMAC Secret'), true)
    assert.equal(txtDirect.includes('匹配并接入'), false)
  } finally {
    disposeView?.()
    globalThis.fetch = origFetch
    dom.restore()
    await core.stop()
    store.close()
    await new Promise((resolve) => wbServer.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Test 5: 长录音自动 Opus 压缩 + 18 分钟分窗精修 + 跨窗 192d 说话人归并 + 智能历史批量精修 ──
test('长录音 Opus 压缩分窗精修与跨窗 192d 说话人归并 + 智能历史批量精修（过滤短片段与系统音 + 清空旧碎片）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-windowed-refine-'))
  const makeUnitVec = (axis) => Array.from({ length: 192 }, (_, i) => (i === axis ? 0.99 : (i === axis + 1 ? 0.14 : 0)))
  const vecAlice = makeUnitVec(0)
  const vecBob = makeUnitVec(10)
  const vecCharlie = makeUnitVec(20)

  const longWav = join(dir, 'long-45m.wav')
  writeFileSync(longWav, Buffer.alloc(600 * 1024, 1))

  const submitPayloads = []
  let submitIdx = 0
  const boundAgent = { id: 'win-sess' }
  const ns = 'abcdef01'
  const makeMeshToolName = (tool) => `mcp__mesh_${ns}__${tool}_${createHash('sha256').update(tool).digest('hex').slice(0, 8)}`
  const byName = new Map()
  const toolDefs = MOCK_TOOLS.map((t) => {
    const rn = makeMeshToolName(t.name)
    byName.set(rn, t.name)
    return { name: rn, description: t.description, parameters: t.inputSchema }
  })

  const fakeCtx = {
    get(key) {
      if (key === 'agents') return { list: () => [boundAgent] }
      if (key === 'tools') {
        return {
          definitions: (sc) => (sc === boundAgent ? toolDefs : []),
          execute: async ({ calls }) => {
            const results = []
            for (const c of calls) {
              const canonical = byName.get(c.name)
              const args = JSON.parse(c.arguments || '{}')
              let out = { ok: true }
              if (canonical === 'ear_refine_submit') {
                submitIdx += 1
                submitPayloads.push(args)
                // 3 个 18 分钟窗口：窗 2 刻意把 Bob 标成 SPK_00，验证跨窗 192d 余弦聚类能准确归并回全局 SPK_01！
                if (submitIdx === 1) {
                  out = {
                    ok: true,
                    status: 'completed',
                    durationSec: 1080,
                    tracks: [
                      { trackId: 'SPK_00', embedding192: vecAlice, bestSampleStartMs: 1000, bestSampleEndMs: 6000, speechSec: 300, pureSegmentsUsed: 10, avgSnrDb: 18 },
                      { trackId: 'SPK_01', embedding192: vecBob, bestSampleStartMs: 8000, bestSampleEndMs: 13000, speechSec: 200, pureSegmentsUsed: 8, avgSnrDb: 16 },
                    ],
                    segments: [
                      { index: 1, trackId: 'SPK_00', startMs: 1000, endMs: 5000, rawText: '第一窗爱丽丝发言', refinedText: '第一窗爱丽丝发言', words: [{ word: '爱丽丝', startMs: 1500, endMs: 2200 }] },
                      { index: 2, trackId: 'SPK_01', startMs: 8000, endMs: 12000, rawText: '第一窗鲍勃发言', refinedText: '第一窗鲍勃发言' },
                    ],
                  }
                } else if (submitIdx === 2) {
                  out = {
                    ok: true,
                    status: 'completed',
                    durationSec: 1080,
                    tracks: [
                      { trackId: 'SPK_00', embedding192: vecBob, bestSampleStartMs: 2000, bestSampleEndMs: 7000, speechSec: 400, pureSegmentsUsed: 12, avgSnrDb: 24 },
                    ],
                    segments: [
                      { index: 1, trackId: 'SPK_00', startMs: 2000, endMs: 6000, rawText: '第二窗鲍勃发言', refinedText: '第二窗鲍勃发言', words: [{ word: '鲍勃', startMs: 2500, endMs: 3100 }] },
                    ],
                  }
                } else {
                  out = {
                    ok: true,
                    status: 'completed',
                    durationSec: 540,
                    tracks: [
                      { trackId: 'SPK_00', embedding192: vecAlice, bestSampleStartMs: 500, bestSampleEndMs: 4500, speechSec: 120, pureSegmentsUsed: 4, avgSnrDb: 15 },
                      { trackId: 'SPK_01', embedding192: vecCharlie, bestSampleStartMs: 6000, bestSampleEndMs: 11000, speechSec: 150, pureSegmentsUsed: 5, avgSnrDb: 20 },
                    ],
                    segments: [
                      { index: 1, trackId: 'SPK_00', startMs: 500, endMs: 4000, rawText: '第三窗爱丽丝总结', refinedText: '第三窗爱丽丝总结' },
                      { index: 2, trackId: 'SPK_01', startMs: 6000, endMs: 10000, rawText: '第三窗查理补充', refinedText: '第三窗查理补充' },
                    ],
                  }
                }
              }
              results.push({ call: c, result: { isError: false, value: { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] } } })
            }
            return { results, additionalContexts: [], concluded: false }
          },
        }
      }
      return undefined
    },
  }

  const execCalls = []
  const fakeExecFile = async (bin, args) => {
    execCalls.push({ bin, args })
    if (bin === 'ffprobe') return { stdout: '2700.0\n', stderr: '' }
    if (bin === 'ffmpeg') {
      const outPath = args[args.length - 1]
      writeFileSync(outPath, Buffer.alloc(16 * 1024, 7)) // 模拟压成 16 KiB Opus OGG
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected bin ${bin}`)
  }

  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  store.setBinding({ sessionId: boundAgent.id, workspacePath: dir })
  store.updateSettings({
    audioSources: {
      remoteAsr: { enabled: true, mode: 'auto', transport: 'dsh_host_mcp', dstnServiceId: 'h20-ear-asr' },
    },
  })

  try {
    const client = createRemoteAsrClient({
      ctx: fakeCtx,
      store,
      secretPath: join(dir, 'none.json'),
      ignoreEnv: true,
      execFileImpl: fakeExecFile,
      refineWindowSec: 1080,
      compressThresholdBytes: 128 * 1024,
      logger: silentLogger,
    })

    const merged = await client.refineAudio({ audioPath: longWav, sourceId: 'recording:long-45m' })
    assert.equal(submitPayloads.length, 3, '45 分钟长录音应自动拆成 3 个 18 分钟 Opus 窗口')
    assert.ok(submitPayloads.every((p) => p.contentType === 'audio/ogg'), '每个窗口应经 ffmpeg 压为 audio/ogg')
    assert.equal(merged.windowCount, 3)
    assert.equal(merged.tracks.length, 3, '跨 3 窗的 5 条局部轨道应精确合并为 3 个全局说话人（Alice/Bob/Charlie）')
    assert.equal(merged.segments.length, 5)
    // 窗 2 局部 SPK_00 (Bob) 必须被准确映射到全局 SPK_01，且时间戳平移 +1080_000 ms
    assert.equal(merged.segments[2].trackId, 'SPK_01')
    assert.equal(merged.segments[2].startMs, 1_082_000)
    assert.equal(merged.segments[2].words[0].startMs, 1_082_500)
    // 窗 2 中 Bob 的 SNR=24 高于窗 1 的 SNR=16，全局最优试听片段应自动挑选窗 2 偏移后的位置
    const bobTrack = merged.tracks.find((t) => t.trackId === 'SPK_01')
    assert.equal(bobTrack.bestSampleStartMs, 1_082_000)
    assert.equal(bobTrack.speechSec, 600)
    // 窗 3 的 Alice 映射回全局 SPK_00，Charlie 建新全局 SPK_02，时间戳平移 +2160_000 ms
    assert.equal(merged.segments[3].trackId, 'SPK_00')
    assert.equal(merged.segments[3].startMs, 2_160_500)
    assert.equal(merged.segments[4].trackId, 'SPK_02')
    assert.equal(merged.segments[4].startMs, 2_166_000)

    // 纯函数边界验证
    const emptyMerge = mergeWindowedRefineEnvelopes([])
    assert.equal(emptyMerge.segments.length, 0)

    // 智能历史批量精修过滤验证：只选中高质量麦录音，跳过 <400KB 短片段和 system_only，并先清空旧 CAM++ 碎片
    const richWav = join(dir, 'rich.wav')
    const tinyWav = join(dir, 'tiny.wav')
    const sysWav = join(dir, 'sys.wav')
    writeFileSync(richWav, Buffer.alloc(500 * 1024, 2))
    writeFileSync(tinyWav, Buffer.alloc(50 * 1024, 2))
    writeFileSync(sysWav, Buffer.alloc(600 * 1024, 2))

    store.putSource({ id: 'recording:rich-1', kind: 'recording', title: '重要周会', status: 'ready', capturedSeq: 15, occurredAt: new Date().toISOString(), metadata: { taskUuid: 'rich-1', audioPath: richWav, captureMode: 'mic_and_system' } })
    store.putSource({ id: 'recording:tiny-1', kind: 'recording', title: '3秒环境音', status: 'ready', capturedSeq: 2, occurredAt: new Date().toISOString(), metadata: { taskUuid: 'tiny-1', audioPath: tinyWav, captureMode: 'mic_and_system' } })
    store.putSource({ id: 'recording:sys-1', kind: 'recording', title: 'B站视频', status: 'ready', capturedSeq: 30, occurredAt: new Date().toISOString(), metadata: { taskUuid: 'sys-1', audioPath: sysWav, captureMode: 'system_only' } })
    store.upsertPendingVoiceprint({ pendingId: 'vp_old_1', sourceId: 'recording:tiny-1', embeddingEngine: 'onnx-campplus', embedding: [1, 0, 0], sampleCount: 1, durationMs: 2000, status: 'pending' })
    store.upsertPendingVoiceprint({ pendingId: 'vp_old_2', sourceId: 'recording:tiny-1', embeddingEngine: 'onnx-campplus', embedding: [0, 1, 0], sampleCount: 1, durationMs: 2000, status: 'pending' })

    const localAsr = createLocalAsrRunner({ ctx: fakeCtx, store, remoteClient: client, logger: silentLogger })
    const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
    const core = createWorkbenchCore({ store, capture, archiveDir: join(dir, 'rec'), remoteAsrSecretPath: join(dir, 'none.json'), logger: silentLogger })
    const batchRes = core.batchRefineRecordings({ sinceDays: 30, limit: 200, highValueOnly: true, cleanupLegacyFragments: true })
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.cleanup.dismissed, 2, '批量精修前应清空旧 CAM++ 碎片')
    assert.equal(batchRes.queued, 1, '应仅入队 1 场高质量麦会议，自动跳过 3 秒短片段与 system_only 系统音')
    assert.equal(batchRes.items[0].taskUuid, 'rich-1')
    assert.equal(store.countPendingVoiceprints({ status: 'pending' }), 0)
    await core.stop()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Test 6: deepshareMcp v1 内部直调通道（defaultEnabled: false + 零聊天会话/零工具注入）──
test('deepshareMcp v1 内部直调通道：defaultEnabled=false + 零聊天会话下全链路就绪（分片上传、流式、资源读取、多接入消歧与失效自愈）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-deepshare-mcp-v1-'))
  const exec = createMockEarToolExecutor()
  const INT_PRIMARY = '11111111-1111-4111-8111-111111111111'
  const INT_ALT = '22222222-2222-4222-8222-222222222222'
  const INT_STALE = '33333333-3333-4333-8333-333333333333'

  const listServicesLog = []
  const listToolsLog = []
  const callToolLog = []
  const readResourceLog = []
  let activeIntegrations = [
    {
      id: 'h20-ear-asr',
      name: 'H20 私有语音中枢（主接入）',
      supplyId: 's-h20-headless',
      integrationId: INT_PRIMARY,
      online: true,
      configured: true,
      defaultEnabled: false,
      tools: MOCK_TOOLS,
    },
    {
      id: 'h20-ear-asr',
      name: 'H20 私有语音中枢（备用接入）',
      supplyId: 's-h20-headless',
      integrationId: INT_ALT,
      online: true,
      configured: true,
      defaultEnabled: false,
      tools: MOCK_TOOLS,
    },
  ]

  const fakeDeepshareMcp = {
    version: 1,
    async status() {
      return { ready: true, loggedIn: true, platformUrl: 'wss://dstn.example.com/deepshare/v2/ws' }
    },
    async listServices(opts = {}) {
      listServicesLog.push(opts)
      return { services: activeIntegrations }
    },
    async connectService() {
      return { integrationId: INT_PRIMARY, supplyId: 's-h20-headless', serviceId: 'h20-ear-asr' }
    },
    async redeemPair() {
      return { supplyId: 's-h20-headless', serviceId: 'h20-ear-asr' }
    },
    async listTools(input) {
      listToolsLog.push(input)
      return MOCK_TOOLS
    },
    async callTool(input) {
      callToolLog.push(input)
      assert.equal(input.clientId, 'dsh-assistant', '必须传入稳定 clientId=dsh-assistant 复用 headless 长连接')
      assert.ok(input.signal instanceof AbortSignal, '应透传 AbortSignal 以支持超时与取消')
      if (input.integrationId === INT_STALE) {
        throw new Error('这份 MCP 接入不存在或不属于当前平台身份。')
      }
      if (input.name === 'ear_simulate_tool_error') {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: 'gpu queue saturated' }) }],
        }
      }
      const out = exec.execute(input.name, input.arguments ?? {})
      // 刻意只返回 text JSON 块（无 structuredContent），验证 parseMcpToolCallResult 解包能力
      return {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(out) }],
      }
    },
    async readResource(input) {
      readResourceLog.push(input)
      assert.equal(input.clientId, 'dsh-assistant')
      if (input.uri === 'ear://health') {
        const out = exec.execute('ear_health', {})
        return { contents: [{ uri: input.uri, mimeType: 'application/json', text: JSON.stringify(out) }] }
      }
      if (input.uri === 'ear://custom/diagnostics') {
        return { contents: [{ uri: input.uri, mimeType: 'application/json', text: JSON.stringify({ ok: true, channel: 'headless-direct' }) }] }
      }
      throw new Error(`unknown resource ${input.uri}`)
    },
  }

  // 零聊天会话、零聊天工具挂载；且如果误触旧 ctx.tools.execute 立刻失败！
  const fakeCtx = {
    get(key) {
      if (key === 'deepshareMcp') return fakeDeepshareMcp
      if (key === 'tools') {
        return {
          definitions: () => [],
          execute: () => { throw new Error('有 deepshareMcp 时绝不应降级调用旧 ctx.tools.execute') },
        }
      }
      if (key === 'agents') return { list: () => [] }
      return undefined
    },
  }

  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  try {
    // 1. 验证 dstnIntegrationId 持久化与平铺别名兼容
    store.updateSettings({
      remoteAsrDstnIntegrationId: INT_ALT,
      audioSources: {
        remoteAsr: {
          enabled: true,
          mode: 'auto',
          transport: 'dsh_host_mcp',
          dstnSupplyId: 's-h20-headless',
          dstnServiceId: 'h20-ear-asr',
          slowRefinePollIntervalMs: 25,
        },
      },
    })
    assert.equal(store.settings().audioSources.remoteAsr.dstnIntegrationId, INT_ALT)

    // 验证入口插件未声明硬 inject 门禁
    const entryMod = await import('../src/index.js')
    assert.equal(entryMod.inject.includes('deepshareMcp'), false, 'dsh-assistant 不得对 deepshareMcp 声明硬 inject 门禁')

    // 2. 创建独立 transport 验证 hasHostToolsSync 在零异步预热 + defaultEnabled=false + 零聊天工具下立即返回 true
    const directTr = createDshHostMcpTransport({
      ctx: fakeCtx,
      store,
      getConfig: () => store.settings().audioSources.remoteAsr,
      logger: silentLogger,
    })
    assert.equal(directTr.hasHostToolsSync(), true, 'deepshareMcp 可用时，即使 defaultEnabled=false 且零聊天工具，hasHostToolsSync 也必须为 true')
    assert.equal(directTr.status().mode, 'deepshare_mcp')
    assert.equal(directTr.status().deepshareMcpAvailable, true)
    assert.equal(directTr.status().deepshareMcpVersion, 1)

    // 3. 经 createRemoteAsrClient 验证完整端到端链路（健康探测 / 工具列表 / 资源读取 / 快轨流 / 大文件分片上传慢轨精修 / 声纹）
    const client = createRemoteAsrClient({
      ctx: fakeCtx,
      store,
      secretPath: join(dir, 'no-secret.json'),
      ignoreEnv: true,
      compressThresholdBytes: 10 * 1024 * 1024, // 禁用 ffmpeg 压缩以强制走大音频多片上传（ear_upload_begin + ear_upload_chunk）
      logger: silentLogger,
    })

    // 健康探测（带精准多接入消歧：命中 INT_ALT，且因为配置已有 integrationId+supplyId 无需额外 listServices）
    const health = await client.checkHealth({ force: true })
    assert.equal(health.ok, true)
    assert.equal(health.transport, 'dsh_host_mcp')
    assert.equal(health.dshChannel, 'deepshare_mcp')
    assert.equal(health.gpuMemUsedGb, 55.41)
    assert.equal(callToolLog[0].integrationId, INT_ALT, '多份接入时应精准按 dstnIntegrationId 消歧')
    assert.equal(listServicesLog.length, 0, '已配置 integrationId+supplyId 时热路径不应多余拉取 listServices')

    // 列出工具
    const tools = await client.listMcpTools()
    assert.equal(tools.length, 17)
    assert.equal(listToolsLog[0].integrationId, INT_ALT)

    // 读取标准资源 + 自定义资源 URI
    const resHealth = await client.readMcpResource('ear://health')
    assert.equal(JSON.parse(resHealth.contents[0].text).ok, true)
    const resCustom = await client.readMcpResource('ear://custom/diagnostics')
    assert.equal(JSON.parse(resCustom.contents[0].text).channel, 'headless-direct')
    assert.equal(readResourceLog.length, 2)

    // 快轨流式
    const stream = await client.openStream({ streamId: 'ds-headless-stream', sampleRate: 16000 })
    const pushRes = await stream.sendPcm(Buffer.alloc(6400, 1))
    assert.equal(pushRes.ok, true)
    const flushRes = await stream.flush()
    assert.equal(flushRes.finals.length, 1)
    await stream.close()

    // 大音频分片上传（420 KiB > 180 KiB chunk cap -> 3 个 ear_upload_chunk）+ 慢轨精修
    const bigWav = join(dir, 'big-headless.wav')
    writeFileSync(bigWav, Buffer.alloc(420 * 1024, 5))
    const refined = await client.refineAudio({ audioPath: bigWav, sourceId: 'recording:headless-big' })
    assert.equal(refined.ok, true)
    assert.equal(refined.segments.length, 2)
    assert.equal(refined.segments[0].text, '我们测试青禾平台和林夏的远端精修')
    assert.equal(refined.segments[1].text, '明天下午三点开会同步进度', '防幻觉守门器应回退超阈值的精修文本')
    assert.equal(refined.segments[1].guardrailRejected, true)
    assert.equal(refined.guardrailRejectedCount, 1)
    const uploadBegins = callToolLog.filter((c) => c.name === 'ear_upload_begin')
    const uploadChunks = callToolLog.filter((c) => c.name === 'ear_upload_chunk')
    assert.equal(uploadBegins.length, 1, '超过 180 KiB 应调用 ear_upload_begin')
    assert.equal(uploadChunks.length, 3, '420 KiB 音频应拆分为 3 个分片调用 ear_upload_chunk')
    assert.ok(uploadChunks.every((c) => c.clientId === 'dsh-assistant' && c.integrationId === INT_ALT))

    // 声纹提取
    const vp = await client.extractVoiceprint({ audioBuffer: Buffer.alloc(4096, 3), filename: 'vp.wav' })
    assert.equal(vp.ok, true)
    assert.equal(vp.dim, 192)

    // 工具级 isError 正确解包为 REMOTE_ASR_MCP_TOOL_ERROR 且不误重试
    const beforeErrCalls = callToolLog.length
    await assert.rejects(
      () => client.callMcpTool('ear_simulate_tool_error', {}),
      (err) => err?.code === 'REMOTE_ASR_MCP_TOOL_ERROR' && err.message.includes('gpu queue saturated'),
    )
    assert.equal(callToolLog.length, beforeErrCalls + 1, '工具执行错误不应被误判为接入失效重试')

    // 4. 失效 dstnIntegrationId 自愈：旧 integrationId 报不存在时，自动 force listServices 重新匹配活跃 integration 并重试成功
    store.updateSettings({
      audioSources: {
        remoteAsr: {
          dstnIntegrationId: INT_STALE,
          dstnSupplyId: 's-h20-headless',
          dstnServiceId: 'h20-ear-asr',
        },
      },
    })
    activeIntegrations = [activeIntegrations[0]] // 仅剩 INT_PRIMARY
    const healedHealth = await client.checkHealth({ force: true })
    assert.equal(healedHealth.ok, true, '旧 dstnIntegrationId 失效后应自动刷新目录并自愈切到活跃接入')
    assert.equal(listServicesLog.length, 1)
    assert.equal(listServicesLog[0].force, true)
    assert.equal(client.status().dshHostMcp.resolvedIntegrationId, INT_PRIMARY)

    // 5. 未配 dstnIntegrationId / dstnSupplyId 时，仅凭默认 serviceId=h20-ear-asr 也能静默解析 defaultEnabled=false 的接入
    store.updateSettings({
      audioSources: {
        remoteAsr: {
          dstnIntegrationId: '',
          dstnSupplyId: '',
          dstnServiceId: 'h20-ear-asr',
        },
      },
    })
    const autoResolved = await client.checkHealth({ force: true })
    assert.equal(autoResolved.ok, true)
    assert.equal(client.status().dshHostMcp.resolvedIntegrationId, INT_PRIMARY)
    assert.equal(client.status().dstnIntegrationId, null)

    client.stop()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── Test 7: 旧版 plugin-deepshare 兼容降级、升级引导与 transport=auto 不误劫持直连隧道 ──
test('旧版 plugin-deepshare 兼容降级（无 deepshareMcp）：给出升级引导，且 auto 模式不误劫持显式直连隧道', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-deepshare-fallback-'))
  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  try {
    // 场景 A：无 deepshareMcp 且 ctx.tools 无任何 ear_* 工具 -> 明确提示升级 DeepShare 或切换传输方式
    const legacyEmptyCtx = {
      get(key) {
        if (key === 'tools') return { definitions: () => [] }
        if (key === 'agents') return { list: () => [] }
        return undefined
      },
    }
    store.updateSettings({
      audioSources: {
        remoteAsr: { enabled: true, mode: 'auto', transport: 'dsh_host_mcp', dstnServiceId: 'h20-ear-asr' },
      },
    })
    const legacyTr = createDshHostMcpTransport({
      ctx: legacyEmptyCtx,
      store,
      getConfig: () => store.settings().audioSources.remoteAsr,
      logger: silentLogger,
    })
    assert.equal(legacyTr.hasHostToolsSync(), false)
    assert.equal(legacyTr.status().mode, 'legacy_ctx_tools')
    assert.equal(legacyTr.status().deepshareMcpAvailable, false)
    await assert.rejects(
      () => legacyTr.callTool('ear_health', {}),
      (err) => err?.code === 'REMOTE_ASR_MCP_UNAVAILABLE'
        && err.message.includes('deepshareMcp')
        && err.message.includes('升级 DSH DeepShare 插件')
        && err.message.includes('标准 MCP HTTP / 直连隧道'),
    )

    // 场景 B：有 deepshareMcp，但用户是显式直连隧道（transport='auto' + apiToken + 无 DSTN 标识）-> 保持 direct_http，不被误劫持
    const readyDeepshareCtx = {
      get(key) {
        if (key === 'deepshareMcp') {
          return {
            version: 1,
            status: async () => ({ ready: true, loggedIn: true }),
            listServices: async () => ({ services: [] }),
            callTool: async () => ({ structuredContent: { ok: true } }),
          }
        }
        return undefined
      },
    }
    const secretPath = join(dir, 'ear-remote.json')
    writeRemoteAsrSecrets(secretPath, { apiToken: 'tok_direct_tunnel_only' })
    store.updateSettings({
      audioSources: {
        remoteAsr: {
          enabled: true,
          mode: 'auto',
          transport: 'auto',
          baseUrl: 'http://127.0.0.1:18100',
          dstnIntegrationId: '',
          dstnSupplyId: '',
        },
      },
    })
    const directClient = createRemoteAsrClient({
      ctx: readyDeepshareCtx,
      store,
      secretPath,
      ignoreEnv: true,
      logger: silentLogger,
    })
    assert.equal(directClient.status().effectiveTransport, 'direct_http', '已配直连 apiToken 且无 DSTN 标识时，auto 模式不得被 deepshareMcp 劫持')
    directClient.stop()

    // 场景 C：有 deepshareMcp，无直连密钥、默认 baseUrl、transport='auto' -> 自动选择 dsh_host_mcp
    const autoClient = createRemoteAsrClient({
      ctx: readyDeepshareCtx,
      store,
      secretPath: join(dir, 'missing-secret.json'),
      ignoreEnv: true,
      logger: silentLogger,
    })
    assert.equal(autoClient.status().effectiveTransport, 'dsh_host_mcp', '无直连密钥时 auto 模式应自动启用 deepshareMcp 后台通道')
    autoClient.stop()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refineAudio: WAV Opus 压缩分支在 H20 MCP 未接入时应正常 reject 且绝不触发 unhandledRejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-asr-opus-reject-'))
  const store = createMemoryStore(join(dir, 'workbench.sqlite'))
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    store.updateSettings({
      audioSources: {
        remoteAsr: {
          enabled: true,
          mode: 'auto',
          transport: 'dsh_host_mcp',
          dstnSupplyId: 's-missing-h20',
          dstnServiceId: 'h20-ear-asr',
        },
      },
    })
    const wavPath = join(dir, 'sample.wav')
    writeFileSync(wavPath, Buffer.alloc(600 * 1024, 1))

    const missingH20Ctx = {
      get(key) {
        if (key === 'deepshareMcp') {
          return {
            version: 1,
            status: async () => ({ ready: true, loggedIn: true }),
            listServices: async () => ({ services: [] }),
            callTool: async () => ({ structuredContent: { ok: true } }),
          }
        }
        return undefined
      },
    }

    const fakeExecFile = (bin, args, _opts, cb) => {
      const done = typeof _opts === 'function' ? _opts : cb
      if (String(bin).includes('ffprobe')) {
        done(null, JSON.stringify({ format: { duration: '60.0' } }), '')
        return
      }
      const outPath = args[args.length - 1]
      writeFileSync(outPath, Buffer.alloc(120 * 1024, 2))
      done(null, '', '')
    }

    const client = createRemoteAsrClient({
      ctx: missingH20Ctx,
      store,
      secretPath: join(dir, 'missing-secret.json'),
      ignoreEnv: true,
      execFileImpl: fakeExecFile,
      logger: silentLogger,
    })

    await assert.rejects(
      () => client.refineAudio({ audioPath: wavPath, sourceId: 'rec:test-opus' }),
      (err) => err?.code === 'REMOTE_ASR_MCP_UNAVAILABLE',
    )
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(unhandled.length, 0, `不得触发 unhandledRejection，实际捕获: ${unhandled.map((e) => e?.message ?? e).join('; ')}`)
    assert.equal(client.status().lastErrorCode, 'REMOTE_ASR_MCP_UNAVAILABLE')
    assert.equal(client.status().actionRequired, 'pair_h20_mcp')
    client.stop()
  } finally {
    process.off('unhandledRejection', onUnhandled)
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Workbench UI 兜底提示：REMOTE_ASR_MCP_UNAVAILABLE 在首页/来源页/听觉设置页透出，支持一键跳转接入或切回仅本机 MLX', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-asr-ui-fallback-'))
  const store = createMemoryStore(join(dir, 'workbench.sqlite'))
  store.updateSettings({
    onboardingCompleted: true,
    audioSources: {
      remoteAsr: {
        enabled: true,
        mode: 'auto',
        transport: 'dsh_host_mcp',
        dstnSupplyId: 's-missing-h20',
        dstnServiceId: 'h20-ear-asr',
      },
    },
  })

  const missingH20Ctx = {
    get(key) {
      if (key === 'deepshareMcp') {
        return {
          version: 1,
          status: async () => ({ ready: true, loggedIn: true }),
          listServices: async () => ({ services: [] }),
          callTool: async () => ({ structuredContent: { ok: true } }),
        }
      }
      return undefined
    },
  }

  const localAsr = createLocalAsrRunner({
    ctx: missingH20Ctx,
    store,
    pythonPath: process.execPath, // 模拟本机 MLX 可用（isLocalAvailable = true）
    remoteSecretPath: join(dir, 'none.json'),
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })
  const probeRes = await localAsr.probeRemoteHealth({ force: true })
  assert.equal(probeRes.ok, false)
  assert.equal(probeRes.code, 'REMOTE_ASR_MCP_UNAVAILABLE')
  assert.equal(localAsr.remoteStatus().lastErrorCode, 'REMOTE_ASR_MCP_UNAVAILABLE')
  assert.equal(localAsr.remoteStatus().actionRequired, 'pair_h20_mcp')

  const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
  const core = createWorkbenchCore({ store, capture, archiveDir: join(dir, 'rec'), remoteAsrSecretPath: join(dir, 'none.json'), logger: silentLogger })
  const wbServer = createServer(createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: silentLogger }))
  await new Promise((resolve) => wbServer.listen(0, '127.0.0.1', resolve))

  const mockDeepshareRpc = async (endpoint) => {
    if (endpoint === 'mcp/list') return { services: [] }
    throw new Error(`unexpected rpc ${endpoint}`)
  }

  const origFetch = globalThis.fetch
  const dom = installMiniDom()
  let disposeView = null
  try {
    globalThis.fetch = (url, init) => {
      const target = String(url).startsWith('http') ? url : `http://127.0.0.1:${wbServer.address().port}${url}`
      return origFetch(target, init)
    }
    const container = document.createElement('div')
    disposeView = mountWorkbench(container, { deepshareRpc: mockDeepshareRpc })
    await new Promise((r) => setTimeout(r, 180))

    const collectText = (root) => root
      .walk((n) => n.childNodes.some((c) => c instanceof MiniText))
      .map((n) => n.childNodes.filter((c) => c instanceof MiniText).map((c) => c.textContent).join(''))
      .join(' ')

    // 1. 首页（今日 Todo）应主动渲染 H20 未接入兜底横幅与可操作按钮
    const homeBanner = container.walk((n) => n.dataset?.remoteAsrAlertBanner === 'home')[0]
    assert.ok(homeBanner, '首页应渲染 H20 未接入兜底提示横幅')
    assert.equal(homeBanner.dataset.remoteAsrAlertKind, 'pair_h20_mcp')
    const homeText = collectText(homeBanner)
    assert.equal(homeText.includes('尚未在当前客户端接入'), true)
    assert.equal(homeText.includes('h20-ear-asr'), true)
    assert.equal(homeText.includes('已自动降级为本机 MLX'), true)

    // 2. 点击「去听觉设置接入」直接打开设置弹窗的听觉页，并在弹窗内展示实时错误提示 + 配对入口
    const fixBtn = homeBanner.walk((n) => n.dataset?.remoteAsrAlertFixBtn === 'home')[0]
    assert.ok(fixBtn, '首页横幅应提供「去听觉设置接入」按钮')
    fixBtn.click()
    await new Promise((r) => setTimeout(r, 150))

    const settingsBanner = container.walk((n) => n.dataset?.remoteAsrAlertBanner === 'settings')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrAlertBanner === 'settings')[0]
    assert.ok(settingsBanner, '听觉设置弹窗内应展示 H20 未接入实时错误提示')
    const pairInput = container.walk((n) => n.dataset?.remoteAsrDshPairInput === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrDshPairInput === 'true')[0]
    assert.ok(pairInput, '听觉设置弹窗应直接呈现 H20 配对码输入框')

    // 关闭弹窗后切换到「来源与同步」，验证听觉源卡片内也有兜底横幅
    const closeBtn = container.walk((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === '关闭')[0]
    closeBtn?.click()
    await new Promise((r) => setTimeout(r, 80))

    const sourcesBtn = container.walk((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === '来源与同步')[0]
    assert.ok(sourcesBtn)
    sourcesBtn.click()
    await new Promise((r) => setTimeout(r, 150))

    const sourcesBanner = container.walk((n) => n.dataset?.remoteAsrAlertBanner === 'sources')[0]
    assert.ok(sourcesBanner, '来源与同步页听觉源卡片内应渲染 H20 异常兜底提示')

    // 3. 点击「暂用本机 MLX」一键关闭远端 H20 并消除提示横幅
    const localOnlyBtn = sourcesBanner.walk((n) => n.dataset?.remoteAsrAlertLocalOnlyBtn === 'sources')[0]
    assert.ok(localOnlyBtn, '应提供「暂用本机 MLX」一键降级按钮')
    localOnlyBtn.click()
    await new Promise((r) => setTimeout(r, 200))

    assert.equal(store.settings().audioSources.remoteAsr.enabled, false, '点击「暂用本机 MLX」后应关闭 remoteAsr.enabled')
    assert.equal(store.settings().audioSources.remoteAsr.dstnServiceId, 'h20-ear-asr', '切换本机 MLX 不得丢失已保存的 H20 服务标识')
    const afterBanner = container.walk((n) => Boolean(n.dataset?.remoteAsrAlertBanner))[0]
    assert.equal(afterBanner, undefined, '关闭 H20 后兜底提示横幅应立即消失')
  } finally {
    disposeView?.()
    globalThis.fetch = origFetch
    dom.restore()
    await new Promise((resolve) => wbServer.close(resolve))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('星河启智/无前端 connection.rpc 场景：deepshareRpc=null 时通过后端 deepshareMcp 通道展示「一键接入」与「匹配并接入」', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-asr-host-mcp-ui-'))
  const store = createMemoryStore(join(dir, 'workbench.sqlite'))
  store.updateSettings({
    onboardingCompleted: true,
    audioSources: {
      remoteAsr: {
        enabled: true,
        mode: 'auto',
        transport: 'dsh_host_mcp',
        dstnSupplyId: 's-h20-sciverse',
        dstnServiceId: 'h20-ear-asr',
      },
    },
  })

  let paired = false
  let connectedIntegrationId = ''
  const hostCalls = []
  const fakeDeepshareMcp = {
    version: 1,
    status: async () => ({ ready: true, loggedIn: true }),
    listServices: async () => {
      hostCalls.push('listServices')
      if (!paired) return { services: [] }
      return {
        services: [{
          id: 'h20-ear-asr',
          supplyId: 's-h20-sciverse',
          name: 'H20 实时与精修语音中枢',
          online: true,
          integrationId: connectedIntegrationId || undefined,
          defaultEnabled: false,
          tools: [{ name: 'ear_health' }],
        }],
      }
    },
    redeemPair: async (code) => {
      hostCalls.push(`redeemPair:${code}`)
      assert.equal(code, 'mcp_pair_sciverse_ok')
      paired = true
      return { ok: true, supplyId: 's-h20-sciverse', serviceId: 'h20-ear-asr' }
    },
    connectService: async ({ supplyId, serviceId }) => {
      hostCalls.push(`connectService:${supplyId}/${serviceId}`)
      assert.equal(supplyId, 's-h20-sciverse')
      assert.equal(serviceId, 'h20-ear-asr')
      connectedIntegrationId = 'int-sciverse-h20-001'
      return { integrationId: connectedIntegrationId, supplyId, serviceId }
    },
    callTool: async ({ name }) => {
      if (name === 'ear_health') {
        return { structuredContent: { ok: true, fastReady: true, slowReady: true, refineReady: true, gpuMemUsedGb: 20, gpuMemTotalGb: 96 } }
      }
      return { structuredContent: { ok: true } }
    },
  }

  const hostCtx = {
    get(key) {
      if (key === 'deepshareMcp') return fakeDeepshareMcp
      return undefined
    },
  }

  const localAsr = createLocalAsrRunner({
    ctx: hostCtx,
    store,
    pythonPath: process.execPath,
    remoteSecretPath: join(dir, 'none.json'),
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })
  await localAsr.probeRemoteHealth({ force: true })

  const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
  const core = createWorkbenchCore({ store, capture, archiveDir: join(dir, 'rec'), remoteAsrSecretPath: join(dir, 'none.json'), logger: silentLogger })
  const wbServer = createServer(createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: silentLogger }))
  await new Promise((resolve) => wbServer.listen(0, '127.0.0.1', resolve))

  const origFetch = globalThis.fetch
  const dom = installMiniDom()
  let disposeView = null
  try {
    globalThis.fetch = (url, init) => {
      const target = String(url).startsWith('http') ? url : `http://127.0.0.1:${wbServer.address().port}${url}`
      return origFetch(target, init)
    }
    const container = document.createElement('div')
    // 明确模拟星河启智：前端不传 deepshareRpc（ctx.get('connection') 不可用）
    disposeView = mountWorkbench(container, { deepshareRpc: null })
    await new Promise((r) => setTimeout(r, 180))

    // 1. 首页横幅点击「去听觉设置接入」
    const fixBtn = container.walk((n) => n.dataset?.remoteAsrAlertFixBtn === 'home')[0]
    assert.ok(fixBtn, '首页应展示 H20 未接入横幅')
    fixBtn.click()
    await new Promise((r) => setTimeout(r, 180))

    // 2. 即使 deepshareRpc=null，未配对私有服务时绝不展示会报 not found 的误导性「一键接入」，而是展示清晰配对指引与「匹配并接入」
    const misleadingBtn = container.walk((n) => n.dataset?.remoteAsrDshConnectBtn === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrDshConnectBtn === 'true')[0]
    assert.equal(misleadingBtn, undefined, '目录未发现私有服务时不得展示必报 not found 的「一键接入」按钮')

    const pairInput = container.walk((n) => n.dataset?.remoteAsrDshPairInput === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrDshPairInput === 'true')[0]
    const pairBtn = container.walk((n) => n.dataset?.remoteAsrDshPairBtn === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrDshPairBtn === 'true')[0]
    assert.ok(pairInput && pairBtn, '应展示 H20 配对码输入与「匹配并接入」主按钮')

    // 3. 输入配对码并点击「匹配并接入」 -> 通过后端 /audio/dsh-mcp/pair + /connect 闭环接入并消除告警
    pairInput.value = 'mcp_pair_sciverse_ok'
    pairInput.dispatch('input')
    pairBtn.click()
    await new Promise((r) => setTimeout(r, 250))

    assert.ok(hostCalls.includes('redeemPair:mcp_pair_sciverse_ok'), '应走后端 deepshareMcp.redeemPair')
    assert.ok(hostCalls.includes('connectService:s-h20-sciverse/h20-ear-asr'), '应走后端 deepshareMcp.connectService')
    assert.equal(store.settings().audioSources.remoteAsr.dstnIntegrationId, 'int-sciverse-h20-001')
    assert.equal(localAsr.remoteStatus().actionRequired, null, '接入成功后 actionRequired 应清零')
  } finally {
    disposeView?.()
    globalThis.fetch = origFetch
    dom.restore()
    await new Promise((resolve) => wbServer.close(resolve))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('桌面宠物兜底通知：H20 未接入时推送可点击宠物提示并直达听觉设置，接入或关闭后自动收起 + not found 友好转译', async () => {
  const { parseWorkbenchCommand } = await import('../src/pet.js')
  assert.deepEqual(parseWorkbenchCommand('workbench:settings:voice'), {
    kind: 'open-workbench',
    page: 'sources',
    settingsTab: 'voice',
  })

  const dir = mkdtempSync(join(tmpdir(), 'dsh-asr-pet-notice-'))
  const store = createMemoryStore(join(dir, 'workbench.sqlite'))
  store.updateSettings({
    onboardingCompleted: true,
    audioSources: {
      speech: { computeMesh: { enabled: true } },
      remoteAsr: {
        enabled: true,
        mode: 'auto',
        transport: 'dsh_host_mcp',
        dstnSupplyId: 's-private-unpaired',
        dstnServiceId: 'h20-ear-asr',
      },
    },
  })

  const hostCtx = {
    get(key) {
      if (key === 'deepshareMcp') {
        return {
          version: 1,
          status: async () => ({ ready: true, loggedIn: true }),
          listServices: async () => ({ services: [] }),
          connectService: async () => { throw new Error('not found') },
          redeemPair: async () => ({ ok: true }),
          callTool: async () => ({ structuredContent: { ok: true } }),
        }
      }
      return undefined
    },
  }

  const pushedNotices = []
  const clearedNotices = []
  const localAsr = createLocalAsrRunner({
    ctx: hostCtx,
    store,
    pythonPath: process.execPath,
    remoteSecretPath: join(dir, 'none.json'),
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })
  const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
  const core = createWorkbenchCore({
    store,
    capture,
    archiveDir: join(dir, 'rec'),
    remoteAsrSecretPath: join(dir, 'none.json'),
    onPetNotice: (p) => { pushedNotices.push(p); return true },
    onPetNoticeClear: (id, reason) => { clearedNotices.push({ id, reason }); return true },
    logger: silentLogger,
  })
  const wbServer = createServer(createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: silentLogger }))
  await new Promise((resolve) => wbServer.listen(0, '127.0.0.1', resolve))

  try {
    // 1. connectService 返回原始 "not found" 时必须转译为清晰配对提示
    await assert.rejects(
      () => core.dshConnectMcpService({ supplyId: 's-private-unpaired', serviceId: 'h20-ear-asr' }),
      (err) => err?.code === 'REMOTE_ASR_MCP_NOT_PAIRED' && err.message.includes('尚未配对私有服务') && err.message.includes('配对码'),
    )

    // 2. 启动探活失败并触发通知 -> 推送一条可点击宠物通知（含 workbench:settings:voice）且去重不刷屏
    await localAsr.probeRemoteHealth({ force: true })
    core.notify({ kind: 'remote_asr_status', ok: false, code: 'REMOTE_ASR_MCP_UNAVAILABLE' })
    core.notify({ kind: 'remote_asr_status', ok: false, code: 'REMOTE_ASR_MCP_UNAVAILABLE' })
    assert.equal(pushedNotices.length, 1, '相同 H20 未接入告警应去重，仅向宠物推送一次')
    assert.equal(pushedNotices[0].id, 'workbench:remote-asr:action-required')
    assert.equal(pushedNotices[0].sessionId, 'workbench:settings:voice')
    assert.equal(pushedNotices[0].title.includes('远端语音服务未接入'), true)

    // 3. 模拟点击宠物通知：bridge 先发 navigate({ page: 'sources', openSettingsTab: 'voice' })，挂载工作台后自动打开听觉设置弹窗
    const origFetch = globalThis.fetch
    const dom = installMiniDom()
    let disposeView = null
    try {
      const poolResponse = Promise.withResolvers()
      globalThis.fetch = (url, init) => {
        if (String(url).endsWith('/audio/speech/mesh/pool')) return poolResponse.promise
        const target = String(url).startsWith('http') ? url : `http://127.0.0.1:${wbServer.address().port}${url}`
        return origFetch(target, init)
      }
      let pendingNav = { page: 'sources', openSettingsTab: 'voice' }
      const navListeners = new Set()
      const fakeBridge = {
        subscribe(kind, fn) {
          if (kind === 'navigate') {
            navListeners.add(fn)
            if (pendingNav) {
              const target = pendingNav
              pendingNav = null
              fn(target)
            }
          }
          return () => navListeners.delete(fn)
        },
      }
      const container = document.createElement('div')
      disposeView = mountWorkbench(container, { bridge: fakeBridge, deepshareRpc: null })
      const settingsModalBanner = () => container.walk((n) => n.dataset?.remoteAsrAlertBanner === 'settings')[0]
        || document.body.walk((n) => n.dataset?.remoteAsrAlertBanner === 'settings')[0]
      assert.ok(await waitFor(settingsModalBanner), '点击宠物通知切入工作台后应自动弹出「听觉设置」并展示 H20 接入提示')

      // 模拟刚打开就切走，算力池响应在卸载后才到达。
      const slot = container.walk((n) => n.dataset?.speechMeshPoolSlot === 'true')[0]
      assert.match(slot.textContent, /正在探测/)
      const summary = slot.firstChild
      disposeView()
      disposeView = null
      poolResponse.resolve(Response.json({ hostSupported: true, eligibleNodes: [] }))
      await new Promise(setImmediate)
      assert.ok(slot.firstChild === summary, '工作台卸载后不应再更新旧设置页')
    } finally {
      disposeView?.()
      globalThis.fetch = origFetch
      dom.restore()
    }

    // 4. 关闭 H20 远端后应自动清除宠物通知气泡
    await core.updateSettings({ audioSources: { remoteAsr: { enabled: false } } })
    assert.equal(clearedNotices.length, 1, '关闭 H20 后应自动清除宠物通知气泡')
    assert.equal(clearedNotices[0].id, 'workbench:remote-asr:action-required')
  } finally {
    await new Promise((resolve) => wbServer.close(resolve))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('听觉设置：离线供给方明确标注离线、过滤非语音 MCP（如 knowledge-base-mcp）、同名服务重启上线优先选在线实例', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-asr-offline-ui-'))
  const store = createMemoryStore(join(dir, 'workbench.sqlite'))
  store.updateSettings({
    onboardingCompleted: true,
    audioSources: {
      remoteAsr: {
        enabled: true,
        mode: 'auto',
        transport: 'dsh_host_mcp',
        dstnIntegrationId: 'int-h20-old-offline',
        dstnSupplyId: 's-h20-old',
        dstnServiceId: 'h20-ear-asr',
      },
    },
  })

  let scenario = 'offline_only'
  const calledTargets = []
  const fakeDeepshareMcp = {
    version: 1,
    status: async () => ({ ready: true, loggedIn: true }),
    listServices: async () => {
      if (scenario === 'offline_only') {
        return {
          services: [
            {
              id: 'h20-ear-asr',
              supplyId: 's-h20-old',
              integrationId: 'int-h20-old-offline',
              name: 'H20 私有听觉中枢 (快慢双轨 ASR)',
              online: false,
              unavailable: true,
              error: '供给方当前离线。',
              defaultEnabled: false,
              tools: [{ name: 'ear_health' }],
            },
            {
              id: 'knowledge-base-mcp',
              supplyId: 's-kb-mcp',
              integrationId: 'int-kb-mcp',
              name: 'knowledge-base-mcp',
              online: true,
              defaultEnabled: false,
              tools: [{ name: 'memory_query' }],
            },
          ],
        }
      }
      return {
        services: [
          {
            id: 'h20-ear-asr',
            supplyId: 's-h20-old',
            integrationId: 'int-h20-old-offline',
            name: 'H20 私有听觉中枢 (旧离线)',
            online: false,
            unavailable: true,
            defaultEnabled: false,
            tools: [{ name: 'ear_health' }],
          },
          {
            id: 'h20-ear-asr',
            supplyId: 's-h20-new-online',
            integrationId: 'int-h20-new-online',
            name: 'H20 私有听觉中枢 (新在线)',
            online: true,
            defaultEnabled: false,
            tools: [{ name: 'ear_health' }],
          },
          {
            id: 'knowledge-base-mcp',
            supplyId: 's-kb-mcp',
            integrationId: 'int-kb-mcp',
            name: 'knowledge-base-mcp',
            online: true,
            defaultEnabled: false,
            tools: [{ name: 'memory_query' }],
          },
        ],
      }
    },
    callTool: async ({ integrationId, supplyId, serviceId, name }) => {
      calledTargets.push({ integrationId, supplyId, serviceId, name })
      if (supplyId === 's-h20-old') {
        throw new Error('供给方当前没有在线连接；这次调用没有被转发，可稍后重试。')
      }
      if (name === 'ear_health') {
        return { structuredContent: { ok: true, fastReady: true, slowReady: true, refineReady: true, gpuMemUsedGb: 58, gpuMemTotalGb: 96 } }
      }
      return { structuredContent: { ok: true } }
    },
  }

  const hostCtx = {
    get(key) {
      if (key === 'deepshareMcp') return fakeDeepshareMcp
      return undefined
    },
  }
  const localAsr = createLocalAsrRunner({
    ctx: hostCtx,
    store,
    pythonPath: process.execPath,
    remoteSecretPath: join(dir, 'none.json'),
    remoteIgnoreEnv: true,
    logger: silentLogger,
  })
  const capture = createCapture({ store, localAsr, archiveDir: join(dir, 'rec'), enableNativeMacAudio: false, defaultA1ConfigPath: '', logger: silentLogger })
  const core = createWorkbenchCore({ store, capture, archiveDir: join(dir, 'rec'), remoteAsrSecretPath: join(dir, 'none.json'), logger: silentLogger })
  const wbServer = createServer(createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: silentLogger }))
  await new Promise((resolve) => wbServer.listen(0, '127.0.0.1', resolve))

  const origFetch = globalThis.fetch
  const dom = installMiniDom()
  let disposeView = null
  try {
    globalThis.fetch = (url, init) => {
      const target = String(url).startsWith('http') ? url : `http://127.0.0.1:${wbServer.address().port}${url}`
      return origFetch(target, init)
    }

    // 1. 仅存在离线 h20-ear-asr + 在线 knowledge-base-mcp 时：后端探活失败且 UI 明确提示离线，绝不把 knowledge-base-mcp 塞进语音服务下拉框
    const firstHealth = await localAsr.probeRemoteHealth({ force: true })
    assert.equal(firstHealth.ok, false)

    const container = document.createElement('div')
    disposeView = mountWorkbench(container, { deepshareRpc: null })
    await new Promise((r) => setTimeout(r, 180))

    const sourcesBtn = container.walk((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === '来源与同步')[0]
    sourcesBtn.click()
    await new Promise((r) => setTimeout(r, 120))
    const settingsBtn = container.walk((n) => n.tagName === 'BUTTON' && n.textContent === '听觉设置')[0]
    settingsBtn.click()
    await new Promise((r) => setTimeout(r, 200))

    const collectText = (root) => root
      .walk((n) => n.childNodes.some((c) => c instanceof MiniText))
      .map((n) => n.childNodes.filter((c) => c instanceof MiniText).map((c) => c.textContent).join(''))
      .join(' ')
    const panel = () => container.walk((n) => n.dataset?.remoteAsrSettings === 'true')[0]
      || document.body.walk((n) => n.dataset?.remoteAsrSettings === 'true')[0]
    const txtOffline = collectText(panel())

    assert.equal(txtOffline.includes('已配对但供给方当前离线'), true, '离线时必须明确提示供给方离线')
    assert.equal(txtOffline.includes('已通过小助理后台专用通道接入'), false, '离线时绝不能误导性展示“已通过小助理后台专用通道接入”')
    assert.equal(txtOffline.includes('切换已发现的语音服务'), false, '过滤非语音 MCP（knowledge-base-mcp）后仅剩 1 个语音服务，不应弹出切换下拉框')
    assert.equal(txtOffline.includes('knowledge-base-mcp'), false, '非语音服务 knowledge-base-mcp 不得混入听觉设置')

    // 点击「测试远端连接」时应展示友好离线提示，不抛原生异常前缀
    const probeBtn = panel().walk((n) => n.dataset?.remoteAsrProbeBtn === 'true')[0]
    probeBtn.click()
    await new Promise((r) => setTimeout(r, 200))
    const probeTextOffline = collectText(panel())
    assert.equal(probeTextOffline.includes('远端供给方当前离线'), true)
    assert.equal(probeTextOffline.includes('探测失败：'), false)

    // 2. 新在线实例上线后：后端重试自动切换到在线实例并恢复健康，前端点击「刷新匹配」自动选中在线实例且下拉仅含 2 个语音服务（不含 knowledge-base-mcp）
    scenario = 'new_online_available'
    const recoveredHealth = await localAsr.probeRemoteHealth({ force: true })
    assert.equal(recoveredHealth.ok, true, '旧 integration 离线时应自动刷新并切到同 serviceId 的在线实例')
    assert.equal(calledTargets.some((c) => c.supplyId === 's-h20-new-online'), true)

    const refreshBtn = panel().walk((n) => n.tagName === 'BUTTON' && n.textContent === '刷新匹配')[0]
    refreshBtn.click()
    await new Promise((r) => setTimeout(r, 220))
    const txtOnline = collectText(panel())
    assert.equal(txtOnline.includes('已通过小助理后台专用通道接入：H20 私有听觉中枢 (新在线)'), true, '刷新匹配应自动切到在线实例并恢复已接入文案')
    assert.equal(txtOnline.includes('切换已发现的语音服务'), true, '存在 2 个语音服务实例时应展示切换下拉框')
    assert.equal(txtOnline.includes('knowledge-base-mcp'), false, '多语音实例下拉框中依然不能混入 knowledge-base-mcp')
  } finally {
    disposeView?.()
    globalThis.fetch = origFetch
    dom.restore()
    await new Promise((resolve) => wbServer.close(resolve))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
