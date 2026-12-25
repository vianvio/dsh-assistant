/**
 * workbench-audio-hub —— L0 统一多源听觉接入中枢（小助理的耳朵）。
 *
 * 架构职责：
 *  1. 标准 `AudioSourceProvider` 契约与注册表：平行承载 `realtime_stream`（实时流）、
 *     `sync_pull`（周期/按需离线拉取）与 `push_ingest`（本机回环推流/导入），
 *     统一管理启停、健康态、设备指标、错误退避与热更新配置，下游零通道特判。
 *  2. 跨源确定性去重与谱系融合：
 *     - Tier 1：精确外部/规范键（如 `a1:<sn>:<fid>`、`dws:<taskUuid>`）；
 *     - Tier 2：音频内容 SHA-256 指纹匹配；
 *     - Tier 3：跨源起止时间窗口 + 时长容差 / 逐字稿三元组 Jaccard 内容指纹匹配。
 *     防止同一段录音在 A1 蓝牙实时流、A1 蓝牙离线拉取与钉钉 DWS 云端之间重复转写
 *     或重复写入 L1/L2，同时完整保留来源谱系（provenance）与高保真归档升级能力。
 *  3. 实时增量入库与自动 Episode 切分：
 *     - 实时音频流按 VAD 说话段经由常驻 MLX ASR 低延迟增量落入 L1 `episodic_events` + FTS5；
 *     - 长静音间隙（默认 10 分钟）或 `stream_stop` 自动通过 `planPendingSpans()` 切出 `meeting` Episode，
 *       驱动 L2 消化与即时 L3 综合，边录边可查、不重不漏。
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createRecordingAdapter } from './adapters/recording-adapter.js'
import { redactSecrets } from './workbench-dws.js'
import { sha256Hex } from './workbench-memory-rules.js'
import { dayKeyInZone } from './workbench-telemetry.js'
import {
  ERES2NET_EMBEDDING_ENGINE,
  createVoiceprintManager,
  extractPreviewClipFromLocalAudio,
} from './workbench-audio-voiceprint.js'
import { levenshteinDistance } from './workbench-remote-asr.js'
import { createAudioArbiter } from './workbench-audio-arbiter.js'
import {
  buildLiveWorkingContext,
  classifyAudioScene,
  detectMediaLyricsContent,
  evaluateLiveEpisodeBoundary,
  extractOralTodoCandidates,
  normalizeTodoDedupeKey,
  splitTranscriptEventsIntoEpisodes,
} from './workbench-audio-intelligence.js'

const RECORDING_PREFIX = 'recording:'

export const AUDIO_INGEST_MODES = Object.freeze([
  'realtime_stream',
  'sync_pull',
  'push_ingest',
])

export const AUDIO_SOURCE_STATES = Object.freeze([
  'disabled',
  'idle',
  'starting',
  'scanning',
  'connecting',
  'connected',
  'streaming',
  'syncing',
  'degraded',
  'error',
  'unavailable',
])

/** 构造标准可插拔 AudioSourceProvider 描述对象。 */
export function defineAudioSourceProvider(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('AudioSourceProvider 必须是对象')
  const id = String(spec.id ?? '').trim()
  if (!id) throw new Error('AudioSourceProvider 需要唯一 id')
  const modes = [...new Set((Array.isArray(spec.modes) ? spec.modes : []).filter((m) => AUDIO_INGEST_MODES.includes(m)))]
  if (!modes.length) throw new Error(`AudioSourceProvider(${id}) 至少声明一种有效接入模式`)
  return Object.freeze({
    id,
    name: String(spec.name || id),
    kind: String(spec.kind || 'custom'),
    modes: Object.freeze(modes),
    description: String(spec.description || ''),
    start: typeof spec.start === 'function' ? spec.start : async () => {},
    stop: typeof spec.stop === 'function' ? spec.stop : async () => {},
    refreshSettings: typeof spec.refreshSettings === 'function' ? spec.refreshSettings : async () => {},
    sync: typeof spec.sync === 'function' ? spec.sync : null,
    status: typeof spec.status === 'function' ? spec.status : () => ({ state: 'idle' }),
    isEnabled: typeof spec.isEnabled === 'function' ? spec.isEnabled : () => true,
    ...(spec.controls && typeof spec.controls === 'object' ? { controls: spec.controls } : {}),
  })
}

export function sanitizeAudioToken(raw) {
  return String(raw ?? 'default').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '') || 'default'
}

/** 生成钉钉 A1 设备的规范确定性去重键。 */
export function buildA1DedupKeys({ serialNumber, fid, deviceId } = {}) {
  const keys = []
  const fidStr = fid !== null && fid !== undefined && String(fid).trim() !== '' ? String(fid).trim() : ''
  const sn = String(serialNumber ?? '').trim()
  const dev = String(deviceId ?? '').trim()
  if (sn && fidStr) keys.push(`a1:${sn}:${fidStr}`)
  else if (dev && fidStr) keys.push(`a1:${dev}:${fidStr}`)
  if (fidStr) keys.push(`a1_fid:${fidStr}`)
  return keys
}

export function maskSerial(serial) {
  const s = String(serial ?? '').trim()
  if (!s) return ''
  if (s.length <= 6) return s
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

/** 将时间戳按本机或指定时区格式化为「MM-DD HH:mm」（严禁直接截取 UTC ISO 字符串）。 */
export function formatLocalRecordingStamp(value, timezone = null) {
  if (value === null || value === undefined || value === '') return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone || undefined,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date)
    const get = (type) => parts.find((p) => p.type === type)?.value ?? ''
    const hh = get('hour') === '24' ? '00' : get('hour')
    return `${get('month')}-${get('day')} ${hh}:${get('minute')}`
  } catch {
    const pad = (n) => String(n).padStart(2, '0')
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
}

/** 将文本规整为用于跨源去重的字符 2-gram 集合（中英文通用、抗语气词/标点差异）。 */
export function textShingles(text, n = 2) {
  const cleaned = String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
  const set = new Set()
  if (!cleaned) return set
  const chars = [...cleaned]
  if (chars.length <= n) {
    set.add(chars.join(''))
    return set
  }
  for (let i = 0; i <= chars.length - n; i += 1) {
    set.add(chars.slice(i, i + n).join(''))
  }
  return set
}

export function textJaccardSimilarity(textA, textB) {
  const a = textShingles(textA)
  const b = textShingles(textB)
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const item of a) {
    if (b.has(item)) inter += 1
  }
  const union = a.size + b.size - inter
  return union > 0 ? inter / union : 0
}

export function computeTranscriptFingerprint(segmentsOrText) {
  const raw = Array.isArray(segmentsOrText)
    ? segmentsOrText.map((s) => String(s?.text ?? s?.content ?? '').trim()).filter(Boolean).join('')
    : String(segmentsOrText ?? '')
  const cleaned = raw.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  if (!cleaned) return { sample: '', hash: '' }
  return {
    sample: cleaned.slice(0, 480),
    hash: sha256Hex(cleaned).slice(0, 24),
  }
}

async function computeFileSha256(filePath, logger) {
  if (!filePath || !existsSync(filePath)) return null
  return new Promise((resolve) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', (err) => {
      logger?.debug?.(`dsh-assistant: 计算归档音频 SHA-256 失败（${filePath}）: ${err?.message ?? err}`)
      resolve(null)
    })
  })
}

function isGenericRecordingTitle(title) {
  const t = String(title ?? '').trim()
  if (!t) return true
  return /^(A1\s*实时录音|A1\s*离线录音|Mac\s*实时收音|Mac\s*兜底录音|会议录音|实时录音|本地推送录音|本地导入录音|recording:)/u.test(t)
}

function uniqueStrings(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((x) => String(x ?? '').trim()).filter(Boolean))]
}

function mergeProvenanceList(existingList, entry) {
  const list = Array.isArray(existingList) ? [...existingList] : []
  const idx = list.findIndex((item) => (
    item.providerId === entry.providerId
    && item.ingestMode === entry.ingestMode
    && String(item.externalId ?? '') === String(entry.externalId ?? '')
  ))
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...entry, lastSeenAt: entry.seenAt }
  } else {
    list.push(entry)
  }
  return list.slice(-24)
}

export function createAudioIngestHub({
  store,
  localAsr = null,
  archiveDir = '',
  onCaptured = () => {},
  onEpisodeEnqueued = () => {},
  enqueueTranscription = null,
  transcribeRecording = null,
  extractPreviewClipImpl = null,
  arbiterOptions = {},
  logger = console,
  now = () => Date.now(),
  liveWatchdogIntervalMs = 30_000,
  fastTrackMaxBacklogMs = null,
} = {}) {
  if (!store) throw new Error('createAudioIngestHub 需要 store')

  const iso = (ms = now()) => new Date(ms).toISOString()
  const providers = new Map()
  const activeStreams = new Map()
  const recentLiveRing = []
  const recentOralTodos = []
  const MAX_RECENT_RING = 200
  const MAX_ORAL_TODO_RING = 50
  const audioWorkerId = `audio-asr:${process.pid}`
  const refineWorkerId = `audio-refine:${process.pid}`

  const voiceprints = createVoiceprintManager({
    store,
    archiveDir,
    onChanged: (ev) => onCaptured(ev),
    logger,
    now,
  })

  const arbiter = createAudioArbiter({
    getA1Controls: () => providers.get('a1-ble')?.controls ?? null,
    getMacControls: () => providers.get('mac-audio')?.controls ?? null,
    onStateChange: (arbSt) => onCaptured({
      kind: 'audio_arbiter_state',
      state: arbSt.state,
      activeEar: arbSt.activeEar,
      muted: arbSt.muted,
    }),
    logger,
    now,
    ...(arbiterOptions && typeof arbiterOptions === 'object' ? arbiterOptions : {}),
  })

  let started = false
  let watchdogTimer = null
  let hubController = null
  let audioDrainPromise = null
  let refineDrainPromise = null
  let transcribingState = null
  let refiningState = null
  const metrics = {
    liveStreamsStarted: 0,
    liveStreamsCompleted: 0,
    liveSegmentsIngested: 0,
    livePartialCount: 0,
    liveHandoverDedupCount: 0,
    systemEchoDedupCount: 0,
    sameStreamDedupCount: 0,
    mediaLyricsFilteredCount: 0,
    fastTrackSkippedFrames: 0,
    fastTrackSkippedAudioMs: 0,
    fastTrackSkipEvents: 0,
    systemAudioVoiceprintSkippedCount: 0,
    fastTrackPendingSkippedCount: 0,
    archivedIngested: 0,
    transcribedCount: 0,
    slowRefineCompleted: 0,
    slowRefineFailed: 0,
    slowRefineReDigested: 0,
    deduplicatedCount: 0,
    highFidelityUpgrades: 0,
    episodesCutFromLive: 0,
    ambientSkippedCount: 0,
    oralTodosCreated: 0,
  }

  function settingsNow() {
    return store.settings?.() ?? {}
  }

  function resolveFastTrackMaxBacklogMs(cfg = settingsNow()) {
    if (fastTrackMaxBacklogMs !== null && fastTrackMaxBacklogMs !== undefined) {
      const n = Number(fastTrackMaxBacklogMs)
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
    }
    const raw = cfg?.audioSources?.fastTrack?.maxBacklogMs
    if (raw === 0 || raw === '0') return 0
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return Math.max(2_000, Math.min(300_000, Math.round(n)))
    return 20_000
  }

  /**
   * 规则 6.2（消灭声纹碎片核心铁律）：
   * - 显式配置 `voiceprints.fastTrackAllowPending === false` 时，快轨一律禁止创建 voiceprint_pending；
   * - 默认（`null`）在启用 H20 慢轨精修时自动禁建快轨 pending（仅做 >=0.74 只读高置信匹配），
   *   未知说话人统一留待慢轨整场轨道级高纯度建簇；纯本机无 H20 模式下保持原行为兼容。
   */
  function isFastTrackPendingAllowed(cfg = settingsNow()) {
    const explicit = cfg?.audioSources?.voiceprints?.fastTrackAllowPending
    if (typeof explicit === 'boolean') return explicit
    const slowRefineOn = cfg?.audioSources?.remoteAsr?.slowRefineEnabled !== false
    const remoteConfigured = Boolean(localAsr?.isRemoteConfigured?.() || cfg?.audioSources?.remoteAsr?.enabled)
    if (remoteConfigured && slowRefineOn) return false
    return true
  }

  function formatTrackFallbackRole(trackId, trackOrderMap, isSystemOnly = false) {
    if (isSystemOnly) return '系统音频'
    const id = String(trackId ?? '').trim()
    if (!id) return '发言人'
    const m = /^SPK_0*(\d+)$/i.exec(id)
    if (m) return `发言人 ${Number(m[1]) + 1}`
    if (!trackOrderMap.has(id)) trackOrderMap.set(id, trackOrderMap.size + 1)
    return `发言人 ${trackOrderMap.get(id)}`
  }

  /** 判断 H20 慢轨精修（v2）相对快轨（v1）是否存在显著纠偏（人名/专词/说话人变化），决定是否触发增量 L2 重综合。 */
  function evaluateRefinementDiff(prevEvents = [], nextEvents = [], refineRes = {}) {
    if (!prevEvents.length) {
      return { significant: true, reason: 'initial_refined_transcript', charDiffRatio: 1, editCount: Number(refineRes.totalEditCount ?? 0) }
    }
    const editCount = Number(refineRes.totalEditCount ?? 0)
    const prevNamed = new Set(prevEvents.filter((e) => e.role && !/^发言人(?:\s*\d+)?$/u.test(e.role)).map((e) => e.role))
    const nextNamed = new Set(nextEvents.filter((e) => e.role && !/^发言人(?:\s*\d+)?$/u.test(e.role)).map((e) => e.role))
    const prevRoles = new Set(prevEvents.map((e) => e.role || '发言人'))
    const nextRoles = new Set(nextEvents.map((e) => e.role || '发言人'))
    const speakerImproved = (
      [...nextNamed].some((r) => !prevNamed.has(r))
      || (nextRoles.size > prevRoles.size && nextRoles.size >= 2)
    )

    const clean = (list) => list.map((e) => String(e.content ?? e.text ?? '')).join('').replace(/[\s，。！？、；：,.!?;:"'“”‘’()（）[\]【】\-—…]+/gu, '')
    const prevStr = clean(prevEvents).slice(0, 550)
    const nextStr = clean(nextEvents).slice(0, 550)
    const denom = Math.max([...prevStr].length, [...nextStr].length, 1)
    const charDiffRatio = Number((levenshteinDistance(prevStr, nextStr) / denom).toFixed(4))

    if (editCount > 0) {
      return { significant: true, reason: 'entity_refinement_edits', charDiffRatio, editCount, speakerImproved }
    }
    if (speakerImproved) {
      return { significant: true, reason: 'speaker_diarization_upgraded', charDiffRatio, editCount, speakerImproved }
    }
    if (charDiffRatio >= 0.06) {
      return { significant: true, reason: 'text_diff_threshold', charDiffRatio, editCount, speakerImproved }
    }
    return { significant: false, reason: 'minor_diff_only', charDiffRatio, editCount, speakerImproved }
  }

  function segmentationPolicy(cfg = settingsNow()) {
    const seg = cfg?.audioSources?.segmentation ?? {}
    const silenceMin = Number(seg.silenceSplitMinutes ?? cfg?.audioSources?.a1Ble?.liveGapSplitMinutes ?? cfg?.localAsrGapSplitMinutes ?? 10)
    const rollingMin = Number(seg.rollingMaxMinutes ?? 15)
    const shiftSec = Number(seg.speakerShiftSplitSeconds ?? 90)
    return {
      silenceSplitMs: Math.max(60_000, (Number.isFinite(silenceMin) && silenceMin > 0 ? silenceMin : 10) * 60_000),
      rollingMaxMs: Math.max(120_000, (Number.isFinite(rollingMin) && rollingMin > 0 ? rollingMin : 15) * 60_000),
      speakerShiftPauseMs: Math.max(15_000, (Number.isFinite(shiftSec) && shiftSec > 0 ? shiftSec : 90) * 1000),
    }
  }

  function liveGapSplitMs(cfg = settingsNow()) {
    return segmentationPolicy(cfg).silenceSplitMs
  }

  function extractExistingDedupKeys(source) {
    const m = source?.metadata ?? {}
    const keys = new Set(uniqueStrings(m.dedupKeys))
    if (m.taskUuid) keys.add(`dws:${m.taskUuid}`)
    if (m.fid !== undefined && m.fid !== null && String(m.fid) !== '') {
      for (const k of buildA1DedupKeys({ serialNumber: m.deviceSn, fid: m.fid, deviceId: m.deviceId })) {
        keys.add(k)
      }
    }
    if (m.providerId && m.externalId) {
      keys.add(`ext:${m.providerId}:${m.externalId}`)
    }
    return keys
  }

  function extractExistingShas(source) {
    const m = source?.metadata ?? {}
    const shas = new Set(uniqueStrings(m.audioSha256s))
    if (m.audio?.sha256) shas.add(String(m.audio.sha256))
    if (m.asrAudioSha256) shas.add(String(m.asrAudioSha256))
    return shas
  }

  function extractExistingProviders(source) {
    const m = source?.metadata ?? {}
    const set = new Set()
    if (m.providerId) set.add(String(m.providerId))
    else if (m.taskUuid && !String(source?.id ?? '').startsWith('recording:a1')) set.add('dingtalk-dws')
    for (const p of (Array.isArray(m.provenance) ? m.provenance : [])) {
      if (p?.providerId) set.add(String(p.providerId))
    }
    return set
  }

  /**
   * 跨源三层确定性去重查询：
   *  - Tier 1: 精确规范键（a1:<sn>:<fid> / dws:<taskUuid> / ext:<provider>:<id>）
   *  - Tier 2: 音频内容 SHA-256 指纹
   *  - Tier 3: 跨源起止时间窗口（≤2min）+ 时长容差 / 逐字稿三元组 Jaccard 相似度（≥0.65）
   */
  function findMatchingRecordingSource({
    providerId = '',
    externalId = '',
    dedupKeys = [],
    audioSha256 = null,
    occurredAt = null,
    durationMs = null,
    transcriptText = '',
    captureMode = null,
    mediaSource = null,
  } = {}) {
    const recordings = store.listSources().filter((s) => s.kind === 'recording')
    if (!recordings.length) return { matched: false, source: null, matchTier: null }

    const candKeys = new Set(uniqueStrings([
      ...dedupKeys,
      providerId && externalId ? `ext:${providerId}:${externalId}` : '',
    ]))
    const directSourceId = externalId ? `${RECORDING_PREFIX}${externalId}` : ''

    // Tier 1: Exact key or direct sourceId match
    for (const src of recordings) {
      if (directSourceId && src.id === directSourceId) {
        return { matched: true, source: src, matchTier: 'exact_key' }
      }
      if (candKeys.size) {
        const existingKeys = extractExistingDedupKeys(src)
        for (const k of candKeys) {
          if (existingKeys.has(k)) {
            return { matched: true, source: src, matchTier: 'exact_key' }
          }
        }
      }
    }

    // Tier 2: Exact audio SHA-256 content hash match
    if (audioSha256) {
      const targetSha = String(audioSha256).trim()
      for (const src of recordings) {
        if (extractExistingShas(src).has(targetSha)) {
          return { matched: true, source: src, matchTier: 'audio_sha256' }
        }
      }
    }

    // Tier 3: Cross-provider temporal + duration or transcript content fingerprint match
    // 正交双轨严格隔离：Mac 纯系统音频轨（system_only / mediaSource=system_audio）是独立并行媒体轨，
    // 绝不在 Tier-3 与物理环境麦（a1-ble / mac mic_and_system）合并为同一 sourceId。
    const candIsSystemOnly = captureMode === 'system_only' || mediaSource === 'system_audio'
    if (candIsSystemOnly) {
      return { matched: false, source: null, matchTier: null }
    }

    const candTime = occurredAt ? Date.parse(occurredAt) : NaN
    const candDur = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : null
    const candText = String(transcriptText ?? '').trim()

    for (const src of recordings) {
      if (src.metadata?.captureMode === 'system_only' || src.metadata?.mediaSource === 'system_audio') {
        continue
      }
      const existingProviders = extractExistingProviders(src)
      const isCrossProvider = Boolean(providerId && existingProviders.size > 0 && !existingProviders.has(providerId))
      const isMacFallbackUpgradeCandidate = Boolean(
        providerId === 'a1-ble'
        && (src.metadata?.providerId === 'mac-audio' || src.metadata?.fallbackEar === true)
        && src.metadata?.captureMode !== 'system_only'
        && src.metadata?.mediaSource !== 'system_audio'
        && !src.metadata?.archiveUpgradedToA1,
      )
      const eligibleCrossMatch = isCrossProvider || isMacFallbackUpgradeCandidate
      const srcTime = src.occurredAt ? Date.parse(src.occurredAt) : NaN
      const srcDur = Number.isFinite(Number(src.metadata?.durationMs)) && Number(src.metadata?.durationMs) > 0
        ? Number(src.metadata.durationMs)
        : null
      const timeDelta = Number.isFinite(candTime) && Number.isFinite(srcTime) ? Math.abs(candTime - srcTime) : Infinity

      const srcEndedMs = src.metadata?.endedAt ? Date.parse(src.metadata.endedAt) : NaN
      const resolvedSrcDur = srcDur ?? (Number.isFinite(srcTime) && Number.isFinite(srcEndedMs) && srcEndedMs > srcTime ? (srcEndedMs - srcTime) : null)
      const candEnd = Number.isFinite(candTime) && candDur !== null ? candTime + candDur : NaN
      const srcEnd = Number.isFinite(srcTime) && resolvedSrcDur !== null ? srcTime + resolvedSrcDur : NaN
      const overlapMs = (Number.isFinite(candTime) && Number.isFinite(candEnd) && Number.isFinite(srcTime) && Number.isFinite(srcEnd))
        ? Math.max(0, Math.min(candEnd, srcEnd) - Math.max(candTime, srcTime))
        : 0

      if (eligibleCrossMatch && timeDelta <= 120_000) {
        if (src.metadata?.liveActive && timeDelta <= 60_000) {
          return { matched: true, source: src, matchTier: 'temporal_live_active' }
        }
        if (candDur !== null && resolvedSrcDur !== null && Math.min(candDur, resolvedSrcDur) >= 8_000) {
          const maxDur = Math.max(candDur, resolvedSrcDur)
          const tol = Math.max(15_000, maxDur * 0.18)
          if (Math.abs(candDur - resolvedSrcDur) <= tol) {
            return { matched: true, source: src, matchTier: 'temporal_duration' }
          }
        }
      }

      // Mac 兜底实时段 ↔ A1 稍后同步回来的同一时段：按对称时间窗重叠率匹配（防止 30m 录音被 30s 交接段误吞）
      if (eligibleCrossMatch && overlapMs >= 5_000 && candDur !== null && resolvedSrcDur !== null) {
        const maxDur = Math.max(candDur, resolvedSrcDur)
        if (overlapMs / maxDur >= 0.65) {
          return { matched: true, source: src, matchTier: 'temporal_overlap' }
        }
      }

      const minTextLen = (eligibleCrossMatch && overlapMs > 0) ? 12 : 24
      const simThreshold = (eligibleCrossMatch && overlapMs > 0) ? 0.55 : 0.65
      if (candText.length >= minTextLen && (timeDelta <= 30 * 60_000 || overlapMs > 0)) {
        const existingSample = String(src.metadata?.transcriptSample ?? '').trim()
        if (existingSample.length >= minTextLen && textJaccardSimilarity(candText, existingSample) >= simThreshold) {
          return { matched: true, source: src, matchTier: 'transcript_similarity' }
        }
      }
    }

    return { matched: false, source: null, matchTier: null }
  }

  /** 将新来源的谱系、去重键、更好的标题或更完整的音频归档无损合并到规范 Source。 */
  function mergeSourceProvenance(existing, {
    providerId,
    ingestMode,
    externalId,
    dedupKeys = [],
    title = null,
    audioPath = null,
    audioMime = null,
    audioBytes = null,
    audioSha256 = null,
    durationMs = null,
    remoteStatus = null,
    matchTier = 'exact_key',
    metadata = {},
  }) {
    const prevMeta = existing.metadata ?? {}
    const mergedDedupKeys = uniqueStrings([
      ...extractExistingDedupKeys(existing),
      ...dedupKeys,
      providerId && externalId ? `ext:${providerId}:${externalId}` : '',
    ])
    const mergedShas = uniqueStrings([
      ...extractExistingShas(existing),
      audioSha256 || '',
    ])
    const provenance = mergeProvenanceList(prevMeta.provenance, {
      providerId,
      ingestMode,
      externalId: externalId || null,
      seenAt: iso(),
      matchTier,
      ...(audioPath ? { audioPath } : {}),
      ...(title ? { title } : {}),
    })
    const alternateExternalIds = {
      ...(prevMeta.alternateExternalIds ?? {}),
      ...(providerId && externalId ? { [providerId]: externalId } : {}),
    }

    const nextMeta = {
      ...metadata,
      ...prevMeta,
      dedupKeys: mergedDedupKeys,
      audioSha256s: mergedShas,
      provenance,
      alternateExternalIds,
    }
    if (remoteStatus !== null && remoteStatus !== undefined && nextMeta.remoteStatus == null) {
      nextMeta.remoteStatus = remoteStatus
    }
    if (durationMs && (!nextMeta.durationMs || durationMs > nextMeta.durationMs)) {
      nextMeta.durationMs = durationMs
    }

    // 若原来源缺音频、实时流有丢包而离线拉取到了无损归档、或者原来源是 Mac 兜底而 A1 高保真归档回流，优先升级归档文件
    const hasExistingAudio = Boolean(prevMeta.audioPath && existsSync(prevMeta.audioPath))
    const incomingAudioValid = Boolean(audioPath && existsSync(audioPath))
    const isA1UpgradingMac = Boolean(
      incomingAudioValid
      && providerId === 'a1-ble'
      && (prevMeta.providerId === 'mac-audio' || prevMeta.fallbackEar === true)
      && prevMeta.captureMode !== 'system_only'
      && prevMeta.mediaSource !== 'system_audio'
      && !prevMeta.archiveUpgradedToA1,
    )
    let upgradedLossless = false
    let upgradedHighFidelity = false
    if (incomingAudioValid && (!hasExistingAudio || (prevMeta.gapCount > 0 && ingestMode === 'sync_pull') || isA1UpgradingMac)) {
      if (isA1UpgradingMac && prevMeta.audioPath) {
        nextMeta.fallbackMacAudioPath = prevMeta.audioPath
      }
      nextMeta.audioPath = audioPath
      nextMeta.audioMime = audioMime || (audioPath.endsWith('.ogg') ? 'audio/ogg' : 'audio/wav')
      nextMeta.audio = {
        status: 'archived',
        path: audioPath,
        bytes: audioBytes ?? statSync(audioPath).size,
        sha256: audioSha256 ?? null,
        mediaType: nextMeta.audioMime,
      }
      if (prevMeta.gapCount > 0 && ingestMode === 'sync_pull') {
        nextMeta.archiveUpgradedFromOffline = true
        nextMeta.gapCount = 0
        upgradedLossless = true
      }
      if (isA1UpgradingMac) {
        nextMeta.archiveUpgradedToA1 = true
        upgradedHighFidelity = true
        metrics.highFidelityUpgrades += 1
      }
    }

    const nextTitle = title && isGenericRecordingTitle(existing.title) && !isGenericRecordingTitle(title)
      ? title
      : existing.title

    const updated = store.putSource({
      id: existing.id,
      kind: 'recording',
      title: nextTitle,
      metadata: nextMeta,
    })
    return { source: updated, upgradedLossless, upgradedHighFidelity }
  }

  /** 对单条语音段执行声纹匹配或待确认聚类归并；`system_only` 媒体源与歌词片段跳过未知声纹待确认入队；快轨在 H20 模式下严禁创建 pending。 */
  function resolveSegmentSpeaker(seg, { sourceId, eventId, captureMode = null, mediaSource = null, fastTrack = false }) {
    const isSystemMedia = captureMode === 'system_only' || mediaSource === 'system_audio'
    const lyricsCheck = detectMediaLyricsContent(seg?.text ?? '', { isSystemAudio: isSystemMedia })
    const fallbackRole = String(seg?.speaker ?? '发言人').trim() || '发言人'
    if (isSystemMedia) {
      metrics.systemAudioVoiceprintSkippedCount += 1
      if (lyricsCheck.isLyrics) metrics.mediaLyricsFilteredCount += 1
      return {
        role: fallbackRole === '发言人' ? '系统音频' : fallbackRole,
        authority: 'meeting_participant',
        personId: seg?.personId ?? null,
        relationToOwner: '',
        voiceprintProfileId: null,
        isOwner: false,
        ignored: false,
        pendingVoiceprintId: null,
        voiceprintScore: null,
        mediaSource: 'system_audio',
        voiceprintSkipped: true,
        mediaLyricsFiltered: Boolean(lyricsCheck.isLyrics),
      }
    }
    if (lyricsCheck.isLyrics) {
      metrics.mediaLyricsFilteredCount += 1
      return {
        role: fallbackRole === '发言人' ? '背景声源' : fallbackRole,
        authority: 'external_system',
        personId: null,
        relationToOwner: '',
        voiceprintProfileId: null,
        isOwner: false,
        ignored: true,
        pendingVoiceprintId: null,
        voiceprintScore: null,
        mediaSource: null,
        voiceprintSkipped: true,
        mediaLyricsFiltered: true,
      }
    }
    const fallbackOwner = fallbackRole === '我' || seg?.isOwner === true || seg?.authority === 'user_direct'
    const base = {
      role: fallbackOwner ? '我' : fallbackRole,
      authority: fallbackOwner ? 'user_direct' : 'meeting_participant',
      personId: seg?.personId ?? null,
      relationToOwner: fallbackOwner ? '本人' : String(seg?.relationToOwner ?? ''),
      voiceprintProfileId: seg?.voiceprintProfileId ?? null,
      isOwner: fallbackOwner,
      ignored: false,
      pendingVoiceprintId: null,
      voiceprintScore: null,
      mediaSource: null,
      voiceprintSkipped: false,
    }
    if (!Array.isArray(seg?.speakerEmbedding) || !seg.speakerEmbedding.length) {
      return base
    }
    const durMs = Number.isFinite(Number(seg.sampleDurationMs))
      ? Number(seg.sampleDurationMs)
      : (seg.startMs != null && seg.endMs != null ? Math.max(0, Number(seg.endMs) - Number(seg.startMs)) : 0)
    const fastReadOnly = Boolean(fastTrack && !isFastTrackPendingAllowed())
    const match = voiceprints.matchOrEnqueue({
      embedding: seg.speakerEmbedding,
      embeddingEngine: seg.embeddingEngine || 'unknown',
      sourceId,
      eventId,
      text: seg.text || '',
      durationMs: durMs,
      sampleAudioPath: seg.sampleAudioPath || null,
      sampleRms: seg.sampleRms ?? 0,
      readOnly: fastReadOnly,
    })
    if (match.status === 'unmatched_readonly') {
      metrics.fastTrackPendingSkippedCount += 1
      return {
        ...base,
        voiceprintSkipped: true,
      }
    }
    if (match.status === 'matched_owner') {
      return {
        role: '我',
        authority: 'user_direct',
        personId: match.personId ?? null,
        relationToOwner: '本人',
        voiceprintProfileId: match.profile?.profileId ?? null,
        isOwner: true,
        ignored: false,
        pendingVoiceprintId: null,
        voiceprintScore: match.score,
      }
    }
    if (match.status === 'matched_person') {
      return {
        role: match.role,
        authority: 'meeting_participant',
        personId: match.personId ?? null,
        relationToOwner: match.relationToOwner || '',
        voiceprintProfileId: match.profile?.profileId ?? null,
        isOwner: false,
        ignored: false,
        pendingVoiceprintId: null,
        voiceprintScore: match.score,
      }
    }
    if (match.status === 'matched_ignored') {
      return {
        role: '背景声源',
        authority: 'external_system',
        personId: null,
        relationToOwner: '',
        voiceprintProfileId: match.profile?.profileId ?? null,
        isOwner: false,
        ignored: true,
        pendingVoiceprintId: null,
        voiceprintScore: match.score,
      }
    }
    if (match.status === 'pending') {
      return {
        ...base,
        pendingVoiceprintId: match.pendingId ?? null,
        voiceprintScore: match.candidateScore ?? null,
      }
    }
    return base
  }

  /** 对确定性口头待办指令自动落库「今日 Todo」（严格幂等），对主人承诺生成副驾驶一键采纳建议。 */
  function processOralTodosForEvents(events = [], { providerId = null } = {}) {
    if (!events.length) return []
    const cfg = settingsNow()
    const today = dayKeyInZone(now(), cfg.timezone)
    const createdOrSuggested = []

    for (const ev of events) {
      if (ev.excludeFromModel || ev.locator?.voiceprintIgnored || ev.locator?.mediaLyricsFiltered) continue
      const candidates = extractOralTodoCandidates(ev.content, {
        isOwner: Boolean(ev.locator?.isOwner || ev.authority === 'user_direct'),
        authority: ev.authority,
        speaker: ev.role,
        eventId: ev.eventId,
        sourceId: ev.sourceId,
      })
      for (const cand of candidates) {
        if (cand.autoCreate && typeof store.createDailyTodo === 'function') {
          const existingToday = typeof store.listDailyTodos === 'function'
            ? store.listDailyTodos({ day: today, includeDeleted: false })
            : []
          const dup = existingToday.find((t) => (
            (ev.eventId && t.sourceRef === ev.eventId)
            || (normalizeTodoDedupeKey(t.title) === cand.dedupeKey && t.status !== 'cancelled')
          ))
          if (dup) continue

          // 轻量匹配关联 L2 活跃事情
          const ctxPreview = buildLiveWorkingContext({
            store,
            recentSegments: [{ text: ev.content, speaker: ev.role, isOwner: cand.isOwner, occurredAt: ev.occurredAt, recordedAt: iso() }],
            windowMinutes: 10,
            now,
          })
          const linkedMatterId = ctxPreview.relatedMatters[0]?.matterId ?? null

          try {
            const todo = store.createDailyTodo({
              day: today,
              bucket: 'daily',
              origin: 'manual',
              title: cand.title,
              summary: cand.summary,
              priority: cand.priority,
              matterId: linkedMatterId,
              sourceRef: ev.eventId,
              evidenceIds: ev.eventId ? [ev.eventId] : [],
              metadata: {
                capturedFrom: 'oral_command',
                sourceId: ev.sourceId,
                providerId: providerId || ev.locator?.providerId || null,
                speaker: cand.speaker,
                isOwner: cand.isOwner,
              },
            })
            metrics.oralTodosCreated += 1
            const rec = {
              ...cand,
              created: true,
              todoId: todo.todoId,
              matterId: linkedMatterId,
              at: iso(),
            }
            recentOralTodos.push(rec)
            if (recentOralTodos.length > MAX_ORAL_TODO_RING) recentOralTodos.shift()
            createdOrSuggested.push(rec)
            logger?.info?.(`dsh-assistant: 口头指令已自动加入今日待办（todoId=${todo.todoId}，title=${todo.title}）`)
            onCaptured({ kind: 'audio_oral_todo', todoId: todo.todoId, title: todo.title, sourceId: ev.sourceId, providerId })
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 口头待办自动入库失败: ${err?.message ?? err}`)
          }
        } else if (!cand.autoCreate) {
          const alreadySuggested = recentOralTodos.some((item) => item.dedupeKey === cand.dedupeKey)
          if (alreadySuggested) continue
          const rec = { ...cand, created: false, todoId: null, at: iso() }
          recentOralTodos.push(rec)
          if (recentOralTodos.length > MAX_ORAL_TODO_RING) recentOralTodos.shift()
          createdOrSuggested.push(rec)
          onCaptured({ kind: 'audio_oral_todo', suggestion: true, title: cand.title, sourceId: ev.sourceId, providerId })
        }
      }
    }
    return createdOrSuggested
  }

  /** 按场景分诊（meeting / voice_memo / ambient_noise）落库语义对话段 Episode。 */
  function createClassifiedEpisode({
    sourceId,
    sourceTitle,
    sourceOccurredAt,
    version,
    fromSeq,
    toSeq,
    events,
    title,
    metadata = {},
  }) {
    if (!events.length) return null
    const scene = classifyAudioScene(events)
    const transcriptHash = sha256Hex(...events.map((e) => `${e.role ?? ''}|${e.content ?? ''}`)).slice(0, 24)
    const epMeta = {
      ...metadata,
      transcriptHash,
      audioScene: scene.scene,
      audioSceneReason: scene.reason,
      speakerSummary: scene.speakerSummary,
    }

    if (scene.skipDigest) {
      const res = store.createEpisode({
        sourceId,
        sourceVersion: version,
        fromSeq,
        toSeq,
        episodeKind: 'ambient_noise',
        status: 'skipped_ambient',
        title,
        summary: `环境杂音/忽略声源（${scene.reason}）`,
        eventIds: events.map((e) => e.eventId),
        startedAt: events[0]?.occurredAt ?? sourceOccurredAt ?? iso(),
        endedAt: events.at(-1)?.occurredAt ?? iso(),
        metadata: epMeta,
        enqueueDigest: false,
      })
      if (res.created) {
        metrics.ambientSkippedCount += 1
        return { episode: res.episode, skippedAmbient: true }
      }
      return null
    }

    const res = store.createEpisode({
      sourceId,
      sourceVersion: version,
      fromSeq,
      toSeq,
      episodeKind: scene.episodeKind,
      status: 'settled',
      title,
      eventIds: events.map((e) => e.eventId),
      startedAt: events[0]?.occurredAt ?? sourceOccurredAt ?? iso(),
      endedAt: events.at(-1)?.occurredAt ?? iso(),
      metadata: epMeta,
      enqueueDigest: true,
    })
    if (res.created) {
      onEpisodeEnqueued(res.episode)
      return { episode: res.episode, skippedAmbient: false }
    }
    return null
  }

  /** 切出实时流尚未覆盖的未归档 L1 片段为语义 Episode（支持 meeting / voice_memo / skipped_ambient）并触发 L2/L3。 */
  function cutLiveEpisodes(stream, { reason = 'stream_stop' } = {}) {
    const source = store.getSource(stream.sourceId)
    if (!source) return []
    const version = Number(source.version ?? 1)
    const spans = store.planPendingSpans(stream.sourceId, version)
    if (!spans.length) return []

    const created = []
    for (const span of spans) {
      if (!span.events.length) continue
      const partIndex = stream.episodesCut + 1
      const epTitle = reason !== 'stream_stop' || stream.episodesCut > 0
        ? `${source.title}（实时对话段 ${partIndex}）`
        : source.title
      const res = createClassifiedEpisode({
        sourceId: stream.sourceId,
        sourceTitle: source.title,
        sourceOccurredAt: source.occurredAt,
        version,
        fromSeq: span.fromSeq,
        toSeq: span.toSeq,
        events: span.events,
        title: epTitle,
        metadata: {
          taskUuid: source.metadata?.taskUuid ?? stream.externalId,
          providerId: stream.providerId,
          ingestMode: 'realtime_stream',
          streamId: stream.streamId,
          ...(stream.captureMode ? { captureMode: stream.captureMode } : {}),
          ...(stream.mediaSource ? { mediaSource: stream.mediaSource } : {}),
          cutReason: reason,
          partIndex,
        },
      })
      if (res?.episode) {
        stream.episodesCut += 1
        if (!res.skippedAmbient) metrics.episodesCutFromLive += 1
        created.push(res.episode)
      }
    }
    stream.currentWindowStartMs = null
    stream.currentWindowSpeakers?.clear?.()
    stream.uncoveredSegmentCount = 0
    return created
  }

  const MAX_WALL_CLOCK_ANCHORS = 512
  const WALL_CLOCK_DRIFT_ANCHOR_MS = 1_000

  function estimateBase64ByteLength(b64) {
    const s = String(b64 ?? '').trim()
    if (!s) return 0
    const pad = s.endsWith('==') ? 2 : (s.endsWith('=') ? 1 : 0)
    return Math.max(0, Math.floor((s.length * 3) / 4) - pad)
  }

  /**
   * 维护每条实时流「音频文件偏移 ↔ 真实壁钟时间」的滑动锚点表：
   * - 当 Mac VAD 跳过静音间隙、音频欠载或时钟漂移导致壁钟相对音频采样偏移前进 >= 1s 时，
   *   在最新音频偏移处追加单调壁钟锚点；
   * - 在 `handleStreamPcm` 收到原始音频块时同步记录（早于异步 ASR 推理排队），因此不受本机 MLX/H20 排队延迟扭曲；
   * - 连续流无静音跳帧或单测突发推送时保持初始锚点，保证零抖动与 100% 兼容。
   */
  function recordStreamWallClockAnchor(stream, audioStartMs, chunkDurMs, chunkWallEndMs) {
    if (!stream || !Array.isArray(stream.wallClockAnchors) || !stream.wallClockAnchors.length) return
    if (!Number.isFinite(audioStartMs) || audioStartMs <= 0 || !Number.isFinite(chunkWallEndMs)) return
    const dur = Number.isFinite(chunkDurMs) && chunkDurMs > 0 ? chunkDurMs : 0
    const actualWallStartMs = chunkWallEndMs - dur
    const anchors = stream.wallClockAnchors
    const last = anchors[anchors.length - 1]
    const expectedWallStartMs = last.wallMs + (audioStartMs - last.audioMs)
    const forwardDriftMs = actualWallStartMs - expectedWallStartMs
    if (forwardDriftMs < WALL_CLOCK_DRIFT_ANCHOR_MS) return

    const nextWallMs = Math.max(last.wallMs, Math.round(actualWallStartMs))
    if (audioStartMs <= last.audioMs) {
      last.wallMs = Math.max(last.wallMs, nextWallMs)
      return
    }
    anchors.push({ audioMs: Math.round(audioStartMs), wallMs: nextWallMs })
    if (anchors.length > MAX_WALL_CLOCK_ANCHORS) {
      anchors.splice(0, anchors.length - MAX_WALL_CLOCK_ANCHORS)
    }
  }

  /**
   * 将 ASR 输出的音频文件内偏移（startMs / endMs）精确映射为真实说话壁钟时间 occurredMs：
   * - `locator.startMs / endMs` 仍严格保持音频文件内偏移（不破坏波形回放与慢轨精修对齐）；
   * - 使用语音核探针 `probeMs = startMs + min(500ms, dur/2)` 查找锚点，防止 Silero VAD 200ms 前置 pad
   *   跨越长静音间隙时误回跳到静音前的旧锚点；
   * - 任何静音跳帧或流中切后端都不会再造成 `occurred_at` 倒挂数十秒至数分钟。
   */
  function resolveLiveSegmentOccurredMs(stream, startMs, endMs, wallNowMs) {
    const baseMs = Number.isFinite(stream?.segmentBaseMs)
      ? stream.segmentBaseMs
      : (Number.isFinite(Date.parse(stream?.joinedAt)) ? Date.parse(stream.joinedAt) : wallNowMs)
    if (startMs === null || startMs === undefined || !Number.isFinite(Number(startMs))) {
      return wallNowMs
    }
    const sMs = Number(startMs)
    const eMs = endMs !== null && endMs !== undefined && Number.isFinite(Number(endMs)) ? Number(endMs) : null
    const anchors = Array.isArray(stream?.wallClockAnchors) && stream.wallClockAnchors.length
      ? stream.wallClockAnchors
      : [{ audioMs: 0, wallMs: baseMs }]

    const probeMs = (eMs !== null && eMs > sMs)
      ? (sMs + Math.min(500, Math.floor((eMs - sMs) / 2)))
      : sMs

    let anchor = anchors[0]
    for (let i = anchors.length - 1; i >= 0; i -= 1) {
      if (anchors[i].audioMs <= probeMs) {
        anchor = anchors[i]
        break
      }
    }
    const rawDelta = sMs - anchor.audioMs
    const clampedDelta = rawDelta < 0 ? Math.max(-500, rawDelta) : rawDelta
    let mappedMs = anchor.wallMs + clampedDelta
    if (anchors.length > 1 && Number(stream?.receivedAudioMs ?? 0) > 0 && Number.isFinite(wallNowMs) && mappedMs > wallNowMs) {
      mappedMs = wallNowMs
    }
    return Math.round(mappedMs)
  }

  /**
   * 跨源实时去重匹配（支持两类场景）：
   *  1. 外放回声去重（`a1-ble` ↔ `mac-audio (system_only)`，±6s 窗）：
   *     用户外放看视频导致 A1 也拾到扬声器声音时，优先保留数字直采更清晰的 `mac-audio (system_only)`，
   *     无论哪一路先到均只留数字清晰版，戴耳机看视频与现场对话完全正交不受影响；
   *  2. 双耳交接重叠去重（`a1-ble` ↔ `mac-audio (mic_and_system)`，±12s 窗）：
   *     消除 Make-Before-Break ~500ms 交接重叠双写。
   */
  function matchCrossEarLiveDuplicate(stream, content, occurredMs, wallMs) {
    const cleaned = String(content ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
    if (!cleaned || cleaned.length < 3) return null
    const curIsSystemOnly = stream.providerId === 'mac-audio' && stream.captureMode === 'system_only'
    const MAX_SCAN_WINDOW_MS = 60_000
    for (let i = recentLiveRing.length - 1; i >= 0; i -= 1) {
      const prev = recentLiveRing[i]
      if (!prev || prev.echoSuperseded) continue
      if (prev.providerId === stream.providerId) continue

      const prevIsSystemOnly = prev.providerId === 'mac-audio' && prev.captureMode === 'system_only'
      const isSystemEchoPair = (prevIsSystemOnly && stream.providerId === 'a1-ble')
        || (curIsSystemOnly && prev.providerId === 'a1-ble')
      const windowMs = isSystemEchoPair ? 6_000 : 12_000
      const jaccardThreshold = isSystemEchoPair ? 0.55 : 0.58

      const prevWall = prev.recordedAt ? Date.parse(prev.recordedAt) : NaN
      const prevOcc = prev.occurredAt ? Date.parse(prev.occurredAt) : NaN
      const nearWall = Number.isFinite(prevWall) && Math.abs(wallMs - prevWall) <= windowMs
      const nearOcc = Number.isFinite(prevOcc) && Number.isFinite(occurredMs) && Math.abs(occurredMs - prevOcc) <= windowMs
      if (!nearWall && !nearOcc) {
        if (Number.isFinite(prevWall) && (wallMs - prevWall) > MAX_SCAN_WINDOW_MS) break
        continue
      }
      const prevCleaned = String(prev.text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
      if (!prevCleaned) continue
      const minLen = Math.min(cleaned.length, prevCleaned.length)
      const isMatch = (
        cleaned === prevCleaned
        || (minLen >= 4 && (cleaned.includes(prevCleaned) || prevCleaned.includes(cleaned)))
        || textJaccardSimilarity(cleaned, prevCleaned) >= jaccardThreshold
      )
      if (isMatch) {
        return {
          prev,
          matchKind: isSystemEchoPair ? 'system_audio_echo' : 'handover_overlap',
          preferIncoming: Boolean(isSystemEchoPair && curIsSystemOnly),
        }
      }
    }
    return null
  }

  function normalizeLiveSegmentText(raw) {
    return String(raw ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  }

  /**
   * 同源实时流幂等去重：防止远端推流回调重复、flush/close 重复或 A1 帧重传导致
   * 相同 (sourceId, version, startMs, endMs, text) 连续写入多条事件（如 v1:1 与 v1:2）。
   */
  function isDuplicateSameStreamSegment(stream, version, content, startMs, endMs) {
    const normText = normalizeLiveSegmentText(content)
    if (!normText) return false
    const hasBounds = startMs !== null && Number.isFinite(startMs) && endMs !== null && Number.isFinite(endMs)
    if (!hasBounds) return false
    const s = Math.round(startMs)
    const e = Math.round(endMs)
    const exactKey = `v${version}|${s}|${e}|${normText}`
    if (stream.seenSegmentKeys?.has(exactKey)) return true

    // 检查近期同源片段（兼容 ±200ms 时间戳微抖动或重连续接）
    const recent = stream.recentIngestedSegments ?? []
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const prev = recent[i]
      if (!prev || prev.version !== version) continue
      if (prev.normText === normText && Math.abs(prev.startMs - s) <= 200 && Math.abs(prev.endMs - e) <= 200) {
        return true
      }
    }
    for (let i = recentLiveRing.length - 1; i >= 0; i -= 1) {
      const prev = recentLiveRing[i]
      if (!prev || prev.sourceId !== stream.sourceId || prev.providerId !== stream.providerId || Number(prev.sourceVersion ?? 1) !== version) continue
      if (prev.startMs == null || prev.endMs == null) continue
      if (
        normalizeLiveSegmentText(prev.text) === normText
        && Math.abs(Math.round(Number(prev.startMs)) - s) <= 200
        && Math.abs(Math.round(Number(prev.endMs)) - e) <= 200
      ) {
        return true
      }
    }
    return false
  }

  function rememberSameStreamSegment(stream, version, content, startMs, endMs) {
    const normText = normalizeLiveSegmentText(content)
    if (!normText) return
    if (startMs === null || !Number.isFinite(startMs) || endMs === null || !Number.isFinite(endMs)) return
    const s = Math.round(startMs)
    const e = Math.round(endMs)
    const exactKey = `v${version}|${s}|${e}|${normText}`
    if (!stream.seenSegmentKeys) stream.seenSegmentKeys = new Set()
    if (!stream.seenSegmentOrder) stream.seenSegmentOrder = []
    if (!stream.recentIngestedSegments) stream.recentIngestedSegments = []
    if (!stream.seenSegmentKeys.has(exactKey)) {
      stream.seenSegmentKeys.add(exactKey)
      stream.seenSegmentOrder.push(exactKey)
      if (stream.seenSegmentOrder.length > 512) {
        const old = stream.seenSegmentOrder.shift()
        if (old) stream.seenSegmentKeys.delete(old)
      }
    }
    stream.recentIngestedSegments.push({ version, startMs: s, endMs: e, normText })
    if (stream.recentIngestedSegments.length > 64) {
      stream.recentIngestedSegments.shift()
    }
  }

  function appendLiveSegmentsToL1(stream, segments) {
    const rawValid = (Array.isArray(segments) ? segments : []).filter((s) => String(s?.text ?? '').trim())
    if (!rawValid.length) return 0

    const source = store.getSource(stream.sourceId)
    const version = Number(source?.version ?? 1)
    const wallNowMs = now()
    const valid = []
    const supersededEchoIds = []
    for (const seg of rawValid) {
      const content = String(seg.text ?? '').trim()
      const startMs = seg.startMs != null ? Number(seg.startMs) : null
      const endMs = seg.endMs != null ? Number(seg.endMs) : null
      if (isDuplicateSameStreamSegment(stream, version, content, startMs, endMs)) {
        metrics.sameStreamDedupCount += 1
        metrics.deduplicatedCount += 1
        logger?.debug?.(`dsh-assistant: 实时流同源同时间戳幂等去重（${stream.sourceId}，${startMs}-${endMs}ms）`)
        continue
      }
      rememberSameStreamSegment(stream, version, content, startMs, endMs)
      const occMs = resolveLiveSegmentOccurredMs(stream, startMs, endMs, wallNowMs)
      const dup = matchCrossEarLiveDuplicate(stream, content, occMs, wallNowMs)
      if (dup) {
        if (dup.preferIncoming) {
          // 数字直采系统音频晚到 1–5s，保留更清晰的 mac-audio (system_only)，并叠层抑制早前 A1 拾到的外放回声
          dup.prev.echoSuperseded = true
          if (dup.prev.eventId) supersededEchoIds.push(dup.prev.eventId)
          metrics.systemEchoDedupCount += 1
          metrics.deduplicatedCount += 1
          logger?.debug?.(`dsh-assistant: 外放回声去重（数字系统音频替代 A1 回声，superseded=${dup.prev.eventId}，text=${content.slice(0, 24)}）`)
          valid.push({ ...seg, supersededEchoEventId: dup.prev.eventId ?? null })
          continue
        }
        if (dup.matchKind === 'system_audio_echo') {
          metrics.systemEchoDedupCount += 1
          logger?.debug?.(`dsh-assistant: 外放回声去重命中（抑制 A1 回声，已保留数字系统音频，text=${content.slice(0, 24)}）`)
        } else {
          metrics.liveHandoverDedupCount += 1
          logger?.debug?.(`dsh-assistant: 跨耳交接实时去重命中（skip=${stream.providerId}，matched=${dup.prev.providerId}，text=${content.slice(0, 24)}）`)
        }
        metrics.deduplicatedCount += 1
        continue
      }
      valid.push(seg)
    }
    if (supersededEchoIds.length && typeof store.markEventsSupersededBySystemAudio === 'function') {
      store.markEventsSupersededBySystemAudio(supersededEchoIds)
    }
    if (!valid.length) return 0
    const segPolicy = segmentationPolicy()

    // 先为本批片段做声纹识别/聚类（system_only 媒体音频跳过；H20 模式下快轨仅只读匹配、严禁创建 pending）
    const baseSeq = Math.max(stream.seq, Number(source?.capturedSeq ?? 0))
    const planned = valid.map((seg, offset) => {
      const seq = baseSeq + offset + 1
      const eventId = `ev:recording:${sanitizeAudioToken(stream.externalId)}:v${version}:${seq}`
      const sp = resolveSegmentSpeaker(seg, {
        sourceId: stream.sourceId,
        eventId,
        captureMode: stream.captureMode,
        mediaSource: stream.mediaSource,
        fastTrack: true,
      })
      return { seg, seq, eventId, sp }
    })

    // 动态语义边界检查：静音停顿 / 连续收音滚动时长上限 / 停顿后说话人组合切换
    const boundary = evaluateLiveEpisodeBoundary(
      {
        uncoveredSegmentCount: stream.uncoveredSegmentCount ?? 0,
        lastSegmentEndMs: stream.lastSegmentEndMs,
        currentWindowStartMs: stream.currentWindowStartMs,
        currentWindowSpeakers: stream.currentWindowSpeakers,
      },
      planned.map((p) => ({
        startMs: p.seg.startMs,
        role: p.sp.role,
        authority: p.sp.authority,
        speakerIsOwner: p.sp.isOwner,
        speakerProfileId: p.sp.voiceprintProfileId,
        speakerPersonId: p.sp.personId,
      })),
      segPolicy,
    )
    if (boundary.shouldCut) {
      cutLiveEpisodes(stream, { reason: boundary.reason })
    }

    const events = []
    for (const item of planned) {
      const { seg, seq, eventId, sp } = item
      stream.seq = seq
      const content = String(seg.text ?? '').trim()
      const startMs = seg.startMs != null ? Number(seg.startMs) : null
      const endMs = seg.endMs != null ? Number(seg.endMs) : null
      const segWallMs = now()
      const wallIso = iso(segWallMs)
      const occurredAt = startMs !== null
        ? iso(resolveLiveSegmentOccurredMs(stream, startMs, endMs, segWallMs))
        : wallIso
      const ev = {
        eventId,
        sourceId: stream.sourceId,
        sourceVersion: version,
        sourceSeq: seq,
        eventType: 'transcript_segment',
        role: sp.role,
        authority: sp.authority,
        actor: sp.isOwner ? 'user' : 'participant',
        context: 'meeting',
        signalKind: 'fact_assertion',
        content,
        excludeFromModel: Boolean(sp.ignored),
        locator: {
          taskUuid: stream.externalId,
          providerId: stream.providerId,
          ingestMode: 'realtime_stream',
          ingestTier: seg.ingestTier || 'fast_stream',
          asrEngine: seg.asrEngine || (stream.asrBackend === 'remote_h20' ? 'qwen3-asr-1.7b' : 'mlx-audio'),
          streamId: stream.streamId,
          ...(stream.captureMode ? { captureMode: stream.captureMode } : {}),
          ...(stream.mediaSource ? { mediaSource: stream.mediaSource } : {}),
          ...(seg.speakerTrackId ? { speakerTrackId: seg.speakerTrackId } : {}),
          ...(seg.latencyMs != null ? { latencyMs: seg.latencyMs } : {}),
          fromSeq: seq,
          toSeq: seq,
          startMs,
          endMs,
          ...(sp.voiceprintProfileId ? { voiceprintProfileId: sp.voiceprintProfileId } : {}),
          ...(sp.personId ? { personId: sp.personId } : {}),
          ...(sp.relationToOwner ? { relationToOwner: sp.relationToOwner } : {}),
          ...(sp.isOwner ? { isOwner: true } : {}),
          ...(sp.ignored ? { voiceprintIgnored: true } : {}),
          ...(sp.voiceprintSkipped ? { voiceprintPendingSkipped: true } : {}),
          ...(sp.mediaLyricsFiltered ? { mediaLyricsFiltered: true } : {}),
          ...(sp.pendingVoiceprintId ? { pendingVoiceprintId: sp.pendingVoiceprintId } : {}),
          ...(seg.supersededEchoEventId ? { supersededEchoEventId: seg.supersededEchoEventId } : {}),
          ...(stream.midStreamJoined ? { fidStartedAt: stream.fidStartedAt, streamJoinedAt: stream.joinedAt } : {}),
          ...(seg.rawText ? { rawText: seg.rawText } : {}),
        },
        occurredAt,
      }
      events.push(ev)

      if (stream.currentWindowStartMs === null && startMs !== null) {
        stream.currentWindowStartMs = startMs
      }
      if (endMs !== null) stream.lastSegmentEndMs = endMs
      stream.uncoveredSegmentCount = (stream.uncoveredSegmentCount ?? 0) + 1
      if (!sp.ignored) {
        const spKey = sp.isOwner ? 'owner' : (sp.voiceprintProfileId ? `vp:${sp.voiceprintProfileId}` : (sp.personId ? `per:${sp.personId}` : 'unknown'))
        stream.currentWindowSpeakers?.add?.(spKey)
      }
      stream.lastSpeechWallMs = now()
      stream.lastSegmentAt = wallIso
      stream.livePartial = null
      stream.recentTexts.push(content)
      if (stream.recentTexts.length > 40) stream.recentTexts.shift()

      recentLiveRing.push({
        eventId,
        sourceId: stream.sourceId,
        sourceVersion: version,
        taskUuid: stream.externalId,
        providerId: stream.providerId,
        ingestMode: 'realtime_stream',
        ingestTier: seg.ingestTier || 'fast_stream',
        asrEngine: seg.asrEngine || (stream.asrBackend === 'remote_h20' ? 'qwen3-asr-1.7b' : 'mlx-audio'),
        captureMode: stream.captureMode ?? null,
        mediaSource: stream.mediaSource ?? null,
        title: stream.title,
        seq,
        startMs,
        endMs,
        speaker: sp.role,
        authority: sp.authority,
        voiceprintProfileId: sp.voiceprintProfileId,
        personId: sp.personId,
        relationToOwner: sp.relationToOwner,
        isOwner: sp.isOwner,
        ...(sp.mediaLyricsFiltered ? { mediaLyricsFiltered: true } : {}),
        text: content,
        occurredAt,
        recordedAt: wallIso,
        live: true,
      })
      if (recentLiveRing.length > MAX_RECENT_RING) recentLiveRing.shift()
    }

    const fp = computeTranscriptFingerprint(stream.recentTexts.join(''))
    const res = store.appendEpisodicEvents({
      source: {
        id: stream.sourceId,
        kind: 'recording',
        title: stream.title,
        version,
        occurredAt: stream.startedAt,
        status: 'streaming',
        capturedSeq: stream.seq,
        metadata: {
          transcriptSample: fp.sample,
          transcriptHash: fp.hash,
          lastLiveSegmentAt: iso(),
          asrStatus: 'streaming',
        },
      },
      events,
    })

    metrics.liveSegmentsIngested += res.inserted
    if (res.inserted > 0) {
      // 纯系统音频媒体源（视频/播客）不自动触发主人今日口头待办指令，防视频内容误建待办
      if (stream.captureMode !== 'system_only' && stream.mediaSource !== 'system_audio') {
        processOralTodosForEvents(events, { providerId: stream.providerId })
      }
      onCaptured({
        kind: 'audio_live_segment',
        providerId: stream.providerId,
        captureMode: stream.captureMode ?? null,
        sourceId: stream.sourceId,
        streamId: stream.streamId,
        inserted: res.inserted,
      })
    }
    return res.inserted
  }

  // ── 实时流接入 API（所有实时源通用，零通道特判） ────────────────────────

  async function handleStreamStart({
    providerId,
    streamId,
    externalId = null,
    dedupKeys = [],
    title = null,
    deviceSn = null,
    deviceId = null,
    fid = null,
    sampleRate = 16000,
    channels = 1,
    encoding = 'pcm_s16le',
    startedAt = null,
    archivePath = null,
    captureMode = null,
    metadata = {},
  }) {
    const sid = String(streamId || `${providerId}:${now()}`).trim()
    if (activeStreams.has(sid)) {
      return { ok: true, alreadyActive: true, streamId: sid, sourceId: activeStreams.get(sid).sourceId }
    }

    const resolvedCaptureMode = String(captureMode || metadata?.captureMode || '').trim() || null
    const resolvedMediaSource = resolvedCaptureMode === 'system_only'
      ? 'system_audio'
      : (String(metadata?.mediaSource || '').trim() || null)
    const isSystemOnly = resolvedCaptureMode === 'system_only' || resolvedMediaSource === 'system_audio'

    const joinedMs = now()
    const joinedIso = iso(joinedMs)
    const rawStartedMs = startedAt ? Date.parse(startedAt) : NaN
    const fidStartedAt = Number.isFinite(rawStartedMs) ? iso(rawStartedMs) : joinedIso
    // 若传入 startedAt 与当前接入壁钟时间偏差超过 60s（中途接入早已开始的录音或设备时钟偏移），
    // 实时分片 occurredAt 以实际收音壁钟时间（joinedMs + startMs）为准，同时保留原始 fidStartedAt 供归档与去重。
    const midStreamJoined = Number.isFinite(rawStartedMs) && Math.abs(joinedMs - rawStartedMs) > 60_000
    const segmentBaseMs = midStreamJoined
      ? joinedMs
      : (Number.isFinite(rawStartedMs) ? rawStartedMs : joinedMs)

    const startedIso = fidStartedAt
    const extId = String(externalId || sid).trim()
    const computedKeys = uniqueStrings([
      ...dedupKeys,
      ...(fid != null ? buildA1DedupKeys({ serialNumber: deviceSn, fid, deviceId }) : []),
      `ext:${providerId}:${extId}`,
    ])
    const localStamp = formatLocalRecordingStamp(startedIso, settingsNow().timezone)
    const defaultPrefix = providerId === 'a1-ble'
      ? 'A1 实时录音'
      : (isSystemOnly ? 'Mac 系统音频' : '实时录音')
    const displayTitle = String(title || `${defaultPrefix} ${localStamp || startedIso.slice(5, 16).replace('T', ' ')}`)

    const match = findMatchingRecordingSource({
      providerId,
      externalId: extId,
      dedupKeys: computedKeys,
      occurredAt: startedIso,
      captureMode: resolvedCaptureMode,
      mediaSource: resolvedMediaSource,
    })

    let sourceId
    let startSeq = 0
    if (match.matched && match.source) {
      sourceId = match.source.id
      startSeq = Number(match.source.capturedSeq ?? 0)
      mergeSourceProvenance(match.source, {
        providerId,
        ingestMode: 'realtime_stream',
        externalId: extId,
        dedupKeys: computedKeys,
        title: displayTitle,
        audioPath: archivePath,
        matchTier: match.matchTier,
        metadata: {
          ...metadata,
          ...(resolvedCaptureMode ? { captureMode: resolvedCaptureMode } : {}),
          ...(resolvedMediaSource ? { mediaSource: resolvedMediaSource } : {}),
          liveActive: true,
          streamId: sid,
          fidStartedAt,
          streamJoinedAt: joinedIso,
          midStreamJoined,
          asrStatus: 'streaming',
        },
      })
      store.putSource({
        id: sourceId,
        status: 'streaming',
        metadata: {
          liveActive: true,
          streamId: sid,
          fidStartedAt,
          streamJoinedAt: joinedIso,
          midStreamJoined,
          asrStatus: 'streaming',
        },
      })
    } else {
      sourceId = `${RECORDING_PREFIX}${extId}`
      store.putSource({
        id: sourceId,
        kind: 'recording',
        title: displayTitle,
        version: 1,
        occurredAt: startedIso,
        status: 'streaming',
        capturedSeq: 0,
        metadata: {
          ...metadata,
          ...(resolvedCaptureMode ? { captureMode: resolvedCaptureMode } : {}),
          ...(resolvedMediaSource ? { mediaSource: resolvedMediaSource } : {}),
          taskUuid: extId,
          externalId: extId,
          providerId,
          ingestMode: 'realtime_stream',
          liveActive: true,
          streamId: sid,
          fid: fid ?? null,
          fidStartedAt,
          streamJoinedAt: joinedIso,
          midStreamJoined,
          deviceSn: deviceSn || null,
          deviceSnMasked: deviceSn ? maskSerial(deviceSn) : null,
          deviceId: deviceId || null,
          sampleRate,
          channels,
          encoding,
          audioPath: archivePath || null,
          audioMime: archivePath?.endsWith('.ogg') ? 'audio/ogg' : (archivePath?.endsWith('.wav') ? 'audio/wav' : null),
          dedupKeys: computedKeys,
          provenance: [{
            providerId,
            ingestMode: 'realtime_stream',
            externalId: extId,
            seenAt: iso(),
            ...(archivePath ? { audioPath: archivePath } : {}),
          }],
          asrStatus: localAsr?.isAvailable?.() ? 'streaming' : 'pending',
          transcriptMode: 'local_asr',
        },
      })
    }

    const hasAsrStreamer = Boolean(
      localAsr
      && typeof localAsr.openStream === 'function'
      && (typeof localAsr.isAvailable !== 'function' || localAsr.isAvailable()),
    )

    const seenSegmentKeys = new Set()
    const seenSegmentOrder = []
    const recentIngestedSegments = []
    if (startSeq > 0 && typeof store.listSourceEvents === 'function') {
      const existingVersion = Number(match?.source?.version ?? 1)
      const fallbackProvider = match?.source?.metadata?.providerId ?? null
      const existingEvents = store.listSourceEvents(sourceId, { version: existingVersion }).slice(-64)
      for (const ev of existingEvents) {
        const evProvider = ev?.metadata?.providerId ?? fallbackProvider
        if (evProvider && evProvider !== providerId) continue
        const sMs = ev?.locator?.startMs
        const eMs = ev?.locator?.endMs
        const normText = normalizeLiveSegmentText(ev?.content)
        if (normText && sMs != null && eMs != null && Number.isFinite(Number(sMs)) && Number.isFinite(Number(eMs))) {
          const s = Math.round(Number(sMs))
          const e = Math.round(Number(eMs))
          const k = `v${existingVersion}|${s}|${e}|${normText}`
          seenSegmentKeys.add(k)
          seenSegmentOrder.push(k)
          recentIngestedSegments.push({ version: existingVersion, startMs: s, endMs: e, normText })
        }
      }
    }

    const stream = {
      streamId: sid,
      providerId,
      captureMode: resolvedCaptureMode,
      mediaSource: resolvedMediaSource,
      sourceId,
      externalId: extId,
      title: displayTitle,
      startedAt: startedIso,
      fidStartedAt,
      joinedAt: joinedIso,
      segmentBaseMs,
      midStreamJoined,
      sampleRate: Math.max(8000, Number(sampleRate) || 16000),
      channels: Math.max(1, Number(channels) || 1),
      receivedAudioMs: 0,
      wallClockAnchors: [{ audioMs: 0, wallMs: segmentBaseMs }],
      archivePath: archivePath || null,
      asrStreamOpen: false,
      asrBackend: null,
      asrFailed: false,
      livePartial: null,
      seq: startSeq,
      chunksReceived: 0,
      bytesReceived: 0,
      packetCount: 0,
      gapCount: 0,
      episodesCut: 0,
      uncoveredSegmentCount: 0,
      currentWindowStartMs: null,
      currentWindowSpeakers: new Set(),
      lastSegmentEndMs: null,
      lastSpeechWallMs: null,
      lastSegmentAt: null,
      recentTexts: [],
      seenSegmentKeys,
      seenSegmentOrder,
      recentIngestedSegments,
      pendingPcmQueue: [],
      pendingAudioMs: 0,
      peakPendingAudioMs: 0,
      pendingSkipAudioMs: 0,
      skippedFrameCount: 0,
      skippedAudioMs: 0,
      skipEvents: 0,
      lastSkipAt: null,
      lastSkipLogWallMs: 0,
      drainingQueue: false,
      openTaskPromise: null,
      updateLivePartial: null,
      queueTail: Promise.resolve(),
      stopping: false,
    }
    // 同步登记到 activeStreams，并把 openStream 排在 queueTail 首位，彻底消除 stream_start 与首个 pcm_chunk/stream_stop 的竞态丢帧
    activeStreams.set(sid, stream)
    metrics.liveStreamsStarted += 1
    onCaptured({ kind: 'audio_stream_start', providerId, captureMode: resolvedCaptureMode, sourceId, streamId: sid })

    const updateLivePartial = (partial) => {
      if (!partial || !String(partial.text ?? '').trim() || stream.stopping) return
      const nextText = String(partial.text).trim()
      if (stream.livePartial?.text === nextText && stream.livePartial?.segIndex === partial.segIndex) return
      stream.livePartial = {
        streamId: sid,
        sourceId: stream.sourceId,
        providerId: stream.providerId,
        captureMode: stream.captureMode ?? null,
        mediaSource: stream.mediaSource ?? null,
        title: stream.title,
        segIndex: partial.segIndex ?? 0,
        startMs: partial.startMs ?? null,
        endMs: partial.endMs ?? null,
        text: nextText,
        latencyMs: partial.latencyMs ?? null,
        asrEngine: partial.asrEngine || (stream.asrBackend === 'remote_h20' ? 'qwen3-asr-1.7b' : 'mlx-audio'),
        updatedAt: iso(),
      }
      metrics.livePartialCount += 1
      onCaptured({
        kind: 'audio_live_partial',
        providerId: stream.providerId,
        sourceId: stream.sourceId,
        streamId: sid,
        partial: stream.livePartial,
      })
    }
    stream.updateLivePartial = updateLivePartial

    const openTask = (async () => {
      if (!hasAsrStreamer) return false
      try {
        const allowFastPending = !isSystemOnly && voiceprints.isEnabled() && isFastTrackPendingAllowed()
        const opened = await localAsr.openStream({
          streamId: sid,
          sampleRate,
          // 纯系统音频媒体源或 H20 慢轨开启时的快轨，一律不落盘单句声纹试听切片，防碎片与磁盘冗余
          voiceSampleDir: allowFastPending ? voiceprints.sampleDir() : null,
          onPartial: updateLivePartial,
          onFinal: (segs) => {
            if (!Array.isArray(segs) || !segs.length) return
            appendLiveSegmentsToL1(stream, segs)
          },
        })
        stream.asrStreamOpen = true
        stream.asrBackend = opened?.backend ?? 'local_mlx'
        return true
      } catch (err) {
        stream.asrFailed = true
        logger?.warn?.(`dsh-assistant: 打开实时 ASR 流失败（降级归档后离线转写）: ${err?.message ?? err}`)
        return false
      }
    })()
    stream.openTaskPromise = openTask
    stream.queueTail = openTask.then(() => {}, () => {})
    const asrStreamOpen = await openTask

    logger?.info?.(`dsh-assistant: 实时听觉流已开启（provider=${providerId}，sourceId=${sourceId}，asrStreaming=${asrStreamOpen}，backend=${stream.asrBackend ?? 'none'}）`)
    return { ok: true, streamId: sid, sourceId, asrStreamOpen, asrBackend: stream.asrBackend }
  }

  function drainStreamPcmQueue(stream) {
    if (stream.drainingQueue) return stream.queueTail
    stream.drainingQueue = true
    const runLoop = (async () => {
      try {
        if (stream.openTaskPromise) {
          await stream.openTaskPromise.catch(() => {})
        }
        while (stream.pendingPcmQueue.length > 0) {
          if (stream.pendingSkipAudioMs > 0 && stream.asrStreamOpen && typeof localAsr?.skipStreamAudio === 'function') {
            const skipDelta = stream.pendingSkipAudioMs
            stream.pendingSkipAudioMs = 0
            try {
              await localAsr.skipStreamAudio(stream.streamId, skipDelta)
            } catch (skipErr) {
              logger?.debug?.(`dsh-assistant: 推进快轨跳帧时间基线异常（${stream.streamId}）: ${skipErr?.message ?? skipErr}`)
            }
          }
          const item = stream.pendingPcmQueue.shift()
          if (!item) break
          stream.pendingAudioMs = Math.max(0, stream.pendingAudioMs - item.chunkDurMs)
          if (!stream.asrStreamOpen || !localAsr?.pushStreamPcm) {
            item.resolve({ ok: true, segments: 0, asrSkipped: true })
            continue
          }
          try {
            const res = await localAsr.pushStreamPcm(stream.streamId, item.payload)
            if (res?.backend) stream.asrBackend = res.backend
            if (res?.partial?.text) {
              stream.updateLivePartial?.(res.partial)
            }
            const inserted = appendLiveSegmentsToL1(stream, res?.segments ?? [])
            item.resolve({
              ok: true,
              backend: stream.asrBackend,
              speechActive: Boolean(res?.speechActive),
              segments: inserted,
              partial: stream.livePartial,
            })
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 实时流 ASR 片段处理失败（${stream.streamId}）: ${err?.message ?? err}`)
            stream.asrFailed = true
            item.resolve({ ok: false, error: err?.message ?? String(err) })
          }
        }
      } finally {
        stream.drainingQueue = false
        if (stream.pendingPcmQueue.length > 0) {
          drainStreamPcmQueue(stream)
        }
      }
    })()
    stream.queueTail = stream.queueTail.then(() => runLoop, () => runLoop)
    return stream.queueTail
  }

  function handleStreamPcm({
    providerId,
    streamId,
    pcmBase64 = null,
    pcmBuffer = null,
    startMs = null,
    durationMs = null,
    capturedAtMs = null,
    gapCount = null,
    packetCount = null,
  }) {
    const stream = activeStreams.get(String(streamId ?? '').trim())
    if (!stream || stream.stopping) {
      return Promise.resolve({ ok: false, reason: 'stream_not_active' })
    }
    const payload = pcmBuffer ?? pcmBase64
    if (!payload) return Promise.resolve({ ok: true, segments: 0 })

    const chunkBytes = Buffer.isBuffer(payload) ? payload.length : estimateBase64ByteLength(payload)
    const sr = Math.max(8000, Number(stream.sampleRate) || 16000)
    const ch = Math.max(1, Number(stream.channels) || 1)
    const computedDurMs = chunkBytes > 0 ? Math.round((chunkBytes / (2 * ch)) * 1000 / sr) : 0
    const chunkDurMs = (Number.isFinite(Number(durationMs)) && Number(durationMs) > 0)
      ? Math.round(Number(durationMs))
      : computedDurMs
    const audioStartMs = Number.isFinite(Number(startMs)) && Number(startMs) >= stream.receivedAudioMs
      ? Math.round(Number(startMs))
      : stream.receivedAudioMs
    const arrivalWallMs = now()
    const rawCapMs = Number(capturedAtMs)
    const chunkWallEndMs = (
      Number.isFinite(rawCapMs)
      && rawCapMs > 0
      && rawCapMs <= (arrivalWallMs + 10_000)
      && (arrivalWallMs - rawCapMs) <= (5 * 60_000)
    )
      ? rawCapMs
      : arrivalWallMs
    recordStreamWallClockAnchor(stream, audioStartMs, chunkDurMs, chunkWallEndMs)
    stream.receivedAudioMs = Math.max(stream.receivedAudioMs, audioStartMs + chunkDurMs)

    stream.chunksReceived += 1
    stream.bytesReceived += chunkBytes
    if (Number.isFinite(Number(gapCount)) && Number(gapCount) >= 0) {
      stream.gapCount = Math.max(stream.gapCount, Number(gapCount))
    }
    if (Number.isFinite(Number(packetCount)) && Number(packetCount) >= 0) {
      stream.packetCount = Math.max(stream.packetCount, Number(packetCount))
    }

    let resolveChunk
    const chunkPromise = new Promise((resolve) => { resolveChunk = resolve })
    stream.pendingPcmQueue.push({
      payload,
      chunkDurMs,
      audioStartMs,
      arrivalWallMs,
      resolve: resolveChunk,
    })
    stream.pendingAudioMs += chunkDurMs
    if (stream.pendingAudioMs > stream.peakPendingAudioMs) {
      stream.peakPendingAudioMs = stream.pendingAudioMs
    }

    // 快轨“保此刻”超水位跳帧：一旦待转写音频积压超过水位上限（默认 20s），丢弃最旧未转写帧并直接对齐最新窗口；
    // 完整原始音频继续由采集器无损落盘，历史内容由会后慢轨精修无损补齐。
    const capMs = resolveFastTrackMaxBacklogMs()
    if (capMs > 0 && stream.pendingAudioMs > capMs && stream.pendingPcmQueue.length > 1) {
      const keepMs = Math.min(Math.max(2_000, Math.round(capMs * 0.2)), 4_000)
      let droppedCount = 0
      let droppedMs = 0
      while (stream.pendingPcmQueue.length > 1 && stream.pendingAudioMs > keepMs) {
        const stale = stream.pendingPcmQueue.shift()
        if (!stale) break
        stream.pendingAudioMs = Math.max(0, stream.pendingAudioMs - stale.chunkDurMs)
        droppedCount += 1
        droppedMs += stale.chunkDurMs
        stale.resolve({
          ok: true,
          skipped: true,
          reason: 'fast_track_backlog_watermark',
          skippedMs: stale.chunkDurMs,
          segments: 0,
        })
      }
      if (droppedCount > 0) {
        stream.pendingSkipAudioMs += droppedMs
        stream.skippedFrameCount += droppedCount
        stream.skippedAudioMs += droppedMs
        stream.skipEvents += 1
        stream.lastSkipAt = iso(arrivalWallMs)
        stream.livePartial = null
        metrics.fastTrackSkippedFrames += droppedCount
        metrics.fastTrackSkippedAudioMs += droppedMs
        metrics.fastTrackSkipEvents += 1
        if ((arrivalWallMs - (stream.lastSkipLogWallMs || 0)) >= 5_000) {
          stream.lastSkipLogWallMs = arrivalWallMs
          logger?.warn?.(
            `dsh-assistant: 快轨积压超水位（>${Math.round(capMs / 1000)}s），已跳帧 ${droppedCount} 帧（${(droppedMs / 1000).toFixed(1)}s）对齐此刻`
            + `（streamId=${stream.streamId}，剩余排队 ${(stream.pendingAudioMs / 1000).toFixed(1)}s，原始音频无损归档待慢轨补全）`,
          )
        }
      }
    }

    drainStreamPcmQueue(stream)
    return chunkPromise
  }

  /** 支持直接推送增量转写段（供已带本地/远端转写的外部推送源使用）。 */
  function handleDirectTranscriptChunk({ providerId, streamId, segments = [] }) {
    const stream = activeStreams.get(String(streamId ?? '').trim())
    if (!stream) return { ok: false, reason: 'stream_not_active' }
    const inserted = appendLiveSegmentsToL1(stream, segments)
    return { ok: true, inserted, sourceId: stream.sourceId }
  }

  async function handleStreamStop({
    providerId,
    streamId,
    endedAt = null,
    archivePath = null,
    archiveBytes = null,
    archiveSha256 = null,
    durationMs = null,
    packetCount = null,
    gapCount = 0,
    reason = 'stream_stop',
  }) {
    const sid = String(streamId ?? '').trim()
    const stream = activeStreams.get(sid)
    if (!stream) return { ok: true, alreadyStopped: true, streamId: sid }

    stream.stopping = true
    await stream.queueTail.catch((err) => {
      logger?.debug?.(`dsh-assistant: 等待实时流队列排空异常: ${err?.message ?? err}`)
    })

    if (stream.asrStreamOpen && localAsr?.closeStream) {
      try {
        const tail = await localAsr.closeStream(sid)
        appendLiveSegmentsToL1(stream, tail?.segments ?? [])
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 实时流收尾冲刷 ASR 失败（${sid}）: ${err?.message ?? err}`)
        stream.asrFailed = true
      }
    }

    activeStreams.delete(sid)
    metrics.liveStreamsCompleted += 1

    const finalArchivePath = archivePath || stream.archivePath
    const hasFile = Boolean(finalArchivePath && existsSync(finalArchivePath))
    const finalBytes = hasFile ? (archiveBytes ?? statSync(finalArchivePath).size) : (archiveBytes ?? null)
    const finalSha = hasFile ? (archiveSha256 ?? await computeFileSha256(finalArchivePath, logger)) : archiveSha256
    const audioMime = finalArchivePath?.endsWith('.ogg') ? 'audio/ogg' : (finalArchivePath?.endsWith('.wav') ? 'audio/wav' : null)

    const source = store.getSource(stream.sourceId)
    const prevMeta = source?.metadata ?? {}
    const siblingActive = [...activeStreams.values()].some((s) => s.sourceId === stream.sourceId)
    const mergedSeq = Math.max(stream.seq, Number(source?.capturedSeq ?? 0))
    const hasSegments = mergedSeq > 0
    const needsFallbackAsr = !siblingActive && hasFile && (!stream.asrStreamOpen || stream.asrFailed) && !hasSegments
    const finalAsrStatus = siblingActive
      ? 'streaming'
      : (hasSegments
        ? 'completed'
        : (needsFallbackAsr ? 'pending' : (stream.asrStreamOpen ? 'empty_speech' : 'pending')))
    const resolvedDurationMs = Math.max(
      Number(durationMs ?? 0),
      Number(prevMeta.durationMs ?? 0),
      packetCount ? Number(packetCount) * 20 : 0,
    ) || null
    const preserveHigherFidelity = Boolean(prevMeta.archiveUpgradedToA1 && stream.providerId === 'mac-audio')

    const nextShas = uniqueStrings([...extractExistingShas(source), finalSha || ''])
    store.putSource({
      id: stream.sourceId,
      kind: 'recording',
      status: siblingActive ? 'streaming' : (hasSegments ? 'ready' : (hasFile ? 'audio_archived' : 'ready')),
      capturedSeq: mergedSeq,
      metadata: {
        ...prevMeta,
        liveActive: siblingActive,
        ...(siblingActive ? {} : { endedAt: endedAt || iso(), stopReason: reason }),
        durationMs: resolvedDurationMs,
        packetCount: packetCount ?? prevMeta.packetCount ?? null,
        gapCount: Number(gapCount ?? 0),
        transcriptComplete: !siblingActive && hasSegments,
        asrStatus: finalAsrStatus,
        asrAudioSha256: hasSegments && finalSha ? finalSha : prevMeta.asrAudioSha256 ?? null,
        asrCompletedAt: !siblingActive && hasSegments ? iso() : prevMeta.asrCompletedAt ?? null,
        audioSha256s: nextShas,
        ...(hasFile && !preserveHigherFidelity ? {
          audioPath: finalArchivePath,
          audioMime,
          audio: {
            status: 'archived',
            path: finalArchivePath,
            bytes: finalBytes,
            sha256: finalSha,
            mediaType: audioMime,
          },
        } : {}),
      },
    })

    const episodes = (!siblingActive && hasSegments) ? cutLiveEpisodes(stream, { reason }) : []

    // 若实时转写未就绪或中途异常但音频已安全归档，自动回落到本地离线 ASR 队列补齐，确保零丢失！
    let fallbackQueued = false
    if (needsFallbackAsr) {
      const q = (enqueueTranscription ?? enqueueRecordingTranscription)(stream.externalId)
      fallbackQueued = Boolean(q?.queued)
    }

    // 慢轨异步 5 步精修（Section 6.1 & 8.3）：流结束且归档音频完整时自动入 H20 慢轨队列，以 v2 叠层回填高纯度分轨与专词纠偏
    // 若纯系统音频流全部为音乐歌词且未发生快轨跳帧，跳过自动慢轨精修以免浪费 GPU 与污染上下文
    const streamLooksPureLyrics = Boolean(
      stream.captureMode === 'system_only'
      && stream.skippedFrameCount === 0
      && stream.recentTexts.length > 0
      && detectMediaLyricsContent(stream.recentTexts, { isSystemAudio: true }).isLyrics,
    )
    let refineQueued = false
    if (!siblingActive && hasFile && !fallbackQueued && !streamLooksPureLyrics && localAsr?.isRemoteSlowRefineAvailable?.()) {
      const canonicalTaskUuid = prevMeta.taskUuid ?? stream.externalId
      const rq = enqueueRecordingRefine(canonicalTaskUuid, { reason: stream.skippedFrameCount > 0 ? 'stream_stop_watermark_recovery' : 'stream_stop_refine' })
      refineQueued = Boolean(rq?.queued)
    }

    onCaptured({
      kind: 'audio_stream_stop',
      providerId: providerId || stream.providerId,
      sourceId: stream.sourceId,
      streamId: sid,
      segments: stream.seq,
      episodes: episodes.length,
      refineQueued,
    })
    logger?.info?.(
      `dsh-assistant: 实时听觉流已结束（sourceId=${stream.sourceId}，segments=${stream.seq}，`
      + `episodes=${episodes.length}，gaps=${gapCount}，fallbackAsr=${fallbackQueued}，slowRefine=${refineQueued}）`,
    )
    return {
      ok: true,
      streamId: sid,
      sourceId: stream.sourceId,
      segments: stream.seq,
      episodes: episodes.length,
      fallbackQueued,
      refineQueued,
      archivePath: hasFile ? finalArchivePath : null,
    }
  }

  // ── 离线拉取 / 文件导入统一接入 API（跨源去重 + 归档 + 入队本地 ASR） ────

  function ingestTranscriptSegmentsForSource({
    sourceId,
    extId,
    providerId,
    ingestMode,
    displayTitle,
    occurredIso,
    version,
    baseMeta,
    transcript,
    transcriptSegments,
    hasFile,
  }) {
    const fp = computeTranscriptFingerprint(transcriptSegments)
    const transcriptHash = sha256Hex(...transcriptSegments.map((s) => `${s.speaker ?? ''}|${s.text ?? ''}`)).slice(0, 24)
    const events = transcriptSegments.map((seg, idx) => ({
      eventId: `ev:recording:${sanitizeAudioToken(extId)}:v${version}:${idx + 1}`,
      sourceId,
      sourceVersion: version,
      sourceSeq: idx + 1,
      eventType: 'transcript_segment',
      role: String(seg.speaker ?? '发言人'),
      authority: 'meeting_participant',
      actor: 'participant',
      context: 'meeting',
      signalKind: 'fact_assertion',
      content: String(seg.text ?? '').trim(),
      locator: {
        taskUuid: extId,
        providerId,
        ingestMode,
        fromSeq: idx + 1,
        toSeq: idx + 1,
        startMs: seg.startMs ?? null,
        endMs: seg.endMs ?? null,
      },
      occurredAt: seg.startMs != null && Number.isFinite(Date.parse(occurredIso))
        ? iso(Date.parse(occurredIso) + Number(seg.startMs))
        : occurredIso,
    })).filter((e) => e.content)

    store.appendEpisodicEvents({
      source: {
        id: sourceId,
        kind: 'recording',
        title: displayTitle,
        version,
        occurredAt: occurredIso,
        status: transcript?.complete === false ? 'incomplete' : 'ready',
        capturedSeq: events.length,
        metadata: {
          ...baseMeta,
          transcriptHash,
          transcriptSample: fp.sample,
          transcriptComplete: transcript?.complete !== false,
          asrStatus: 'completed',
        },
      },
      events,
    })

    metrics.archivedIngested += 1
    onCaptured({ kind: 'recording', providerId, sourceId, inserted: events.length })

    let episodes = 0
    if (transcript?.complete !== false) {
      const spans = store.planPendingSpans(sourceId, version)
      for (const span of spans) {
        const epRes = store.createEpisode({
          sourceId,
          sourceVersion: version,
          fromSeq: span.fromSeq,
          toSeq: span.toSeq,
          episodeKind: 'meeting',
          status: 'settled',
          title: displayTitle,
          eventIds: span.events.map((e) => e.eventId),
          startedAt: span.events[0]?.occurredAt ?? occurredIso,
          endedAt: span.events.at(-1)?.occurredAt ?? occurredIso,
          metadata: { transcriptHash, taskUuid: extId, providerId, ingestMode },
          enqueueDigest: true,
        })
        if (epRes.created) {
          episodes += 1
          onEpisodeEnqueued(epRes.episode)
        }
      }
    }
    return { inserted: events.length, episodes, archived: hasFile }
  }

  async function ingestArchivedRecording({
    providerId,
    ingestMode = 'sync_pull',
    externalId,
    dedupKeys = [],
    title = null,
    occurredAt = null,
    durationMs = null,
    audioPath = null,
    audioMime = null,
    audioBytes = null,
    audioSha256 = null,
    remoteStatus = null,
    transcriptMode = 'local_asr',
    transcript = null,
    metadata = {},
    skipAsr = false,
    inlineAsr = false,
    signal,
  }) {
    const activeSignal = signal && typeof signal === 'object' ? signal : undefined
    const extId = String(externalId ?? '').trim()
    if (!extId) throw new Error('ingestArchivedRecording 需要 externalId')

    const hasFile = Boolean(audioPath && existsSync(audioPath))
    const resolvedBytes = hasFile ? (audioBytes ?? statSync(audioPath).size) : audioBytes
    const resolvedSha = hasFile ? (audioSha256 ?? await computeFileSha256(audioPath, logger)) : audioSha256
    const resolvedMime = audioMime || (audioPath?.endsWith('.ogg') ? 'audio/ogg' : audioPath?.endsWith('.wav') ? 'audio/wav' : audioPath?.endsWith('.mp3') ? 'audio/mpeg' : null)
    const occurredIso = occurredAt || iso()
    const displayTitle = String(title || `会议录音 ${extId.slice(0, 12)}`)
    const transcriptSegments = Array.isArray(transcript?.segments) ? transcript.segments : []
    const transcriptText = transcriptSegments.map((s) => String(s?.text ?? '').trim()).filter(Boolean).join('')

    const keys = uniqueStrings([
      ...dedupKeys,
      `ext:${providerId}:${extId}`,
    ])

    const match = findMatchingRecordingSource({
      providerId,
      externalId: extId,
      dedupKeys: keys,
      audioSha256: resolvedSha,
      occurredAt: occurredIso,
      durationMs,
      transcriptText,
    })

    if (match.matched && match.source) {
      const existing = match.source
      const isSameSource = existing.id === `${RECORDING_PREFIX}${extId}`
      const { source: merged, upgradedLossless, upgradedHighFidelity } = mergeSourceProvenance(existing, {
        providerId,
        ingestMode,
        externalId: extId,
        dedupKeys: keys,
        title: displayTitle,
        audioPath: hasFile ? audioPath : null,
        audioMime: resolvedMime,
        audioBytes: resolvedBytes,
        audioSha256: resolvedSha,
        durationMs,
        remoteStatus,
        matchTier: match.matchTier,
        metadata,
      })

      if (!isSameSource) {
        metrics.deduplicatedCount += 1
        logger?.info?.(
          `dsh-assistant: 跨源去重命中（incoming=${providerId}:${extId} -> canonical=${existing.id}，`
          + `tier=${match.matchTier}，upgradedLossless=${upgradedLossless}，upgradedHighFidelity=${upgradedHighFidelity}）`,
        )
      }
      providers.get('a1-ble')?.controls?.pushKnownFids?.()

      // 已经完成转写或正在实时收音中，绝不重复转写或重复写 L1/L2
      const curAsr = merged.metadata?.asrStatus
      const alreadyDone = ['completed', 'empty_speech', 'streaming', 'running', 'queued'].includes(curAsr)
        || Number(merged.capturedSeq ?? 0) > 0
      let queuedForAsr = false
      let transcribed = false

      // 若已有规范源但尚无文本，且本次拿到了云端现成逐字稿，立即补齐 L1/FTS 与 Episode，无需等待本地转写
      if (!alreadyDone && transcriptSegments.length > 0) {
        const canonicalExtId = merged.metadata?.taskUuid ?? merged.id.replace(/^recording:/, '')
        const version = Math.max(1, Number(merged.version ?? 1))
        const ing = ingestTranscriptSegmentsForSource({
          sourceId: merged.id,
          extId: canonicalExtId,
          providerId,
          ingestMode,
          displayTitle: merged.title || displayTitle,
          occurredIso: merged.occurredAt || occurredIso,
          version,
          baseMeta: { ...(merged.metadata ?? {}), ...metadata, transcriptMode },
          transcript,
          transcriptSegments,
          hasFile: hasFile || Boolean(merged.metadata?.audioPath),
        })
        return {
          ok: true,
          sourceId: merged.id,
          deduplicated: !isSameSource,
          matchTier: match.matchTier,
          upgradedLossless,
          archived: hasFile && !existing.metadata?.audioPath,
          inserted: ing.inserted,
          episodes: ing.episodes,
          queuedForAsr: false,
          transcribed: false,
        }
      }

      const runTranscribe = transcribeRecording ?? transcribeArchivedRecording
      const runEnqueue = enqueueTranscription ?? enqueueRecordingTranscription

      if (upgradedLossless && !skipAsr && localAsr?.isAvailable?.()) {
        const canonicalTaskUuid = merged.metadata?.taskUuid ?? merged.id.replace(/^recording:/, '')
        if (inlineAsr && runTranscribe) {
          const tr = await runTranscribe(canonicalTaskUuid, { force: true, ...(activeSignal ? { signal: activeSignal } : {}) })
          transcribed = Boolean(tr?.ok && !tr?.skipped)
        } else if (runEnqueue) {
          const q = runEnqueue(canonicalTaskUuid, { force: true })
          queuedForAsr = Boolean(q?.queued)
        }
      } else if (!alreadyDone && hasFile && !skipAsr && localAsr?.isAvailable?.()) {
        const canonicalTaskUuid = merged.metadata?.taskUuid ?? merged.id.replace(/^recording:/, '')
        if (inlineAsr && runTranscribe) {
          const tr = await runTranscribe(canonicalTaskUuid, activeSignal ? { signal: activeSignal } : {})
          transcribed = Boolean(tr?.ok && !tr?.skipped)
        } else if (runEnqueue) {
          const q = runEnqueue(canonicalTaskUuid)
          queuedForAsr = Boolean(q?.queued)
        }
      }

      return {
        ok: true,
        sourceId: merged.id,
        deduplicated: !isSameSource,
        matchTier: match.matchTier,
        upgradedLossless,
        upgradedHighFidelity,
        archived: (hasFile && !existing.metadata?.audioPath) || upgradedHighFidelity,
        queuedForAsr,
        transcribed,
      }
    }

    // 新建规范录音 Source
    const sourceId = `${RECORDING_PREFIX}${extId}`
    const baseMeta = {
      ...metadata,
      taskUuid: extId,
      externalId: extId,
      providerId,
      ingestMode,
      durationMs: durationMs ?? null,
      remoteStatus: remoteStatus ?? null,
      transcriptMode,
      dedupKeys: keys,
      audioSha256s: resolvedSha ? [resolvedSha] : [],
      provenance: [{
        providerId,
        ingestMode,
        externalId: extId,
        seenAt: iso(),
        ...(hasFile ? { audioPath } : {}),
        title: displayTitle,
      }],
      alternateExternalIds: { [providerId]: extId },
      ...(hasFile ? {
        audio: {
          status: 'archived',
          path: audioPath,
          bytes: resolvedBytes,
          sha256: resolvedSha,
          mediaType: resolvedMime,
        },
        audioPath,
        audioMime: resolvedMime,
      } : {}),
      asrStatus: transcriptSegments.length ? 'completed' : 'pending',
    }

    if (transcriptSegments.length > 0) {
      const ing = ingestTranscriptSegmentsForSource({
        sourceId,
        extId,
        providerId,
        ingestMode,
        displayTitle,
        occurredIso,
        version: 1,
        baseMeta,
        transcript,
        transcriptSegments,
        hasFile,
      })
      return { ok: true, sourceId, deduplicated: false, archived: hasFile, inserted: ing.inserted, episodes: ing.episodes, queuedForAsr: false, transcribed: false }
    }

    store.putSource({
      id: sourceId,
      kind: 'recording',
      title: displayTitle,
      version: 1,
      occurredAt: occurredIso,
      status: hasFile ? 'audio_archived' : 'audio_pending',
      metadata: baseMeta,
    })
    metrics.archivedIngested += 1
    onCaptured({ kind: 'recording_audio', providerId, sourceId, bytes: resolvedBytes ?? 0 })

    const runTranscribe = transcribeRecording ?? transcribeArchivedRecording
    const runEnqueue = enqueueTranscription ?? enqueueRecordingTranscription
    let queuedForAsr = false
    let transcribed = false
    if (hasFile && !skipAsr && localAsr?.isAvailable?.()) {
      if (inlineAsr && runTranscribe) {
        const tr = await runTranscribe(extId, activeSignal ? { signal: activeSignal } : {})
        transcribed = Boolean(tr?.ok && !tr?.skipped)
      } else if (runEnqueue) {
        const q = runEnqueue(extId)
        queuedForAsr = Boolean(q?.queued)
      }
    }

    return { ok: true, sourceId, deduplicated: false, archived: hasFile, queuedForAsr, transcribed }
  }

  // ── 统一离线本地 ASR 队列与语义对话段切分（彻底收口旧双轨管道） ─────────

  function enqueueRecordingEpisodes({ sourceId, version, title, occurredAt, transcriptHash, taskUuid, events, extraMeta = {} }) {
    const sourceEvents = Array.isArray(events) && events.length
      ? events
      : store.listSourceEvents(sourceId, { version })
    if (!sourceEvents.length) return []

    const segPolicy = segmentationPolicy()
    const recPolicy = createRecordingAdapter(settingsNow()).boundaryPolicy
    const effectiveSilenceMs = Math.min(segPolicy.silenceSplitMs, recPolicy.gapSplitMinutes * 60_000)
    const groups = splitTranscriptEventsIntoEpisodes(sourceEvents, {
      ...segPolicy,
      silenceSplitMs: effectiveSilenceMs,
    })

    const created = []
    if (groups.length <= 1) {
      const spans = store.planPendingSpans(sourceId, version)
      for (const span of spans) {
        const res = createClassifiedEpisode({
          sourceId,
          sourceTitle: title,
          sourceOccurredAt: occurredAt,
          version,
          fromSeq: span.fromSeq,
          toSeq: span.toSeq,
          events: span.events,
          title,
          metadata: { transcriptHash, taskUuid, ...extraMeta },
        })
        if (res?.episode) created.push(res.episode)
      }
      return created
    }

    for (let gi = 0; gi < groups.length; gi += 1) {
      const grpEvents = groups[gi].events
      if (!grpEvents.length) continue
      const fromSeq = Number(grpEvents[0]?.sourceSeq ?? 1)
      const toSeq = Number(grpEvents.at(-1)?.sourceSeq ?? fromSeq)
      const epTitle = `${title}（对话段 ${gi + 1}/${groups.length}）`
      const res = createClassifiedEpisode({
        sourceId,
        sourceTitle: title,
        sourceOccurredAt: occurredAt,
        version,
        fromSeq,
        toSeq,
        events: grpEvents,
        title: epTitle,
        metadata: {
          transcriptHash,
          taskUuid,
          cutReason: groups[gi].cutReason,
          partIndex: gi + 1,
          partTotal: groups.length,
          ...extraMeta,
        },
      })
      if (res?.episode) created.push(res.episode)
    }
    return created
  }

  /**
   * H20 慢轨 5 步精修 + L1 Append-Only 叠层回填（v1 -> v2）+ 轨道级 ERes2NetV2 声纹归并（Section 6.1 & 8.3）。
   * 严守红线：
   *  - 绝不 UPDATE/DELETE v1 快轨事件，统一以新 `source_version` 追加精修全量分段；
   *  - 每条事件在 `locator` 中完整保留 `rawText`、`refinedText`、`asrEngine`、`speakerTrackId`、`words`、`refineEdits`；
   *  - 每条轨道先比对本机 `3dspeaker-eres2netv2-zh-192` 声纹主库，命中则整轨批量归属，未命中才从本机原音裁出 4-6s 试听切片生成 1 个高纯度 pending；
   *  - 若与 v1 存在显著纠偏（人名/专词修正或说话人分轨升级），自动切出 v2 Episode 触发增量 L2 记忆重综合。
   */
  async function refineArchivedRecording(taskUuid, {
    force = false,
    reason = 'manual',
    skipOralTodos = false,
    skipReDigest = false,
    providerId: speechProviderId = '',
    route = '',
    preferBatch = false,
    precomputedResult = null,
    signal,
  } = {}) {
    const cleanUuid = String(taskUuid ?? '').trim().replace(/^recording:/, '')
    const sourceId = `${RECORDING_PREFIX}${cleanUuid}`
    const source = store.getSource(sourceId)
    if (!source) return { ok: false, reason: 'source_not_found' }
    const audioPath = source.metadata?.audioPath
    if (!audioPath || !existsSync(audioPath)) return { ok: false, reason: 'audio_missing' }
    if (!precomputedResult) {
      if (!localAsr || typeof localAsr.refine !== 'function') return { ok: false, reason: 'remote_refine_not_configured' }
      if (typeof localAsr.isRemoteConfigured === 'function' && !localAsr.isRemoteConfigured()) {
        return { ok: false, reason: 'remote_asr_disabled' }
      }
    }

    const audioSha = source.metadata?.audio?.sha256 ?? null
    if (!force && source.metadata?.refineStatus === 'completed' && (!audioSha || source.metadata?.refineAudioSha256 === audioSha)) {
      return { ok: true, skipped: 'already_refined', sourceId }
    }

    const title = source.title || `会议录音 ${cleanUuid.slice(0, 8)}`
    const occurredAt = source.occurredAt || iso()
    const providerId = source.metadata?.providerId ?? 'dingtalk-dws'
    const ingestMode = source.metadata?.ingestMode ?? 'sync_pull'
    const captureMode = source.metadata?.captureMode ?? null
    const mediaSource = source.metadata?.mediaSource ?? null
    const isSystemOnly = captureMode === 'system_only' || mediaSource === 'system_audio'

    store.putSource({
      id: sourceId,
      metadata: {
        refineStatus: 'running',
        refineReason: reason,
        refineStartedAt: iso(),
        refineError: null,
      },
    })

    try {
      const res = precomputedResult ?? await localAsr.refine({
        audioPath,
        sourceId,
        language: 'zh',
        useMemoryContext: true,
        providerId: speechProviderId,
        route,
        preferBatch: Boolean(preferBatch),
        signal,
      })
      const isMeshRoute = res?.routeKind === 'compute_mesh' || res?.providerKind === 'compute_mesh' || res?.backend === 'compute_mesh'
      const refineIngestTier = isMeshRoute ? 'slow_refined_mesh' : 'slow_refined_h20'
      const refineAsrEngine = res?.engine || (isMeshRoute ? 'compute-mesh-refine' : 'h20-slow-track')
      const refineProviderId = res?.providerId || (isMeshRoute ? 'compute_mesh' : 'remote_service')
      const refineRouteKind = res?.routeKind || res?.providerKind || (isMeshRoute ? 'compute_mesh' : 'remote_service')
      const segments = Array.isArray(res?.segments) ? res.segments : []
      if (!segments.length) {
        store.putSource({
          id: sourceId,
          status: source.capturedSeq > 0 ? source.status : 'ready',
          metadata: {
            refineStatus: 'empty_speech',
            refineAudioSha256: audioSha,
            refineCompletedAt: iso(),
            refineProviderId,
            refineRouteKind,
            ...(res?.meshJobId ? { refineMeshJobId: res.meshJobId } : {}),
            ...(Array.isArray(res?.assignedMachines) && res.assignedMachines.length ? { refineAssignedMachines: res.assignedMachines } : {}),
            refineTimings: res?.timings ?? null,
            ...(source.capturedSeq > 0 ? {} : { asrStatus: 'empty_speech', asrEngine: refineAsrEngine }),
          },
        })
        return { ok: true, sourceId, segments: 0, tracks: 0, episodes: 0, emptySpeech: true, providerId: refineProviderId, routeKind: refineRouteKind }
      }

      const prevVersion = Math.max(1, Number(source.version ?? 1))
      const prevEvents = store.listSourceEvents(sourceId, { version: prevVersion })
      const targetVersion = prevEvents.length > 0 ? prevVersion + 1 : prevVersion

      // 预先为每条分段生成确定性 eventId，并按 speakerTrackId 聚合以便整轨批量声纹匹配/建簇
      const trackOrderMap = new Map()
      const eventIdsByTrack = new Map()
      const bestTextByTrack = new Map()
      const plannedSegs = segments.map((seg, idx) => {
        const seq = idx + 1
        const eventId = `ev:recording:${sanitizeAudioToken(cleanUuid)}:v${targetVersion}:${seq}`
        const trackId = String(seg.trackId || seg.speakerTrackId || 'SPK_00').trim() || 'SPK_00'
        if (!eventIdsByTrack.has(trackId)) eventIdsByTrack.set(trackId, [])
        eventIdsByTrack.get(trackId).push(eventId)
        const text = String(seg.refinedText || seg.text || seg.rawText || '').trim()
        const prevBest = bestTextByTrack.get(trackId) ?? ''
        if (text.length > prevBest.length) bestTextByTrack.set(trackId, text)
        return { seg, seq, eventId, trackId, text }
      })

      // Step 4 轨道级高纯度声纹匹配（每个说话人轨道最多 1 个质心、绝不碎片化）
      const resolvedTrackSpeakers = new Map()
      let tracksMatched = 0
      let tracksPending = 0
      const tracks = Array.isArray(res.tracks) ? res.tracks : []
      for (const tr of tracks) {
        const trackId = String(tr.trackId ?? '').trim()
        if (!trackId) continue
        const trackEventIds = eventIdsByTrack.get(trackId) ?? []
        const fallbackRole = formatTrackFallbackRole(trackId, trackOrderMap, isSystemOnly)

        if (isSystemOnly) {
          metrics.systemAudioVoiceprintSkippedCount += 1
          resolvedTrackSpeakers.set(trackId, {
            role: '系统音频',
            authority: 'meeting_participant',
            personId: null,
            relationToOwner: '',
            voiceprintProfileId: null,
            isOwner: false,
            ignored: false,
            pendingVoiceprintId: null,
            voiceprintScore: null,
            voiceprintSkipped: true,
          })
          continue
        }

        const trackTexts = plannedSegs.filter((p) => p.trackId === trackId).map((p) => p.text)
        if (trackTexts.length && detectMediaLyricsContent(trackTexts, { isSystemAudio: false }).isLyrics) {
          metrics.mediaLyricsFilteredCount += 1
          resolvedTrackSpeakers.set(trackId, {
            role: '背景声源',
            authority: 'external_system',
            personId: null,
            relationToOwner: '',
            voiceprintProfileId: null,
            isOwner: false,
            ignored: true,
            pendingVoiceprintId: null,
            voiceprintScore: null,
            voiceprintSkipped: true,
            mediaLyricsFiltered: true,
          })
          continue
        }

        const emb = Array.isArray(tr.embedding192) ? tr.embedding192 : []
        const embEngine = String(tr.embeddingEngine || res.embeddingEngine || ERES2NET_EMBEDDING_ENGINE)
        if (!emb.length || !voiceprints.isEnabled()) {
          resolvedTrackSpeakers.set(trackId, {
            role: fallbackRole,
            authority: 'meeting_participant',
            personId: null,
            relationToOwner: '',
            voiceprintProfileId: null,
            isOwner: false,
            ignored: false,
            pendingVoiceprintId: null,
            voiceprintScore: null,
            voiceprintSkipped: false,
          })
          continue
        }

        // 先做零磁盘只读匹配：若已高置信命中档案则无需裁剪本机试听片段！
        const ro = voiceprints.matchOrEnqueueTrack({
          trackId,
          embedding: emb,
          embeddingEngine: embEngine,
          sourceId,
          eventIds: trackEventIds,
          sampleText: bestTextByTrack.get(trackId) ?? '',
          speechSec: tr.speechSec ?? 0,
          pureSegmentsUsed: tr.pureSegmentsUsed ?? 1,
          avgSnrDb: tr.avgSnrDb ?? 0,
          readOnly: true,
        })

        let finalMatch = ro
        if (ro.status === 'unmatched_readonly') {
          const clipOutDir = voiceprints.sampleDir()
          let clipPath = null
          if (clipOutDir) {
            clipPath = await extractPreviewClipFromLocalAudio({
              audioPath,
              startMs: tr.bestSampleStartMs ?? 0,
              endMs: tr.bestSampleEndMs ?? 5000,
              outDir: clipOutDir,
              prefix: `${sanitizeAudioToken(cleanUuid)}_${sanitizeAudioToken(trackId)}`,
              execImpl: extractPreviewClipImpl,
              logger,
            })
          }
          finalMatch = voiceprints.matchOrEnqueueTrack({
            trackId,
            embedding: emb,
            embeddingEngine: embEngine,
            sourceId,
            eventIds: trackEventIds,
            sampleText: bestTextByTrack.get(trackId) ?? '',
            durationMs: Math.max(0, Number(tr.bestSampleEndMs ?? 0) - Number(tr.bestSampleStartMs ?? 0)),
            speechSec: tr.speechSec ?? 0,
            sampleAudioPath: clipPath,
            pureSegmentsUsed: tr.pureSegmentsUsed ?? 1,
            avgSnrDb: tr.avgSnrDb ?? 0,
            readOnly: false,
          })
        }

        if (finalMatch.status === 'matched_owner') {
          tracksMatched += 1
          resolvedTrackSpeakers.set(trackId, {
            role: '我',
            authority: 'user_direct',
            personId: finalMatch.personId ?? null,
            relationToOwner: '本人',
            voiceprintProfileId: finalMatch.profile?.profileId ?? null,
            isOwner: true,
            ignored: false,
            pendingVoiceprintId: null,
            voiceprintScore: finalMatch.score ?? null,
            voiceprintSkipped: false,
          })
        } else if (finalMatch.status === 'matched_person') {
          tracksMatched += 1
          resolvedTrackSpeakers.set(trackId, {
            role: finalMatch.role,
            authority: 'meeting_participant',
            personId: finalMatch.personId ?? null,
            relationToOwner: finalMatch.relationToOwner || '',
            voiceprintProfileId: finalMatch.profile?.profileId ?? null,
            isOwner: false,
            ignored: false,
            pendingVoiceprintId: null,
            voiceprintScore: finalMatch.score ?? null,
            voiceprintSkipped: false,
          })
        } else if (finalMatch.status === 'matched_ignored') {
          tracksMatched += 1
          resolvedTrackSpeakers.set(trackId, {
            role: '背景声源',
            authority: 'external_system',
            personId: null,
            relationToOwner: '',
            voiceprintProfileId: finalMatch.profile?.profileId ?? null,
            isOwner: false,
            ignored: true,
            pendingVoiceprintId: null,
            voiceprintScore: finalMatch.score ?? null,
            voiceprintSkipped: false,
          })
        } else {
          if (finalMatch.status === 'pending') tracksPending += 1
          resolvedTrackSpeakers.set(trackId, {
            role: fallbackRole,
            authority: 'meeting_participant',
            personId: null,
            relationToOwner: '',
            voiceprintProfileId: null,
            isOwner: false,
            ignored: false,
            pendingVoiceprintId: finalMatch.pendingId ?? null,
            voiceprintScore: finalMatch.candidateScore ?? null,
            voiceprintSkipped: false,
          })
        }
      }

      const events = plannedSegs.map(({ seg, seq, eventId, trackId, text }) => {
        const sp = resolvedTrackSpeakers.get(trackId) ?? {
          role: formatTrackFallbackRole(trackId, trackOrderMap, isSystemOnly),
          authority: 'meeting_participant',
          personId: null,
          relationToOwner: '',
          voiceprintProfileId: null,
          isOwner: false,
          ignored: false,
          pendingVoiceprintId: null,
          voiceprintScore: null,
          voiceprintSkipped: isSystemOnly,
        }
        return {
          eventId,
          sourceId,
          sourceVersion: targetVersion,
          sourceSeq: seq,
          eventType: 'transcript_segment',
          role: sp.role,
          authority: sp.authority,
          actor: sp.isOwner ? 'user' : 'participant',
          context: 'meeting',
          signalKind: 'fact_assertion',
          content: text,
          excludeFromModel: Boolean(sp.ignored),
          locator: {
            taskUuid: cleanUuid,
            providerId,
            ingestMode,
            ingestTier: refineIngestTier,
            refineProviderId,
            refineRouteKind,
            ...(captureMode ? { captureMode } : {}),
            ...(mediaSource ? { mediaSource } : {}),
            fromSeq: seq,
            toSeq: seq,
            startMs: seg.startMs ?? null,
            endMs: seg.endMs ?? null,
            rawText: seg.rawText ?? text,
            refinedText: seg.refinedText ?? text,
            asrEngine: seg.asrEngine || 'fireredasr2-llm',
            speakerTrackId: trackId,
            overlap: Boolean(seg.overlap),
            ...(seg.confidence != null ? { confidence: seg.confidence } : {}),
            ...(Array.isArray(seg.words) && seg.words.length ? { words: seg.words } : {}),
            ...(Array.isArray(seg.edits) && seg.edits.length ? { refineEdits: seg.edits } : {}),
            ...(seg.guardrailRejected ? { guardrailRejected: true } : {}),
            ...(sp.voiceprintProfileId ? { voiceprintProfileId: sp.voiceprintProfileId } : {}),
            ...(sp.personId ? { personId: sp.personId } : {}),
            ...(sp.relationToOwner ? { relationToOwner: sp.relationToOwner } : {}),
            ...(sp.isOwner ? { isOwner: true } : {}),
            ...(sp.ignored ? { voiceprintIgnored: true } : {}),
            ...(sp.voiceprintSkipped ? { voiceprintPendingSkipped: true } : {}),
            ...(sp.mediaLyricsFiltered ? { mediaLyricsFiltered: true } : {}),
            ...(sp.pendingVoiceprintId ? { pendingVoiceprintId: sp.pendingVoiceprintId } : {}),
            ...(sp.voiceprintScore != null ? { voiceprintScore: sp.voiceprintScore } : {}),
          },
          occurredAt: seg.startMs != null && Number.isFinite(Date.parse(occurredAt))
            ? iso(Date.parse(occurredAt) + Number(seg.startMs))
            : occurredAt,
        }
      }).filter((e) => e.content)

      const transcriptHash = sha256Hex(...events.map((e) => `${e.role ?? ''}|${e.content ?? ''}`)).slice(0, 24)
      const fp = computeTranscriptFingerprint(events.map((e) => ({ text: e.content })))
      const diff = evaluateRefinementDiff(prevEvents, events, res)

      store.appendEpisodicEvents({
        source: {
          id: sourceId,
          kind: 'recording',
          title,
          version: targetVersion,
          occurredAt,
          status: 'ready',
          capturedSeq: events.length,
          metadata: {
            taskUuid: cleanUuid,
            transcriptHash,
            transcriptSample: fp.sample,
            transcriptComplete: true,
            ingestTier: refineIngestTier,
            asrStatus: 'completed',
            asrEngine: refineAsrEngine,
            asrModel: isMeshRoute ? 'compute-mesh-speech' : 'fireredasr2-llm + qwen3-14b-fp8',
            asrHotwordsCount: res.hotwordsCount ?? 0,
            asrAudioSha256: audioSha,
            asrCompletedAt: iso(),
            refineStatus: 'completed',
            refineVersion: targetVersion,
            refineAudioSha256: audioSha,
            refineCompletedAt: iso(),
            refineProviderId,
            refineRouteKind,
            ...(res.providerName ? { refineProviderName: res.providerName } : {}),
            ...(res.meshJobId ? { refineMeshJobId: res.meshJobId } : {}),
            ...(Array.isArray(res.assignedMachines) && res.assignedMachines.length ? { refineAssignedMachines: res.assignedMachines } : {}),
            refineRtf: res.rtf ?? null,
            refineEnhanceModel: res.enhanceModel ?? null,
            refineEnhanceFallback: Boolean(res.enhanceFallback),
            refineOverlapSeparatedCount: res.overlapSeparatedCount ?? 0,
            refineEmbeddingEngine: res.embeddingEngine ?? ERES2NET_EMBEDDING_ENGINE,
            refineTrackCount: tracks.length,
            refineTracksMatched: tracksMatched,
            refineTracksPending: tracksPending,
            refineEditCount: res.totalEditCount ?? 0,
            refineGuardrailRejectedCount: res.guardrailRejectedCount ?? 0,
            refineTimings: res.timings ?? null,
            refineDiff: diff,
          },
        },
        events,
      })

      metrics.slowRefineCompleted += 1
      if (prevEvents.length === 0) metrics.transcribedCount += 1
      if (!skipOralTodos && reason !== 'batch_recent_refine') {
        processOralTodosForEvents(events, { providerId })
      }
      onCaptured({
        kind: 'recording_refined',
        sourceId,
        version: targetVersion,
        inserted: events.length,
        tracks: tracks.length,
        tracksMatched,
        tracksPending,
        significantDiff: diff.significant,
      })

      let episodes = []
      if (diff.significant && !skipReDigest) {
        const storedEvents = store.listSourceEvents(sourceId, { version: targetVersion })
        episodes = enqueueRecordingEpisodes({
          sourceId,
          version: targetVersion,
          title,
          occurredAt,
          transcriptHash,
          taskUuid: cleanUuid,
          events: storedEvents,
          extraMeta: {
            ingestTier: refineIngestTier,
            refineProviderId,
            refineRouteKind,
            ...(prevEvents.length > 0 ? { supersedesVersion: prevVersion } : {}),
            refineDiffReason: diff.reason,
          },
        })
        if (prevEvents.length > 0 && episodes.length > 0) {
          metrics.slowRefineReDigested += 1
        }
      }

      logger?.info?.(
        `dsh-assistant: 离线精修完成（route=${refineProviderId}，sourceId=${sourceId}，v${prevVersion}->v${targetVersion}，`
        + `segments=${events.length}，tracks=${tracks.length}，matched=${tracksMatched}，pending=${tracksPending}，`
        + `edits=${res.totalEditCount ?? 0}，reDigest=${episodes.length}，rtf=${res.rtf ?? '?'}）`,
      )
      return {
        ok: true,
        backend: isMeshRoute ? 'compute_mesh' : 'remote_h20',
        providerId: refineProviderId,
        routeKind: refineRouteKind,
        ...(res.meshJobId ? { meshJobId: res.meshJobId } : {}),
        ...(Array.isArray(res.assignedMachines) && res.assignedMachines.length ? { assignedMachines: res.assignedMachines } : {}),
        sourceId,
        version: targetVersion,
        previousVersion: prevEvents.length > 0 ? prevVersion : null,
        segments: events.length,
        tracks: tracks.length,
        tracksMatched,
        tracksPending,
        edits: res.totalEditCount ?? 0,
        guardrailRejected: res.guardrailRejectedCount ?? 0,
        episodes: episodes.length,
        significantDiff: diff.significant,
        diff,
        rtf: res.rtf ?? null,
        timings: res.timings ?? null,
      }
    } catch (error) {
      metrics.slowRefineFailed += 1
      const msg = redactSecrets(error?.message ?? String(error))
      logger?.warn?.(`dsh-assistant: H20 慢轨精修失败（${cleanUuid}）: ${msg}`)
      store.putSource({
        id: sourceId,
        metadata: { refineStatus: 'failed', refineError: msg, refineFailedAt: iso() },
      })
      return { ok: false, sourceId, error: msg, code: error?.code ?? 'remote_refine_failed' }
    }
  }

  /** 将录音加入独立异步慢轨精修队列（绝不阻塞实时流与本地 MLX）。 */
  function enqueueRecordingRefine(taskUuid, { force = false, reason = 'manual', skipOralTodos = false, skipReDigest = false, providerId = '', route = '', preferBatch = false } = {}) {
    const id = String(taskUuid ?? '').trim().replace(/^recording:/, '')
    if (!id) return { ok: false, reason: 'invalid_task_uuid' }
    const sourceId = `${RECORDING_PREFIX}${id}`
    const source = store.getSource(sourceId)
    if (!source) return { ok: false, reason: 'source_not_found' }
    const audioPath = source.metadata?.audioPath
    if (!audioPath || !existsSync(audioPath)) return { ok: false, reason: 'audio_missing' }
    if (!localAsr || typeof localAsr.refine !== 'function' || (typeof localAsr.isRemoteConfigured === 'function' && !localAsr.isRemoteConfigured())) {
      return { ok: false, reason: 'remote_asr_disabled' }
    }
    if (!force && source.metadata?.refineStatus === 'completed') {
      return { ok: true, skipped: 'already_refined', sourceId }
    }
    const task = store.enqueueTask({
      type: 'audio_refine',
      sourceId,
      payload: {
        taskUuid: id,
        force: Boolean(force),
        reason,
        skipOralTodos: Boolean(skipOralTodos),
        skipReDigest: Boolean(skipReDigest),
        ...(providerId ? { providerId: String(providerId) } : {}),
        ...(route ? { route: String(route) } : {}),
        ...(preferBatch ? { preferBatch: true } : {}),
      },
    })
    store.putSource({
      id: sourceId,
      metadata: { refineStatus: 'queued', refineError: null },
    })
    onCaptured({ kind: 'recording_refine_queued', sourceId, taskId: task.task_id })
    kickRefineWorker()
    return { ok: true, queued: true, taskId: task.task_id, sourceId }
  }

  function selectBatchRefineCandidates({
    sinceDays = 30,
    limit = 20,
    force = false,
    highValueOnly = true,
    minAudioBytes = 400_000,
    minEvents = 8,
    excludeSystemOnly = true,
  } = {}) {
    const safeDays = Math.min(3650, Math.max(1, Number(sinceDays) || 30))
    const safeLimit = Math.min(500, Math.max(1, Number(limit) || 20))
    const safeMinBytes = Math.max(0, Number(minAudioBytes) || 0)
    const safeMinEvents = Math.max(0, Number(minEvents) || 0)
    const cutoffMs = now() - safeDays * 86_400_000

    const candidates = store.listSources()
      .filter((s) => {
        if (s.kind !== 'recording') return false
        const m = s.metadata ?? {}
        if (!m.audioPath || !existsSync(m.audioPath)) return false
        if (m.liveActive) return false
        if (!force && ['completed', 'queued', 'running'].includes(m.refineStatus)) return false
        const occ = Date.parse(s.occurredAt || s.updatedAt || '')
        if (Number.isFinite(occ) && occ < cutoffMs) return false
        if (highValueOnly) {
          if (excludeSystemOnly && (m.captureMode === 'system_only' || m.mediaSource === 'system_audio')) {
            return false
          }
          if (safeMinEvents > 0 && Number(s.capturedSeq ?? 0) < safeMinEvents) {
            return false
          }
          if (safeMinBytes > 0) {
            let sz = 0
            try {
              sz = statSync(m.audioPath).size
            } catch (err) {
              logger?.debug?.(`dsh-assistant: 批量精修检查音频大小跳过（${s.id}）: ${err?.message ?? err}`)
              return false
            }
            if (sz < safeMinBytes) return false
          }
        }
        return true
      })
      .sort((a, b) => Date.parse(b.occurredAt || b.updatedAt || 0) - Date.parse(a.occurredAt || a.updatedAt || 0))
      .slice(0, safeLimit)
    return { safeDays, candidates }
  }

  /**
   * 批处理：筛选高价值历史录音批量入队离线慢轨精修与声纹重提。
   * 支持经通用 SpeechRouter 路由至常驻远端服务或个人算力网批处理路线。
   */
  function enqueueBatchRefineRecent({
    sinceDays = 30,
    limit = 20,
    force = false,
    highValueOnly = true,
    minAudioBytes = 400_000,
    minEvents = 8,
    excludeSystemOnly = true,
    cleanupLegacyFragments = false,
    skipOralTodos = true,
    skipReDigest = true,
    providerId = '',
    route = '',
  } = {}) {
    if (!localAsr || typeof localAsr.refine !== 'function' || (typeof localAsr.isRemoteConfigured === 'function' && !localAsr.isRemoteConfigured())) {
      return { ok: false, reason: 'remote_asr_disabled', queued: 0, items: [] }
    }
    let cleanup = null
    if (cleanupLegacyFragments) {
      cleanup = voiceprints.cleanupFragmentedPending({
        legacyEnginesOnly: true,
        removeAudioFiles: true,
      })
    }
    const { safeDays, candidates } = selectBatchRefineCandidates({
      sinceDays,
      limit,
      force,
      highValueOnly,
      minAudioBytes,
      minEvents,
      excludeSystemOnly,
    })

    const items = []
    let queued = 0
    for (const s of candidates) {
      const taskUuid = s.metadata?.taskUuid ?? s.id.replace(/^recording:/, '')
      const res = enqueueRecordingRefine(taskUuid, {
        force,
        reason: 'batch_recent_refine',
        skipOralTodos,
        skipReDigest,
        providerId,
        route,
        preferBatch: true,
      })
      if (res.queued) queued += 1
      items.push({ sourceId: s.id, taskUuid, title: s.title, ...res })
    }
    return {
      ok: true,
      sinceDays: safeDays,
      highValueOnly: Boolean(highValueOnly),
      scanned: candidates.length,
      queued,
      ...(route ? { route } : {}),
      ...(providerId ? { providerId } : {}),
      ...(cleanup ? { cleanup } : {}),
      items,
    }
  }

  /**
   * 并行批处理精修：将筛选出的历史录音打包下发至个人算力网并行执行（或平滑回落逐条执行），
   * 每条回收并经 0-LLM 防幻觉守门后直接写入 v2 叠层与轨道级声纹匹配。
   */
  async function runBatchRefineRecentParallel({
    sinceDays = 30,
    limit = 20,
    force = false,
    highValueOnly = true,
    minAudioBytes = 400_000,
    minEvents = 8,
    excludeSystemOnly = true,
    cleanupLegacyFragments = false,
    skipOralTodos = true,
    skipReDigest = true,
    providerId = '',
    route = 'compute_mesh',
    signal = null,
  } = {}) {
    if (!localAsr || typeof localAsr.refineBatch !== 'function' || (typeof localAsr.isRemoteConfigured === 'function' && !localAsr.isRemoteConfigured())) {
      return { ok: false, reason: 'remote_asr_disabled', completed: 0, failed: 0, items: [] }
    }
    let cleanup = null
    if (cleanupLegacyFragments) {
      cleanup = voiceprints.cleanupFragmentedPending({
        legacyEnginesOnly: true,
        removeAudioFiles: true,
      })
    }
    const { safeDays, candidates } = selectBatchRefineCandidates({
      sinceDays,
      limit,
      force,
      highValueOnly,
      minAudioBytes,
      minEvents,
      excludeSystemOnly,
    })
    if (!candidates.length) {
      return { ok: true, sinceDays: safeDays, scanned: 0, completed: 0, failed: 0, jobs: [], items: [], ...(cleanup ? { cleanup } : {}) }
    }

    const batchItems = candidates.map((s) => {
      const taskUuid = s.metadata?.taskUuid ?? s.id.replace(/^recording:/, '')
      return {
        itemId: taskUuid,
        taskUuid,
        sourceId: s.id,
        audioPath: s.metadata.audioPath,
        language: 'zh',
      }
    })
    const batchRes = await localAsr.refineBatch(batchItems, {
      providerId,
      route,
      signal: signal ?? hubController?.signal,
    })

    const applied = []
    let completed = 0
    let failed = 0
    for (const entry of (batchRes?.results ?? [])) {
      const taskUuid = entry.itemId || String(entry.sourceId ?? '').replace(/^recording:/, '')
      if (entry.ok && entry.result) {
        const res = await refineArchivedRecording(taskUuid, {
          force,
          reason: 'batch_mesh_refine',
          skipOralTodos,
          skipReDigest,
          precomputedResult: entry.result,
          signal: signal ?? hubController?.signal,
        })
        if (res.ok) completed += 1
        else failed += 1
        applied.push({ sourceId: entry.sourceId, taskUuid, meshJobId: entry.meshJobId ?? null, ...res })
      } else {
        failed += 1
        store.putSource({
          id: entry.sourceId,
          metadata: { refineStatus: 'failed', refineError: entry.error ?? 'batch_refine_failed' },
        })
        applied.push({ sourceId: entry.sourceId, taskUuid, ok: false, error: entry.error, code: entry.code, meshJobId: entry.meshJobId ?? null })
      }
    }

    return {
      ok: completed > 0 || failed === 0,
      mode: batchRes?.mode ?? 'compute_mesh_batch',
      providerId: batchRes?.providerId ?? null,
      routeKind: batchRes?.routeKind ?? batchRes?.providerKind ?? null,
      jobs: batchRes?.jobs ?? [],
      sinceDays: safeDays,
      scanned: candidates.length,
      completed,
      failed,
      ...(cleanup ? { cleanup } : {}),
      items: applied,
    }
  }

  async function drainRefineQueue({ maxTasks = 50 } = {}) {
    let processed = 0
    while (processed < maxTasks && !hubController?.signal?.aborted) {
      if (!localAsr || typeof localAsr.refine !== 'function') break
      if (typeof localAsr.isRemoteSlowRefineAvailable === 'function' && !localAsr.isRemoteSlowRefineAvailable()) break
      const task = store.claimNextTask(refineWorkerId, { types: ['audio_refine'] })
      if (!task) break
      const taskUuid = String(task.payload?.taskUuid ?? String(task.source_id ?? '').replace(/^recording:/, ''))
      const force = Boolean(task.payload?.force)
      const reason = String(task.payload?.reason ?? 'queue')
      const skipOralTodos = Boolean(task.payload?.skipOralTodos)
      const skipReDigest = Boolean(task.payload?.skipReDigest)
      const speechProviderId = String(task.payload?.providerId ?? '')
      const route = String(task.payload?.route ?? '')
      const preferBatch = Boolean(task.payload?.preferBatch)
      const source = store.getSource(`${RECORDING_PREFIX}${taskUuid}`)
      refiningState = { taskUuid, title: source?.title ?? taskUuid, reason, startedAt: iso() }
      onCaptured({ kind: 'recording_refine_started', sourceId: `${RECORDING_PREFIX}${taskUuid}` })
      try {
        const res = await refineArchivedRecording(taskUuid, {
          force,
          reason,
          skipOralTodos,
          skipReDigest,
          providerId: speechProviderId,
          route,
          preferBatch,
          signal: hubController?.signal,
        })
        if (res.ok) {
          store.completeTask(task.task_id)
        } else {
          const permanent = ['source_not_found', 'audio_missing', 'remote_refine_not_configured'].includes(res.reason)
          store.failTask(task.task_id, {
            code: res.code ?? res.reason ?? 'remote_refine_failed',
            message: res.error ?? res.reason ?? 'H20 慢轨精修失败',
            permanent,
            maxAttempts: 6,
            backoffMs: 60_000,
          })
        }
      } catch (error) {
        const msg = redactSecrets(error?.message ?? String(error))
        logger?.warn?.(`dsh-assistant: 后台慢轨精修任务异常（${taskUuid}）: ${msg}`)
        store.failTask(task.task_id, {
          code: error?.code ?? 'remote_refine_error',
          message: msg,
          maxAttempts: 6,
          backoffMs: 60_000,
        })
      } finally {
        refiningState = null
        onCaptured({ kind: 'recording_refine_finished', sourceId: `${RECORDING_PREFIX}${taskUuid}` })
      }
      processed += 1
    }
    return { processed }
  }

  function kickRefineWorker() {
    if (refineDrainPromise || hubController?.signal?.aborted) return refineDrainPromise
    if (!localAsr || typeof localAsr.refine !== 'function') return null
    if (typeof localAsr.isRemoteSlowRefineAvailable === 'function' && !localAsr.isRemoteSlowRefineAvailable()) return null
    refineDrainPromise = drainRefineQueue()
      .catch((err) => { logger?.warn?.(`dsh-assistant: H20 慢轨精修队列异常: ${redactSecrets(err?.message ?? String(err))}`) })
      .finally(() => {
        refineDrainPromise = null
        if (!started || hubController?.signal?.aborted || !localAsr?.isRemoteSlowRefineAvailable?.()) return
        try {
          const rem = store.taskQueueStats({ types: ['audio_refine'] })
          if ((rem.queued ?? 0) > 0) {
            setTimeout(() => kickRefineWorker(), 1000).unref?.()
          }
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 精修队列收尾检查跳过: ${err?.message ?? err}`)
        }
      })
    return refineDrainPromise
  }

  async function whenRefineIdle() {
    if (refineDrainPromise) await refineDrainPromise
  }

  /** 对已归档音频运行转写：H20 慢轨在线时直走 5 步精修流水线（零阻塞本机 MLX）；断网/未启用时自动回落本机 MLX ASR。 */
  async function transcribeArchivedRecording(taskUuid, { force = false, startSec, durationSec, preferLocal = false, signal } = {}) {
    const sourceId = `${RECORDING_PREFIX}${taskUuid}`
    const source = store.getSource(sourceId)
    if (!source) return { ok: false, reason: 'source_not_found' }
    const audioPath = source.metadata?.audioPath
    if (!audioPath || !existsSync(audioPath)) return { ok: false, reason: 'audio_missing' }
    if (!localAsr || typeof localAsr.transcribe !== 'function') return { ok: false, reason: 'local_asr_not_configured' }
    if (typeof localAsr.isAvailable === 'function' && !localAsr.isAvailable()) return { ok: false, reason: 'local_asr_unavailable' }

    const audioSha = source.metadata?.audio?.sha256 ?? null
    if (!force && source.metadata?.asrStatus === 'completed' && (!audioSha || source.metadata?.asrAudioSha256 === audioSha)) {
      return { ok: true, skipped: 'already_transcribed', sourceId }
    }

    // H20 慢轨在线且整文件转写时，直走 H20 5 步精修（降噪+分轨+FireRedASR2-LLM+ERes2NetV2+L2纠错），失败自动无感回落本地 MLX
    const canTryH20Slow = !preferLocal
      && !Number.isFinite(Number(startSec))
      && !Number.isFinite(Number(durationSec))
      && typeof localAsr.refine === 'function'
      && typeof localAsr.isRemoteSlowRefineAvailable === 'function'
      && localAsr.isRemoteSlowRefineAvailable()
    if (canTryH20Slow) {
      const h20Res = await refineArchivedRecording(taskUuid, { force, reason: 'offline_slow_track', signal })
      if (h20Res.ok) return h20Res
      const localReady = typeof localAsr.isLocalAvailable === 'function' ? localAsr.isLocalAvailable() : true
      const mode = localAsr.remoteStatus?.()?.mode ?? 'auto'
      if (mode === 'remote_h20' || !localReady) {
        return h20Res
      }
      logger?.warn?.(`dsh-assistant: H20 离线慢轨精修不可用，自动回落本机 MLX 转写（${taskUuid}）: ${h20Res.error ?? h20Res.reason}`)
    }

    const cfg = settingsNow()
    store.putSource({
      id: sourceId,
      metadata: { asrStatus: 'running', asrStartedAt: iso(), asrError: null },
    })
    try {
      const res = await localAsr.transcribe({
        audioPath,
        model: cfg.localAsrModel,
        startSec,
        durationSec,
        voiceSampleDir: voiceprints.isEnabled() ? voiceprints.sampleDir() : null,
        useMemoryContext: true,
        signal,
      })
      const segments = res?.segments ?? []
      const title = source.title || `会议录音 ${taskUuid.slice(0, 8)}`
      const occurredAt = source.occurredAt || iso()

      if (!segments.length) {
        store.putSource({
          id: sourceId,
          status: 'ready',
          metadata: {
            asrStatus: 'empty_speech',
            asrEngine: res.engine ?? 'mlx-audio',
            asrModel: res.model ?? cfg.localAsrModel,
            asrAudioSha256: audioSha,
            asrSilenceRatio: res.silenceRatio ?? 1,
            asrTimings: res.timings ?? null,
            asrCompletedAt: iso(),
          },
        })
        return { ok: true, sourceId, segments: 0, episodes: 0, emptySpeech: true }
      }

      const transcriptHash = sha256Hex(...segments.map((s) => `${s.speaker ?? ''}|${s.text ?? ''}`)).slice(0, 24)
      const prevVersion = Number(source.version ?? 1)
      const version = source.metadata?.transcriptHash && source.metadata.transcriptHash !== transcriptHash
        ? prevVersion + 1
        : prevVersion

      const fp = computeTranscriptFingerprint(segments)
      const providerId = source.metadata?.providerId ?? 'dingtalk-dws'
      const ingestMode = source.metadata?.ingestMode ?? 'sync_pull'
      const captureMode = source.metadata?.captureMode ?? null
      const mediaSource = source.metadata?.mediaSource ?? null

      const events = segments.map((seg, idx) => {
        const eventId = `ev:recording:${taskUuid}:v${version}:${idx + 1}`
        const sp = resolveSegmentSpeaker(seg, { sourceId, eventId, captureMode, mediaSource })
        return {
          eventId,
          sourceId,
          sourceVersion: version,
          sourceSeq: idx + 1,
          eventType: 'transcript_segment',
          role: sp.role,
          authority: sp.authority,
          actor: sp.isOwner ? 'user' : 'participant',
          context: 'meeting',
          signalKind: 'fact_assertion',
          content: String(seg.text ?? '').trim(),
          excludeFromModel: Boolean(sp.ignored),
          locator: {
            taskUuid,
            providerId,
            ingestMode,
            ...(captureMode ? { captureMode } : {}),
            ...(mediaSource ? { mediaSource } : {}),
            fromSeq: idx + 1,
            toSeq: idx + 1,
            startMs: seg.startMs ?? null,
            endMs: seg.endMs ?? null,
            ...(sp.voiceprintProfileId ? { voiceprintProfileId: sp.voiceprintProfileId } : {}),
            ...(sp.personId ? { personId: sp.personId } : {}),
            ...(sp.relationToOwner ? { relationToOwner: sp.relationToOwner } : {}),
            ...(sp.isOwner ? { isOwner: true } : {}),
            ...(sp.ignored ? { voiceprintIgnored: true } : {}),
            ...(sp.voiceprintSkipped ? { voiceprintPendingSkipped: true } : {}),
            ...(sp.pendingVoiceprintId ? { pendingVoiceprintId: sp.pendingVoiceprintId } : {}),
            ...(seg.rawText ? { rawText: seg.rawText } : {}),
          },
          occurredAt: seg.startMs != null && Number.isFinite(Date.parse(occurredAt))
            ? iso(Date.parse(occurredAt) + Number(seg.startMs))
            : occurredAt,
        }
      }).filter((e) => e.content)

      store.appendEpisodicEvents({
        source: {
          id: sourceId,
          kind: 'recording',
          title,
          version,
          occurredAt,
          status: 'ready',
          capturedSeq: events.length,
          metadata: {
            taskUuid,
            transcriptHash,
            transcriptSample: fp.sample,
            transcriptComplete: true,
            asrStatus: 'completed',
            asrEngine: res.engine ?? 'mlx-audio',
            asrModel: res.model ?? cfg.localAsrModel,
            asrHotwordsCount: res.hotwordsCount ?? (res.hotwordsUsed?.length ?? 0),
            asrSilenceRatio: res.silenceRatio ?? null,
            asrSpeechDurationMs: res.speechDurationMs ?? null,
            asrTimings: res.timings ?? null,
            asrAudioSha256: audioSha,
            asrCompletedAt: iso(),
          },
        },
        events,
      })
      metrics.transcribedCount += 1
      processOralTodosForEvents(events, { providerId })
      onCaptured({ kind: 'recording', sourceId, inserted: events.length })

      const storedEvents = store.listSourceEvents(sourceId, { version })
      const episodes = enqueueRecordingEpisodes({
        sourceId, version, title, occurredAt, transcriptHash, taskUuid, events: storedEvents,
      })
      return {
        ok: true,
        sourceId,
        version,
        segments: events.length,
        episodes: episodes.length,
        hotwordsCount: res.hotwordsCount ?? 0,
        timings: res.timings ?? null,
      }
    } catch (error) {
      const msg = redactSecrets(error?.message ?? String(error))
      logger?.warn?.(`dsh-assistant: 本地 ASR 转写失败（${taskUuid}）: ${msg}`)
      store.putSource({
        id: sourceId,
        metadata: { asrStatus: 'failed', asrError: msg, asrFailedAt: iso() },
      })
      return { ok: false, sourceId, error: msg }
    }
  }

  /** 将已归档录音加入确定性本地 ASR 后台队列（0 LLM，单并发串行保护 Metal GPU）。 */
  function enqueueRecordingTranscription(taskUuid, { force = false } = {}) {
    const id = String(taskUuid ?? '').trim()
    if (!id) return { ok: false, reason: 'invalid_task_uuid' }
    const sourceId = `${RECORDING_PREFIX}${id}`
    const source = store.getSource(sourceId)
    if (!source) return { ok: false, reason: 'source_not_found' }
    const audioPath = source.metadata?.audioPath
    if (!audioPath || !existsSync(audioPath)) return { ok: false, reason: 'audio_missing' }
    if (!force && ['completed', 'empty_speech'].includes(source.metadata?.asrStatus)) {
      return { ok: true, skipped: 'already_transcribed', sourceId }
    }
    const task = store.enqueueTask({
      type: 'audio_transcribe',
      sourceId,
      payload: { taskUuid: id, force: Boolean(force) },
    })
    store.putSource({
      id: sourceId,
      metadata: { asrStatus: 'queued', asrError: null },
    })
    onCaptured({ kind: 'recording_asr_queued', sourceId, taskId: task.task_id })
    kickAudioWorker()
    return { ok: true, queued: true, taskId: task.task_id, sourceId }
  }

  async function drainAudioQueue({ maxTasks = 20 } = {}) {
    let processed = 0
    while (processed < maxTasks && !hubController?.signal?.aborted) {
      if (!localAsr || (typeof localAsr.isAvailable === 'function' && !localAsr.isAvailable())) break
      const task = store.claimNextTask(audioWorkerId, { types: ['audio_transcribe'] })
      if (!task) break
      const taskUuid = String(task.payload?.taskUuid ?? String(task.source_id ?? '').replace(/^recording:/, ''))
      const force = Boolean(task.payload?.force)
      const source = store.getSource(`${RECORDING_PREFIX}${taskUuid}`)
      transcribingState = { taskUuid, title: source?.title ?? taskUuid, startedAt: iso() }
      onCaptured({ kind: 'recording_asr_started', sourceId: `${RECORDING_PREFIX}${taskUuid}` })
      try {
        const res = await transcribeArchivedRecording(taskUuid, { force, signal: hubController?.signal })
        if (res.ok) {
          store.completeTask(task.task_id)
        } else {
          const permanent = ['source_not_found', 'audio_missing', 'local_asr_not_configured'].includes(res.reason)
          store.failTask(task.task_id, { code: res.reason ?? 'local_asr_failed', message: res.error ?? res.reason ?? '本地转写失败', permanent, backoffMs: 60_000 })
        }
      } catch (error) {
        const msg = redactSecrets(error?.message ?? String(error))
        logger?.warn?.(`dsh-assistant: 后台音频转写任务异常（${taskUuid}）: ${msg}`)
        store.failTask(task.task_id, { code: error?.code ?? 'local_asr_error', message: msg, backoffMs: 60_000 })
      } finally {
        transcribingState = null
        onCaptured({ kind: 'recording_asr_finished', sourceId: `${RECORDING_PREFIX}${taskUuid}` })
      }
      processed += 1
    }
    return { processed }
  }

  function kickAudioWorker() {
    if (audioDrainPromise || hubController?.signal?.aborted) return audioDrainPromise
    if (!localAsr || (typeof localAsr.isAvailable === 'function' && !localAsr.isAvailable())) return null
    audioDrainPromise = drainAudioQueue()
      .catch((err) => { logger?.warn?.(`dsh-assistant: 音频转写队列异常: ${redactSecrets(err?.message ?? String(err))}`) })
      .finally(() => {
        audioDrainPromise = null
        const rem = store.taskQueueStats({ types: ['audio_transcribe'] })
        if ((rem.queued ?? 0) > 0 && started && !hubController?.signal?.aborted) {
          setTimeout(() => kickAudioWorker(), 1000).unref?.()
        }
      })
    return audioDrainPromise
  }

  async function whenAudioIdle() {
    if (audioDrainPromise) await audioDrainPromise
  }

  // ── Provider 注册与生命周期管理 ──────────────────────────────────────────

  function makeHubContext(providerId) {
    return {
      archiveDir,
      store,
      logger,
      now,
      settings: settingsNow,
      notify: (event) => onCaptured({ kind: 'audio_provider_status', providerId, ...(event ?? {}) }),
      findMatchingRecordingSource,
      knownA1Fids: () => {
        const fids = new Set()
        const extractFromToken = (raw) => {
          const s = String(raw ?? '')
          const m1 = /^a1_fid:(\d+)$/.exec(s)
          if (m1) fids.add(Number(m1[1]))
          const m2 = /^a1:[^:]+:(\d+)$/.exec(s)
          if (m2) fids.add(Number(m2[1]))
          const m3 = /^a1_[^_]+_(\d+)$/.exec(s)
          if (m3) fids.add(Number(m3[1]))
        }
        for (const s of store.listSources()) {
          if (s.kind !== 'recording') continue
          const m = s.metadata ?? {}
          if (Number.isFinite(Number(m.fid)) && Number(m.fid) > 0) fids.add(Number(m.fid))
          for (const key of (m.dedupKeys ?? [])) extractFromToken(key)
          extractFromToken(m.externalId)
          extractFromToken(m.taskUuid)
          if (m.alternateExternalIds && typeof m.alternateExternalIds === 'object') {
            for (const val of Object.values(m.alternateExternalIds)) extractFromToken(val)
          }
          for (const prov of (Array.isArray(m.provenance) ? m.provenance : [])) {
            extractFromToken(prov?.externalId)
          }
        }
        return [...fids]
      },
      onStreamStart: (payload) => handleStreamStart({ ...payload, providerId: payload?.providerId || providerId }),
      onStreamPcm: (payload) => handleStreamPcm({ ...payload, providerId: payload?.providerId || providerId }),
      onStreamStop: (payload) => handleStreamStop({ ...payload, providerId: payload?.providerId || providerId }),
      onDirectTranscriptChunk: (payload) => handleDirectTranscriptChunk({ ...payload, providerId: payload?.providerId || providerId }),
      onArchivedRecording: (payload) => ingestArchivedRecording({ ...payload, providerId: payload?.providerId || providerId }),
    }
  }

  function registerProvider(provider) {
    const normalized = defineAudioSourceProvider(provider)
    providers.set(normalized.id, normalized)
    if (started) {
      void Promise.resolve(normalized.start(makeHubContext(normalized.id))).catch((err) => {
        logger?.warn?.(`dsh-assistant: 启动听觉源 ${normalized.id} 失败（已优雅降级）: ${err?.message ?? err}`)
      })
    }
    return normalized
  }

  async function unregisterProvider(providerId) {
    const p = providers.get(providerId)
    if (!p) return false
    providers.delete(providerId)
    try {
      await p.stop()
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 停止听觉源 ${providerId} 异常: ${err?.message ?? err}`)
    }
    return true
  }

  function checkLiveSilenceWatchdog() {
    const threshold = liveGapSplitMs()
    const currentMs = now()
    for (const stream of activeStreams.values()) {
      if (stream.stopping || stream.lastSpeechWallMs === null) continue
      if ((currentMs - stream.lastSpeechWallMs) >= threshold) {
        cutLiveEpisodes(stream, { reason: 'silence_gap' })
        stream.lastSpeechWallMs = null
      }
    }
    // 定期巡检退避到期或启动延迟的 H20 慢轨精修任务，确保长批量精修永不卡死
    if (started && !refineDrainPromise && localAsr?.isRemoteSlowRefineAvailable?.()) {
      const rem = store.taskQueueStats({ types: ['audio_refine'] })
      if ((rem.queued ?? 0) > 0) {
        kickRefineWorker()
      }
    }
  }

  async function start() {
    if (started) return
    started = true
    hubController = new AbortController()
    watchdogTimer = setInterval(checkLiveSilenceWatchdog, liveWatchdogIntervalMs)
    watchdogTimer.unref?.()

    await Promise.allSettled([...providers.values()].map(async (p) => {
      try {
        await p.start(makeHubContext(p.id))
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 听觉源 ${p.id} 启动失败（不阻塞宿主启动）: ${err?.message ?? err}`)
      }
    }))
    await arbiter.start()
    // 若存在重启后自动触发的历史慢轨精修批次（例如升级支持 Opus 压缩与 18 分钟分窗后首次启动），自动入队并开跑
    try {
      const pendingBatch = store.getMeta?.('pending_historical_refine_batch', null)
      if (pendingBatch && pendingBatch.active === true && localAsr?.isRemoteConfigured?.()) {
        store.setMeta?.('pending_historical_refine_batch', { ...pendingBatch, active: false, triggeredAt: iso() })
        const batchRes = enqueueBatchRefineRecent(pendingBatch.options ?? {})
        logger?.info?.(`dsh-assistant: 启动自动接管历史 H20 慢轨精修批次（scanned=${batchRes.scanned ?? 0}，queued=${batchRes.queued ?? 0}）`)
      }
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 检查待启动历史精修批次失败: ${err?.message ?? err}`)
    }
    kickAudioWorker()
    kickRefineWorker()
    if (localAsr?.isRemoteConfigured?.()) {
      // 延迟 6 秒再轻推一次精修队列，兼容宿主启动初期 DeepShare MCP 刚完成挂载的时间差
      setTimeout(() => {
        if (started && !hubController?.signal?.aborted) {
          kickRefineWorker()
        }
      }, 6000).unref?.()
      if (typeof localAsr.probeRemoteHealth === 'function') {
        void localAsr.probeRemoteHealth().then((res) => {
          if (started && res && res.ok === false) {
            onCaptured({ kind: 'remote_asr_status', ok: false, code: res.code ?? null })
          }
        }).catch((err) => {
          logger?.debug?.(`dsh-assistant: 启动探活 H20 跳过: ${err?.message ?? err}`)
        })
      }
    }
    logger?.info?.(`dsh-assistant: 多源听觉中枢已启动（providers=[${[...providers.keys()].join(', ')}]）`)
  }

  async function stop() {
    if (!started) {
      await Promise.allSettled([
        whenAudioIdle().catch((err) => { logger?.debug?.(`dsh-assistant: 等待音频转写队列结束异常: ${err?.message ?? err}`) }),
        whenRefineIdle().catch((err) => { logger?.debug?.(`dsh-assistant: 等待 H20 慢轨精修队列结束异常: ${err?.message ?? err}`) }),
      ])
      return
    }
    started = false
    await arbiter.stop().catch((err) => {
      logger?.debug?.(`dsh-assistant: 停止双耳仲裁器异常: ${err?.message ?? err}`)
    })
    if (watchdogTimer) {
      clearInterval(watchdogTimer)
      watchdogTimer = null
    }
    hubController?.abort()
    // 先收敛仍在途的实时流，确保 Ogg/L1/Episode 干净落盘
    const openIds = [...activeStreams.keys()]
    await Promise.allSettled(openIds.map((sid) => handleStreamStop({ streamId: sid, reason: 'hub_shutdown' })))
    await Promise.allSettled([...providers.values()].map(async (p) => {
      try {
        await p.stop()
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 停止听觉源 ${p.id} 失败: ${err?.message ?? err}`)
      }
    }))
    await Promise.allSettled([
      whenAudioIdle().catch((err) => { logger?.debug?.(`dsh-assistant: 等待音频转写队列结束异常: ${err?.message ?? err}`) }),
      whenRefineIdle().catch((err) => { logger?.debug?.(`dsh-assistant: 等待 H20 慢轨精修队列结束异常: ${err?.message ?? err}`) }),
    ])
    hubController = null
    logger?.info?.('dsh-assistant: 多源听觉中枢已停止')
  }

  async function refreshSettings(cfg = settingsNow()) {
    localAsr?.resetRemoteCircuit?.()
    await Promise.allSettled([...providers.values()].map(async (p) => {
      try {
        await p.refreshSettings(cfg, makeHubContext(p.id))
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 刷新听觉源 ${p.id} 配置失败: ${err?.message ?? err}`)
      }
    }))
    if (started) {
      kickAudioWorker()
      kickRefineWorker()
    }
    onCaptured({ kind: 'audio_hub_settings_refreshed' })
  }

  /** 按需触发所有（或指定）支持 sync_pull 的听觉源同步。 */
  async function sync({ providerId = null, limit, skipAsr = false, inlineAsr = false, sinceDays, fullSync = false, date, taskUuid, signal } = {}) {
    const activeSignal = signal && typeof signal === 'object' ? signal : undefined
    const targets = providerId && providerId !== 'all'
      ? [providers.get(providerId)].filter(Boolean)
      : [...providers.values()].filter((p) => typeof p.sync === 'function')

    if (providerId && providerId !== 'all' && !targets.length) {
      return { ok: false, error: { code: 'provider_not_found', message: `未知或不支持拉取同步的听觉源: ${providerId}` } }
    }

    const perProvider = {}
    let totalScanned = 0
    let totalFetched = 0
    let totalArchived = 0
    let totalQueued = 0
    let totalTranscribed = 0
    let totalReused = 0
    let totalDedup = 0
    let anyOk = false
    let firstError = null
    let mode = settingsNow().recordingTranscriptMode === 'cloud' ? 'cloud' : 'local_asr'

    for (const p of targets) {
      if (typeof p.sync !== 'function') continue
      try {
        const res = await p.sync({
          limit,
          skipAsr,
          inlineAsr,
          sinceDays,
          fullSync: Boolean(fullSync),
          date,
          taskUuid,
          ...(activeSignal ? { signal: activeSignal } : {}),
        }, makeHubContext(p.id))
        perProvider[p.id] = res
        if (res?.ok) anyOk = true
        else if (!firstError && res?.error) firstError = res.error
        if (res?.mode) mode = res.mode
        totalScanned += Number(res?.scanned ?? res?.listed ?? 0)
        totalFetched += Number(res?.fetched ?? 0)
        totalArchived += Number(res?.archived ?? res?.downloaded ?? 0)
        totalQueued += Number(res?.queuedForAsr ?? 0)
        totalTranscribed += Number(res?.transcribed ?? 0)
        totalReused += Number(res?.reusedTranscripts ?? 0)
        totalDedup += Number(res?.deduplicated ?? 0)
      } catch (err) {
        const errObj = { code: err?.code ?? 'provider_sync_failed', message: err?.message ?? String(err) }
        perProvider[p.id] = { ok: false, error: errObj }
        if (!firstError) firstError = errObj
        logger?.warn?.(`dsh-assistant: 听觉源 ${p.id} 同步失败: ${errObj.message}`)
      }
    }

    onCaptured({ kind: 'audio_sync_completed', providerId: providerId || 'all' })
    return {
      ok: anyOk || (!firstError && targets.length > 0),
      mode,
      scanned: totalScanned,
      fetched: totalFetched,
      archived: totalArchived,
      queuedForAsr: totalQueued,
      transcribed: totalTranscribed,
      reusedTranscripts: totalReused,
      deduplicated: totalDedup,
      providers: perProvider,
      ...(firstError && !anyOk ? { error: firstError } : {}),
    }
  }

  function formatActiveStreamSnapshot(s) {
    const p = providers.get(s.providerId)
    return {
      streamId: s.streamId,
      providerId: s.providerId,
      providerName: s.captureMode === 'system_only' ? 'Mac 系统音频' : (p?.name ?? s.providerId),
      captureMode: s.captureMode ?? null,
      mediaSource: s.mediaSource ?? null,
      sourceId: s.sourceId,
      title: s.title,
      startedAt: s.startedAt,
      fidStartedAt: s.fidStartedAt ?? s.startedAt,
      joinedAt: s.joinedAt ?? s.startedAt,
      midStreamJoined: Boolean(s.midStreamJoined),
      segmentsCount: s.seq,
      chunksReceived: s.chunksReceived,
      packetCount: s.packetCount ?? 0,
      gapCount: s.gapCount ?? 0,
      lastSegmentAt: s.lastSegmentAt ?? null,
      asrStreaming: s.asrStreamOpen,
      asrBackend: s.asrBackend ?? null,
      pendingAudioMs: Math.round(s.pendingAudioMs ?? 0),
      peakPendingAudioMs: Math.round(s.peakPendingAudioMs ?? 0),
      skippedFrameCount: Number(s.skippedFrameCount ?? 0),
      skippedAudioMs: Math.round(s.skippedAudioMs ?? 0),
      skipEvents: Number(s.skipEvents ?? 0),
      lastSkipAt: s.lastSkipAt ?? null,
      fastTrackMaxBacklogMs: resolveFastTrackMaxBacklogMs(),
      livePartial: s.livePartial ?? null,
    }
  }

  /** 读取小助理刚听到的实时片段与近期多源逐字稿（含 <1s 快轨实时增量草稿 livePartials）。 */
  function recentHeard({ limit = 30, sinceMinutes = 60, sourceId = null, providerId = null } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 30))
    const sinceIso = Number.isFinite(Number(sinceMinutes)) && Number(sinceMinutes) > 0
      ? iso(now() - Number(sinceMinutes) * 60_000)
      : null

    let segments = []
    if (typeof store.listRecentRecordingEvents === 'function') {
      segments = store.listRecentRecordingEvents({
        limit: safeLimit,
        since: sinceIso,
        sourceId: sourceId || null,
        providerId: providerId || null,
      })
    } else {
      segments = recentLiveRing
        .filter((s) => (
          !s.echoSuperseded
          && (!sourceId || s.sourceId === sourceId)
          && (!providerId || s.providerId === providerId)
          && (!sinceIso || s.occurredAt >= sinceIso || (s.recordedAt && s.recordedAt >= sinceIso))
        ))
        .slice(-safeLimit)
    }

    const st = status()
    const activeList = st.activeStreams
    const livePartials = activeList
      .map((s) => s.livePartial)
      .filter((p) => (
        p
        && p.text
        && (!sourceId || p.sourceId === sourceId)
        && (!providerId || p.providerId === providerId)
      ))

    return {
      activeStreams: activeList,
      isListeningLive: activeList.length > 0,
      count: segments.length,
      since: sinceIso,
      segments,
      livePartials,
      providers: st.providers,
      arbiter: st.arbiter,
      asrWorker: st.asrWorker,
      refining: st.refining,
      refineQueue: st.refineQueue,
    }
  }

  function liveContext({ windowMinutes = 10 } = {}) {
    const recent = recentHeard({ limit: 80, sinceMinutes: windowMinutes })
    return buildLiveWorkingContext({
      store,
      activeStreams: recent.activeStreams,
      recentSegments: recent.segments,
      recentOralTodos,
      livePartials: recent.livePartials,
      windowMinutes,
      now,
    })
  }

  function status() {
    const cfg = settingsNow()
    const providerSnapshots = [...providers.values()].map((p) => {
      const st = p.status?.() ?? {}
      const enabled = Boolean(p.isEnabled?.(cfg))
      return {
        id: p.id,
        name: p.name,
        kind: p.kind,
        modes: [...p.modes],
        description: p.description,
        enabled,
        state: enabled ? (st.state ?? 'idle') : 'disabled',
        healthy: enabled ? !['error', 'degraded', 'unavailable'].includes(st.state ?? 'idle') : true,
        ...st,
      }
    })
    const vpStats = voiceprints.listVoiceprints().stats
    const activeSnapshots = [...activeStreams.values()].map(formatActiveStreamSnapshot)
    return {
      started,
      activeStreams: activeSnapshots,
      livePartials: activeSnapshots.map((s) => s.livePartial).filter(Boolean),
      providers: providerSnapshots,
      arbiter: arbiter.status(),
      asrWorker: localAsr?.workerStatus?.() ?? { available: Boolean(localAsr?.isAvailable?.()), running: false },
      transcribing: transcribingState,
      refining: refiningState,
      audioQueue: store.taskQueueStats({ types: ['audio_transcribe'] }),
      refineQueue: store.taskQueueStats({ types: ['audio_refine'] }),
      voiceprints: vpStats,
      metrics: { ...metrics, fastTrackMaxBacklogMs: resolveFastTrackMaxBacklogMs() },
    }
  }

  async function setMuted(nextMuted, opts = {}) {
    return arbiter.setMuted(nextMuted, opts)
  }

  return {
    registerProvider,
    unregisterProvider,
    getProvider: (id) => providers.get(id) ?? null,
    listProviders: () => [...providers.values()],
    start,
    stop,
    refreshSettings,
    sync,
    status,
    recentHeard,
    liveContext,
    arbiter,
    setMuted,
    voiceprints,
    transcribeArchivedRecording,
    enqueueRecordingTranscription,
    refineArchivedRecording,
    enqueueRecordingRefine,
    enqueueBatchRefineRecent,
    runBatchRefineRecentParallel,
    kickAudioWorker,
    whenAudioIdle,
    kickRefineWorker,
    whenRefineIdle,
    findMatchingRecordingSource,
    handleStreamStart,
    handleStreamPcm,
    handleDirectTranscriptChunk,
    handleStreamStop,
    ingestArchivedRecording,
  }
}
