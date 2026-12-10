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
  HIDDEN_ROUTINE_DIR_NAME,
  basenameForDisplay,
  isPathInside,
  normalizePathForCompare,
} from './workbench-path-utils.js'
import { ANALYSIS_SESSION_META_KEY } from './workbench-session-llm.js'

const SESSION_PREFIX = 'session:'
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_CAPTURE_COALESCE_MS = 45_000
const DEFAULT_SETTLE_CHECK_MS = 60_000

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
  onEpisodeEnqueued = () => {},
  onCaptured = () => {},
  logger = console,
  now = () => Date.now(),
  captureCoalesceMs = DEFAULT_CAPTURE_COALESCE_MS,
  settleCheckMs = DEFAULT_SETTLE_CHECK_MS,
} = {}) {
  if (!store) throw new Error('createCapture 需要 store')

  const service = (name) => ctx?.get?.(name) ?? ctx?.[name] ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()

  let started = false
  let eventDispose = null
  let captureTimer = null
  let settleTimer = null
  let sessionPollTimer = null
  let controller = null
  const dirtySessions = new Set()
  const lastActivityBySession = new Map()
  const state = {
    started: false,
    sessions: { lastCaptureAt: null, discovered: 0, scoped: 0, capturedEvents: 0, filteredAssistant: 0, lastError: null },
    recordings: { lastCaptureAt: null, fetched: 0, archived: 0, lastError: null },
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

  function resolveAssistantWorkspace() {
    return normalizePathForCompare(defaultAssistantWorkspace, { resolveReal: true, logger })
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
    const analysis = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
    if (analysis?.sessionId) owned.add(String(analysis.sessionId))
    for (const rsid of store.listRoutineSessionIds?.() ?? []) {
      if (rsid) owned.add(String(rsid))
    }
    return owned
  }

  /**
   * 确定性会话采集门控（固定隐藏目录、专属主会话、后台分析会话与助理代办会话为不可关闭的系统硬不变量 + 白名单制）：
   *  1. 拒绝 subagent；
   *  2. 拒绝专属主会话、持久化后台分析会话与助理每日代办隔离会话（ownedSessionIds）；
   *  3. 永久拒绝固定隐藏目录（.assistant-workspace / .analysis-workspace / .routine-workspace 及其子目录）；
   *  4. 严格白名单制：仅采集落在用户勾选 workspacePaths 内的会话。
   */
  function isSessionEligibleForCapture(header, cfg = settingsNow()) {
    const id = String(header?.id ?? '')
    if (!id || header?.origin === 'subagent') return { ok: false, reason: 'subagent' }
    const analysisId = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)?.sessionId
    if (analysisId && String(analysisId) === id) return { ok: false, reason: 'analysis_session' }
    if (store.isRoutineSessionId?.(id)) return { ok: false, reason: 'routine_session' }
    if (ownedSessionIds().has(id)) return { ok: false, reason: 'bound_assistant_session' }
    const pathOpts = { resolveReal: true, logger }
    const cwd = normalizePathForCompare(header?.cwd, pathOpts)
    const assistantDir = resolveAssistantWorkspace()
    if (assistantDir && isPathInside(cwd, assistantDir, pathOpts)) {
      return { ok: false, reason: 'assistant_workspace' }
    }
    const analysisDir = resolveAnalysisWorkspace()
    if (analysisDir && isPathInside(cwd, analysisDir, pathOpts)) {
      return { ok: false, reason: 'analysis_workspace' }
    }
    if (cwd && (basenameForDisplay(cwd) === HIDDEN_ANALYSIS_DIR_NAME || cwd.includes(`/${HIDDEN_ANALYSIS_DIR_NAME}/`))) {
      return { ok: false, reason: 'analysis_workspace' }
    }
    const routineDir = resolveRoutineWorkspace()
    if (routineDir && isPathInside(cwd, routineDir, pathOpts)) {
      return { ok: false, reason: 'routine_workspace' }
    }
    if (cwd && (basenameForDisplay(cwd) === HIDDEN_ROUTINE_DIR_NAME || cwd.includes(`/${HIDDEN_ROUTINE_DIR_NAME}/`))) {
      return { ok: false, reason: 'routine_workspace' }
    }
    const workspaceList = (cfg.workspacePaths ?? [])
      .map((p) => normalizePathForCompare(p, pathOpts))
      .filter(Boolean)
    if (!workspaceList.length) return { ok: false, reason: 'no_workspace_configured' }
    const allowed = workspaceList.some((root) => isPathInside(cwd, root, pathOpts))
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

  async function captureSessionRecord(query, record, cfg, signal) {
    const header = record?.header ?? record
    const sessionId = String(header?.id ?? '')
    if (!sessionId) return { captured: 0, sourceId: null }
    const sourceId = `${SESSION_PREFIX}${sessionId}`
    const known = store.getSource(sourceId)
    const capturedSeq = Number(known?.capturedSeq ?? 0)
    const version = Number(known?.version ?? 1)

    let events = []
    if (typeof query.readSession === 'function') {
      const snap = await query.readSession(sessionId)
      const inherited = Number(snap?.inheritedEventCount ?? 0)
      const floorMs = capturedSeq > 0 ? -Infinity : now() - Number(cfg.historyDays ?? 7) * DAY_MS
      events = (snap?.events ?? []).filter((ev) => {
        const seq = Number(ev?.seq)
        if (!Number.isFinite(seq) || seq <= capturedSeq) return false
        if (inherited && seq <= inherited) return false
        if (capturedSeq === 0 && Number.isFinite(Number(ev.time)) && Number(ev.time) < floorMs) return false
        return true
      })
    }
    if (signal?.aborted || !events.length) return { captured: 0, sourceId }

    let title = known?.title ?? sessionId
    try {
      if (typeof query.readTitle === 'function') {
        const t = await query.readTitle(sessionId)
        if (t?.title || t?.value?.title) title = String(t.title ?? t.value.title)
      }
    } catch (err) { logger?.debug?.(`dsh-assistant: 读取会话标题失败: ${err?.message ?? err}`) }

    const seqs = events.map((e) => Number(e.seq)).filter(Number.isFinite)
    const maxSeq = seqs.length ? Math.max(...seqs) : capturedSeq
    const hasCompaction = events.some((e) => String(e.type ?? '').includes('compact'))
    const episodic = buildSessionEpisodicEvents({ sessionId, sourceId, version, events })

    store.appendEpisodicEvents({
      source: {
        id: sourceId,
        kind: 'session',
        title,
        version,
        occurredAt: iso(Number(header.createdAt) || now()),
        status: 'ready',
        capturedSeq: maxSeq,
        metadata: { sessionId, cwd: header.cwd ?? null, title },
      },
      events: episodic,
    })

    const latestEventMs = Math.max(...events.map((e) => Number(e.time) || 0), now())
    lastActivityBySession.set(sourceId, latestEventMs)
    state.sessions.capturedEvents += episodic.length
    onCaptured({ kind: 'session', sourceId, inserted: episodic.length })

    // 若发生 compaction，立即结算工作块
    if (hasCompaction) {
      settleSessionSource(sourceId, { force: true, reason: 'compaction' })
    }
    return { captured: episodic.length, sourceId }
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

  async function captureSessions({ sessionIds = null, settleNow = false } = {}) {
    const cfg = settingsNow()
    if (!cfg.sessionEnabled && !sessionIds) return { ok: true, skipped: 'disabled', captured: 0 }
    const query = service('sessionQuery')
    if (!query || typeof query.listSessions !== 'function') {
      return { ok: false, skipped: 'session_query_unavailable', captured: 0 }
    }
    const signal = controller?.signal
    try {
      const records = await query.listSessions()
      const filterSet = sessionIds ? new Set(sessionIds.map(String)) : null
      let filteredAssistant = 0
      const candidates = (records ?? []).filter((rec) => {
        const h = rec?.header ?? rec
        if (!h?.id) return false
        if (filterSet && !filterSet.has(String(h.id))) return false
        const verdict = isSessionEligibleForCapture(h, cfg)
        if (!verdict.ok) {
          if (verdict.reason === 'assistant_workspace' || verdict.reason === 'bound_assistant_session') filteredAssistant += 1
          return false
        }
        return true
      })
      state.sessions.discovered = (records ?? []).length
      state.sessions.scoped = candidates.length
      state.sessions.filteredAssistant = filteredAssistant
      let totalCaptured = 0
      for (const rec of candidates) {
        if (signal?.aborted) break
        const r = await captureSessionRecord(query, rec, cfg, signal)
        totalCaptured += r.captured
        if (settleNow && r.sourceId) settleSessionSource(r.sourceId, { force: true, reason: 'manual_sync' })
      }
      if (!settleNow) settleAllEligibleSessions({ force: false, reason: 'idle_settled' })
      state.sessions.lastCaptureAt = iso()
      state.sessions.lastError = null
      return { ok: true, captured: totalCaptured, scoped: candidates.length, filteredAssistant }
    } catch (error) {
      state.sessions.lastError = { code: error?.code ?? 'session_capture_failed', message: redactSecrets(error?.message ?? String(error)), at: iso() }
      return { ok: false, error: state.sessions.lastError }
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
    const sid = typeof session === 'string' ? session : session?.id ?? session?.header?.id
    if (sid && ownedSessionIds().has(String(sid))) return
    if (sid) dirtySessions.add(String(sid))
    if (captureTimer) return
    captureTimer = setTimeout(() => {
      captureTimer = null
      const batch = [...dirtySessions]
      dirtySessions.clear()
      void captureSessions({ sessionIds: batch.length ? batch : null, settleNow: false })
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
      if (started && settingsNow().sessionEnabled) void captureSessions({ settleNow: false })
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
    const bus = ctx?.root ?? ctx
    if (bus && typeof bus.on === 'function') {
      try {
        const d = bus.on('session/event', onSessionEvent)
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
    asrHealth: async (opts) => (typeof localAsr?.probeRemoteHealth === 'function' ? localAsr.probeRemoteHealth(opts) : { ok: false, reason: 'local_asr_only' }),
    asrWorkerStatus: () => localAsr?.workerStatus?.() ?? null,
    resetRemoteAsrCircuit: () => localAsr?.resetRemoteCircuit?.(),
    listAudioMcpTools: (opts) => (typeof localAsr?.listMcpTools === 'function' ? localAsr.listMcpTools(opts) : Promise.reject(new Error('远端 MCP 工具不可用'))),
    callAudioMcpTool: (name, args, opts) => (typeof localAsr?.callMcpTool === 'function' ? localAsr.callMcpTool(name, args, opts) : Promise.reject(new Error('远端 MCP 工具不可用'))),
    readAudioMcpResource: (uri, opts) => (typeof localAsr?.readMcpResource === 'function' ? localAsr.readMcpResource(uri, opts) : Promise.reject(new Error('远端 MCP 资源不可用'))),
    dstnSendEmailCode: (email) => (typeof localAsr?.dstnSendEmailCode === 'function' ? localAsr.dstnSendEmailCode(email) : Promise.reject(new Error('DSTN 不可用'))),
    dstnVerifyEmailCode: (opts) => (typeof localAsr?.dstnVerifyEmailCode === 'function' ? localAsr.dstnVerifyEmailCode(opts) : Promise.reject(new Error('DSTN 不可用'))),
    dstnPairMcp: (code, opts) => (typeof localAsr?.dstnPairMcp === 'function' ? localAsr.dstnPairMcp(code, opts) : Promise.reject(new Error('DSTN 不可用'))),
    dstnListDirectory: (opts) => (typeof localAsr?.dstnListDirectory === 'function' ? localAsr.dstnListDirectory(opts) : Promise.reject(new Error('DSTN 不可用'))),
    extractVoiceprintRemote: (opts) => (typeof localAsr?.extractVoiceprint === 'function' ? localAsr.extractVoiceprint(opts) : Promise.reject(new Error('远端声纹提取不可用'))),
    migrateVoiceprintsToRemote: (opts = {}) => audioHub.voiceprints.migrateProfilesToEngine({
      extractEmbedding: (inOpts) => {
        if (typeof localAsr?.extractVoiceprint !== 'function') throw new Error('远端 H20 声纹提取未配置')
        return localAsr.extractVoiceprint(inOpts)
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
