/**
 * workbench-capture —— 纯 L1 原始采集与经历切分器（零 LLM 依赖！）。
 *
 * 职责严格收敛：
 *  1. 实时捕获 DSH 会话原始事件（turn/end 防抖 30-60s + 轮询兜底）与钉钉 A1 录音（DWS + 音频归档），
 *     赋予五级 authority（user_direct / meeting_participant / external_system / assistant_statement），
 *     剥离工作台自身回执信封防自我循环，只增不改落入 L1 episodic_events + FTS5。
 *  2. 永远不直接调用模型！仅在满足真实「经历边界（Episode Boundary）」时通过 planPendingSpans()
 *     计算未覆盖差集，生成 Episode 并向 mem_tasks 入队：
 *     - 会议录音：transcriptComplete === true 立即切出 meeting Episode 入队（20-30s 实时体验）；
 *     - DSH 会话：静默 ≥ sessionIdleMinutes（默认 15 分钟）/ 会话压缩或关闭 / 预压缩增量达上限 /
 *       用户显式触发时，切出 work_session Episode；若经 condenseSessionEvents() 判定为空白/纯杂音，
 *       直接 0-LLM 记为 skipped_trivial。
 */

import { stat as fsStat } from 'node:fs/promises'
import { createDshSessionAdapter } from './adapters/dsh-session-adapter.js'
import { createRecordingAdapter } from './adapters/recording-adapter.js'
import { redactSecrets } from './workbench-dws.js'
import { createAudioIngestHub } from './workbench-audio-hub.js'
import { createDwsAudioProvider } from './workbench-audio-dws.js'
import { createA1BleAudioProvider } from './workbench-audio-a1.js'
import { createMacAudioProvider } from './workbench-audio-mac.js'
import { createPushAudioProvider } from './workbench-audio-push.js'
import {
  condenseSessionEvents,
  extractVisibleEventText,
  sha256Hex,
  stripWorkbenchMarkers,
} from './workbench-memory-rules.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
  basenameForDisplay,
  isCrossPlatformPathInside,
  isHiddenWorktreePath,
  isPathInside,
  normalizeAssistantAliasPaths,
  normalizePathForCompare,
} from './workbench-path-utils.js'
import { ANALYSIS_SESSION_META_KEY } from './workbench-session-llm.js'
import { readService, resolveEventBus } from './dsh-context.js'

const SESSION_PREFIX = 'session:'
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_CAPTURE_COALESCE_MS = 45_000
const DEFAULT_SETTLE_CHECK_MS = 60_000
const SESSION_WATERMARKS_META_KEY = 'session_capture_watermarks_v1'
const FILE_MTIME_SKEW_MARGIN_MS = 60_000
const LEGACY_CAPTURE_MARGIN_MS = 10_000

function parseTimeMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) && ms > 0 ? ms : null
  }
  return null
}

function foldTitleFromEvents(events) {
  if (!Array.isArray(events) || !events.length) return null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'session/title') continue
    const raw = ev?.data?.title ?? ev?.title
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
  }
  return null
}

function readCachedTitle(header, projectionCache, logger = null) {
  if (!projectionCache || !header?.id) return null
  try {
    const snap = projectionCache.cachedSnapshot?.(header, ['title'])
      ?? projectionCache.cachedPredecessorTitle?.(header)
    const raw = snap?.values?.title
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null
  } catch (err) {
    logger?.debug?.(`dsh-assistant: 读取投影缓存标题失败 (${header.id}): ${err?.message ?? err}`)
    return null
  }
}

async function statFileSafe(filePath) {
  if (!filePath || typeof filePath !== 'string') return null
  try {
    const st = await fsStat(filePath)
    return { mtimeMs: st.mtimeMs, sizeBytes: st.size }
  } catch (err) {
    if (err?.code === 'ENOENT') return { missing: true }
    return null
  }
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve))
}

function isDeterministicCorruptError(error) {
  const name = String(error?.name ?? '')
  const code = String(error?.code ?? '')
  return name === 'SessionFormatUnsupportedError'
    || name === 'SessionPersistenceCorruptionError'
    || code === 'SESSION_QUERY_CORRUPT_SESSION'
}

function isNotFoundSessionError(error) {
  const name = String(error?.name ?? '')
  const code = String(error?.code ?? '')
  return name === 'SessionPersistenceNotFoundError'
    || code === 'SESSION_QUERY_SESSION_NOT_FOUND'
    || code === 'ENOENT'
}

export function createCapture({
  ctx,
  store,
  dws,
  localAsr,
  archiveDir,
  defaultA1ConfigPath = '',
  a1HelperPath = '',
  a1SpawnImpl,
  macAudioHelperPath = '',
  macAudioSpawnImpl,
  enableNativeMacAudio = undefined,
  arbiterManagedA1 = undefined,
  arbiterOptions = {},
  extractPreviewClipImpl = null,
  audioProviders = [],
  defaultAssistantWorkspace = '',
  analysisWorkspaceDir = '',
  routineWorkspaceDir = '',
  worktreeBaseDir = '',
  onEpisodeEnqueued = () => {},
  onCaptured = () => {},
  logger = console,
  now = () => Date.now(),
  captureCoalesceMs = DEFAULT_CAPTURE_COALESCE_MS,
  settleCheckMs = DEFAULT_SETTLE_CHECK_MS,
} = {}) {
  if (!store) throw new Error('createCapture 需要 store')

  const service = (name) => readService(ctx, name) ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()

  let started = false
  let eventDispose = null
  let captureTimer = null
  let settleTimer = null
  let sessionPollTimer = null
  let controller = null
  let activeCapturePromise = null
  let watermarksLoaded = false
  let watermarksDirty = false
  const scanWatermarks = new Map()
  const dirtySessions = new Set()
  const lastActivityBySession = new Map()
  const state = {
    started: false,
    sessions: {
      lastCaptureAt: null,
      discovered: 0,
      scoped: 0,
      capturedEvents: 0,
      filteredAssistant: 0,
      readCount: 0,
      skippedUnchanged: 0,
      skippedOld: 0,
      failedCount: 0,
      lastError: null,
    },
    recordings: { lastCaptureAt: null, fetched: 0, archived: 0, lastError: null },
  }

  function ensureWatermarksLoaded() {
    if (watermarksLoaded) return
    watermarksLoaded = true
    const raw = store.getMeta?.(SESSION_WATERMARKS_META_KEY, null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [sid, entry] of Object.entries(raw)) {
      if (!sid || !entry || typeof entry !== 'object') continue
      scanWatermarks.set(sid, {
        persistenceIdentity: null,
        revision: typeof entry.rev === 'string' ? entry.rev : null,
        revPortable: Boolean(entry.rp),
        filePath: typeof entry.fp === 'string' ? entry.fp : null,
        fileMtimeMs: Number.isFinite(Number(entry.mt)) ? Number(entry.mt) : null,
        fileSizeBytes: Number.isFinite(Number(entry.sz)) ? Number(entry.sz) : null,
        updatedAtMs: Number.isFinite(Number(entry.ua)) ? Number(entry.ua) : null,
        liveSeq: null,
        capturedSeq: Number.isFinite(Number(entry.cs)) ? Number(entry.cs) : 0,
        floorMs: Number.isFinite(Number(entry.fm)) ? Number(entry.fm) : null,
      })
    }
  }

  function getWatermark(sessionId, known) {
    ensureWatermarksLoaded()
    const cached = scanWatermarks.get(sessionId)
    if (cached) return cached
    const md = known?.metadata
    if (!md || typeof md !== 'object') return null
    const hasFields = md.captureRevision || md.captureFilePath || md.captureFileMtimeMs != null || md.captureUpdatedAtMs != null
    if (!hasFields) return null
    return {
      persistenceIdentity: null,
      revision: typeof md.captureRevision === 'string' ? md.captureRevision : null,
      revPortable: Boolean(md.captureRevision),
      filePath: typeof md.captureFilePath === 'string' ? md.captureFilePath : null,
      fileMtimeMs: Number.isFinite(Number(md.captureFileMtimeMs)) ? Number(md.captureFileMtimeMs) : null,
      fileSizeBytes: Number.isFinite(Number(md.captureFileSizeBytes)) ? Number(md.captureFileSizeBytes) : null,
      updatedAtMs: Number.isFinite(Number(md.captureUpdatedAtMs)) ? Number(md.captureUpdatedAtMs) : null,
      liveSeq: null,
      capturedSeq: Number(known?.capturedSeq ?? 0),
      floorMs: null,
    }
  }

  function recordWatermark(sessionId, next) {
    if (!sessionId || !next) return
    ensureWatermarksLoaded()
    const prev = scanWatermarks.get(sessionId) ?? null
    const entry = {
      persistenceIdentity: next.persistenceIdentity ?? null,
      revision: typeof next.revision === 'string' ? next.revision : null,
      revPortable: Boolean(next.revPortable),
      filePath: typeof next.filePath === 'string' ? next.filePath : null,
      fileMtimeMs: Number.isFinite(Number(next.fileMtimeMs)) ? Number(next.fileMtimeMs) : null,
      fileSizeBytes: Number.isFinite(Number(next.fileSizeBytes)) ? Number(next.fileSizeBytes) : null,
      updatedAtMs: Number.isFinite(Number(next.updatedAtMs)) ? Number(next.updatedAtMs) : null,
      liveSeq: Number.isSafeInteger(next.liveSeq) ? next.liveSeq : null,
      capturedSeq: Number.isFinite(Number(next.capturedSeq)) ? Number(next.capturedSeq) : 0,
      floorMs: Number.isFinite(Number(next.floorMs)) ? Number(next.floorMs) : null,
    }
    const hasPersistedSignal = Boolean(
      (entry.revision && entry.revPortable)
      || entry.filePath
      || entry.fileMtimeMs !== null
      || entry.updatedAtMs !== null,
    )
    const hasAnySignal = hasPersistedSignal || entry.liveSeq !== null || entry.revision !== null
    if (!hasAnySignal) return
    scanWatermarks.set(sessionId, entry)
    if (!hasPersistedSignal) return
    const persistedChanged = !prev
      || (entry.revPortable ? entry.revision : null) !== (prev.revPortable ? prev.revision : null)
      || entry.filePath !== prev.filePath
      || (entry.fileMtimeMs !== null ? Math.trunc(entry.fileMtimeMs) : null) !== (prev.fileMtimeMs !== null ? Math.trunc(prev.fileMtimeMs) : null)
      || entry.fileSizeBytes !== prev.fileSizeBytes
      || entry.updatedAtMs !== prev.updatedAtMs
      || entry.capturedSeq !== prev.capturedSeq
      || (entry.capturedSeq === 0 && entry.floorMs !== prev.floorMs)
    if (persistedChanged) watermarksDirty = true
  }

  function flushWatermarks({ pruneToIds = null } = {}) {
    ensureWatermarksLoaded()
    if (pruneToIds instanceof Set) {
      for (const sid of scanWatermarks.keys()) {
        if (!pruneToIds.has(sid)) {
          scanWatermarks.delete(sid)
          watermarksDirty = true
        }
      }
    }
    if (!watermarksDirty || typeof store.setMeta !== 'function') return
    const out = {}
    for (const [sid, e] of scanWatermarks.entries()) {
      const compact = {}
      if (e.revision && e.revPortable) {
        compact.rev = e.revision
        compact.rp = 1
      }
      if (e.filePath) compact.fp = e.filePath
      if (e.fileMtimeMs !== null) compact.mt = Math.trunc(e.fileMtimeMs)
      if (e.fileSizeBytes !== null) compact.sz = e.fileSizeBytes
      if (e.updatedAtMs !== null) compact.ua = e.updatedAtMs
      if (!Object.keys(compact).length) continue
      compact.cs = e.capturedSeq
      if (e.capturedSeq === 0 && e.floorMs !== null) compact.fm = e.floorMs
      out[sid] = compact
    }
    try {
      store.setMeta(SESSION_WATERMARKS_META_KEY, out)
      watermarksDirty = false
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 持久化会话扫描水位失败: ${err?.message ?? err}`)
    }
  }

  function settingsNow() {
    return store.settings()
  }

  function sessionAdapter(cfg = settingsNow()) {
    return createDshSessionAdapter(cfg)
  }

  function recordingAdapter(cfg = settingsNow()) {
    return createRecordingAdapter(cfg)
  }

  function resolveDefaultAssistantWorkspace() {
    return normalizePathForCompare(defaultAssistantWorkspace, { resolveReal: true, logger })
  }

  function resolveAssistantWorkspace() {
    const custom = String(settingsNow()?.assistantWorkspacePath ?? '').trim()
    return normalizePathForCompare(custom || defaultAssistantWorkspace, { resolveReal: true, logger })
  }

  function resolveAnalysisWorkspace() {
    const metaCwd = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)?.cwd
    const raw = String(analysisWorkspaceDir || metaCwd || '').trim()
    return normalizePathForCompare(raw, { resolveReal: true, logger })
  }

  function resolveRoutineWorkspace() {
    return normalizePathForCompare(routineWorkspaceDir, { resolveReal: true, logger })
  }

  function ownedSessionIds() {
    const owned = new Set()
    const bind = store.binding?.()
    if (bind?.sessionId) owned.add(String(bind.sessionId))
    for (const item of store.listAssistantSessions?.() ?? []) {
      if (item?.sessionId) owned.add(String(item.sessionId))
    }
    const analysis = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
    if (analysis?.sessionId) owned.add(String(analysis.sessionId))
    for (const rsid of store.listRoutineSessionIds?.() ?? []) {
      if (rsid) owned.add(String(rsid))
    }
    return owned
  }

  function buildEligibilityContext(cfg = settingsNow()) {
    const pathOpts = { resolveReal: true, logger }
    const analysisIdRaw = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)?.sessionId
    const workspaceList = (cfg.workspacePaths ?? [])
      .map((p) => normalizePathForCompare(p, pathOpts))
      .filter(Boolean)
    return {
      analysisId: analysisIdRaw ? String(analysisIdRaw) : '',
      owned: ownedSessionIds(),
      assistantDir: resolveAssistantWorkspace(),
      defaultAssistantDir: resolveDefaultAssistantWorkspace(),
      aliasAssistantDirs: normalizeAssistantAliasPaths(cfg.assistantSessionAliasPaths),
      analysisDir: resolveAnalysisWorkspace(),
      routineDir: resolveRoutineWorkspace(),
      worktreeBaseDir: worktreeBaseDir ? normalizePathForCompare(worktreeBaseDir, pathOpts) : '',
      workspaceList,
      cwdCache: new Map(),
      pathOpts,
    }
  }

  /**
   * 确定性会话采集门控（固定隐藏目录、专属主会话、后台分析会话与助理代办会话为不可关闭的系统硬不变量 + 白名单制）：
   *  1. 拒绝 subagent；
   *  2. 拒绝专属主会话、持久化后台分析会话与助理每日代办隔离会话（ownedSessionIds）；
   *  3. 永久拒绝固定隐藏目录（.assistant-workspace / .analysis-workspace / .routine-workspace 及其子目录）；
   *  4. 严格白名单制：仅采集落在用户勾选 workspacePaths 内的会话。
   */
  function isSessionEligibleForCapture(header, cfg = settingsNow(), elCtx = null) {
    const id = String(header?.id ?? '')
    if (!id || header?.origin === 'subagent') return { ok: false, reason: 'subagent' }
    const analysisId = elCtx ? elCtx.analysisId : String(store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)?.sessionId ?? '')
    if (analysisId && analysisId === id) return { ok: false, reason: 'analysis_session' }
    if (store.isRoutineSessionId?.(id)) return { ok: false, reason: 'routine_session' }
    const owned = elCtx ? elCtx.owned : ownedSessionIds()
    if (owned.has(id)) return { ok: false, reason: 'bound_assistant_session' }
    const pathOpts = elCtx ? elCtx.pathOpts : { resolveReal: true, logger }
    const rawCwd = String(header?.cwd ?? '')
    let cwd
    if (elCtx) {
      if (elCtx.cwdCache.has(rawCwd)) {
        cwd = elCtx.cwdCache.get(rawCwd)
      } else {
        cwd = normalizePathForCompare(rawCwd, pathOpts)
        elCtx.cwdCache.set(rawCwd, cwd)
      }
    } else {
      cwd = normalizePathForCompare(rawCwd, pathOpts)
    }
    const compareOpts = { resolveReal: false }
    const assistantDir = elCtx ? elCtx.assistantDir : resolveAssistantWorkspace()
    if (assistantDir && isPathInside(cwd, assistantDir, compareOpts)) {
      return { ok: false, reason: 'assistant_workspace' }
    }
    const defaultAssistantDir = elCtx ? elCtx.defaultAssistantDir : resolveDefaultAssistantWorkspace()
    if (defaultAssistantDir && isPathInside(cwd, defaultAssistantDir, compareOpts)) {
      return { ok: false, reason: 'assistant_workspace' }
    }
    if (cwd && (basenameForDisplay(cwd) === HIDDEN_ASSISTANT_DIR_NAME || cwd.includes(`/${HIDDEN_ASSISTANT_DIR_NAME}/`))) {
      return { ok: false, reason: 'assistant_workspace' }
    }
    const aliasAssistantDirs = elCtx ? elCtx.aliasAssistantDirs : normalizeAssistantAliasPaths(cfg.assistantSessionAliasPaths)
    if (rawCwd && aliasAssistantDirs.some((alias) => isCrossPlatformPathInside(rawCwd, alias))) {
      return { ok: false, reason: 'assistant_workspace' }
    }
    const effectiveWorktreeBase = elCtx ? elCtx.worktreeBaseDir : worktreeBaseDir
    if (rawCwd && isHiddenWorktreePath(rawCwd, effectiveWorktreeBase)) {
      return { ok: false, reason: 'ticket_worktree' }
    }
    const analysisDir = elCtx ? elCtx.analysisDir : resolveAnalysisWorkspace()
    if (analysisDir && isPathInside(cwd, analysisDir, compareOpts)) {
      return { ok: false, reason: 'analysis_workspace' }
    }
    if (cwd && (basenameForDisplay(cwd) === HIDDEN_ANALYSIS_DIR_NAME || cwd.includes(`/${HIDDEN_ANALYSIS_DIR_NAME}/`))) {
      return { ok: false, reason: 'analysis_workspace' }
    }
    const routineDir = elCtx ? elCtx.routineDir : resolveRoutineWorkspace()
    if (routineDir && isPathInside(cwd, routineDir, compareOpts)) {
      return { ok: false, reason: 'routine_workspace' }
    }
    if (cwd && (basenameForDisplay(cwd) === HIDDEN_ROUTINE_DIR_NAME || cwd.includes(`/${HIDDEN_ROUTINE_DIR_NAME}/`))) {
      return { ok: false, reason: 'routine_workspace' }
    }
    const workspaceList = elCtx
      ? elCtx.workspaceList
      : (cfg.workspacePaths ?? []).map((p) => normalizePathForCompare(p, pathOpts)).filter(Boolean)
    if (!workspaceList.length) return { ok: false, reason: 'no_workspace_configured' }
    const allowed = workspaceList.some((root) => isPathInside(cwd, root, compareOpts))
    if (!allowed) return { ok: false, reason: 'outside_workspace' }
    return { ok: true, reason: 'allowed' }
  }

  /** 将单条会话原始事件列表转为 L1 episodic_events（剥离自身信封，保留用户真实问题）。 */
  function buildSessionEpisodicEvents({ sessionId, sourceId, version, events }) {
    const out = []
    for (const ev of events) {
      const visible = extractVisibleEventText(ev)
      if (!visible.text || !visible.authority) continue
      let content = visible.text
      if (visible.role === 'user') {
        const req = visible.rpcId ? store.getRequest?.(visible.rpcId) : null
        if (req && req.sessionId === sessionId && req.question) {
          content = req.question
        } else {
          content = stripWorkbenchMarkers(content)
        }
      } else if (visible.role === 'assistant') {
        content = stripWorkbenchMarkers(content)
      }
      if (!content.trim()) continue
      const seq = Number(ev.seq)
      out.push({
        eventId: `ev:session:${sessionId}:${Number.isFinite(seq) ? seq : sha256Hex(content, ev.time ?? 0).slice(0, 12)}`,
        sourceId,
        sourceVersion: version,
        sourceSeq: Number.isFinite(seq) ? seq : null,
        eventType: String(ev.type ?? 'message'),
        role: visible.role,
        authority: visible.authority,
        content,
        locator: { sessionId, fromSeq: Number.isFinite(seq) ? seq : null, toSeq: Number.isFinite(seq) ? seq : null },
        occurredAt: iso(Number(ev.time) || now()),
        excludeFromModel: Boolean(visible.excludeFromModel),
      })
    }
    return out
  }

  async function inspectSessionFreshness(record, { known, capturedSeq, floorMs, persistence, liveSession }) {
    const header = record?.header ?? record
    const sessionId = String(header?.id ?? '')
    const wm = getWatermark(sessionId, known)

    // 1) 活跃内存会话：O(1) 核对 live.seq，零磁盘 I/O、零解压
    if (liveSession && Number.isSafeInteger(liveSession.seq)) {
      const liveSeq = liveSession.seq
      const liveMeta = { isLive: true, liveSeq }
      if (liveSeq <= 0) {
        return { skip: true, reason: 'live_empty', category: 'unchanged', meta: liveMeta }
      }
      if (capturedSeq > 0 && (liveSeq - 1) <= capturedSeq) {
        return { skip: true, reason: 'live_unchanged_seq', category: 'unchanged', meta: liveMeta }
      }
      if (
        wm
        && wm.liveSeq === liveSeq
        && wm.capturedSeq === capturedSeq
        && (capturedSeq > 0 || (Number.isFinite(wm.floorMs) && wm.floorMs <= floorMs))
      ) {
        return { skip: true, reason: 'live_unchanged_scan', category: 'unchanged', meta: liveMeta }
      }
      return { skip: false, meta: liveMeta }
    }

    // 2) 冷持久化会话：零解压核对 revision / eventCount / 文件 stat(mtime, size) / updatedAt / historyDays
    let persistSnap = record?._persistenceSnap ?? null
    if (!persistSnap && persistence && typeof persistence.stat === 'function' && typeof persistence.list !== 'function') {
      try {
        persistSnap = await persistence.stat(sessionId)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 探测持久化会话元信息失败 (${sessionId}): ${redactSecrets(err?.message ?? String(err))}`)
        persistSnap = null
      }
    }
    const persistenceIdentity = persistence?.identity ?? null
    const revision = typeof persistSnap?.revision === 'string'
      ? persistSnap.revision
      : (typeof record?.revision === 'string' ? record.revision : null)
    const revPortable = Boolean(
      (persistSnap?.location?.kind === 'jsonl' && persistSnap?.formatStatus !== 'migration-required')
      || (persistSnap && !persistSnap.location && persistSnap.formatStatus === 'current' && typeof revision === 'string' && !revision.startsWith('pending:'))
      || (!persistSnap && typeof record?.revision === 'string'),
    )
    const eventCount = Number.isSafeInteger(persistSnap?.eventCount)
      ? persistSnap.eventCount
      : (Number.isSafeInteger(record?.eventCount) ? record.eventCount : null)
    const locationPath = typeof persistSnap?.location?.path === 'string'
      ? persistSnap.location.path
      : (typeof record?.location?.path === 'string' ? record.location.path : null)
    const explicitSizeBytes = persistSnap?.sizeBytes !== undefined && Number.isFinite(Number(persistSnap.sizeBytes))
      ? Number(persistSnap.sizeBytes)
      : (record?.sizeBytes !== undefined && Number.isFinite(Number(record.sizeBytes)) ? Number(record.sizeBytes) : null)
    const explicitMtimeMs = parseTimeMs(persistSnap?.mtimeMs ?? record?.mtimeMs)
    const explicitUpdatedAtMs = parseTimeMs(
      record?.updatedAt ?? header?.updatedAt ?? record?.lastActivityAt ?? header?.lastActivityAt,
    )

    const baseMeta = {
      isLive: false,
      persistenceIdentity,
      revision,
      revPortable,
      filePath: locationPath,
      fileMtimeMs: explicitMtimeMs,
      fileSizeBytes: explicitSizeBytes,
      updatedAtMs: explicitUpdatedAtMs,
    }

    if (eventCount !== null) {
      if (eventCount <= 0) {
        return { skip: true, reason: 'empty_session', category: 'unchanged', meta: baseMeta }
      }
      if (capturedSeq > 0 && (eventCount - 1) <= capturedSeq) {
        return { skip: true, reason: 'unchanged_event_count', category: 'unchanged', meta: baseMeta }
      }
    }

    // 2a) revision 精确命中（0 次 fs.stat，覆盖所有未变更的 v4 会话）
    if (revision && wm?.revision === revision) {
      const sameInstance = Boolean(persistenceIdentity && wm.persistenceIdentity === persistenceIdentity)
      const portableMatch = Boolean(revPortable && wm.revPortable)
      if (sameInstance || portableMatch) {
        if (capturedSeq > 0 && wm.capturedSeq >= capturedSeq) {
          return { skip: true, reason: 'unchanged_revision', category: 'unchanged', meta: baseMeta }
        }
        if (capturedSeq === 0 && Number.isFinite(wm.floorMs) && wm.floorMs <= floorMs) {
          return { skip: true, reason: 'unchanged_revision', category: 'unchanged', meta: baseMeta }
        }
      }
    }

    // 2b) 物理文件 stat（0 解压，覆盖历史 v0/v3 会话及重启后的首次核对，不受 historicalCorpusRevision 抖动影响）
    let fileMtimeMs = explicitMtimeMs
    let fileSizeBytes = explicitSizeBytes
    let fromOsStat = false
    if (locationPath && (fileMtimeMs === null || fileSizeBytes === null)) {
      const st = await statFileSafe(locationPath)
      if (st?.missing) {
        return { skip: true, reason: 'file_missing', category: 'unchanged', meta: baseMeta }
      }
      if (st) {
        fromOsStat = true
        if (explicitMtimeMs === null) {
          fileMtimeMs = st.mtimeMs
          fileSizeBytes = st.sizeBytes
        } else if (fileSizeBytes === null) {
          fileSizeBytes = st.sizeBytes
        }
      }
    }
    const meta = { ...baseMeta, fileMtimeMs, fileSizeBytes }

    if (fileMtimeMs !== null && wm && wm.fileMtimeMs !== null) {
      const samePath = !locationPath || !wm.filePath || wm.filePath === locationPath
      const sameMtime = Math.trunc(wm.fileMtimeMs) === Math.trunc(fileMtimeMs)
      const sameSize = (fileSizeBytes === null && wm.fileSizeBytes === null)
        ? true
        : (fileSizeBytes !== null && wm.fileSizeBytes !== null && wm.fileSizeBytes === fileSizeBytes)
      if (samePath && sameMtime && sameSize) {
        if (capturedSeq > 0 && wm.capturedSeq >= capturedSeq) {
          return { skip: true, reason: 'unchanged_file_stat', category: 'unchanged', meta }
        }
        if (capturedSeq === 0 && Number.isFinite(wm.floorMs) && wm.floorMs <= floorMs) {
          return { skip: true, reason: 'unchanged_file_stat', category: 'unchanged', meta }
        }
      }
    }

    // 2c) 无文件 stat 的后端/桩实现：若显式 updatedAt 未递增且已扫过，跳过（避免重复写水位）
    if (
      explicitUpdatedAtMs !== null
      && fileMtimeMs === null
      && wm
      && wm.updatedAtMs !== null
      && explicitUpdatedAtMs <= wm.updatedAtMs
    ) {
      if (capturedSeq > 0 && wm.capturedSeq >= capturedSeq) {
        return { skip: true, reason: 'unchanged_updated_at', category: 'unchanged', meta }
      }
      if (capturedSeq === 0 && Number.isFinite(wm.floorMs) && wm.floorMs <= floorMs) {
        return { skip: true, reason: 'unchanged_updated_at', category: 'unchanged', meta }
      }
    }

    // 2d) 权威活跃时间（文件 mtime 或显式 updatedAt）落在 historyDays 窗口之前 -> 直接跳过未采集冷会话
    const activityMs = fileMtimeMs ?? explicitUpdatedAtMs
    const skewMarginMs = fromOsStat ? FILE_MTIME_SKEW_MARGIN_MS : 0
    if (capturedSeq === 0 && activityMs !== null && activityMs < floorMs - skewMarginMs) {
      recordWatermark(sessionId, { ...meta, capturedSeq: 0, floorMs })
      return { skip: true, reason: 'older_than_history_window', category: 'old', meta }
    }

    // 2e) 兼容升级前已落库但尚无水位的老会话：文件最后修改早于上次采集时间（留足安全余量），直接记水位跳过
    if (capturedSeq > 0 && activityMs !== null && (!wm || (wm.fileMtimeMs === null && wm.updatedAtMs === null && !wm.revision))) {
      const knownUpdatedMs = parseTimeMs(known?.updatedAt)
      if (knownUpdatedMs !== null && activityMs < knownUpdatedMs - LEGACY_CAPTURE_MARGIN_MS) {
        recordWatermark(sessionId, { ...meta, capturedSeq, floorMs })
        return { skip: true, reason: 'older_than_last_capture', category: 'unchanged', meta }
      }
    }

    return { skip: false, meta }
  }

  async function readSessionDelta({ query, persistence, liveSession, liveSeq, sessionId, capturedSeq, signal }) {
    // 优先 1：活跃内存会话直接按 seq 增量切片（零磁盘 I/O、零 zstd 解压、零 structuredClone）
    if (liveSession && typeof liveSession.snapshotEvents === 'function' && Number.isSafeInteger(liveSeq)) {
      const inherited = Number(liveSession.inheritedEventCount ?? 0)
      const startOffset = Math.max(0, Math.min(Math.floor(capturedSeq), liveSeq))
      const rawEvents = liveSession.snapshotEvents(startOffset, liveSeq)
      return {
        inherited,
        rawEvents: Array.isArray(rawEvents) ? rawEvents : [],
        usedColdRead: false,
        usedPersistenceHandle: false,
        isLiveRead: true,
      }
    }

    // 优先 2：冷会话直连 sessionPersistence 读句柄（跳过 query.readSession 内部的 O(N) persistence.list + Session.create + 双重 structuredClone）
    if (persistence && typeof persistence.open === 'function') {
      const opts = signal ? { signal } : undefined
      let handle = null
      try {
        handle = await persistence.open(sessionId, 'read', opts)
      } catch (err) {
        if (isNotFoundSessionError(err)) {
          return { inherited: 0, rawEvents: [], usedColdRead: false, usedPersistenceHandle: true, isLiveRead: false, missing: true }
        }
        throw err
      }
      try {
        const inherited = Number(handle.inheritedEventCount ?? 0)
        const startOffset = Math.max(0, Math.floor(capturedSeq))
        const read = await handle.read(startOffset, undefined, opts)
        return {
          inherited,
          rawEvents: Array.isArray(read?.events) ? read.events : [],
          usedColdRead: true,
          usedPersistenceHandle: true,
          isLiveRead: false,
        }
      } finally {
        await handle.close().catch((err) => { logger?.debug?.(`dsh-assistant: 关闭会话只读句柄异常 (${sessionId}): ${redactSecrets(err?.message ?? String(err))}`) })
      }
    }

    // 兜底：无 persistence 句柄时退回 sessionQuery.readSession（兼容测试桩与精简宿主）
    if (query && typeof query.readSession === 'function') {
      const snap = await query.readSession(sessionId)
      return {
        inherited: Number(snap?.inheritedEventCount ?? 0),
        rawEvents: Array.isArray(snap?.events) ? snap.events : [],
        usedColdRead: true,
        usedPersistenceHandle: false,
        isLiveRead: false,
      }
    }

    return { inherited: 0, rawEvents: [], usedColdRead: false, usedPersistenceHandle: false, isLiveRead: false }
  }

  async function captureSessionRecord(query, record, cfg, signal, runtime = {}) {
    const header = record?.header ?? record
    const sessionId = String(header?.id ?? '')
    if (!sessionId) return { captured: 0, sourceId: null, hasSource: false, read: false, usedColdRead: false }
    const sourceId = `${SESSION_PREFIX}${sessionId}`
    const known = store.getSource(sourceId)
    const capturedSeq = Number(known?.capturedSeq ?? 0)
    const version = Number(known?.version ?? 1)
    const historyDays = Math.max(1, Number(cfg.historyDays ?? 7) || 7)
    const floorMs = now() - historyDays * DAY_MS

    const persistence = runtime.persistence ?? null
    const liveSessions = runtime.liveSessions ?? null
    const projectionCache = runtime.projectionCache ?? null
    const liveSession = record?._liveSession ?? liveSessions?.get?.(sessionId) ?? null

    const freshness = await inspectSessionFreshness(record, {
      known,
      capturedSeq,
      floorMs,
      persistence,
      liveSession,
    })
    if (freshness.skip) {
      return {
        captured: 0,
        sourceId,
        hasSource: Boolean(known),
        skipped: freshness.reason,
        skipCategory: freshness.category,
        read: false,
        usedColdRead: false,
      }
    }
    if (signal?.aborted) {
      return { captured: 0, sourceId, hasSource: Boolean(known), read: false, usedColdRead: false }
    }

    let delta
    try {
      delta = await readSessionDelta({
        query,
        persistence,
        liveSession,
        liveSeq: freshness.meta?.liveSeq,
        sessionId,
        capturedSeq,
        signal,
      })
    } catch (err) {
      if (!signal?.aborted && !freshness.meta?.isLive && isDeterministicCorruptError(err)) {
        recordWatermark(sessionId, { ...freshness.meta, capturedSeq, floorMs })
      }
      throw err
    }

    if (signal?.aborted) {
      return { captured: 0, sourceId, hasSource: Boolean(known), read: true, usedColdRead: delta.usedColdRead }
    }

    const inherited = Number(delta.inherited ?? 0)
    const eventFloorMs = capturedSeq > 0 ? -Infinity : floorMs
    const events = delta.rawEvents.filter((ev) => {
      const seq = Number(ev?.seq)
      if (!Number.isFinite(seq) || seq <= capturedSeq) return false
      if (inherited && seq <= inherited) return false
      if (capturedSeq === 0 && Number.isFinite(Number(ev.time)) && Number(ev.time) < eventFloorMs) return false
      return true
    })

    if (!events.length) {
      recordWatermark(sessionId, { ...freshness.meta, capturedSeq, floorMs })
      return { captured: 0, sourceId, hasSource: Boolean(known), read: !delta.missing, usedColdRead: delta.usedColdRead }
    }

    let title = foldTitleFromEvents(delta.rawEvents)
      || readCachedTitle(header, projectionCache, logger)
      || (known?.title && known.title !== sessionId ? known.title : null)
      || sessionId
    // 仅在活跃会话或非 persistence 直读（测试桩）时才调 query.readTitle，避免冷会话触发 query.readTitle 内部全库 persistence.list()
    if ((delta.isLiveRead || !delta.usedPersistenceHandle) && typeof query?.readTitle === 'function') {
      try {
        const t = await query.readTitle(sessionId)
        if (t?.title || t?.value?.title) title = String(t.title ?? t.value.title)
      } catch (err) { logger?.debug?.(`dsh-assistant: 读取会话标题失败: ${err?.message ?? err}`) }
    }

    const seqs = events.map((e) => Number(e.seq)).filter(Number.isFinite)
    const maxSeq = seqs.length ? Math.max(...seqs) : capturedSeq
    const hasCompaction = events.some((e) => String(e.type ?? '').includes('compact'))
    const episodic = buildSessionEpisodicEvents({ sessionId, sourceId, version, events })
    const wmMeta = freshness.meta ?? {}

    store.appendEpisodicEvents({
      source: {
        id: sourceId,
        kind: 'session',
        title,
        version,
        occurredAt: iso(Number(header.createdAt) || now()),
        status: 'ready',
        capturedSeq: maxSeq,
        metadata: {
          sessionId,
          cwd: header.cwd ?? null,
          title,
          ...(wmMeta.revision && wmMeta.revPortable ? { captureRevision: wmMeta.revision } : {}),
          ...(wmMeta.filePath ? { captureFilePath: wmMeta.filePath } : {}),
          ...(wmMeta.fileMtimeMs !== null && wmMeta.fileMtimeMs !== undefined ? { captureFileMtimeMs: Math.trunc(wmMeta.fileMtimeMs) } : {}),
          ...(wmMeta.fileSizeBytes !== null && wmMeta.fileSizeBytes !== undefined ? { captureFileSizeBytes: wmMeta.fileSizeBytes } : {}),
          ...(wmMeta.updatedAtMs !== null && wmMeta.updatedAtMs !== undefined ? { captureUpdatedAtMs: wmMeta.updatedAtMs } : {}),
        },
      },
      events: episodic,
    })

    recordWatermark(sessionId, { ...wmMeta, capturedSeq: maxSeq, floorMs })

    const latestEventMs = Math.max(...events.map((e) => Number(e.time) || 0), now())
    lastActivityBySession.set(sourceId, latestEventMs)
    state.sessions.capturedEvents += episodic.length
    onCaptured({ kind: 'session', sourceId, inserted: episodic.length })

    // 若发生 compaction，立即结算工作块
    if (hasCompaction) {
      settleSessionSource(sourceId, { force: true, reason: 'compaction' })
    }
    return { captured: episodic.length, sourceId, hasSource: true, read: true, usedColdRead: delta.usedColdRead }
  }

  /** 按工作块边界结算某个会话来源：静默超时 / 压缩 / 增量上限 / 显式触发。 */
  function settleSessionSource(sourceId, { force = false, reason = 'idle_settled' } = {}) {
    const source = store.getSource(sourceId)
    if (!source || source.kind !== 'session') return []
    const cfg = settingsNow()
    const policy = sessionAdapter(cfg).boundaryPolicy
    const spans = store.planPendingSpans(sourceId, source.version)
    if (!spans.length) return []

    const idleMs = policy.idleMinutes * 60_000
    const maxDeltaChars = policy.maxDeltaChars
    const maxSpanMs = 4 * 60 * 60 * 1000
    const created = []

    const hasPriorDigested = store.listEpisodes({ sourceId, status: 'digested', limit: 1 }).length > 0

    for (const span of spans) {
      const condensed = condenseSessionEvents(span.events, { allowAssistantOnly: hasPriorDigested })
      const times = span.events.map((e) => Date.parse(e.occurredAt ?? '')).filter(Number.isFinite)
      const firstMs = times.length ? Math.min(...times) : now()
      const lastMs = Math.max(times.length ? Math.max(...times) : 0, lastActivityBySession.get(sourceId) ?? 0)
      const quietMs = lastMs > 0 ? now() - lastMs : idleMs
      const durationMs = times.length >= 2 ? (Math.max(...times) - firstMs) : 0

      const shouldSettle = force
        || quietMs >= idleMs
        || condensed.stats.totalKeptChars >= maxDeltaChars
        || durationMs >= maxSpanMs
      if (!shouldSettle) continue

      // 自动 compaction 常在用户刚发出新问题、AI 尚未回复的半截轮次触发；
      // 若待结算片段仅含未获回复的新提问（assistantChars === 0）且尚未静默超时，
      // 暂缓本次切分，等本轮回复完成或静默后再成对整理，避免把半截提问误判为「尚未答复的待办/开放问题」。
      if (
        reason === 'compaction'
        && !condensed.trivial
        && condensed.stats.userChars > 0
        && condensed.stats.assistantChars === 0
        && quietMs < idleMs
      ) {
        continue
      }

      const episodeKind = condensed.trivial ? 'routine_chat' : 'work_session'
      const status = condensed.trivial ? 'skipped_trivial' : 'settled'
      const res = store.createEpisode({
        sourceId,
        sourceVersion: source.version,
        fromSeq: span.fromSeq,
        toSeq: span.toSeq,
        episodeKind,
        status,
        title: source.title,
        summary: condensed.trivial ? '常规简短交互或纯工具过程，无新增事情变更' : null,
        eventIds: span.events.map((e) => e.eventId),
        startedAt: times.length ? iso(firstMs) : iso(),
        endedAt: times.length ? iso(Math.max(...times)) : iso(),
        metadata: { settleReason: reason, condenseStats: condensed.stats },
        enqueueDigest: !condensed.trivial,
      })
      if (res.created) {
        created.push(res.episode)
        if (!condensed.trivial) onEpisodeEnqueued(res.episode)
      }
    }
    return created
  }

  function settleAllEligibleSessions({ force = false, reason = 'idle_settled' } = {}) {
    const out = []
    for (const source of store.listSources()) {
      if (source.kind !== 'session') continue
      out.push(...settleSessionSource(source.id, { force, reason }))
    }
    return out
  }

  async function resolveSessionRecords({ query, persistence, liveSessions, sessionIds, signal }) {
    const opts = signal ? { signal } : undefined

    // 1) 定向会话采集（如 turn/end 事件防抖）：优先 O(1) 直查 liveSessions / persistence.stat，避免扫全盘 3,000+ 会话目录
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      const requested = [...new Set(sessionIds.map(String).filter(Boolean))]
      const resolved = []
      const unresolved = []
      const hasDirectLookup = Boolean(
        (liveSessions && typeof liveSessions.get === 'function')
        || (persistence && typeof persistence.stat === 'function'),
      )
      if (hasDirectLookup) {
        for (const sid of requested) {
          if (signal?.aborted) break
          const live = liveSessions?.get?.(sid) ?? null
          if (live && (live.header?.id || live.id)) {
            resolved.push({
              header: live.header ?? { id: live.id, cwd: live.cwd, createdAt: live.createdAt },
              live: true,
              persisted: false,
              formatStatus: 'current',
              _liveSession: live,
            })
            continue
          }
          if (persistence && typeof persistence.stat === 'function') {
            try {
              const snap = await persistence.stat(sid, opts)
              if (snap?.header?.id) {
                resolved.push({
                  header: snap.header,
                  live: false,
                  persisted: true,
                  ...(snap.formatStatus ? { formatStatus: snap.formatStatus } : {}),
                  _persistenceSnap: snap,
                })
                continue
              }
            } catch (err) {
              if (signal?.aborted) throw err
              logger?.debug?.(`dsh-assistant: stat 会话 ${sid} 失败: ${redactSecrets(err?.message ?? String(err))}`)
            }
          }
          unresolved.push(sid)
        }
      } else {
        unresolved.push(...requested)
      }

      // 若同时拥有 liveSessions 与 persistence.stat，未命中说明会话确实不存在，无需全盘 listSessions
      const canFallbackList = unresolved.length > 0
        && !(liveSessions && typeof liveSessions.get === 'function' && persistence && typeof persistence.stat === 'function')
        && typeof query?.listSessions === 'function'
      if (canFallbackList && !signal?.aborted) {
        const missingSet = new Set(unresolved)
        const all = await query.listSessions(signal)
        for (const rec of all ?? []) {
          const h = rec?.header ?? rec
          if (!h?.id || !missingSet.has(String(h.id))) continue
          const live = liveSessions?.get?.(String(h.id)) ?? null
          resolved.push(live ? { ...rec, live: true, _liveSession: live } : rec)
        }
      }
      return { records: resolved, fullCorpus: false }
    }

    // 2) 全量轮询 / 手动同步：若 persistence.list + liveSessions.list 均可用，单次合并构造完整视图（避免重复扫盘并直取 revision/location/sizeBytes）
    if (typeof persistence?.list === 'function' && typeof liveSessions?.list === 'function') {
      const persistedSnaps = await persistence.list(opts)
      const byId = new Map()
      for (const snap of persistedSnaps ?? []) {
        const id = String(snap?.header?.id ?? '')
        if (!id) continue
        byId.set(id, {
          header: snap.header,
          live: false,
          persisted: true,
          ...(snap.formatStatus ? { formatStatus: snap.formatStatus } : {}),
          _persistenceSnap: snap,
        })
      }
      for (const live of liveSessions.list() ?? []) {
        const id = String(live?.header?.id ?? live?.id ?? '')
        if (!id) continue
        const existing = byId.get(id)
        byId.set(id, {
          header: live.header ?? existing?.header ?? { id, cwd: live.cwd, createdAt: live.createdAt },
          live: true,
          persisted: Boolean(existing),
          formatStatus: 'current',
          _liveSession: live,
          ...(existing?._persistenceSnap ? { _persistenceSnap: existing._persistenceSnap } : {}),
        })
      }
      return { records: [...byId.values()], fullCorpus: true }
    }

    // 3) 兼容兜底（测试桩或未挂 persistence/sessions）：走 query.listSessions 并按需补充元信息
    const records = (await query.listSessions(signal)) ?? []
    let snapById = null
    if (typeof persistence?.list === 'function') {
      try {
        const snaps = await persistence.list(opts)
        snapById = new Map()
        for (const s of snaps ?? []) {
          const id = String(s?.header?.id ?? '')
          if (id) snapById.set(id, s)
        }
      } catch (err) {
        if (signal?.aborted) throw err
        logger?.debug?.(`dsh-assistant: 补充 persistence.list 元数据失败: ${redactSecrets(err?.message ?? String(err))}`)
      }
    }
    const enriched = records.map((rec) => {
      const id = String((rec?.header ?? rec)?.id ?? '')
      if (!id) return rec
      const live = liveSessions?.get?.(id) ?? null
      const snap = snapById?.get(id) ?? null
      if (!live && !snap) return rec
      return {
        ...rec,
        ...(live ? { live: true, _liveSession: live } : {}),
        ...(snap ? { _persistenceSnap: snap } : {}),
      }
    })
    return { records: enriched, fullCorpus: true }
  }

  async function runCaptureSessions({ sessionIds = null, settleNow = false } = {}) {
    const cfg = settingsNow()
    if (!cfg.sessionEnabled && !sessionIds) return { ok: true, skipped: 'disabled', captured: 0 }
    const query = service('sessionQuery')
    const persistence = service('sessionPersistence')
    const liveSessions = service('sessions')
    const projectionCache = service('sessionProjectionCache')
    const canList = Boolean(
      (query && typeof query.listSessions === 'function')
      || (persistence && typeof persistence.list === 'function' && liveSessions && typeof liveSessions.list === 'function'),
    )
    if (!canList) {
      return { ok: false, skipped: 'session_query_unavailable', captured: 0 }
    }
    const signal = controller?.signal
    try {
      const { records, fullCorpus } = await resolveSessionRecords({
        query,
        persistence,
        liveSessions,
        sessionIds,
        signal,
      })
      const filterSet = Array.isArray(sessionIds) && sessionIds.length ? new Set(sessionIds.map(String)) : null
      const elCtx = buildEligibilityContext(cfg)
      const allDiscoveredIds = fullCorpus ? new Set() : null
      let filteredAssistant = 0
      const candidates = []
      for (const rec of records ?? []) {
        const h = rec?.header ?? rec
        if (!h?.id) continue
        const sid = String(h.id)
        if (allDiscoveredIds) allDiscoveredIds.add(sid)
        if (filterSet && !filterSet.has(sid)) continue
        const verdict = isSessionEligibleForCapture(h, cfg, elCtx)
        if (!verdict.ok) {
          if (verdict.reason === 'assistant_workspace' || verdict.reason === 'bound_assistant_session') filteredAssistant += 1
          continue
        }
        candidates.push(rec)
      }

      // 优先处理活跃会话与最近更新会话，确保中途取消时最新工作优先落库
      candidates.sort((a, b) => {
        const liveDiff = Number(Boolean(b?._liveSession || b?.live)) - Number(Boolean(a?._liveSession || a?.live))
        if (liveDiff !== 0) return liveDiff
        const timeA = parseTimeMs(a?.updatedAt ?? a?.mtimeMs ?? a?.header?.updatedAt ?? a?.header?.createdAt) ?? 0
        const timeB = parseTimeMs(b?.updatedAt ?? b?.mtimeMs ?? b?.header?.updatedAt ?? b?.header?.createdAt) ?? 0
        return timeB - timeA
      })

      state.sessions.discovered = (records ?? []).length
      state.sessions.scoped = candidates.length
      state.sessions.filteredAssistant = filteredAssistant

      let totalCaptured = 0
      let readCount = 0
      let skippedUnchanged = 0
      let skippedOld = 0
      let failedCount = 0
      const runtime = { persistence, liveSessions, projectionCache }

      for (const rec of candidates) {
        if (signal?.aborted) break
        try {
          const r = await captureSessionRecord(query, rec, cfg, signal, runtime)
          totalCaptured += r.captured
          if (r.read) readCount += 1
          else if (r.skipCategory === 'old') skippedOld += 1
          else if (r.skipped) skippedUnchanged += 1
          if (settleNow && r.sourceId && (r.captured > 0 || r.hasSource)) {
            settleSessionSource(r.sourceId, { force: true, reason: 'manual_sync' })
          }
          // 每次真正发生冷文件解压后让出一次事件循环，便于 V8/zlib 及时回收原生缓冲并避免阻塞宿主
          if (r.usedColdRead && !signal?.aborted) {
            await yieldToEventLoop()
          }
        } catch (err) {
          if (signal?.aborted) break
          failedCount += 1
          const sid = String((rec?.header ?? rec)?.id ?? '')
          logger?.debug?.(`dsh-assistant: 采集会话 ${sid} 跳过: ${redactSecrets(err?.message ?? String(err))}`)
        }
      }

      flushWatermarks({ pruneToIds: fullCorpus && !signal?.aborted ? allDiscoveredIds : null })

      if (!settleNow) settleAllEligibleSessions({ force: false, reason: 'idle_settled' })
      state.sessions.readCount = readCount
      state.sessions.skippedUnchanged = skippedUnchanged
      state.sessions.skippedOld = skippedOld
      state.sessions.failedCount = failedCount
      state.sessions.lastCaptureAt = iso()
      state.sessions.lastError = null
      return {
        ok: true,
        captured: totalCaptured,
        scoped: candidates.length,
        filteredAssistant,
        read: readCount,
        skippedUnchanged,
        skippedOld,
        failed: failedCount,
      }
    } catch (error) {
      state.sessions.lastError = { code: error?.code ?? 'session_capture_failed', message: redactSecrets(error?.message ?? String(error)), at: iso() }
      return { ok: false, error: state.sessions.lastError }
    }
  }

  async function captureSessions({ sessionIds = null, settleNow = false, poll = false } = {}) {
    if (poll && activeCapturePromise) {
      return { ok: true, skipped: 'in_flight', captured: 0 }
    }
    const prev = activeCapturePromise
    const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => runCaptureSessions({ sessionIds, settleNow }))
    activeCapturePromise = run
    try {
      return await run
    } finally {
      if (activeCapturePromise === run) activeCapturePromise = null
    }
  }

  // ── L0 统一多源听觉接入中枢（AudioIngestHub 统一托管音频归档、声纹、ASR 队列、双耳仲裁与场景切段） ──
  const effectiveNativeMacAudio = enableNativeMacAudio !== undefined
    ? Boolean(enableNativeMacAudio)
    : Boolean(macAudioHelperPath || macAudioSpawnImpl)
  const effectiveArbiterManagedA1 = arbiterManagedA1 !== undefined
    ? Boolean(arbiterManagedA1)
    : effectiveNativeMacAudio

  const audioHub = createAudioIngestHub({
    store,
    localAsr,
    archiveDir,
    extractPreviewClipImpl,
    arbiterOptions,
    onCaptured,
    onEpisodeEnqueued,
    logger,
    now,
  })
  const a1Provider = createA1BleAudioProvider({
    helperPath: a1HelperPath,
    defaultConfigPath: defaultA1ConfigPath,
    arbiterManaged: effectiveArbiterManagedA1,
    ...(a1SpawnImpl ? { spawnImpl: a1SpawnImpl } : {}),
    logger,
    now,
  })
  const macAudioProvider = createMacAudioProvider({
    helperPath: macAudioHelperPath,
    enableNativeCapture: effectiveNativeMacAudio,
    ...(macAudioSpawnImpl ? { spawnImpl: macAudioSpawnImpl } : {}),
    logger,
    now,
  })
  const dwsProvider = createDwsAudioProvider({ dws, logger, now })
  const pushProvider = createPushAudioProvider({ logger, now })
  audioHub.registerProvider(a1Provider)
  audioHub.registerProvider(macAudioProvider)
  audioHub.registerProvider(dwsProvider)
  audioHub.registerProvider(pushProvider)
  for (const extra of (Array.isArray(audioProviders) ? audioProviders : [])) {
    if (extra) audioHub.registerProvider(extra)
  }

  /**
   * 捕获多源录音（统一委派 AudioIngestHub 并行/按源调度）：
   * - 支持指定 `providerId`（`a1-ble` / `dingtalk-dws` / 自定义 Provider）或 `'all'`；
   * - 全部录音共享跨源确定性去重、音频归档、本地 MLX ASR 队列与 L1/L2 消化管线。
   */
  async function captureRecordings({ skipAsr = false, inlineAsr = false, limit, providerId = null, sinceDays, fullSync = false, date, taskUuid } = {}) {
    const signal = controller?.signal
    const res = await audioHub.sync({
      providerId,
      limit,
      skipAsr,
      inlineAsr,
      sinceDays,
      fullSync: Boolean(fullSync),
      date,
      taskUuid,
      ...(signal ? { signal } : {}),
    })
    const providerResults = Object.values(res.providers ?? {})
    const allSkippedDisabled = providerResults.length > 0 && providerResults.every((r) => r?.skipped === 'disabled' || r?.skipped === 'no_active_devices')
    if (allSkippedDisabled && !settingsNow().recordingEnabled && !providerId) {
      return { ok: true, skipped: 'disabled', fetched: 0, archived: 0, queuedForAsr: 0, transcribed: 0, providers: res.providers }
    }
    if (res.ok) {
      state.recordings.fetched += Number(res.fetched ?? 0)
      state.recordings.archived += Number(res.archived ?? 0)
      state.recordings.lastCaptureAt = iso()
      state.recordings.lastError = null
    } else if (res.error) {
      state.recordings.lastError = { code: res.error.code ?? 'recording_capture_failed', message: redactSecrets(res.error.message ?? String(res.error)), at: iso() }
    }
    return res
  }

  /** 事件总线监听：只做 L1 轻量采集防抖，绝不触发 LLM。 */
  function onSessionEvent(session, event) {
    if (!started) return
    const type = typeof event === 'string' ? event : event?.type
    if (type !== 'turn/end' && !String(type ?? '').includes('compact')) return
    if (session && typeof session === 'object' && (session.header?.origin === 'subagent' || session.origin === 'subagent')) return
    const sid = typeof session === 'string' ? session : session?.id ?? session?.header?.id
    if (!sid) return
    if (ownedSessionIds().has(String(sid))) return
    dirtySessions.add(String(sid))
    if (captureTimer) return
    captureTimer = setTimeout(() => {
      captureTimer = null
      const batch = [...dirtySessions]
      dirtySessions.clear()
      if (!batch.length) return
      void captureSessions({ sessionIds: batch, settleNow: false })
    }, captureCoalesceMs)
    captureTimer.unref?.()
  }

  function scheduleTimers() {
    clearTimers()
    const cfg = settingsNow()
    settleTimer = setInterval(() => {
      if (!started) return
      settleAllEligibleSessions({ force: false, reason: 'idle_settled' })
    }, settleCheckMs)
    settleTimer.unref?.()

    const sesMin = sessionAdapter(cfg).boundaryPolicy.pollIntervalMinutes
    sessionPollTimer = setInterval(() => {
      if (started && settingsNow().sessionEnabled) void captureSessions({ settleNow: false, poll: true })
    }, sesMin * 60_000)
    sessionPollTimer.unref?.()
  }

  function clearTimers() {
    if (captureTimer) { clearTimeout(captureTimer); captureTimer = null }
    if (settleTimer) { clearInterval(settleTimer); settleTimer = null }
    if (sessionPollTimer) { clearInterval(sessionPollTimer); sessionPollTimer = null }
  }

  async function start() {
    if (started) return
    started = true
    state.started = true
    controller = new AbortController()
    const bus = resolveEventBus(ctx)
    if (bus && typeof bus.on === 'function') {
      try {
        const d = bus.on('session/event', onSessionEvent, { global: true })
        eventDispose = typeof d === 'function' ? d : null
      } catch (err) { logger?.debug?.(`dsh-assistant: 订阅 session/event 失败: ${err?.message ?? err}`) }
    }
    scheduleTimers()
    await audioHub.start()
  }

  async function stop() {
    started = false
    state.started = false
    clearTimers()
    try { eventDispose?.() } catch (err) { logger?.debug?.(`dsh-assistant: 取消事件订阅失败: ${err?.message ?? err}`) }
    eventDispose = null
    controller?.abort()
    await audioHub.stop().catch((err) => { logger?.debug?.(`dsh-assistant: 停止听觉中枢异常: ${err?.message ?? err}`) })
    await localAsr?.stop?.().catch((err) => { logger?.debug?.(`dsh-assistant: 停止常驻本地 ASR 异常: ${err?.message ?? err}`) })
    controller = null
  }

  async function sync(target = 'all', { settleNow = true, providerId = null, sinceDays, date, taskUuid } = {}) {
    const out = {}
    if (target === 'all' || target === 'sessions') out.sessions = await captureSessions({ settleNow })
    if (target === 'all' || target === 'recordings') out.recordings = await captureRecordings({ providerId, sinceDays, date, taskUuid })
    return out
  }

  function status() {
    const hubSt = audioHub.status()
    return {
      started: state.started,
      assistantWorkspacePath: resolveAssistantWorkspace(),
      sessions: { ...state.sessions },
      recordings: {
        ...state.recordings,
        transcribed: hubSt.metrics?.transcribedCount ?? 0,
        refined: hubSt.metrics?.slowRefineCompleted ?? 0,
        transcribing: hubSt.transcribing ?? null,
        refining: hubSt.refining ?? null,
        audioQueue: hubSt.audioQueue ?? store.taskQueueStats({ types: ['audio_transcribe'] }),
        refineQueue: hubSt.refineQueue ?? store.taskQueueStats({ types: ['audio_refine'] }),
      },
      audio: hubSt,
    }
  }

  return {
    start,
    stop,
    sync,
    adapters: () => ({
      session: sessionAdapter(),
      recording: recordingAdapter(),
    }),
    refreshSettings: () => {
      if (started) scheduleTimers()
      void audioHub.refreshSettings(settingsNow())
    },
    isSessionEligibleForCapture,
    ownedSessionIds,
    resolveAssistantWorkspace,
    resolveAnalysisWorkspace,
    resolveRoutineWorkspace,
    captureSessions,
    captureRecordings,
    transcribeArchivedRecording: (taskUuid, opts) => audioHub.transcribeArchivedRecording(taskUuid, opts),
    enqueueRecordingTranscription: (taskUuid, opts) => audioHub.enqueueRecordingTranscription(taskUuid, opts),
    refineArchivedRecording: (taskUuid, opts) => audioHub.refineArchivedRecording(taskUuid, opts),
    enqueueRecordingRefine: (taskUuid, opts) => audioHub.enqueueRecordingRefine(taskUuid, opts),
    enqueueBatchRefineRecent: (opts) => audioHub.enqueueBatchRefineRecent(opts),
    runBatchRefineRecentParallel: (opts) => audioHub.runBatchRefineRecentParallel(opts),
    asrHealth: async (opts) => (typeof localAsr?.probeRemoteHealth === 'function' ? localAsr.probeRemoteHealth(opts) : { ok: false, reason: 'local_asr_only' }),
    probeSpeechHealth: async (opts) => (typeof localAsr?.probeSpeechHealth === 'function' ? localAsr.probeSpeechHealth(opts) : { ok: false, providers: {} }),
    speechStatus: () => localAsr?.speechStatus?.() ?? null,
    meshPoolStatus: (opts) => (typeof localAsr?.meshPoolStatus === 'function'
      ? localAsr.meshPoolStatus(opts)
      : Promise.resolve({ hostSupported: false, ok: false, reason: 'unsupported', eligibleNodes: [], allNodes: [] })),
    registerSpeechProvider: (spec) => localAsr?.registerSpeechProvider?.(spec),
    asrWorkerStatus: () => localAsr?.workerStatus?.() ?? null,
    resetRemoteAsrCircuit: () => localAsr?.resetRemoteCircuit?.(),
    listAudioMcpTools: (opts) => (typeof localAsr?.listMcpTools === 'function' ? localAsr.listMcpTools(opts) : Promise.reject(new Error('远端 MCP 工具不可用'))),
    callAudioMcpTool: (name, args, opts) => (typeof localAsr?.callMcpTool === 'function' ? localAsr.callMcpTool(name, args, opts) : Promise.reject(new Error('远端 MCP 工具不可用'))),
    readAudioMcpResource: (uri, opts) => (typeof localAsr?.readMcpResource === 'function' ? localAsr.readMcpResource(uri, opts) : Promise.reject(new Error('远端 MCP 资源不可用'))),
    dstnSendEmailCode: (email) => (typeof localAsr?.dstnSendEmailCode === 'function' ? localAsr.dstnSendEmailCode(email) : Promise.reject(new Error('DSTN 不可用'))),
    dstnVerifyEmailCode: (opts) => (typeof localAsr?.dstnVerifyEmailCode === 'function' ? localAsr.dstnVerifyEmailCode(opts) : Promise.reject(new Error('DSTN 不可用'))),
    dstnPairMcp: (code, opts) => (typeof localAsr?.dstnPairMcp === 'function' ? localAsr.dstnPairMcp(code, opts) : Promise.reject(new Error('DSTN 不可用'))),
    dstnListDirectory: (opts) => (typeof localAsr?.dstnListDirectory === 'function' ? localAsr.dstnListDirectory(opts) : Promise.reject(new Error('DSTN 不可用'))),
    dshListMcpServices: (opts) => (typeof localAsr?.dshListMcpServices === 'function' ? localAsr.dshListMcpServices(opts) : Promise.reject(new Error('宿主 DeepShare MCP 不可用'))),
    dshConnectMcpService: (opts) => (typeof localAsr?.dshConnectMcpService === 'function' ? localAsr.dshConnectMcpService(opts) : Promise.reject(new Error('宿主 DeepShare MCP 不可用'))),
    dshPairMcpService: (code) => (typeof localAsr?.dshPairMcpService === 'function' ? localAsr.dshPairMcpService(code) : Promise.reject(new Error('宿主 DeepShare MCP 不可用'))),
    extractVoiceprintRemote: (opts) => (typeof localAsr?.extractVoiceprint === 'function' ? localAsr.extractVoiceprint(opts) : Promise.reject(new Error('远端声纹提取不可用'))),
    migrateVoiceprintsToRemote: (opts = {}) => audioHub.voiceprints.migrateProfilesToEngine({
      extractEmbedding: (inOpts) => {
        if (typeof localAsr?.extractVoiceprint !== 'function') throw new Error('声纹提取执行路线未配置')
        return localAsr.extractVoiceprint({
          ...inOpts,
          ...(opts.providerId ? { providerId: opts.providerId } : {}),
          ...(opts.route ? { route: opts.route } : {}),
          preferBatch: true,
        })
      },
      ...opts,
    }),
    cleanupVoiceprintFragments: (opts = {}) => audioHub.voiceprints.cleanupFragmentedPending(opts),
    kickAudioWorker: () => audioHub.kickAudioWorker(),
    whenAudioIdle: () => audioHub.whenAudioIdle(),
    kickRefineWorker: () => audioHub.kickRefineWorker(),
    whenRefineIdle: () => audioHub.whenRefineIdle(),
    settleSessionSource,
    settleAllEligibleSessions,
    audioHub,
    arbiter: audioHub.arbiter,
    setAudioMuted: (muted, opts) => audioHub.setMuted(muted, opts),
    voiceprints: audioHub.voiceprints,
    pushAudio: pushProvider,
    audioStatus: () => audioHub.status(),
    recentHeard: (opts) => audioHub.recentHeard(opts),
    liveContext: (opts) => audioHub.liveContext(opts),
    registerAudioProvider: (provider) => audioHub.registerProvider(provider),
    status,
  }
}
