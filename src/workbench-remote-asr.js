/**
 * workbench-remote-asr —— 私有 NVIDIA H20 语音中枢客户端（快慢双轨 + 熔断自愈 + 零密钥泄露 + 0-LLM 防幻觉守门）。
 *
 * 对齐远端 `ear-orchestrator`（:8100，经加密隧道映射本机 127.0.0.1:18100）契约：
 *  - GET  /v1/health             实时显存、快轨/慢轨/纠错/编排就绪态与队列深度
 *  - WS   /v1/stream             快轨真流式（Qwen3-ASR-1.7B，200ms 16kHz s16le PCM，首字 < 1s，禁建 pending）
 *  - POST /v1/refine             慢轨 5 步精修流水线（ClearerVoice + pyannote 4 + FireRedASR2-LLM + ForcedAligner + ERes2NetV2 + Qwen3-14B-FP8）
 *  - GET  /v1/refine/{jobId}     轮询异步精修结果（轨道级 192 维质心 + 字级时间戳 + rawText/refinedText）
 *  - POST /v1/voiceprint/embed   单段音频提取 192 维 ERes2NetV2 声纹向量（用于存量档案平滑迁移）
 *
 * 安全与隐私红线：
 *  1. Bearer Token 与 HMAC Secret 仅存本机 `0600` 密钥文件（默认 `~/.config/dsh-assistant/ear-remote.json`），
 *     绝不写入 SQLite `settings_json`、日志或任何 HTTP/Tool 返回体。
 *  2. 若配置了 HMAC Secret，请求头自动附加 `X-Ear-Timestamp` + `X-Ear-Signature`，并强制校验响应签名。
 *  3. 回流精修信封经过本机 0-LLM 结构白名单 + 确定性编辑距离防幻觉守门（>25% 编辑率或 >20% 长度变化自动回退 rawText），
 *     且绝不接受远端声明的 `authority` 或 `isOwner`（说话人权威只由本机声纹主库裁决）。
 */

import { execFile } from 'node:child_process'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  DEFAULT_DSTN_PLATFORM_URL,
  DEFAULT_DSTN_SERVICE_ID,
  MCP_AUDIO_CHUNK_RAW_BYTES,
  createDshHostMcpTransport,
  createDstnMcpTransport,
  createMcpStreamableHttpTransport,
} from './workbench-dstn-mcp.js'

export const DEFAULT_REMOTE_ASR_BASE_URL = 'http://127.0.0.1:18100'
export const DEFAULT_REMOTE_ASR_FAST_TIMEOUT_MS = 1500
export const DEFAULT_REMOTE_ASR_HEALTH_PROBE_MS = 30_000
export const DEFAULT_REMOTE_ASR_SLOW_TIMEOUT_MS = 600_000
export const DEFAULT_REMOTE_ASR_SLOW_POLL_MS = 1500
export const DEFAULT_REMOTE_ASR_SECRET_PATH = join(homedir(), '.config', 'dsh-assistant', 'ear-remote.json')
export const DEFAULT_SPEECH_EMBEDDING_ENGINE = '3dspeaker-eres2netv2-zh-192'
export const H20_EMBEDDING_ENGINE = DEFAULT_SPEECH_EMBEDDING_ENGINE
export const FAST_STREAM_FRAME_BYTES = 6400 // 200ms @ 16kHz mono s16le PCM
export const DEFAULT_REFINE_WINDOW_SEC = 1080 // 18 分钟窗口（32kbps Opus ≈ 4.3 MB，稳居 32 MB 上传上限与 1 MB MCP 响应上限之内）
export const DEFAULT_COMPRESS_THRESHOLD_BYTES = 512 * 1024 // >= 512 KiB 的 WAV/大音频经本机 ffmpeg 压为 32kbps Opus 再上传
export const DEFAULT_MCP_MAX_UPLOAD_BYTES = 24 * 1024 * 1024 // 单次 MCP 上传安全上限（留足余量低于 H20 32 MB 限额）

const PROMPT_CONTROL_TAG_RE = /<\/?(?:system|system-reminder|assistant|user|tool_call|tool_response|function_calls|instructions)\b[^>]*>|<\|[^|]{1,40}\|>/giu
const PUNCT_SPACE_RE = /[\s，。！？、；：,.!?;:"'“”‘’()（）[\]【】\-—…]+/gu

export function fingerprintSecret(secret) {
  const s = String(secret ?? '').trim()
  if (!s) return null
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12)
}

export function resolveRemoteAsrSecretPath(explicitPath = '') {
  const direct = String(explicitPath ?? '').trim()
  if (direct) return direct
  const fromEnv = String(process.env.DSH_EAR_SECRET_PATH ?? '').trim()
  if (fromEnv) return fromEnv
  return DEFAULT_REMOTE_ASR_SECRET_PATH
}

/** 读取本机 `0600` 远端语音密钥文件（严禁在日志或返回体中打印明文）。 */
export function readRemoteAsrSecrets(secretPath = '', { ignoreEnv = false } = {}) {
  const path = resolveRemoteAsrSecretPath(secretPath)
  let fileData = null
  if (path && existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed && typeof parsed === 'object') fileData = parsed
    } catch {
      fileData = null
    }
  }
  const fileToken = String(fileData?.apiToken ?? fileData?.EAR_API_TOKEN ?? '').trim()
  const fileHmac = String(fileData?.hmacSecret ?? fileData?.EAR_HMAC_SECRET ?? '').trim()
  const fileDstnToken = String(fileData?.dstnToken ?? fileData?.DSTN_TOKEN ?? '').trim()
  const fileDstnSessionToken = String(fileData?.dstnSessionToken ?? '').trim()
  const fileDstnConsumerId = String(fileData?.dstnConsumerId ?? '').trim()
  const fileDstnEmail = String(fileData?.dstnEmail ?? '').trim()
  const fileDstnIntegrationId = String(fileData?.dstnIntegrationId ?? '').trim()
  const envToken = ignoreEnv ? '' : String(process.env.EAR_API_TOKEN ?? '').trim()
  const envHmac = ignoreEnv ? '' : String(process.env.EAR_HMAC_SECRET ?? '').trim()
  const envDstnToken = ignoreEnv ? '' : String(process.env.DSTN_CONSUMER_TOKEN ?? process.env.EAR_DSTN_TOKEN ?? '').trim()

  const apiToken = fileToken || envToken
  const hmacSecret = fileHmac || envHmac
  const dstnToken = fileDstnToken || envDstnToken
  const dstnSessionToken = fileDstnSessionToken
  const dstnConsumerId = fileDstnConsumerId
  const dstnEmail = fileDstnEmail
  const dstnIntegrationId = fileDstnIntegrationId
  const source = (fileToken || fileHmac || fileDstnToken) ? 'file' : ((envToken || envHmac || envDstnToken) ? 'env' : 'none')
  return {
    secretPath: path,
    apiToken,
    hmacSecret,
    dstnToken,
    dstnSessionToken,
    dstnConsumerId,
    dstnEmail,
    dstnIntegrationId,
    source,
    updatedAt: fileData?.updatedAt ?? null,
  }
}

/** 原子写入本机 `0600` 远端语音密钥文件；仅返回脱敏指纹与状态。 */
export function writeRemoteAsrSecrets(secretPath = '', patch = {}) {
  const path = resolveRemoteAsrSecretPath(secretPath)
  const current = readRemoteAsrSecrets(path, { ignoreEnv: true })
  const nextToken = 'apiToken' in patch
    ? String(patch.apiToken ?? '').trim()
    : current.apiToken
  const nextHmac = 'hmacSecret' in patch
    ? String(patch.hmacSecret ?? '').trim()
    : current.hmacSecret
  const nextDstnToken = 'dstnToken' in patch
    ? String(patch.dstnToken ?? '').trim()
    : current.dstnToken
  const nextDstnSessionToken = 'dstnSessionToken' in patch
    ? String(patch.dstnSessionToken ?? '').trim()
    : current.dstnSessionToken
  const nextDstnConsumerId = 'dstnConsumerId' in patch
    ? String(patch.dstnConsumerId ?? '').trim()
    : current.dstnConsumerId
  const nextDstnEmail = 'dstnEmail' in patch
    ? String(patch.dstnEmail ?? '').trim()
    : current.dstnEmail
  const nextDstnIntegrationId = 'dstnIntegrationId' in patch
    ? String(patch.dstnIntegrationId ?? '').trim()
    : current.dstnIntegrationId
  const updatedAt = new Date().toISOString()

  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch (chmodErr) {
    if (process.platform !== 'win32') throw chmodErr
  }

  const payload = {
    schemaVersion: 2,
    apiToken: nextToken,
    hmacSecret: nextHmac,
    dstnToken: nextDstnToken,
    dstnSessionToken: nextDstnSessionToken,
    dstnConsumerId: nextDstnConsumerId,
    dstnEmail: nextDstnEmail,
    dstnIntegrationId: nextDstnIntegrationId,
    updatedAt,
  }
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch (chmodErr) {
    if (process.platform !== 'win32') throw chmodErr
  }

  return inspectRemoteAsrSecrets(path, { ignoreEnv: true })
}

/** 返回完全脱敏的远端密钥摘要（绝不含明文）。 */
export function inspectRemoteAsrSecrets(secretPath = '', { ignoreEnv = false } = {}) {
  const s = readRemoteAsrSecrets(secretPath, { ignoreEnv })
  return {
    secretPath: s.secretPath,
    hasToken: Boolean(s.apiToken),
    tokenFingerprint: fingerprintSecret(s.apiToken),
    hasHmacSecret: Boolean(s.hmacSecret),
    hmacFingerprint: fingerprintSecret(s.hmacSecret),
    hasDstnToken: Boolean(s.dstnToken),
    dstnTokenFingerprint: fingerprintSecret(s.dstnToken),
    dstnConsumerId: s.dstnConsumerId || null,
    dstnEmail: s.dstnEmail || null,
    source: s.source,
    updatedAt: s.updatedAt,
  }
}

export function redactRemoteAsrText(input, secrets = {}) {
  let out = String(input ?? '')
  for (const val of [secrets?.apiToken, secrets?.hmacSecret, secrets?.dstnToken, secrets?.dstnSessionToken]) {
    const s = String(val ?? '').trim()
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED]')
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  out = out.replace(/([?&]token=)[^&\s]+/gi, '$1[REDACTED]')
  return out
}

/** 构造与 H20 `app/auth.py` 完全对齐的请求 HMAC-SHA256 签名头。 */
export function signEarRequest({ method = 'POST', path = '/', bodyBytes = null, hmacSecret = '', nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const secret = String(hmacSecret ?? '').trim()
  if (!secret) return {}
  const ts = String(Math.floor(Number(nowSec) || Math.floor(Date.now() / 1000)))
  const cleanMethod = String(method || 'POST').toUpperCase()
  const cleanPath = String(path || '/').split('?')[0]
  let payload = `${cleanMethod}\n${cleanPath}\n${ts}\n`
  if (bodyBytes && bodyBytes.length > 0) {
    payload += createHash('sha256').update(bodyBytes).digest('hex')
  }
  const sig = createHmac('sha256', secret).update(payload, 'utf8').digest('hex')
  return {
    'X-Ear-Timestamp': ts,
    'X-Ear-Signature': sig,
  }
}

function safeHexEqual(a, b) {
  const left = Buffer.from(String(a ?? '').trim().toLowerCase(), 'utf8')
  const right = Buffer.from(String(b ?? '').trim().toLowerCase(), 'utf8')
  if (!left.length || left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 校验 H20 `signed_json_response` 返回的 `X-Ear-Timestamp` + `X-Ear-Signature`。 */
export function verifyEarResponse({
  rawBodyBytes = null,
  rawBodyText = '',
  headers = null,
  hmacSecret = '',
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
} = {}) {
  const secret = String(hmacSecret ?? '').trim()
  if (!secret) return { ok: true, skipped: true }

  const getHeader = (name) => {
    if (!headers) return ''
    if (typeof headers.get === 'function') return String(headers.get(name) ?? '')
    const lower = name.toLowerCase()
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return String(v ?? '')
    }
    return ''
  }

  const ts = getHeader('x-ear-timestamp').trim()
  const sig = getHeader('x-ear-signature').trim()
  if (!ts || !sig) {
    return { ok: false, reason: 'missing_hmac_headers' }
  }
  const parsedTs = Number(ts)
  if (!Number.isFinite(parsedTs)) {
    return { ok: false, reason: 'invalid_hmac_timestamp' }
  }
  if (Math.abs(Number(nowSec) - parsedTs) > maxSkewSec) {
    return { ok: false, reason: 'hmac_timestamp_skew' }
  }

  const bodyBuf = Buffer.isBuffer(rawBodyBytes)
    ? rawBodyBytes
    : Buffer.from(String(rawBodyText ?? ''), 'utf8')
  const mac = createHmac('sha256', secret)
  mac.update(`${ts}\n`, 'utf8')
  mac.update(bodyBuf)
  const expected = mac.digest('hex')
  if (!safeHexEqual(sig, expected)) {
    return { ok: false, reason: 'invalid_hmac_signature' }
  }
  return { ok: true, skipped: false }
}

/** 字符级 Levenshtein 编辑距离（按 Unicode 码点计算，O(min(m,n)) 空间）。 */
export function levenshteinDistance(a, b) {
  const sa = [...String(a ?? '')]
  const sb = [...String(b ?? '')]
  if (sa.length === 0) return sb.length
  if (sb.length === 0) return sa.length
  // 防止极端超长异常字符串造成 O(n^2) CPU 尖刺
  if (sa.length > 600 || sb.length > 600) {
    return Math.abs(sa.length - sb.length) + Math.max(sa.length, sb.length)
  }
  let prev = new Array(sb.length + 1)
  let curr = new Array(sb.length + 1)
  for (let j = 0; j <= sb.length; j += 1) prev[j] = j
  for (let i = 1; i <= sa.length; i += 1) {
    curr[0] = i
    for (let j = 1; j <= sb.length; j += 1) {
      const cost = sa[i - 1] === sb[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[sb.length]
}

/** 本机侧 0-LLM 防幻觉与防提示词注入守门器（与 H20 端双保险对齐）。 */
export function validateRefinedTextClient(rawText, refinedText, {
  maxCharEditRatio = 0.25,
  maxLenChangeRatio = 0.20,
} = {}) {
  const raw = String(rawText ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim()
  const ref = String(refinedText ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim()
  if (!raw || !ref) {
    return { text: raw, rejected: false, charEditRatio: 0, lenChangeRatio: 0 }
  }
  const normRaw = raw.replace(PUNCT_SPACE_RE, '')
  const normRef = ref.replace(PUNCT_SPACE_RE, '')
  const denom = Math.max([...normRaw].length, 1)
  const dist = levenshteinDistance(normRaw, normRef)
  const charEditRatio = Number((dist / denom).toFixed(4))
  const lenChangeRatio = Number((Math.abs([...normRef].length - [...normRaw].length) / denom).toFixed(4))
  if (charEditRatio > maxCharEditRatio || lenChangeRatio > maxLenChangeRatio) {
    return { text: raw, rejected: true, charEditRatio, lenChangeRatio }
  }
  return { text: ref, rejected: false, charEditRatio, lenChangeRatio }
}

/** 对 H20 慢轨精修回流信封执行严格白名单结构校验 + 本机防幻觉守门（绝不信任远端权威字段）。 */
export function sanitizeRefineEnvelope(raw, {
  maxSegments = 5000,
  maxTracks = 64,
  maxCharEditRatio = 0.25,
  maxLenChangeRatio = 0.20,
} = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('H20 精修返回体结构无效')
  }
  const embeddingEngine = String(raw.embeddingEngine || H20_EMBEDDING_ENGINE).trim() || H20_EMBEDDING_ENGINE

  const rawTracks = Array.isArray(raw.tracks) ? raw.tracks.slice(0, maxTracks) : []
  const tracks = []
  for (const tr of rawTracks) {
    if (!tr || typeof tr !== 'object') continue
    const trackId = String(tr.trackId ?? '').trim()
    if (!trackId) continue
    const vec = Array.isArray(tr.embedding192)
      ? tr.embedding192.map((v) => Number(v)).filter((v) => Number.isFinite(v))
      : []
    const bestStart = Number.isFinite(Number(tr.bestSampleStartMs)) ? Math.max(0, Math.round(Number(tr.bestSampleStartMs))) : 0
    const bestEnd = Number.isFinite(Number(tr.bestSampleEndMs)) ? Math.max(bestStart, Math.round(Number(tr.bestSampleEndMs))) : bestStart
    tracks.push({
      trackId,
      embeddingEngine: String(tr.embeddingEngine || embeddingEngine).trim() || embeddingEngine,
      embedding192: vec.length === 192 ? vec : [],
      bestSampleStartMs: bestStart,
      bestSampleEndMs: bestEnd,
      speechSec: Number.isFinite(Number(tr.speechSec)) ? Math.max(0, Number(tr.speechSec)) : 0,
      pureSegmentsUsed: Number.isFinite(Number(tr.pureSegmentsUsed)) ? Math.max(0, Math.round(Number(tr.pureSegmentsUsed))) : 0,
      avgSnrDb: Number.isFinite(Number(tr.avgSnrDb)) ? Number(tr.avgSnrDb) : 0,
    })
  }

  const rawSegments = Array.isArray(raw.segments) ? raw.segments.slice(0, maxSegments) : []
  const segments = []
  let guardrailRejectedCount = 0
  let totalEditCount = 0
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]
    if (!seg || typeof seg !== 'object') continue
    const rawText = String(seg.rawText ?? seg.text ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim()
    if (!rawText) continue
    const candidateRefined = String(seg.refinedText ?? rawText).trim()
    const checked = validateRefinedTextClient(rawText, candidateRefined, {
      maxCharEditRatio,
      maxLenChangeRatio,
    })
    const serverRejected = Boolean(seg.guardrailRejected)
    const guardrailRejected = serverRejected || checked.rejected
    if (guardrailRejected) guardrailRejectedCount += 1

    const startMs = Number.isFinite(Number(seg.startMs)) ? Math.max(0, Math.round(Number(seg.startMs))) : null
    const endMs = Number.isFinite(Number(seg.endMs)) ? Math.max(startMs ?? 0, Math.round(Number(seg.endMs))) : null
    const rawWords = Array.isArray(seg.words) ? seg.words.slice(0, 500) : []
    const words = rawWords
      .filter((w) => w && typeof w === 'object' && String(w.word ?? w.text ?? '').trim())
      .map((w) => ({
        word: String(w.word ?? w.text).trim().slice(0, 40),
        startMs: Number.isFinite(Number(w.startMs)) ? Math.max(0, Math.round(Number(w.startMs))) : null,
        endMs: Number.isFinite(Number(w.endMs)) ? Math.max(0, Math.round(Number(w.endMs))) : null,
      }))
    const rawEdits = !guardrailRejected && Array.isArray(seg.edits) ? seg.edits.slice(0, 20) : []
    const edits = rawEdits
      .filter((e) => e && typeof e === 'object' && e.from && e.to)
      .map((e) => ({
        from: String(e.from).slice(0, 60),
        to: String(e.to).slice(0, 60),
        reason: String(e.reason ?? '').slice(0, 80),
      }))
    totalEditCount += edits.length

    segments.push({
      index: segments.length + 1,
      trackId: String(seg.trackId ?? '').trim() || 'SPK_00',
      startMs,
      endMs,
      rawText,
      refinedText: checked.text,
      text: checked.text,
      asrEngine: String(seg.asrEngine || 'fireredasr2-llm').trim() || 'fireredasr2-llm',
      overlap: Boolean(seg.overlap),
      confidence: Number.isFinite(Number(seg.confidence)) ? Number(seg.confidence) : null,
      words,
      edits,
      guardrailRejected,
      ...(checked.rejected ? { clientGuardrailRejected: true } : {}),
      guardrailMetrics: {
        charEditRatio: checked.charEditRatio,
        lenChangeRatio: checked.lenChangeRatio,
      },
    })
  }

  return {
    ok: true,
    status: String(raw.status || 'completed'),
    sourceId: String(raw.sourceId ?? ''),
    durationSec: Number.isFinite(Number(raw.durationSec)) ? Number(raw.durationSec) : null,
    rtf: Number.isFinite(Number(raw.rtf)) ? Number(raw.rtf) : null,
    enhanceModel: raw.enhanceModel ? String(raw.enhanceModel) : null,
    enhanceFallback: Boolean(raw.enhanceFallback),
    overlapSeparatedCount: Number.isFinite(Number(raw.overlapSeparatedCount)) ? Number(raw.overlapSeparatedCount) : 0,
    embeddingEngine,
    zeroDiskAudioPolicy: raw.zeroDiskAudioPolicy !== false,
    timings: raw.timings && typeof raw.timings === 'object' ? { ...raw.timings } : null,
    tracks,
    segments,
    guardrailRejectedCount,
    totalEditCount,
  }
}

function l2NormalizeVec(vec) {
  let normSq = 0
  for (let i = 0; i < vec.length; i += 1) normSq += vec[i] * vec[i]
  const norm = Math.sqrt(normSq)
  if (!Number.isFinite(norm) || norm <= 1e-12) return vec.slice()
  return vec.map((v) => v / norm)
}

function vecCosineSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return -1
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na * nb)
  return denom > 1e-12 ? dot / denom : -1
}

function sampleQualityScore(startMs, endMs, avgSnrDb = 0) {
  const durSec = Math.max(0, (Number(endMs ?? 0) - Number(startMs ?? 0)) / 1000)
  const durBonus = durSec >= 3.5 && durSec <= 8 ? 20 : (durSec >= 2 ? 10 : durSec * 2)
  return durBonus + (Number.isFinite(Number(avgSnrDb)) ? Number(avgSnrDb) : 0)
}

/**
 * 将长音频分窗慢轨精修的多个窗口信封无缝拼接为单一完整信封：
 *  - 所有段与字级时间戳精确平移 `offsetMs`；
 *  - 跨窗口通过 192 维 ERes2NetV2 质心余弦相似度（默认 >= 0.72）自动归并同一说话人轨道，
 *    按有效语音时长加权平均质心并挑选最优 4–6 秒试听片段起止时间。
 */
export function mergeWindowedRefineEnvelopes(windowResults, { sourceId = '', cosineThreshold = 0.72 } = {}) {
  const list = Array.isArray(windowResults) ? windowResults.filter((w) => w?.envelope) : []
  if (!list.length) {
    return sanitizeRefineEnvelope({ ok: true, status: 'completed', sourceId, tracks: [], segments: [] })
  }
  if (list.length === 1 && !list[0].offsetMs) {
    return { ...list[0].envelope, sourceId: sourceId || list[0].envelope.sourceId }
  }

  const globalTracks = []
  const mergedSegments = []
  let totalDurationSec = 0
  let overlapSeparatedCount = 0
  let guardrailRejectedCount = 0
  let totalEditCount = 0
  let enhanceModel = null
  let enhanceFallback = false
  let embeddingEngine = H20_EMBEDDING_ENGINE
  let zeroDiskAudioPolicy = true
  const mergedTimings = {}

  for (const item of list) {
    const offsetMs = Math.max(0, Math.round(Number(item.offsetMs ?? 0)))
    const env = item.envelope
    if (Number.isFinite(Number(env.durationSec))) totalDurationSec += Number(env.durationSec)
    overlapSeparatedCount += Number(env.overlapSeparatedCount ?? 0)
    guardrailRejectedCount += Number(env.guardrailRejectedCount ?? 0)
    totalEditCount += Number(env.totalEditCount ?? 0)
    if (!enhanceModel && env.enhanceModel) enhanceModel = env.enhanceModel
    if (env.enhanceFallback) enhanceFallback = true
    if (env.embeddingEngine) embeddingEngine = env.embeddingEngine
    if (env.zeroDiskAudioPolicy === false) zeroDiskAudioPolicy = false
    if (env.timings && typeof env.timings === 'object') {
      for (const [k, v] of Object.entries(env.timings)) {
        if (Number.isFinite(Number(v))) mergedTimings[k] = Number(mergedTimings[k] ?? 0) + Number(v)
      }
    }

    const trackMap = new Map()
    for (const tr of Array.isArray(env.tracks) ? env.tracks : []) {
      const localId = String(tr.trackId ?? '').trim()
      if (!localId) continue
      const emb = Array.isArray(tr.embedding192) && tr.embedding192.length ? l2NormalizeVec(tr.embedding192) : []
      const weight = Math.max(1, Number(tr.speechSec ?? 0) || Number(tr.pureSegmentsUsed ?? 1))
      const shiftedStart = Number.isFinite(Number(tr.bestSampleStartMs)) ? Math.max(0, Math.round(Number(tr.bestSampleStartMs)) + offsetMs) : offsetMs
      const shiftedEnd = Number.isFinite(Number(tr.bestSampleEndMs)) ? Math.max(shiftedStart, Math.round(Number(tr.bestSampleEndMs)) + offsetMs) : shiftedStart
      const clipScore = sampleQualityScore(shiftedStart, shiftedEnd, tr.avgSnrDb)

      let bestTarget = null
      let bestSim = -1
      if (emb.length) {
        for (const gt of globalTracks) {
          if (!gt.embedding192.length) continue
          const sim = vecCosineSim(emb, gt.embedding192)
          if (sim >= cosineThreshold && sim > bestSim) {
            bestSim = sim
            bestTarget = gt
          }
        }
      }

      if (bestTarget) {
        const w1 = bestTarget.weight
        const w2 = weight
        const nextEmb = l2NormalizeVec(bestTarget.embedding192.map((v, idx) => (v * w1 + emb[idx] * w2) / (w1 + w2)))
        bestTarget.embedding192 = nextEmb
        bestTarget.avgSnrDb = ((bestTarget.avgSnrDb * w1) + (Number(tr.avgSnrDb ?? 0) * w2)) / (w1 + w2)
        bestTarget.weight = w1 + w2
        bestTarget.speechSec += Number(tr.speechSec ?? 0)
        bestTarget.pureSegmentsUsed += Number(tr.pureSegmentsUsed ?? 0)
        if (clipScore > bestTarget.bestSampleScore) {
          bestTarget.bestSampleStartMs = shiftedStart
          bestTarget.bestSampleEndMs = shiftedEnd
          bestTarget.bestSampleScore = clipScore
        }
        trackMap.set(localId, bestTarget.trackId)
      } else {
        const globalId = `SPK_${String(globalTracks.length).padStart(2, '0')}`
        globalTracks.push({
          trackId: globalId,
          embedding192: emb,
          embeddingEngine: tr.embeddingEngine || embeddingEngine,
          bestSampleStartMs: shiftedStart,
          bestSampleEndMs: shiftedEnd,
          speechSec: Number(tr.speechSec ?? 0),
          pureSegmentsUsed: Number(tr.pureSegmentsUsed ?? 0),
          avgSnrDb: Number(tr.avgSnrDb ?? 0),
          weight,
          bestSampleScore: clipScore,
        })
        trackMap.set(localId, globalId)
      }
    }

    for (const seg of Array.isArray(env.segments) ? env.segments : []) {
      const mappedTrack = trackMap.get(seg.trackId) ?? seg.trackId
      const startMs = seg.startMs != null ? seg.startMs + offsetMs : null
      const endMs = seg.endMs != null ? seg.endMs + offsetMs : null
      const words = Array.isArray(seg.words)
        ? seg.words.map((w) => ({
          ...w,
          startMs: w.startMs != null ? w.startMs + offsetMs : null,
          endMs: w.endMs != null ? w.endMs + offsetMs : null,
        }))
        : []
      mergedSegments.push({
        ...seg,
        index: mergedSegments.length + 1,
        trackId: mappedTrack,
        startMs,
        endMs,
        words,
      })
    }
  }

  const totalComputeSec = Number(mergedTimings.totalSec ?? mergedTimings.total ?? 0)
  return {
    ok: true,
    status: 'completed',
    sourceId: sourceId || list[0].envelope.sourceId || '',
    durationSec: totalDurationSec > 0 ? Number(totalDurationSec.toFixed(2)) : null,
    rtf: totalDurationSec > 0 && totalComputeSec > 0 ? Number((totalComputeSec / totalDurationSec).toFixed(3)) : list[0].envelope.rtf ?? null,
    enhanceModel,
    enhanceFallback,
    overlapSeparatedCount,
    embeddingEngine,
    zeroDiskAudioPolicy,
    timings: Object.keys(mergedTimings).length ? { ...mergedTimings, windowCount: list.length } : { windowCount: list.length },
    tracks: globalTracks.map(({ weight: _w, bestSampleScore: _s, ...rest }) => rest),
    segments: mergedSegments,
    guardrailRejectedCount,
    totalEditCount,
    windowCount: list.length,
  }
}

function runExecFileAsync(bin, args, { timeoutMs = 120_000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr
        reject(err)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    child?.unref?.()
  })
}

export async function probeAudioDurationSec(audioPath, { execImpl = runExecFileAsync, ffprobeBin = 'ffprobe', signal = null, logger = console } = {}) {
  try {
    const { stdout } = await execImpl(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      audioPath,
    ], { timeoutMs: 10_000, signal })
    const parsed = Number.parseFloat(String(stdout ?? '').trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  } catch (err) {
    logger?.debug?.(`dsh-assistant: ffprobe 读取音频时长跳过（${basename(audioPath)}）: ${err?.message ?? err}`)
  }
  return null
}

export async function transcodeAudioWindowToOpus({
  audioPath,
  outPath,
  startSec = null,
  durationSec = null,
  bitrateKbps = 32,
  execImpl = runExecFileAsync,
  ffmpegBin = 'ffmpeg',
  signal = null,
} = {}) {
  const args = ['-v', 'error', '-y']
  if (Number.isFinite(Number(startSec)) && Number(startSec) > 0) {
    args.push('-ss', String(Number(startSec)))
  }
  if (Number.isFinite(Number(durationSec)) && Number(durationSec) > 0) {
    args.push('-t', String(Number(durationSec)))
  }
  args.push(
    '-i', audioPath,
    '-vn',
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'libopus',
    '-b:a', `${Math.max(16, Math.min(64, Number(bitrateKbps) || 32))}k`,
    '-vbr', 'on',
    '-application', 'voip',
    '-f', 'ogg',
    outPath,
  )
  await execImpl(ffmpegBin, args, { timeoutMs: 120_000, signal })
  return readFile(outPath)
}

export function normalizeBaseUrl(raw) {
  const s = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!s) return ''
  try {
    const parsed = new URL(s)
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export function toWebSocketStreamUrl(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl)
  if (!clean) return ''
  return clean.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:') + '/v1/stream'
}

export function guessAudioMime(filename) {
  const lower = String(filename ?? '').toLowerCase()
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.ogg') || lower.endsWith('.opus')) return 'audio/ogg'
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.flac')) return 'audio/flac'
  return 'application/octet-stream'
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(10, Number(ms) || 100))
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function combineSignals(timeoutMs, externalSignal) {
  const signals = []
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    signals.push(AbortSignal.timeout(Math.max(50, Math.round(Number(timeoutMs)))))
  }
  if (externalSignal && typeof externalSignal === 'object') {
    signals.push(externalSignal)
  }
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

/**
 * 从 store.settings() 统一解析远端 H20 配置（兼容 audioSources.remoteAsr 与顶层别名）。
 */
export function resolveRemoteAsrConfig(settings = {}, { secretPath = '', ignoreEnv = false, routeScope = 'auto', hostToolsAvailable = false } = {}) {
  const scope = ['direct', 'dstn', 'auto'].includes(String(routeScope ?? 'auto').trim().toLowerCase())
    ? String(routeScope ?? 'auto').trim().toLowerCase()
    : 'auto'
  const nested = settings?.audioSources?.remoteAsr ?? {}
  const rawMode = String(
    nested.mode
    ?? settings?.audioSources?.speech?.mode
    ?? settings?.asrBackendMode
    ?? 'auto',
  ).trim().toLowerCase()
  const canonicalLegacyMode = rawMode === 'remote_service'
    ? 'remote_h20'
    : (rawMode === 'local_edge' ? 'local_mlx' : rawMode)
  const mode = ['auto', 'remote_h20', 'local_mlx'].includes(canonicalLegacyMode) ? canonicalLegacyMode : 'auto'
  const displayName = String(
    nested.displayName
    ?? nested.label
    ?? settings?.audioSources?.speech?.remoteServiceLabel
    ?? '',
  ).trim() || '远端语音服务'

  const envUrl = ignoreEnv ? '' : String(process.env.EAR_BASE_URL ?? '').trim()
  const envMcpUrl = ignoreEnv ? '' : String(process.env.EAR_MCP_URL ?? '').trim()
  const envDstnPlatformUrl = ignoreEnv ? '' : String(process.env.EAR_DSTN_PLATFORM_URL ?? '').trim()
  const configuredUrl = String(
    nested.baseUrl
    ?? settings?.remoteAsrBaseUrl
    ?? '',
  ).trim()
  const configuredMcpUrl = String(
    nested.mcpUrl
    ?? settings?.remoteAsrMcpUrl
    ?? '',
  ).trim()
  const baseUrl = normalizeBaseUrl(configuredUrl || envUrl || DEFAULT_REMOTE_ASR_BASE_URL)
  const mcpUrl = normalizeBaseUrl(configuredMcpUrl || envMcpUrl || (/\/mcp(?:\/)?$/i.test(baseUrl) ? baseUrl : ''))
  const dstnPlatformUrl = String(
    nested.dstnPlatformUrl
    || settings?.remoteAsrDstnPlatformUrl
    || envDstnPlatformUrl
    || DEFAULT_DSTN_PLATFORM_URL,
  ).trim()
  const dstnIntegrationId = String(nested.dstnIntegrationId ?? settings?.remoteAsrDstnIntegrationId ?? '').trim()
  const dstnSupplyId = String(nested.dstnSupplyId ?? settings?.remoteAsrDstnSupplyId ?? '').trim()
  const dstnServiceId = String(nested.dstnServiceId ?? settings?.remoteAsrDstnServiceId ?? DEFAULT_DSTN_SERVICE_ID).trim() || DEFAULT_DSTN_SERVICE_ID

  const rawTransport = String(nested.transport ?? settings?.remoteAsrTransport ?? 'auto').trim().toLowerCase()
  const transport = ['auto', 'dsh_host_mcp', 'direct_http', 'mcp_http', 'dstn_mcp'].includes(rawTransport) ? rawTransport : 'auto'
  const rawDirectTransport = String(nested.directTransport ?? 'auto').trim().toLowerCase()
  const directTransport = ['auto', 'direct_http', 'mcp_http'].includes(rawDirectTransport) ? rawDirectTransport : 'auto'
  const rawDstnTransport = String(nested.dstnTransport ?? 'auto').trim().toLowerCase()
  const dstnTransport = ['auto', 'dsh_host_mcp', 'dstn_mcp'].includes(rawDstnTransport) ? rawDstnTransport : 'auto'
  const secrets = readRemoteAsrSecrets(secretPath || nested.secretPath || '', { ignoreEnv })

  const hasNonDefaultDirectUrl = Boolean(configuredUrl && normalizeBaseUrl(configuredUrl) !== DEFAULT_REMOTE_ASR_BASE_URL)
  const hasDirectHint = Boolean(
    secrets.apiToken
    || hasNonDefaultDirectUrl
    || configuredMcpUrl
    || envUrl
    || envMcpUrl,
  )
  const hasDstnHint = Boolean(
    dstnIntegrationId
    || dstnSupplyId
    || secrets.dstnToken,
  )

  let resolvedTransport
  if (scope === 'direct') {
    resolvedTransport = directTransport !== 'auto'
      ? directTransport
      : (transport === 'mcp_http' || mcpUrl || /\/mcp(?:\/)?$/i.test(baseUrl) ? 'mcp_http' : 'direct_http')
  } else if (scope === 'dstn') {
    resolvedTransport = dstnTransport !== 'auto'
      ? dstnTransport
      : (transport === 'dstn_mcp' || transport === 'dsh_host_mcp'
        ? transport
        : ((dstnSupplyId && secrets.dstnToken) || secrets.dstnToken ? 'dstn_mcp' : 'dsh_host_mcp'))
  } else {
    resolvedTransport = transport !== 'auto'
      ? transport
      : ((dstnSupplyId && secrets.dstnToken) || secrets.dstnToken
        ? 'dstn_mcp'
        : ((mcpUrl || /\/mcp(?:\/)?$/i.test(baseUrl)) ? 'mcp_http' : 'direct_http'))
  }

  const effectiveMcpUrl = mcpUrl || baseUrl
  const hasEndpoint = resolvedTransport === 'dsh_host_mcp'
    ? true
    : (resolvedTransport === 'dstn_mcp'
      ? Boolean(dstnPlatformUrl && (dstnSupplyId || secrets.dstnToken))
      : (resolvedTransport === 'mcp_http' ? Boolean(effectiveMcpUrl) : Boolean(baseUrl)))

  const explicitEnabled = typeof nested.enabled === 'boolean'
    ? nested.enabled
    : (typeof settings?.remoteAsrEnabled === 'boolean' ? settings.remoteAsrEnabled : undefined)
  const explicitDirectEnabled = typeof nested.directEnabled === 'boolean' ? nested.directEnabled : null
  const explicitDstnEnabled = typeof nested.dstnEnabled === 'boolean' ? nested.dstnEnabled : null

  // 安全默认（100% 兼容旧版单选 transport，同时支持 directEnabled / dstnEnabled 独立并存）：
  // - mode === 'local_mlx' 时彻底禁用远端；
  // - routeScope === 'direct' 时优先读取 directEnabled，未显式设置时按旧 transport/地址/密钥推导；
  // - routeScope === 'dstn' 时优先读取 dstnEnabled，未显式设置时按旧 transport/DSTN 凭据推导；
  // - routeScope === 'auto' 保持既有单客户端全兼容语义。
  let enabled
  if (mode === 'local_mlx') {
    enabled = false
  } else if (scope === 'direct') {
    if (explicitDirectEnabled !== null) {
      enabled = Boolean(explicitDirectEnabled && hasEndpoint)
    } else if (transport === 'dsh_host_mcp' || transport === 'dstn_mcp') {
      enabled = false
    } else if (transport === 'direct_http' || transport === 'mcp_http') {
      enabled = mode === 'remote_h20'
        ? hasEndpoint
        : Boolean(hasEndpoint && (explicitEnabled === true || (explicitEnabled !== false && hasDirectHint)))
    } else {
      // transport === 'auto'
      if (explicitEnabled === false) {
        enabled = false
      } else if (hasDirectHint) {
        enabled = hasEndpoint
      } else if (mode === 'remote_h20' || explicitEnabled === true) {
        enabled = Boolean(hasEndpoint && !hasDstnHint && !hostToolsAvailable)
      } else {
        enabled = false
      }
    }
  } else if (scope === 'dstn') {
    if (explicitDstnEnabled !== null) {
      enabled = Boolean(explicitDstnEnabled && hasEndpoint)
    } else if (transport === 'direct_http' || transport === 'mcp_http') {
      enabled = false
    } else if (transport === 'dsh_host_mcp' || transport === 'dstn_mcp') {
      enabled = mode === 'remote_h20'
        ? hasEndpoint
        : Boolean(hasEndpoint && (explicitEnabled === true || (explicitEnabled !== false && (hasDstnHint || transport === 'dsh_host_mcp'))))
    } else {
      // transport === 'auto'
      if (explicitEnabled === false) {
        enabled = false
      } else if (hasDstnHint) {
        enabled = hasEndpoint
      } else if ((mode === 'remote_h20' || explicitEnabled === true) && !hasDirectHint && hostToolsAvailable) {
        enabled = hasEndpoint
      } else {
        enabled = false
      }
    }
  } else {
    enabled = mode === 'remote_h20'
      ? hasEndpoint
      : Boolean(hasEndpoint && (explicitEnabled === true || (explicitEnabled !== false && (
        Boolean(secrets.apiToken)
        || Boolean(secrets.dstnToken)
        || Boolean(configuredUrl)
        || Boolean(configuredMcpUrl)
        || Boolean(dstnIntegrationId)
        || Boolean(dstnSupplyId)
        || Boolean(envUrl)
        || Boolean(envMcpUrl)
      ))))
  }

  const fastTimeoutMs = Math.max(
    200,
    Math.min(15_000, Number(nested.fastTimeoutMs ?? settings?.remoteAsrFastTimeoutMs ?? DEFAULT_REMOTE_ASR_FAST_TIMEOUT_MS) || DEFAULT_REMOTE_ASR_FAST_TIMEOUT_MS),
  )
  const healthProbeIntervalMs = Math.max(
    1000,
    Math.min(300_000, Number(nested.healthProbeIntervalMs ?? DEFAULT_REMOTE_ASR_HEALTH_PROBE_MS) || DEFAULT_REMOTE_ASR_HEALTH_PROBE_MS),
  )
  const slowRefineEnabled = (nested.slowRefineEnabled ?? settings?.remoteAsrSlowRefineEnabled) !== false
  const slowRefineTimeoutMs = Math.max(
    5000,
    Number(nested.slowRefineTimeoutMs ?? DEFAULT_REMOTE_ASR_SLOW_TIMEOUT_MS) || DEFAULT_REMOTE_ASR_SLOW_TIMEOUT_MS,
  )
  const slowRefinePollIntervalMs = Math.max(
    100,
    Math.min(10_000, Number(nested.slowRefinePollIntervalMs ?? DEFAULT_REMOTE_ASR_SLOW_POLL_MS) || DEFAULT_REMOTE_ASR_SLOW_POLL_MS),
  )
  const slowRefineAsrMode = ['firered', 'vibevoice', 'ensemble'].includes(String(nested.slowRefineAsrMode ?? 'firered'))
    ? String(nested.slowRefineAsrMode ?? 'firered')
    : 'firered'

  return {
    routeScope: scope,
    mode,
    displayName,
    enabled,
    directEnabled: explicitDirectEnabled,
    directTransport,
    dstnEnabled: explicitDstnEnabled,
    dstnTransport,
    transport,
    resolvedTransport,
    baseUrl,
    mcpUrl: effectiveMcpUrl,
    dstnPlatformUrl,
    dstnIntegrationId,
    dstnSupplyId,
    dstnServiceId,
    fastTimeoutMs,
    healthProbeIntervalMs,
    slowRefineEnabled,
    slowRefineTimeoutMs,
    slowRefinePollIntervalMs,
    slowRefineAsrMode,
    enableEnhance: nested.enableEnhance !== false,
    enableSeparate: nested.enableSeparate !== false,
    enableAlign: nested.enableAlign !== false,
    enableRefineLlm: nested.enableRefineLlm !== false,
    requireHmacVerification: Boolean(nested.requireHmacVerification || secrets.hmacSecret),
    secrets,
    secretInfo: {
      secretPath: secrets.secretPath,
      hasToken: Boolean(secrets.apiToken),
      tokenFingerprint: fingerprintSecret(secrets.apiToken),
      hasHmacSecret: Boolean(secrets.hmacSecret),
      hmacFingerprint: fingerprintSecret(secrets.hmacSecret),
      hasDstnToken: Boolean(secrets.dstnToken),
      dstnTokenFingerprint: fingerprintSecret(secrets.dstnToken),
      dstnConsumerId: secrets.dstnConsumerId || null,
      dstnEmail: secrets.dstnEmail || null,
      source: secrets.source,
    },
  }
}

export function createRemoteAsrClient({
  ctx = null,
  store = null,
  secretPath = '',
  ignoreEnv = false,
  routeScope = 'auto',
  fetchImpl = globalThis.fetch,
  webSocketImpl = globalThis.WebSocket,
  execFileImpl = runExecFileAsync,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
  refineWindowSec = DEFAULT_REFINE_WINDOW_SEC,
  compressThresholdBytes = DEFAULT_COMPRESS_THRESHOLD_BYTES,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const normalizedScope = ['direct', 'dstn', 'auto'].includes(String(routeScope ?? 'auto').trim().toLowerCase())
    ? String(routeScope ?? 'auto').trim().toLowerCase()
    : 'auto'
  let probeTimer = null
  let stopped = false

  const state = {
    circuit: 'closed', // 'closed' | 'open' | 'half_open'
    openUntilMs: 0,
    consecutiveFailures: 0,
    circuitOpenCount: 0,
    fallbackCount: 0,
    lastHealthAt: null,
    lastHealthOk: null,
    lastHealth: null,
    lastError: null,
    lastErrorCode: null,
    lastFailureAt: null,
    lastRecoveredAt: null,
    activeRemoteStreams: 0,
  }

  let dshHostMcpTransport = null

  function rawConfig() {
    const cfg = store?.settings?.() ?? {}
    return resolveRemoteAsrConfig(cfg, {
      secretPath,
      ignoreEnv,
      routeScope: normalizedScope,
    })
  }

  function currentConfig() {
    const cfg = store?.settings?.() ?? {}
    const hostToolsAvailable = normalizedScope === 'auto'
      ? false
      : Boolean(dshHostMcpTransport?.hasHostToolsSync?.())
    return resolveRemoteAsrConfig(cfg, {
      secretPath,
      ignoreEnv,
      routeScope: normalizedScope,
      hostToolsAvailable,
    })
  }

  const mcpHttpTransport = createMcpStreamableHttpTransport({
    getUrl: () => currentConfig().mcpUrl,
    getHeaders: () => {
      const cfg = currentConfig()
      return cfg.secrets.apiToken ? { Authorization: `Bearer ${cfg.secrets.apiToken}` } : {}
    },
    fetchImpl,
    logger,
  })

  const dstnMcpTransport = createDstnMcpTransport({
    getConfig: () => currentConfig(),
    getSecrets: () => currentConfig().secrets,
    writeSecrets: (patch) => {
      const targetPath = secretPath || (store?.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), 'ear-remote.json') : '')
      return writeRemoteAsrSecrets(targetPath, patch)
    },
    fetchImpl,
    webSocketImpl,
    logger,
  })

  dshHostMcpTransport = createDshHostMcpTransport({
    ctx,
    store,
    getConfig: () => rawConfig(),
    logger,
  })

  function activeMcpTransport(cfg = currentConfig()) {
    if (normalizedScope === 'direct') {
      return cfg.resolvedTransport === 'mcp_http' ? mcpHttpTransport : null
    }
    if (normalizedScope === 'dstn') {
      if (cfg.resolvedTransport === 'dstn_mcp') {
        if (!cfg.secrets?.dstnToken && dshHostMcpTransport.hasHostToolsSync()) return dshHostMcpTransport
        return dstnMcpTransport
      }
      return dshHostMcpTransport
    }
    if (cfg.resolvedTransport === 'dsh_host_mcp') return dshHostMcpTransport
    if (cfg.resolvedTransport === 'dstn_mcp') {
      // 若尚未配独立 DSTN 令牌但 DSH 宿主已就绪（deepshareMcp 直调通道或已挂载工具），自动复用 DSH 已登录会话免重登
      if (!cfg.secrets?.dstnToken && dshHostMcpTransport.hasHostToolsSync()) return dshHostMcpTransport
      return dstnMcpTransport
    }
    if (cfg.resolvedTransport === 'mcp_http') return mcpHttpTransport
    if (cfg.transport === 'auto') {
      const hasExplicitDirect = Boolean(
        cfg.secrets?.apiToken
        || (cfg.baseUrl && cfg.baseUrl !== DEFAULT_REMOTE_ASR_BASE_URL),
      )
      const hasDstnHint = Boolean(cfg.dstnIntegrationId || cfg.dstnSupplyId)
      if ((!hasExplicitDirect || hasDstnHint) && dshHostMcpTransport.hasHostToolsSync()) {
        return dshHostMcpTransport
      }
    }
    return null
  }

  async function uploadBytesToMcp(transport, rawBytes, { filename = 'audio.wav', contentType = 'audio/wav', timeoutMs = 60_000, signal = null } = {}) {
    if (rawBytes.length <= MCP_AUDIO_CHUNK_RAW_BYTES) {
      return {
        audioBase64: rawBytes.toString('base64'),
        filename,
        contentType,
      }
    }
    const began = await transport.callTool('ear_upload_begin', { filename, contentType }, { timeoutMs: Math.min(timeoutMs, 15_000), signal })
    const uploadId = String(began?.uploadId ?? '').trim()
    if (!uploadId) throw new Error('H20 MCP ear_upload_begin 未返回有效 uploadId')
    for (let offset = 0; offset < rawBytes.length; offset += MCP_AUDIO_CHUNK_RAW_BYTES) {
      const slice = rawBytes.subarray(offset, Math.min(offset + MCP_AUDIO_CHUNK_RAW_BYTES, rawBytes.length))
      await transport.callTool('ear_upload_chunk', {
        uploadId,
        chunkBase64: slice.toString('base64'),
      }, { timeoutMs: Math.min(timeoutMs, 30_000), signal })
    }
    return { uploadId, filename, contentType }
  }

  async function listMcpTools({ force = false, timeoutMs = 15_000, signal = null } = {}) {
    const cfg = currentConfig()
    const tr = activeMcpTransport(cfg)
    if (!tr) {
      const err = new Error(`当前远端语音传输模式 (${cfg.resolvedTransport}) 未启用 MCP，请切换至 dsh_host_mcp、mcp_http 或 dstn_mcp`)
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    return tr.listTools({ force, timeoutMs, signal })
  }

  async function callMcpTool(name, args = {}, { timeoutMs = 60_000, signal = null } = {}) {
    const cfg = currentConfig()
    const tr = activeMcpTransport(cfg)
    if (!tr) {
      const err = new Error(`当前远端语音传输模式 (${cfg.resolvedTransport}) 未启用 MCP，请切换至 dsh_host_mcp、mcp_http 或 dstn_mcp`)
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    try {
      const result = await tr.callTool(name, args, { timeoutMs, signal })
      recordSuccess()
      return result
    } catch (err) {
      if (err?.code !== 'REMOTE_ASR_UNAUTHORIZED' && err?.code !== 'REMOTE_ASR_MCP_TOOL_ERROR') {
        tripCircuit(err, cfg.secrets)
      } else if (err?.code === 'REMOTE_ASR_UNAUTHORIZED') {
        recordFailureMeta(err, cfg.secrets)
      }
      throw err
    }
  }

  async function readMcpResource(uri, { timeoutMs = 15_000, signal = null } = {}) {
    const cfg = currentConfig()
    const tr = activeMcpTransport(cfg)
    if (!tr) {
      const err = new Error(`当前远端语音传输模式 (${cfg.resolvedTransport}) 未启用 MCP`)
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    return tr.readResource(uri, { timeoutMs, signal })
  }

  async function dstnSendEmailCode(email) {
    return dstnMcpTransport.sendEmailCode(email)
  }

  async function dstnVerifyEmailCode({ email, code, deviceName = 'dsh-assistant' } = {}) {
    return dstnMcpTransport.verifyEmailCode({ email, code, deviceName })
  }

  async function dstnListDirectory({ timeoutMs = 15_000, signal = null } = {}) {
    return dstnMcpTransport.listDirectory({ timeoutMs, signal })
  }

  async function dstnPairMcp(code, { timeoutMs = 15_000, signal = null } = {}) {
    const res = await dstnMcpTransport.redeemPairCode(code, { timeoutMs, signal })
    if (store?.updateSettings && res?.supplyId && res?.serviceId) {
      store.updateSettings({
        audioSources: {
          remoteAsr: {
            enabled: true,
            transport: 'dstn_mcp',
            dstnSupplyId: res.supplyId,
            dstnServiceId: res.serviceId,
          },
        },
      })
    }
    resetCircuit()
    return res
  }

  function scheduleRecoveryProbe() {
    if (stopped || probeTimer) return
    const cfg = currentConfig()
    if (!cfg.enabled) return
    const interval = cfg.healthProbeIntervalMs
    probeTimer = setTimeout(async () => {
      probeTimer = null
      if (stopped) return
      const latest = currentConfig()
      if (!latest.enabled) return
      const res = await checkHealth({ timeoutMs: latest.fastTimeoutMs, force: true }).catch(() => ({ ok: false }))
      if (!res?.ok && state.circuit === 'open' && !stopped) {
        scheduleRecoveryProbe()
      }
    }, interval)
    probeTimer.unref?.()
  }

  function clearRecoveryProbe() {
    if (probeTimer) {
      clearTimeout(probeTimer)
      probeTimer = null
    }
  }

  function recordSuccess(healthSnapshot = null) {
    const wasOpen = state.circuit !== 'closed'
    state.circuit = 'closed'
    state.openUntilMs = 0
    state.consecutiveFailures = 0
    state.lastError = null
    state.lastErrorCode = null
    clearRecoveryProbe()
    if (healthSnapshot) {
      state.lastHealth = healthSnapshot
      state.lastHealthOk = Boolean(healthSnapshot.ok)
      state.lastHealthAt = new Date(now()).toISOString()
    }
    if (wasOpen) {
      state.lastRecoveredAt = new Date(now()).toISOString()
      logger?.info?.('dsh-assistant: H20 远端语音中枢健康探活恢复，自动切回 H20 快慢双轨')
    }
  }

  function recordFailureMeta(reason, secrets = null) {
    const cfg = currentConfig()
    const cleanReason = redactRemoteAsrText(reason instanceof Error ? reason.message : String(reason ?? 'remote_asr_error'), secrets ?? cfg.secrets)
    const rawCode = reason && typeof reason === 'object' && typeof reason.code === 'string'
      ? reason.code.trim()
      : ''
    const nowMs = now()
    state.lastError = cleanReason
    state.lastErrorCode = rawCode || null
    state.lastFailureAt = new Date(nowMs).toISOString()
    state.lastHealthOk = false
    return cleanReason
  }

  function tripCircuit(reason, secrets = null) {
    const cfg = currentConfig()
    const cleanReason = recordFailureMeta(reason, secrets)
    const nowMs = now()
    const wasClosed = state.circuit === 'closed'
    state.consecutiveFailures += 1
    state.circuit = 'open'
    state.openUntilMs = nowMs + cfg.healthProbeIntervalMs
    if (wasClosed) {
      state.circuitOpenCount += 1
      logger?.warn?.(`dsh-assistant: H20 远端语音不可达/超时，已熔断回落本地 MLX（${Math.round(cfg.healthProbeIntervalMs / 1000)}s 后自动探活恢复）: ${cleanReason}`)
    }
    scheduleRecoveryProbe()
    return cleanReason
  }

  function noteFallback() {
    state.fallbackCount += 1
  }

  function isCircuitOpen() {
    if (state.circuit !== 'open') return false
    if (now() >= state.openUntilMs) {
      state.circuit = 'half_open'
      return false
    }
    return true
  }

  function isConfigured() {
    return currentConfig().enabled
  }

  function shouldTryFastTrack() {
    const cfg = currentConfig()
    if (!cfg.enabled) return false
    if (cfg.mode === 'remote_h20') return true
    return !isCircuitOpen()
  }

  function shouldTrySlowTrack() {
    const cfg = currentConfig()
    if (!cfg.enabled || !cfg.slowRefineEnabled) return false
    if (cfg.mode === 'remote_h20') return true
    return !isCircuitOpen()
  }

  async function readSignedJson(response, cfg) {
    const rawBuf = Buffer.from(await response.arrayBuffer())
    const rawText = rawBuf.toString('utf8')
    if (cfg.requireHmacVerification && cfg.secrets.hmacSecret) {
      const check = verifyEarResponse({
        rawBodyBytes: rawBuf,
        headers: response.headers,
        hmacSecret: cfg.secrets.hmacSecret,
        nowSec: Math.floor(now() / 1000),
      })
      if (!check.ok) {
        const err = new Error(`H20 响应 HMAC 验签失败: ${check.reason}`)
        err.code = 'REMOTE_ASR_HMAC_INVALID'
        throw err
      }
    }
    let parsed
    try {
      parsed = rawText ? JSON.parse(rawText) : {}
    } catch (e) {
      throw new Error(`H20 返回非合法 JSON (HTTP ${response.status}): ${e.message}`)
    }
    if (!response.ok) {
      const detail = parsed?.detail || parsed?.error || rawText.slice(0, 200) || `HTTP ${response.status}`
      const err = new Error(redactRemoteAsrText(`H20 网关返回错误 (${response.status}): ${detail}`, cfg.secrets))
      err.status = response.status
      err.code = response.status === 401 ? 'REMOTE_ASR_UNAUTHORIZED' : 'REMOTE_ASR_HTTP_ERROR'
      throw err
    }
    return parsed
  }

  function buildAuthHeaders(cfg, { method = 'GET', path = '/', bodyBytes = null } = {}) {
    const headers = {}
    if (cfg.secrets.apiToken) {
      headers.Authorization = `Bearer ${cfg.secrets.apiToken}`
    }
    if (cfg.secrets.hmacSecret && bodyBytes) {
      Object.assign(headers, signEarRequest({
        method,
        path,
        bodyBytes,
        hmacSecret: cfg.secrets.hmacSecret,
        nowSec: Math.floor(now() / 1000),
      }))
    }
    return headers
  }

  /** GET /v1/health 或 MCP `ear_health` 健康探测（默认受 fastTimeoutMs=1500ms 硬超时保护）。 */
  async function checkHealth({ timeoutMs = null, force = false, signal = null } = {}) {
    const cfg = currentConfig()
    const mcpTr = activeMcpTransport(cfg)
    const configuredTarget = mcpTr
      ? (mcpTr.kind === 'dsh_host_mcp'
        ? true
        : (mcpTr.kind === 'dstn_mcp' ? Boolean(cfg.dstnPlatformUrl) : Boolean(cfg.mcpUrl)))
      : Boolean(cfg.baseUrl)
    if (!configuredTarget || (!cfg.enabled && !force)) {
      return {
        ok: false,
        enabled: cfg.enabled,
        mode: cfg.mode,
        transport: mcpTr?.kind ?? cfg.resolvedTransport,
        reason: cfg.mode === 'local_mlx' ? 'mode_local_mlx' : 'not_configured',
      }
    }
    const baseTimeout = timeoutMs ?? cfg.fastTimeoutMs
    const effectiveTimeout = (force && mcpTr && (mcpTr.kind === 'dsh_host_mcp' || mcpTr.kind === 'dstn_mcp'))
      ? Math.max(baseTimeout, 15_000)
      : baseTimeout
    const t0 = now()
    try {
      let data
      if (mcpTr) {
        data = await mcpTr.callTool('ear_health', {}, { timeoutMs: effectiveTimeout, signal })
      } else {
        if (typeof fetchImpl !== 'function') {
          return { ok: false, enabled: cfg.enabled, mode: cfg.mode, transport: cfg.resolvedTransport, reason: 'fetch_unavailable' }
        }
        const url = `${cfg.baseUrl}/v1/health`
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: buildAuthHeaders(cfg, { method: 'GET', path: '/v1/health' }),
          signal: combineSignals(effectiveTimeout, signal),
        })
        data = await readSignedJson(res, cfg)
      }
      const latencyMs = Math.max(0, now() - t0)
      const snapshot = {
        ok: Boolean(data?.ok),
        latencyMs,
        gpuMemUsedGb: data?.gpuMemUsedGb ?? null,
        gpuMemTotalGb: data?.gpuMemTotalGb ?? null,
        fastReady: Boolean(data?.fastReady),
        slowReady: Boolean(data?.slowReady),
        refineReady: Boolean(data?.refineReady),
        queueDepth: Number(data?.queueDepth ?? 0),
        components: data?.components && typeof data.components === 'object' ? { ...data.components } : null,
        zeroDiskAudioPolicy: data?.zeroDiskAudioPolicy !== false,
      }
      if (snapshot.ok || snapshot.fastReady || snapshot.slowReady) {
        recordSuccess(snapshot)
      } else {
        state.lastHealth = snapshot
        state.lastHealthOk = false
        state.lastHealthAt = new Date(now()).toISOString()
      }
      return {
        ...snapshot,
        enabled: cfg.enabled,
        mode: cfg.mode,
        transport: mcpTr?.kind ?? cfg.resolvedTransport,
        ...(mcpTr?.kind === 'dsh_host_mcp' ? { dshChannel: dshHostMcpTransport.status().channel } : {}),
        baseUrl: mcpTr?.kind === 'dsh_host_mcp'
          ? `dsh://deepshare/${cfg.dstnServiceId}`
          : (cfg.resolvedTransport === 'mcp_http' ? cfg.mcpUrl : (cfg.resolvedTransport === 'dstn_mcp' ? `${cfg.dstnPlatformUrl}#${cfg.dstnSupplyId || 'auto'}/${cfg.dstnServiceId}` : cfg.baseUrl)),
        circuit: state.circuit,
      }
    } catch (err) {
      const msg = tripCircuit(err, cfg.secrets)
      return {
        ok: false,
        enabled: cfg.enabled,
        mode: cfg.mode,
        transport: mcpTr?.kind ?? cfg.resolvedTransport,
        ...(mcpTr?.kind === 'dsh_host_mcp' ? { dshChannel: dshHostMcpTransport.status().channel } : {}),
        baseUrl: mcpTr?.kind === 'dsh_host_mcp'
          ? `dsh://deepshare/${cfg.dstnServiceId}`
          : (cfg.resolvedTransport === 'mcp_http' ? cfg.mcpUrl : cfg.baseUrl),
        circuit: state.circuit,
        error: msg,
        code: err?.code ?? 'REMOTE_ASR_UNREACHABLE',
      }
    }
  }

  /**
   * 打开 H20 快轨 WebSocket 实时流（WS /v1/stream · Qwen3-ASR-1.7B）。
   * 建连 + ready 握手严格受 `fastTimeoutMs`（默认 1.5s）约束；超时或鉴权失败立即抛出以便上层无感切回本地 MLX。
   */
  async function openStream({
    streamId,
    sampleRate = 16000,
    hotwords = [],
    context = '',
    timeoutMs = null,
    mcpBatchWindowMs = null,
    mcpMaxBatchBytes = null,
    maxBacklogMs = null,
    maxUtteranceSec = null,
    minSilenceMs = null,
    partialIntervalMs = null,
    onPartial = null,
    onFinal = null,
    onError = null,
  } = {}) {
    const cfg = currentConfig()
    const mcpTr = activeMcpTransport(cfg)
    const sid = String(streamId || `stream-${now()}`).trim()
    const connectTimeout = Math.max(200, Number(timeoutMs ?? cfg.fastTimeoutMs) || DEFAULT_REMOTE_ASR_FAST_TIMEOUT_MS)
    const rawWatermark = maxBacklogMs !== null && maxBacklogMs !== undefined
      ? Number(maxBacklogMs)
      : Number(store?.settings?.()?.audioSources?.fastTrack?.maxBacklogMs ?? 20_000)
    const effectiveMaxBacklogMs = Number.isFinite(rawWatermark) && rawWatermark > 0
      ? Math.max(2_000, Math.round(rawWatermark))
      : (rawWatermark === 0 ? 0 : 20_000)

    const normalizeFinalDedupeKey = (item) => {
      const normText = String(item?.text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
      if (!normText) return ''
      const sMs = item?.startMs != null && Number.isFinite(Number(item.startMs)) ? Math.round(Number(item.startMs)) : null
      const eMs = item?.endMs != null && Number.isFinite(Number(item.endMs)) ? Math.round(Number(item.endMs)) : null
      if (sMs !== null && eMs !== null) {
        return `ts:${sMs}:${eMs}:${normText}`
      }
      return `idx:${Number(item?.segIndex ?? -1)}:${normText}`
    }
    const emittedFinalKeys = new Set()
    const emittedFinalOrder = []
    let duplicateFinalsDropped = 0
    const isDuplicateFinal = (item) => {
      const key = normalizeFinalDedupeKey(item)
      if (!key) return false
      if (emittedFinalKeys.has(key)) {
        duplicateFinalsDropped += 1
        return true
      }
      emittedFinalKeys.add(key)
      emittedFinalOrder.push(key)
      if (emittedFinalOrder.length > 512) {
        const old = emittedFinalOrder.shift()
        if (old) emittedFinalKeys.delete(old)
      }
      return false
    }

    if (mcpTr) {
      if (!cfg.enabled) {
        const err = new Error('H20 远端语音未启用或未配置地址')
        err.code = 'REMOTE_ASR_DISABLED'
        throw err
      }
      // 公网 DSTN 中继（dsh_host_mcp / dstn_mcp）在慢轨并发或冷启目录解析时单次 RTT 常超过本机隧道 1.5s 阈值；
      // 未显式指定 timeoutMs 时放宽开流/推帧超时至 4.5s / 6s，避免假超时熔断整场长录音，同时保留显式 timeoutMs 语义。
      const isRemoteRelayMcp = mcpTr.kind === 'dsh_host_mcp' || mcpTr.kind === 'dstn_mcp'
      const mcpOpenTimeout = (timeoutMs == null && isRemoteRelayMcp)
        ? Math.max(connectTimeout, 4_500)
        : connectTimeout
      const mcpPushTimeout = isRemoteRelayMcp
        ? Math.max(6_000, mcpOpenTimeout)
        : Math.max(3_000, connectTimeout)
      let opened
      try {
        opened = await mcpTr.callTool('ear_stream_open', {
          streamId: sid,
          sampleRate: Number(sampleRate) || 16000,
          hotwords: Array.isArray(hotwords) ? hotwords.slice(0, 128) : [],
          context: String(context || '').slice(0, 1000),
          ...(Number.isFinite(Number(maxUtteranceSec)) && Number(maxUtteranceSec) > 0 ? { maxUtteranceSec: Number(maxUtteranceSec) } : {}),
          ...(Number.isFinite(Number(minSilenceMs)) && Number(minSilenceMs) > 0 ? { minSilenceMs: Math.round(Number(minSilenceMs)) } : {}),
          ...(Number.isFinite(Number(partialIntervalMs)) && Number(partialIntervalMs) > 0 ? { partialIntervalMs: Math.round(Number(partialIntervalMs)) } : {}),
        }, { timeoutMs: mcpOpenTimeout })
      } catch (err) {
        const msg = tripCircuit(err, cfg.secrets)
        const wrapped = new Error(msg)
        wrapped.code = err?.code || 'REMOTE_ASR_CONNECT_FAILED'
        throw wrapped
      }
      const mcpSessionId = String(opened?.sessionId ?? '').trim()
      if (!mcpSessionId) {
        const err = new Error('H20 MCP ear_stream_open 未返回有效 sessionId')
        err.code = 'REMOTE_ASR_CONNECT_FAILED'
        tripCircuit(err, cfg.secrets)
        throw err
      }
      state.activeRemoteStreams += 1
      recordSuccess()

      const finalsQueue = []
      const partialsQueue = []
      let latestPartial = null
      let closed = false

      // MCP 推流自适应 PCM 合并攒包（防高 RTT 下 200ms 帧滚雪球积压）：
      // - 保持同一流至多 1 个在途 ear_stream_push RPC（保证服务端音频帧严格有序）；
      // - 新到达 PCM 非阻塞入队，在途 RPC 返回后一次性合并待发队列（单次上限受 maxBatchBytes 约束，超限时按 2 字节采样边界切片）；
      // - 低延迟（<120ms）保持零人为等待，高 RTT（如香港 DSTN 550-1000ms）自动扩窗至 max(1000ms, RTT*1.6) 确保 RTF < 1 零积压；
      // - flush() / close() 必先冲刷全部剩余 pendingPcmChunks 再下发 flush/close，零丢帧。
      const effectiveSampleRate = Math.max(8000, Number(sampleRate) || 16000)
      const bytesPerMs = (effectiveSampleRate * 2) / 1000
      const maxBatchBytes = Math.max(
        32 * 1024,
        Math.min(256 * 1024, Math.floor((Number(mcpMaxBatchBytes) || (192 * 1024)) / 2) * 2),
      )
      const explicitBatchMs = Number.isFinite(Number(mcpBatchWindowMs)) && Number(mcpBatchWindowMs) > 0
        ? Math.min(4000, Math.round(Number(mcpBatchWindowMs)))
        : 0
      const highRttThresholdMs = 120
      const minHighRttBatchMs = explicitBatchMs || (isRemoteRelayMcp ? 1000 : 600)
      const maxBatchMs = 4000
      const syncRaceMs = 25

      const pendingPcmChunks = []
      let pendingBytes = 0
      let inFlightPush = null
      let inFlightBytes = 0
      let fatalError = null
      let ewmaRttMs = 0
      let lastRttMs = 0
      let rpcCount = 0
      let coalescedChunks = 0
      let slidingRtf = 0
      let consecutiveSlowPushes = 0
      let skippedChunks = 0
      let skippedAudioMs = 0
      let skipEvents = 0
      let idleFlushTimer = null

      const clearIdleFlush = () => {
        if (idleFlushTimer) {
          clearTimeout(idleFlushTimer)
          idleFlushTimer = null
        }
      }

      const trimPendingForWatermark = () => {
        if (effectiveMaxBacklogMs <= 0) return 0
        const maxPendingBytes = Math.floor(effectiveMaxBacklogMs * bytesPerMs)
        if (pendingBytes <= maxPendingBytes) return 0
        const keepMs = Math.min(Math.max(2000, Math.round(effectiveMaxBacklogMs * 0.2)), 4000)
        const targetBytes = Math.max(2, Math.floor((keepMs * bytesPerMs) / 2) * 2)
        let droppedBytes = 0
        let droppedCount = 0
        while (pendingPcmChunks.length > 1 && pendingBytes > targetBytes) {
          const head = pendingPcmChunks[0]
          const excess = pendingBytes - targetBytes
          if (head.length <= excess) {
            pendingPcmChunks.shift()
            pendingBytes -= head.length
            droppedBytes += head.length
            droppedCount += 1
          } else {
            const cut = Math.max(2, Math.floor(excess / 2) * 2)
            pendingPcmChunks[0] = head.subarray(cut)
            pendingBytes -= cut
            droppedBytes += cut
            droppedCount += 1
            break
          }
        }
        if (droppedBytes > 0) {
          const droppedMs = Math.round(droppedBytes / bytesPerMs)
          skippedChunks += droppedCount
          skippedAudioMs += droppedMs
          skipEvents += 1
          return droppedMs
        }
        return 0
      }

      const computeTargetBatchMs = () => {
        if (explicitBatchMs > 0) {
          if (rpcCount === 0) return Math.min(explicitBatchMs, 600)
          return Math.min(maxBatchMs, Math.max(explicitBatchMs, ewmaRttMs >= highRttThresholdMs ? Math.ceil(ewmaRttMs * 1.6) : 0))
        }
        // 首包尽早发出兼顾首字速度；后续若 RTT < 120ms 则零人为等待（但仍在途合并）
        if (rpcCount === 0) return 0
        if (ewmaRttMs < highRttThresholdMs) return 0
        return Math.min(maxBatchMs, Math.max(minHighRttBatchMs, Math.ceil(ewmaRttMs * 1.6)))
      }

      const getMetrics = () => ({
        transport: mcpTr.kind || cfg.resolvedTransport,
        ewmaRttMs: Math.round(ewmaRttMs),
        lastRttMs: Math.round(lastRttMs),
        targetBatchMs: computeTargetBatchMs(),
        pendingAudioMs: Math.round(pendingBytes / bytesPerMs),
        inFlightAudioMs: Math.round(inFlightBytes / bytesPerMs),
        backlogAudioMs: Math.round((pendingBytes + inFlightBytes) / bytesPerMs),
        slidingRtf: Number(slidingRtf.toFixed(3)),
        consecutiveSlowPushes,
        rpcCount,
        coalescedChunks,
        skippedChunks,
        skippedAudioMs,
        skipEvents,
        duplicateFinalsDropped,
      })

      const takePendingBatch = () => {
        if (pendingBytes <= 0 || !pendingPcmChunks.length) return null
        if (pendingBytes <= maxBatchBytes) {
          const batch = pendingPcmChunks.length === 1
            ? pendingPcmChunks.pop()
            : Buffer.concat(pendingPcmChunks, pendingBytes)
          coalescedChunks += Math.max(0, pendingPcmChunks.length > 0 ? pendingPcmChunks.length : 1)
          pendingPcmChunks.length = 0
          pendingBytes = 0
          return batch
        }
        const parts = []
        let collected = 0
        let count = 0
        while (pendingPcmChunks.length && collected < maxBatchBytes) {
          const head = pendingPcmChunks[0]
          const remain = maxBatchBytes - collected
          if (head.length <= remain) {
            parts.push(pendingPcmChunks.shift())
            collected += head.length
            count += 1
          } else {
            // 按 2 字节（s16le 单采样）边界切片，绝不撕裂 PCM 采样点
            const sliceLen = Math.max(2, Math.floor(remain / 2) * 2)
            parts.push(head.subarray(0, sliceLen))
            pendingPcmChunks[0] = head.subarray(sliceLen)
            collected += sliceLen
            count += 1
            break
          }
        }
        pendingBytes = Math.max(0, pendingBytes - collected)
        coalescedChunks += count
        return parts.length === 1 ? parts[0] : Buffer.concat(parts, collected)
      }

      const emitMcpBatch = (res) => {
        if (res?.partial && typeof res.partial === 'object') {
          const item = {
            type: 'partial',
            segIndex: Number(res.partial.segIndex ?? 0),
            startMs: Number(res.partial.startMs ?? 0),
            endMs: Number(res.partial.endMs ?? 0),
            text: String(res.partial.text ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim(),
          }
          if (item.text) {
            latestPartial = item
            partialsQueue.push(item)
            try {
              onPartial?.(item)
            } catch (cbErr) {
              logger?.debug?.(`dsh-assistant: H20 MCP partial 回调异常: ${cbErr?.message ?? cbErr}`)
            }
          }
        }
        if (Array.isArray(res?.finals)) {
          for (const raw of res.finals) {
            const text = String(raw?.text ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim()
            if (!text) continue
            latestPartial = null
            const item = {
              type: 'final',
              segIndex: Number(raw?.segIndex ?? 0),
              startMs: Number(raw?.startMs ?? 0),
              endMs: Number(raw?.endMs ?? 0),
              text,
              backend: `h20-fast-${mcpTr.kind || cfg.resolvedTransport}`,
              engine: 'qwen3-asr-1.7b',
            }
            if (isDuplicateFinal(item)) continue
            if (typeof onFinal === 'function') {
              try {
                onFinal(item)
              } catch (cbErr) {
                logger?.debug?.(`dsh-assistant: H20 MCP final 回调异常: ${cbErr?.message ?? cbErr}`)
              }
            } else {
              finalsQueue.push(item)
            }
          }
        }
      }

      const drainEvents = () => {
        const finals = finalsQueue.splice(0, finalsQueue.length)
        const partials = partialsQueue.splice(0, partialsQueue.length)
        return { finals, partials, latestPartial }
      }

      const markClosed = () => {
        clearIdleFlush()
        if (closed) return
        closed = true
        state.activeRemoteStreams = Math.max(0, state.activeRemoteStreams - 1)
      }

      const scheduleIdleFlush = (delayMs) => {
        if (closed || fatalError || idleFlushTimer || pendingBytes <= 0) return
        const wait = Math.max(80, Math.min(maxBatchMs, Math.round(delayMs)))
        idleFlushTimer = setTimeout(() => {
          idleFlushTimer = null
          if (!closed && !fatalError && pendingBytes > 0) {
            void startPump({ force: true })
          }
        }, wait)
        idleFlushTimer.unref?.()
      }

      let pumpForceRequested = false

      const startPump = ({ force = false } = {}) => {
        if (force) pumpForceRequested = true
        if (inFlightPush) return inFlightPush
        const run = (async () => {
          try {
            while (!closed && !fatalError && pendingBytes > 0) {
              const forceNow = pumpForceRequested
              const targetMs = forceNow ? 0 : computeTargetBatchMs()
              const targetBytes = Math.floor(targetMs * bytesPerMs)
              if (!forceNow && targetBytes > 0 && pendingBytes < targetBytes) {
                const remainMs = Math.max(80, targetMs - Math.floor(pendingBytes / bytesPerMs))
                scheduleIdleFlush(remainMs)
                break
              }
              clearIdleFlush()
              const batch = takePendingBatch()
              if (!batch || !batch.length) break
              inFlightBytes = batch.length
              const t0 = now()
              const wallT0 = Date.now()
              try {
                const res = await mcpTr.callTool('ear_stream_push', {
                  sessionId: mcpSessionId,
                  pcmBase64: batch.toString('base64'),
                  waitMs: 15,
                }, { timeoutMs: mcpPushTimeout })
                const rttMs = Math.max(1, now() - t0, Date.now() - wallT0)
                lastRttMs = rttMs
                rpcCount += 1
                ewmaRttMs = rpcCount === 1 ? rttMs : (ewmaRttMs * 0.6 + rttMs * 0.4)
                const batchAudioMs = batch.length / bytesPerMs
                const steadyTargetMs = computeTargetBatchMs()
                // flush/close 或静音兜底特意强制吐出的极小尾包不应污染稳态 RTF 评估，避免健康路由在收尾时误触发劣化降级
                const isForcedSmallTail = forceNow && steadyTargetMs > 0 && batchAudioMs < steadyTargetMs
                if (batchAudioMs > 0 && !isForcedSmallTail && (rpcCount > 1 || batchAudioMs >= 400)) {
                  const sampleRtf = rttMs / batchAudioMs
                  slidingRtf = slidingRtf === 0 ? sampleRtf : (slidingRtf * 0.6 + sampleRtf * 0.4)
                  if (sampleRtf > 1.05) consecutiveSlowPushes += 1
                  else consecutiveSlowPushes = 0
                }
                inFlightBytes = 0
                emitMcpBatch(res)
                if (res?.closed) {
                  markClosed()
                  if (res?.error) {
                    const err = new Error(redactRemoteAsrText(res.error, cfg.secrets))
                    err.code = 'REMOTE_ASR_SEND_FAILED'
                    fatalError = err
                    tripCircuit(err, cfg.secrets)
                    try {
                      onError?.(err)
                    } catch (cbErr) {
                      logger?.debug?.(`dsh-assistant: H20 MCP stream error 回调异常: ${cbErr?.message ?? cbErr}`)
                    }
                    break
                  }
                }
                recordSuccess()
              } catch (err) {
                inFlightBytes = 0
                const msg = tripCircuit(err, cfg.secrets)
                markClosed()
                const wrapped = new Error(msg)
                wrapped.code = err?.code || 'REMOTE_ASR_SEND_FAILED'
                fatalError = wrapped
                try {
                  onError?.(wrapped)
                } catch (cbErr) {
                  logger?.debug?.(`dsh-assistant: H20 MCP stream error 回调异常: ${cbErr?.message ?? cbErr}`)
                }
                break
              }
            }
          } finally {
            pumpForceRequested = false
            inFlightPush = null
            if (!closed && !fatalError && pendingBytes > 0) {
              const nextTargetMs = computeTargetBatchMs()
              const nextTargetBytes = Math.floor(nextTargetMs * bytesPerMs)
              if (nextTargetBytes <= 0 || pendingBytes >= nextTargetBytes) {
                void startPump({ force: false })
              } else {
                scheduleIdleFlush(Math.max(80, nextTargetMs - Math.floor(pendingBytes / bytesPerMs)))
              }
            }
          }
        })()
        inFlightPush = run
        return run
      }

      const waitDrainPending = async (maxWaitMs = 5000) => {
        clearIdleFlush()
        const deadline = Date.now() + Math.max(200, maxWaitMs)
        while (!closed && !fatalError && (inFlightPush || pendingBytes > 0)) {
          const remain = deadline - Date.now()
          if (remain <= 0) break
          const p = inFlightPush ?? startPump({ force: true })
          let timer = null
          try {
            await Promise.race([
              p,
              new Promise((resolve) => {
                timer = setTimeout(resolve, remain)
                timer.unref?.()
              }),
            ])
          } finally {
            if (timer) clearTimeout(timer)
          }
          if (pendingBytes > 0 && !inFlightPush && !closed && !fatalError) {
            startPump({ force: true })
          }
        }
      }

      return {
        streamId: sid,
        transport: mcpTr.kind || cfg.resolvedTransport,
        isOpen: () => !closed && !fatalError,
        getMetrics,
        async sendPcm(pcmInput) {
          if (fatalError) throw fatalError
          if (closed) {
            const err = new Error('H20 MCP 快轨流已关闭')
            err.code = 'REMOTE_ASR_WS_CLOSED'
            throw err
          }
          const buf = Buffer.isBuffer(pcmInput)
            ? pcmInput
            : Buffer.from(String(pcmInput ?? ''), 'base64')
          if (!buf.length) return { ok: true, metrics: getMetrics(), ...drainEvents() }

          pendingPcmChunks.push(buf)
          pendingBytes += buf.length
          const watermarkDroppedMs = trimPendingForWatermark()

          const wasIdle = !inFlightPush
          const targetMs = computeTargetBatchMs()
          const targetBytes = Math.floor(targetMs * bytesPerMs)

          if (wasIdle && (targetBytes <= 0 || pendingBytes >= targetBytes)) {
            const p = startPump({ force: false })
            // 仅在低 RTT 初始态短暂等待（≤25ms），使本机/LAN/单测可同步拿到结果或错误；
            // 高 RTT 公网中继直接非阻塞返回，绝不阻塞上层 200ms 推帧队列。
            if (ewmaRttMs < highRttThresholdMs && explicitBatchMs === 0) {
              let timer = null
              try {
                await Promise.race([
                  p,
                  new Promise((resolve) => {
                    timer = setTimeout(resolve, syncRaceMs)
                    timer.unref?.()
                  }),
                ])
              } finally {
                if (timer) clearTimeout(timer)
              }
            }
          } else if (wasIdle && pendingBytes > 0 && targetBytes > 0) {
            scheduleIdleFlush(Math.max(80, targetMs - Math.floor(pendingBytes / bytesPerMs)))
          }

          if (fatalError) throw fatalError
          return {
            ok: true,
            queued: pendingBytes > 0 || Boolean(inFlightPush),
            ...(watermarkDroppedMs > 0 ? { watermarkSkippedMs: watermarkDroppedMs } : {}),
            metrics: getMetrics(),
            ...drainEvents(),
          }
        },
        async flush({ waitMs = 400 } = {}) {
          if (closed) return { ok: true, metrics: getMetrics(), ...drainEvents() }
          await waitDrainPending(Math.max(4000, waitMs + 3000))
          if (closed || fatalError) return { ok: true, metrics: getMetrics(), ...drainEvents() }
          try {
            const res = await mcpTr.callTool('ear_stream_flush', {
              sessionId: mcpSessionId,
              waitMs: Math.max(100, Math.min(waitMs, 5000)),
            }, { timeoutMs: Math.max(5000, waitMs + 2000) })
            emitMcpBatch(res)
          } catch (err) {
            tripCircuit(err, cfg.secrets)
          }
          return { ok: true, metrics: getMetrics(), ...drainEvents() }
        },
        async close({ waitMs = 1500 } = {}) {
          if (!closed) {
            if (!fatalError) {
              await waitDrainPending(Math.max(2000, waitMs))
            }
            try {
              const res = await mcpTr.callTool('ear_stream_close', { sessionId: mcpSessionId }, { timeoutMs: Math.max(2000, waitMs) })
              emitMcpBatch(res)
            } catch (err) {
              logger?.debug?.(`dsh-assistant: 关闭 H20 MCP 快轨流异常: ${redactRemoteAsrText(err?.message ?? err, cfg.secrets)}`)
            }
            markClosed()
          }
          return { ok: true, metrics: getMetrics(), ...drainEvents() }
        },
        drainEvents,
      }
    }

    if (!cfg.enabled || !cfg.baseUrl) {
      const err = new Error('H20 远端语音未启用或未配置地址')
      err.code = 'REMOTE_ASR_DISABLED'
      throw err
    }
    if (typeof webSocketImpl !== 'function') {
      const err = new Error('当前运行时不支持 WebSocket')
      err.code = 'REMOTE_ASR_WS_UNAVAILABLE'
      throw err
    }
    const wsUrl = toWebSocketStreamUrl(cfg.baseUrl)

    let ws
    try {
      const headers = cfg.secrets.apiToken ? { Authorization: `Bearer ${cfg.secrets.apiToken}` } : undefined
      ws = headers ? new webSocketImpl(wsUrl, { headers }) : new webSocketImpl(wsUrl)
    } catch {
      // 兼容不支持第 2 参数 options.headers 的自定义/浏览器 WebSocket 实现
      const fallbackUrl = cfg.secrets.apiToken
        ? `${wsUrl}?token=${encodeURIComponent(cfg.secrets.apiToken)}`
        : wsUrl
      ws = new webSocketImpl(fallbackUrl)
    }

    const finalsQueue = []
    const partialsQueue = []
    let latestPartial = null
    let closed = false
    let readyResolved = false
    let closeWaiter = null
    let flushWaiter = null
    let streamError = null

    const markClosed = (reason = null) => {
      if (closed) return
      closed = true
      state.activeRemoteStreams = Math.max(0, state.activeRemoteStreams - 1)
      if (reason && !streamError) {
        streamError = new Error(redactRemoteAsrText(reason, cfg.secrets))
      }
      if (flushWaiter) {
        const w = flushWaiter
        flushWaiter = null
        clearTimeout(w.timer)
        w.resolve()
      }
      if (closeWaiter) {
        const w = closeWaiter
        closeWaiter = null
        clearTimeout(w.timer)
        w.resolve()
      }
    }

    const readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (readyResolved) return
        readyResolved = true
        try {
          ws.close()
        } catch (closeErr) {
          logger?.debug?.(`dsh-assistant: H20 握手超时关闭 socket 异常: ${closeErr?.message ?? closeErr}`)
        }
        const err = new Error(`H20 快轨 WebSocket 握手超时 (${connectTimeout}ms)`)
        err.code = 'REMOTE_ASR_TIMEOUT'
        tripCircuit(err, cfg.secrets)
        reject(err)
      }, connectTimeout)
      timer.unref?.()

      const failBeforeReady = (err) => {
        if (readyResolved) return
        readyResolved = true
        clearTimeout(timer)
        const msg = tripCircuit(err, cfg.secrets)
        const wrapped = new Error(msg)
        wrapped.code = err?.code ?? 'REMOTE_ASR_CONNECT_FAILED'
        reject(wrapped)
      }

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({
            streamId: sid,
            sampleRate: Number(sampleRate) || 16000,
            hotwords: Array.isArray(hotwords) ? hotwords.slice(0, 128) : [],
            context: String(context || '').slice(0, 1000),
            ...(Number.isFinite(Number(maxUtteranceSec)) && Number(maxUtteranceSec) > 0 ? { maxUtteranceSec: Number(maxUtteranceSec) } : {}),
            ...(Number.isFinite(Number(minSilenceMs)) && Number(minSilenceMs) > 0 ? { minSilenceMs: Math.round(Number(minSilenceMs)) } : {}),
            ...(Number.isFinite(Number(partialIntervalMs)) && Number(partialIntervalMs) > 0 ? { partialIntervalMs: Math.round(Number(partialIntervalMs)) } : {}),
          }))
        } catch (err) {
          failBeforeReady(err)
        }
      })

      ws.addEventListener('message', (event) => {
        const rawData = typeof event?.data === 'string'
          ? event.data
          : (event?.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString('utf8')
            : String(event?.data ?? ''))
        let msg
        try {
          msg = JSON.parse(rawData)
        } catch (parseErr) {
          logger?.debug?.(`dsh-assistant: 忽略无法解析的 H20 WebSocket 帧: ${parseErr?.message ?? parseErr}`)
          return
        }
        const type = String(msg?.type ?? '')
        if (type === 'ready') {
          if (!readyResolved) {
            readyResolved = true
            clearTimeout(timer)
            state.activeRemoteStreams += 1
            recordSuccess()
            resolve(msg)
          }
          return
        }
        if (type === 'partial') {
          const item = {
            type: 'partial',
            streamId: sid,
            segIndex: Number(msg.segIndex ?? 0),
            startMs: Number.isFinite(Number(msg.startMs)) ? Number(msg.startMs) : null,
            endMs: Number.isFinite(Number(msg.endMs)) ? Number(msg.endMs) : null,
            text: String(msg.text ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim(),
            latencyMs: Number.isFinite(Number(msg.latencyMs)) ? Number(msg.latencyMs) : null,
            asrEngine: String(msg.asrEngine || 'qwen3-asr-1.7b'),
            speakerTrackId: msg.speakerTrackId ? String(msg.speakerTrackId) : null,
            ingestTier: 'fast_stream',
          }
          if (item.text) {
            latestPartial = item
            partialsQueue.push(item)
            try {
              onPartial?.(item)
            } catch (cbErr) {
              logger?.debug?.(`dsh-assistant: H20 partial 回调异常: ${cbErr?.message ?? cbErr}`)
            }
          }
          return
        }
        if (type === 'final') {
          const item = {
            type: 'final',
            streamId: sid,
            segIndex: Number(msg.segIndex ?? 0),
            startMs: Number.isFinite(Number(msg.startMs)) ? Number(msg.startMs) : null,
            endMs: Number.isFinite(Number(msg.endMs)) ? Number(msg.endMs) : null,
            text: String(msg.text ?? '').replace(PROMPT_CONTROL_TAG_RE, '').trim(),
            latencyMs: Number.isFinite(Number(msg.latencyMs)) ? Number(msg.latencyMs) : null,
            asrEngine: String(msg.asrEngine || 'qwen3-asr-1.7b'),
            speakerTrackId: msg.speakerTrackId ? String(msg.speakerTrackId) : null,
            ingestTier: 'fast_stream',
          }
          latestPartial = null
          if (item.text && !isDuplicateFinal(item)) {
            if (typeof onFinal === 'function') {
              try {
                onFinal(item)
              } catch (cbErr) {
                logger?.debug?.(`dsh-assistant: H20 final 回调异常: ${cbErr?.message ?? cbErr}`)
              }
            } else {
              finalsQueue.push(item)
            }
          }
          if (flushWaiter) {
            const w = flushWaiter
            flushWaiter = null
            clearTimeout(w.timer)
            w.resolve()
          }
          return
        }
        if (type === 'closed') {
          markClosed(null)
          return
        }
        if (type === 'error') {
          const detail = redactRemoteAsrText(msg.detail || 'H20 streaming error', cfg.secrets)
          const err = new Error(detail)
          err.code = 'REMOTE_ASR_STREAM_ERROR'
          if (!readyResolved) {
            failBeforeReady(err)
          } else {
            streamError = err
            tripCircuit(err, cfg.secrets)
            try {
              onError?.(err)
            } catch (cbErr) {
              logger?.debug?.(`dsh-assistant: H20 error 回调异常: ${cbErr?.message ?? cbErr}`)
            }
          }
        }
      })

      ws.addEventListener('error', (evt) => {
        if (closed) return
        const msg = evt?.message || evt?.error?.message || 'WebSocket connection error'
        const err = new Error(msg)
        if (!readyResolved) {
          failBeforeReady(err)
        } else {
          streamError = new Error(redactRemoteAsrText(msg, cfg.secrets))
          tripCircuit(streamError, cfg.secrets)
          try {
            onError?.(streamError)
          } catch (cbErr) {
            logger?.debug?.(`dsh-assistant: H20 socket error 回调异常: ${cbErr?.message ?? cbErr}`)
          }
        }
      })

      ws.addEventListener('close', (evt) => {
        const code = Number(evt?.code ?? 1000)
        const reason = evt?.reason ? String(evt.reason) : ''
        if (!readyResolved) {
          const err = new Error(code === 4401 ? 'H20 WebSocket 鉴权失败 (4401)' : `H20 WebSocket 建连关闭 (${code}${reason ? `: ${reason}` : ''})`)
          err.code = code === 4401 ? 'REMOTE_ASR_UNAUTHORIZED' : 'REMOTE_ASR_WS_CLOSED'
          failBeforeReady(err)
        } else if (!closed) {
          const unexpected = code !== 1000 && code !== 1005
          markClosed(unexpected ? `H20 WebSocket 意外断开 (${code})` : null)
          if (unexpected) {
            tripCircuit(`H20 WebSocket 意外断开 (${code})`, cfg.secrets)
            try {
              onError?.(streamError)
            } catch (cbErr) {
              logger?.debug?.(`dsh-assistant: H20 socket close 回调异常: ${cbErr?.message ?? cbErr}`)
            }
          }
        }
      })
    })

    await readyPromise

    function drainEvents() {
      const finals = finalsQueue.splice(0, finalsQueue.length)
      const partials = partialsQueue.splice(0, partialsQueue.length)
      return { finals, partials, latestPartial }
    }

    async function sendPcm(pcmInput) {
      if (closed || ws.readyState !== 1) {
        const err = streamError ?? new Error('H20 快轨 WebSocket 已断开')
        err.code = err.code || 'REMOTE_ASR_WS_CLOSED'
        throw err
      }
      const buf = Buffer.isBuffer(pcmInput)
        ? pcmInput
        : Buffer.from(String(pcmInput ?? ''), 'base64')
      if (!buf.length) {
        return { ok: true, ...drainEvents() }
      }
      try {
        for (let off = 0; off < buf.length; off += FAST_STREAM_FRAME_BYTES) {
          const frame = buf.subarray(off, Math.min(off + FAST_STREAM_FRAME_BYTES, buf.length))
          ws.send(frame)
        }
      } catch (err) {
        const msg = tripCircuit(err, cfg.secrets)
        const wrapped = new Error(msg)
        wrapped.code = 'REMOTE_ASR_SEND_FAILED'
        markClosed(msg)
        throw wrapped
      }
      // 让出微任务/事件循环片刻以便同一批次到达的快速响应能顺带回传（绝不引入人工延迟阻塞）
      await new Promise((r) => setImmediate(r))
      if (streamError) throw streamError
      return { ok: true, ...drainEvents() }
    }

    async function flush({ waitMs = 350 } = {}) {
      if (closed || ws.readyState !== 1) {
        return { ok: true, ...drainEvents() }
      }
      try {
        ws.send(JSON.stringify({ cmd: 'flush' }))
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (flushWaiter?.timer === timer) flushWaiter = null
            resolve()
          }, Math.max(50, Math.min(waitMs, cfg.fastTimeoutMs)))
          timer.unref?.()
          flushWaiter = { resolve, timer }
        })
      } catch (err) {
        tripCircuit(err, cfg.secrets)
      }
      return { ok: true, ...drainEvents() }
    }

    async function close({ waitMs = 1500 } = {}) {
      if (!closed && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ cmd: 'close' }))
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              if (closeWaiter?.timer === timer) closeWaiter = null
              resolve()
            }, Math.max(100, Math.min(waitMs, 3000)))
            timer.unref?.()
            closeWaiter = { resolve, timer }
          })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 关闭 H20 快轨流发送 close 异常: ${redactRemoteAsrText(err?.message ?? err, cfg.secrets)}`)
        }
        try {
          ws.close(1000, 'client_close')
        } catch (closeErr) {
          logger?.debug?.(`dsh-assistant: 主动关闭 H20 WebSocket 异常: ${closeErr?.message ?? closeErr}`)
        }
      }
      markClosed(null)
      return { ok: true, ...drainEvents() }
    }

    return {
      streamId: sid,
      transport: 'direct_http',
      isOpen: () => !closed && ws.readyState === 1,
      getMetrics: () => ({
        transport: 'direct_http',
        ewmaRttMs: 0,
        lastRttMs: 0,
        targetBatchMs: 0,
        pendingAudioMs: 0,
        inFlightAudioMs: 0,
        backlogAudioMs: 0,
        slidingRtf: 0,
        consecutiveSlowPushes: 0,
        rpcCount: 0,
        coalescedChunks: 0,
      }),
      sendPcm,
      flush,
      close,
      drainEvents,
    }
  }

  /** 执行单次音频负载（已压缩/单窗）的慢轨 5 步精修提交与轮询。 */
  async function refineSinglePayload({
    cfg,
    mcpTr,
    rawBytes,
    filename,
    mimeType,
    meta,
    sync = false,
    totalTimeout,
    pollStep,
    signal = null,
    onProgress = null,
  }) {
    const deadlineMs = now() + totalTimeout

    if (mcpTr) {
      let submitData
      try {
        const audioRef = await uploadBytesToMcp(mcpTr, rawBytes, {
          filename,
          contentType: mimeType,
          timeoutMs: Math.min(totalTimeout, 180_000),
          signal,
        })
        submitData = await mcpTr.callTool('ear_refine_submit', {
          ...audioRef,
          meta,
        }, { timeoutMs: Math.min(totalTimeout, sync ? totalTimeout : 60_000), signal })
        recordSuccess()
      } catch (err) {
        if (err?.code !== 'REMOTE_ASR_UNAUTHORIZED' && err?.code !== 'REMOTE_ASR_HMAC_INVALID') {
          tripCircuit(err, cfg.secrets)
        } else {
          recordFailureMeta(err, cfg.secrets)
        }
        throw err
      }
      if (submitData?.status === 'completed' && Array.isArray(submitData?.segments)) {
        return sanitizeRefineEnvelope(submitData)
      }
      const jobId = String(submitData?.jobId ?? '').trim()
      if (!jobId) {
        throw new Error('H20 MCP ear_refine_submit 未返回有效 jobId')
      }
      try {
        onProgress?.({ stage: 'submitted', jobId, status: submitData.status || 'queued' })
      } catch (cbErr) {
        logger?.debug?.(`dsh-assistant: H20 MCP 慢轨提交进度回调异常: ${cbErr?.message ?? cbErr}`)
      }
      while (now() < deadlineMs) {
        await sleep(pollStep, signal)
        const remaining = Math.max(1000, deadlineMs - now())
        const pollData = await mcpTr.callTool('ear_refine_poll', { jobId }, { timeoutMs: Math.min(remaining, 30_000), signal })
        const st = String(pollData?.status ?? '')
        try {
          onProgress?.({ stage: 'polling', jobId, status: st, queueDepth: pollData?.queueDepth ?? 0 })
        } catch (cbErr) {
          logger?.debug?.(`dsh-assistant: H20 MCP 慢轨轮询进度回调异常: ${cbErr?.message ?? cbErr}`)
        }
        if (st === 'completed' || (Array.isArray(pollData?.segments) && st !== 'failed' && st !== 'queued' && st !== 'running')) {
          recordSuccess()
          return sanitizeRefineEnvelope(pollData)
        }
        if (st === 'failed') {
          const err = new Error(redactRemoteAsrText(`H20 慢轨精修任务失败 (${jobId}): ${pollData?.error || 'unknown'}`, cfg.secrets))
          err.code = 'REMOTE_ASR_REFINE_FAILED'
          throw err
        }
      }
      const err = new Error(`H20 MCP 慢轨精修轮询超时 (${jobId}, ${Math.round(totalTimeout / 1000)}s)`)
      err.code = 'REMOTE_ASR_REFINE_TIMEOUT'
      throw err
    }

    const form = new FormData()
    form.append('audio', new Blob([rawBytes], { type: mimeType }), filename)
    form.append('meta', JSON.stringify(meta))

    let submitData
    try {
      const res = await fetchImpl(`${cfg.baseUrl}/v1/refine`, {
        method: 'POST',
        headers: buildAuthHeaders(cfg, { method: 'POST', path: '/v1/refine', bodyBytes: rawBytes }),
        body: form,
        signal: combineSignals(Math.min(totalTimeout, sync ? totalTimeout : 60_000), signal),
      })
      submitData = await readSignedJson(res, cfg)
      recordSuccess()
    } catch (err) {
      if (err?.code !== 'REMOTE_ASR_UNAUTHORIZED' && err?.code !== 'REMOTE_ASR_HMAC_INVALID') {
        tripCircuit(err, cfg.secrets)
      } else {
        recordFailureMeta(err, cfg.secrets)
      }
      throw err
    }

    if (submitData.status === 'completed' && Array.isArray(submitData.segments)) {
      return sanitizeRefineEnvelope(submitData)
    }

    const jobId = String(submitData.jobId ?? '').trim()
    if (!jobId) {
      throw new Error('H20 /v1/refine 未返回有效 jobId')
    }
    try {
      onProgress?.({ stage: 'submitted', jobId, status: submitData.status || 'queued' })
    } catch (cbErr) {
      logger?.debug?.(`dsh-assistant: H20 慢轨提交进度回调异常: ${cbErr?.message ?? cbErr}`)
    }

    const pollPath = `/v1/refine/${encodeURIComponent(jobId)}`
    while (now() < deadlineMs) {
      await sleep(pollStep, signal)
      const remaining = Math.max(1000, deadlineMs - now())
      const pollRes = await fetchImpl(`${cfg.baseUrl}${pollPath}`, {
        method: 'GET',
        headers: buildAuthHeaders(cfg, { method: 'GET', path: pollPath }),
        signal: combineSignals(Math.min(remaining, 30_000), signal),
      })
      const pollData = await readSignedJson(pollRes, cfg)
      const st = String(pollData.status ?? '')
      try {
        onProgress?.({ stage: 'polling', jobId, status: st, queueDepth: pollData.queueDepth ?? 0 })
      } catch (cbErr) {
        logger?.debug?.(`dsh-assistant: H20 慢轨轮询进度回调异常: ${cbErr?.message ?? cbErr}`)
      }
      if (st === 'completed') {
        recordSuccess()
        return sanitizeRefineEnvelope(pollData)
      }
      if (st === 'failed') {
        const err = new Error(redactRemoteAsrText(`H20 慢轨精修任务失败 (${jobId}): ${pollData.error || 'unknown'}`, cfg.secrets))
        err.code = 'REMOTE_ASR_REFINE_FAILED'
        throw err
      }
    }

    const err = new Error(`H20 慢轨精修轮询超时 (${jobId}, ${Math.round(totalTimeout / 1000)}s)`)
    err.code = 'REMOTE_ASR_REFINE_TIMEOUT'
    throw err
  }

  /**
   * 慢轨 5 步精修流水线（POST /v1/refine + 轮询 GET /v1/refine/{jobId}）。
   * 仅上传单次推理音频与 Top-200 脱敏实体词表，绝不传数据库、声纹库或隐私正文；
   * 对大音频自动用本机 ffmpeg 压为 32kbps Opus（提速 8-20x），超长音频（>18 分钟）自动分窗精修并跨窗合并 192d 说话人轨道。
   */
  async function refineAudio({
    audioPath = null,
    audioBuffer = null,
    filename = '',
    mimeType = '',
    sourceId = '',
    language = 'zh',
    hotwords = [],
    domainEntities = [],
    asrMode = null,
    enableEnhance = null,
    enableSeparate = null,
    enableAlign = null,
    enableRefineLlm = null,
    sync = false,
    signal = null,
    timeoutMs = null,
    pollIntervalMs = null,
    onProgress = null,
  } = {}) {
    const cfg = currentConfig()
    const mcpTr = activeMcpTransport(cfg)
    if (!cfg.enabled || (!mcpTr && !cfg.baseUrl)) {
      const err = new Error('H20 远端语音未启用或未配置地址')
      err.code = 'REMOTE_ASR_DISABLED'
      throw err
    }
    if (!mcpTr && typeof fetchImpl !== 'function') {
      throw new Error('fetch 不可用')
    }

    const meta = {
      sourceId: String(sourceId || ''),
      language: String(language || 'zh'),
      hotwords: Array.isArray(hotwords) ? hotwords.slice(0, 128) : [],
      domainEntities: Array.isArray(domainEntities) ? domainEntities.slice(0, 200) : [],
      enableEnhance: enableEnhance ?? cfg.enableEnhance,
      enableSeparate: enableSeparate ?? cfg.enableSeparate,
      enableAlign: enableAlign ?? cfg.enableAlign,
      enableRefineLlm: enableRefineLlm ?? cfg.enableRefineLlm,
      asrMode: asrMode || cfg.slowRefineAsrMode,
      ...(sync ? { sync: true } : {}),
    }

    const totalTimeout = Math.max(5000, Number(timeoutMs ?? cfg.slowRefineTimeoutMs) || DEFAULT_REMOTE_ASR_SLOW_TIMEOUT_MS)
    const pollStep = Math.max(50, Number(pollIntervalMs ?? cfg.slowRefinePollIntervalMs) || DEFAULT_REMOTE_ASR_SLOW_POLL_MS)

    // 文件路径模式：针对大文件自动 Opus 压缩 + 超 18 分钟自动分窗精修并跨窗无缝归并说话人轨道
    if (!Buffer.isBuffer(audioBuffer) && audioPath) {
      let fileSize = 0
      try {
        fileSize = (await stat(audioPath)).size
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 读取音频文件大小跳过（${audioPath}）: ${err?.message ?? err}`)
      }
      const winSec = Math.max(60, Number(refineWindowSec) || DEFAULT_REFINE_WINDOW_SEC)
      const compThresh = Math.max(64 * 1024, Number(compressThresholdBytes) || DEFAULT_COMPRESS_THRESHOLD_BYTES)
      const isWav = /\.wav$/i.test(audioPath)
      const shouldInspect = Boolean(fileSize >= compThresh && (mcpTr || fileSize > DEFAULT_MCP_MAX_UPLOAD_BYTES))

      if (shouldInspect) {
        let durSec = await probeAudioDurationSec(audioPath, { execImpl: execFileImpl, ffprobeBin, signal, logger })
        if (!durSec && isWav && fileSize > 44) {
          durSec = (fileSize - 44) / 32_000
        }

        // 分支 A：超长录音（> 18 分钟 或 原始体积超 24 MB）→ 按 18 分钟分窗 Opus 压缩并逐窗送 H20 精修，再跨窗合并 192d 轨道
        if ((durSec && durSec > winSec * 1.05) || fileSize > DEFAULT_MCP_MAX_UPLOAD_BYTES) {
          const effectiveDur = durSec && durSec > 0 ? durSec : Math.max(winSec + 60, (fileSize / (16_000)))
          const windowTotal = Math.max(1, Math.ceil(effectiveDur / winSec))
          const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-ear-win-'))
          try {
            const windowResults = []
            logger?.info?.(`dsh-assistant: H20 长录音自动分窗精修（sourceId=${sourceId || basename(audioPath)}，时长≈${Math.round(effectiveDur)}s，共 ${windowTotal} 窗）`)
            for (let idx = 0; idx < windowTotal; idx += 1) {
              if (signal?.aborted) throw new Error('H20 慢轨精修已取消')
              const startSec = idx * winSec
              const spanSec = Math.min(winSec, Math.max(1, effectiveDur - startSec))
              const outPath = join(tmpDir, `win_${idx}.ogg`)
              const winBytes = await transcodeAudioWindowToOpus({
                audioPath,
                outPath,
                startSec,
                durationSec: spanSec,
                bitrateKbps: 32,
                execImpl: execFileImpl,
                ffmpegBin,
                signal,
              })
              if (!winBytes || winBytes.length < 64) continue
              const winMeta = { ...meta, sourceId: `${meta.sourceId || basename(audioPath)}#w${idx + 1}/${windowTotal}` }
              const env = await refineSinglePayload({
                cfg,
                mcpTr,
                rawBytes: winBytes,
                filename: `${basename(audioPath, '.wav')}_w${idx + 1}.ogg`,
                mimeType: 'audio/ogg',
                meta: winMeta,
                sync,
                totalTimeout,
                pollStep,
                signal,
                onProgress,
              })
              windowResults.push({ offsetMs: Math.round(startSec * 1000), envelope: env })
              try {
                onProgress?.({ stage: 'window_done', windowIndex: idx + 1, windowTotal, sourceId: meta.sourceId })
              } catch (cbErr) {
                logger?.debug?.(`dsh-assistant: H20 分窗进度回调异常: ${cbErr?.message ?? cbErr}`)
              }
            }
            return mergeWindowedRefineEnvelopes(windowResults, { sourceId: meta.sourceId })
          } finally {
            await rm(tmpDir, { recursive: true, force: true }).catch((rmErr) => {
              logger?.debug?.(`dsh-assistant: 清理 H20 分窗临时目录失败: ${rmErr?.message ?? rmErr}`)
            })
          }
        }

        // 分支 B：中短录音（<= 18 分钟且 >= 512 KiB 的 WAV/大文件）→ 压为 32kbps Opus OGG 提速 8-10x
        if (isWav || fileSize > 4 * 1024 * 1024) {
          const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-ear-cmp-'))
          let compressedOpus = null
          try {
            const outPath = join(tmpDir, 'compressed.ogg')
            const opusBytes = await transcodeAudioWindowToOpus({
              audioPath,
              outPath,
              bitrateKbps: 32,
              execImpl: execFileImpl,
              ffmpegBin,
              signal,
            })
            if (opusBytes && opusBytes.length > 64 && opusBytes.length < fileSize * 0.9) {
              logger?.debug?.(`dsh-assistant: H20 上传音频已压缩 Opus（${(fileSize / 1024 / 1024).toFixed(2)}MB -> ${(opusBytes.length / 1024 / 1024).toFixed(2)}MB）`)
              compressedOpus = opusBytes
            }
          } catch (cmpErr) {
            logger?.debug?.(`dsh-assistant: H20 Opus 压缩回退原文件直传: ${cmpErr?.message ?? cmpErr}`)
          } finally {
            await rm(tmpDir, { recursive: true, force: true }).catch((rmErr) => {
              logger?.debug?.(`dsh-assistant: 清理 H20 压缩临时目录失败: ${rmErr?.message ?? rmErr}`)
            })
          }
          if (compressedOpus) {
            return await refineSinglePayload({
              cfg,
              mcpTr,
              rawBytes: compressedOpus,
              filename: `${basename(audioPath).replace(/\.[^.]+$/u, '')}.ogg`,
              mimeType: 'audio/ogg',
              meta,
              sync,
              totalTimeout,
              pollStep,
              signal,
              onProgress,
            })
          }
        }
      }
    }

    const rawBytes = Buffer.isBuffer(audioBuffer)
      ? audioBuffer
      : (audioPath ? await readFile(audioPath) : null)
    if (!rawBytes || !rawBytes.length) {
      throw new Error('H20 慢轨精修需要有效的音频内容或 audioPath')
    }
    const resolvedName = String(filename || (audioPath ? basename(audioPath) : 'audio.wav')).trim() || 'audio.wav'
    const resolvedMime = String(mimeType || guessAudioMime(resolvedName))

    return refineSinglePayload({
      cfg,
      mcpTr,
      rawBytes,
      filename: resolvedName,
      mimeType: resolvedMime,
      meta,
      sync,
      totalTimeout,
      pollStep,
      signal,
      onProgress,
    })
  }

  /** POST /v1/voiceprint/embed 提取 192 维 3D-Speaker ERes2NetV2 声纹向量。 */
  async function extractVoiceprint({
    audioPath = null,
    audioBuffer = null,
    filename = '',
    mimeType = '',
    signal = null,
    timeoutMs = 30_000,
  } = {}) {
    const cfg = currentConfig()
    const mcpTr = activeMcpTransport(cfg)
    if (!cfg.enabled || (!mcpTr && !cfg.baseUrl)) {
      const err = new Error('H20 远端语音未启用或未配置地址')
      err.code = 'REMOTE_ASR_DISABLED'
      throw err
    }
    if (!mcpTr && typeof fetchImpl !== 'function') {
      throw new Error('fetch 不可用')
    }
    const rawBytes = Buffer.isBuffer(audioBuffer)
      ? audioBuffer
      : (audioPath ? await readFile(audioPath) : null)
    if (!rawBytes || !rawBytes.length) {
      throw new Error('提取 H20 声纹需要有效的音频内容或 audioPath')
    }
    const resolvedName = String(filename || (audioPath ? basename(audioPath) : 'sample.wav')).trim() || 'sample.wav'
    const resolvedMime = String(mimeType || guessAudioMime(resolvedName))

    let data
    if (mcpTr) {
      const audioRef = await uploadBytesToMcp(mcpTr, rawBytes, {
        filename: resolvedName,
        contentType: resolvedMime,
        timeoutMs,
        signal,
      })
      data = await mcpTr.callTool('ear_voiceprint_embed', audioRef, { timeoutMs, signal })
    } else {
      const form = new FormData()
      form.append('audio', new Blob([rawBytes], { type: resolvedMime }), resolvedName)

      const res = await fetchImpl(`${cfg.baseUrl}/v1/voiceprint/embed`, {
        method: 'POST',
        headers: buildAuthHeaders(cfg, { method: 'POST', path: '/v1/voiceprint/embed', bodyBytes: rawBytes }),
        body: form,
        signal: combineSignals(timeoutMs, signal),
      })
      data = await readSignedJson(res, cfg)
    }
    const embedding = Array.isArray(data.embedding)
      ? data.embedding.map((v) => Number(v)).filter((v) => Number.isFinite(v))
      : []
    if (!embedding.length) {
      throw new Error('H20 /v1/voiceprint/embed 未返回有效向量')
    }
    recordSuccess()
    return {
      ok: true,
      embeddingEngine: String(data.embeddingEngine || H20_EMBEDDING_ENGINE).trim() || H20_EMBEDDING_ENGINE,
      embedding,
      dim: embedding.length,
      snrDb: Number.isFinite(Number(data.snrDb)) ? Number(data.snrDb) : null,
    }
  }

  function status() {
    const cfg = currentConfig()
    const circuitOpen = isCircuitOpen()
    const effectiveTransport = activeMcpTransport(cfg)?.kind ?? cfg.resolvedTransport
    const actionRequired = (!cfg.enabled || cfg.mode === 'local_mlx' || !state.lastError || state.lastHealthOk === true)
      ? null
      : (state.lastErrorCode === 'REMOTE_ASR_MCP_UNAVAILABLE'
        || (effectiveTransport === 'dsh_host_mcp' && /尚未接入|尚未建立接入|配对码|未启用\s*MCP/u.test(state.lastError)))
        ? 'pair_h20_mcp'
        : (state.lastErrorCode === 'REMOTE_ASR_UNAUTHORIZED' || state.lastErrorCode === 'REMOTE_ASR_HMAC_INVALID')
          ? 'check_credentials'
          : (circuitOpen || state.circuit === 'open')
            ? 'check_connection'
            : null
    return {
      routeScope: normalizedScope,
      mode: cfg.mode,
      displayName: cfg.displayName,
      enabled: cfg.enabled,
      directEnabled: cfg.directEnabled,
      directTransport: cfg.directTransport,
      dstnEnabled: cfg.dstnEnabled,
      dstnTransport: cfg.dstnTransport,
      transport: cfg.transport,
      resolvedTransport: cfg.resolvedTransport,
      effectiveTransport,
      baseUrl: cfg.baseUrl,
      mcpUrl: cfg.mcpUrl,
      dstnPlatformUrl: cfg.dstnPlatformUrl,
      dstnIntegrationId: cfg.dstnIntegrationId || null,
      dstnSupplyId: cfg.dstnSupplyId || null,
      dstnServiceId: cfg.dstnServiceId,
      fastTimeoutMs: cfg.fastTimeoutMs,
      healthProbeIntervalMs: cfg.healthProbeIntervalMs,
      slowRefineEnabled: cfg.slowRefineEnabled,
      slowRefineAsrMode: cfg.slowRefineAsrMode,
      enableEnhance: cfg.enableEnhance,
      enableSeparate: cfg.enableSeparate,
      enableAlign: cfg.enableAlign,
      enableRefineLlm: cfg.enableRefineLlm,
      hasToken: cfg.secretInfo.hasToken,
      tokenFingerprint: cfg.secretInfo.tokenFingerprint,
      hasHmacSecret: cfg.secretInfo.hasHmacSecret,
      hmacFingerprint: cfg.secretInfo.hmacFingerprint,
      hasDstnToken: cfg.secretInfo.hasDstnToken,
      dstnTokenFingerprint: cfg.secretInfo.dstnTokenFingerprint,
      dstnConsumerId: cfg.secretInfo.dstnConsumerId,
      dstnEmail: cfg.secretInfo.dstnEmail,
      dstnRuntime: dstnMcpTransport.status(),
      dshHostMcp: dshHostMcpTransport.status(),
      secretSource: cfg.secretInfo.source,
      circuit: circuitOpen ? 'open' : state.circuit,
      openUntil: circuitOpen && state.openUntilMs ? new Date(state.openUntilMs).toISOString() : null,
      consecutiveFailures: state.consecutiveFailures,
      circuitOpenCount: state.circuitOpenCount,
      fallbackCount: state.fallbackCount,
      activeRemoteStreams: state.activeRemoteStreams,
      lastHealthAt: state.lastHealthAt,
      lastHealthOk: state.lastHealthOk,
      health: state.lastHealth,
      lastError: state.lastError,
      lastErrorCode: state.lastErrorCode,
      actionRequired,
      lastFailureAt: state.lastFailureAt,
      lastRecoveredAt: state.lastRecoveredAt,
    }
  }

  function resetCircuit() {
    state.circuit = 'closed'
    state.openUntilMs = 0
    state.consecutiveFailures = 0
    state.lastError = null
    state.lastErrorCode = null
    clearRecoveryProbe()
  }

  function stop() {
    stopped = true
    clearRecoveryProbe()
    void mcpHttpTransport.close()
    void dstnMcpTransport.close()
    void dshHostMcpTransport.close()
  }

  async function dshListMcpServices(opts = {}) {
    return dshHostMcpTransport.listDeepshareServices(opts)
  }

  async function dshConnectMcpService(opts = {}) {
    const res = await dshHostMcpTransport.connectDeepshareService(opts)
    resetCircuit()
    return res
  }

  async function dshPairMcpService(code) {
    const res = await dshHostMcpTransport.pairDeepshareService(code)
    resetCircuit()
    return res
  }

  return {
    currentConfig,
    isConfigured,
    isCircuitOpen,
    shouldTryFastTrack,
    shouldTrySlowTrack,
    checkHealth,
    openStream,
    refineAudio,
    extractVoiceprint,
    listMcpTools,
    callMcpTool,
    readMcpResource,
    dstnSendEmailCode,
    dstnVerifyEmailCode,
    dstnPairMcp,
    dstnListDirectory,
    dshListMcpServices,
    dshConnectMcpService,
    dshPairMcpService,
    tripCircuit,
    noteFallback,
    resetCircuit,
    status,
    stop,
  }
}
