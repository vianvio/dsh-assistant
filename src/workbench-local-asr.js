/**
 * workbench-local-asr —— 基于记忆实体的本地 Apple Silicon MLX ASR 适配层（离线批量 + 常驻流式增量）。
 *
 * 职责：
 *  1. buildMemoryAsrContext(store)：0 LLM 实时从 L2（Domains / People / Matters / Rules）
 *     提取去重、按活跃度排序的热词列表与实体词典，注入本地 ASR 解码阶段提升专有名词与人名准确率。
 *  2. applyEntityLexiconHints(text, lexicon)：仅对确定性英文/大小写/已知实体做保守归一，
 *     严禁改写事实语义；若发生归一，在元数据保留 rawText 遵守 L1 溯源纪律。
 *  3. splitSegmentsByGap(segments, gapSplitMs)：将 6-8 小时全天 A1 录音按长静音间隙切分成
 *     多段独立对话块，避免把一整天揉成单个巨型 Episode。
 *  4. createLocalAsrRunner(...)：
 *     - 支持常驻复用的本地 MLX ASR Worker（`local-asr-worker.py --server`），一次加载模型、
 *       Silero VAD 增量端点断句、空闲自动卸载防长期占内存；
 *     - 实时流转写（openStream / pushStreamPcm / flushStream / closeStream）与离线整文件转写
 *       （transcribe）共享同一串行互斥锁（withAsrLock），严防 Metal GPU / 统一内存争抢。
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createRemoteAsrClient } from './workbench-remote-asr.js'
import { createComputeMeshSpeechClient } from './workbench-speech-mesh.js'
import {
  createSpeechRouter,
  defineSpeechProvider,
  resolveSpeechRoutingConfig,
} from './workbench-speech-router.js'

export const DEFAULT_LOCAL_ASR_MODEL = 'mlx-community/Fun-ASR-Nano-2512'
export const DEFAULT_LOCAL_ASR_HF_ENDPOINT = 'https://hf-mirror.com'
export const DEFAULT_ASR_VENV_PYTHON = join(homedir(), '.cache', 'dsh-assistant', 'asr-venv', 'bin', 'python')
export const DEFAULT_WORKER_SCRIPT = fileURLToPath(new URL('../scripts/local-asr-worker.py', import.meta.url))
export const DEFAULT_ASR_IDLE_UNLOAD_SEC = 180

const STOP_TERMS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'test', 'case', 'plan', 'mode',
  'todo', 'done', 'open', 'json', 'http', 'https', 'null', 'true', 'false', 'file', 'path',
  '项目', '工作', '问题', '讨论', '方案', '会议', '录音', '文件', '日常', '默认', '当前', '阶段',
])

function splitBracketParts(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return []
  const out = []
  const main = s.replace(/[（(][^）)]*[）)]/gu, ' ').trim()
  if (main) out.push(main)
  for (const m of s.matchAll(/[（(]([^）)]+)[）)]/gu)) {
    const inner = m[1].trim()
    if (inner) out.push(inner)
  }
  return out
}

function extractTechTokens(text) {
  const out = []
  const s = String(text ?? '')
  for (const m of s.matchAll(/\b[A-Za-z][A-Za-z0-9._-]{2,31}\b/gu)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/gu, '')
    if (tok.length < 3) continue
    if (STOP_TERMS.has(tok.toLowerCase())) continue
    if (/^\d+$/.test(tok)) continue
    out.push(tok)
  }
  return out
}

function isGoodHotword(term) {
  const s = String(term ?? '').trim()
  if (!s || s.length < 2 || s.length > 24) return false
  if (STOP_TERMS.has(s.toLowerCase())) return false
  if (/^[0-9\s\-_/:.]+$/u.test(s)) return false
  if (s.startsWith('/') || s.startsWith('~') || s.startsWith('http')) return false
  return true
}

/**
 * 从工作台 L2 记忆提取热词列表与脱敏实体词典（0 LLM，确定性排序）。
 * 优先级：已确认人物（含别名） > 活跃领域（主干名 + 别名 + 技术词） > 活跃事情中的专有技术词 > 基础工作区专词。
 * `domainEntities` 最多 200 词，严格仅含脱敏实体名/术语，绝不外泄日记正文或完整 L2 声明。
 */
export function buildMemoryAsrContext(store, { maxHotwords = 128, maxDomainEntities = 200 } = {}) {
  const seen = new Map()
  const addTerm = (raw, weight = 1) => {
    const s = String(raw ?? '').trim()
    if (!isGoodHotword(s)) return
    const key = s.toLowerCase()
    const prev = seen.get(key)
    if (!prev || weight > prev.weight || (weight === prev.weight && s !== s.toLowerCase() && prev.term === prev.term.toLowerCase())) {
      seen.set(key, { term: s, weight })
    }
  }

  const people = (store?.listPeople?.() ?? []).filter((p) => p.status !== 'merged' && p.status !== 'archived')
  for (const p of people) {
    addTerm(p.label, 10)
    for (const alias of (p.aliases ?? [])) {
      if (!/^发言人\s*\d*$/u.test(String(alias ?? '').trim())) addTerm(alias, 9)
    }
  }

  const domains = (store?.listDomains?.() ?? []).filter((d) => d.status !== 'archived')
  for (const d of domains) {
    for (const part of splitBracketParts(d.name)) {
      if (part.length <= 14) addTerm(part, 8)
      for (const tok of extractTechTokens(part)) addTerm(tok, 8)
    }
    for (const alias of (d.aliases ?? [])) {
      addTerm(alias, 7)
      for (const tok of extractTechTokens(alias)) addTerm(tok, 7)
    }
  }

  const matters = (store?.listMatters?.() ?? []).filter((m) => ['active', 'waiting'].includes(m.lifecycleStatus))
  for (const m of matters.slice(0, 40)) {
    for (const part of splitBracketParts(m.title)) {
      if (part.length >= 2 && part.length <= 16) addTerm(part, 6)
    }
    for (const tok of extractTechTokens(`${m.title ?? ''} ${m.summary ?? ''}`)) {
      addTerm(tok, 6)
    }
  }

  for (const base of ['DeepSeek', 'DSH', 'MCP', 'Claude', 'benchmark']) addTerm(base, 4)

  const sortedAll = [...seen.values()]
    .sort((a, b) => b.weight - a.weight || a.term.length - b.term.length || a.term.localeCompare(b.term))
  const hotwords = sortedAll.slice(0, Math.max(1, maxHotwords)).map((x) => x.term)
  const domainEntities = sortedAll.slice(0, Math.max(1, maxDomainEntities)).map((x) => x.term)

  const asciiCanonical = new Map()
  for (const term of domainEntities) {
    if (/^[A-Za-z][A-Za-z0-9._-]{2,}$/.test(term)) {
      asciiCanonical.set(term.toLowerCase(), term)
    }
  }

  return {
    hotwords,
    domainEntities,
    context: hotwords.length ? `核心人名、项目名与专业术语参考：${hotwords.join('、')}。` : '',
    asciiCanonical,
    counts: {
      people: people.length,
      domains: domains.length,
      matters: matters.length,
      hotwords: hotwords.length,
      domainEntities: domainEntities.length,
    },
  }
}

/**
 * 保守实体大小写归一（不改写语义、不替换中文内容，仅修正已知英文实体大小写）。
 */
export function applyEntityLexiconHints(text, context) {
  let out = String(text ?? '')
  if (!out || !context?.asciiCanonical?.size) return { text: out, changed: false }
  const before = out
  for (const [lower, canonical] of context.asciiCanonical.entries()) {
    const escaped = lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi'), canonical)
  }
  return { text: out, changed: out !== before }
}

/**
 * 按长静音间隙将全天录音的转写片段切分成多组独立对话块（每组成为一个独立 Episode）。
 */
export function splitSegmentsByGap(segments, { gapSplitMs = 10 * 60_000 } = {}) {
  const list = Array.isArray(segments) ? segments.filter((s) => String(s?.text ?? '').trim()) : []
  if (!list.length) return []
  const threshold = Math.max(60_000, Number(gapSplitMs) || 10 * 60_000)
  const groups = [[list[0]]]
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1]
    const cur = list[i]
    const gap = Number.isFinite(cur.gapBeforeMs)
      ? cur.gapBeforeMs
      : (Number.isFinite(cur.startMs) && Number.isFinite(prev.endMs) ? Math.max(0, cur.startMs - prev.endMs) : 0)
    if (gap >= threshold) groups.push([cur])
    else groups[groups.length - 1].push(cur)
  }
  return groups
}

function runExecFile(binary, args, { env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        env,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout
          error.stderr = stderr
          reject(error)
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

function estimatePcmByteLength(pcmInput) {
  if (!pcmInput) return 0
  if (Buffer.isBuffer(pcmInput)) return pcmInput.length
  const s = String(pcmInput).trim()
  if (!s) return 0
  const pad = s.endsWith('==') ? 2 : (s.endsWith('=') ? 1 : 0)
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad)
}

function computePcmDurationMs(pcmInput, sampleRate = 16000) {
  const bytes = estimatePcmByteLength(pcmInput)
  const sr = Math.max(8000, Number(sampleRate) || 16000)
  if (bytes <= 0) return 0
  return Math.round((bytes / 2) * 1000 / sr)
}

function normalizeSegments(rawSegments, memCtx, startIndex = 0, timeBaseOffsetMs = 0, defaultAsrEngine = null) {
  const shiftMs = Number.isFinite(Number(timeBaseOffsetMs)) && Number(timeBaseOffsetMs) > 0
    ? Math.round(Number(timeBaseOffsetMs))
    : 0
  return (rawSegments ?? []).map((seg, idx) => {
    const rawText = String(seg.rawText ?? seg.text ?? '').trim()
    const baseText = String(seg.refinedText ?? seg.text ?? '').trim()
    const norm = applyEntityLexiconHints(baseText, memCtx)
    const preserveRaw = norm.changed || (seg.rawText && seg.rawText !== norm.text)
    const rawStartMs = seg.startMs != null && Number.isFinite(Number(seg.startMs)) ? Number(seg.startMs) : null
    const rawEndMs = seg.endMs != null && Number.isFinite(Number(seg.endMs)) ? Number(seg.endMs) : null
    const startMs = rawStartMs !== null ? rawStartMs + shiftMs : null
    const endMs = rawEndMs !== null ? rawEndMs + shiftMs : null
    const resolvedEngine = seg.asrEngine || seg.engine || defaultAsrEngine || null
    return {
      index: startIndex + idx + 1,
      startMs,
      endMs,
      gapBeforeMs: seg.gapBeforeMs ?? 0,
      speaker: seg.speaker || '发言人',
      text: norm.text,
      ...(preserveRaw ? { rawText } : {}),
      ...(seg.refinedText ? { refinedText: norm.text } : {}),
      ...(resolvedEngine ? { asrEngine: String(resolvedEngine) } : {}),
      ...(seg.ingestTier ? { ingestTier: String(seg.ingestTier) } : {}),
      ...(seg.latencyMs != null ? { latencyMs: Number(seg.latencyMs) } : {}),
      ...(seg.speakerTrackId || seg.trackId ? { speakerTrackId: String(seg.speakerTrackId || seg.trackId) } : {}),
      ...(seg.overlap != null ? { overlap: Boolean(seg.overlap) } : {}),
      ...(seg.confidence != null ? { confidence: Number(seg.confidence) } : {}),
      ...(Array.isArray(seg.words) && seg.words.length ? { words: seg.words } : {}),
      ...(Array.isArray(seg.edits) && seg.edits.length ? { edits: seg.edits } : {}),
      ...(seg.guardrailRejected ? { guardrailRejected: true } : {}),
      ...(seg.asrSec != null ? { asrSec: seg.asrSec } : {}),
      ...(Array.isArray(seg.speakerEmbedding) && seg.speakerEmbedding.length ? { speakerEmbedding: seg.speakerEmbedding } : {}),
      ...(seg.embeddingDim != null ? { embeddingDim: seg.embeddingDim } : {}),
      ...(seg.embeddingEngine ? { embeddingEngine: String(seg.embeddingEngine) } : {}),
      ...(seg.sampleAudioPath ? { sampleAudioPath: String(seg.sampleAudioPath) } : {}),
      ...(seg.sampleDurationMs != null ? { sampleDurationMs: Number(seg.sampleDurationMs) } : {}),
      ...(seg.sampleRms != null ? { sampleRms: Number(seg.sampleRms) } : {}),
    }
  }).filter((s) => s.text)
}

export function createLocalAsrRunner({
  ctx = null,
  store,
  pythonPath = '',
  workerScript = DEFAULT_WORKER_SCRIPT,
  execFileImpl = null,
  spawnImpl = spawn,
  useResidentWorker = null,
  idleUnloadSec = null,
  remoteClient = null,
  remoteSecretPath = '',
  remoteIgnoreEnv = null,
  meshClient = null,
  dispatchClient = null,
  meshWorkerScriptPath = undefined,
  fetchImpl = undefined,
  webSocketImpl = undefined,
  now = () => Date.now(),
  logger = console,
  timeoutMs = 30 * 60_000,
  streamRpcTimeoutMs = 120_000,
  remoteRecoveryRetryMs = 30_000,
} = {}) {
  const effectiveExecFile = execFileImpl ?? runExecFile
  // 若测试显式注入了 execFileImpl 且未要求常驻，则批量 transcribe 保持走 execFileImpl（100% 兼容既有单测）
  const batchUsesResident = useResidentWorker ?? (execFileImpl == null)
  // 若测试显式注入了本地桩（execFileImpl / spawnImpl）且未配置远端依赖，默认屏蔽宿主环境变量防止单测误打真实隧道
  const effectiveRemoteIgnoreEnv = remoteIgnoreEnv ?? Boolean((execFileImpl || spawnImpl !== spawn) && !remoteClient && !fetchImpl && !webSocketImpl && !remoteSecretPath)
  const remote = remoteClient ?? createRemoteAsrClient({
    ctx,
    store,
    secretPath: remoteSecretPath,
    ignoreEnv: effectiveRemoteIgnoreEnv,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(webSocketImpl ? { webSocketImpl } : {}),
    logger,
    now,
  })
  const mesh = meshClient ?? createComputeMeshSpeechClient({
    ctx,
    dispatchClient,
    store,
    ...(meshWorkerScriptPath ? { workerScriptPath: meshWorkerScriptPath } : {}),
    logger,
    now,
  })
  const speechRouter = createSpeechRouter({
    getConfig: () => resolveSpeechRoutingConfig(store?.settings?.() ?? {}),
    logger,
  })

  let lockTail = Promise.resolve()
  let busyCount = 0

  let workerProc = null
  let workerReadyPromise = null
  let workerRl = null
  let workerStopping = false
  let nextReqId = 1
  const pendingRpc = new Map()
  const streamMeta = new Map()

  const workerState = {
    running: false,
    model: null,
    modelLoaded: false,
    vadLoaded: false,
    idleUnloadSec: DEFAULT_ASR_IDLE_UNLOAD_SEC,
    lastActivityAt: null,
    lastError: null,
  }

  /** 串行互斥锁：实时流增量转写与离线批量文件转写共享同一把锁，杜绝 Metal GPU / 统一内存争抢。 */
  function withAsrLock(fn) {
    const run = async () => {
      busyCount += 1
      try {
        return await fn()
      } finally {
        busyCount = Math.max(0, busyCount - 1)
      }
    }
    const next = lockTail.then(run, run)
    lockTail = next.then(() => {}, () => {})
    return next
  }

  function resolvePython(cfg = {}) {
    const configured = String(cfg.localAsrPython || pythonPath || '').trim()
    if (configured) return configured
    if (existsSync(DEFAULT_ASR_VENV_PYTHON)) return DEFAULT_ASR_VENV_PYTHON
    return ''
  }

  function resolveIdleUnloadSec(cfg = {}) {
    const fromOpt = Number(idleUnloadSec)
    if (Number.isFinite(fromOpt) && fromOpt >= 10) return fromOpt
    const fromCfg = Number(cfg?.audioSources?.asrIdleUnloadSeconds)
    if (Number.isFinite(fromCfg) && fromCfg >= 10) return fromCfg
    return DEFAULT_ASR_IDLE_UNLOAD_SEC
  }

  function isLocalAvailable() {
    const cfg = store?.settings?.() ?? {}
    const py = resolvePython(cfg)
    return Boolean(py && existsSync(py) && existsSync(workerScript))
  }

  function isRemoteConfigured() {
    return Boolean(remote?.isConfigured?.() || mesh?.isConfigured?.())
  }

  function isRemoteSlowRefineAvailable() {
    return Boolean(speechRouter.hasCapability('deep_refine'))
  }

  function isAvailable() {
    return isLocalAvailable() || isRemoteConfigured()
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
      pendingRpc.delete(id)
    }
  }

  function cleanupWorkerRefs(reason = 'worker exited') {
    if (workerRl) {
      try { workerRl.close() } catch (err) { logger?.debug?.(`dsh-assistant: 关闭 ASR readline 异常: ${err?.message ?? err}`) }
      workerRl = null
    }
    workerProc = null
    workerReadyPromise = null
    workerState.running = false
    workerState.modelLoaded = false
    workerState.vadLoaded = false
    // 仅清理本地 MLX 流元数据，严禁误杀正在运行的 H20 远端快轨流
    for (const [sid, meta] of streamMeta.entries()) {
      if (meta?.backend !== 'remote_h20') streamMeta.delete(sid)
    }
    rejectAllPending(reason)
  }

  function isWorkerAlive(proc) {
    return Boolean(proc && proc.exitCode === null && !proc.killed)
  }

  async function ensureResidentWorker({ model } = {}) {
    if (workerProc && workerReadyPromise) {
      if (!isWorkerAlive(workerProc)) {
        cleanupWorkerRefs('worker_not_alive')
      } else {
        await workerReadyPromise
        if (isWorkerAlive(workerProc)) return workerProc
      }
    }

    const cfg = store?.settings?.() ?? {}
    const py = resolvePython(cfg)
    if (!py || !existsSync(py)) {
      const err = new Error(`本地 ASR Python 环境未就绪（期望：${DEFAULT_ASR_VENV_PYTHON}）`)
      err.code = 'local_asr_unavailable'
      throw err
    }
    if (!existsSync(workerScript)) {
      const err = new Error(`本地 ASR Worker 脚本缺失（${workerScript}）`)
      err.code = 'local_asr_unavailable'
      throw err
    }

    const chosenModel = String(model || cfg.localAsrModel || DEFAULT_LOCAL_ASR_MODEL).trim()
    const hfEndpoint = String(cfg.localAsrHfEndpoint || DEFAULT_LOCAL_ASR_HF_ENDPOINT).trim()
    const idleSec = resolveIdleUnloadSec(cfg)
    workerStopping = false

    const args = [
      workerScript,
      '--server',
      '--model', chosenModel,
      '--language', 'zh',
      '--hf-endpoint', hfEndpoint,
      '--idle-unload-sec', String(idleSec),
    ]

    logger?.info?.(`dsh-assistant: 启动常驻本地 ASR Worker（model=${chosenModel}，idleUnload=${idleSec}s）`)

    const child = spawnImpl(py, args, {
      env: { ...process.env, HF_ENDPOINT: hfEndpoint },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    workerProc = child
    workerState.model = chosenModel
    workerState.idleUnloadSec = idleSec
    workerState.lastError = null

    child.stdin?.on('error', (err) => {
      const code = err?.code || err?.message || String(err)
      logger?.debug?.(`dsh-assistant: 常驻本地 ASR Worker stdin 错误（已忽略）: ${code}`)
    })
    child.stdout?.on('error', (err) => {
      logger?.debug?.(`dsh-assistant: 常驻本地 ASR Worker stdout 错误: ${err?.message ?? err}`)
    })
    child.stderr?.on('error', (err) => {
      logger?.debug?.(`dsh-assistant: 常驻本地 ASR Worker stderr 错误: ${err?.message ?? err}`)
    })

    const readyPromise = new Promise((resolve, reject) => {
      let settled = false
      const readyTimer = setTimeout(() => {
        if (settled) return
        settled = true
        workerState.lastError = '常驻本地 ASR Worker 启动超时'
        try { child.kill('SIGTERM') } catch (err) { logger?.debug?.(`dsh-assistant: 终止超时 ASR Worker 异常: ${err?.message ?? err}`) }
        reject(new Error('常驻本地 ASR Worker 启动超时'))
      }, 30_000)
      readyTimer.unref?.()

      const stderrTail = []
      child.stderr?.on('data', (buf) => {
        const text = String(buf).trim()
        if (!text) return
        stderrTail.push(text)
        if (stderrTail.length > 20) stderrTail.shift()
        logger?.debug?.(`dsh-assistant: [local-asr-worker] ${text.slice(-300)}`)
      })

      const rl = createInterface({ input: child.stdout })
      workerRl = rl
      rl.on('line', (line) => {
        if (workerProc !== child) return
        let msg
        try {
          msg = JSON.parse(line)
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 忽略非 JSON ASR 行: ${err?.message ?? err}`)
          return
        }
        if (msg?.event === 'ready') {
          if (!settled) {
            settled = true
            clearTimeout(readyTimer)
            workerState.running = true
            workerState.vadLoaded = Boolean(msg.vadLoaded)
            workerState.lastActivityAt = new Date().toISOString()
            resolve(child)
          }
          return
        }
        const id = msg?.id
        if (id && pendingRpc.has(id)) {
          const entry = pendingRpc.get(id)
          pendingRpc.delete(id)
          clearTimeout(entry.timer)
          if (typeof msg.modelLoaded === 'boolean') workerState.modelLoaded = msg.modelLoaded
          workerState.lastActivityAt = new Date().toISOString()
          if (msg.ok) entry.resolve(msg)
          else entry.reject(new Error(msg.error || '常驻本地 ASR 返回失败'))
        }
      })

      child.on('error', (err) => {
        workerState.lastError = err.message
        logger?.warn?.(`dsh-assistant: 常驻本地 ASR Worker 启动异常: ${err.message}`)
        if (!settled) {
          settled = true
          clearTimeout(readyTimer)
          reject(err)
        }
        if (workerProc === child) cleanupWorkerRefs(err.message)
      })

      child.on('exit', (code, signal) => {
        try { rl.close() } catch (err) {
          logger?.debug?.(`dsh-assistant: 关闭 ASR readline 异常: ${err?.message ?? err}`)
        }
        if (workerRl === rl) workerRl = null
        const tail = stderrTail.slice(-3).join(' | ')
        const detail = `ASR Worker exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ''}`
        if (!workerStopping) {
          workerState.lastError = detail
          logger?.warn?.(`dsh-assistant: 常驻本地 ASR Worker 退出: ${detail}`)
        }
        if (!settled) {
          settled = true
          clearTimeout(readyTimer)
          reject(new Error(detail))
        }
        if (workerProc === child) cleanupWorkerRefs(detail)
      })
    })

    workerReadyPromise = readyPromise
    await readyPromise
    return child
  }

  async function sendRpc(payload, { timeout = streamRpcTimeoutMs, model } = {}) {
    const child = await ensureResidentWorker({ model })
    const stdin = child?.stdin
    if (!isWorkerAlive(child) || !stdin || !stdin.writable || stdin.destroyed || stdin.writableEnded) {
      throw new Error(`常驻本地 ASR Worker stdin 不可写 (${payload.cmd})`)
    }
    const id = `asr_${nextReqId++}`
    const wire = JSON.stringify({ ...payload, id }) + '\n'
    return new Promise((resolve, reject) => {
      const failPending = (err) => {
        const entry = pendingRpc.get(id)
        if (!entry) return
        clearTimeout(entry.timer)
        pendingRpc.delete(id)
        entry.reject(err)
      }
      const timer = setTimeout(() => {
        failPending(new Error(`常驻本地 ASR 请求超时 (${payload.cmd})`))
      }, timeout)
      timer.unref?.()
      pendingRpc.set(id, { resolve, reject, timer })
      try {
        stdin.write(wire, 'utf8', (err) => {
          if (!err) return
          logger?.debug?.(`dsh-assistant: 常驻本地 ASR 写入失败 (${payload.cmd}): ${err?.code ?? err?.message ?? err}`)
          failPending(err)
        })
      } catch (err) {
        failPending(err)
      }
    })
  }

  /** 离线整文件转写（共享串行互斥锁；优先复用常驻模型避免冷启动）。 */
  async function transcribe({
    audioPath,
    model,
    language = 'zh',
    startSec,
    durationSec,
    voiceSampleDir = null,
    useMemoryContext = true,
    signal,
  } = {}) {
    if (!audioPath) throw new Error('local-asr 需要 audioPath')
    return withAsrLock(async () => {
      if (signal?.aborted) throw new Error('本地 ASR 任务已取消')
      const cfg = store?.settings?.() ?? {}
      const py = resolvePython(cfg)
      if (!py || !existsSync(py)) {
        const err = new Error(`本地 ASR Python 环境未就绪（期望：${DEFAULT_ASR_VENV_PYTHON}）`)
        err.code = 'local_asr_unavailable'
        throw err
      }

      const chosenModel = String(model || cfg.localAsrModel || DEFAULT_LOCAL_ASR_MODEL).trim()
      const hfEndpoint = String(cfg.localAsrHfEndpoint || DEFAULT_LOCAL_ASR_HF_ENDPOINT).trim()
      const memCtx = useMemoryContext && store
        ? buildMemoryAsrContext(store)
        : { hotwords: [], context: '', asciiCanonical: new Map(), counts: { hotwords: 0 } }

      if (batchUsesResident) {
        logger?.info?.(`dsh-assistant: 复用常驻本地 ASR 转写文件（model=${chosenModel}，hotwords=${memCtx.hotwords.length}，audio=${audioPath}）`)
        const parsed = await sendRpc({
          cmd: 'transcribe_file',
          audioPath,
          model: chosenModel,
          language,
          hotwords: memCtx.hotwords,
          context: memCtx.context,
          startSec: Number.isFinite(startSec) && startSec > 0 ? startSec : null,
          durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
          ...(voiceSampleDir ? { voiceSampleDir } : {}),
        }, { timeout: timeoutMs, model: chosenModel })

        const segments = normalizeSegments(parsed.segments, memCtx)
        logger?.info?.(
          `dsh-assistant: 本地 ASR 完成（segments=${segments.length}，speech=${Math.round((parsed.speechDurationMs ?? 0) / 1000)}s，`
          + `silence=${Math.round((parsed.silenceRatio ?? 0) * 100)}%，elapsed=${parsed.timings?.totalSec ?? '?'}s）`,
        )
        return {
          ...parsed,
          segments,
          hotwordsCount: memCtx.hotwords.length,
          memoryCounts: memCtx.counts,
        }
      }

      const workDir = await mkdtemp(join(tmpdir(), 'dsh-asr-ctx-'))
      const hwFile = join(workDir, 'hotwords.json')
      try {
        await writeFile(hwFile, JSON.stringify({ hotwords: memCtx.hotwords, context: memCtx.context }), 'utf8')
        const args = [
          workerScript,
          '--audio', audioPath,
          '--model', chosenModel,
          '--language', language,
          '--hotwords-json', hwFile,
          '--hf-endpoint', hfEndpoint,
        ]
        if (Number.isFinite(startSec) && startSec > 0) args.push('--start-sec', String(startSec))
        if (Number.isFinite(durationSec) && durationSec > 0) args.push('--duration-sec', String(durationSec))
        if (voiceSampleDir) args.push('--voice-sample-dir', String(voiceSampleDir))

        logger?.info?.(`dsh-assistant: 启动本地 ASR（model=${chosenModel}，hotwords=${memCtx.hotwords.length}，audio=${audioPath}）`)
        const { stdout, stderr } = await effectiveExecFile(py, args, {
          env: { ...process.env, HF_ENDPOINT: hfEndpoint },
          timeoutMs,
          signal,
        })

        let parsed
        try {
          parsed = JSON.parse(String(stdout ?? '').trim())
        } catch (parseErr) {
          logger?.warn?.(`dsh-assistant: 本地 ASR 输出非合法 JSON: ${String(stderr ?? '').slice(-300)}`)
          throw new Error(`本地 ASR 输出解析失败: ${parseErr.message}`)
        }
        if (!parsed?.ok) {
          throw new Error(parsed?.error || '本地 ASR 返回失败')
        }

        const segments = normalizeSegments(parsed.segments, memCtx)
        logger?.info?.(
          `dsh-assistant: 本地 ASR 完成（segments=${segments.length}，speech=${Math.round((parsed.speechDurationMs ?? 0) / 1000)}s，`
          + `silence=${Math.round((parsed.silenceRatio ?? 0) * 100)}%，elapsed=${parsed.timings?.totalSec ?? '?'}s）`,
        )
        return {
          ...parsed,
          segments,
          hotwordsCount: memCtx.hotwords.length,
          memoryCounts: memCtx.counts,
        }
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch((err) => {
          logger?.debug?.(`dsh-assistant: 清理本地 ASR 临时目录失败: ${err?.message ?? err}`)
        })
      }
    })
  }

  function normalizePartialEvent(evt, memCtx, timeBaseOffsetMs = 0) {
    if (!evt || !String(evt.text ?? '').trim()) return null
    const shiftMs = Number.isFinite(Number(timeBaseOffsetMs)) && Number(timeBaseOffsetMs) > 0
      ? Math.round(Number(timeBaseOffsetMs))
      : 0
    const rawStartMs = evt.startMs != null && Number.isFinite(Number(evt.startMs)) ? Number(evt.startMs) : null
    const rawEndMs = evt.endMs != null && Number.isFinite(Number(evt.endMs)) ? Number(evt.endMs) : null
    const norm = applyEntityLexiconHints(String(evt.text).trim(), memCtx)
    return {
      type: 'partial',
      streamId: evt.streamId,
      segIndex: Number(evt.segIndex ?? 0),
      startMs: rawStartMs !== null ? rawStartMs + shiftMs : null,
      endMs: rawEndMs !== null ? rawEndMs + shiftMs : null,
      text: norm.text,
      latencyMs: evt.latencyMs ?? null,
      asrEngine: evt.asrEngine || 'qwen3-asr-1.7b',
      speakerTrackId: evt.speakerTrackId ?? null,
      ingestTier: 'fast_stream',
    }
  }

  async function openRemoteH20Stream({
    sid,
    sampleRate,
    language,
    chosenModel,
    voiceSampleDir,
    vadThreshold,
    minSpeechMs,
    minSilenceMs,
    maxUtteranceSec,
    memCtx,
    segmentOffset = 0,
    timeBaseOffsetMs = 0,
    pushedAudioMs = 0,
    onPartial = null,
    onFinal = null,
  }) {
    const baseShift = Math.max(0, Math.round(Number(timeBaseOffsetMs) || 0))
    const metaHolder = { segmentOffset, memCtx, timeBaseOffsetMs: baseShift }
    const remoteSession = await remote.openStream({
      streamId: sid,
      sampleRate,
      hotwords: memCtx.hotwords,
      context: memCtx.context,
      onPartial: (evt) => {
        const norm = normalizePartialEvent(evt, metaHolder.memCtx, metaHolder.timeBaseOffsetMs)
        if (norm) onPartial?.(norm)
      },
      ...(typeof onFinal === 'function' ? {
        onFinal: (evt) => {
          const segs = normalizeSegments([evt], metaHolder.memCtx, metaHolder.segmentOffset, metaHolder.timeBaseOffsetMs, 'qwen3-asr-1.7b')
          metaHolder.segmentOffset += segs.length
          if (segs.length) onFinal(segs)
        },
      } : {}),
    })
    const metaObj = {
      backend: 'remote_h20',
      remoteSession,
      get memCtx() { return metaHolder.memCtx },
      set memCtx(v) { metaHolder.memCtx = v },
      get segmentOffset() { return metaHolder.segmentOffset },
      set segmentOffset(v) { metaHolder.segmentOffset = v },
      get timeBaseOffsetMs() { return metaHolder.timeBaseOffsetMs },
      set timeBaseOffsetMs(v) { metaHolder.timeBaseOffsetMs = Math.max(0, Math.round(Number(v) || 0)) },
      pushedAudioMs: Math.max(baseShift, Math.round(Number(pushedAudioMs) || 0)),
      model: 'qwen3-asr-1.7b',
      localFallbackModel: chosenModel,
      sampleRate,
      language,
      voiceSampleDir,
      vadThreshold,
      minSpeechMs,
      minSilenceMs,
      maxUtteranceSec,
      fallbackFromRemote: false,
      onPartial,
      onFinal,
      openedAt: now(),
      lastRemoteRetryAt: now(),
    }
    return metaObj
  }

  async function openLocalMlxStream({
    sid,
    sampleRate,
    language,
    chosenModel,
    voiceSampleDir,
    vadThreshold,
    minSpeechMs,
    minSilenceMs,
    maxUtteranceSec,
    memCtx,
    segmentOffset = 0,
    timeBaseOffsetMs = 0,
    pushedAudioMs = 0,
    fallbackFromRemote = false,
    onPartial = null,
    onFinal = null,
    lastRemoteRetryAt = null,
  }) {
    const baseShift = Math.max(0, Math.round(Number(timeBaseOffsetMs) || 0))
    return withAsrLock(async () => {
      await sendRpc({
        cmd: 'stream_open',
        streamId: sid,
        sampleRate,
        language,
        vadThreshold,
        minSpeechMs,
        minSilenceMs,
        maxUtteranceSec,
        hotwords: memCtx.hotwords,
        context: memCtx.context,
        ...(voiceSampleDir ? { voiceSampleDir } : {}),
      }, { model: chosenModel })
      const openedAt = now()
      streamMeta.set(sid, {
        backend: 'local_mlx',
        remoteSession: null,
        memCtx,
        model: chosenModel,
        sampleRate,
        language,
        voiceSampleDir,
        vadThreshold,
        minSpeechMs,
        minSilenceMs,
        maxUtteranceSec,
        segmentOffset,
        timeBaseOffsetMs: baseShift,
        pushedAudioMs: Math.max(baseShift, Math.round(Number(pushedAudioMs) || 0)),
        fallbackFromRemote,
        onPartial,
        onFinal,
        openedAt,
        lastRemoteRetryAt: lastRemoteRetryAt ?? openedAt,
      })
      return {
        ok: true,
        streamId: sid,
        backend: 'local_mlx',
        asrEngine: 'mlx-audio',
        fallbackFromRemote,
        hotwordsCount: memCtx.hotwords.length,
      }
    })
  }

  /**
   * 打开一条实时流式转写会话：
   *  - 若私有 H20 快轨（Qwen3-ASR-1.7B · WS /v1/stream）已启用且熔断器闭合，优先走 H20（不占本机串行锁，首字 < 1s）；
   *  - 若 1.5s 内不可达/超时或断网，自动熔断并无感回落至本机常驻 MLX Worker。
   */
  async function openStream({
    streamId,
    sampleRate = 16000,
    language = 'zh',
    model,
    voiceSampleDir = null,
    useMemoryContext = true,
    vadThreshold = 0.30,
    minSpeechMs = 350,
    minSilenceMs = 700,
    maxUtteranceSec = 15,
    onPartial = null,
    onFinal = null,
  } = {}) {
    const sid = String(streamId ?? '').trim()
    if (!sid) throw new Error('openStream 需要 streamId')

    const cfg = store?.settings?.() ?? {}
    const chosenModel = String(model || cfg.localAsrModel || DEFAULT_LOCAL_ASR_MODEL).trim()
    const memCtx = useMemoryContext && store
      ? buildMemoryAsrContext(store)
      : { hotwords: [], domainEntities: [], context: '', asciiCanonical: new Map(), counts: { hotwords: 0, domainEntities: 0 } }
    const remoteCfg = remote.currentConfig()

    let fallbackFromRemote = false
    if (remote.shouldTryFastTrack()) {
      try {
        const metaObj = await openRemoteH20Stream({
          sid,
          sampleRate,
          language,
          chosenModel,
          voiceSampleDir,
          vadThreshold,
          minSpeechMs,
          minSilenceMs,
          maxUtteranceSec,
          memCtx,
          segmentOffset: 0,
          timeBaseOffsetMs: 0,
          pushedAudioMs: 0,
          onPartial,
          onFinal,
        })
        streamMeta.set(sid, metaObj)
        return {
          ok: true,
          streamId: sid,
          backend: 'remote_h20',
          asrEngine: 'qwen3-asr-1.7b',
          fallbackFromRemote: false,
          hotwordsCount: memCtx.hotwords.length,
        }
      } catch (err) {
        if (remoteCfg.mode === 'remote_h20' && !isLocalAvailable()) {
          throw err
        }
        if (remoteCfg.mode === 'remote_h20') {
          throw err
        }
        if (!isLocalAvailable()) {
          throw err
        }
        remote.noteFallback()
        fallbackFromRemote = true
        logger?.warn?.(`dsh-assistant: H20 快轨建流失败，1.5s 内无感回落本机 MLX（streamId=${sid}）: ${err?.message ?? err}`)
      }
    } else if (remoteCfg.enabled && remoteCfg.mode === 'auto' && remote.isCircuitOpen()) {
      remote.noteFallback()
      fallbackFromRemote = true
    }

    return openLocalMlxStream({
      sid,
      sampleRate,
      language,
      chosenModel,
      voiceSampleDir,
      vadThreshold,
      minSpeechMs,
      minSilenceMs,
      maxUtteranceSec,
      memCtx,
      segmentOffset: 0,
      timeBaseOffsetMs: 0,
      pushedAudioMs: 0,
      fallbackFromRemote,
      onPartial,
      onFinal,
    })
  }

  /**
   * 向已打开的实时流推送 16kHz s16le mono PCM 音频片段：
   *  - H20 快轨流直推 WebSocket/MCP（彻底绕开本机 withAsrLock，A1 离线回传零阻塞实时流）；
   *  - 若 H20 推流中途断网或异常，在 auto 模式下立即原地无缝切回本机 MLX 并重放当前帧，
   *    同时继承已推送音频时长 `timeBaseOffsetMs`，严禁 `startMs` 归零倒挂；
   *  - 若长流曾因 H20 短暂熔断回落本机 MLX，待 H20 探活恢复后在句间静音边界原地回切 H20，释放本机 GPU。
   */
  async function pushStreamPcm(streamId, pcmInput, { refreshHotwords = false } = {}) {
    const sid = String(streamId ?? '').trim()
    if (!sid) throw new Error('pushStreamPcm 需要 streamId')
    const hasBuf = Buffer.isBuffer(pcmInput)
    const pcmBase64 = hasBuf ? pcmInput.toString('base64') : String(pcmInput ?? '')
    if (!pcmBase64) return { ok: true, streamId: sid, speechActive: false, segments: [], partials: [] }

    let meta = streamMeta.get(sid)
    if (!meta) {
      await openStream({ streamId: sid })
      meta = streamMeta.get(sid)
    }

    const chunkDurMs = computePcmDurationMs(hasBuf ? pcmInput : pcmBase64, meta?.sampleRate ?? 16000)

    if (meta?.backend === 'remote_h20' && meta.remoteSession) {
      if (refreshHotwords && store) {
        meta.memCtx = buildMemoryAsrContext(store)
      }
      try {
        const res = await meta.remoteSession.sendPcm(hasBuf ? pcmInput : pcmBase64)
        const baseShift = meta.timeBaseOffsetMs ?? 0
        const segments = normalizeSegments(res.finals, meta.memCtx, meta.segmentOffset, baseShift, 'qwen3-asr-1.7b')
        meta.segmentOffset += segments.length
        meta.pushedAudioMs = (meta.pushedAudioMs ?? baseShift) + chunkDurMs
        const partials = (res.partials ?? []).map((p) => normalizePartialEvent(p, meta.memCtx, baseShift)).filter(Boolean)
        const latestPartial = normalizePartialEvent(res.latestPartial, meta.memCtx, baseShift)
        return {
          ok: true,
          streamId: sid,
          backend: 'remote_h20',
          asrEngine: 'qwen3-asr-1.7b',
          speechActive: Boolean(latestPartial || segments.length || partials.length),
          segments,
          partials,
          partial: latestPartial,
          hotwordsCount: meta.memCtx.hotwords.length,
        }
      } catch (err) {
        const remoteCfg = remote.currentConfig()
        if (remoteCfg.mode === 'remote_h20' || !isLocalAvailable()) {
          throw err
        }
        remote.noteFallback()
        const fallbackOffsetMs = Math.max(0, Math.round(meta.pushedAudioMs ?? meta.timeBaseOffsetMs ?? 0))
        logger?.warn?.(`dsh-assistant: H20 快轨推流中断，原地切换本机 MLX 续播不丢帧（streamId=${sid}，offsetMs=${fallbackOffsetMs}）: ${err?.message ?? err}`)
        await meta.remoteSession.close({ waitMs: 200 }).catch(() => {})
        await openLocalMlxStream({
          sid,
          sampleRate: meta.sampleRate ?? 16000,
          language: meta.language ?? 'zh',
          chosenModel: meta.localFallbackModel ?? (store?.settings?.()?.localAsrModel || DEFAULT_LOCAL_ASR_MODEL),
          voiceSampleDir: meta.voiceSampleDir ?? null,
          vadThreshold: meta.vadThreshold ?? 0.30,
          minSpeechMs: meta.minSpeechMs ?? 350,
          minSilenceMs: meta.minSilenceMs ?? 700,
          maxUtteranceSec: meta.maxUtteranceSec ?? 15,
          memCtx: meta.memCtx,
          segmentOffset: meta.segmentOffset ?? 0,
          timeBaseOffsetMs: fallbackOffsetMs,
          pushedAudioMs: fallbackOffsetMs,
          fallbackFromRemote: true,
          onPartial: meta.onPartial ?? null,
          onFinal: meta.onFinal ?? null,
          lastRemoteRetryAt: now(),
        })
        meta = streamMeta.get(sid)
      }
    }

    const localResult = await withAsrLock(async () => {
      let cur = streamMeta.get(sid)
      if (!cur) {
        const cfg = store?.settings?.() ?? {}
        const chosenModel = String(cfg.localAsrModel || DEFAULT_LOCAL_ASR_MODEL).trim()
        const memCtx = store
          ? buildMemoryAsrContext(store)
          : { hotwords: [], domainEntities: [], context: '', asciiCanonical: new Map(), counts: { hotwords: 0, domainEntities: 0 } }
        await sendRpc({
          cmd: 'stream_open',
          streamId: sid,
          sampleRate: 16000,
          language: 'zh',
          hotwords: memCtx.hotwords,
          context: memCtx.context,
        }, { model: chosenModel })
        cur = {
          backend: 'local_mlx',
          remoteSession: null,
          memCtx,
          model: chosenModel,
          sampleRate: 16000,
          language: 'zh',
          segmentOffset: 0,
          timeBaseOffsetMs: 0,
          pushedAudioMs: 0,
          fallbackFromRemote: false,
          openedAt: now(),
          lastRemoteRetryAt: now(),
        }
        streamMeta.set(sid, cur)
      }
      const rpcPayload = {
        cmd: 'stream_pcm',
        streamId: sid,
        pcmBase64,
        model: cur.model,
      }
      if (refreshHotwords && store) {
        cur.memCtx = buildMemoryAsrContext(store)
        rpcPayload.hotwords = cur.memCtx.hotwords
        rpcPayload.context = cur.memCtx.context
      }
      const res = await sendRpc(rpcPayload, { model: cur.model })
      const baseShift = cur.timeBaseOffsetMs ?? 0
      const segments = normalizeSegments(res.segments, cur.memCtx, cur.segmentOffset, baseShift, 'mlx-audio')
      cur.segmentOffset += segments.length
      cur.pushedAudioMs = (cur.pushedAudioMs ?? baseShift) + chunkDurMs
      return {
        ok: true,
        streamId: sid,
        backend: 'local_mlx',
        asrEngine: 'mlx-audio',
        fallbackFromRemote: Boolean(cur.fallbackFromRemote),
        speechActive: Boolean(res.speechActive),
        segments,
        partials: [],
        partial: null,
        hotwordsCount: cur.memCtx.hotwords.length,
        curRef: cur,
      }
    })

    const cur = localResult.curRef
    delete localResult.curRef

    // 若该长流此前因 H20 瞬断回落本机 MLX，待 H20 探活恢复后在句间静音边界（!speechActive）无感回切 H20
    const remoteCfg = remote.currentConfig()
    const remoteSt = remote.status()
    const canTryPromote = Boolean(
      cur
      && cur.backend === 'local_mlx'
      && cur.fallbackFromRemote
      && !localResult.speechActive
      && remoteCfg.enabled
      && remoteCfg.mode === 'auto'
      && remote.shouldTryFastTrack()
      && remoteSt.lastHealthOk === true
      && (now() - (cur.lastRemoteRetryAt ?? cur.openedAt ?? 0)) >= remoteRecoveryRetryMs,
    )
    if (canTryPromote) {
      cur.lastRemoteRetryAt = now()
      const promoteOffsetMs = Math.max(0, Math.round(cur.pushedAudioMs ?? cur.timeBaseOffsetMs ?? 0))
      try {
        const promotedMeta = await openRemoteH20Stream({
          sid,
          sampleRate: cur.sampleRate ?? 16000,
          language: cur.language ?? 'zh',
          chosenModel: cur.model,
          voiceSampleDir: cur.voiceSampleDir ?? null,
          vadThreshold: cur.vadThreshold ?? 0.30,
          minSpeechMs: cur.minSpeechMs ?? 350,
          minSilenceMs: cur.minSilenceMs ?? 700,
          maxUtteranceSec: cur.maxUtteranceSec ?? 15,
          memCtx: cur.memCtx,
          segmentOffset: cur.segmentOffset ?? 0,
          timeBaseOffsetMs: promoteOffsetMs,
          pushedAudioMs: promoteOffsetMs,
          onPartial: cur.onPartial ?? null,
          onFinal: cur.onFinal ?? null,
        })
        // 仅在远端流成功打开后关闭旧本机 MLX 流并切换 streamMeta，保证零丢帧
        let tailSegments = []
        if (workerProc) {
          tailSegments = await withAsrLock(async () => {
            if (!workerProc) return []
            const closed = await sendRpc({ cmd: 'stream_close', streamId: sid, model: cur.model }, { model: cur.model }).catch(() => ({ segments: [] }))
            return normalizeSegments(closed?.segments, cur.memCtx, promotedMeta.segmentOffset, cur.timeBaseOffsetMs ?? 0, 'mlx-audio')
          })
          promotedMeta.segmentOffset += tailSegments.length
        }
        streamMeta.set(sid, promotedMeta)
        logger?.info?.(`dsh-assistant: H20 快轨已恢复，长流原地平滑回切至 H20（streamId=${sid}，offsetMs=${promoteOffsetMs}）`)
        return {
          ...localResult,
          backend: 'remote_h20',
          asrEngine: 'qwen3-asr-1.7b',
          fallbackFromRemote: false,
          promotedToRemote: true,
          segments: tailSegments.length ? [...localResult.segments, ...tailSegments] : localResult.segments,
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 长流回切 H20 暂未就绪，保持本机 MLX 续播（streamId=${sid}）: ${err?.message ?? err}`)
      }
    }

    return localResult
  }

  /** 刷新指定实时流当前缓冲的语音段（不关闭流）。 */
  async function flushStream(streamId) {
    const sid = String(streamId ?? '').trim()
    const meta = streamMeta.get(sid)
    if (!sid || !meta) return { ok: true, streamId: sid, segments: [] }
    if (meta.backend === 'remote_h20' && meta.remoteSession) {
      const res = await meta.remoteSession.flush()
      const segments = normalizeSegments(res.finals, meta.memCtx, meta.segmentOffset, meta.timeBaseOffsetMs ?? 0, 'qwen3-asr-1.7b')
      meta.segmentOffset += segments.length
      return { ok: true, streamId: sid, backend: 'remote_h20', segments }
    }
    return withAsrLock(async () => {
      const cur = streamMeta.get(sid)
      if (!cur || !workerProc) return { ok: true, streamId: sid, segments: [] }
      const res = await sendRpc({ cmd: 'stream_flush', streamId: sid, model: cur.model }, { model: cur.model })
      const segments = normalizeSegments(res.segments, cur.memCtx, cur.segmentOffset, cur.timeBaseOffsetMs ?? 0, 'mlx-audio')
      cur.segmentOffset += segments.length
      return { ok: true, streamId: sid, backend: 'local_mlx', segments }
    })
  }

  /** 结束实时流、冲刷剩余语音并释放会话状态。 */
  async function closeStream(streamId) {
    const sid = String(streamId ?? '').trim()
    if (!sid) return { ok: true, streamId: sid, segments: [] }
    const meta = streamMeta.get(sid)
    if (meta?.backend === 'remote_h20' && meta.remoteSession) {
      streamMeta.delete(sid)
      const res = await meta.remoteSession.close()
      const segments = normalizeSegments(res.finals, meta.memCtx, meta.segmentOffset ?? 0, meta.timeBaseOffsetMs ?? 0, 'qwen3-asr-1.7b')
      return { ok: true, streamId: sid, backend: 'remote_h20', segments }
    }
    return withAsrLock(async () => {
      const cur = streamMeta.get(sid)
      streamMeta.delete(sid)
      if (!workerProc) return { ok: true, streamId: sid, segments: [] }
      const res = await sendRpc({ cmd: 'stream_close', streamId: sid, model: cur?.model }, { model: cur?.model })
      const segments = normalizeSegments(res.segments, cur?.memCtx, cur?.segmentOffset ?? 0, cur?.timeBaseOffsetMs ?? 0, 'mlx-audio')
      return { ok: true, streamId: sid, backend: 'local_mlx', segments }
    })
  }

  /**
   * H20 慢轨 5 步精修流水线（独立异步通道，绝不占用本机 MLX 串行锁）：
   * ClearerVoice 降噪/分离 → pyannote 4 分轨 → FireRedASR2-LLM 转写 → ForcedAligner 对齐 →
   * 轨道级 ERes2NetV2 (192d) 质心 → Qwen3-14B-FP8 受约束 L2 纠错 + 双端防幻觉守门。
   */
  async function refine({
    audioPath,
    audioBuffer = null,
    filename = '',
    sourceId = '',
    language = 'zh',
    asrMode = null,
    enableEnhance = null,
    enableSeparate = null,
    enableAlign = null,
    enableRefineLlm = null,
    useMemoryContext = true,
    sync = false,
    signal = null,
    timeoutMs: reqTimeoutMs = null,
    pollIntervalMs = null,
    onProgress = null,
    providerId = '',
    route = '',
    preferRoute = '',
    preferBatch = false,
  } = {}) {
    if (!audioPath && !audioBuffer) throw new Error('refine 需要 audioPath 或 audioBuffer')
    const memCtx = useMemoryContext && store
      ? buildMemoryAsrContext(store, { maxHotwords: 128, maxDomainEntities: 200 })
      : { hotwords: [], domainEntities: [], context: '', asciiCanonical: new Map(), counts: { hotwords: 0, domainEntities: 0 } }

    const res = await speechRouter.refine({
      audioPath,
      audioBuffer,
      filename,
      sourceId,
      language,
      hotwords: memCtx.hotwords,
      domainEntities: memCtx.domainEntities,
      asrMode,
      enableEnhance,
      enableSeparate,
      enableAlign,
      enableRefineLlm,
      sync,
      signal,
      timeoutMs: reqTimeoutMs,
      pollIntervalMs,
      onProgress,
      providerId,
      preferRoute: preferRoute || route,
      preferBatch: Boolean(preferBatch),
    })

    const isMeshRoute = res?.providerKind === 'compute_mesh' || res?.routeKind === 'compute_mesh'
    const ingestTier = isMeshRoute ? 'slow_refined_mesh' : 'slow_refined_h20'
    const segments = (res.segments ?? []).map((seg, idx) => {
      const norm = applyEntityLexiconHints(seg.refinedText || seg.rawText, memCtx)
      return {
        ...seg,
        index: idx + 1,
        text: norm.text,
        refinedText: norm.text,
        rawText: seg.rawText,
        ingestTier,
      }
    })

    return {
      ...res,
      backend: isMeshRoute ? 'compute_mesh' : 'remote_h20',
      engine: isMeshRoute ? 'compute-mesh-refine' : 'h20-slow-track',
      routeKind: res?.routeKind || res?.providerKind || (isMeshRoute ? 'compute_mesh' : 'remote_service'),
      providerId: res?.providerId || (isMeshRoute ? 'compute_mesh' : 'remote_service'),
      segments,
      hotwordsCount: memCtx.hotwords.length,
      domainEntitiesCount: memCtx.domainEntities.length,
      memoryCounts: memCtx.counts,
    }
  }

  /** 多条录音批量精修（优先走支持并行分片的算力网路线，否则平滑回落逐条精修）。 */
  async function refineBatch(items = [], {
    useMemoryContext = true,
    language = 'zh',
    asrMode = null,
    signal = null,
    timeoutMs: reqTimeoutMs = null,
    providerId = '',
    route = '',
    preferRoute = '',
    onItemCompleted = null,
  } = {}) {
    const list = Array.isArray(items) ? items : []
    if (!list.length) return { ok: true, mode: 'empty', results: [] }
    const memCtx = useMemoryContext && store
      ? buildMemoryAsrContext(store, { maxHotwords: 128, maxDomainEntities: 200 })
      : { hotwords: [], domainEntities: [], context: '', asciiCanonical: new Map(), counts: { hotwords: 0, domainEntities: 0 } }

    const batchRes = await speechRouter.refineBatch(list.map((item) => ({
      ...item,
      language: item.language || language,
      hotwords: item.hotwords ?? memCtx.hotwords,
      domainEntities: item.domainEntities ?? memCtx.domainEntities,
      asrMode: item.asrMode ?? asrMode,
    })), {
      language,
      hotwords: memCtx.hotwords,
      domainEntities: memCtx.domainEntities,
      asrMode,
      signal,
      timeoutMs: reqTimeoutMs,
      providerId,
      preferRoute: preferRoute || route,
      onItemCompleted: onItemCompleted
        ? async (entry) => {
            if (entry?.ok && entry?.result) {
              const isMesh = entry.result.providerKind === 'compute_mesh' || entry.result.routeKind === 'compute_mesh'
              const ingestTier = isMesh ? 'slow_refined_mesh' : 'slow_refined_h20'
              entry.result = {
                ...entry.result,
                backend: isMesh ? 'compute_mesh' : 'remote_h20',
                engine: isMesh ? 'compute-mesh-refine' : 'h20-slow-track',
                segments: (entry.result.segments ?? []).map((seg, idx) => {
                  const norm = applyEntityLexiconHints(seg.refinedText || seg.rawText, memCtx)
                  return { ...seg, index: idx + 1, text: norm.text, refinedText: norm.text, rawText: seg.rawText, ingestTier }
                }),
                hotwordsCount: memCtx.hotwords.length,
                domainEntitiesCount: memCtx.domainEntities.length,
                memoryCounts: memCtx.counts,
              }
            }
            return onItemCompleted(entry)
          }
        : null,
    })

    const normalizedResults = (batchRes?.results ?? []).map((entry) => {
      if (!entry?.ok || !entry?.result) return entry
      if (entry.result.memoryCounts) return entry
      const isMesh = entry.result.providerKind === 'compute_mesh' || entry.result.routeKind === 'compute_mesh'
      const ingestTier = isMesh ? 'slow_refined_mesh' : 'slow_refined_h20'
      return {
        ...entry,
        result: {
          ...entry.result,
          backend: isMesh ? 'compute_mesh' : 'remote_h20',
          engine: isMesh ? 'compute-mesh-refine' : 'h20-slow-track',
          segments: (entry.result.segments ?? []).map((seg, idx) => {
            const norm = applyEntityLexiconHints(seg.refinedText || seg.rawText, memCtx)
            return { ...seg, index: idx + 1, text: norm.text, refinedText: norm.text, rawText: seg.rawText, ingestTier }
          }),
          hotwordsCount: memCtx.hotwords.length,
          domainEntitiesCount: memCtx.domainEntities.length,
          memoryCounts: memCtx.counts,
        },
      }
    })

    return {
      ...batchRes,
      results: normalizedResults,
    }
  }

  /** 经通用听觉路由器提取说话人声纹向量（支持常驻远端服务与个人算力网多路线）。 */
  async function extractVoiceprint(opts = {}) {
    return speechRouter.extractVoiceprint(opts)
  }

  // 注册三条内置通用听觉路线（本机端侧 MLX / 常驻远端语音服务 / 个人算力网批处理）
  speechRouter.registerProvider(defineSpeechProvider({
    id: 'local_edge',
    name: () => '本机端侧 MLX',
    kind: 'local_edge',
    capabilities: ['stream_asr', 'batch_transcribe'],
    latencyClass: 'realtime',
    description: '本机 Apple Silicon MLX / 本地推理引擎，零外部依赖、断网离线兜底。',
    isConfigured: () => isLocalAvailable(),
    isAvailable: () => isLocalAvailable(),
    status: () => ({
      available: isLocalAvailable(),
      running: workerState.running,
      model: workerState.model ?? (store?.settings?.()?.localAsrModel || DEFAULT_LOCAL_ASR_MODEL),
      modelLoaded: workerState.modelLoaded,
      vadLoaded: workerState.vadLoaded,
      lastError: workerState.lastError,
    }),
    probeHealth: async () => ({ ok: isLocalAvailable(), model: workerState.model ?? DEFAULT_LOCAL_ASR_MODEL }),
    openStream: (inOpts) => openStream(inOpts),
    transcribe: (inOpts) => transcribe(inOpts),
  }))

  speechRouter.registerProvider(defineSpeechProvider({
    id: 'remote_service',
    name: () => remote?.currentConfig?.()?.displayName || '远端语音服务',
    kind: 'remote_service',
    capabilities: ['stream_asr', 'deep_refine', 'voiceprint_embed'],
    latencyClass: 'interactive',
    description: '常驻远端语音服务（DeepShare MCP / Streamable HTTP MCP / 直连 HTTP+WS），适合低延迟实时流与会后秒级精修。',
    isConfigured: () => Boolean(remote?.isConfigured?.()),
    isAvailable: (cap) => {
      if (cap === 'stream_asr') return Boolean(remote?.shouldTryFastTrack?.())
      if (cap === 'deep_refine') return Boolean(remote?.shouldTrySlowTrack?.())
      return Boolean(remote?.isConfigured?.() && !remote?.isCircuitOpen?.())
    },
    status: () => remote.status(),
    probeHealth: (inOpts) => remote.checkHealth(inOpts),
    openStream: (inOpts) => remote.openStream(inOpts),
    refine: (inOpts) => remote.refineAudio(inOpts),
    extractVoiceprint: (inOpts) => remote.extractVoiceprint(inOpts),
    stop: async () => { remote.stop() },
  }))

  speechRouter.registerProvider(mesh.asSpeechProvider())

  /** 主动探测 H20 网关健康与显存状态。 */
  async function probeRemoteHealth(opts = {}) {
    return remote.checkHealth(opts)
  }

  function resetRemoteCircuit() {
    remote.resetCircuit()
  }

  /** 主动卸载常驻 MLX 模型释放统一内存。 */
  async function unloadModel() {
    if (!workerProc) return { ok: true, unloaded: false }
    return withAsrLock(async () => {
      if (!workerProc) return { ok: true, unloaded: false }
      return sendRpc({ cmd: 'unload' })
    })
  }

  /** 优雅退出常驻本地 ASR Worker 与远端流/探活定时器（随 DSH / 工作台关闭）。 */
  async function stop() {
    workerStopping = true
    remote.stop()
    const remoteCloseJobs = []
    for (const [sid, meta] of [...streamMeta.entries()]) {
      if (meta?.backend === 'remote_h20' && meta.remoteSession) {
        streamMeta.delete(sid)
        remoteCloseJobs.push(meta.remoteSession.close({ waitMs: 300 }).catch(() => {}))
      }
    }
    if (remoteCloseJobs.length) await Promise.allSettled(remoteCloseJobs)

    const child = workerProc
    if (!child) return
    const stdin = child.stdin
    if (isWorkerAlive(child) && stdin && stdin.writable && !stdin.destroyed && !stdin.writableEnded) {
      try {
        const id = `asr_${nextReqId++}`
        stdin.write(JSON.stringify({ cmd: 'shutdown', id }) + '\n', 'utf8', (err) => {
          if (err) logger?.debug?.(`dsh-assistant: 发送 ASR shutdown 失败: ${err?.code ?? err?.message ?? err}`)
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 关闭常驻 ASR Worker 发送指令异常: ${err?.message ?? err}`)
      }
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        new Promise((r) => setTimeout(r, 3000)),
      ])
    }
    try {
      if (child.exitCode === null && !child.killed) child.kill('SIGTERM')
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 终止常驻 ASR Worker 异常: ${err?.message ?? err}`)
    }
    cleanupWorkerRefs('stopped')
  }

  function workerStatus() {
    const rSt = remote.status()
    const mSt = mesh.status()
    const sSt = speechRouter.status()
    const localAvail = isLocalAvailable()
    const remoteReady = Boolean(rSt.enabled && rSt.circuit !== 'open')
    const activeBackend = remoteReady
      ? 'remote_h20'
      : (localAvail ? 'local_mlx' : 'unavailable')
    const fallbackActive = Boolean(rSt.enabled && rSt.mode === 'auto' && rSt.circuit === 'open' && localAvail)
    const remoteLabel = rSt.displayName || '远端语音服务'
    return {
      available: isAvailable(),
      localAvailable: localAvail,
      backendMode: rSt.mode,
      activeBackend,
      fallbackActive,
      slowRefineEnabled: Boolean((rSt.enabled && rSt.slowRefineEnabled) || mSt.enabled),
      running: workerState.running || Boolean(remoteReady && rSt.lastHealthOk) || Boolean(mSt.enabled && mSt.available),
      model: activeBackend === 'remote_h20'
        ? `qwen3-asr-1.7b / fireredasr2-llm (${remoteLabel})`
        : (workerState.model ?? (store?.settings?.()?.localAsrModel || DEFAULT_LOCAL_ASR_MODEL)),
      localModel: workerState.model ?? (store?.settings?.()?.localAsrModel || DEFAULT_LOCAL_ASR_MODEL),
      modelLoaded: workerState.modelLoaded || Boolean(remoteReady && rSt.health?.fastReady),
      vadLoaded: workerState.vadLoaded || Boolean(remoteReady && rSt.health?.fastReady),
      activeStreams: streamMeta.size,
      activeRemoteStreams: rSt.activeRemoteStreams,
      busy: busyCount > 0 || mSt.activeJobs > 0,
      idleUnloadSec: workerState.idleUnloadSec,
      lastActivityAt: workerState.lastActivityAt,
      lastError: workerState.lastError ?? rSt.lastError ?? mSt.lastError,
      lastErrorCode: workerState.lastError ? null : (rSt.lastErrorCode ?? mSt.lastErrorCode),
      activeRefineProvider: sSt.activeByCapability?.deep_refine ?? null,
      speech: sSt,
      computeMesh: mSt,
      remote: rSt,
    }
  }

  return {
    isAvailable,
    isLocalAvailable,
    isRemoteConfigured,
    isRemoteSlowRefineAvailable,
    resolvePython,
    buildMemoryAsrContext: (opts) => buildMemoryAsrContext(store, opts),
    transcribe,
    refine,
    refineBatch,
    extractVoiceprint,
    probeRemoteHealth,
    probeSpeechHealth: (opts) => speechRouter.probeHealth(opts),
    resetRemoteCircuit,
    remoteStatus: () => remote.status(),
    speechStatus: () => speechRouter.status(),
    meshPoolStatus: (opts) => mesh.listPool(opts),
    registerSpeechProvider: (spec) => speechRouter.registerProvider(spec),
    speechRouter,
    listMcpTools: (opts) => remote.listMcpTools(opts),
    callMcpTool: (name, args, opts) => remote.callMcpTool(name, args, opts),
    readMcpResource: (uri, opts) => remote.readMcpResource(uri, opts),
    dstnSendEmailCode: (email) => remote.dstnSendEmailCode(email),
    dstnVerifyEmailCode: (opts) => remote.dstnVerifyEmailCode(opts),
    dstnPairMcp: (code, opts) => remote.dstnPairMcp(code, opts),
    dstnListDirectory: (opts) => remote.dstnListDirectory(opts),
    dshListMcpServices: (opts) => remote.dshListMcpServices(opts),
    dshConnectMcpService: (opts) => remote.dshConnectMcpService(opts),
    dshPairMcpService: (code) => remote.dshPairMcpService(code),
    openStream,
    pushStreamPcm,
    flushStream,
    closeStream,
    unloadModel,
    workerStatus,
    stop,
  }
}
