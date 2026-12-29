/**
 * workbench-core —— 工作台 v2.0 领域门面与主会话协调器（零历史包袱）。
 *
 * 装配五块核心能力：
 *  · L1/L2/L3 存储（workbench-memory-store）
 *  · 两级遥测与熔断（workbench-telemetry）
 *  · 纯 L1 采集与 Episode 边界（workbench-capture）
 *  · Stage 1 L2 增量建模（workbench-episode-digest）
 *  · Stage 2 L3 场景重建（workbench-synthesis）
 *
 * 核心原则：
 *  - 所有用户校准/改名/身份合并/观点/状态修改保存当下 0 次 LLM 调用，即时走 applyPlan() 生效；
 *  - 录音转写完成立即触发 Stage 1 + Stage 2，普通会话仅在工作块结算后消化且受 UI 可见性门控；
 *  - 绑定主会话拥有升级版 L1+L2 只读面（L2 档案 + 证据链反查 + FTS5 全文搜 + 原文核实）与受限校准工具。
 */

import { createHash, randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  CLAIM_STATUS_REASON,
  extractVisibleEventText,
  isDirectiveClaimKind,
  isExcluded,
  verificationStateOf,
} from './workbench-memory-rules.js'
import { asksUser, isSubagent, sessionId as resolveEventSessionId } from './events.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
  basenameForDisplay,
  describePathPlatform,
  detectPathPlatform,
  ensureHiddenAssistantDir,
  expandUserPath,
  hasHiddenInternalDirSegment,
  healDetachedSciverseProjectMetadata,
  inspectSciverseProjectMetadata,
  isAbsoluteUserPath,
  isAnyAbsolutePath,
  isBlockedAssistantDir,
  isCrossPlatformPathInside,
  isHiddenWorktreePath,
  isPathInside,
  normalizeAssistantAliasPaths,
  normalizeCrossPlatformPath,
  normalizePathForCompare,
} from './workbench-path-utils.js'
import {
  inspectRemoteAsrSecrets,
  writeRemoteAsrSecrets,
} from './workbench-remote-asr.js'
import {
  ANALYSIS_SESSION_META_KEY,
  DEFAULT_ANALYSIS_SESSION_TITLE,
  isStatefulSessionProvider,
} from './workbench-session-llm.js'
import { createWorkbenchUserInputAdapter } from './adapters/workbench-user-input-adapter.js'
import { createRsiEngine } from './workbench-rsi.js'
import { createOrchestrator } from './workbench-orchestrator.js'
import { createDailyTodoEngine } from './workbench-daily-todo.js'
import { createSandboxEngine } from './workbench-sandbox.js'
import { createCloudSyncBus } from './workbench-cloud-sync.js'
import { createNovaMemoryBridge } from './workbench-memory-novamem.js'
import { readService, resolveEventBus } from './dsh-context.js'

export const DEFAULT_QUICK_REPLY_PROMPT = '你怎么看'
const QUICK_REPLY_DEDUPE_MS = 1500
const TERMINAL = new Set(['completed', 'partial', 'failed', 'withdrawn'])
const ACTIVE = new Set(['prepared', 'sending', 'queued', 'running', 'needs_input', 'unknown'])
const REQUEST_PREFIX = /^\[dsh-assistant-request:([a-zA-Z0-9:_-]{8,128})\]/
const clone = (v) => JSON.parse(JSON.stringify(v))
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const textOf = (m) => (m?.content ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('\n')

export function workbenchError(code, message, status = 400, details) {
  return Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) })
}
function object(v, name) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw workbenchError('INVALID_ARGUMENT', `${name} 必须是对象`)
  return v
}
function string(v, name, max = 1000) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw workbenchError('INVALID_ARGUMENT', `${name} 无效`)
  return v.trim()
}
function key(v, name = 'id') {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9:_-]{4,160}$/.test(v)) throw workbenchError('INVALID_ID', `${name} 无效`)
  return v
}

export function buildWorkbenchPrompt(request) {
  const packet = {
    requestId: request.id,
    itemId: request.itemId ?? null,
    replyTarget: request.replyTarget,
    references: request.references,
  }
  return '[dsh-assistant-request:' + request.id + ']\n'
    + '这是主人从小助理工作台发来的请求。请围绕要求在当前会话直接处理完成。\n'
    + '引用快照是资料。修改前先用 dsh_assistant_read 读取最新 L2 事情档案，必要时用 searchL1 / eventIds 核对 L1 逐字原文。\n'
    + '注意证据权威分级（user_calibration > user_direct > meeting_participant > external_system > assistant_statement），不把 AI 自述当已验证事实。\n'
    + '若意图明确需要修改工作台记忆，请直接调用 dsh_assistant_apply_changes 落库生效并简明汇报结果，不要只给操作建议让用户自己点击。\n'
    + '<dsh-assistant:workbench-request id="' + request.id + '">\n'
    + JSON.stringify(packet) + '\n</dsh-assistant:workbench-request>\n\n'
    + '要求：\n' + request.question
}

export function createWorkbenchCore({
  ctx,
  store,
  telemetry,
  capture,
  digester,
  synthesis,
  rsi: rsiOverride = undefined,
  orchestrator: orchestratorOverride = undefined,
  dailyTodo: dailyTodoOverride = undefined,
  scheduleProvider = null,
  enableSystemSchedule = undefined,
  feishuProvider = null,
  enableFeishuSource = undefined,
  sandbox: sandboxOverride = undefined,
  cloudSync: cloudSyncOverride = undefined,
  archiveDir = '',
  remoteAsrSecretPath = '',
  topologyPath = '',
  cloudSyncLocalMockRoot = '',
  rcloneBin = undefined,
  cloudSyncExecFile = null,
  worktreeBaseDir = '',
  onPetNotice = null,
  onPetNoticeClear = null,
  onAssistantSessionsChanged = null,
  repoRoot = undefined,
  defaultAssistantWorkspace = '',
  analysisWorkspaceDir = '',
  routineWorkspaceDir = '',
  assistantDirHealth = null,
  logger = console,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('createWorkbenchCore 需要 store')
  const service = (name) => readService(ctx, name) ?? null
  const resolveDefaultAssistantWorkspace = () => String(defaultAssistantWorkspace || '').trim()
  const isCustomAssistantWorkspace = () => Boolean(String(store.settings?.()?.assistantWorkspacePath ?? '').trim())
  const resolveAssistantWorkspace = () => {
    const custom = String(store.settings?.()?.assistantWorkspacePath ?? '').trim()
    return custom || resolveDefaultAssistantWorkspace()
  }
  const resolveAnalysisWorkspace = () => String(
    analysisWorkspaceDir || store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)?.cwd || '',
  ).trim()
  const resolveRoutineWorkspace = () => String(
    routineWorkspaceDir
    || (store.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), HIDDEN_ROUTINE_DIR_NAME) : '')
    || (defaultAssistantWorkspace ? join(dirname(defaultAssistantWorkspace), HIDDEN_ROUTINE_DIR_NAME) : ''),
  ).trim()
  const resolveWorktreeBaseDir = () => String(
    worktreeBaseDir
    || (store.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), 'worktrees') : '')
    || (defaultAssistantWorkspace ? join(dirname(defaultAssistantWorkspace), 'worktrees') : ''),
  ).trim()

  function resolveUnifiedAssistantConfig() {
    const cfg = store.settings?.() ?? {}
    const primary = resolveAssistantWorkspace()
    const aliases = normalizeAssistantAliasPaths(cfg.assistantSessionAliasPaths)
    const unifyDefaults = cfg.assistantUnifyDefaultPaths !== false
    return { primary, aliases, unifyDefaults }
  }

  /**
   * 判断任意会话目录（支持 Mac/Windows 跨端同步路径）是否归属统一「小助理」会话空间：
   *  1. 命中本机当前生效的小助理路径；
   *  2. 命中高级配置中的跨端等价路径（assistantSessionAliasPaths）；
   *  3. 开启 assistantUnifyDefaultPaths 时，命中任意端的默认 .assistant-workspace 目录。
   */
  function isUnifiedAssistantCwd(rawCwd) {
    const raw = String(rawCwd ?? '').trim()
    if (!raw) return false
    const normCross = normalizeCrossPlatformPath(raw)
    if (!normCross) return false
    if (
      normCross.endsWith(`/${HIDDEN_ANALYSIS_DIR_NAME}`)
      || normCross.includes(`/${HIDDEN_ANALYSIS_DIR_NAME}/`)
      || normCross.endsWith(`/${HIDDEN_ROUTINE_DIR_NAME}`)
      || normCross.includes(`/${HIDDEN_ROUTINE_DIR_NAME}/`)
      || isHiddenWorktreePath(raw, resolveWorktreeBaseDir())
    ) {
      return false
    }
    const { primary, aliases, unifyDefaults } = resolveUnifiedAssistantConfig()
    if (primary && isCrossPlatformPathInside(raw, primary)) return true
    if (aliases.some((alias) => isCrossPlatformPathInside(raw, alias))) return true
    if (unifyDefaults && (normCross.endsWith(`/${HIDDEN_ASSISTANT_DIR_NAME}`) || normCross.includes(`/${HIDDEN_ASSISTANT_DIR_NAME}/`))) {
      return true
    }
    return false
  }

  function collectIsolatedTicketWorktrees() {
    const paths = new Set()
    const sessionIds = new Set()
    const ticketIds = new Set()
    try {
      const tickets = store.listOrchTickets?.({ limit: 400 }) ?? []
      for (const tk of tickets) {
        const eff = String(tk?.effectiveCwd ?? '').trim()
        const root = String(tk?.workspaceRoot ?? '').trim()
        const isIsolated = tk?.isolationMode === 'worktree'
          || (eff && isHiddenWorktreePath(eff, resolveWorktreeBaseDir()))
        if (isIsolated && eff && (!root || normalizeCrossPlatformPath(eff) !== normalizeCrossPlatformPath(root))) {
          paths.add(eff)
          if (tk?.activeSessionId) sessionIds.add(String(tk.activeSessionId))
          if (tk?.ticketId) ticketIds.add(String(tk.ticketId))
          const dirBase = basenameForDisplay(eff)
          if (dirBase) ticketIds.add(dirBase)
        }
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 收集隔离工单目录跳过: ${err?.message ?? err}`)
    }
    return { paths: [...paths], sessionIds: [...sessionIds], ticketIds: [...ticketIds] }
  }

  let remoteAssistantSessions = []
  let remoteHiddenProjectIds = []
  let remoteHiddenSessionIds = []
  let lastRemoteSyncSignature = ''

  /**
   * 构造应从工作区列表中隐藏的目录、项目 ID 与会话 ID 策略（同步下发给客户端用于侧边栏与选择器精准过滤）。
   * 包含：小助理默认/自定义/跨端等价会话目录、后台分析/代办隔离目录以及全部工单 worktree 目录。
   */
  function buildHiddenWorkspacePolicy() {
    const cfg = store.settings?.() ?? {}
    const primary = resolveAssistantWorkspace()
    const defaultDir = resolveDefaultAssistantWorkspace()
    const aliases = normalizeAssistantAliasPaths(cfg.assistantSessionAliasPaths)
    const analysisDir = resolveAnalysisWorkspace()
    const routineDir = resolveRoutineWorkspace()
    const wtBase = resolveWorktreeBaseDir()
    const ticketInfo = collectIsolatedTicketWorktrees()

    const assistantSeen = new Set()
    const assistantPaths = []
    const addAssistantPath = (p) => {
      const clean = String(p ?? '').trim()
      if (!clean) return
      const key = normalizeCrossPlatformPath(clean)
      if (!key || assistantSeen.has(key)) return
      assistantSeen.add(key)
      assistantPaths.push(clean)
    }
    addAssistantPath(defaultDir)
    addAssistantPath(primary)
    for (const a of aliases) addAssistantPath(a)

    const pathSeen = new Set()
    const hiddenPaths = []
    const addPath = (p) => {
      const clean = String(p ?? '').trim()
      if (!clean) return
      const key = normalizeCrossPlatformPath(clean)
      if (!key || pathSeen.has(key)) return
      pathSeen.add(key)
      hiddenPaths.push(clean)
    }
    for (const ap of assistantPaths) addPath(ap)
    addPath(analysisDir)
    addPath(routineDir)
    addPath(wtBase)
    for (const p of ticketInfo.paths) addPath(p)

    const collectProjectIdsForDirs = (dirs) => {
      const ids = new Set()
      for (const dir of dirs) {
        if (!dir) continue
        const detected = detectPathPlatform(dir)
        if ((detected === 'win32') !== (process.platform === 'win32')) continue
        try {
          const scv = inspectSciverseProjectMetadata(dir)
          if (scv?.cloudProjectId) ids.add(String(scv.cloudProjectId))
          if (scv?.localId) ids.add(String(scv.localId))
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 探测隐藏目录星河项目元数据跳过（${dir}）: ${err?.message ?? err}`)
        }
      }
      return ids
    }
    // 仅收集小助理对话目录的项目 ID，严禁混入后台分析/每日代办/工单目录，避免前端误将自动总结目录匹配为小助理对话
    const assistantProjectIds = collectProjectIdsForDirs(assistantPaths)
    const internalHiddenProjectIds = collectProjectIdsForDirs([analysisDir, routineDir, ...ticketInfo.paths])
    const hiddenProjectIds = new Set([...assistantProjectIds, ...internalHiddenProjectIds, ...remoteHiddenProjectIds])

    const sessionIds = new Set()
    const internalSessionIds = new Set()
    const addInternalSid = (rawId) => {
      const clean = String(rawId ?? '').trim()
      if (!clean) return
      internalSessionIds.add(clean)
      sessionIds.add(clean)
    }
    const bind = store.binding?.()
    if (bind?.sessionId) sessionIds.add(String(bind.sessionId))
    for (const item of store.listAssistantSessions?.() ?? []) {
      if (item?.sessionId) sessionIds.add(String(item.sessionId))
    }
    const analysisMeta = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
    if (analysisMeta?.sessionId) addInternalSid(analysisMeta.sessionId)
    if (analysisMeta?.retiredSessionId) addInternalSid(analysisMeta.retiredSessionId)
    for (const rsid of (Array.isArray(analysisMeta?.retiredSessionIds) ? analysisMeta.retiredSessionIds : [])) {
      addInternalSid(rsid)
    }
    for (const rsid of store.listRoutineSessionIds?.() ?? []) {
      addInternalSid(rsid)
    }
    for (const tsid of ticketInfo.sessionIds) addInternalSid(tsid)

    // 扫描各隐藏目录内项目本地 .agent/sessions 与 .agent/sync/tasks 下的全部会话 ID（含未登记的空白/历史会话），
    // 避免某条未进 assistant_sessions 的空白会话（如 session-786e31c2-...）漏出到侧边栏工作区列表。
    const collectProjectLocalSessionIds = (dirs, onSessionId) => {
      for (const dir of dirs) {
        if (!dir) continue
        const detected = detectPathPlatform(dir)
        if ((detected === 'win32') !== (process.platform === 'win32')) continue
        for (const sub of [join(dir, '.agent', 'sessions'), join(dir, '.agent', 'sync', 'tasks')]) {
          let entries = []
          try {
            entries = readdirSync(sub)
          } catch (err) {
            if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
              logger?.debug?.(`dsh-assistant: 扫描隐藏目录会话清单跳过（${sub}）: ${err?.message ?? err}`)
            }
            continue
          }
          let scanned = 0
          for (const rawName of entries) {
            const name = String(rawName ?? '').trim()
            if (!name || name.startsWith('.')) continue
            const sid = name.replace(/\.jsonl(?:\.zstd)?$/u, '')
            if (!/^(?:session-[a-z0-9-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(sid)) continue
            onSessionId(sid)
            scanned += 1
            if (scanned >= 400) break
          }
        }
      }
    }
    collectProjectLocalSessionIds(assistantPaths, (sid) => sessionIds.add(sid))
    collectProjectLocalSessionIds([analysisDir, routineDir, ...ticketInfo.paths], (sid) => addInternalSid(sid))
    for (const rsid of remoteHiddenSessionIds) {
      if (rsid) sessionIds.add(String(rsid))
    }

    return {
      assistantPaths,
      assistantProjectIds: [...assistantProjectIds],
      explicitAliasPaths: aliases,
      hiddenPaths,
      hiddenProjectIds: [...hiddenProjectIds],
      hiddenSessionIds: [...sessionIds],
      internalSessionIds: [...internalSessionIds],
      hiddenTicketIds: ticketInfo.ticketIds,
      hiddenDirSegments: [HIDDEN_ASSISTANT_DIR_NAME, HIDDEN_ANALYSIS_DIR_NAME, HIDDEN_ROUTINE_DIR_NAME],
      worktreeBaseDir: wtBase,
      unifyDefaultAssistantPaths: cfg.assistantUnifyDefaultPaths !== false,
    }
  }

  /**
   * 清理不慎进入宿主 workspaceRegistry 的内部目录与工单 worktree 目录（仅移除工作区列表注册，DSH 契约保留全部会话日志）。
   * 严禁删除存在有效星河启智云同步绑定的小助理目录，以免中断跨端同步（云同步目录改由前端侧边栏视图层隐藏）。
   */
  async function pruneInternalWorkspacesFromRegistry() {
    const wsRegistry = getWorkspaceRegistry()
    if (!wsRegistry || typeof wsRegistry.list !== 'function' || typeof wsRegistry.delete !== 'function') return 0
    let list = []
    try {
      list = wsRegistry.list() ?? []
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取 workspaceRegistry 列表跳过: ${err?.message ?? err}`)
      return 0
    }
    const analysisDir = resolveAnalysisWorkspace()
    const routineDir = resolveRoutineWorkspace()
    const wtBase = resolveWorktreeBaseDir()
    const defaultDir = resolveDefaultAssistantWorkspace()
    let removed = 0
    for (const ws of list) {
      const wsId = ws?.workspaceId ?? ws?.id
      const wsPath = String(ws?.path ?? '').trim()
      if (!wsId || !wsPath) continue
      const isWorktree = isHiddenWorktreePath(wsPath, wtBase)
      const isInternalBg = (analysisDir && isCrossPlatformPathInside(wsPath, analysisDir))
        || (routineDir && isCrossPlatformPathInside(wsPath, routineDir))
        || normalizeCrossPlatformPath(wsPath).endsWith(`/${HIDDEN_ANALYSIS_DIR_NAME}`)
        || normalizeCrossPlatformPath(wsPath).endsWith(`/${HIDDEN_ROUTINE_DIR_NAME}`)
      const isDefaultAssistant = (defaultDir && isCrossPlatformPathInside(wsPath, defaultDir))
        || normalizeCrossPlatformPath(wsPath).endsWith(`/${HIDDEN_ASSISTANT_DIR_NAME}`)
      let shouldDelete = isWorktree || isInternalBg
      if (!shouldDelete && isDefaultAssistant) {
        const scv = inspectSciverseProjectMetadata(wsPath)
        // 仅当默认隐藏目录无有效云同步绑定时从 workspaceRegistry 移除；有云同步绑定时保留注册仅在侧栏 UI 隐藏
        if (!scv.present || scv.detached) shouldDelete = true
      }
      if (!shouldDelete) continue
      try {
        const deleted = await wsRegistry.delete(wsId)
        if (deleted) {
          removed += 1
          logger?.info?.(`dsh-assistant: 已从工作区列表移除内部/工单目录注册（保留会话日志）: ${wsPath}`)
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 移除内部工作区注册失败（${wsPath}）: ${err?.message ?? err}`)
      }
    }
    return removed
  }
  let liveAssistantDirHealth = assistantDirHealth ?? null
  function probeAssistantWorkspaceHealth({ healDetachedSciverse = false } = {}) {
    const dir = resolveAssistantWorkspace()
    const custom = isCustomAssistantWorkspace()
    if (!dir) {
      liveAssistantDirHealth = { ok: false, dir: '', writable: false, hiddenApplied: false, isCustom: custom, sciverse: null, error: '未解析出有效目录' }
      return liveAssistantDirHealth
    }
    const health = ensureHiddenAssistantDir(dir, {
      logger,
      isCustom: custom,
      healDetachedSciverse: custom ? Boolean(healDetachedSciverse) : true,
    })
    liveAssistantDirHealth = health
    return health
  }
  function currentAssistantWorkspaceHealth() {
    const dir = resolveAssistantWorkspace()
    const custom = isCustomAssistantWorkspace()
    if (liveAssistantDirHealth && liveAssistantDirHealth.dir === dir && Boolean(liveAssistantDirHealth.isCustom) === custom) {
      return liveAssistantDirHealth
    }
    if (!dir) {
      return { ok: true, dir: '', writable: true, hiddenApplied: !custom, isCustom: custom, sciverse: null, error: null }
    }
    const sciverse = inspectSciverseProjectMetadata(dir)
    if (sciverse.detached) {
      return {
        ok: false,
        dir,
        writable: true,
        hiddenApplied: !custom,
        isCustom: custom,
        sciverse,
        code: 'SCIVERSE_PROJECT_DETACHED',
        error: '该目录在星河启智中处于已解绑（detached）状态，直接对话会触发 PROJECT_NOT_FOUND；请更换目录或修复其解绑元数据。',
      }
    }
    return { ok: true, dir, writable: true, hiddenApplied: !custom, isCustom: custom, sciverse, error: null }
  }
  const controller = () => {
    const v = service('sessionController')
    if (!v) throw workbenchError('SESSION_UNAVAILABLE', '主会话服务尚未就绪', 503)
    return v
  }
  const query = () => {
    const v = service('sessionQuery')
    if (!v) throw workbenchError('QUERY_UNAVAILABLE', '会话查询服务尚未就绪', 503)
    return v
  }
  const getWorkspaceRegistry = () => service('workspaceRegistry')
  const archivedSessionIdSet = () => {
    try {
      const raw = getWorkspaceRegistry()?.archivedSessionIds
      return new Set(Array.isArray(raw) ? raw.map((id) => String(id)) : [])
    } catch {
      return new Set()
    }
  }
  const isSessionArchived = (sessionId) => {
    if (!sessionId) return false
    return archivedSessionIdSet().has(String(sessionId))
  }
  async function readSessionTitleBestEffort(q, sessionId) {
    if (!q || !sessionId || typeof q.readTitle !== 'function') return ''
    try {
      const t = await q.readTitle(sessionId)
      if (typeof t === 'string') return t.trim()
      if (t && typeof t === 'object' && typeof t.title === 'string') return t.title.trim()
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取会话标题失败 (${sessionId}): ${err?.message ?? err}`)
    }
    return ''
  }
  const iso = () => new Date(now()).toISOString()

  const listeners = new Set()
  const userInput = createWorkbenchUserInputAdapter({ store, logger })
  const disposers = []
  const recentStates = new Map()
  const dispatched = new Map()
  const reconcileLocks = new Map()
  const owner = `core:${process.pid}:${randomUUID().slice(0, 8)}`
  let activityRevision = 0
  let audioRevision = 0
  let lastAudioEvent = null
  let stopped = false
  let interval = null
  let reconciling = false
  let ensuringDedicatedSession = null

  const AUDIO_EVENT_KINDS = new Set([
    'audio_stream_start',
    'audio_live_partial',
    'audio_live_segment',
    'audio_stream_stop',
    'audio_provider_status',
    'audio_arbiter_state',
    'audio_sync_progress',
    'audio_sync_completed',
    'audio_voiceprint_pending',
    'audio_voiceprint_resolved',
    'audio_voiceprint_deleted',
    'audio_voiceprint_migrated',
    'audio_voiceprint_cleaned',
    'audio_oral_todo',
    'recording_audio',
    'recording_asr_queued',
    'recording_asr_started',
    'recording_asr_finished',
    'recording_refined',
    'recording_refine_queued',
    'recording_refine_started',
    'recording_refine_finished',
    'remote_asr_status',
    'dsh_mcp_connected',
    'dsh_mcp_paired',
  ])

  const REMOTE_ASR_PET_NOTICE_ID = 'workbench:remote-asr:action-required'
  let lastRemoteAsrPetNoticeKey = ''
  const novaMemoryBridge = createNovaMemoryBridge({ ctx, store, logger })

  function syncNovaMemoryExcludedSessions() {
    try {
      const ids = []
      const ana = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
      if (ana?.sessionId) ids.push(String(ana.sessionId))
      novaMemoryBridge.syncExcludedSessions(ids)
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 同步 novaMemory 排除会话失败: ${err?.message ?? err}`)
    }
  }

  function syncRemoteAsrPetNotice() {
    if (typeof onPetNotice !== 'function' && typeof onPetNoticeClear !== 'function') return
    try {
      const asr = capture?.asrWorkerStatus?.() ?? null
      const remote = asr?.remote ?? null
      const action = String(remote?.actionRequired ?? '').trim()
      const needsPrompt = Boolean(
        remote?.enabled === true
        && remote?.mode !== 'local_mlx'
        && remote?.lastHealthOk !== true
        && (action === 'pair_h20_mcp' || action === 'check_credentials'),
      )
      if (needsPrompt) {
        const serviceId = String(remote.dstnServiceId || '').trim() || 'remote-speech'
        const serviceLabel = String(remote.displayName || '').trim() || '远端语音服务'
        const key = `${action}:${serviceId}`
        if (lastRemoteAsrPetNoticeKey === key) return
        const title = action === 'pair_h20_mcp'
          ? `${serviceLabel}未接入 · 点此配置`
          : `${serviceLabel}鉴权异常 · 点此检查`
        const detail = asr?.fallbackActive
          ? `已降级本机 MLX，点此打开听觉设置接入 ${serviceId} 或切换`
          : `点此打开听觉设置完成 ${serviceId} 接入`
        const sent = onPetNotice?.({
          id: REMOTE_ASR_PET_NOTICE_ID,
          project: '小助理',
          state: action === 'check_credentials' ? 'error' : 'waiting',
          title,
          detail,
          sessionId: 'workbench:settings:voice',
        })
        if (sent !== false) lastRemoteAsrPetNoticeKey = key
      } else if (lastRemoteAsrPetNoticeKey) {
        lastRemoteAsrPetNoticeKey = ''
        onPetNoticeClear?.(REMOTE_ASR_PET_NOTICE_ID, 'resolved')
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 同步远端语音宠物提示跳过: ${err?.message ?? err}`)
    }
  }

  function notify(event = null) {
    activityRevision += 1
    const kind = event && typeof event === 'object' ? String(event.kind ?? '') : ''
    if (kind && AUDIO_EVENT_KINDS.has(kind)) {
      audioRevision += 1
      lastAudioEvent = {
        kind,
        providerId: event.providerId ?? null,
        sourceId: event.sourceId ?? null,
        streamId: event.streamId ?? null,
        inserted: Number(event.inserted ?? 0),
        at: iso(),
      }
    }
    if (!kind || kind === 'remote_asr_status' || kind === 'recording_refine_finished' || kind === 'dsh_mcp_connected' || kind === 'dsh_mcp_paired') {
      syncRemoteAsrPetNotice()
    }
    if ((kind === 'recording_refined' || kind === 'recording') && event?.sourceId) {
      novaMemoryBridge.bridgeRecordingSource(String(event.sourceId), {
        version: event.version ?? null,
        reason: kind,
      })
    }
    for (const fn of listeners) {
      try { fn(event) } catch (e) { logger?.debug?.(`dsh-assistant: listener error: ${e.message}`) }
    }
    if (
      cloudSync
      && !['device_sync_pulled', 'device_sync_pushed', 'cloud_sync_completed', 'cloud_sync_degraded', 'cloud_sync_probed'].includes(kind)
      && !AUDIO_EVENT_KINDS.has(kind)
    ) {
      cloudSync.scheduleDevicePush?.()
    }
  }

  function isAnalysisSession(sessionId) {
    const sid = String(sessionId ?? '').trim()
    if (!sid) return false
    const meta = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
    if (!meta || typeof meta !== 'object') return false
    if (meta.sessionId && String(meta.sessionId) === sid) return true
    if (meta.retiredSessionId && String(meta.retiredSessionId) === sid) return true
    return Array.isArray(meta.retiredSessionIds) && meta.retiredSessionIds.some((id) => String(id) === sid)
  }

  function isAnalysisWorkspaceCwd(cwd) {
    const raw = String(cwd ?? '').trim()
    if (!raw) return false
    const pathOpts = { resolveReal: false, logger }
    const analysisDir = resolveAnalysisWorkspace()
    if (analysisDir && isPathInside(raw, analysisDir, pathOpts)) return true
    const norm = normalizePathForCompare(raw, pathOpts)
    return basenameForDisplay(norm) === HIDDEN_ANALYSIS_DIR_NAME || norm.includes(`/${HIDDEN_ANALYSIS_DIR_NAME}/`)
  }

  function isRoutineSession(sessionId) {
    if (!sessionId) return false
    return Boolean(dailyTodo?.isRoutineSession?.(sessionId) || store.isRoutineSessionId?.(sessionId))
  }

  function isRoutineWorkspaceCwd(cwd) {
    const raw = String(cwd ?? '').trim()
    if (!raw) return false
    const pathOpts = { resolveReal: false, logger }
    const routineDir = resolveRoutineWorkspace()
    if (routineDir && isPathInside(raw, routineDir, pathOpts)) return true
    const norm = normalizePathForCompare(raw, pathOpts)
    return basenameForDisplay(norm) === HIDDEN_ROUTINE_DIR_NAME || norm.includes(`/${HIDDEN_ROUTINE_DIR_NAME}/`)
  }

  function isInternalBackgroundSessionTitle(rawTitle) {
    const t = String(rawTitle ?? '').trim()
    if (!t) return false
    if (t === DEFAULT_ANALYSIS_SESSION_TITLE) return true
    if (/^(?:小助理后台分析|小助理自动总结)(?:\s|[（(·—:-]|$)/u.test(t)) return true
    if (/^\[每日代办\]\s*/u.test(t)) return true
    if (/^\[dsh-assistant-routine:/iu.test(t)) return true
    return false
  }

  /** 判断候选会话是否属于后台自动总结/分析、每日代办或隔离工单 worktree，严禁纳入「小助理会话」列表。 */
  function isExcludedInternalAssistantCandidate({ sessionId = '', cwd = '', workspaceKey = '', title = '' } = {}) {
    const sid = String(sessionId ?? '').trim()
    if (sid && (isAnalysisSession(sid) || isRoutineSession(sid))) return true
    const rawCwd = String(cwd ?? '').trim()
    if (rawCwd && (
      isAnalysisWorkspaceCwd(rawCwd)
      || isRoutineWorkspaceCwd(rawCwd)
      || isHiddenWorktreePath(rawCwd, resolveWorktreeBaseDir())
    )) {
      return true
    }
    const wsKey = String(workspaceKey ?? '').trim()
    const wsKeyLower = wsKey.toLowerCase()
    if (
      wsKeyLower === HIDDEN_ANALYSIS_DIR_NAME
      || wsKeyLower === HIDDEN_ROUTINE_DIR_NAME
      || /^tk_[a-f0-9]{8,24}$/i.test(wsKey)
    ) {
      return true
    }
    return isInternalBackgroundSessionTitle(title)
  }

  function isAssistantSession(sessionId) {
    const sid = String(sessionId ?? '').trim()
    if (!sid || isAnalysisSession(sid) || isRoutineSession(sid)) return false
    if (store.binding()?.sessionId === sid) return true
    return (store.listAssistantSessions?.() ?? []).some((item) => item.sessionId === sid)
  }

  function sessionAllowed(sessionId) {
    if (!sessionId || isAnalysisSession(sessionId) || isRoutineSession(sessionId)) return false
    return (
      isAssistantSession(sessionId)
      || store.listRequests().some((r) => r.sessionId === sessionId && ACTIVE.has(r.status))
    )
  }

  function scopedRequest(id, sessionId, { writable = false } = {}) {
    const row = store.getRequest(id)
    if (!row) throw workbenchError('REQUEST_NOT_FOUND', '请求不存在', 404)
    if (!sessionId || row.sessionId !== sessionId) throw workbenchError('REQUEST_SCOPE', '请求不属于当前会话', 403)
    if (writable && !['sending', 'queued', 'running', 'needs_input'].includes(row.status)) {
      throw workbenchError('REQUEST_FINISHED', '请求已结束，请重新发起', 409)
    }
    return row
  }

  // ------------------------------------------------------------ 确定性工作台投影（0 LLM）

  function buildBoardProjection() {
    const nowMs = now()
    const matters = store.listMatters({ activeOnly: false })
    const domainsById = new Map(store.listDomains().map((d) => [d.domainId, d]))
    const canonPeople = store.canonicalPeople()
    const snapshot = store.latestAttentionSnapshot()
    const rankedById = new Map((snapshot?.payload?.ranked ?? []).map((r, idx) => [r.matterId, { ...r, order: idx }]))
    const prefsByMatter = new Map((store.listViewPreferences?.('matter') ?? []).map((p) => [p.targetId, p]))
    const prefsBySunk = new Map((store.listViewPreferences?.('sunk') ?? []).map((p) => [p.targetId, p]))

    const focuses = matters
      .filter((m) => m.lifecycleStatus !== 'archived')
      .map((m) => {
        const domain = m.domainId ? domainsById.get(m.domainId) : null
        const claims = store.listClaims({ subjectKind: 'matter', subjectId: m.matterId })
        const contested = claims.filter((c) => c.status === 'contested')
        const pendingVerify = claims.filter((c) => c.status === 'unverified')
        const activeClaims = claims.filter((c) => !isExcluded(c.status))
        const rank = rankedById.get(m.matterId)
        const pres = store.getMatterPresentation(m.matterId)
        const pref = prefsByMatter.get(m.matterId)
        const snoozeUntil = pref?.snoozeUntil ?? m.snoozeUntil ?? null
        const isSnoozedNow = Boolean(snoozeUntil && Date.parse(snoozeUntil) > nowMs)
        const pinned = Boolean(pref?.pinned ?? m.userOverrides?.pinned)
        const evIds = [...new Set([
          ...store.evidenceForOwner('matter', m.matterId).map((e) => e.eventId),
          ...activeClaims.flatMap((c) => store.evidenceForOwner('claim', c.claimId).map((e) => e.eventId)),
        ])]
        return {
          id: m.matterId,
          matterId: m.matterId,
          version: m.version,
          title: m.title,
          summary: m.summary,
          status: m.lifecycleStatus,
          snoozeUntil,
          snoozed: isSnoozedNow,
          project: domain ? { id: domain.domainId, label: domain.name } : null,
          oneLine: pres?.payload?.oneLine ?? rank?.oneLine ?? (m.summary?.slice(0, 100) || `${m.title}，待跟进。`),
          whyNow: rank?.whyNow ?? (contested.length ? `存在 ${contested.length} 处说法分歧待拍板` : '当前活跃事情'),
          needsDecision: typeof rank?.needsDecision === 'boolean' ? rank.needsDecision : contested.length > 0,
          decisionPrompt: rank?.decisionPrompt || (contested.length ? `存在 ${contested.length} 处说法分歧待拍板` : ''),
          conflicts: rank?.conflicts ?? contested.map((c) => `${c.attribute} 存在冲突`),
          suggestedAction: rank?.suggestedAction ?? { kind: 'discuss', label: '和助理聊', text: '了解最新进展或交代下一步。' },
          interpretations: pres?.payload?.interpretations ?? [],
          presentation: {
            state: pres ? (m.presentationDirty ? 'stale' : 'ready') : 'missing',
            generatedAt: pres?.createdAt ?? null,
          },
          tier: rank?.tier ?? 'rest',
          order: rank?.order ?? 999,
          pinned,
          statusLockedByUser: Boolean(m.userOverrides?.lifecycleStatus),
          claimCounts: {
            active: activeClaims.length,
            verified: activeClaims.filter((c) => c.status === 'verified').length,
            pendingVerify: pendingVerify.length,
            contested: contested.length,
            excluded: claims.filter((c) => isExcluded(c.status)).length,
          },
          evidenceIds: evIds,
          updatedAt: m.updatedAt,
          objectRef: { type: 'matter', id: m.matterId, revision: m.version },
        }
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order || b.claimCounts.contested - a.claimCounts.contested || String(b.updatedAt).localeCompare(String(a.updatedAt)))

    const activeFocuses = focuses.filter((f) => ['active', 'waiting'].includes(f.status) && !f.snoozed)
    const attentionIds = new Map(activeFocuses.slice(0, 3).map((f, idx) => [f.id, idx === 0 ? 'primary' : 'secondary']))
    for (const f of focuses) f.attentionTier = attentionIds.get(f.id) ?? null

    // 结构化「已下沉」投影：融合快照下沉项 + 当前 L3 暂缓事项，过滤已被用户显式忽略的条目
    const rawExcluded = Array.isArray(snapshot?.excludedSummary) ? snapshot.excludedSummary : []
    const structuredExcluded = []
    const seenSunk = new Set()
    for (const entry of rawExcluded) {
      const obj = typeof entry === 'string'
        ? { id: `sunk:txt:${entry.slice(0, 32)}`, matterId: null, claimId: null, title: entry, reasonCode: 'excluded', reasonText: entry, text: entry }
        : {
            id: entry.id || `sunk:${entry.matterId ?? entry.claimId ?? String(entry.title ?? '').slice(0, 24)}`,
            matterId: entry.matterId ?? null,
            claimId: entry.claimId ?? null,
            title: entry.title ?? entry.text ?? '',
            reasonCode: entry.reasonCode ?? 'excluded',
            reasonText: entry.reasonText ?? entry.text ?? '',
            text: entry.text ?? entry.reasonText ?? entry.title ?? '',
          }
      if (prefsBySunk.get(obj.id)?.dismissedSunk) continue
      if (obj.matterId && prefsByMatter.get(obj.matterId)?.dismissedSunk) continue
      const k = obj.matterId ? `m:${obj.matterId}:${obj.claimId ?? ''}` : obj.id
      if (seenSunk.has(k)) continue
      seenSunk.add(k)
      structuredExcluded.push(obj)
    }
    for (const f of focuses) {
      if (!f.snoozed) continue
      if (prefsByMatter.get(f.id)?.dismissedSunk) continue
      const k = `m:${f.id}:`
      if (seenSunk.has(k)) continue
      seenSunk.add(k)
      structuredExcluded.push({
        id: `sunk:snooze:${f.id}`,
        matterId: f.id,
        claimId: null,
        title: f.title,
        reasonCode: 'snoozed',
        reasonText: `已暂缓至 ${String(f.snoozeUntil).slice(0, 16).replace('T', ' ')}`,
        text: `${f.title}（已暂缓）`,
      })
    }

    return {
      focuses: activeFocuses,
      allMatters: focuses,
      projects: store.listDomains().filter((d) => d.status !== 'archived').map((d) => ({ id: d.domainId, label: d.name, definition: d.definition, aliases: d.aliases, status: d.status, version: d.version })),
      people: canonPeople.list.map((p) => ({
        id: p.personId, label: p.label, aliases: p.aliases, status: p.status,
        version: p.version, memberPersonIds: p.memberPersonIds, sourceScope: p.sourceScope,
      })),
      excludedSummary: structuredExcluded,
      consolidationHints: snapshot?.payload?.consolidationHints ?? [],
      snapshotAt: snapshot?.createdAt ?? null,
    }
  }

  function workspace() {
    synthesis?.markUiActive?.()
    const board = buildBoardProjection()
    const sources = store.listSources()
    const episodes = store.listEpisodes({ limit: 50 })
    const allClaims = store.listClaims()
    const materials = [
      ...board.people.map((p) => ({
        id: p.id, targetType: 'person', version: p.version, kind: 'person', title: p.label,
        body: store.listClaims({ subjectKind: 'person', subjectId: p.id }).filter((c) => !isExcluded(c.status)).map((c) => `${c.attribute}: ${c.value}`).join('；'),
        status: p.status, scope: p.sourceScope, updatedAt: null, objectRef: { type: 'person', id: p.id, revision: p.version },
      })),
      ...board.projects.map((d) => ({
        id: d.id, targetType: 'project', version: d.version, kind: 'project', title: d.label,
        body: d.definition, status: d.status, scope: '', updatedAt: null, objectRef: { type: 'project', id: d.id, revision: d.version },
      })),
      ...allClaims
        .filter((c) => ['directive', 'rule', 'background'].includes(c.claimKind) && c.status !== 'superseded')
        .map((c) => ({
          id: c.claimId, targetType: 'material', version: c.version, kind: c.claimKind,
          title: c.attribute, body: typeof c.value === 'string' ? c.value : JSON.stringify(c.value),
          status: c.status === 'negated' ? 'archived' : 'active',
          scope: c.subjectKind === 'global' ? '' : c.subjectId,
          scopeKind: c.subjectKind, scopeId: c.subjectId, conditionText: c.conditionText,
          validFrom: c.validFrom, validTo: c.validTo,
          updatedAt: c.updatedAt, objectRef: { type: 'material', id: c.claimId, revision: c.version },
        })),
    ]
    const stances = allClaims
      .filter((c) => c.claimKind === 'stance')
      .map((c) => ({
        id: c.claimId, targetType: c.subjectKind, targetId: c.subjectId, version: c.version,
        statement: typeof c.value === 'string' ? c.value : JSON.stringify(c.value),
        status: c.status === 'negated' ? 'withdrawn' : (c.status === 'superseded' ? 'superseded' : 'active'),
        isCurrent: !isExcluded(c.status),
        supersedes: c.supersedes, expressedAt: c.observedAt, updatedAt: c.updatedAt,
        objectRef: { type: 'stance', id: c.claimId, revision: c.version },
      }))

    return {
      workspaceVersion: 2,
      architecture: 'nova-ddd-v2',
      dataRevision: store.revision(),
      freshness: {
        status: synthesis?.status?.()?.running ? 'rebuilding' : (synthesis?.status?.()?.attentionDirty ? 'stale' : 'ready'),
        latestSynthesisAt: board.snapshotAt,
      },
      coverage: {
        sources: sources.length,
        episodes: episodes.length,
        digestedEpisodes: episodes.filter((e) => e.status === 'digested').length,
        skippedTrivialEpisodes: episodes.filter((e) => e.status === 'skipped_trivial').length,
        queue: store.taskQueueStats(),
      },
      attention: board.focuses.slice(0, 3),
      matters: board.allMatters,
      materials,
      stances,
      episodes: episodes.slice(0, 20),
      excludedSummary: board.excludedSummary,
      consolidationHints: board.consolidationHints,
      board,
      efficiency: telemetry?.status?.(store.settings()) ?? null,
    }
  }

  function buildMatterMilestones(dossier, sourcesList, requests) {
    const sourcesById = new Map(sourcesList.map((s) => [s.id, s]))
    const allClaims = [
      ...dossier.contestedClaims,
      ...dossier.activeClaims,
      ...dossier.excludedClaims.map((c) => ({ ...c, excludeReason: CLAIM_STATUS_REASON[c.status] ?? c.conditionEval?.reason ?? c.status })),
    ]
    const seenClaimIds = new Set()
    const dedupClaims = allClaims.filter((c) => {
      if (seenClaimIds.has(c.claimId)) return false
      seenClaimIds.add(c.claimId)
      return true
    })

    const claimOrderWeight = (c) => (
      c.status === 'contested' ? 0
        : c.claimKind === 'decision' ? 1
        : c.claimKind === 'commitment' ? 2
        : c.claimKind === 'risk' ? 3
        : c.claimKind === 'question' ? 4
        : c.claimKind === 'stance' ? 5
        : c.claimKind === 'rule' ? 6
        : 7
    )
    const sortClaims = (list) => [...list].sort((a, b) => (
      claimOrderWeight(a) - claimOrderWeight(b)
      || String(b.observedAt ?? b.createdAt ?? '').localeCompare(String(a.observedAt ?? a.createdAt ?? ''))
    ))

    const evidenceByEpisode = new Map()
    const orphanEvents = []
    for (const ev of dossier.evidence) {
      const epIds = Array.isArray(ev.episodeIds) && ev.episodeIds.length ? ev.episodeIds : (ev.episodeId ? [ev.episodeId] : [])
      if (epIds.length) {
        for (const epId of epIds) {
          if (!evidenceByEpisode.has(epId)) evidenceByEpisode.set(epId, [])
          evidenceByEpisode.get(epId).push(ev)
        }
      } else {
        orphanEvents.push(ev)
      }
    }

    const claimsByEpisode = new Map()
    const orphanClaims = []
    for (const c of dedupClaims) {
      const epIds = [...new Set((c.evidence ?? []).flatMap((e) => (Array.isArray(e.episodeIds) && e.episodeIds.length ? e.episodeIds : (e.episodeId ? [e.episodeId] : []))))]
      if (epIds.length) {
        epIds.forEach((epId, idx) => {
          if (!claimsByEpisode.has(epId)) claimsByEpisode.set(epId, [])
          claimsByEpisode.get(epId).push({ ...c, isCorroboration: idx > 0 })
        })
      } else {
        orphanClaims.push(c)
      }
    }

    const relsByEpisode = new Map()
    const orphanRels = []
    for (const r of (dossier.relations ?? [])) {
      const epIds = Array.isArray(r.episodeIds) ? r.episodeIds : []
      if (epIds.length) {
        for (const epId of epIds) {
          if (!relsByEpisode.has(epId)) relsByEpisode.set(epId, [])
          relsByEpisode.get(epId).push(r)
        }
      } else {
        orphanRels.push(r)
      }
    }

    const nodes = []
    const coveredOpIds = new Set()

    // 1) 每个 Episode 作为一个核心发展节点
    for (const ep of (dossier.episodes ?? [])) {
      const src = sourcesById.get(ep.sourceId)
      const epEvs = evidenceByEpisode.get(ep.episodeId) ?? []
      const epClaims = sortClaims(claimsByEpisode.get(ep.episodeId) ?? [])
      const epRels = relsByEpisode.get(ep.episodeId) ?? []
      const epPeopleMap = new Map()
      for (const p of (ep.people ?? [])) epPeopleMap.set(p.personId, p)
      for (const r of epRels) {
        if (r.otherKind === 'person' && !epPeopleMap.has(r.otherId)) {
          epPeopleMap.set(r.otherId, { personId: r.otherId, label: r.otherLabel, relationKinds: [r.relationKind] })
        }
      }
      const evTimes = epEvs.map((e) => e.occurredAt || e.recordedAt).filter(Boolean).sort()
      const claimTimes = epClaims.map((c) => c.observedAt || c.createdAt).filter(Boolean).sort()
      const occurredAt = claimTimes[claimTimes.length - 1] ?? evTimes[evTimes.length - 1] ?? ep.endedAt ?? ep.startedAt ?? ep.createdAt
      const startedAt = ep.startedAt ?? evTimes[0] ?? occurredAt
      const endedAt = ep.endedAt ?? evTimes[evTimes.length - 1] ?? occurredAt
      const hasContested = epClaims.some((c) => c.status === 'contested')
      const hasMilestoneClaim = epClaims.some((c) => ['decision', 'commitment', 'risk', 'stance'].includes(c.claimKind)) || epRels.length > 0
      const explicitSig = ep.metadata?.significance ?? ep.significance ?? null
      const milestoneLevel = hasContested || ep.episodeKind === 'meeting'
        ? 'milestone'
        : (explicitSig === 'milestone' || explicitSig === 'routine'
            ? explicitSig
            : (hasMilestoneClaim ? 'milestone' : 'routine'))
      nodes.push({
        id: ep.episodeId,
        nodeKind: ep.episodeKind === 'meeting' ? 'meeting' : 'session',
        sourceId: ep.sourceId,
        sourceTitle: ep.sourceTitle ?? src?.title ?? ep.title ?? ep.sourceId,
        sourceKind: ep.sourceKind ?? src?.kind ?? ep.episodeKind,
        cwd: ep.cwd ?? (src?.metadata?.cwd ? String(src.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : ''),
        hasAudio: Boolean(src?.audioUrl),
        audioUrl: src?.audioUrl ?? null,
        startedAt,
        endedAt,
        occurredAt,
        summary: ep.summary ?? '',
        claims: epClaims,
        relations: epRels,
        entities: {
          people: [...epPeopleMap.values()],
          domain: dossier.domain ? { id: dossier.domain.domainId, name: dossier.domain.name } : null,
          workspace: ep.cwd ?? (src?.metadata?.cwd ? String(src.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : ''),
        },
        relatedEvents: {
          coMatters: ep.coMatters ?? [],
          relations: epRels.filter((r) => r.otherKind !== 'person'),
        },
        evidence: epEvs.map((e) => ({ ...e, id: e.eventId, text: e.content })),
        importance: hasContested ? 'conflict' : (milestoneLevel === 'milestone' ? 'milestone' : 'update'),
        milestoneLevel,
      })
    }

    // 2) 未归入 Episode 的独立事件/人工校准（按 sourceId 或校准 operationId 分组）
    const orphanGroups = new Map()
    for (const ev of orphanEvents) {
      const isCalibration = ev.sourceId === 'calibration:user' || ev.authority === 'user_calibration'
      const groupKey = isCalibration ? `cal:${ev.locator?.operationId ?? ev.eventId}` : `src:${ev.sourceId}`
      if (ev.locator?.operationId) coveredOpIds.add(ev.locator.operationId)
      if (!orphanGroups.has(groupKey)) {
        orphanGroups.set(groupKey, { key: groupKey, isCalibration, sourceId: ev.sourceId, events: [], claims: [], relations: [] })
      }
      orphanGroups.get(groupKey).events.push(ev)
    }
    const eventIdToGroupKey = new Map()
    for (const g of orphanGroups.values()) {
      for (const ev of g.events) eventIdToGroupKey.set(ev.eventId, g.key)
    }
    for (const c of orphanClaims) {
      const evId = c.evidence?.[0]?.eventId
      let gKey = evId ? eventIdToGroupKey.get(evId) : null
      if (!gKey) {
        gKey = `claim:${c.claimId}`
        orphanGroups.set(gKey, { key: gKey, isCalibration: false, sourceId: c.evidence?.[0]?.sourceId ?? '', events: [], claims: [], relations: [] })
      }
      orphanGroups.get(gKey).claims.push(c)
    }
    for (const r of orphanRels) {
      const evId = r.evidence?.[0]?.eventId ?? r.supportIds?.[0]
      const gKey = evId ? eventIdToGroupKey.get(evId) : null
      if (gKey && orphanGroups.has(gKey)) orphanGroups.get(gKey).relations.push(r)
    }
    for (const g of orphanGroups.values()) {
      const src = sourcesById.get(g.sourceId)
      const gClaims = sortClaims(g.claims)
      const gRels = g.relations
      const pMap = new Map()
      for (const r of gRels) {
        if (r.otherKind === 'person') pMap.set(r.otherId, { personId: r.otherId, label: r.otherLabel, relationKinds: [r.relationKind] })
      }
      const times = [
        ...g.events.map((e) => e.occurredAt || e.recordedAt),
        ...gClaims.map((c) => c.observedAt || c.createdAt),
      ].filter(Boolean).sort()
      const occurredAt = times[times.length - 1] ?? dossier.matter.updatedAt
      const nodeKind = g.isCalibration ? 'calibration' : (src?.kind === 'recording' ? 'meeting' : 'session')
      const cwd = src?.metadata?.cwd ? String(src.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : ''
      const hasContested = gClaims.some((c) => c.status === 'contested')
      nodes.push({
        id: g.key,
        nodeKind,
        sourceId: g.sourceId,
        sourceTitle: g.isCalibration ? '工作台校准' : (src?.title ?? g.sourceId ?? '记录'),
        sourceKind: src?.kind ?? nodeKind,
        cwd,
        hasAudio: Boolean(src?.audioUrl),
        audioUrl: src?.audioUrl ?? null,
        startedAt: times[0] ?? occurredAt,
        endedAt: occurredAt,
        occurredAt,
        summary: g.isCalibration && !gClaims.length ? (g.events[0]?.content ?? '') : '',
        claims: gClaims,
        relations: gRels,
        entities: {
          people: [...pMap.values()],
          domain: dossier.domain ? { id: dossier.domain.domainId, name: dossier.domain.name } : null,
          workspace: cwd,
        },
        relatedEvents: {
          coMatters: [],
          relations: gRels.filter((r) => r.otherKind !== 'person'),
        },
        evidence: g.events.map((e) => ({ ...e, id: e.eventId, text: e.content })),
        importance: hasContested ? 'conflict' : (g.isCalibration || gClaims.length ? 'milestone' : 'update'),
      })
    }

    // 3) 独立状态变更/置顶/合并等操作节点（排除已包含在 calibration 节点里的操作）
    for (const op of (dossier.operations ?? [])) {
      if (coveredOpIds.has(op.operationId)) continue
      nodes.push({
        id: `op:${op.operationId}`,
        nodeKind: 'operation',
        sourceId: 'calibration:user',
        sourceTitle: '人工操作',
        sourceKind: 'calibration',
        cwd: '',
        hasAudio: false,
        audioUrl: null,
        startedAt: op.createdAt,
        endedAt: op.createdAt,
        occurredAt: op.createdAt,
        summary: '',
        operation: op,
        claims: [],
        relations: [],
        entities: { people: [], domain: null, workspace: '' },
        relatedEvents: { coMatters: [], relations: [] },
        evidence: [],
        importance: 'update',
      })
    }

    // 4) 关联的主会话协作请求节点
    for (const req of (requests ?? [])) {
      nodes.push({
        id: `req:${req.id}`,
        nodeKind: 'request',
        sourceId: req.sessionId ? `session:${req.sessionId}` : '',
        sourceTitle: '主会话协作',
        sourceKind: 'request',
        cwd: '',
        hasAudio: false,
        audioUrl: null,
        startedAt: req.createdAt,
        endedAt: req.updatedAt ?? req.createdAt,
        occurredAt: req.updatedAt ?? req.createdAt,
        summary: req.answer ? String(req.answer).slice(0, 260) : '',
        request: { id: req.id, question: req.question, status: req.status, sessionId: req.sessionId ?? null, answer: req.answer ?? '' },
        claims: [],
        relations: [],
        entities: { people: [], domain: null, workspace: '' },
        relatedEvents: { coMatters: [], relations: [] },
        evidence: [],
        importance: 'milestone',
      })
    }

    nodes.sort((a, b) => String(a.occurredAt ?? a.startedAt ?? '').localeCompare(String(b.occurredAt ?? b.startedAt ?? '')))
    const total = nodes.length
    return nodes.map((n, idx) => ({
      ...n,
      stepNumber: idx + 1,
      isOrigin: total > 1 && idx === 0,
      isLatest: total > 0 && idx === total - 1,
    }))
  }

  function matter(matterId) {
    synthesis?.markUiActive?.()
    const dossier = store.getMatterDossier(matterId)
    if (!dossier) throw workbenchError('NOT_FOUND', '事情不存在', 404)
    const pres = store.getMatterPresentation(matterId)
    const snapshot = store.latestAttentionSnapshot()
    const rankedEntry = (snapshot?.payload?.ranked ?? []).find((r) => r.matterId === matterId) ?? null
    const sourcesList = dossier.sources.map((s) => ({
      ...s,
      hasAudio: Boolean(s.metadata?.audioPath),
      audioUrl: s.metadata?.audioPath ? `/plugins/dsh-assistant/workbench/sources/${encodeURIComponent(s.id)}/audio` : null,
    }))
    const requests = store.listRequests().filter((r) => r.itemId === matterId || (r.references ?? []).some((ref) => ref.snapshot?.objectRef?.id === matterId))
    const milestones = buildMatterMilestones(dossier, sourcesList, requests)
    const timeline = [
      ...dossier.episodes.map((ep) => ({
        id: ep.episodeId, kind: 'episode', title: `${ep.episodeKind === 'meeting' ? '会议' : '会话'}：${ep.title ?? ep.sourceId}`,
        body: ep.summary ?? '', occurredAt: ep.endedAt ?? ep.startedAt, recordedAt: ep.createdAt,
        targetRef: { type: 'event', id: ep.episodeId, revision: 1 },
      })),
      ...dossier.activeClaims.concat(dossier.contestedClaims).map((c) => ({
        id: c.claimId, kind: c.claimKind, title: `${c.attribute}（${c.status}）`,
        body: typeof c.value === 'string' ? c.value : JSON.stringify(c.value),
        occurredAt: c.observedAt, recordedAt: c.createdAt,
        evidenceIds: c.evidence.map((e) => e.eventId),
        targetRef: { type: 'claim', id: c.claimId, revision: c.version },
      })),
      ...dossier.operations.map((op) => ({
        id: `op:${op.operationId}`, kind: 'operation', title: `用户操作：${op.kind}`,
        body: JSON.stringify(op.patch), occurredAt: op.createdAt, recordedAt: op.createdAt,
        operationId: op.operationId, targetRef: { type: 'operation', id: op.operationId, revision: 1 },
      })),
    ].sort((a, b) => String(a.occurredAt ?? '').localeCompare(String(b.occurredAt ?? '')))

    return {
      workspaceVersion: 2,
      dataRevision: store.revision(),
      matter: {
        ...dossier.matter,
        id: dossier.matter.matterId,
        pinned: Boolean(dossier.matter.userOverrides?.pinned),
        statusLockedByUser: Boolean(dossier.matter.userOverrides?.lifecycleStatus),
        oneLine: pres?.payload?.oneLine ?? rankedEntry?.oneLine ?? dossier.matter.summary,
        whyNow: rankedEntry?.whyNow ?? null,
        suggestedAction: rankedEntry?.suggestedAction ?? null,
        interpretations: pres?.payload?.interpretations ?? [],
        objectRef: { type: 'matter', id: dossier.matter.matterId, revision: dossier.matter.version },
      },
      domain: dossier.domain,
      people: dossier.people,
      claims: {
        active: dossier.activeClaims,
        contested: dossier.contestedClaims,
        excluded: dossier.excludedClaims.map((c) => ({ ...c, excludeReason: CLAIM_STATUS_REASON[c.status] ?? c.conditionEval?.reason ?? c.status })),
      },
      tickets: orchestrator ? orchestrator.listTickets({ matterId, limit: 25 }).tickets : [],
      stances: dossier.activeClaims.filter((c) => c.claimKind === 'stance').map((c) => ({
        id: c.claimId, targetType: c.subjectKind, targetId: c.subjectId, version: c.version,
        statement: typeof c.value === 'string' ? c.value : JSON.stringify(c.value),
        status: 'active', isCurrent: true, expressedAt: c.observedAt, updatedAt: c.updatedAt,
      })),
      relations: dossier.relations,
      relatedMatters: dossier.relatedMatters ?? [],
      episodes: dossier.episodes,
      milestones,
      timeline,
      evidence: dossier.evidence.map((e) => ({ ...e, id: e.eventId, text: e.content })),
      sources: sourcesList,
      requests,
    }
  }

  function focusGraph(matterId) {
    const dossier = store.getMatterDossier(matterId)
    if (!dossier) throw workbenchError('NOT_FOUND', '事情不存在', 404)
    const nodeMap = new Map()
    const addNode = (node) => { if (node?.id && !nodeMap.has(node.id)) nodeMap.set(node.id, node) }
    addNode({ id: dossier.matter.matterId, kind: 'matter', label: dossier.matter.title, status: dossier.matter.lifecycleStatus })
    if (dossier.domain) addNode({ id: dossier.domain.domainId, kind: 'domain', label: dossier.domain.name, status: dossier.domain.status })
    for (const p of dossier.people) addNode({ id: p.personId, kind: 'person', label: p.label, status: p.status })
    for (const r of dossier.relations) {
      if (r.otherKind === 'matter') addNode({ id: r.otherId, kind: 'matter', label: r.otherLabel, status: r.otherStatus })
      else if (r.otherKind === 'domain') addNode({ id: r.otherId, kind: 'domain', label: r.otherLabel, status: r.otherStatus })
      else if (r.otherKind === 'person') addNode({ id: r.otherId, kind: 'person', label: r.otherLabel, status: r.otherStatus })
    }
    const edges = dossier.relations.map((r) => ({
      id: r.relationId, from: r.fromId, to: r.toId, kind: r.relationKind,
      outcome: r.outcome, conditionText: r.conditionText, counterCount: r.counterIds.length,
    }))
    return { focusId: matterId, nodes: [...nodeMap.values()], edges }
  }

  function normEntityText(text) {
    return String(text ?? '')
      .toLowerCase()
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/[\s\-_—–·.,，。:：/\\|"'`]+/g, '')
      .trim()
  }

  function diceSimilarity(a, b) {
    const na = normEntityText(a)
    const nb = normEntityText(b)
    if (!na || !nb) return 0
    if (na === nb) return 1
    if (na.length >= 2 && nb.length >= 2 && (na.includes(nb) || nb.includes(na))) {
      return Math.min(0.95, (Math.min(na.length, nb.length) / Math.max(na.length, nb.length)) * 0.6 + 0.4)
    }
    const bigrams = (s) => {
      const set = new Map()
      for (let i = 0; i < s.length - 1; i++) {
        const bg = s.slice(i, i + 2)
        set.set(bg, (set.get(bg) ?? 0) + 1)
      }
      return set
    }
    const ba = bigrams(na)
    const bb = bigrams(nb)
    if (!ba.size || !bb.size) return 0
    let hit = 0
    for (const [k, cnt] of ba) {
      if (bb.has(k)) hit += Math.min(cnt, bb.get(k))
    }
    return (2 * hit) / (Math.max(1, na.length - 1) + Math.max(1, nb.length - 1))
  }

  function memoryGraph({ domainId = null, includeDirectives = true, since = null } = {}) {
    const board = buildBoardProjection()
    const sinceMs = since ? Date.parse(since) : NaN
    const hasSince = Number.isFinite(sinceMs)
    const afterSince = (ts) => {
      if (!hasSince) return true
      const ms = Date.parse(ts ?? '')
      return !Number.isFinite(ms) || ms >= sinceMs
    }

    const allDomains = store.listDomains().filter((d) => d.status !== 'archived')
    const allMatters = store.listMatters().filter((m) => m.lifecycleStatus !== 'archived')
    const boardMatterById = new Map(board.allMatters.map((m) => [m.id, m]))
    const canon = store.canonicalPeople()
    const allRelations = store.listRelations().filter((r) => r.status === 'active')
    const allClaims = store.listClaims()

    const claimsBySubject = new Map()
    for (const c of allClaims) {
      const k = `${c.subjectKind}:${c.subjectId}`
      if (!claimsBySubject.has(k)) claimsBySubject.set(k, [])
      claimsBySubject.get(k).push(c)
    }

    const mapPersonId = (id) => canon.byId.get(id)?.personId ?? id
    const blockedPersonPairs = new Set()
    for (const r of allRelations) {
      if (r.relationKind === 'not_same_as' && r.fromKind === 'person' && r.toKind === 'person') {
        blockedPersonPairs.add([mapPersonId(r.fromId), mapPersonId(r.toId)].sort().join('\u0000'))
      }
    }

    const domainById = new Map(allDomains.map((d) => [d.domainId, d]))
    const filteredDomains = domainId ? allDomains.filter((d) => d.domainId === domainId) : allDomains
    const filteredDomainIds = new Set(filteredDomains.map((d) => d.domainId))

    const filteredMatters = allMatters.filter((m) => {
      if (domainId && m.domainId !== domainId) return false
      return afterSince(m.lastActivityAt || m.updatedAt || m.createdAt)
    })
    const matterIdSet = new Set(filteredMatters.map((m) => m.matterId))

    // 构建节点
    const nodes = []
    const nodeById = new Map()
    const addNode = (node) => {
      if (!node?.id || nodeById.has(node.id)) return
      nodeById.set(node.id, node)
      nodes.push(node)
    }

    const matterCountByDomain = new Map()
    for (const m of filteredMatters) {
      if (m.domainId) matterCountByDomain.set(m.domainId, (matterCountByDomain.get(m.domainId) ?? 0) + 1)
    }

    for (const d of filteredDomains) {
      const evs = store.evidenceForOwner('domain', d.domainId).slice(0, 4)
      addNode({
        id: d.domainId,
        kind: 'domain',
        label: d.name,
        definition: d.definition,
        status: d.status,
        version: d.version,
        matterCount: matterCountByDomain.get(d.domainId) ?? 0,
        updatedAt: d.updatedAt,
        sampleQuotes: evs.map((e) => ({ eventId: e.eventId, quote: e.quote, authority: e.authority, occurredAt: e.occurredAt })),
      })
    }

    const matterSourceMap = new Map()
    for (const m of filteredMatters) {
      const bm = boardMatterById.get(m.matterId)
      const mClaims = (claimsBySubject.get(`matter:${m.matterId}`) ?? []).filter((c) => !isExcluded(c.status))
      const contestedCount = mClaims.filter((c) => c.status === 'contested').length
      const pendingCount = mClaims.filter((c) => c.status === 'unverified').length
      const evs = store.evidenceForOwner('matter', m.matterId)
      matterSourceMap.set(m.matterId, new Set(evs.map((e) => e.sourceId).filter(Boolean)))
      const parentId = m.domainId && nodeById.has(m.domainId) ? m.domainId : null
      addNode({
        id: m.matterId,
        kind: 'matter',
        parent: parentId,
        domainId: m.domainId ?? null,
        domainName: m.domainId ? (domainById.get(m.domainId)?.name ?? null) : null,
        label: m.title,
        summary: m.summary,
        oneLine: bm?.oneLine ?? m.summary,
        status: m.lifecycleStatus,
        pinned: Boolean(bm?.pinned),
        attentionTier: bm?.attentionTier ?? null,
        contestedCount,
        pendingCount,
        claimCount: mClaims.length,
        claims: mClaims.slice(0, 12).map((c) => ({
          claimId: c.claimId,
          claimKind: c.claimKind,
          attribute: c.attribute,
          value: c.value,
          status: c.status,
          observedAt: c.observedAt,
          evidence: store.evidenceForOwner('claim', c.claimId).slice(0, 3),
        })),
        updatedAt: m.lastActivityAt || m.updatedAt,
        lastActivityAt: m.lastActivityAt,
        version: m.version,
        sampleQuotes: evs.slice(0, 4).map((e) => ({ eventId: e.eventId, quote: e.quote, authority: e.authority, occurredAt: e.occurredAt })),
      })
    }

    const personSourceMap = new Map()
    const personQuoteMap = new Map()
    for (const p of canon.list) {
      const memberIds = p.memberPersonIds ?? [p.personId]
      const evs = memberIds.flatMap((mid) => store.evidenceForOwner('person', mid))
      personSourceMap.set(p.personId, new Set(evs.map((e) => e.sourceId).filter(Boolean)))
      personQuoteMap.set(p.personId, evs.slice(0, 4).map((e) => ({ eventId: e.eventId, quote: e.quote, authority: e.authority, occurredAt: e.occurredAt })))
    }

    // 显式边 + 人物参与边（先统计每个人物关联的事情，便于 domainId 过滤时只保留相关人物）
    const edges = []
    const edgeKeySet = new Set()
    const pushEdge = (edge) => {
      if (!edge.source || !edge.target || edge.source === edge.target) return
      const key = `${edge.source}\u0000${edge.target}\u0000${edge.kind}`
      if (edgeKeySet.has(key)) return
      edgeKeySet.add(key)
      edges.push(edge)
    }

    const personMatters = new Map()
    const personRoles = new Map()
    const linkPersonMatter = (pid, mid, role) => {
      if (!personMatters.has(pid)) personMatters.set(pid, new Set())
      personMatters.get(pid).add(mid)
      if (role) {
        if (!personRoles.has(pid)) personRoles.set(pid, new Set())
        personRoles.get(pid).add(role)
      }
    }

    for (const r of allRelations) {
      if (['same_as', 'not_same_as'].includes(r.relationKind)) continue
      const src = r.fromKind === 'person' ? mapPersonId(r.fromId) : r.fromId
      const tgt = r.toKind === 'person' ? mapPersonId(r.toId) : r.toId
      if (r.fromKind === 'person' && r.toKind === 'matter' && matterIdSet.has(tgt)) linkPersonMatter(src, tgt, r.relationKind)
      if (r.toKind === 'person' && r.fromKind === 'matter' && matterIdSet.has(src)) linkPersonMatter(tgt, src, r.relationKind)
    }

    // 隐式人物 <-> 事情共现关系（基于共同来源，仅当尚无显式参与关系时补充）
    const implicitPersonMatterEdges = []
    for (const p of canon.list) {
      const pSources = personSourceMap.get(p.personId)
      if (!pSources?.size) continue
      for (const m of filteredMatters) {
        const mSources = matterSourceMap.get(m.matterId)
        if (!mSources?.size) continue
        let shared = 0
        for (const sid of pSources) {
          if (sid !== 'calibration:user' && sid !== 'workbench:input' && mSources.has(sid)) shared += 1
        }
        if (shared > 0) {
          linkPersonMatter(p.personId, m.matterId, null)
          implicitPersonMatterEdges.push({
            id: `imp:${p.personId}:${m.matterId}`,
            source: p.personId,
            target: m.matterId,
            kind: 'participates',
            explicit: false,
            sharedSourceCount: shared,
            evidence: [],
          })
        }
      }
    }

    for (const p of canon.list) {
      const linked = [...(personMatters.get(p.personId) ?? [])]
      if (domainId && linked.length === 0) continue
      if (!afterSince(p.updatedAt || p.createdAt) && linked.length === 0) continue
      const pClaims = (claimsBySubject.get(`person:${p.personId}`) ?? []).filter((c) => !isExcluded(c.status))
      addNode({
        id: p.personId,
        kind: 'person',
        label: p.label,
        aliases: p.aliases ?? [],
        memberPersonIds: p.memberPersonIds ?? [p.personId],
        status: p.status,
        version: p.version,
        roles: [...(personRoles.get(p.personId) ?? [])],
        summary: pClaims.map((c) => `${c.attribute}: ${c.value}`).join('；'),
        matterIds: linked,
        matterCount: linked.length,
        sourceCount: personSourceMap.get(p.personId)?.size ?? 0,
        updatedAt: p.updatedAt,
        sampleQuotes: personQuoteMap.get(p.personId) ?? [],
      })
    }

    if (includeDirectives) {
      const directives = allClaims.filter((c) => isDirectiveClaimKind(c.claimKind) && !isExcluded(c.status))
      for (const c of directives) {
        if (domainId && c.subjectKind === 'domain' && c.subjectId !== domainId) continue
        if (domainId && c.subjectKind === 'matter' && !matterIdSet.has(c.subjectId)) continue
        const body = typeof c.value === 'string' ? c.value : JSON.stringify(c.value)
        addNode({
          id: c.claimId,
          kind: 'directive',
          claimKind: c.claimKind,
          label: c.attribute || '用户设定',
          body,
          scopeKind: c.subjectKind,
          scopeId: c.subjectId,
          conditionText: c.conditionText,
          validFrom: c.validFrom,
          validTo: c.validTo,
          status: c.status,
          version: c.version,
          updatedAt: c.updatedAt,
          sampleQuotes: store.evidenceForOwner('claim', c.claimId).slice(0, 3),
        })
        if ((c.subjectKind === 'domain' || c.subjectKind === 'matter') && nodeById.has(c.subjectId)) {
          pushEdge({
            id: `dir:${c.claimId}:${c.subjectId}`,
            source: c.claimId,
            target: c.subjectId,
            kind: 'applies_to',
            explicit: false,
            evidence: [],
          })
        }
      }
    }

    for (const r of allRelations) {
      if (['same_as', 'not_same_as'].includes(r.relationKind)) continue
      const src = r.fromKind === 'person' ? mapPersonId(r.fromId) : r.fromId
      const tgt = r.toKind === 'person' ? mapPersonId(r.toId) : r.toId
      if (!nodeById.has(src) || !nodeById.has(tgt)) continue
      pushEdge({
        id: r.relationId,
        source: src,
        target: tgt,
        kind: r.relationKind,
        explicit: true,
        conditionText: r.conditionText ?? null,
        evidence: store.evidenceForOwner('relation', r.relationId).slice(0, 3),
      })
    }
    for (const imp of implicitPersonMatterEdges) {
      if (!nodeById.has(imp.source) || !nodeById.has(imp.target)) continue
      const hasExplicit = edges.some((e) => (
        ((e.source === imp.source && e.target === imp.target) || (e.source === imp.target && e.target === imp.source))
        && ['participates', 'responsible_for'].includes(e.kind)
      ))
      if (!hasExplicit) pushEdge(imp)
    }

    // 确定性疑似重复实体候选（带对照预览：人物 / 事情 / 项目）
    const duplicateCandidates = []
    const seenDupPairs = new Set()
    const pushDup = (cand) => {
      const k = `${cand.entityKind}:${[cand.left.id, cand.right.id].sort().join('\u0000')}`
      if (seenDupPairs.has(k)) return
      seenDupPairs.add(k)
      duplicateCandidates.push(cand)
    }

    // 1) 人物重复候选
    for (let i = 0; i < canon.list.length; i++) {
      for (let j = i + 1; j < canon.list.length; j++) {
        const a = canon.list[i]
        const b = canon.list[j]
        const pairKey = [a.personId, b.personId].sort().join('\u0000')
        if (blockedPersonPairs.has(pairKey)) continue
        const aNames = [a.label, ...(a.aliases ?? [])]
        const bNames = [b.label, ...(b.aliases ?? [])]
        let best = 0
        for (const na of aNames) {
          for (const nb of bNames) best = Math.max(best, diceSimilarity(na, nb))
        }
        const aMat = personMatters.get(a.personId) ?? new Set()
        const bMat = personMatters.get(b.personId) ?? new Set()
        let sharedMatters = 0
        for (const mid of aMat) if (bMat.has(mid)) sharedMatters += 1
        if (best >= 0.6 || (best >= 0.45 && sharedMatters > 0)) {
          pushDup({
            id: `dup:person:${a.personId}:${b.personId}`,
            entityKind: 'person',
            score: Number(best.toFixed(2)),
            reason: sharedMatters > 0
              ? `姓名/别名高度相似且共同涉及 ${sharedMatters} 件事情`
              : '姓名或别名高度相似',
            sharedMatterCount: sharedMatters,
            left: {
              id: a.personId, label: a.label, aliases: a.aliases ?? [], version: a.version,
              matterCount: aMat.size, sampleQuote: personQuoteMap.get(a.personId)?.[0]?.quote ?? '',
            },
            right: {
              id: b.personId, label: b.label, aliases: b.aliases ?? [], version: b.version,
              matterCount: bMat.size, sampleQuote: personQuoteMap.get(b.personId)?.[0]?.quote ?? '',
            },
          })
        }
      }
    }

    // 2) 事情重复候选（融合 L3 consolidationHints + 标题主干相似度）
    for (const h of board.consolidationHints ?? []) {
      const ids = [...new Set((h.mergeMatterIds ?? []).filter((id) => matterIdSet.has(id)))]
      if (ids.length >= 2) {
        const lm = allMatters.find((x) => x.matterId === ids[0])
        const rm = allMatters.find((x) => x.matterId === ids[1])
        if (lm && rm) {
          pushDup({
            id: `dup:matter:${lm.matterId}:${rm.matterId}`,
            entityKind: 'matter',
            score: 0.9,
            reason: h.reason || '系统综合判断属于同一条工作线',
            sameDomain: Boolean(lm.domainId && lm.domainId === rm.domainId),
            left: { id: lm.matterId, label: lm.title, summary: lm.summary, status: lm.lifecycleStatus, version: lm.version, domainName: domainById.get(lm.domainId)?.name ?? '' },
            right: { id: rm.matterId, label: rm.title, summary: rm.summary, status: rm.lifecycleStatus, version: rm.version, domainName: domainById.get(rm.domainId)?.name ?? '' },
          })
        }
      }
    }
    for (let i = 0; i < filteredMatters.length; i++) {
      for (let j = i + 1; j < filteredMatters.length; j++) {
        const a = filteredMatters[i]
        const b = filteredMatters[j]
        const sameDomain = Boolean(a.domainId && a.domainId === b.domainId)
        const sim = diceSimilarity(a.title, b.title)
        if ((sameDomain && sim >= 0.55) || sim >= 0.72) {
          pushDup({
            id: `dup:matter:${a.matterId}:${b.matterId}`,
            entityKind: 'matter',
            score: Number(sim.toFixed(2)),
            reason: sameDomain ? '同项目下标题高度相似，疑似重复拆分' : '标题高度相似，疑似同一件事情',
            sameDomain,
            left: { id: a.matterId, label: a.title, summary: a.summary, status: a.lifecycleStatus, version: a.version, domainName: domainById.get(a.domainId)?.name ?? '' },
            right: { id: b.matterId, label: b.title, summary: b.summary, status: b.lifecycleStatus, version: b.version, domainName: domainById.get(b.domainId)?.name ?? '' },
          })
        }
      }
    }

    // 3) 项目重复候选
    for (let i = 0; i < filteredDomains.length; i++) {
      for (let j = i + 1; j < filteredDomains.length; j++) {
        const a = filteredDomains[i]
        const b = filteredDomains[j]
        const sim = diceSimilarity(a.name, b.name)
        if (sim >= 0.62) {
          pushDup({
            id: `dup:domain:${a.domainId}:${b.domainId}`,
            entityKind: 'domain',
            score: Number(sim.toFixed(2)),
            reason: '项目名称高度相似，疑似同一项目',
            left: { id: a.domainId, label: a.name, summary: a.definition, version: a.version, matterCount: matterCountByDomain.get(a.domainId) ?? 0 },
            right: { id: b.domainId, label: b.name, summary: b.definition, version: b.version, matterCount: matterCountByDomain.get(b.domainId) ?? 0 },
          })
        }
      }
    }

    duplicateCandidates.sort((a, b) => b.score - a.score)

    return {
      generatedAt: iso(),
      revision: store.revision(),
      stats: {
        domains: nodes.filter((n) => n.kind === 'domain').length,
        matters: nodes.filter((n) => n.kind === 'matter').length,
        people: nodes.filter((n) => n.kind === 'person').length,
        directives: nodes.filter((n) => n.kind === 'directive').length,
        edges: edges.length,
        duplicates: duplicateCandidates.length,
      },
      nodes,
      edges,
      duplicateCandidates,
    }
  }

  function upsertRelation(body) {
    object(body, '新增关系')
    const opId = key(body.operationId ?? `rel:${randomUUID().slice(0, 12)}`, '操作 ID')
    const fromKind = string(body.fromKind, '起点类型', 30)
    const fromId = string(body.fromId, '起点 ID', 160)
    const toKind = string(body.toKind, '终点类型', 30)
    const toId = string(body.toId, '终点 ID', 160)
    const relationKind = string(body.relationKind, '关系类型', 40)
    const defaultCondition = body.condition && typeof body.condition === 'object'
      ? body.condition
      : { scope: fromKind === 'matter' ? { matterIds: [fromId] } : fromKind === 'domain' ? { domainIds: [fromId] } : { global: true } }
    const relation = {
      fromKind,
      fromId,
      toKind,
      toId,
      relationKind,
      condition: defaultCondition,
      conditionText: typeof body.conditionText === 'string' && body.conditionText.trim() ? body.conditionText.trim() : '用户手动关联',
    }
    const res = userInput.submitRelationChange({ operationId: opId, action: 'upsert', relation })
    notify()
    return res
  }

  function removeRelation(relationId, body = {}) {
    const opId = key(body?.operationId ?? `rrel:${randomUUID().slice(0, 12)}`, '操作 ID')
    const res = userInput.submitRelationChange({
      operationId: opId,
      action: 'remove',
      relationId: string(relationId, '关系 ID', 160),
    })
    notify()
    return res
  }

  // ------------------------------------------------------------ 用户写操作（全部 0 LLM，即时生效）

  function createMaterial(body) {
    object(body, '资料')
    const opId = key(body.operationId, '操作 ID')
    const kind = string(body.kind, '资料类别', 40)
    const title = string(body.title, '标题', 500)
    const content = typeof body.body === 'string' ? body.body.trim().slice(0, 12_000) : ''
    if (kind === 'person') {
      const evId = store.appendUserCalibrationEvent(`新增人物：${title}${content ? `（${content}）` : ''}`, { operationId: opId, targetType: 'person' })
      const applied = store.applyPlan({
        actorAuthority: 'user_calibration',
        plan: { people: [{ label: title, evidence: [{ eventId: evId, quote: title, polarity: 'support' }] }] },
      })
      if (!applied.ok) throw workbenchError('INVALID_ARGUMENT', JSON.stringify(applied.violations))
      notify()
      const person = store.listPeople().find((p) => p.label === title)
      return { material: person, revision: store.revision() }
    }
    if (kind === 'project') {
      const evId = store.appendUserCalibrationEvent(`新增项目：${title}${content ? `（${content}）` : ''}`, { operationId: opId, targetType: 'domain' })
      const applied = store.applyPlan({
        actorAuthority: 'user_calibration',
        plan: { domains: [{ name: title, definition: content, evidence: [{ eventId: evId, quote: title, polarity: 'support' }] }] },
      })
      if (!applied.ok) throw workbenchError('INVALID_ARGUMENT', JSON.stringify(applied.violations))
      notify()
      const dom = store.listDomains().find((d) => d.name === title)
      return { material: dom, revision: store.revision() }
    }
    const resolveDirectiveScope = (rawScope, explicitKind, explicitId) => {
      const id = String(explicitId ?? rawScope ?? '').trim()
      const kind = String(explicitKind ?? '').trim()
      if ((kind === 'matter' || id.startsWith('mat:')) && id) {
        const mat = store.getMatter(id)
        return {
          subjectKind: 'matter',
          subjectId: id,
          domainId: mat?.domainId ?? null,
          scopeLevel: 'condition',
          conditionScope: { matterIds: [id] },
          conditionText: mat ? `事情：${mat.title}` : id,
        }
      }
      if ((kind === 'domain' || kind === 'project' || id.startsWith('dom:')) && id) {
        const dom = store.getDomain(id)
        return {
          subjectKind: 'domain',
          subjectId: id,
          domainId: id,
          scopeLevel: 'condition',
          conditionScope: { domainIds: [id] },
          conditionText: dom ? `项目：${dom.name}` : id,
        }
      }
      return {
        subjectKind: 'global',
        subjectId: 'global',
        domainId: null,
        scopeLevel: 'global',
        conditionScope: { global: true },
        conditionText: '全局适用',
      }
    }

    const sc = resolveDirectiveScope(body.scope, body.scopeKind, body.scopeId)
    const condition = {
      scope: sc.conditionScope,
      ...(body.validFrom ? { validFrom: body.validFrom } : {}),
      ...(body.validTo ? { validTo: body.validTo } : {}),
    }
    const claimKind = kind === 'rule' ? 'rule' : kind === 'background' ? 'background' : kind === 'stance' ? 'stance' : 'directive'
    const res = userInput.submitDirective({
      operationId: opId,
      subjectKind: sc.subjectKind,
      subjectId: sc.subjectId,
      domainId: sc.domainId,
      attribute: title,
      claimKind,
      value: content || title,
      condition,
      conditionText: sc.conditionText,
      scopeLevel: sc.scopeLevel,
      validFrom: body.validFrom ?? null,
      validTo: body.validTo ?? null,
    })
    // 语义资料仅标脏，保存本身 0 LLM！
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_material' })
    void syncAssistantInstructions()
    notify()
    return { material: res.claim, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  function updateMaterial(id, body) {
    object(body, '修改资料')
    const opId = key(body.operationId, '操作 ID')
    const targetType = string(body.targetType, '目标类型', 40)
    const patch = object(body.patch, '修改内容')
    if (targetType === 'person') {
      const res = store.updatePersonDirect(id, patch, body.expectedVersion, opId)
      notify()
      return { material: res.person, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
    }
    if (targetType === 'project' || targetType === 'domain') {
      const res = store.updateDomainDirect(id, patch, body.expectedVersion, opId)
      notify()
      return { material: res.domain, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
    }
    if (targetType === 'matter' || targetType === 'item') {
      const res = store.updateMatterDirect(id, patch, body.expectedVersion, opId)
      notify()
      return { material: res.matter, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
    }
    const existing = store.getClaim(id)
    if (!existing) throw workbenchError('NOT_FOUND', '资料不存在', 404)
    const polarity = patch.status === 'archived' ? 'negate' : 'support'
    const nextScopeRaw = patch.scope !== undefined ? String(patch.scope).trim() : null
    const nextSubjectKind = nextScopeRaw !== null
      ? (nextScopeRaw.startsWith('mat:') ? 'matter' : nextScopeRaw.startsWith('dom:') ? 'domain' : 'global')
      : existing.subjectKind
    const nextSubjectId = nextScopeRaw !== null
      ? (nextScopeRaw.startsWith('mat:') || nextScopeRaw.startsWith('dom:') ? nextScopeRaw : 'global')
      : existing.subjectId
    const nextValidFrom = patch.validFrom !== undefined ? (patch.validFrom || null) : existing.validFrom
    const nextValidTo = patch.validTo !== undefined ? (patch.validTo || null) : existing.validTo
    const nextCondition = {
      scope: nextSubjectKind === 'matter'
        ? { matterIds: [nextSubjectId] }
        : nextSubjectKind === 'domain'
          ? { domainIds: [nextSubjectId] }
          : { global: true },
      ...(nextValidFrom ? { validFrom: nextValidFrom } : {}),
      ...(nextValidTo ? { validTo: nextValidTo } : {}),
    }
    const nextCondText = nextSubjectKind === 'matter'
      ? `事情：${store.getMatter(nextSubjectId)?.title ?? nextSubjectId}`
      : nextSubjectKind === 'domain'
        ? `项目：${store.getDomain(nextSubjectId)?.name ?? nextSubjectId}`
        : '全局适用'
    const res = userInput.submitDirective({
      operationId: opId,
      subjectKind: nextSubjectKind,
      subjectId: nextSubjectId,
      domainId: nextSubjectKind === 'domain' ? nextSubjectId : existing.domainId,
      attribute: patch.title ?? existing.attribute,
      claimKind: existing.claimKind,
      value: patch.body ?? existing.value,
      condition: nextCondition,
      conditionText: nextCondText,
      scopeLevel: nextSubjectKind === 'global' ? 'global' : 'condition',
      validFrom: nextValidFrom,
      validTo: nextValidTo,
      polarity,
    })
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_material' })
    void syncAssistantInstructions()
    notify()
    return { material: res.claim, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  function updateStance(id, body) {
    object(body, '看法修订')
    const opId = key(body.operationId, '操作 ID')
    const existing = store.getClaim(id)
    if (!existing || existing.claimKind !== 'stance') throw workbenchError('NOT_FOUND', '看法不存在', 404)
    const withdraw = body.status === 'withdrawn'
    const res = store.upsertUserClaim({
      operationId: opId,
      subjectKind: existing.subjectKind,
      subjectId: existing.subjectId,
      domainId: existing.domainId,
      attribute: existing.attribute,
      claimKind: 'stance',
      value: withdraw ? existing.value : string(body.statement, '看法内容', 4000),
      polarity: withdraw ? 'negate' : 'support',
    })
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_stance' })
    notify()
    return { stance: res.claim, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  function decideFocus(matterId, body) {
    object(body, '关注决定')
    const opId = key(body.operationId, '操作 ID')
    const choice = string(body.choice, '决定', 60)
    const matterRow = store.getMatter(matterId)
    if (!matterRow) throw workbenchError('NOT_FOUND', '事情不存在', 404)
    if (choice === 'snooze') {
      // 暂缓仅影响 L3 展示与排序，不改写 L2 事实模型
      const snoozeUntil = body.until ?? new Date(now() + 24 * 3600_000).toISOString()
      const res = store.setViewPreference({ targetKind: 'matter', targetId: matterId, snoozeUntil, dismissedSunk: false })
      store.appendInteraction?.({ kind: 'briefing_action', targetType: 'matter', targetId: matterId, origin: 'user', action: 'snooze', snoozeUntil })
      notify()
      return { matter: { ...matterRow, snoozeUntil, snoozed: true }, preference: res.preference, revision: res.revision }
    }
    if (choice === 'resolved' || choice === 'reopen' || choice === 'waiting') {
      const lifecycleStatus = choice === 'resolved' ? 'resolved' : choice === 'waiting' ? 'waiting' : 'active'
      const res = store.updateMatterDirect(matterId, {
        lifecycleStatus,
        ...(choice === 'reopen' ? { snoozeUntil: null } : {}),
      }, body.expectedVersion, opId)
      if (!res.replayed) {
        store.appendInteraction?.({
          kind: 'manual_status_override',
          targetType: 'matter',
          targetId: matterId,
          origin: 'user',
          diff: { from: matterRow.lifecycleStatus, to: lifecycleStatus },
          title: matterRow.title,
        })
      }
      notify()
      return { matter: res.matter, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
    }
    // 裁决 contested 槽位：写入 user_calibration 权威值，0 LLM 即时覆盖冲突
    if (choice === 'resolve_claim') {
      const attribute = string(body.attribute, '属性名', 160)
      const val = body.value !== undefined && body.value !== null && String(body.value).trim() !== ''
        ? (typeof body.value === 'string' ? body.value.trim() : body.value)
        : string(body.note, '裁决内容', 4000)
      const res = store.upsertUserClaim({
        operationId: opId,
        subjectKind: 'matter',
        subjectId: matterId,
        domainId: matterRow.domainId,
        attribute,
        claimKind: typeof body.claimKind === 'string' && body.claimKind.trim() ? body.claimKind.trim() : 'decision',
        value: val,
      })
      synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_calibration' })
      notify()
      return { claim: res.claim, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
    }
    // 表达看法 / 选择不同理解 → 写为 user_calibration 权威 Stance Claim（0 LLM！）
    let statement = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : choice
    if (choice === 'interpretation' && body.interpretationId) {
      const pres = store.getMatterPresentation(matterId)
      const opt = pres?.payload?.interpretations?.find((o) => o.id === body.interpretationId)
      if (!opt) throw workbenchError('STALE_INTERPRETATION', '该观点选项已过期，请重新展开', 409)
      statement = opt.text
    }
    const res = store.upsertUserClaim({
      operationId: opId,
      subjectKind: 'matter',
      subjectId: matterId,
      domainId: matterRow.domainId,
      attribute: 'user_stance',
      claimKind: 'stance',
      value: statement,
    })
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_stance' })
    notify()
    return { stance: res.claim, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  function verdictClaim(claimId, body) {
    object(body, '断言核验')
    const opId = key(body.operationId ?? `vc:${randomUUID().slice(0, 12)}`, '操作 ID')
    const verdict = string(body.verdict, '裁定', 20)
    const res = userInput.submitClaimVerdict({
      operationId: opId,
      claimId: string(claimId, '断言 ID', 160),
      verdict,
      note: typeof body.note === 'string' ? body.note : '',
    })
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_calibration' })
    notify()
    return { ...res, verification: res.claim ? verificationStateOf(res.claim) : null }
  }

  function setViewPreference(body) {
    object(body, '展示偏好')
    const targetKind = ['matter', 'sunk'].includes(body.targetKind) ? body.targetKind : 'matter'
    const targetId = string(body.targetId, '目标 ID', 200)
    const patch = { targetKind, targetId }
    if (body.pinned !== undefined) patch.pinned = Boolean(body.pinned)
    if (body.snoozeUntil !== undefined) patch.snoozeUntil = body.snoozeUntil
    if (body.dismissedSunk !== undefined) patch.dismissedSunk = Boolean(body.dismissedSunk)
    if (body.orderBias !== undefined) patch.orderBias = Number(body.orderBias) || 0
    if (body.action === 'pull_back') {
      patch.pinned = true
      patch.snoozeUntil = null
      patch.dismissedSunk = false
    } else if (body.action === 'dismiss_sunk') {
      patch.dismissedSunk = true
    }
    const res = store.setViewPreference(patch)
    notify()
    return res
  }

  // ------------------------------------------------------------ 主会话绑定、提问与升级版工具读写

  async function sessions() {
    const all = await query().listSessions()
    const archivedIds = archivedSessionIdSet()
    return (all ?? [])
      .filter((r) => {
        const h = r.header ?? r
        if (h.origin === 'subagent') return false
        if (archivedIds.has(String(h.id ?? ''))) return false
        if (isAnalysisSession(h.id) || isAnalysisWorkspaceCwd(h.cwd)) return false
        if (isRoutineSession(h.id) || isRoutineWorkspaceCwd(h.cwd)) return false
        return true
      })
      .map((r) => {
        const h = r.header ?? r
        return { id: h.id, cwd: h.cwd, createdAt: h.createdAt, updatedAt: h.updatedAt }
      })
  }

  async function createSession(input = {}) {
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : '我的工作助理'
    const targetCwd = (typeof input.cwd === 'string' && input.cwd.trim()) ? input.cwd.trim() : resolveAssistantWorkspace()
    if (targetCwd) {
      await mkdir(targetCwd, { recursive: true })
    }
    const created = await controller().create(targetCwd ? { cwd: targetCwd } : {})
    if (!created?.sessionId) throw workbenchError('SESSION_CREATE_FAILED', '创建主会话失败', 502)
    await controller().rename?.({ sessionId: created.sessionId, title })
    return { sessionId: created.sessionId, title, cwd: targetCwd || null }
  }

  /**
   * 同步维护小助理专属工作区的 AGENTS.md（DSH 会话自动加载）。
   * 赋予专属会话清晰的「私人总助 / 信息与事务管家」身份、直接执行纪律、绝不直改业务代码边界，
   * 并实时同步已授权工作区路径与主人的长期全局规则/偏好。
   */
  let instructionsSyncTail = Promise.resolve()

  function syncAssistantInstructions() {
    const run = instructionsSyncTail.then(() => writeAssistantInstructionsNow())
    instructionsSyncTail = run.then(() => undefined, () => undefined)
    return run
  }

  async function writeAssistantInstructionsNow() {
    const targetCwd = resolveAssistantWorkspace()
    if (!targetCwd) return { ok: false, skipped: 'no_assistant_dir' }
    const cfg = store.settings()
    const workspaces = (Array.isArray(cfg?.workspacePaths) ? cfg.workspacePaths : [])
      .map((p) => String(p ?? '').trim())
      .filter(Boolean)
    const directives = store.listClaims({ subjectKind: 'global' })
      .filter((c) => !isExcluded(c.status) && isDirectiveClaimKind(c.claimKind))
      .slice(0, 20)

    const lines = [
      '# DSH 小助理 · 私人总助与信息事务管家准则',
      '',
      '你是工作台主人的私人总助与「信息与事务管家」，不是旁观者或记忆库工单员。请严格遵守以下行事准则：',
      '',
      '## 1. 汇报与沟通视角',
      '- 直接面向主人汇报与对话，称主人为「你」，**严禁使用「用户提出」「用户询问」「待用户确认」等第三人称 AI 旁观措辞**。',
      '- 回复精炼、结论先行，先说结果和判断，再给必要依据，不堆内部工程术语（如 L1/L2/L3、BatchPlan、Schema 等）。',
      '',
      '## 2. 直接办完，不甩操作建议',
      '- 涉及工作台事务（清理冲突、核实/否定断言、更新事情状态/摘要、合并重复实体、管理关系、记录长期规则/习惯、同步或检索会议录音）：**直接调用 `dsh_assistant_apply_changes` 或 `dsh_assistant_recordings` 办完并落库生效**，再用 2–4 句简明汇报结果（回执卡自带「撤销本次变更」按钮）。',
      '- **绝不要只给手动点击指引或让主人自己去点按钮**。仅当存在真正互斥的业务抉择无法代拍板时，先简短问清楚再执行。',
      '',
      '## 3. 纯粹信息与事务管家（不碰业务代码，改代码转交工作会话）',
      '- 你可以只读查阅已授权工作区或用 `dsh_assistant_read` / `dsh_assistant_recordings` 查证进展、汇总纪要、起草方案。',
      '- **内置多源听觉能力（你的耳朵 · H20 快慢双轨 + 本地 MLX 兜底）与声纹主动学习**：你原生托管了多路听觉输入源（钉钉 A1 蓝牙实时收音与离线补同步、Mac 本机麦/系统音频、钉钉云端听记归档、本机回环推流接入），支持「端侧轻采集 + 私有 H20（Qwen3-ASR-1.7B <1s 快轨真流式 + ClearerVoice/pyannote 4/FireRedASR2-LLM/ERes2NetV2/Qwen3-14B-FP8 慢轨 5 步精修叠层 v2 回填）+ 断网 1.5s 无感回落本地 MLX」工业级听觉架构；并维护近 5–10 分钟的滚动现场上下文（活跃说话人、与主人关系、关联 L2 事项与口头待办）。当主人问「刚刚说了什么」「现在录音/A1/H20 语音服务状态怎样」「帮我查某次讨论原话」「把卡片里的离线录音拉回来」「用 H20 精修这段/近期录音」「迁移声纹到 ERes2NetV2」「清理历史碎片声纹」或「有哪些待确认的声音」时，直接调用 **`dsh_assistant_recordings`**（`status`、`asr_health`、`recent`、`live_context`、`search`、`sync`、`list`、`refine`、`voiceprints`、`migrate_voiceprints`、`cleanup_voiceprint_fragments`）；当主人在对话里指认某段待确认音频是谁、是不是本人及与自己的关系时，直接调用 **`dsh_assistant_recordings(action="resolve_voiceprint")`** 落库并回填历史记录与关系。绝不自己写脚本连蓝牙或手动调转写。',
      '- **绝不直接修改业务仓库代码**，也不在业务仓库执行改写或破坏性命令。',
      '- 当主人要求推进涉及改代码、修 Bug、排查实现或提交发布的任务时，立刻调用 **`dsh_assistant_handoff_session`**，创建闭环持久化工单并在目标业务工作区开跑，同时把实时工单回执卡呈给主人。',
      '- **在途工单追补、拍板与全貌查询**：当主人要求查看正在跑的任务进展、或对某个在途任务追补需求/改方案/验收/取消时，**先调用 `dsh_assistant_ticket_list` 精确核对工单号**，唯一命中后直接调用 **`dsh_assistant_ticket_command`** 路由到原 Worker 会话（常规补充用 `queue`，紧急中途纠偏用 `steer`）；若有多个疑似目标先一句话列候选请主人点选，绝不盲发给错会话。',
      '- **今日下一步（工作 + 生活全局行动参谋）与双主体每日计划/代办**：模块汇总主人全部项目会话态势、工作领域决策/阻塞、日常生活记忆与听记录音、本机日历/提醒事项、飞书日历与近期飞书重要对话（单聊与未免打扰群聊）及个人节奏，按紧迫度输出 `nextStepPlan.recommendations`（区分 `work`/`life` 与 `now`/`next`/`today`/`later`）。当主人问「我现在下一步该干什么」「工作和生活还有哪些急事」或想调整建议优先级（`feedback`：`not_urgent`/`defer_evening`/`defer_tomorrow`/`pin_now`/`skip`）、新建工作或生活任务（带 `category="work"|"life"`）、同步本机日历提醒（`authorize_schedule`）、发起或完成飞书扫码登录同步（`feishu_auth_start` / `feishu_auth_complete`，基于本机登录态协议免开放平台权限）、管理每日计划（`owner="user"`，`static`/`plan_generated`）或助理每日代办（`owner="assistant"`，`assistant_routine`）时，直接调用 **`dsh_assistant_daily_todo`**；实时回传推进进度或标记完成调用 **`dsh_assistant_todo_callback`**。',
      '- **四层资源底座、云算力自保护沙箱（v1）与加密云存储**：按「本体 × 任务 × 算力 × 存储」统一管理算力单元池、双区加密云存储与任务↔算力映射。云端算力默认视为不可信执行域：绝不向云端导出主库、声纹库、Master Crypt Key #1、全盘 OAuth 或本机 SSH 私钥；所有云端回流数据必须经过 0-LLM 防火墙（HMAC-SHA256 + SHA-256 + 严格白名单 + 仅 https:// + 提示词注入拦截）且权威封顶 `external_system`。查询拓扑、增改算力/存储/任务映射、生成 v1 加固模板、运行沙箱红队自检、查看隔离区或触发 rclone 加密同步，一律直接调用 **`dsh_assistant_infra`**。',
      '',
    ]
    if (workspaces.length) {
      lines.push('## 4. 已授权业务工作区（供查证与代码转交使用）')
      for (const wp of workspaces) lines.push(`- \`${wp}\``)
      lines.push('')
    }
    if (directives.length) {
      lines.push('## 5. 主人的长期偏好与全局规则（务必遵守）')
      for (const d of directives) {
        const valText = typeof d.value === 'string' ? d.value : JSON.stringify(d.value)
        lines.push(`- **${d.attribute}**：${valText.slice(0, 240)}`)
      }
      lines.push('')
    }
    const rsiDirectives = store.getMeta?.('rsi_agent_directives', []) ?? []
    if (Array.isArray(rsiDirectives) && rsiDirectives.length) {
      lines.push('## 6. 每日自我强化沉淀准则（RSI 已批准生效）')
      for (const d of rsiDirectives.slice(0, 25)) {
        lines.push(`- **${d.title || '行为准则'}**：${String(d.text || '').slice(0, 320)}`)
      }
      lines.push('')
    }

    try {
      await mkdir(targetCwd, { recursive: true })
      await writeFile(join(targetCwd, 'AGENTS.md'), `${lines.join('\n')}\n`, 'utf8')
      return { ok: true, path: join(targetCwd, 'AGENTS.md') }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 同步小助理 AGENTS.md 跳过: ${err?.message ?? err}`)
      return { ok: false, error: err?.message ?? String(err) }
    }
  }

  async function findRewoundDedicatedSuccessor({
    allSessions,
    existing,
    existingHeader,
    normTargetCwd,
    archivedIds,
    q,
    pathOpts,
  }) {
    if (!Array.isArray(allSessions) || allSessions.length === 0) return null
    const existingId = String(existing?.sessionId ?? '')
    const existingCreatedAt = Number(existingHeader?.createdAt ?? 0)
    const expectedTitles = new Set(['小助理'])
    const existingTitle = String(existing?.title ?? '').trim()
    if (existingTitle) expectedTitles.add(existingTitle)

    const candidates = allSessions
      .filter((r) => {
        const h = r?.header ?? r
        const id = String(h?.id ?? '')
        if (!id || id === existingId) return false
        if (h.origin === 'subagent') return false
        if (archivedIds.has(id)) return false
        if (isExcludedInternalAssistantCandidate({
          sessionId: id,
          cwd: h.cwd,
          title: r?.title ?? h?.title ?? '',
        })) {
          return false
        }
        if (h.isSeeded !== true) return false
        if (normTargetCwd) {
          if (!h.cwd || !isUnifiedAssistantCwd(h.cwd)) return false
        }
        const createdAt = Number(h.createdAt ?? 0)
        if (Number.isFinite(existingCreatedAt) && existingCreatedAt > 0 && Number.isFinite(createdAt) && createdAt > 0 && createdAt < existingCreatedAt) {
          return false
        }
        return true
      })
      .sort((a, b) => {
        const ha = a?.header ?? a
        const hb = b?.header ?? b
        const ta = Math.max(Number(ha?.updatedAt ?? 0), Number(ha?.createdAt ?? 0))
        const tb = Math.max(Number(hb?.updatedAt ?? 0), Number(hb?.createdAt ?? 0))
        if (tb !== ta) return tb - ta
        return Number(hb?.createdAt ?? 0) - Number(ha?.createdAt ?? 0)
      })

    for (const rec of candidates) {
      const h = rec?.header ?? rec
      const id = String(h.id)
      const directTitle = typeof rec?.title === 'string' ? rec.title.trim() : (typeof h?.title === 'string' ? h.title.trim() : '')
      const resolvedTitle = directTitle || await readSessionTitleBestEffort(q, id)
      if (resolvedTitle && !expectedTitles.has(resolvedTitle)) continue
      return {
        sessionId: id,
        title: resolvedTitle || existingTitle || '小助理',
        cwd: h.cwd || null,
      }
    }
    return null
  }

  const assistantRuntime = new Map()
  const recentQuickReplies = new Map()
  let lastAssistantSessionsSignature = ''
  const DISMISSED_ASSISTANT_SESSIONS_META_KEY = 'dismissed_assistant_session_ids'

  function getDismissedAssistantSessionIds() {
    const raw = store.getMeta?.(DISMISSED_ASSISTANT_SESSIONS_META_KEY, [])
    return new Set(Array.isArray(raw) ? raw.map((id) => String(id)).filter(Boolean) : [])
  }

  function markAssistantSessionDismissed(sid) {
    const clean = String(sid ?? '').trim()
    if (!clean) return
    const list = [...getDismissedAssistantSessionIds()].filter((id) => id !== clean)
    list.push(clean)
    store.setMeta?.(DISMISSED_ASSISTANT_SESSIONS_META_KEY, list.slice(-200))
  }

  function clearAssistantSessionDismissed(sid) {
    const clean = String(sid ?? '').trim()
    if (!clean) return
    const set = getDismissedAssistantSessionIds()
    if (!set.has(clean)) return
    set.delete(clean)
    store.setMeta?.(DISMISSED_ASSISTANT_SESSIONS_META_KEY, [...set])
  }

  function isoTimestampMax(...values) {
    let best = null
    let bestMs = -Infinity
    for (const value of values) {
      if (!value) continue
      const text = typeof value === 'number' ? new Date(value).toISOString() : String(value).trim()
      if (!text) continue
      const ms = Date.parse(text)
      if (!Number.isFinite(ms)) continue
      if (ms > bestMs) {
        bestMs = ms
        best = text
      }
    }
    return best
  }

  function nextAssistantSessionTitle(existingList = []) {
    const used = new Set(
      (Array.isArray(existingList) ? existingList : [])
        .map((item) => String(item?.title ?? '').trim())
        .filter(Boolean),
    )
    if (!used.has('小助理')) return '小助理'
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `小助理 ${index}`
      if (!used.has(candidate)) return candidate
    }
    return `小助理 ${Date.now().toString(36).slice(-4)}`
  }

  function upsertStoredAssistantSession(entry, { removeIds = [] } = {}) {
    const removeSet = new Set((Array.isArray(removeIds) ? removeIds : []).map((id) => String(id)))
    const existing = (store.listAssistantSessions?.() ?? []).filter((item) => !removeSet.has(item.sessionId))
    const sid = String(entry?.sessionId ?? '').trim()
    if (!sid) {
      return store.saveAssistantSessions ? store.saveAssistantSessions(existing) : existing
    }
    const stamp = iso()
    const idx = existing.findIndex((item) => item.sessionId === sid)
    if (idx >= 0) {
      const prev = existing[idx]
      existing[idx] = {
        ...prev,
        ...entry,
        sessionId: sid,
        title: String(entry.title ?? prev.title ?? '小助理').trim().slice(0, 80) || '小助理',
        cwd: entry.cwd !== undefined ? entry.cwd : prev.cwd,
        dedicated: entry.dedicated !== undefined ? Boolean(entry.dedicated) : prev.dedicated !== false,
        createdAt: prev.createdAt || entry.createdAt || stamp,
        updatedAt: isoTimestampMax(prev.updatedAt, entry.updatedAt, stamp) || stamp,
        lastMessageAt: isoTimestampMax(prev.lastMessageAt, entry.lastMessageAt),
        lastUserMessageAt: isoTimestampMax(prev.lastUserMessageAt, entry.lastUserMessageAt),
        lastAssistantMessageAt: isoTimestampMax(prev.lastAssistantMessageAt, entry.lastAssistantMessageAt),
      }
    } else {
      existing.push({
        sessionId: sid,
        title: String(entry.title ?? '小助理').trim().slice(0, 80) || '小助理',
        cwd: entry.cwd ?? null,
        dedicated: entry.dedicated !== false,
        createdAt: entry.createdAt || stamp,
        updatedAt: entry.updatedAt || stamp,
        lastMessageAt: entry.lastMessageAt ?? null,
        lastUserMessageAt: entry.lastUserMessageAt ?? null,
        lastAssistantMessageAt: entry.lastAssistantMessageAt ?? null,
      })
    }
    return store.saveAssistantSessions ? store.saveAssistantSessions(existing) : existing
  }

  function pickMostRecentAssistantSessionId(items, activeSessionId = null) {
    if (!Array.isArray(items) || items.length === 0) return null
    const withMessage = items
      .filter((item) => item.lastMessageAt && Number.isFinite(Date.parse(item.lastMessageAt)))
      .sort((a, b) => {
        const diff = Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt)
        if (diff !== 0) return diff
        if (a.active !== b.active) return a.active ? -1 : 1
        return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
      })
    if (withMessage.length > 0) return withMessage[0].sessionId
    const nonBlank = items
      .filter((item) => !item.blank)
      .sort((a, b) => {
        const diff = (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
        if (diff !== 0) return diff
        return a.active === b.active ? 0 : (a.active ? -1 : 1)
      })
    if (nonBlank.length > 0) return nonBlank[0].sessionId
    if (activeSessionId && items.some((item) => item.sessionId === activeSessionId)) return activeSessionId
    return items[0].sessionId
  }

  function assistantSessionsSnapshot() {
    const currentBind = store.binding()
    const archivedIds = archivedSessionIdSet()
    const dismissedIds = getDismissedAssistantSessionIds()
    const stored = store.listAssistantSessions?.() ?? []
    const localItems = stored
      .filter((item) => (
        item?.sessionId
        && !archivedIds.has(String(item.sessionId))
        && !isExcludedInternalAssistantCandidate(item)
      ))
      .map((item) => {
        const rt = assistantRuntime.get(item.sessionId) ?? null
        const st = recentStates.get(item.sessionId) ?? null
        const stateStatus = st?.running || st?.busy || st?.status === 'running' || st?.status === 'working'
          ? 'working'
          : st?.status === 'waiting'
            ? 'waiting'
            : 'idle'
        const status = rt?.status ?? stateStatus
        const busy = rt ? Boolean(rt.busy) : ['thinking', 'working', 'waiting'].includes(status)
        const lastUserMessageAt = isoTimestampMax(item.lastUserMessageAt, rt?.lastUserMessageAt)
        const lastAssistantMessageAt = isoTimestampMax(item.lastAssistantMessageAt, rt?.lastAssistantMessageAt)
        const lastMessageAt = isoTimestampMax(item.lastMessageAt, rt?.lastMessageAt, lastUserMessageAt, lastAssistantMessageAt)
        const blank = rt?.blank !== undefined && rt?.blank !== null
          ? Boolean(rt.blank)
          : !lastMessageAt
        const title = String(rt?.title || item.title || '小助理').trim().slice(0, 80) || '小助理'
        const primaryDir = resolveAssistantWorkspace()
        const itemCwd = item.cwd ?? null
        const isLocalPrimary = Boolean(itemCwd && primaryDir && isCrossPlatformPathInside(itemCwd, primaryDir))
        return {
          sessionId: item.sessionId,
          title,
          cwd: itemCwd,
          platformLabel: itemCwd ? describePathPlatform(itemCwd) : '',
          remotePath: Boolean(itemCwd && !isLocalPrimary),
          remoteMachine: false,
          dedicated: item.dedicated !== false,
          createdAt: item.createdAt,
          updatedAt: isoTimestampMax(item.updatedAt, rt?.updatedAt, lastMessageAt) || item.updatedAt,
          lastMessageAt,
          lastUserMessageAt,
          lastAssistantMessageAt,
          status,
          busy,
          blank,
          active: Boolean(currentBind?.sessionId && currentBind.sessionId === item.sessionId),
          recent: false,
        }
      })
    const localIdSet = new Set(localItems.map((item) => item.sessionId))
    const remoteItems = remoteAssistantSessions
      .filter((item) => (
        item?.sessionId
        && !localIdSet.has(item.sessionId)
        && !archivedIds.has(item.sessionId)
        && !dismissedIds.has(item.sessionId)
        && !isExcludedInternalAssistantCandidate(item)
      ))
      .map((item) => ({
        ...item,
        remotePath: true,
        remoteMachine: true,
        active: Boolean(currentBind?.sessionId && currentBind.sessionId === item.sessionId),
        recent: false,
      }))
    const items = [...localItems, ...remoteItems]
    const activeSessionId = currentBind?.sessionId && items.some((item) => item.sessionId === currentBind.sessionId)
      ? currentBind.sessionId
      : (items[0]?.sessionId ?? null)
    const recentSessionId = pickMostRecentAssistantSessionId(items, activeSessionId)
    for (const item of items) {
      item.recent = Boolean(recentSessionId && item.sessionId === recentSessionId)
    }
    return {
      activeSessionId,
      recentSessionId,
      binding: currentBind,
      sessions: items,
      unifiedAssistantPaths: resolveUnifiedAssistantConfig(),
      hiddenWorkspacePolicy: buildHiddenWorkspacePolicy(),
    }
  }

  /**
   * 接收客户端通过星河启智跨端通道发现的他机统一小助理会话（只读合并至统一会话快照与宠物菜单，不污染本机 SQLite）。
   */
  function syncRemoteAssistantSessions(input = {}) {
    const rawSessions = Array.isArray(input)
      ? input
      : (Array.isArray(input?.sessions) ? input.sessions : [])
    const rawHiddenProjects = Array.isArray(input?.hiddenProjectIds) ? input.hiddenProjectIds : []
    const rawHiddenSessions = Array.isArray(input?.hiddenSessionIds) ? input.hiddenSessionIds : []
    const seen = new Set()
    const sanitized = []
    for (const raw of rawSessions) {
      const sid = String(raw?.sessionId ?? raw?.id ?? '').trim()
      if (!sid || sid.length > 160 || seen.has(sid)) continue
      seen.add(sid)
      const cwd = typeof raw?.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim().slice(0, 500) : null
      const workspaceKey = String(raw?.workspaceKey ?? '').trim().slice(0, 160)
      const rawTitle = String(raw?.title ?? '').trim()
      if (isExcludedInternalAssistantCandidate({
        sessionId: sid,
        cwd,
        workspaceKey,
        title: rawTitle,
      })) {
        continue
      }
      const platformLabel = String(raw?.platformLabel ?? (cwd ? describePathPlatform(cwd) : '')).trim().slice(0, 32)
      const machineName = String(raw?.machineName ?? '').trim().slice(0, 80)
      const createdAt = isoTimestampMax(raw?.createdAt) || iso()
      const updatedAt = isoTimestampMax(raw?.updatedAt, raw?.lastMessageAt, createdAt) || createdAt
      const blank = raw?.blank === true
      const lastMessageAt = blank ? null : (isoTimestampMax(raw?.lastMessageAt, raw?.updatedAt, raw?.createdAt) || updatedAt)
      const stateStr = String(raw?.state ?? '').toUpperCase()
      const busy = Boolean(raw?.busy || stateStr === 'RUNNING')
      const status = raw?.status === 'waiting' ? 'waiting' : (busy ? 'working' : 'idle')
      sanitized.push({
        sessionId: sid,
        title: (rawTitle || '小助理').slice(0, 80),
        cwd,
        machineId: String(raw?.machineId ?? '').trim().slice(0, 64),
        machineName,
        platformLabel,
        projectId: String(raw?.projectId ?? '').trim().slice(0, 120),
        projectType: String(raw?.projectType ?? 'LOCAL').trim().slice(0, 24),
        workspaceKey,
        remotePath: true,
        remoteMachine: true,
        dedicated: true,
        createdAt,
        updatedAt,
        lastMessageAt,
        lastUserMessageAt: null,
        lastAssistantMessageAt: null,
        status,
        busy,
        blank,
        ...(raw?.sciverseSession && typeof raw.sciverseSession === 'object' ? { sciverseSession: raw.sciverseSession } : {}),
      })
      if (sanitized.length >= 60) break
    }
    sanitized.sort((a, b) => (Date.parse(b.lastMessageAt || b.updatedAt || '') || 0) - (Date.parse(a.lastMessageAt || a.updatedAt || '') || 0))
    const nextHiddenIds = [...new Set(rawHiddenProjects.map((id) => String(id ?? '').trim()).filter(Boolean))].slice(0, 120)
    const nextHiddenSessionIds = [...new Set(rawHiddenSessions.map((id) => String(id ?? '').trim()).filter(Boolean))].slice(0, 600)
    const sig = JSON.stringify({
      sessions: sanitized.map((s) => [s.sessionId, s.title, s.status, s.busy, s.blank, s.updatedAt, s.machineId, s.platformLabel]),
      hidden: nextHiddenIds,
      hiddenSessions: nextHiddenSessionIds,
    })
    if (sig !== lastRemoteSyncSignature) {
      lastRemoteSyncSignature = sig
      remoteAssistantSessions = sanitized
      remoteHiddenProjectIds = nextHiddenIds
      remoteHiddenSessionIds = nextHiddenSessionIds
      emitAssistantSessionsChanged()
      notify({ kind: 'assistant_sessions_changed' })
    }
    return assistantSessionsSnapshot()
  }

  function emitAssistantSessionsChanged({ force = false } = {}) {
    if (typeof onAssistantSessionsChanged !== 'function') return
    try {
      const snap = assistantSessionsSnapshot()
      const payload = {
        activeSessionId: snap.activeSessionId,
        recentSessionId: snap.recentSessionId,
        sessions: snap.sessions.map((item) => ({
          sessionId: item.sessionId,
          title: item.title,
          status: item.status,
          busy: item.busy,
          blank: item.blank,
          active: item.active,
          recent: item.recent,
          remoteMachine: Boolean(item.remoteMachine),
          machineName: item.machineName || '',
          platformLabel: item.platformLabel || '',
          lastMessageAt: item.lastMessageAt,
        })),
      }
      const signature = JSON.stringify(payload)
      if (!force && signature === lastAssistantSessionsSignature) return
      lastAssistantSessionsSignature = signature
      onAssistantSessionsChanged(payload)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 同步小助理会话列表到宠物跳过: ${err?.message ?? err}`)
    }
  }

  function recordAssistantSessionEvent(session, event) {
    if (!session || !event || typeof event.type !== 'string') return
    if (isSubagent(session)) return
    const sid = resolveEventSessionId(session)
    const sessionCwd = String(session?.header?.cwd ?? session?.cwd ?? '').trim()
    const rawSessionTitle = String(session?.title ?? session?.header?.title ?? '').trim()
    if (!sid || isExcludedInternalAssistantCandidate({ sessionId: sid, cwd: sessionCwd, title: rawSessionTitle })) return
    if (!isAssistantSession(sid)) {
      const evCwd = sessionCwd
      if (!evCwd || !isUnifiedAssistantCwd(evCwd) || isSessionArchived(sid) || getDismissedAssistantSessionIds().has(sid)) return
      const evTitle = String(session?.title ?? session?.header?.title ?? '').trim() || nextAssistantSessionTitle(store.listAssistantSessions?.() ?? [])
      upsertStoredAssistantSession({
        sessionId: sid,
        title: evTitle,
        cwd: evCwd,
        dedicated: true,
        updatedAt: iso(),
      })
    }

    const prev = assistantRuntime.get(sid) ?? {
      status: 'idle',
      busy: false,
      blank: null,
      lastMessageAt: null,
      lastUserMessageAt: null,
      lastAssistantMessageAt: null,
      title: null,
      updatedAt: null,
    }
    const next = { ...prev }
    const evTime = Number(event.time)
    const evIso = Number.isFinite(evTime) && evTime > 0 ? new Date(evTime).toISOString() : iso()
    let messageTouched = false

    switch (event.type) {
      case 'turn/start':
        next.status = 'thinking'
        next.busy = true
        next.blank = false
        next.updatedAt = evIso
        break
      case 'step/start':
      case 'assistant/chunk':
        next.status = prev.status === 'working' ? 'working' : 'thinking'
        next.busy = true
        break
      case 'tool/call': {
        const toolName = String(event.data?.name ?? event.data?.message?.name ?? event.data?.toolName ?? '')
        next.status = asksUser(toolName) ? 'waiting' : 'working'
        next.busy = true
        next.updatedAt = evIso
        break
      }
      case 'tool/result':
        next.status = 'thinking'
        next.busy = true
        break
      case 'approval/asked':
        next.status = 'waiting'
        next.busy = true
        next.updatedAt = evIso
        break
      case 'approval/decided':
        next.status = 'thinking'
        next.busy = true
        next.updatedAt = evIso
        break
      case 'user/message': {
        const extracted = extractVisibleEventText(event)
        if (!extracted.skipped && extracted.text.trim()) {
          next.blank = false
          next.lastUserMessageAt = isoTimestampMax(prev.lastUserMessageAt, evIso)
          next.lastMessageAt = isoTimestampMax(prev.lastMessageAt, evIso)
          next.updatedAt = evIso
          messageTouched = true
        }
        break
      }
      case 'assistant/message': {
        const extracted = extractVisibleEventText(event)
        if (extracted.text.trim()) {
          next.blank = false
          next.lastAssistantMessageAt = isoTimestampMax(prev.lastAssistantMessageAt, evIso)
          next.lastMessageAt = isoTimestampMax(prev.lastMessageAt, evIso)
          next.updatedAt = evIso
          messageTouched = true
        }
        break
      }
      case 'turn/end': {
        const reasonKind = String(event.data?.reason?.kind ?? 'completed')
        if (reasonKind === 'blocked') {
          next.status = 'waiting'
          next.busy = true
        } else if (reasonKind === 'failed' || reasonKind === 'max-tokens') {
          next.status = 'error'
          next.busy = false
        } else {
          next.status = 'idle'
          next.busy = false
        }
        next.updatedAt = evIso
        break
      }
      default:
        return
    }

    const sessionTitle = typeof session?.title === 'string' && session.title.trim()
      ? session.title.trim()
      : (typeof session?.header?.title === 'string' && session.header.title.trim() ? session.header.title.trim() : null)
    if (sessionTitle) next.title = sessionTitle

    assistantRuntime.set(sid, next)

    if (messageTouched) {
      upsertStoredAssistantSession({
        sessionId: sid,
        ...(next.title ? { title: next.title } : {}),
        updatedAt: next.updatedAt,
        lastMessageAt: next.lastMessageAt,
        lastUserMessageAt: next.lastUserMessageAt,
        lastAssistantMessageAt: next.lastAssistantMessageAt,
      })
    }

    const changed = prev.status !== next.status
      || prev.busy !== next.busy
      || prev.blank !== next.blank
      || prev.lastMessageAt !== next.lastMessageAt
      || prev.title !== next.title
    if (changed) {
      emitAssistantSessionsChanged()
      notify({ kind: 'assistant_sessions_changed' })
    }
  }

  async function hydrateAssistantSessions({ refreshTitles = false, probeMessages = false } = {}) {
    const currentList = store.listAssistantSessions?.() ?? []
    const q = service('sessionQuery')
    if (!q || typeof q.listSessions !== 'function') return assistantSessionsSnapshot()
    let allSessions = null
    try {
      allSessions = await q.listSessions()
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 刷新小助理会话元数据失败: ${err?.message ?? err}`)
      return assistantSessionsSnapshot()
    }
    if (stopped || !Array.isArray(allSessions)) return assistantSessionsSnapshot()

    const byId = new Map()
    for (const rec of allSessions) {
      const h = rec?.header ?? rec
      if (h?.id && h.origin !== 'subagent') byId.set(String(h.id), rec)
    }

    const archivedIds = archivedSessionIdSet()
    const nextList = []
    const seenIds = new Set()
    let dirty = false

    for (const item of currentList) {
      if (!item?.sessionId) continue
      if (archivedIds.has(item.sessionId)) {
        dirty = true
        continue
      }
      const rec = byId.get(item.sessionId)
      if (!rec) {
        dirty = true
        continue
      }
      const hCheck = rec.header ?? rec
      if (isExcludedInternalAssistantCandidate({
        sessionId: item.sessionId,
        cwd: hCheck.cwd || item.cwd || '',
        title: rec.title || hCheck.title || item.title || '',
      })) {
        dirty = true
        continue
      }
      seenIds.add(String(item.sessionId))
      const h = rec.header ?? rec
      const rt = assistantRuntime.get(item.sessionId) ?? {
        status: 'idle',
        busy: false,
        blank: null,
        lastMessageAt: null,
        lastUserMessageAt: null,
        lastAssistantMessageAt: null,
        title: null,
        updatedAt: null,
      }
      let title = item.title
      const directTitle = typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : (typeof h.title === 'string' && h.title.trim() ? h.title.trim() : '')
      if (directTitle) {
        title = directTitle
      } else if (refreshTitles && typeof q.readSession === 'function') {
        const resolved = await readSessionTitleBestEffort(q, item.sessionId)
        if (resolved) title = resolved
      }
      if (title !== item.title) dirty = true

      let lastMessageAt = item.lastMessageAt
      let lastUserMessageAt = item.lastUserMessageAt
      let lastAssistantMessageAt = item.lastAssistantMessageAt
      let blank = typeof rec.blank === 'boolean' ? rec.blank : (typeof h.blank === 'boolean' ? h.blank : rt.blank)

      if (probeMessages && !lastMessageAt && typeof q.readSession === 'function') {
        try {
          const snap = await q.readSession(item.sessionId)
          const events = Array.isArray(snap?.events) ? snap.events : []
          for (const ev of events) {
            if (ev?.type !== 'user/message' && ev?.type !== 'assistant/message') continue
            const extracted = extractVisibleEventText(ev)
            if (extracted.skipped || !extracted.text.trim()) continue
            const ts = Number(ev?.time)
            const evIso = Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null
            if (evIso) {
              if (ev.type === 'user/message') lastUserMessageAt = isoTimestampMax(lastUserMessageAt, evIso)
              if (ev.type === 'assistant/message') lastAssistantMessageAt = isoTimestampMax(lastAssistantMessageAt, evIso)
              lastMessageAt = isoTimestampMax(lastMessageAt, evIso)
            }
            blank = false
          }
          if (lastMessageAt !== item.lastMessageAt) dirty = true
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 探测小助理会话(${item.sessionId})最近消息跳过: ${err?.message ?? err}`)
        }
      }

      const updatedAt = isoTimestampMax(
        item.updatedAt,
        Number.isFinite(Number(h.updatedAt)) && Number(h.updatedAt) > 0 ? Number(h.updatedAt) : null,
        lastMessageAt,
      ) || item.updatedAt
      assistantRuntime.set(item.sessionId, {
        ...rt,
        title,
        blank: blank !== null && blank !== undefined ? blank : !lastMessageAt,
        lastMessageAt: isoTimestampMax(rt.lastMessageAt, lastMessageAt),
        lastUserMessageAt: isoTimestampMax(rt.lastUserMessageAt, lastUserMessageAt),
        lastAssistantMessageAt: isoTimestampMax(rt.lastAssistantMessageAt, lastAssistantMessageAt),
        updatedAt,
      })
      nextList.push({
        ...item,
        title,
        cwd: h.cwd || item.cwd || null,
        updatedAt,
        lastMessageAt,
        lastUserMessageAt,
        lastAssistantMessageAt,
      })
    }

    // 跨端统一会话发现：扫描当前宿主可见会话中命中统一小助理路径（含跨端别名路径与各端默认 .assistant-workspace）的会话并自动归并
    const dismissedIds = getDismissedAssistantSessionIds()
    const discoveredCandidates = allSessions
      .filter((rec) => {
        const h = rec?.header ?? rec
        const sid = String(h?.id ?? '')
        if (!sid || seenIds.has(sid) || dismissedIds.has(sid)) return false
        if (h?.origin === 'subagent') return false
        if (archivedIds.has(sid)) return false
        if (isExcludedInternalAssistantCandidate({
          sessionId: sid,
          cwd: h?.cwd,
          title: rec?.title ?? h?.title ?? '',
        })) {
          return false
        }
        return Boolean(h?.cwd && isUnifiedAssistantCwd(h.cwd))
      })
      .sort((a, b) => {
        const ha = a?.header ?? a
        const hb = b?.header ?? b
        const ta = Math.max(Number(ha?.updatedAt ?? 0), Number(ha?.createdAt ?? 0))
        const tb = Math.max(Number(hb?.updatedAt ?? 0), Number(hb?.createdAt ?? 0))
        return tb - ta
      })
      .slice(0, 24)

    for (const rec of discoveredCandidates) {
      const h = rec?.header ?? rec
      const sid = String(h.id)
      seenIds.add(sid)
      let title = (typeof rec.title === 'string' && rec.title.trim())
        || (typeof h.title === 'string' && h.title.trim())
        || ''
      if (!title && refreshTitles && typeof q.readSession === 'function') {
        title = (await readSessionTitleBestEffort(q, sid)) || ''
      }
      if (isInternalBackgroundSessionTitle(title)) continue
      if (!title) title = nextAssistantSessionTitle(nextList)
      const createdMs = Number(h.createdAt)
      const updatedMs = Number(h.updatedAt)
      const createdAt = Number.isFinite(createdMs) && createdMs > 0 ? new Date(createdMs).toISOString() : iso()
      const updatedAt = Number.isFinite(updatedMs) && updatedMs > 0 ? new Date(updatedMs).toISOString() : createdAt
      const blank = typeof rec.blank === 'boolean' ? rec.blank : (typeof h.blank === 'boolean' ? h.blank : false)
      assistantRuntime.set(sid, {
        status: 'idle',
        busy: false,
        blank,
        lastMessageAt: null,
        lastUserMessageAt: null,
        lastAssistantMessageAt: null,
        title,
        updatedAt,
      })
      nextList.push({
        sessionId: sid,
        title,
        cwd: h.cwd || null,
        dedicated: true,
        createdAt,
        updatedAt,
        lastMessageAt: null,
        lastUserMessageAt: null,
        lastAssistantMessageAt: null,
      })
      dirty = true
    }

    if (stopped) return assistantSessionsSnapshot()
    if (dirty && store.saveAssistantSessions) {
      store.saveAssistantSessions(nextList)
    }
    const currentBind = store.binding()
    const matchedActive = currentBind?.sessionId ? nextList.find((item) => item.sessionId === currentBind.sessionId) : null
    if (matchedActive && matchedActive.title !== currentBind.title) {
      store.setBinding(
        {
          sessionId: currentBind.sessionId,
          title: matchedActive.title,
          cwd: currentBind.cwd ?? matchedActive.cwd ?? null,
          dedicated: currentBind.dedicated !== false,
        },
        currentBind.revision,
      )
    }
    emitAssistantSessionsChanged()
    return assistantSessionsSnapshot()
  }

  async function listAssistantSessions({ refresh = false } = {}) {
    if (refresh) {
      await hydrateAssistantSessions({ refreshTitles: true, probeMessages: false })
    }
    return assistantSessionsSnapshot()
  }

  /**
   * 持久维护专属「小助理」对话列表（支持多对话并行沟通；默认至少保持 1 个活跃专属会话，仅在外部被删/不存在或归档失联时自动自愈）。
   * 若原绑定会话因回退（rewind）/分叉而被归档，优先无缝接管专属目录中最新的活跃分叉替代会话；
   * 若仅被误归档且无替代会话，自动取消归档以完整保留上下文；只有在彻底无法恢复时才新建会话。
   * 所有专属会话均位于固定隐藏目录，加载小助理专属 AGENTS.md，且在采集门控中永久排除，未确认的对话内容绝不回流到 L2。
   */
  async function ensureDedicatedSession({ forceRecreate = false, preferTargetCwd = false } = {}) {
    if (ensuringDedicatedSession) return ensuringDedicatedSession
    ensuringDedicatedSession = (async () => {
      if (resolveAssistantWorkspace()) probeAssistantWorkspaceHealth()
      await syncAssistantInstructions()
      const existing = store.binding()
      const q = service('sessionQuery')
      const ctrl = service('sessionController')
      if (!ctrl || typeof ctrl.create !== 'function') {
        const snap = assistantSessionsSnapshot()
        return { binding: existing, ...snap, created: false, repaired: false, unavailable: true }
      }
      const targetCwd = resolveAssistantWorkspace()
      const pathOpts = { resolveReal: false, logger }
      const normTargetCwd = targetCwd ? normalizePathForCompare(targetCwd, pathOpts) : ''
      const matchesExactTarget = (cwd) => Boolean(normTargetCwd && cwd && normalizePathForCompare(cwd, pathOpts) === normTargetCwd)
      const inAssistantDir = !normTargetCwd
        || (preferTargetCwd
          ? matchesExactTarget(existing?.cwd)
          : (Boolean(existing?.cwd) && isUnifiedAssistantCwd(existing.cwd)))
      const archivedIds = archivedSessionIdSet()
      const dismissedIds = getDismissedAssistantSessionIds()
      let allSessions = null
      let existingRecord = null
      let alive = false

      const pruneTrackedSessions = (sessionsList, extraRemoveIds = []) => {
        const removeSet = new Set(extraRemoveIds.map((id) => String(id)))
        const liveIds = Array.isArray(sessionsList)
          ? new Set(sessionsList.map((r) => String((r.header ?? r).id ?? '')).filter(Boolean))
          : null
        const kept = (store.listAssistantSessions?.() ?? []).filter((item) => {
          if (!item?.sessionId || removeSet.has(item.sessionId)) return false
          if (archivedIds.has(item.sessionId)) return false
          if (isExcludedInternalAssistantCandidate(item)) return false
          if (liveIds && !liveIds.has(item.sessionId)) return false
          if (normTargetCwd) {
            if (!item.cwd || !isUnifiedAssistantCwd(item.cwd)) return false
          }
          return true
        })
        // 同时吸纳统一小助理路径（含跨端等价路径）下尚未登记的同步会话
        if (Array.isArray(sessionsList)) {
          const keptIds = new Set(kept.map((item) => String(item.sessionId)))
          const discovered = sessionsList
            .filter((r) => {
              const h = r?.header ?? r
              const sid = String(h?.id ?? '')
              if (!sid || keptIds.has(sid) || removeSet.has(sid) || dismissedIds.has(sid)) return false
              if (h?.origin === 'subagent' || archivedIds.has(sid)) return false
              if (isExcludedInternalAssistantCandidate({
                sessionId: sid,
                cwd: h?.cwd,
                title: r?.title ?? h?.title ?? '',
              })) {
                return false
              }
              return Boolean(h?.cwd && isUnifiedAssistantCwd(h.cwd))
            })
            .sort((a, b) => {
              const ha = a?.header ?? a
              const hb = b?.header ?? b
              return Math.max(Number(hb?.updatedAt ?? 0), Number(hb?.createdAt ?? 0))
                - Math.max(Number(ha?.updatedAt ?? 0), Number(ha?.createdAt ?? 0))
            })
          for (const rec of discovered) {
            const h = rec?.header ?? rec
            const sid = String(h.id)
            const title = (typeof rec.title === 'string' && rec.title.trim())
              || (typeof h.title === 'string' && h.title.trim())
              || nextAssistantSessionTitle(kept)
            const createdMs = Number(h.createdAt)
            const updatedMs = Number(h.updatedAt)
            const createdAt = Number.isFinite(createdMs) && createdMs > 0 ? new Date(createdMs).toISOString() : iso()
            const updatedAt = Number.isFinite(updatedMs) && updatedMs > 0 ? new Date(updatedMs).toISOString() : createdAt
            kept.push({
              sessionId: sid,
              title,
              cwd: h.cwd || null,
              dedicated: true,
              createdAt,
              updatedAt,
              lastMessageAt: null,
              lastUserMessageAt: null,
              lastAssistantMessageAt: null,
            })
            keptIds.add(sid)
          }
        }
        store.saveAssistantSessions?.(kept)
        return kept
      }

      if (existing?.sessionId && !forceRecreate && inAssistantDir) {
        if (q && typeof q.listSessions === 'function') {
          try {
            allSessions = await q.listSessions()
            existingRecord = (allSessions ?? []).find((r) => (r.header ?? r).id === existing.sessionId && (r.header ?? r).origin !== 'subagent') ?? null
            alive = Boolean(existingRecord)
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 校验专属会话存在性失败，沿用现有绑定: ${err?.message ?? err}`)
            alive = true
          }
        } else {
          alive = true
        }
        const archived = archivedIds.has(String(existing.sessionId))
        if (alive && !archived) {
          let nextBinding = existing
          if (targetCwd && (!existing.cwd || existing.dedicated !== true)) {
            const saved = store.setBinding(
              { sessionId: existing.sessionId, title: existing.title || '小助理', cwd: existing.cwd || targetCwd, dedicated: true },
              existing.revision ?? 0,
            )
            nextBinding = saved?.binding ?? store.binding()
          }
          pruneTrackedSessions(allSessions)
          upsertStoredAssistantSession({
            sessionId: nextBinding.sessionId,
            title: nextBinding.title || '小助理',
            cwd: nextBinding.cwd || targetCwd || null,
            dedicated: true,
          })
          emitAssistantSessionsChanged()
          const snap = assistantSessionsSnapshot()
          return { ...snap, binding: nextBinding, created: false, repaired: false, unavailable: false }
        }

        // 原专属会话已归档（例如执行了 rewind 回退）或被外部移除：先尝试接管专属目录中的活跃分叉替代会话
        if (Array.isArray(allSessions)) {
          const successor = await findRewoundDedicatedSuccessor({
            allSessions,
            existing,
            existingHeader: existingRecord?.header ?? existingRecord ?? null,
            normTargetCwd,
            archivedIds,
            q,
            pathOpts,
          })
          if (successor?.sessionId) {
            const latestRev = store.binding()?.revision ?? existing.revision ?? 0
            const saved = store.setBinding(
              { sessionId: successor.sessionId, title: successor.title || '小助理', cwd: successor.cwd || targetCwd || null, dedicated: true },
              latestRev,
            )
            const nextBinding = saved?.binding ?? store.binding()
            pruneTrackedSessions(allSessions, [existing.sessionId])
            upsertStoredAssistantSession({
              sessionId: nextBinding.sessionId,
              title: nextBinding.title || '小助理',
              cwd: nextBinding.cwd || targetCwd || null,
              dedicated: true,
            }, { removeIds: [existing.sessionId] })
            assistantRuntime.delete(existing.sessionId)
            emitAssistantSessionsChanged({ force: true })
            notify()
            logger?.info?.(
              `dsh-assistant: 检测到原专属小助理会话 ${existing.sessionId} ${archived ? '已归档' : '已不存在'}，已自动接管回退/分叉后的活跃会话 ${successor.sessionId}`,
            )
            const snap = assistantSessionsSnapshot()
            return { ...snap, binding: nextBinding, created: false, repaired: true, adopted: true, unavailable: false }
          }
        }

        // 无分叉替代会话且原会话仅被误归档：自动取消归档以保留历史上下文，避免发送消息被静默拦截（blocked）
        if (alive && archived) {
          const wsRegistry = getWorkspaceRegistry()
          if (typeof wsRegistry?.unarchiveSession === 'function') {
            try {
              await wsRegistry.unarchiveSession(existing.sessionId)
            } catch (err) {
              logger?.warn?.(`dsh-assistant: 自动取消归档专属小助理会话 ${existing.sessionId} 失败: ${err?.message ?? err}`)
            }
            if (!isSessionArchived(existing.sessionId)) {
              let nextBinding = existing
              if (targetCwd && (!existing.cwd || existing.dedicated !== true)) {
                const latestRev = store.binding()?.revision ?? existing.revision ?? 0
                const saved = store.setBinding(
                  { sessionId: existing.sessionId, title: existing.title || '小助理', cwd: existing.cwd || targetCwd, dedicated: true },
                  latestRev,
                )
                nextBinding = saved?.binding ?? store.binding()
              }
              upsertStoredAssistantSession({
                sessionId: nextBinding.sessionId,
                title: nextBinding.title || '小助理',
                cwd: nextBinding.cwd || targetCwd || null,
                dedicated: true,
              })
              emitAssistantSessionsChanged({ force: true })
              notify()
              logger?.info?.(`dsh-assistant: 检测到专属小助理会话 ${existing.sessionId} 被归档且无替代会话，已自动取消归档恢复使用`)
              const snap = assistantSessionsSnapshot()
              return { ...snap, binding: nextBinding, created: false, repaired: true, unarchived: true, unavailable: false }
            }
          }
        }

        // 原活跃专属会话已彻底不可用：若列表里仍有其他存活的专属对话，平滑切换过去
        const surviving = pruneTrackedSessions(allSessions, [existing.sessionId])
        assistantRuntime.delete(existing.sessionId)
        if (surviving.length > 0) {
          const fallback = surviving[0]
          const latestRev = store.binding()?.revision ?? existing.revision ?? 0
          const saved = store.setBinding(
            { sessionId: fallback.sessionId, title: fallback.title || '小助理', cwd: fallback.cwd || targetCwd || null, dedicated: true },
            latestRev,
          )
          const nextBinding = saved?.binding ?? store.binding()
          emitAssistantSessionsChanged({ force: true })
          notify()
          logger?.info?.(`dsh-assistant: 原活跃小助理会话 ${existing.sessionId} 已失效，自动切换至存活会话 ${fallback.sessionId}`)
          const snap = assistantSessionsSnapshot()
          return { ...snap, binding: nextBinding, created: false, repaired: true, switched: true, unavailable: false }
        }
      }

      // 若当前无绑定（如新端首次启动）或原绑定不在统一路径下，且并非 forceRecreate，先扫描宿主是否已有跨端同步过来的统一小助理会话可直接承接
      if (!forceRecreate && q && typeof q.listSessions === 'function') {
        if (!Array.isArray(allSessions)) {
          try {
            allSessions = await q.listSessions()
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 扫描跨端统一小助理会话跳过: ${err?.message ?? err}`)
          }
        }
        if (Array.isArray(allSessions)) {
          const removeIfNotUnified = existing?.sessionId && !isUnifiedAssistantCwd(existing.cwd) ? [existing.sessionId] : []
          const unifiedSurviving = pruneTrackedSessions(allSessions, removeIfNotUnified)
          const adoptPool = preferTargetCwd && normTargetCwd
            ? unifiedSurviving.filter((item) => matchesExactTarget(item.cwd))
            : unifiedSurviving
          if (adoptPool.length > 0) {
            const adopted = adoptPool[0]
            const latestRev = store.bindingRevision?.() ?? store.binding()?.revision ?? existing?.revision ?? 0
            const saved = store.setBinding(
              { sessionId: adopted.sessionId, title: adopted.title || '小助理', cwd: adopted.cwd || targetCwd || null, dedicated: true },
              latestRev,
            )
            const nextBinding = saved?.binding ?? store.binding()
            emitAssistantSessionsChanged({ force: true })
            notify()
            logger?.info?.(`dsh-assistant: 已承接统一小助理会话 ${adopted.sessionId}（${adopted.cwd || '默认'}）`)
            const snap = assistantSessionsSnapshot()
            return { ...snap, binding: nextBinding, created: false, repaired: Boolean(existing?.sessionId), adopted: true, unavailable: false }
          }
        }
      }

      if (targetCwd) {
        try { await mkdir(targetCwd, { recursive: true }) } catch (err) { logger?.warn?.(`dsh-assistant: 创建隐藏目录失败: ${err?.message ?? err}`) }
      }
      const created = await ctrl.create(targetCwd ? { cwd: targetCwd } : {})
      if (!created?.sessionId) throw workbenchError('SESSION_CREATE_FAILED', '自动创建专属「小助理」会话失败', 502)
      const removeIfNotUnified = existing?.sessionId && !isUnifiedAssistantCwd(existing.cwd) ? [existing.sessionId] : []
      const survivingForTitle = pruneTrackedSessions(allSessions, removeIfNotUnified)
      const title = nextAssistantSessionTitle(survivingForTitle)
      try { await ctrl.rename?.({ sessionId: created.sessionId, title }) } catch (err) { logger?.debug?.(`dsh-assistant: 重命名专属会话失败: ${err?.message ?? err}`) }
      const latestRev = store.bindingRevision?.() ?? store.binding()?.revision ?? existing?.revision ?? 0
      const saved = store.setBinding(
        { sessionId: created.sessionId, title, cwd: targetCwd || null, dedicated: true },
        latestRev,
      )
      const nextBinding = saved?.binding ?? store.binding()
      clearAssistantSessionDismissed(created.sessionId)
      upsertStoredAssistantSession({
        sessionId: created.sessionId,
        title,
        cwd: targetCwd || null,
        dedicated: true,
      }, { removeIds: removeIfNotUnified })
      assistantRuntime.set(created.sessionId, {
        status: 'idle',
        busy: false,
        blank: true,
        lastMessageAt: null,
        lastUserMessageAt: null,
        lastAssistantMessageAt: null,
        title,
        updatedAt: iso(),
      })
      emitAssistantSessionsChanged({ force: true })
      notify()
      logger?.info?.(`dsh-assistant: ${existing?.sessionId ? '已自愈重建' : '已自动创建'}专属小助理会话 ${created.sessionId}`)
      const snap = assistantSessionsSnapshot()
      return { ...snap, binding: nextBinding, created: true, repaired: Boolean(existing?.sessionId), unavailable: false }
    })().finally(() => {
      ensuringDedicatedSession = null
    })
    return ensuringDedicatedSession
  }

  /**
   * 新建一个并行专属「小助理」对话（解决单会话忙碌时无法同时沟通的问题）。
   */
  async function createAssistantSession(input = {}) {
    if (input && typeof input !== 'object') throw workbenchError('INVALID_ARGUMENT', '参数必须是对象')
    if (resolveAssistantWorkspace()) probeAssistantWorkspaceHealth()
    await syncAssistantInstructions()
    const ctrl = controller()
    if (typeof ctrl.create !== 'function') {
      throw workbenchError('SESSION_UNAVAILABLE', '当前宿主不支持创建会话', 503)
    }
    const targetCwd = resolveAssistantWorkspace()
    if (targetCwd) {
      try { await mkdir(targetCwd, { recursive: true }) } catch (err) { logger?.warn?.(`dsh-assistant: 创建隐藏目录失败: ${err?.message ?? err}`) }
    }
    const existingList = store.listAssistantSessions?.() ?? []
    const customTitle = typeof input?.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : ''
    const title = customTitle || nextAssistantSessionTitle(existingList)
    const created = await ctrl.create(targetCwd ? { cwd: targetCwd } : {})
    if (!created?.sessionId) throw workbenchError('SESSION_CREATE_FAILED', '新建小助理对话失败', 502)
    try { await ctrl.rename?.({ sessionId: created.sessionId, title }) } catch (err) { logger?.debug?.(`dsh-assistant: 重命名小助理会话失败: ${err?.message ?? err}`) }
    const stamp = iso()
    clearAssistantSessionDismissed(created.sessionId)
    upsertStoredAssistantSession({
      sessionId: created.sessionId,
      title,
      cwd: targetCwd || null,
      dedicated: true,
      createdAt: stamp,
      updatedAt: stamp,
      lastMessageAt: null,
      lastUserMessageAt: null,
      lastAssistantMessageAt: null,
    })
    assistantRuntime.set(created.sessionId, {
      status: 'idle',
      busy: false,
      blank: true,
      lastMessageAt: null,
      lastUserMessageAt: null,
      lastAssistantMessageAt: null,
      title,
      updatedAt: stamp,
    })
    const shouldSelect = input?.select !== false
    let nextBinding = store.binding()
    if (shouldSelect || !nextBinding?.sessionId) {
      const latestRev = store.bindingRevision?.() ?? nextBinding?.revision ?? 0
      const saved = store.setBinding(
        { sessionId: created.sessionId, title, cwd: targetCwd || null, dedicated: true },
        latestRev,
      )
      nextBinding = saved?.binding ?? store.binding()
    }
    emitAssistantSessionsChanged({ force: true })
    notify({ kind: 'assistant_sessions_changed' })
    const snap = assistantSessionsSnapshot()
    const session = snap.sessions.find((item) => item.sessionId === created.sessionId) ?? null
    logger?.info?.(`dsh-assistant: 已新建并行小助理对话 ${created.sessionId}（${title}）`)
    return { ...snap, binding: nextBinding, session }
  }

  /**
   * 切换当前工作台右侧栏活跃的「小助理」对话。
   */
  async function selectAssistantSession(sessionIdInput) {
    const sid = string(sessionIdInput, '会话 ID', 160)
    if (isAnalysisSession(sid) || isRoutineSession(sid)) {
      throw workbenchError('SESSION_SCOPE', '后台分析或助理代办隔离会话不可切换为日常小助理对话', 400)
    }
    if (isSessionArchived(sid)) {
      throw workbenchError('SESSION_ARCHIVED', '该小助理会话已归档，无法切换', 409)
    }
    clearAssistantSessionDismissed(sid)
    const stored = store.listAssistantSessions?.() ?? []
    let target = stored.find((item) => item.sessionId === sid) ?? null
    const q = service('sessionQuery')
    if (q && typeof q.listSessions === 'function') {
      try {
        const all = await q.listSessions()
        const rec = (all ?? []).find((r) => (r.header ?? r).id === sid && (r.header ?? r).origin !== 'subagent') ?? null
        if (!rec) throw workbenchError('SESSION_NOT_FOUND', '小助理会话不存在或已被移除', 404)
        const h = rec.header ?? rec
        if (isExcludedInternalAssistantCandidate({
          sessionId: sid,
          cwd: h.cwd,
          title: rec.title ?? h.title ?? target?.title ?? '',
        })) {
          throw workbenchError('SESSION_SCOPE', '后台分析或助理代办隔离会话不可切换为日常小助理对话', 400)
        }
        if (!target) {
          const targetCwd = resolveAssistantWorkspace()
          if (targetCwd && (!h.cwd || !isUnifiedAssistantCwd(h.cwd))) {
            throw workbenchError('SESSION_NOT_FOUND', '该会话不属于小助理专属对话', 404)
          }
          const resolvedTitle = (typeof rec.title === 'string' && rec.title.trim())
            || (typeof h.title === 'string' && h.title.trim())
            || (await readSessionTitleBestEffort(q, sid))
            || nextAssistantSessionTitle(stored)
          target = { sessionId: sid, title: resolvedTitle, cwd: h.cwd || targetCwd || null, dedicated: true }
          upsertStoredAssistantSession(target)
        }
      } catch (err) {
        if (err?.code) throw err
        logger?.debug?.(`dsh-assistant: 校验小助理切换目标跳过: ${err?.message ?? err}`)
      }
    }
    if (!target) throw workbenchError('SESSION_NOT_FOUND', '未找到对应的小助理会话', 404)
    const latestRev = store.bindingRevision?.() ?? store.binding()?.revision ?? 0
    const saved = store.setBinding(
      { sessionId: target.sessionId, title: target.title || '小助理', cwd: target.cwd || resolveAssistantWorkspace() || null, dedicated: true },
      latestRev,
    )
    const nextBinding = saved?.binding ?? store.binding()
    emitAssistantSessionsChanged({ force: true })
    notify({ kind: 'assistant_sessions_changed' })
    const snap = assistantSessionsSnapshot()
    return { ...snap, binding: nextBinding }
  }

  /**
   * 重命名某个「小助理」对话。
   */
  async function renameAssistantSession(sessionIdInput, titleInput) {
    const sid = string(sessionIdInput, '会话 ID', 160)
    const title = string(titleInput, '会话标题', 80)
    const stored = store.listAssistantSessions?.() ?? []
    const target = stored.find((item) => item.sessionId === sid)
    if (!target) throw workbenchError('SESSION_NOT_FOUND', '未找到对应的小助理会话', 404)
    try {
      await service('sessionController')?.rename?.({ sessionId: sid, title })
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 同步宿主重命名小助理会话(${sid})跳过: ${err?.message ?? err}`)
    }
    upsertStoredAssistantSession({ sessionId: sid, title, updatedAt: iso() })
    const rt = assistantRuntime.get(sid)
    if (rt) assistantRuntime.set(sid, { ...rt, title, updatedAt: iso() })
    const currentBind = store.binding()
    if (currentBind?.sessionId === sid) {
      store.setBinding(
        { sessionId: currentBind.sessionId, title, cwd: currentBind.cwd ?? target.cwd ?? null, dedicated: currentBind.dedicated !== false },
        currentBind.revision,
      )
    }
    emitAssistantSessionsChanged({ force: true })
    notify({ kind: 'assistant_sessions_changed' })
    const snap = assistantSessionsSnapshot()
    return { ...snap, session: snap.sessions.find((item) => item.sessionId === sid) ?? null }
  }

  /**
   * 将某个小助理对话移出小助理对话列表（可选同时归档）。若删掉的是最后一个，会自动补建新会话。
   */
  async function removeAssistantSession(sessionIdInput, { archive = false } = {}) {
    const sid = string(sessionIdInput, '会话 ID', 160)
    const stored = store.listAssistantSessions?.() ?? []
    const remaining = stored.filter((item) => item.sessionId !== sid)
    const wasRemote = remoteAssistantSessions.some((item) => item.sessionId === sid)
    if (remaining.length === stored.length && !wasRemote) {
      throw workbenchError('SESSION_NOT_FOUND', '未找到对应的小助理会话', 404)
    }
    if (remaining.length !== stored.length) {
      store.saveAssistantSessions?.(remaining)
    }
    if (wasRemote) {
      remoteAssistantSessions = remoteAssistantSessions.filter((item) => item.sessionId !== sid)
    }
    assistantRuntime.delete(sid)
    markAssistantSessionDismissed(sid)
    if (archive) {
      try {
        await getWorkspaceRegistry()?.archiveSession?.(sid)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 归档已移除小助理会话(${sid})跳过: ${err?.message ?? err}`)
      }
    }
    const currentBind = store.binding()
    if (currentBind?.sessionId === sid) {
      if (remaining.length > 0) {
        const nextActive = remaining[0]
        store.setBinding(
          { sessionId: nextActive.sessionId, title: nextActive.title || '小助理', cwd: nextActive.cwd || resolveAssistantWorkspace() || null, dedicated: true },
          currentBind.revision,
        )
      } else {
        store.setBinding(null, currentBind.revision)
        await ensureDedicatedSession()
      }
    }
    emitAssistantSessionsChanged({ force: true })
    notify({ kind: 'assistant_sessions_changed' })
    const snap = assistantSessionsSnapshot()
    return { removedSessionId: sid, ...snap }
  }

  /**
   * 触发小助理 AI 自动回复（默认发送无引导的「你怎么看」，让小助理依据当前最新上下文自主回应）。
   * 未指定 sessionId 时自动定位最近发送消息的小助理对话（供宠物双击触发）。
   */
  async function quickReplyAssistantSession({ sessionId = null, message = DEFAULT_QUICK_REPLY_PROMPT, source = 'pet' } = {}) {
    const ctrl = controller()
    if (typeof ctrl.prompt !== 'function') {
      throw workbenchError('SESSION_UNAVAILABLE', '主会话发送服务尚未就绪', 503)
    }
    const promptText = typeof message === 'string' && message.trim()
      ? message.trim().slice(0, 4000)
      : DEFAULT_QUICK_REPLY_PROMPT

    let snap = assistantSessionsSnapshot()
    if (snap.sessions.length === 0) {
      await ensureDedicatedSession()
      snap = assistantSessionsSnapshot()
    }
    if (!sessionId && !snap.sessions.some((item) => item.lastMessageAt)) {
      snap = await hydrateAssistantSessions({ refreshTitles: false, probeMessages: true })
    }

    const explicitId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
    const localSessions = snap.sessions.filter((item) => !item.remoteMachine)
    const localRecentId = pickMostRecentAssistantSessionId(localSessions, snap.activeSessionId)
    const targetId = explicitId || localRecentId || localSessions[0]?.sessionId || snap.activeSessionId
    const target = (explicitId ? snap.sessions : localSessions).find((item) => item.sessionId === targetId) ?? null
    if (!target) {
      throw workbenchError('SESSION_NOT_FOUND', '未找到可回复的小助理会话', 404)
    }
    if (target.remoteMachine) {
      throw workbenchError('SESSION_REMOTE', '跨设备远端会话暂不支持本地后台快捷回复，请直接打开对话继续', 400)
    }
    if (isSessionArchived(target.sessionId)) {
      throw workbenchError('SESSION_ARCHIVED', '目标小助理会话已归档，无法触发自动回复', 409)
    }

    const nowMs = now()
    if (source === 'pet-double-click') {
      const lastAt = recentQuickReplies.get(target.sessionId) ?? 0
      if (nowMs - lastAt < QUICK_REPLY_DEDUPE_MS) {
        return {
          ok: true,
          deduped: true,
          sessionId: target.sessionId,
          title: target.title,
          message: promptText,
          accepted: false,
          queued: target.busy,
        }
      }
      recentQuickReplies.set(target.sessionId, nowMs)
    }

    const wasBusy = Boolean(target.busy)
    const requestId = `pet-quick-reply-${randomUUID().slice(0, 12)}`
    const res = await ctrl.prompt({
      sessionId: target.sessionId,
      requestId,
      mode: 'queue',
      content: [{ type: 'text', text: promptText }],
      clientTimeZone: store.settings().timezone,
    }, new AbortController().signal)
    if (res && res.accepted === false) {
      throw workbenchError('PROMPT_REJECTED', '宿主未接受自动回复消息', 502)
    }

    const stamp = iso()
    const prevRt = assistantRuntime.get(target.sessionId) ?? {}
    assistantRuntime.set(target.sessionId, {
      ...prevRt,
      status: wasBusy ? target.status : 'thinking',
      busy: true,
      blank: false,
      title: target.title,
      lastUserMessageAt: stamp,
      lastMessageAt: stamp,
      updatedAt: stamp,
    })
    upsertStoredAssistantSession({
      sessionId: target.sessionId,
      title: target.title,
      updatedAt: stamp,
      lastUserMessageAt: stamp,
      lastMessageAt: stamp,
    })
    emitAssistantSessionsChanged({ force: true })
    notify({ kind: 'assistant_sessions_changed' })
    logger?.info?.(`dsh-assistant: 已向小助理会话 ${target.sessionId}（${target.title}）触发自动回复「${promptText}」（source=${source}）`)
    return {
      ok: true,
      deduped: false,
      sessionId: target.sessionId,
      title: target.title,
      message: promptText,
      accepted: res?.accepted !== false,
      queued: wasBusy,
    }
  }

  // ── 区域引用快照注册表（支持 @wb[refId|type|label] 持久化反查与反向跳转定位） ──

  const MAX_REF_HISTORY = 200
  function readRefRegistry() {
    const raw = store.getMeta('reference_registry', {})
    return raw && typeof raw === 'object' ? raw : {}
  }

  function registerReference(ref) {
    object(ref, '引用快照')
    const rawType = String(ref.type ?? ref.snapshot?.objectRef?.type ?? ref.kind ?? 'region').slice(0, 40)
    const rawLabel = String(ref.label ?? ref.title ?? ref.snapshot?.objectRef?.id ?? '引用内容').replace(/[\[\]|]/g, ' ').trim().slice(0, 60) || '引用内容'
    const stableSeed = ref.refId || `${rawType}:${ref.surfaceId ?? ref.id ?? ''}:${ref.selectedText ?? ref.text ?? rawLabel}`
    const refId = typeof ref.refId === 'string' && /^ref_[a-zA-Z0-9_-]{4,40}$/.test(ref.refId)
      ? ref.refId
      : `ref_${digest(stableSeed).slice(0, 10)}`
    const entry = {
      ...clone(ref),
      refId,
      type: rawType,
      label: rawLabel,
      registeredAt: iso(),
    }
    const registry = readRefRegistry()
    registry[refId] = entry
    const entries = Object.entries(registry)
    if (entries.length > MAX_REF_HISTORY) {
      entries.sort((a, b) => String(b[1]?.registeredAt ?? '').localeCompare(String(a[1]?.registeredAt ?? '')))
      store.setMeta('reference_registry', Object.fromEntries(entries.slice(0, MAX_REF_HISTORY)))
    } else {
      store.setMeta('reference_registry', registry)
    }
    const token = `@wb[${refId}|${rawType}|${rawLabel}]`
    return { refId, token, reference: entry }
  }

  function resolveReferences(refIds = []) {
    const registry = readRefRegistry()
    const currentRefs = store.references().references ?? []
    const ids = [...new Set((Array.isArray(refIds) ? refIds : [refIds]).map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 20)
    return ids.map((refId) => {
      const snap = registry[refId] ?? currentRefs.find((r) => r.refId === refId || r.id === refId) ?? null
      if (!snap) return { refId, found: false }
      const objRef = snap.snapshot?.objectRef ?? null
      let live = null
      if (objRef?.type === 'matter' || objRef?.type === 'focus' || objRef?.type === 'item') {
        live = store.getMatterDossier(objRef.id)
      } else if (objRef?.type === 'claim' || objRef?.type === 'material' || objRef?.type === 'stance') {
        const clm = store.getClaim(objRef.id)
        if (clm) live = { ...clm, verification: verificationStateOf(clm), evidence: store.evidenceForOwner('claim', clm.claimId) }
      } else if (objRef?.type === 'person') {
        const p = store.getPerson(objRef.id)
        if (p) live = { ...p, evidence: store.evidenceForOwner('person', p.personId) }
      } else if (objRef?.type === 'project' || objRef?.type === 'domain') {
        const d = store.getDomain(objRef.id)
        if (d) live = { ...d, evidence: store.evidenceForOwner('domain', d.domainId) }
      } else if (objRef?.type === 'evidence') {
        live = store.getEvent(objRef.id)
      } else if (objRef?.type === 'ticket') {
        try { live = orchestrator?.getTicketDetail?.(objRef.id) ?? null } catch (err) {
          logger?.debug?.(`dsh-assistant: 解析工单引用 ${objRef.id} 跳过: ${err?.message ?? err}`)
        }
      } else if (objRef?.type === 'todo') {
        const td = store.getDailyTodo?.(objRef.id) ?? null
        if (td) {
          const run = td.runId ? store.getDailyRoutineRun?.(td.runId) : null
          live = { ...td, ...(run ? { run } : {}), callbacks: store.listDailyTodoCallbacks?.(td.todoId, 10) ?? [] }
        }
      }
      const evIds = [...new Set([...(snap.evidenceIds ?? []), ...(snap.snapshot?.object?.evidenceIds ?? [])])]
      const verbatimEvidence = evIds.slice(0, 15).map((eid) => store.getEvent(eid)).filter(Boolean)
      return {
        refId,
        found: true,
        type: snap.type ?? objRef?.type ?? 'region',
        label: snap.label ?? snap.title ?? refId,
        snapshot: snap,
        live,
        verbatimEvidence,
      }
    })
  }

  // ── 协作式不确定性编辑：Memory Change Proposal Cards（方案 A） ──

  const PROPOSAL_OPS = new Set([
    'verify_claim',
    'negate_claim',
    'resolve_conflict',
    'update_matter',
    'update_entity',
    'merge_entities',
    'mark_not_same',
    'upsert_relation',
    'remove_relation',
    'upsert_directive',
  ])

  function liveVersionForTarget(targetKind, targetId) {
    if (!targetId) return null
    if (targetKind === 'matter') return store.getMatter(targetId)?.version ?? null
    if (targetKind === 'domain' || targetKind === 'project') return store.getDomain(targetId)?.version ?? null
    if (targetKind === 'person') return store.getPerson(targetId)?.version ?? null
    if (targetKind === 'claim' || targetKind === 'directive' || targetKind === 'material') return store.getClaim(targetId)?.version ?? null
    return null
  }

  function enrichProposal(prop) {
    if (!prop) return null
    const changes = (prop.changes ?? []).map((chg) => {
      const liveVersion = liveVersionForTarget(chg.targetKind, chg.targetId)
      const stale = prop.status === 'pending'
        && Number.isInteger(chg.expectedVersion)
        && liveVersion !== null
        && liveVersion !== chg.expectedVersion
      const quotes = (chg.evidenceIds ?? [])
        .map((eid) => {
          const ev = store.getEvent(eid)
          return ev ? { eventId: ev.eventId, authority: ev.authority, occurredAt: ev.occurredAt, text: String(ev.content ?? '').slice(0, 240) } : null
        })
        .filter(Boolean)
      return { ...chg, liveVersion, stale, quotes }
    })
    return { ...prop, changes }
  }

  function proposeChanges(args, sessionId, callId = null) {
    if (!sessionAllowed(sessionId)) throw workbenchError('SESSION_SCOPE', '此会话未绑定工作台', 403)
    object(args, '变更提案')
    const title = string(args.title, '提案标题', 240)
    const rationale = typeof args.rationale === 'string' ? args.rationale.trim().slice(0, 2000) : ''
    if (!Array.isArray(args.changes) || args.changes.length === 0) {
      throw workbenchError('INVALID_ARGUMENT', 'changes 至少包含 1 项待确认变更', 400)
    }
    const changes = args.changes.slice(0, 25).map((raw, idx) => {
      object(raw, `changes[${idx}]`)
      const op = string(raw.op, `changes[${idx}].op`, 40)
      if (!PROPOSAL_OPS.has(op)) throw workbenchError('INVALID_ARGUMENT', `不支持的变更动作: ${op}`, 400)
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : `chg_${idx + 1}`
      const targetKind = typeof raw.targetKind === 'string' ? raw.targetKind.trim().slice(0, 30) : (
        op.includes('claim') ? 'claim'
          : op.includes('matter') || op === 'resolve_conflict' ? 'matter'
          : op.includes('relation') ? 'relation'
          : op === 'upsert_directive' ? 'directive'
          : 'entity'
      )
      const targetId = typeof raw.targetId === 'string' ? raw.targetId.trim().slice(0, 160) : ''
      const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 160) : (targetId || op)
      const beforeSummary = typeof raw.beforeSummary === 'string' ? raw.beforeSummary.trim().slice(0, 400) : ''
      const afterSummary = typeof raw.afterSummary === 'string' ? raw.afterSummary.trim().slice(0, 400) : ''
      const patch = raw.patch && typeof raw.patch === 'object' ? clone(raw.patch) : {}
      const evidenceIds = [...new Set((Array.isArray(raw.evidenceIds) ? raw.evidenceIds : []).map(String).filter((eid) => Boolean(store.getEvent(eid))))].slice(0, 10)
      const expectedVersion = Number.isInteger(raw.expectedVersion) ? raw.expectedVersion : liveVersionForTarget(targetKind, targetId)
      return { id, op, targetKind, targetId, label, beforeSummary, afterSummary, patch, evidenceIds, expectedVersion }
    })
    const saved = store.saveProposal({
      proposalId: `prop:${randomUUID().slice(0, 12)}`,
      sessionId,
      callId,
      title,
      rationale,
      changes,
    })
    notify()
    return { proposalId: saved.proposalId, status: saved.status, proposal: enrichProposal(saved) }
  }

  function getProposal(proposalId) {
    const p = store.getProposal(string(proposalId, '提案 ID', 120))
    if (!p) throw workbenchError('NOT_FOUND', '提案不存在', 404)
    return enrichProposal(p)
  }

  function listProposals({ sessionId = null, status = null, limit = 50 } = {}) {
    return store.listProposals({ sessionId, status, limit }).map(enrichProposal)
  }

  function captureUndoSnapshot(chg) {
    if (chg.op === 'verify_claim' || chg.op === 'negate_claim') {
      const c = store.getClaim(chg.targetId)
      return c ? { kind: 'claim', claimId: c.claimId, status: c.status, value: c.value } : null
    }
    if (chg.op === 'update_matter' || (chg.op === 'update_entity' && chg.targetKind === 'matter')) {
      const m = store.getMatter(chg.targetId)
      return m ? { kind: 'matter', matterId: m.matterId, title: m.title, summary: m.summary, lifecycleStatus: m.lifecycleStatus } : null
    }
    if (chg.op === 'update_entity' && (chg.targetKind === 'domain' || chg.targetKind === 'project')) {
      const d = store.getDomain(chg.targetId)
      return d ? { kind: 'domain', domainId: d.domainId, name: d.name, definition: d.definition } : null
    }
    if (chg.op === 'update_entity' && chg.targetKind === 'person') {
      const p = store.getPerson(chg.targetId)
      return p ? { kind: 'person', personId: p.personId, label: p.label, aliases: p.aliases ?? [] } : null
    }
    if (chg.op === 'remove_relation') {
      const r = store.listRelations().find((x) => x.relationId === chg.targetId)
      return r ? { kind: 'relation_removed', relation: r } : null
    }
    return null
  }

  function applyProposal(proposalId, body = {}) {
    const id = string(proposalId, '提案 ID', 120)
    const prop = store.getProposal(id)
    if (!prop) throw workbenchError('NOT_FOUND', '提案不存在', 404)
    if (prop.status === 'rejected' || prop.status === 'reverted') {
      throw workbenchError('INVALID_STATE', `提案已处于「${prop.status}」状态，无法应用`, 409)
    }
    const requestedIds = Array.isArray(body?.changeIds) && body.changeIds.length
      ? new Set(body.changeIds.map(String))
      : new Set(prop.changes.map((c) => c.id))
    const selected = prop.changes.filter((c) => requestedIds.has(c.id))
    if (!selected.length) throw workbenchError('INVALID_ARGUMENT', '请至少勾选 1 项变更', 400)

    if (prop.status === 'applied' || prop.status === 'partially_applied') {
      return { proposal: enrichProposal(prop), replayed: true, revision: store.revision() }
    }

    // 乐观锁检查（仅对明确携带 expectedVersion 的目标检查）
    if (!body?.force) {
      const conflicts = []
      for (const chg of selected) {
        const live = liveVersionForTarget(chg.targetKind, chg.targetId)
        if (Number.isInteger(chg.expectedVersion) && live !== null && live !== chg.expectedVersion) {
          conflicts.push({ changeId: chg.id, targetId: chg.targetId, expectedVersion: chg.expectedVersion, liveVersion: live })
        }
      }
      if (conflicts.length) {
        throw workbenchError('VERSION_CONFLICT', '部分目标在你确认前已被更新，请核对最新内容后再应用', 409, { conflicts })
      }
    }

    const updatedChanges = prop.changes.map((c) => ({ ...c }))
    const appliedIds = []
    let lastBatchId = null

    for (const chg of selected) {
      const slot = updatedChanges.find((x) => x.id === chg.id)
      const undo = captureUndoSnapshot(chg)
      const opId = `prop:${id}:${chg.id}`
      const p = chg.patch ?? {}

      if (chg.op === 'verify_claim' || chg.op === 'negate_claim') {
        const res = userInput.submitClaimVerdict({
          operationId: opId,
          claimId: chg.targetId || p.claimId,
          verdict: chg.op === 'verify_claim' ? 'verify' : 'negate',
          note: prop.title,
          meta: { proposalId: id },
        })
        lastBatchId = res.receipt?.batchId ?? lastBatchId
      } else if (chg.op === 'resolve_conflict') {
        const matterId = chg.targetId || p.matterId
        const mat = store.getMatter(matterId)
        if (!mat) throw workbenchError('NOT_FOUND', `事情不存在: ${matterId}`, 404)
        const attr = string(p.attribute, '冲突属性名', 160)
        const priorContestedIds = store.listClaims({ subjectKind: 'matter', subjectId: matterId, status: 'contested' })
          .filter((c) => c.attribute === attr)
          .map((c) => c.claimId)
        const res = store.upsertUserClaim({
          operationId: opId,
          subjectKind: 'matter',
          subjectId: matterId,
          domainId: mat.domainId,
          attribute: attr,
          claimKind: typeof p.claimKind === 'string' && p.claimKind.trim() ? p.claimKind.trim() : 'decision',
          value: p.value ?? chg.afterSummary,
        })
        if (slot) slot._undo = { kind: 'created_claim', claimId: res.claim?.claimId, priorContestedIds }
      } else if (chg.op === 'update_matter' || (chg.op === 'update_entity' && chg.targetKind === 'matter')) {
        const res = userInput.submitEntityUpdate({
          operationId: opId,
          targetKind: 'matter',
          targetId: chg.targetId,
          patch: p,
          meta: { proposalId: id },
        })
        lastBatchId = res.receipt?.batchId ?? lastBatchId
      } else if (chg.op === 'update_entity' && (chg.targetKind === 'domain' || chg.targetKind === 'project')) {
        const res = userInput.submitEntityUpdate({
          operationId: opId,
          targetKind: 'domain',
          targetId: chg.targetId,
          patch: p,
          meta: { proposalId: id },
        })
        lastBatchId = res.receipt?.batchId ?? lastBatchId
      } else if (chg.op === 'update_entity' && chg.targetKind === 'person') {
        const res = userInput.submitEntityUpdate({
          operationId: opId,
          targetKind: 'person',
          targetId: chg.targetId,
          patch: p,
          meta: { proposalId: id },
        })
        lastBatchId = res.receipt?.batchId ?? lastBatchId
      } else if (chg.op === 'merge_entities') {
        const tk = p.targetKind || chg.targetKind
        if (tk === 'person') {
          const otherId = p.otherId ?? (Array.isArray(p.sourceIds) ? p.sourceIds[0] : '')
          const left = store.getPerson(chg.targetId)
          const right = store.getPerson(otherId)
          if (!left || !right) throw workbenchError('NOT_FOUND', '待合并人物不存在', 404)
          store.calibrateIdentityDirect({
            personId: left.personId,
            otherId: right.personId,
            decision: 'same',
            expectedVersion: left.version,
            expectedOtherVersion: right.version,
            operationId: opId,
          })
        } else {
          const res = userInput.submitEntityMerge({
            operationId: opId,
            targetKind: tk === 'domain' || tk === 'project' ? 'domain' : 'matter',
            targetId: chg.targetId,
            sourceIds: Array.isArray(p.sourceIds) ? p.sourceIds : [],
            meta: { proposalId: id },
          })
          lastBatchId = res.receipt?.batchId ?? lastBatchId
        }
      } else if (chg.op === 'mark_not_same') {
        const otherId = p.otherId ?? (Array.isArray(p.sourceIds) ? p.sourceIds[0] : '')
        const left = store.getPerson(chg.targetId)
        const right = store.getPerson(otherId)
        if (!left || !right) throw workbenchError('NOT_FOUND', '人物不存在', 404)
        store.calibrateIdentityDirect({
          personId: left.personId,
          otherId: right.personId,
          decision: 'different',
          expectedVersion: left.version,
          expectedOtherVersion: right.version,
          operationId: opId,
        })
      } else if (chg.op === 'upsert_relation') {
        const res = upsertRelation({ ...p, operationId: opId })
        lastBatchId = res.receipt?.batchId ?? lastBatchId
      } else if (chg.op === 'remove_relation') {
        const res = removeRelation(chg.targetId || p.relationId, { operationId: opId })
        lastBatchId = res.receipt?.batchId ?? lastBatchId
      } else if (chg.op === 'upsert_directive') {
        const res = createMaterial({
          operationId: opId,
          kind: p.kind || 'directive',
          title: p.title || chg.label,
          body: p.body || chg.afterSummary,
          scope: p.scope ?? (chg.targetKind === 'domain' || chg.targetKind === 'matter' ? chg.targetId : ''),
          validFrom: p.validFrom ?? null,
          validTo: p.validTo ?? null,
        })
        if (slot) slot._undo = { kind: 'created_claim', claimId: res.material?.claimId }
      }

      if (slot && undo && !slot._undo) slot._undo = undo
      appliedIds.push(chg.id)
    }

    const nextStatus = appliedIds.length === prop.changes.length ? 'applied' : 'partially_applied'
    const updated = store.updateProposal(id, {
      changes: updatedChanges,
      status: nextStatus,
      appliedChangeIds: appliedIds,
      batchId: lastBatchId,
    })
    if (typeof store.upsertRsiWorkUnit === 'function') {
      const occurredAt = updated?.decidedAt ?? iso()
      store.upsertRsiWorkUnit({
        unitId: `wu:prop:${id}`,
        day: String(occurredAt).slice(0, 10),
        matterId: prop.changes?.find((c) => c.targetKind === 'matter')?.targetId ?? null,
        unitKey: `proposal:${id}`,
        summary: prop.title || '工作台记忆变更',
        intentType: 'new_task',
        origin: 'assistant_direct',
        delegability: 'delegable',
        proposalId: id,
        outcome: 'completed',
        effective: true,
        metadata: { appliedCount: appliedIds.length },
        occurredAt,
      })
    }
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_calibration' })
    void syncAssistantInstructions()
    notify()
    return { proposal: enrichProposal(updated), replayed: false, revision: store.revision() }
  }

  function rejectProposal(proposalId, body = {}) {
    const id = string(proposalId, '提案 ID', 120)
    const prop = store.getProposal(id)
    if (!prop) throw workbenchError('NOT_FOUND', '提案不存在', 404)
    if (prop.status !== 'pending') {
      return { proposal: enrichProposal(prop), replayed: true, revision: store.revision() }
    }
    const updated = store.updateProposal(id, { status: 'rejected' })
    const reason = typeof body?.reason === 'string' ? body.reason : ''
    store.appendInteraction?.({
      kind: 'proposal_reject',
      targetType: 'proposal',
      targetId: id,
      origin: 'user',
      title: prop.title,
      reason,
    })
    notify()
    return { proposal: enrichProposal(updated), reason, revision: store.revision() }
  }

  function revertProposal(proposalId) {
    const id = string(proposalId, '提案 ID', 120)
    const prop = store.getProposal(id)
    if (!prop) throw workbenchError('NOT_FOUND', '提案不存在', 404)
    if (!['applied', 'partially_applied'].includes(prop.status)) {
      throw workbenchError('INVALID_STATE', '仅支持撤销已应用的提案', 409)
    }
    const appliedSet = new Set(prop.appliedChangeIds ?? [])
    for (const chg of [...prop.changes].reverse()) {
      if (!appliedSet.has(chg.id) || !chg._undo) continue
      const u = chg._undo
      const revOpId = `revert:${id}:${chg.id}`
      if (u.kind === 'matter') {
        userInput.submitEntityUpdate({
          operationId: revOpId,
          targetKind: 'matter',
          targetId: u.matterId,
          patch: { title: u.title, summary: u.summary, lifecycleStatus: u.lifecycleStatus },
          meta: { revertedProposalId: id },
        })
      } else if (u.kind === 'domain') {
        userInput.submitEntityUpdate({
          operationId: revOpId,
          targetKind: 'domain',
          targetId: u.domainId,
          patch: { name: u.name, definition: u.definition },
          meta: { revertedProposalId: id },
        })
      } else if (u.kind === 'person') {
        userInput.submitEntityUpdate({
          operationId: revOpId,
          targetKind: 'person',
          targetId: u.personId,
          patch: { label: u.label, aliases: u.aliases },
          meta: { revertedProposalId: id },
        })
      } else if (u.kind === 'created_claim' && u.claimId) {
        userInput.submitClaimVerdict({
          operationId: revOpId,
          claimId: u.claimId,
          verdict: 'negate',
          note: `撤销变更 ${prop.title}`,
          meta: { revertedProposalId: id },
        })
        if (Array.isArray(u.priorContestedIds) && u.priorContestedIds.length) {
          const ts = iso()
          for (const prevId of u.priorContestedIds) {
            store.db.prepare(`UPDATE mem_claims SET status='contested', version=version+1, updated_at=? WHERE claim_id=?`).run(ts, prevId)
          }
        }
      } else if (u.kind === 'claim' && u.claimId) {
        const verdict = u.status === 'verified' ? 'verify' : u.status === 'negated' ? 'negate' : null
        if (verdict) {
          userInput.submitClaimVerdict({
            operationId: revOpId,
            claimId: u.claimId,
            verdict,
            note: `撤销提案 ${prop.title}`,
            meta: { revertedProposalId: id },
          })
        } else {
          // 恢复为待核实状态（unverified）：通过直接 L1 审计 + 状态回退
          store.appendUserCalibrationEvent(`撤销断言核验 ${u.claimId} -> unverified`, { revertedProposalId: id, operationId: revOpId })
          store.db.prepare(`UPDATE mem_claims SET status='unverified', version=version+1, updated_at=? WHERE claim_id=?`).run(iso(), u.claimId)
        }
      } else if (u.kind === 'relation_removed' && u.relation) {
        upsertRelation({
          operationId: revOpId,
          fromKind: u.relation.fromKind,
          fromId: u.relation.fromId,
          toKind: u.relation.toKind,
          toId: u.relation.toId,
          relationKind: u.relation.relationKind,
          condition: u.relation.condition,
          conditionText: u.relation.conditionText,
        })
      }
    }
    const updated = store.updateProposal(id, { status: 'reverted' })
    store.appendInteraction?.({
      kind: 'proposal_revert',
      targetType: 'proposal',
      targetId: id,
      origin: 'user',
      title: prop.title,
    })
    if (typeof store.updateRsiWorkUnit === 'function') {
      store.updateRsiWorkUnit(`wu:prop:${id}`, { outcome: 'reworked', effective: false })
    }
    synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_calibration' })
    void syncAssistantInstructions()
    notify()
    return { proposal: enrichProposal(updated), revision: store.revision() }
  }

  /**
   * 将涉及代码改动/实现排查的任务打包转交至目标业务工作区的全新工作会话并立刻开跑。
   * 小助理本身坚持「纯粹信息与事务管家」边界，不直接修改业务仓库代码。
   */
  async function handoffToWorkSession(args, sessionId) {
    if (!sessionAllowed(sessionId)) throw workbenchError('SESSION_SCOPE', '此会话未绑定工作台', 403)
    object(args, '工作会话转交')
    const title = string(args.title, '工作会话标题', 160)
    const objective = string(args.objective, '任务目标', 4000)
    const matterId = typeof args.matterId === 'string' && args.matterId.trim() ? args.matterId.trim() : null
    const constraints = Array.isArray(args.constraints)
      ? args.constraints.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 12)
      : []

    if (!orchestrator) {
      throw workbenchError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎尚未就绪', 503)
    }

    const res = await orchestrator.createTicket({
      title,
      objective,
      workspacePath: args.workspacePath,
      matterId,
      contextSummary: args.contextSummary,
      constraints,
      idempotencyKey: args.idempotencyKey,
      isolationMode: args.isolationMode,
      writeIntent: args.writeIntent,
      priority: args.priority,
      origin: 'explicit',
      sourceSessionId: sessionId,
      actor: 'router',
    }, { awaitDispatch: true })

    const t = res.ticket
    const workspaceName = t.workspaceRoot.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() || t.workspaceRoot
    return {
      kind: 'handoff_session',
      ticketId: t.ticketId,
      handoffId: t.handoffId,
      sessionId: t.activeSessionId,
      title: t.title,
      workspacePath: t.workspaceRoot,
      effectiveCwd: t.effectiveCwd,
      workspaceName,
      matterId: t.matterId,
      matterTitle: res.dossier?.matter?.title ?? null,
      objective: t.objective,
      status: t.status,
      isolationMode: t.isolationMode,
      worktreeBranch: t.worktreeBranch,
      dispatched: t.status === 'working' || Boolean(t.activeSessionId),
      replayed: Boolean(res.replayed),
      createdAt: t.createdAt,
    }
  }

  /**
   * 小助理直接执行记忆变更并立即落库生效（带完整 L1 审计留痕与一键撤销快照）。
   * 支持：
   *  1) 直接传入 title + changes 一步落库生效（无需用户手动点击确认）；
   *  2) 传入已有 pending proposalId（及可选 action='apply'|'reject'）直接代为应用或驳回历史提案。
   */
  function applyChanges(args, sessionId, callId = null) {
    if (!sessionAllowed(sessionId)) throw workbenchError('SESSION_SCOPE', '此会话未绑定工作台', 403)
    object(args, '工作台变更')
    const existingProposalId = typeof args.proposalId === 'string' && args.proposalId.trim()
      ? args.proposalId.trim()
      : null
    if (existingProposalId) {
      const action = String(args.action ?? 'apply').trim().toLowerCase()
      if (action === 'reject') {
        const res = rejectProposal(existingProposalId, { reason: typeof args.rationale === 'string' ? args.rationale : '' })
        return {
          proposalId: existingProposalId,
          status: res.proposal.status,
          appliedCount: 0,
          proposal: res.proposal,
          revision: res.revision,
        }
      }
      const res = applyProposal(existingProposalId, {
        changeIds: Array.isArray(args.changeIds) ? args.changeIds : undefined,
        force: true,
      })
      return {
        proposalId: existingProposalId,
        status: res.proposal.status,
        appliedCount: (res.proposal.appliedChangeIds ?? []).length,
        replayed: Boolean(res.replayed),
        proposal: res.proposal,
        revision: res.revision,
      }
    }

    const explicitExpectedVersion = Array.isArray(args.changes)
      && args.changes.some((c) => Number.isInteger(c?.expectedVersion))
    const created = proposeChanges(args, sessionId, callId)
    try {
      const applied = applyProposal(created.proposalId, { force: !explicitExpectedVersion })
      return {
        proposalId: created.proposalId,
        status: applied.proposal.status,
        appliedCount: (applied.proposal.appliedChangeIds ?? []).length,
        proposal: applied.proposal,
        revision: applied.revision,
      }
    } catch (err) {
      // 执行失败时不遗留残缺 pending 提案卡
      try { store.updateProposal(created.proposalId, { status: 'rejected' }) } catch (cleanupErr) { logger?.debug?.(`dsh-assistant: 清理失败变更记录跳过: ${cleanupErr?.message ?? cleanupErr}`) }
      notify()
      throw err
    }
  }

  async function bind(input) {
    object(input, '绑定')
    const current = store.binding()?.revision ?? 0
    if (input.sessionId === null) {
      const res = store.setBinding(null, input.expectedRevision ?? current)
      notify()
      return res
    }
    const sessionId = string(input.sessionId, '会话 ID', 160)
    if (isAnalysisSession(sessionId) || isRoutineSession(sessionId)) {
      throw workbenchError('SESSION_SCOPE', '后台分析或助理代办隔离会话不可绑定为日常小助理对话', 400)
    }
    if (isSessionArchived(sessionId)) {
      throw workbenchError('SESSION_ARCHIVED', '该会话已归档，无法绑定为活跃小助理对话，请先取消归档', 409)
    }
    const all = await query().listSessions()
    const target = (all ?? []).find((r) => (r.header ?? r).id === sessionId && (r.header ?? r).origin !== 'subagent')
    if (!target) throw workbenchError('SESSION_NOT_FOUND', '请选择可用的普通会话', 404)
    const h = target.header ?? target
    if (isExcludedInternalAssistantCandidate({
      sessionId,
      cwd: h.cwd,
      title: target.title ?? h.title ?? '',
    })) {
      throw workbenchError('SESSION_SCOPE', '后台分析或助理代办隔离目录会话不可绑定为日常小助理对话', 400)
    }
    let title = h.cwd?.split('/').pop() ?? '主对话'
    const resolvedTitle = await readSessionTitleBestEffort(query(), sessionId)
    if (resolvedTitle) title = resolvedTitle
    const res = store.setBinding({ sessionId, title, cwd: h.cwd }, input.expectedRevision ?? current)
    emitAssistantSessionsChanged({ force: true })
    notify()
    return res
  }

  function submit(input) {
    object(input, '请求')
    const id = key(input.id, '请求 ID')
    const question = string(input.question, '问题', 12_000)
    const refs = Array.isArray(input.references) ? clone(input.references).slice(0, 40) : []
    const current = store.binding()
    if (!current) throw workbenchError('NOT_BOUND', '请先绑定主对话', 409)
    if (input.bindingRevision !== undefined && input.bindingRevision !== current.revision) {
      throw workbenchError('BINDING_CONFLICT', '主对话已变更，请刷新后重发', 409)
    }
    const payloadHash = digest({ sessionId: current.sessionId, question, refs })
    const existing = store.getRequest(id)
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw workbenchError('IDEMPOTENCY_CONFLICT', '此请求 ID 已用于不同内容', 409)
      return existing
    }
    const row = store.saveRequest({
      id, sessionId: current.sessionId, bindingRevision: current.revision,
      sessionTitle: current.title, itemId: input.itemId ?? null, question, references: refs,
      replyTarget: input.replyTarget === 'session' ? 'session' : 'inline',
      status: 'prepared', createdAt: iso(), updatedAt: iso(), payloadHash, receipts: [],
    })
    notify()
    queueMicrotask(() => { void dispatch(id) })
    return row
  }

  async function dispatch(id) {
    if (stopped || dispatched.has(id)) return
    const row = store.getRequest(id)
    if (!row || row.status !== 'prepared') return
    const lease = store.claimLease(`request:${id}`, owner, 120_000)
    if (!lease) return
    const abort = new AbortController()
    const entry = { abort, settled: null }
    entry.settled = (async () => {
      try {
        store.updateRequest(id, { status: 'sending' })
        notify()
        const res = await controller().prompt({
          sessionId: row.sessionId,
          requestId: id,
          mode: 'queue',
          content: [{ type: 'text', text: buildWorkbenchPrompt(row) }],
          clientTimeZone: store.settings().timezone,
        }, abort.signal)
        if (!res?.accepted) throw new Error('宿主未确认接收')
        store.updateRequest(id, { status: 'queued', acceptedAt: iso() })
        notify()
      } catch (error) {
        const latest = store.getRequest(id)
        if (latest && !TERMINAL.has(latest.status)) {
          store.updateRequest(id, { status: 'unknown', error: String(error?.message ?? error) })
          notify()
        }
      } finally {
        dispatched.delete(id)
        store.releaseLease(`request:${id}`, owner, lease.generation)
      }
    })()
    dispatched.set(id, entry)
  }

  async function withdraw(id) {
    const row = store.getRequest(id)
    if (!row) throw workbenchError('REQUEST_NOT_FOUND', '请求不存在', 404)
    if (row.status === 'prepared') {
      const updated = store.updateRequest(id, { status: 'withdrawn' })
      notify()
      return updated
    }
    if (!['sending', 'queued', 'unknown'].includes(row.status)) {
      throw workbenchError('ALREADY_STARTED', '请求已开始处理，无法撤回', 409)
    }
    const st = await controller().state({ sessionId: row.sessionId }, new AbortController().signal)
    const entry = st?.queue?.find((q) => q.rpcId === row.id)
    if (!entry) throw workbenchError('QUEUE_RACE', '队列中未找到该请求', 409)
    await controller().updateQueue({ sessionId: row.sessionId, itemId: entry.id, action: { kind: 'remove' } })
    const updated = store.updateRequest(id, { status: 'withdrawn' })
    notify()
    return updated
  }

  /**
   * 升级版主会话只读工具（融合 L2 记忆模型 + 证据链反查 + L1 FTS5 原文核实）：
   */
  function readForAgent(args, sessionId) {
    if (!sessionAllowed(sessionId)) throw workbenchError('SESSION_SCOPE', '此会话未绑定工作台', 403)
    object(args, '读取参数')
    const req = args.requestId ? scopedRequest(args.requestId, sessionId) : null
    const matterIds = new Set([
      ...(args.matterIds ?? []),
      ...(args.itemIds ?? []),
      ...(req?.itemId ? [req.itemId] : []),
      ...(args.objectRefs ?? []).filter((r) => ['matter', 'focus', 'attention'].includes(r.type)).map((r) => r.id),
      ...(req?.references ?? []).map((r) => r.snapshot?.objectRef).filter((o) => o && ['matter', 'focus', 'attention'].includes(o.type)).map((o) => o.id),
    ].filter(Boolean))

    const dossiers = [...matterIds].slice(0, 12).map((id) => store.getMatterDossier(id)).filter(Boolean)
    const evidenceHits = args.query ? store.findByEvidence(args.query, 15) : []
    const l1Matches = args.searchL1 || args.query ? store.searchL1(args.searchL1 ?? args.query, 15) : []
    const exactEvents = [...new Set([...(args.eventIds ?? []), ...(args.evidenceIds ?? [])])]
      .slice(0, 40).map((id) => store.getEvent(id)).filter(Boolean)
    const excluded = store.listExcludedClaims(25)
    const pendingClaims = store.listClaims({ status: 'unverified' }).slice(0, 25)
    const contestedClaims = store.listClaims({ status: 'contested' }).slice(0, 25)
    const graphSummary = args.includeGraph ? memoryGraph({ domainId: args.domainId ?? null }) : undefined
    const nmStatus = novaMemoryBridge.status()
    const nmActive = Boolean(nmStatus.available && !nmStatus.paused && nmStatus.effectiveMode !== 'builtin')
    let nmL1Hits = null
    if (nmActive && (args.searchL1 || args.query)) {
      const svc = novaMemoryBridge.getService()
      const targetNs = String(args.novaMemoryNamespace || nmStatus.namespace || 'assistant:workbench')
      nmL1Hits = svc?.searchL1?.(targetNs, String(args.searchL1 ?? args.query), { limit: 12 })?.hits ?? []
    }

    return {
      matters: dossiers.length ? dossiers : store.listMatters({ activeOnly: true }).slice(0, 20),
      pendingClaims,
      contestedClaims,
      evidenceChainHits: evidenceHits,
      l1SearchResults: l1Matches,
      events: exactEvents,
      excludedClaims: excluded,
      people: store.canonicalPeople().list.slice(0, 40),
      domains: store.listDomains().slice(0, 30),
      attention: store.latestAttentionSnapshot(),
      ...(graphSummary ? { graph: graphSummary } : {}),
      ...(nmActive ? {
        novaMemory: {
          available: true,
          effectiveMode: nmStatus.effectiveMode,
          namespace: nmStatus.namespace,
          ...(nmL1Hits ? { l1Hits: nmL1Hits } : {}),
        },
      } : {}),
      coverage: store.listSources().map((s) => ({ id: s.id, kind: s.kind, title: s.title, status: s.status, capturedSeq: s.capturedSeq })),
    }
  }

  async function readForAgentWithNovaMemory(args, sessionId) {
    const base = readForAgent(args, sessionId)
    const nmStatus = novaMemoryBridge.status()
    const wantAsync = Boolean(
      nmStatus.available
      && !nmStatus.paused
      && nmStatus.effectiveMode !== 'builtin'
      && (args?.includeNovaMemory === true || (nmStatus.effectiveMode === 'novamemory_primary' && args?.query)),
    )
    if (!wantAsync || !args?.query) return base
    const nmQuery = await novaMemoryBridge.query({
      query: String(args.query),
      namespace: args.novaMemoryNamespace || null,
      includeWorkspaces: args.includeWorkspaces,
      drainBeforeQuery: args.drainBeforeQuery !== false,
    })
    return {
      ...base,
      novaMemory: nmQuery,
    }
  }

  function reply(args, sessionId, callId) {
    const row = scopedRequest(args.requestId, sessionId, { writable: true })
    const evidenceIds = (args.evidenceIds ?? []).filter((id) => Boolean(store.getEvent(id)))
    const updated = store.updateRequest(row.id, {
      status: args.status === 'needs_input' ? 'needs_input' : 'completed',
      answer: string(args.answer, '回答', 20_000),
      evidenceIds,
      replyCallId: callId,
    })
    notify()
    return updated
  }

  function agentUpdateMatter(args, sessionId, callId) {
    const row = scopedRequest(args.requestId, sessionId, { writable: true })
    const targetId = args.matterId ?? args.itemId
    const res = store.updateMatterDirect(targetId, args.patch, args.expectedVersion, `${row.id}:${callId}`, { requestId: row.id, callId })
    const receipts = [...(row.receipts ?? []), res.receipt]
    store.updateRequest(row.id, { receipts })
    notify()
    return res
  }

  function agentUpdateMaterial(args, sessionId, callId) {
    const row = scopedRequest(args.requestId, sessionId, { writable: true })
    const res = updateMaterial(args.targetId, {
      targetType: args.targetType,
      expectedVersion: args.expectedVersion,
      operationId: `${row.id}:${callId}`,
      patch: args.patch,
    })
    const receipts = [...(row.receipts ?? []), res.receipt].filter(Boolean)
    store.updateRequest(row.id, { receipts })
    notify()
    return res
  }

  function agentUpdateStance(args, sessionId, callId) {
    const row = scopedRequest(args.requestId, sessionId, { writable: true })
    const res = updateStance(args.stanceId, {
      expectedVersion: args.expectedVersion,
      operationId: `${row.id}:${callId}`,
      statement: args.statement,
      status: args.status,
    })
    const receipts = [...(row.receipts ?? []), res.receipt].filter(Boolean)
    store.updateRequest(row.id, { receipts })
    notify()
    return res
  }

  function followup(args, sessionId, callId) {
    const row = scopedRequest(args.requestId, sessionId, { writable: true })
    const targetId = args.matterId ?? args.itemId
    if (!store.getMatter(targetId)) throw workbenchError('NOT_FOUND', '事情不存在', 404)
    const until = Date.parse(args.until)
    if (!Number.isFinite(until) || until <= now()) throw workbenchError('INVALID_TIME', '跟进截止时间必须在未来')
    const val = {
      id: `${row.id}:${callId}`, requestId: row.id, matterId: targetId,
      rule: string(args.rule, '跟进规则', 1000), until: new Date(until).toISOString(),
      createdAt: iso(), active: true,
    }
    store.setMeta(`workbench.followup.${val.id}`, val)
    notify()
    return val
  }

  // ------------------------------------------------------------ 生命周期

  let dailyTodo = null

  const orchestrator = orchestratorOverride === false
    ? null
    : (orchestratorOverride ?? createOrchestrator({
      ctx,
      store,
      resolveAssistantWorkspace,
      worktreeBaseDir: worktreeBaseDir || (store.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), 'worktrees') : ''),
      onChanged: (ticket) => {
        dailyTodo?.onTicketChanged?.(ticket)
        if (ticket?.isolationMode === 'worktree' || isHiddenWorktreePath(ticket?.effectiveCwd, resolveWorktreeBaseDir())) {
          void pruneInternalWorkspacesFromRegistry().catch((err) => {
            logger?.debug?.(`dsh-assistant: 工单 worktree 创建后清理工作区列表跳过: ${err?.message ?? err}`)
          })
        }
        notify()
      },
      onPetNotice,
      logger,
      now,
    }))

  dailyTodo = dailyTodoOverride === false
    ? null
    : (dailyTodoOverride ?? createDailyTodoEngine({
      ctx,
      store,
      telemetry,
      capture,
      orchestrator,
      scheduleProvider,
      enableSystemSchedule: enableSystemSchedule !== undefined ? Boolean(enableSystemSchedule) : Boolean(store.filePath && store.filePath !== ':memory:'),
      feishuProvider,
      enableFeishuSource: enableFeishuSource !== undefined ? Boolean(enableFeishuSource) : Boolean(store.filePath && store.filePath !== ':memory:'),
      resolveAssistantWorkspace,
      resolveAnalysisWorkspace,
      resolveRoutineWorkspace,
      onPetNotice,
      onPetNoticeClear,
      onChanged: () => notify(),
      logger,
      now,
    }))

  const rsi = rsiOverride === false
    ? null
    : (rsiOverride ?? createRsiEngine({
      ctx,
      store,
      telemetry,
      userInput,
      syncAssistantInstructions,
      resolveAssistantWorkspace,
      ...(repoRoot ? { repoRoot } : {}),
      onReviewReady: () => notify(),
      logger,
      now,
    }))

  const sandbox = sandboxOverride === false
    ? null
    : (sandboxOverride ?? createSandboxEngine({
      store,
      assistantWorkspaceDir: resolveDefaultAssistantWorkspace(),
      resolveAssistantWorkspace,
      topologyPath,
      onChanged: (ev) => notify(ev),
      logger,
      now,
    }))
  sandbox?.ensureTopologySeeded?.()

  const resolvedArchiveDir = String(
    archiveDir || (store.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), 'recordings') : ''),
  ).trim()

  const cloudSync = cloudSyncOverride === false || !sandbox
    ? null
    : (cloudSyncOverride ?? createCloudSyncBus({
      store,
      sandbox,
      archiveDir: resolvedArchiveDir,
      ...(rcloneBin ? { rcloneBin } : {}),
      localMockRoot: cloudSyncLocalMockRoot,
      execFileImpl: cloudSyncExecFile,
      onChanged: (ev) => notify(ev),
      logger,
      now,
    }))

  function snapshot() {
    const ws = workspace()
    const assistantSnap = assistantSessionsSnapshot()
    return {
      workspaceVersion: 2,
      architecture: ws.architecture,
      revision: store.revision(),
      activityRevision,
      audioRevision,
      settings: store.settings(),
      binding: store.binding(),
      assistantSessions: assistantSnap.sessions,
      activeAssistantSessionId: assistantSnap.activeSessionId,
      recentAssistantSessionId: assistantSnap.recentSessionId,
      references: store.references(),
      freshness: ws.freshness,
      coverage: ws.coverage,
      attention: ws.attention,
      board: ws.board,
      matters: ws.matters,
      materials: ws.materials,
      stances: ws.stances,
      episodes: ws.episodes,
      excludedSummary: ws.excludedSummary,
      consolidationHints: ws.consolidationHints,
      sources: store.listSources(),
      requests: store.listRequests(50),
      notices: store.listNotices(30),
      telemetry: ws.efficiency,
      efficiency: ws.efficiency,
      rsi: rsi?.latestState?.() ?? null,
      tickets: orchestrator?.snapshotSummary?.() ?? null,
      dailyTodo: dailyTodo?.snapshotSummary?.() ?? null,
      infra: sandbox ? sandbox.getOverview({ syncStatus: cloudSync?.cachedStatus?.() ?? null }) : null,
      novaMemory: novaMemoryBridge.status(),
      capabilities: {
        storage: 'sqlite-v10',
        sessions: Boolean(service('sessionController')),
        tools: Boolean(service('tools')),
        analysis: Boolean(service('llm')),
        understanding: Boolean(digester),
        focusPresentation: Boolean(synthesis),
        rsi: Boolean(rsi),
        orchestration: Boolean(orchestrator),
        dailyTodo: Boolean(dailyTodo),
        infra: Boolean(sandbox),
        cloudSync: Boolean(cloudSync),
        novaMemory: Boolean(novaMemoryBridge.effectiveMode() !== 'builtin'),
        assistantWorkspacePath: resolveAssistantWorkspace(),
        defaultAssistantWorkspacePath: resolveDefaultAssistantWorkspace(),
        assistantWorkspaceCustom: isCustomAssistantWorkspace(),
        assistantSessionAliasPaths: normalizeAssistantAliasPaths(store.settings().assistantSessionAliasPaths),
        assistantUnifyDefaultPaths: store.settings().assistantUnifyDefaultPaths !== false,
        worktreeBaseDir: resolveWorktreeBaseDir(),
        hiddenWorkspacePolicy: buildHiddenWorkspacePolicy(),
        analysisWorkspacePath: resolveAnalysisWorkspace(),
        routineWorkspacePath: resolveRoutineWorkspace(),
        analysisSession: telemetry?.analysisSessionStatus?.() ?? null,
        assistantWorkspaceHealth: currentAssistantWorkspaceHealth(),
      },
      connectionStatus: {
        capture: capture?.status?.() ?? { started: false },
        audio: capture?.audioStatus?.() ?? null,
        digester: digester?.status?.() ?? { running: false },
        synthesis: synthesis?.status?.() ?? { running: false },
        rsi: rsi?.status?.() ?? { running: false },
        orchestrator: orchestrator?.status?.() ?? { started: false },
        dailyTodo: dailyTodo?.status?.() ?? { started: false },
        cloudSync: cloudSync?.cachedStatus?.() ?? null,
      },
    }
  }

  function maybeAutoRecoverBridgeShortCircuit() {
    try {
      const cfg = store.settings()
      if (!isStatefulSessionProvider(cfg?.provider, { ctx, settings: cfg })) return null
      if (typeof store.requeueRecoverableDigestTasks !== 'function') return null
      const recovery = store.requeueRecoverableDigestTasks({ onlyZeroTokenShortCircuit: true })
      const alreadyMarked = store.getMeta?.('bridge_shortcircuit_recovered_v1', null)
      if (recovery.totalRecovered > 0 || !alreadyMarked) {
        telemetry?.resetCircuitBreaker?.({ reason: 'bridge_channel_upgrade' })
        store.setMeta?.('bridge_shortcircuit_recovered_v1', {
          at: iso(),
          provider: cfg.provider,
          ...recovery,
        })
        if (recovery.totalRecovered > 0) {
          logger?.info?.(
            `dsh-assistant: 检测到 ${recovery.requeuedFailed} 条 0-token 短路失败任务与 ${recovery.unpausedQueued} 条熔断挂起任务，`
            + '已自动重置熔断器并无损重新入队等待固定分析会话通道处理',
          )
        }
      }
      return recovery
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 启动自愈检查失败: ${err?.message ?? err}`)
      return null
    }
  }

  let archiveHealTimer = null
  function scheduleArchivedDedicatedHeal(reason = 'archived') {
    if (stopped || archiveHealTimer) return
    archiveHealTimer = setTimeout(() => {
      archiveHealTimer = null
      if (stopped) return
      const currentBind = store.binding()
      if (!currentBind?.sessionId || !isSessionArchived(currentBind.sessionId)) return
      logger?.info?.(`dsh-assistant: 专属小助理会话 ${currentBind.sessionId} 已归档（${reason}），启动自动自愈`)
      void ensureDedicatedSession().catch((err) => {
        logger?.warn?.(`dsh-assistant: 专属小助理会话归档自愈失败: ${err?.message ?? err}`)
      })
    }, 0)
    archiveHealTimer.unref?.()
  }

  function start() {
    stopped = false
    syncNovaMemoryExcludedSessions()
    void syncAssistantInstructions()
    maybeAutoRecoverBridgeShortCircuit()
    for (const r of store.listRequests()) if (r.status === 'prepared') queueMicrotask(() => { void dispatch(r.id) })
    const initialBind = store.binding()
    if (initialBind?.sessionId && isSessionArchived(initialBind.sessionId)) {
      scheduleArchivedDedicatedHeal('startup')
    }
    const eventBus = resolveEventBus(ctx)
    if (typeof eventBus?.on === 'function') {
      const disposeSessionEvent = eventBus.on('session/event', (session, event) => {
        if (stopped) return
        try {
          recordAssistantSessionEvent(session, event)
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 记录小助理会话运行态跳过: ${err?.message ?? err}`)
        }
      }, { global: true })
      if (typeof disposeSessionEvent === 'function') disposers.push(disposeSessionEvent)

      const disposeSessionDisposed = eventBus.on('session/disposed', (session) => {
        if (stopped) return
        const sid = resolveEventSessionId(session)
        if (!sid || !assistantRuntime.has(sid)) return
        const prev = assistantRuntime.get(sid)
        if (prev?.busy) {
          assistantRuntime.set(sid, { ...prev, status: 'idle', busy: false })
          emitAssistantSessionsChanged()
        }
      }, { global: true })
      if (typeof disposeSessionDisposed === 'function') disposers.push(disposeSessionDisposed)

      // 严禁在 workspace/session-archived 回调内同步 await unarchiveSession：
      // DSH workspaceRegistry.archiveSession 在串行队列内 emit 该事件，同步重入会死锁；改为宏任务异步自愈。
      const disposeArchived = eventBus.on('workspace/session-archived', (payload) => {
        if (stopped) return
        const archivedId = String(payload?.sessionId ?? '').trim()
        if (!archivedId) return
        if (store.binding()?.sessionId === archivedId) {
          scheduleArchivedDedicatedHeal('workspace/session-archived')
          return
        }
        if (isAssistantSession(archivedId)) {
          setTimeout(() => {
            if (stopped) return
            const remaining = (store.listAssistantSessions?.() ?? []).filter((item) => item.sessionId !== archivedId)
            store.saveAssistantSessions?.(remaining)
            assistantRuntime.delete(archivedId)
            emitAssistantSessionsChanged({ force: true })
            notify({ kind: 'assistant_sessions_changed' })
          }, 0).unref?.()
        }
      }, { global: true })
      if (typeof disposeArchived === 'function') disposers.push(disposeArchived)
    }
    emitAssistantSessionsChanged({ force: true })
    void hydrateAssistantSessions({ refreshTitles: true, probeMessages: true }).catch((err) => {
      logger?.debug?.(`dsh-assistant: 启动同步小助理多会话状态跳过: ${err?.message ?? err}`)
    })
    void pruneInternalWorkspacesFromRegistry().catch((err) => {
      logger?.debug?.(`dsh-assistant: 启动清理内部/工单工作区注册跳过: ${err?.message ?? err}`)
    })
    digester?.start?.()
    orchestrator?.start?.()
    dailyTodo?.start?.()
    rsi?.start?.()
    void cloudSync?.probeStatus?.().then(() => {
      if (stopped) return
      notify({ kind: 'cloud_sync_probed' })
      if (cloudSyncLocalMockRoot || (store.filePath && store.filePath !== ':memory:')) {
        cloudSync?.startAutoDeviceSync?.()
      }
    }).catch((e) => logger?.debug?.(`dsh-assistant: 云存储同步启动探针跳过: ${e?.message ?? e}`))
    void capture?.start?.().catch((e) => logger?.error?.(`dsh-assistant: capture 启动失败: ${e.message}`))
    interval = setInterval(() => {
      if (stopped || reconciling) return
      reconciling = true
      Promise.resolve().then(async () => {
        const bind = store.binding()
        if (bind?.sessionId && isSessionArchived(bind.sessionId)) {
          try { await ensureDedicatedSession() } catch (err) { logger?.warn?.(`dsh-assistant: 定期对账自愈归档会话失败: ${err?.message ?? err}`) }
          return
        }
        const tracked = (store.listAssistantSessions?.() ?? []).slice(0, 12)
        const ctrl = service('sessionController')
        if (!ctrl || typeof ctrl.state !== 'function') return
        let statusChanged = false
        for (const item of tracked) {
          if (stopped || !item?.sessionId || isSessionArchived(item.sessionId)) continue
          try {
            const st = await ctrl.state({ sessionId: item.sessionId }, new AbortController().signal)
            recentStates.set(item.sessionId, { ...st, available: true, checkedAt: iso() })
            const running = Boolean(st?.running || st?.busy || st?.status === 'running' || st?.status === 'working')
            const waiting = st?.status === 'waiting'
            const prev = assistantRuntime.get(item.sessionId)
            if (prev && prev.busy && !running && !waiting) {
              assistantRuntime.set(item.sessionId, { ...prev, status: 'idle', busy: false })
              statusChanged = true
            }
          } catch (err) { logger?.debug?.(`dsh-assistant: 绑定会话(${item.sessionId})对账失败: ${err?.message ?? err}`) }
        }
        if (statusChanged) {
          emitAssistantSessionsChanged()
          notify({ kind: 'assistant_sessions_changed' })
        }
      }).finally(() => { reconciling = false })
    }, 10_000)
    interval.unref?.()
  }

  async function stop() {
    stopped = true
    if (interval) { clearInterval(interval); interval = null }
    if (archiveHealTimer) { clearTimeout(archiveHealTimer); archiveHealTimer = null }
    for (const d of disposers.splice(0, disposers.length)) d?.()
    for (const e of dispatched.values()) e.abort.abort()
    await Promise.allSettled([...dispatched.values()].map((e) => e.settled))
    await dailyTodo?.stop?.()
    cloudSync?.stopAutoDeviceSync?.()
    await orchestrator?.stop?.()
    await rsi?.stop?.()
    await capture?.stop?.()
    await digester?.stop?.()
    telemetry?.dispose?.()
    listeners.clear()
  }

  return {
    store,
    telemetry,
    capture,
    digester,
    synthesis,
    rsi,
    orchestrator,
    dailyTodo,
    sandbox,
    cloudSync,
    start,
    stop,
    notify,
    audioRevision: () => audioRevision,
    activityRevision: () => activityRevision,
    lastAudioEvent: () => lastAudioEvent,
    markUiActive: () => synthesis?.markUiActive?.(),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    snapshot,
    workspace,
    matter,
    focusGraph,
    memoryGraph,
    upsertRelation,
    removeRelation,
    createMaterial,
    updateMaterial,
    mergeMatters(body) {
      object(body, '合并事情')
      const targetMatterId = string(body.targetMatterId, '目标事情 ID', 120)
      const sourceMatterIds = Array.isArray(body.sourceMatterIds) ? body.sourceMatterIds.map((x) => String(x)) : []
      const res = store.mergeMatters({
        targetMatterId,
        sourceMatterIds,
        operationId: key(body.operationId, '操作 ID'),
      })
      if (!res.replayed) {
        store.appendInteraction?.({
          kind: 'manual_merge_matters',
          targetType: 'matter',
          targetId: targetMatterId,
          origin: 'user',
          diff: { targetMatterId, sourceMatterIds },
        })
      }
      synthesis?.markAttentionDirty?.({ immediate: false, triggerKind: 'user_calibration' })
      notify()
      return res
    },
    mergeDomains(body) {
      object(body, '合并领域')
      const targetDomainId = string(body.targetDomainId, '目标领域 ID', 120)
      const sourceDomainIds = Array.isArray(body.sourceDomainIds) ? body.sourceDomainIds.map((x) => String(x)) : []
      const res = store.mergeDomains({
        targetDomainId,
        sourceDomainIds,
        operationId: key(body.operationId, '操作 ID'),
      })
      if (!res.replayed) {
        store.appendInteraction?.({
          kind: 'manual_merge_domains',
          targetType: 'domain',
          targetId: targetDomainId,
          origin: 'user',
          diff: { targetDomainId, sourceDomainIds },
        })
      }
      notify()
      return res
    },
    updateStance,
    decideFocus,
    verdictClaim,
    setViewPreference,
    userInput,
    updateKnowledgeEntity: (id, body) => updateMaterial(id, { ...body, targetType: store.getPerson(id) ? 'person' : 'matter' }),
    calibrateIdentity: (id, body) => {
      const res = store.calibrateIdentityDirect({ personId: id, ...body })
      notify()
      return res
    },
    updateItem: (id, body) => {
      const prev = store.getMatter(id)
      const res = store.updateMatterDirect(id, body.patch ?? {}, body.expectedVersion, key(body.operationId, '操作 ID'))
      if (!res.replayed) {
        store.appendInteraction?.({
          kind: 'manual_matter_edit',
          targetType: 'matter',
          targetId: id,
          origin: 'user',
          diff: {
            before: prev ? { title: prev.title, summary: prev.summary, lifecycleStatus: prev.lifecycleStatus } : null,
            patch: body.patch ?? {},
          },
        })
      }
      notify()
      return res
    },
    submitInteractions(input) {
      const events = Array.isArray(input?.events) ? input.events.slice(0, 50) : []
      const records = events.map((ev) => {
        const saved = store.appendInteraction(ev)
        if (ev?.kind === 'handoff_opened' && typeof store.updateRsiHandoff === 'function') {
          const byId = ev.targetId ? store.getRsiHandoff?.(ev.targetId) : null
          const bySess = !byId && (ev.sessionId || ev.targetId)
            ? store.getRsiHandoffBySession?.(ev.sessionId || ev.targetId)
            : null
          const hit = byId ?? bySess
          if (hit && !hit.openedAt) store.updateRsiHandoff(hit.handoffId, { openedAt: saved.createdAt })
        }
        return saved
      })
      return { accepted: records.length, records, revision: store.revision() }
    },
    rsiLatest: () => rsi?.latestState?.() ?? null,
    rsiListReviews: (limit = 14) => rsi?.listReviews?.(limit) ?? [],
    rsiRunDaily: async (opts = {}) => {
      if (!rsi) throw workbenchError('RSI_UNAVAILABLE', 'RSI 复盘引擎未就绪', 503)
      const res = await rsi.runDailyReview({ force: opts.force !== false, pool: 'user', triggerKind: 'user_demand' })
      notify()
      return res
    },
    rsiAckReview: (reviewId, body = {}) => {
      if (!rsi) throw workbenchError('RSI_UNAVAILABLE', 'RSI 复盘引擎未就绪', 503)
      const res = rsi.ackReview(string(reviewId, '复盘 ID', 120), body?.action === 'dismissed' ? 'dismissed' : 'presented')
      notify()
      return res
    },
    rsiApproveProposal: async (proposalId) => {
      if (!rsi) throw workbenchError('RSI_UNAVAILABLE', 'RSI 复盘引擎未就绪', 503)
      const res = await rsi.approveProposal(string(proposalId, '提案 ID', 120))
      notify()
      return res
    },
    rsiRejectProposal: async (proposalId, body = {}) => {
      if (!rsi) throw workbenchError('RSI_UNAVAILABLE', 'RSI 复盘引擎未就绪', 503)
      const res = await rsi.rejectProposal(string(proposalId, '提案 ID', 120), { reason: body?.reason })
      notify()
      return res
    },
    rsiRevertProposal: async (proposalId) => {
      if (!rsi) throw workbenchError('RSI_UNAVAILABLE', 'RSI 复盘引擎未就绪', 503)
      const res = await rsi.revertProposal(string(proposalId, '提案 ID', 120))
      notify()
      return res
    },
    async updateSettings(patch) {
      object(patch, '设置')
      const prev = store.settings()
      const prevEffectiveAssistantDir = resolveAssistantWorkspace()
      const nextPatch = { ...patch }

      if ('assistantWorkspacePath' in patch) {
        if (patch.assistantWorkspacePath !== null && patch.assistantWorkspacePath !== undefined && typeof patch.assistantWorkspacePath !== 'string') {
          throw workbenchError('INVALID_ASSISTANT_WORKSPACE', '小助理默认会话路径必须是字符串', 400)
        }
        const expanded = expandUserPath(patch.assistantWorkspacePath ?? '')
        if (expanded) {
          if (!isAbsoluteUserPath(expanded)) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', '小助理默认会话路径必须是绝对路径（例如 /Users/.../my-assistant）', 400)
          }
          if (isBlockedAssistantDir(expanded)) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', '不能将系统敏感目录或凭据目录设为小助理会话路径', 400)
          }
          const pathOpts = { resolveReal: false, logger }
          const analysisDir = resolveAnalysisWorkspace()
          const routineDir = resolveRoutineWorkspace()
          if (
            (analysisDir && (isPathInside(expanded, analysisDir, pathOpts) || isPathInside(analysisDir, expanded, pathOpts)))
            || basenameForDisplay(expanded) === HIDDEN_ANALYSIS_DIR_NAME
            || (routineDir && (isPathInside(expanded, routineDir, pathOpts) || isPathInside(routineDir, expanded, pathOpts)))
            || basenameForDisplay(expanded) === HIDDEN_ROUTINE_DIR_NAME
          ) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', '小助理会话路径不能与后台分析或每日代办隔离目录重叠', 400)
          }
          const effectiveBusinessDirs = Array.isArray(patch.workspacePaths) ? patch.workspacePaths : (prev.workspacePaths ?? [])
          const swallowedBiz = effectiveBusinessDirs
            .map((p) => expandUserPath(p ?? ''))
            .filter(Boolean)
            .find((bizDir) => isPathInside(bizDir, expanded, pathOpts))
          if (swallowedBiz) {
            throw workbenchError(
              'INVALID_ASSISTANT_WORKSPACE',
              `小助理默认会话路径不能与业务工作区重合或包含业务工作区（${swallowedBiz}），建议新建独立子目录`,
              400,
            )
          }
          const defaultDir = resolveDefaultAssistantWorkspace()
          const sameAsDefault = Boolean(defaultDir)
            && normalizePathForCompare(expanded, pathOpts) === normalizePathForCompare(defaultDir, pathOpts)
          if (sameAsDefault) {
            nextPatch.assistantWorkspacePath = ''
          } else {
            const health = ensureHiddenAssistantDir(expanded, {
              logger,
              isCustom: true,
              healDetachedSciverse: Boolean(patch.repairAssistantWorkspaceDetached),
            })
            if (!health.writable) {
              throw workbenchError('INVALID_ASSISTANT_WORKSPACE', `小助理会话目录不可创建或不可写：${health.error || expanded}`, 400)
            }
            if (health.code === 'SCIVERSE_PROJECT_DETACHED') {
              throw workbenchError(
                'SCIVERSE_PROJECT_DETACHED',
                health.error || '该目录在星河启智中处于已解绑（detached）状态，请更换目录或先修复解绑元数据',
                400,
                { dir: expanded, sciverse: health.sciverse },
              )
            }
            nextPatch.assistantWorkspacePath = expanded
          }
        } else {
          nextPatch.assistantWorkspacePath = ''
        }
      } else if (Array.isArray(patch.workspacePaths) && prev.assistantWorkspacePath) {
        const pathOpts = { resolveReal: false, logger }
        const swallowedBiz = patch.workspacePaths
          .map((p) => expandUserPath(p ?? ''))
          .filter(Boolean)
          .find((bizDir) => isPathInside(bizDir, prev.assistantWorkspacePath, pathOpts))
        if (swallowedBiz) {
          throw workbenchError(
            'INVALID_ASSISTANT_WORKSPACE',
            `业务工作区（${swallowedBiz}）不能与当前小助理默认会话路径重合或位于其下`,
            400,
          )
        }
      }

      if ('assistantSessionAliasPaths' in patch) {
        if (patch.assistantSessionAliasPaths !== null && patch.assistantSessionAliasPaths !== undefined
          && !Array.isArray(patch.assistantSessionAliasPaths) && typeof patch.assistantSessionAliasPaths !== 'string') {
          throw workbenchError('INVALID_ASSISTANT_WORKSPACE', '跨端统一会话路径列表必须是路径数组或换行分隔字符串', 400)
        }
        const normalizedAliases = normalizeAssistantAliasPaths(patch.assistantSessionAliasPaths ?? [])
        const analysisDir = resolveAnalysisWorkspace()
        const routineDir = resolveRoutineWorkspace()
        const wtBase = resolveWorktreeBaseDir()
        const effectiveBusinessDirs = Array.isArray(patch.workspacePaths) ? patch.workspacePaths : (prev.workspacePaths ?? [])
        const expandedBusinessDirs = effectiveBusinessDirs.map((p) => expandUserPath(p ?? '')).filter(Boolean)
        for (const aliasPath of normalizedAliases) {
          if (!isAnyAbsolutePath(aliasPath)) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', `等价会话路径必须是绝对路径：${aliasPath}`, 400)
          }
          const aliasPlatform = detectPathPlatform(aliasPath) ?? process.platform
          if (isBlockedAssistantDir(aliasPath, { platform: aliasPlatform })) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', `等价会话路径不能指向系统敏感目录或凭据目录：${aliasPath}`, 400)
          }
          if (
            (analysisDir && (isCrossPlatformPathInside(aliasPath, analysisDir) || isCrossPlatformPathInside(analysisDir, aliasPath)))
            || basenameForDisplay(aliasPath) === HIDDEN_ANALYSIS_DIR_NAME
            || (routineDir && (isCrossPlatformPathInside(aliasPath, routineDir) || isCrossPlatformPathInside(routineDir, aliasPath)))
            || basenameForDisplay(aliasPath) === HIDDEN_ROUTINE_DIR_NAME
            || isHiddenWorktreePath(aliasPath, wtBase)
          ) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', `等价会话路径不能与后台隔离目录或工单目录重叠：${aliasPath}`, 400)
          }
          const conflictBiz = expandedBusinessDirs.find((bizDir) => (
            isCrossPlatformPathInside(bizDir, aliasPath) || isCrossPlatformPathInside(aliasPath, bizDir)
          ))
          if (conflictBiz) {
            throw workbenchError('INVALID_ASSISTANT_WORKSPACE', `等价会话路径（${aliasPath}）不能与业务工作区（${conflictBiz}）重合`, 400)
          }
        }
        nextPatch.assistantSessionAliasPaths = normalizedAliases
      }

      if ('assistantUnifyDefaultPaths' in patch) {
        nextPatch.assistantUnifyDefaultPaths = patch.assistantUnifyDefaultPaths !== false
      }

      if (Array.isArray(patch.workspacePaths)) {
        const effectiveAliases = Array.isArray(nextPatch.assistantSessionAliasPaths)
          ? nextPatch.assistantSessionAliasPaths
          : normalizeAssistantAliasPaths(prev.assistantSessionAliasPaths)
        const wtBase = resolveWorktreeBaseDir()
        const filteredBiz = []
        for (const rawBiz of patch.workspacePaths) {
          const expanded = expandUserPath(rawBiz ?? '')
          if (!expanded) continue
          if (isHiddenWorktreePath(expanded, wtBase) || hasHiddenInternalDirSegment(expanded)) {
            continue
          }
          const aliasConflict = effectiveAliases.find((alias) => (
            isCrossPlatformPathInside(expanded, alias) || isCrossPlatformPathInside(alias, expanded)
          ))
          if (aliasConflict) {
            throw workbenchError(
              'INVALID_ASSISTANT_WORKSPACE',
              `业务工作区（${expanded}）不能与跨端统一小助理路径（${aliasConflict}）重合`,
              400,
            )
          }
          filteredBiz.push(expanded)
        }
        nextPatch.workspacePaths = filteredBiz
      }

      // 安全隔离：若传入了远端 H20 Bearer Token、HMAC Secret 或 DSTN Token，写入本机 0600 密钥文件并从 SQLite 补丁中彻底剥离
      const secretPatch = {}
      if ('remoteAsrToken' in patch) secretPatch.apiToken = patch.remoteAsrToken
      if ('remoteAsrHmacSecret' in patch) secretPatch.hmacSecret = patch.remoteAsrHmacSecret
      if ('remoteAsrDstnToken' in patch) secretPatch.dstnToken = patch.remoteAsrDstnToken
      if (patch.audioSources?.remoteAsr && typeof patch.audioSources.remoteAsr === 'object') {
        if ('apiToken' in patch.audioSources.remoteAsr) secretPatch.apiToken = patch.audioSources.remoteAsr.apiToken
        if ('token' in patch.audioSources.remoteAsr) secretPatch.apiToken = patch.audioSources.remoteAsr.token
        if ('hmacSecret' in patch.audioSources.remoteAsr) secretPatch.hmacSecret = patch.audioSources.remoteAsr.hmacSecret
        if ('dstnToken' in patch.audioSources.remoteAsr) secretPatch.dstnToken = patch.audioSources.remoteAsr.dstnToken
        if ('dstnSessionToken' in patch.audioSources.remoteAsr) secretPatch.dstnSessionToken = patch.audioSources.remoteAsr.dstnSessionToken
      }
      if (Object.keys(secretPatch).length > 0) {
        const targetSecretPath = remoteAsrSecretPath || (store.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), 'ear-remote.json') : '')
        writeRemoteAsrSecrets(targetSecretPath, secretPatch)
        capture?.resetRemoteAsrCircuit?.()
      }

      const next = store.updateSettings(nextPatch)
      capture?.refreshSettings?.()
      const nextEffectiveAssistantDir = resolveAssistantWorkspace()
      const assistantWorkspaceChanged = normalizePathForCompare(prevEffectiveAssistantDir) !== normalizePathForCompare(nextEffectiveAssistantDir)
      const unifiedMappingChanged = JSON.stringify(normalizeAssistantAliasPaths(prev.assistantSessionAliasPaths))
        !== JSON.stringify(normalizeAssistantAliasPaths(next.assistantSessionAliasPaths))
        || (prev.assistantUnifyDefaultPaths !== false) !== (next.assistantUnifyDefaultPaths !== false)
      if (assistantWorkspaceChanged || 'assistantWorkspacePath' in patch) {
        if (nextEffectiveAssistantDir) probeAssistantWorkspaceHealth({ healDetachedSciverse: Boolean(patch.repairAssistantWorkspaceDetached) })
      }
      await syncAssistantInstructions()
      let dedicatedResult = null
      if (assistantWorkspaceChanged && typeof service('sessionController')?.create === 'function') {
        try {
          dedicatedResult = await ensureDedicatedSession({ preferTargetCwd: true })
        } catch (err) {
          logger?.warn?.(`dsh-assistant: 切换小助理会话路径后自动切换专属会话失败（下次打开时自动重建）: ${err?.message ?? err}`)
        }
      } else if (unifiedMappingChanged) {
        try {
          await hydrateAssistantSessions({ refreshTitles: true, probeMessages: false })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 跨端统一会话映射变更后刷新会话列表跳过: ${err?.message ?? err}`)
        }
      }
      if (assistantWorkspaceChanged || unifiedMappingChanged) {
        void pruneInternalWorkspacesFromRegistry().catch((err) => {
          logger?.debug?.(`dsh-assistant: 更新设置后清理内部工作区注册跳过: ${err?.message ?? err}`)
        })
      }
      const modelChanged = (
        String(prev?.provider ?? '') !== String(next?.provider ?? '')
        || String(prev?.model ?? '') !== String(next?.model ?? '')
        || String(prev?.reasoningEffort ?? '') !== String(next?.reasoningEffort ?? '')
      )
      if (modelChanged) {
        telemetry?.resetCircuitBreaker?.({ reason: 'model_settings_changed' })
        if (typeof telemetry?.syncAnalysisSessionModel === 'function') {
          try {
            await telemetry.syncAnalysisSessionModel(next)
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 同步固定分析会话模型选择失败（将在下次分析时重试）: ${err?.message ?? err}`)
          }
        }
        const recovered = store.requeueRecoverableDigestTasks?.({ onlyZeroTokenShortCircuit: true })
        if ((recovered?.totalRecovered ?? 0) > 0 || (store.taskQueueStats?.({ types: ['episode_digest'] })?.queued ?? 0) > 0) {
          digester?.kick?.()
        }
      }
      notify()
      const resolvedSecretPath = remoteAsrSecretPath || (store.filePath && store.filePath !== ':memory:' ? join(dirname(store.filePath), 'ear-remote.json') : '')
      return {
        ...next,
        assistantWorkspacePath: next.assistantWorkspacePath ?? '',
        assistantSessionAliasPaths: next.assistantSessionAliasPaths ?? [],
        assistantUnifyDefaultPaths: next.assistantUnifyDefaultPaths !== false,
        effectiveAssistantWorkspacePath: nextEffectiveAssistantDir,
        defaultAssistantWorkspacePath: resolveDefaultAssistantWorkspace(),
        assistantWorkspaceHealth: currentAssistantWorkspaceHealth(),
        hiddenWorkspacePolicy: buildHiddenWorkspacePolicy(),
        ...(dedicatedResult?.binding ? { binding: dedicatedResult.binding } : {}),
        remoteAsrSecrets: inspectRemoteAsrSecrets(resolvedSecretPath, { ignoreEnv: Boolean(remoteAsrSecretPath) }),
      }
    },
    async repairAssistantWorkspace(opts = {}) {
      const targetCustom = typeof opts?.path === 'string' && opts.path.trim() ? expandUserPath(opts.path) : ''
      const activeDir = targetCustom || resolveAssistantWorkspace()
      const repaired = []
      const candidates = [
        activeDir,
        resolveDefaultAssistantWorkspace(),
        resolveAnalysisWorkspace(),
        resolveRoutineWorkspace(),
      ].filter(Boolean)
      const seen = new Set()
      for (const dir of candidates) {
        const key = normalizePathForCompare(dir)
        if (!key || seen.has(key)) continue
        seen.add(key)
        const res = healDetachedSciverseProjectMetadata(dir, { logger })
        if (res.healed) repaired.push({ dir, backupPath: res.backupPath, previousProjectId: res.previousProjectId })
      }
      const health = activeDir
        ? ensureHiddenAssistantDir(activeDir, {
          logger,
          isCustom: targetCustom ? true : isCustomAssistantWorkspace(),
          healDetachedSciverse: true,
        })
        : currentAssistantWorkspaceHealth()
      if (!targetCustom) {
        liveAssistantDirHealth = health
        await syncAssistantInstructions()
        if (typeof service('sessionController')?.create === 'function') {
          try {
            await ensureDedicatedSession({ forceRecreate: repaired.some((r) => normalizePathForCompare(r.dir) === normalizePathForCompare(activeDir)) })
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 修复后重建专属小助理会话跳过: ${err?.message ?? err}`)
          }
        }
        notify()
      }
      return {
        ok: Boolean(health?.ok),
        repaired,
        assistantWorkspacePath: activeDir,
        assistantWorkspaceHealth: health,
        binding: store.binding(),
      }
    },
    saveReferences(input) {
      object(input, '引用')
      const res = store.saveReferences({ references: input.references ?? [], draft: input.draft ?? '' })
      notify()
      return res
    },
    async sync(source = 'all') {
      const captured = await capture?.sync?.(source, { settleNow: true })
      digester?.kick?.()
      notify()
      return { captured, queue: store.taskQueueStats() }
    },
    listRecordings() {
      const recSources = store.listSources().filter((s) => s.kind === 'recording')
      const audio = capture?.audioStatus?.() ?? null
      return {
        recordings: recSources.map((s) => ({
          id: s.id,
          taskUuid: s.metadata?.taskUuid ?? s.id.replace(/^recording:/, ''),
          title: s.title,
          status: s.status,
          occurredAt: s.occurredAt,
          updatedAt: s.updatedAt,
          durationMs: s.metadata?.durationMs ?? null,
          providerId: s.metadata?.providerId ?? 'dingtalk-dws',
          ingestMode: s.metadata?.ingestMode ?? 'sync_pull',
          liveActive: Boolean(s.metadata?.liveActive),
          deviceSnMasked: s.metadata?.deviceSnMasked ?? null,
          provenance: Array.isArray(s.metadata?.provenance) ? s.metadata.provenance : [],
          dedupKeys: Array.isArray(s.metadata?.dedupKeys) ? s.metadata.dedupKeys : [],
          remoteStatus: s.metadata?.remoteStatus ?? null,
          audioStatus: s.metadata?.audio?.status ?? null,
          audioPath: s.metadata?.audioPath ?? null,
          audioBytes: s.metadata?.audio?.bytes ?? null,
          asrStatus: s.metadata?.asrStatus ?? (s.status === 'ready' ? 'completed' : 'pending'),
          asrEngine: s.metadata?.asrEngine ?? null,
          asrModel: s.metadata?.asrModel ?? null,
          ingestTier: s.metadata?.ingestTier ?? null,
          version: Number(s.version ?? 1),
          refineStatus: s.metadata?.refineStatus ?? null,
          refineRtf: s.metadata?.refineRtf ?? null,
          refineTrackCount: s.metadata?.refineTrackCount ?? null,
          refineEditCount: s.metadata?.refineEditCount ?? null,
          refineError: s.metadata?.refineError ?? null,
          asrHotwordsCount: s.metadata?.asrHotwordsCount ?? null,
          asrTimings: s.metadata?.asrTimings ?? null,
          asrError: s.metadata?.asrError ?? null,
          segmentsCount: s.capturedSeq ?? 0,
        })),
        transcribing: capture?.status?.()?.recordings?.transcribing ?? null,
        refining: capture?.status?.()?.recordings?.refining ?? null,
        audioQueue: store.taskQueueStats({ types: ['audio_transcribe'] }),
        refineQueue: store.taskQueueStats({ types: ['audio_refine'] }),
        audioSources: audio?.providers ?? [],
        activeStreams: audio?.activeStreams ?? [],
        arbiter: audio?.arbiter ?? null,
        asrWorker: audio?.asrWorker ?? null,
      }
    },
    audioStatus() {
      const audio = capture?.audioStatus?.() ?? { started: false, activeStreams: [], providers: [], arbiter: null, asrWorker: null, metrics: {} }
      return {
        ...audio,
        audioQueue: store.taskQueueStats({ types: ['audio_transcribe'] }),
        refineQueue: store.taskQueueStats({ types: ['audio_refine'] }),
        transcribing: capture?.status?.()?.recordings?.transcribing ?? null,
        refining: capture?.status?.()?.recordings?.refining ?? null,
      }
    },
    async setAudioMuted(input = {}) {
      const muted = typeof input === 'boolean' ? input : Boolean(input?.muted)
      const muteReason = typeof input === 'object' && input?.reason ? String(input.reason).slice(0, 80) : undefined
      const arbiterStatus = typeof capture?.setAudioMuted === 'function'
        ? await capture.setAudioMuted(muted, { ...(muteReason ? { muteReason } : {}) })
        : null
      notify({ kind: 'audio_arbiter_state', muted, state: arbiterStatus?.state ?? (muted ? 'MUTED' : 'MAC_FALLBACK') })
      return {
        ok: true,
        muted,
        arbiter: arbiterStatus ?? capture?.audioStatus?.()?.arbiter ?? null,
        audio: capture?.audioStatus?.() ?? null,
      }
    },
    recentHeard({ limit = 30, sinceMinutes = 60, sourceId = null, providerId = null } = {}) {
      if (typeof capture?.recentHeard === 'function') {
        return {
          ...capture.recentHeard({ limit, sinceMinutes, sourceId, providerId }),
          audioRevision,
          lastAudioEvent,
        }
      }
      const segments = typeof store.listRecentRecordingEvents === 'function'
        ? store.listRecentRecordingEvents({ limit, sourceId, providerId })
        : []
      return {
        activeStreams: [],
        isListeningLive: false,
        count: segments.length,
        since: null,
        segments,
        providers: [],
        asrWorker: null,
        audioRevision,
        lastAudioEvent,
      }
    },
    getRecordingTranscript(idOrTaskUuid, { limit = 500, offset = 0 } = {}) {
      const raw = string(idOrTaskUuid, '录音 ID', 220)
      const sourceId = raw.startsWith('recording:') ? raw : `recording:${raw}`
      const source = store.getSource(sourceId)
      if (!source || source.kind !== 'recording') {
        throw workbenchError('NOT_FOUND', '录音不存在', 404)
      }
      const safeLimit = Math.min(2000, Math.max(1, Number(limit) || 500))
      const safeOffset = Math.max(0, Number(offset) || 0)
      const events = store.listSourceEvents(source.id, { version: source.version || 1 })
      const sliced = events.slice(safeOffset, safeOffset + safeLimit)
      const m = source.metadata ?? {}
      const taskUuid = m.taskUuid ?? source.id.replace(/^recording:/, '')
      return {
        source: {
          id: source.id,
          taskUuid,
          title: source.title,
          status: source.status,
          occurredAt: source.occurredAt,
          updatedAt: source.updatedAt,
          durationMs: m.durationMs ?? null,
          providerId: m.providerId ?? 'dingtalk-dws',
          ingestMode: m.ingestMode ?? 'sync_pull',
          liveActive: Boolean(m.liveActive),
          fidStartedAt: m.fidStartedAt ?? null,
          streamJoinedAt: m.streamJoinedAt ?? null,
          asrStatus: m.asrStatus ?? (source.status === 'ready' ? 'completed' : 'pending'),
          asrEngine: m.asrEngine ?? null,
          ingestTier: m.ingestTier ?? null,
          version: Number(source.version ?? 1),
          refineStatus: m.refineStatus ?? null,
          refineRtf: m.refineRtf ?? null,
          refineTrackCount: m.refineTrackCount ?? null,
          refineEditCount: m.refineEditCount ?? null,
          refineError: m.refineError ?? null,
          asrError: m.asrError ?? null,
          hasAudio: Boolean(m.audioPath),
          audioBytes: m.audio?.bytes ?? null,
          segmentsCount: events.length,
        },
        total: events.length,
        offset: safeOffset,
        limit: safeLimit,
        segments: sliced.map((ev) => ({
          eventId: ev.eventId,
          sourceId: ev.sourceId,
          sourceVersion: ev.sourceVersion,
          taskUuid: ev.locator?.taskUuid ?? taskUuid,
          providerId: ev.locator?.providerId ?? m.providerId ?? 'dingtalk-dws',
          ingestMode: ev.locator?.ingestMode ?? m.ingestMode ?? 'sync_pull',
          ingestTier: ev.locator?.ingestTier ?? m.ingestTier ?? null,
          asrEngine: ev.locator?.asrEngine ?? m.asrEngine ?? null,
          speakerTrackId: ev.locator?.speakerTrackId ?? null,
          title: source.title,
          seq: ev.sourceSeq,
          startMs: ev.locator?.startMs ?? null,
          endMs: ev.locator?.endMs ?? null,
          speaker: ev.role,
          authority: ev.authority,
          voiceprintProfileId: ev.speakerProfileId ?? null,
          personId: ev.speakerPersonId ?? null,
          relationToOwner: ev.speakerRelationToOwner || '',
          isOwner: Boolean(ev.speakerIsOwner),
          text: ev.content,
          ...(ev.locator?.rawText ? { rawText: ev.locator.rawText } : {}),
          ...(ev.locator?.refinedText ? { refinedText: ev.locator.refinedText } : {}),
          ...(Array.isArray(ev.locator?.refineEdits) && ev.locator.refineEdits.length ? { refineEdits: ev.locator.refineEdits } : {}),
          ...(Array.isArray(ev.locator?.words) && ev.locator.words.length ? { words: ev.locator.words } : {}),
          overlap: Boolean(ev.locator?.overlap),
          occurredAt: ev.occurredAt,
          recordedAt: ev.recordedAt,
        })),
      }
    },
    liveAudioContext({ windowMinutes = 10 } = {}) {
      if (typeof capture?.liveContext === 'function') {
        return capture.liveContext({ windowMinutes })
      }
      return {
        windowMinutes,
        updatedAt: iso(),
        isListeningLive: false,
        activeStreams: [],
        scene: 'idle',
        sceneReason: '听觉中枢未就绪',
        participants: [],
        relatedMatters: [],
        pendingVoiceprintsCount: 0,
        pendingVoiceprintsPreview: [],
        oralTodos: [],
        recentCount: 0,
        recentExcerpt: [],
      }
    },
    listVoiceprints() {
      if (capture?.voiceprints?.listVoiceprints) {
        return capture.voiceprints.listVoiceprints()
      }
      return { enabled: false, profiles: [], pending: [], stats: { ownerRegistered: false, activeProfiles: 0, ignoredProfiles: 0, pendingCount: 0 } }
    },
    listPendingVoiceprints(opts = {}) {
      if (capture?.voiceprints?.listPending) {
        return capture.voiceprints.listPending(opts)
      }
      return { pending: [], count: 0 }
    },
    getVoiceprintSampleAudio(pendingId) {
      return capture?.voiceprints?.getSampleAudioPath?.(string(pendingId, '待确认声纹 ID', 120)) ?? null
    },
    resolveVoiceprint(pendingId, input = {}) {
      if (!capture?.voiceprints?.resolvePending) {
        throw workbenchError('VOICEPRINT_UNAVAILABLE', '声纹服务尚未就绪', 503)
      }
      const id = string(pendingId, '待确认声纹 ID', 120)
      const res = capture.voiceprints.resolvePending(id, input ?? {})
      notify({ kind: 'audio_voiceprint_resolved', pendingId: id, profileId: res?.profile?.profileId ?? null, action: res?.action ?? null })
      return res
    },
    deleteVoiceprint(profileId) {
      if (!capture?.voiceprints?.deleteProfile) {
        throw workbenchError('VOICEPRINT_UNAVAILABLE', '声纹服务尚未就绪', 503)
      }
      const id = string(profileId, '声纹档案 ID', 120)
      const res = capture.voiceprints.deleteProfile(id)
      notify({ kind: 'audio_voiceprint_deleted', profileId: id })
      return res
    },
    async setAudioSourceEnabled(providerId, input = {}) {
      const id = string(providerId, '听觉源 ID', 80)
      const enabled = typeof input === 'boolean' ? input : Boolean(input?.enabled)
      const cfg = store.settings()
      const audioSources = { ...(cfg.audioSources ?? {}) }
      const patch = {}
      if (id === 'a1-ble') {
        audioSources.a1Ble = { ...(audioSources.a1Ble ?? {}), enabled }
        patch.audioSources = audioSources
      } else if (id === 'mac-audio') {
        audioSources.macAudio = { ...(audioSources.macAudio ?? {}), enabled }
        patch.audioSources = audioSources
      } else if (id === 'dingtalk-dws') {
        audioSources.dingtalkDws = { ...(audioSources.dingtalkDws ?? {}), enabled }
        patch.audioSources = audioSources
        patch.recordingEnabled = enabled
      } else if (id === 'loopback-push') {
        audioSources.pushIngest = { ...(audioSources.pushIngest ?? {}), enabled }
        patch.audioSources = audioSources
      } else {
        throw workbenchError('AUDIO_SOURCE_UNKNOWN', `未知听觉源: ${id}`, 404)
      }
      store.updateSettings(patch)
      capture?.refreshSettings?.()
      notify({ kind: 'audio_provider_status', providerId: id })
      return { ok: true, providerId: id, enabled, audio: capture?.audioStatus?.() ?? null }
    },
    async syncRecordings({ limit, providerId = null, sinceDays, fullSync = false, date, taskUuid } = {}) {
      let cleanSinceDays
      if (sinceDays !== undefined && sinceDays !== null && sinceDays !== '') {
        const n = Number(sinceDays)
        if (!Number.isFinite(n) || n <= 0) {
          throw workbenchError('INVALID_SINCE_DAYS', '历史同步天数 sinceDays 必须是正整数（上限 180）', 400)
        }
        cleanSinceDays = Math.min(180, Math.max(1, Math.trunc(n)))
      }
      let cleanDate
      if (date !== undefined && date !== null && date !== '') {
        cleanDate = string(date, '日期', 20)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
          throw workbenchError('INVALID_DATE', '日期格式需为 YYYY-MM-DD', 400)
        }
      }
      const cleanTaskUuid = taskUuid !== undefined && taskUuid !== null && taskUuid !== ''
        ? string(taskUuid, '录音 taskUuid', 160)
        : undefined
      const res = await capture?.captureRecordings?.({
        limit,
        providerId,
        sinceDays: cleanSinceDays,
        fullSync: Boolean(fullSync),
        date: cleanDate,
        taskUuid: cleanTaskUuid,
      })
      notify({ kind: 'audio_sync_completed', providerId: providerId || 'all' })
      return { ...(res ?? { ok: false, reason: 'capture_unavailable' }), audioQueue: store.taskQueueStats({ types: ['audio_transcribe'] }) }
    },
    async pushAudioStreamStart(input = {}) {
      if (!capture?.pushAudio?.startStream) throw workbenchError('AUDIO_PUSH_UNAVAILABLE', '本机推流接入未就绪', 503)
      const res = await capture.pushAudio.startStream(input)
      notify({ kind: 'audio_stream_start', providerId: 'loopback-push', sourceId: res?.sourceId ?? null, streamId: res?.streamId ?? null })
      return res
    },
    async pushAudioStreamChunk(streamId, input = {}) {
      if (!capture?.pushAudio?.pushChunk) throw workbenchError('AUDIO_PUSH_UNAVAILABLE', '本机推流接入未就绪', 503)
      const sid = string(streamId, '流 ID', 160)
      const res = await capture.pushAudio.pushChunk(sid, input)
      const inserted = Number(res?.segments ?? res?.inserted ?? 0)
      if (inserted > 0) {
        notify({ kind: 'audio_live_segment', providerId: 'loopback-push', sourceId: res?.sourceId ?? null, streamId: sid, inserted })
      }
      return res
    },
    async pushAudioStreamStop(streamId, input = {}) {
      if (!capture?.pushAudio?.stopStream) throw workbenchError('AUDIO_PUSH_UNAVAILABLE', '本机推流接入未就绪', 503)
      const sid = string(streamId, '流 ID', 160)
      const res = await capture.pushAudio.stopStream(sid, input)
      notify({ kind: 'audio_stream_stop', providerId: 'loopback-push', sourceId: res?.sourceId ?? null, streamId: sid })
      return res
    },
    async pushAudioFile(input = {}) {
      if (!capture?.pushAudio?.ingestFile) throw workbenchError('AUDIO_PUSH_UNAVAILABLE', '本机音频导入未就绪', 503)
      const res = await capture.pushAudio.ingestFile(input)
      notify({ kind: 'recording_audio', providerId: 'loopback-push', sourceId: res?.sourceId ?? null })
      return res
    },
    registerAudioProvider(provider) {
      if (!capture?.registerAudioProvider) throw workbenchError('AUDIO_HUB_UNAVAILABLE', '听觉中枢未就绪', 503)
      const registered = capture.registerAudioProvider(provider)
      notify()
      return registered
    },
    transcribeRecording(taskUuid, { force = false } = {}) {
      const id = string(taskUuid, '录音 taskUuid', 160)
      const res = capture?.enqueueRecordingTranscription?.(id, { force: Boolean(force) })
      if (!res?.ok) throw workbenchError('RECORDING_TRANSCRIBE_UNAVAILABLE', res?.reason ?? '无法入队转写', res?.reason === 'source_not_found' ? 404 : 400)
      notify()
      return { ...res, audioQueue: store.taskQueueStats({ types: ['audio_transcribe'] }) }
    },
    async asrHealth({ force = true, providerId = '' } = {}) {
      let speechHealth = null
      let remoteHealth = null
      if (typeof capture?.probeSpeechHealth === 'function') {
        speechHealth = await capture.probeSpeechHealth({ providerId: providerId || '', force: Boolean(force) })
        const pMap = speechHealth?.providers ?? null
        if (providerId) {
          remoteHealth = speechHealth
        } else if (pMap) {
          const directRes = pMap.direct_h20 ?? null
          const dstnRes = pMap.dstn_mcp ?? null
          const legacyRes = pMap.remote_service ?? null
          const chosen = (directRes?.ok ? directRes : null)
            ?? (dstnRes?.ok ? dstnRes : null)
            ?? (legacyRes?.ok ? legacyRes : null)
            ?? (directRes?.enabled ? directRes : null)
            ?? (dstnRes?.enabled ? dstnRes : null)
            ?? legacyRes
            ?? directRes
            ?? dstnRes
            ?? { ok: false, reason: 'unavailable' }
          remoteHealth = {
            ...chosen,
            ok: Boolean(directRes?.ok || dstnRes?.ok || legacyRes?.ok),
            providers: {
              ...(directRes ? { direct_h20: directRes } : {}),
              ...(dstnRes ? { dstn_mcp: dstnRes } : {}),
              ...(legacyRes ? { remote_service: legacyRes } : {}),
            },
          }
        }
      }
      if (!remoteHealth) {
        remoteHealth = await capture?.asrHealth?.({ force: Boolean(force), providerId: providerId || '' })
      }
      const worker = capture?.asrWorkerStatus?.() ?? capture?.audioStatus?.()?.asrWorker ?? null
      const speechSt = capture?.speechStatus?.() ?? worker?.speech ?? null
      return {
        ok: Boolean(remoteHealth?.ok || speechHealth?.ok || worker?.available),
        remoteHealth: remoteHealth ?? { ok: false, reason: 'unavailable' },
        ...(speechHealth ? { speechHealth } : {}),
        providers: speechHealth?.providers ?? remoteHealth?.providers ?? null,
        activeByCapability: speechSt?.activeByCapability ?? null,
        speech: speechSt,
        asrWorker: worker,
        audioQueue: store.taskQueueStats({ types: ['audio_transcribe'] }),
        refineQueue: store.taskQueueStats({ types: ['audio_refine'] }),
      }
    },
    speechRoutesStatus() {
      const worker = capture?.asrWorkerStatus?.() ?? capture?.audioStatus?.()?.asrWorker ?? null
      const speechSt = capture?.speechStatus?.() ?? worker?.speech ?? null
      const providerList = Array.isArray(speechSt?.providers) ? speechSt.providers : []
      const routesSummary = providerList.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        configured: Boolean(p.configured),
        available: Boolean(p.available),
        latencyMs: p.status?.health?.latencyMs ?? null,
        lastHealthOk: p.status?.lastHealthOk ?? (p.kind === 'local_edge' ? Boolean(p.available) : null),
        circuit: p.status?.circuit ?? null,
        streamBackoff: p.status?.streamBackoff ?? null,
        activeForStream: speechSt?.activeByCapability?.stream_asr?.providerId === p.id,
        activeForRefine: speechSt?.activeByCapability?.deep_refine?.providerId === p.id,
        activeForVoiceprint: speechSt?.activeByCapability?.voiceprint_embed?.providerId === p.id,
      }))
      return {
        ok: true,
        speech: speechSt,
        routesSummary,
        activeByCapability: speechSt?.activeByCapability ?? null,
        computeMesh: worker?.computeMesh ?? null,
        refineQueue: store.taskQueueStats({ types: ['audio_refine'] }),
      }
    },
    async speechMeshPoolStatus({ force = false, includeOffline = true } = {}) {
      if (typeof capture?.meshPoolStatus !== 'function') {
        return { hostSupported: false, ok: false, reason: 'unsupported', eligibleNodes: [], allNodes: [] }
      }
      return capture.meshPoolStatus({ force: Boolean(force), includeOffline: includeOffline !== false })
    },
    async probeSpeechHealth({ providerId = '', force = true } = {}) {
      if (typeof capture?.probeSpeechHealth !== 'function') {
        return this.asrHealth({ force })
      }
      const res = await capture.probeSpeechHealth({ providerId, force: Boolean(force) })
      notify({ kind: 'remote_asr_status', ok: Boolean(res?.ok), providerId: providerId || null })
      return {
        ...res,
        speech: capture?.speechStatus?.() ?? null,
      }
    },
    async listAudioMcpTools({ force = false } = {}) {
      if (typeof capture?.listAudioMcpTools !== 'function') {
        throw workbenchError('MCP_UNAVAILABLE', '远端 H20 MCP 服务尚未就绪', 503)
      }
      const tools = await capture.listAudioMcpTools({ force: Boolean(force) })
      return { ok: true, tools }
    },
    async callAudioMcpTool({ name, arguments: toolArgs = {}, timeoutMs = 120_000 } = {}) {
      const toolName = string(name, 'MCP 工具名', 120)
      if (typeof capture?.callAudioMcpTool !== 'function') {
        throw workbenchError('MCP_UNAVAILABLE', '远端 H20 MCP 服务尚未就绪', 503)
      }
      const result = await capture.callAudioMcpTool(toolName, toolArgs && typeof toolArgs === 'object' ? toolArgs : {}, { timeoutMs })
      return { ok: true, tool: toolName, result }
    },
    async readAudioMcpResource(uri) {
      const cleanUri = string(uri, 'MCP 资源 URI', 256)
      if (typeof capture?.readAudioMcpResource !== 'function') {
        throw workbenchError('MCP_UNAVAILABLE', '远端 H20 MCP 服务尚未就绪', 503)
      }
      return capture.readAudioMcpResource(cleanUri)
    },
    async dstnSendEmailCode({ email } = {}) {
      const clean = string(email, 'DSTN 邮箱', 160)
      if (typeof capture?.dstnSendEmailCode !== 'function') {
        throw workbenchError('DSTN_UNAVAILABLE', 'DSTN 客户端不可用', 503)
      }
      return capture.dstnSendEmailCode(clean)
    },
    async dstnVerifyEmailCode({ email, code, deviceName = 'dsh-assistant' } = {}) {
      const cleanEmail = string(email, 'DSTN 邮箱', 160)
      const cleanCode = string(code, '6位验证码', 16)
      if (typeof capture?.dstnVerifyEmailCode !== 'function') {
        throw workbenchError('DSTN_UNAVAILABLE', 'DSTN 客户端不可用', 503)
      }
      const res = await capture.dstnVerifyEmailCode({ email: cleanEmail, code: cleanCode, deviceName })
      notify()
      return res
    },
    async dstnPairMcp({ code } = {}) {
      const cleanCode = string(code, 'DSTN MCP 配对码', 160)
      if (typeof capture?.dstnPairMcp !== 'function') {
        throw workbenchError('DSTN_UNAVAILABLE', 'DSTN 客户端不可用', 503)
      }
      const res = await capture.dstnPairMcp(cleanCode)
      notify({ kind: 'dstn_mcp_paired', supplyId: res.supplyId, serviceId: res.serviceId })
      return res
    },
    async dstnListDirectory() {
      if (typeof capture?.dstnListDirectory !== 'function') {
        throw workbenchError('DSTN_UNAVAILABLE', 'DSTN 客户端不可用', 503)
      }
      const services = await capture.dstnListDirectory()
      return { ok: true, services }
    },
    async dshListMcpServices({ force = false } = {}) {
      if (typeof capture?.dshListMcpServices !== 'function') {
        throw workbenchError('DSH_MCP_UNAVAILABLE', '宿主 DeepShare MCP 服务不可用', 503)
      }
      return capture.dshListMcpServices({ force: Boolean(force) })
    },
    async dshConnectMcpService({ supplyId, serviceId, values, label } = {}) {
      const cleanSupplyId = string(supplyId, '供给方标识 supplyId', 160)
      const cleanServiceId = string(serviceId || 'h20-ear-asr', '服务标识 serviceId', 160)
      if (typeof capture?.dshConnectMcpService !== 'function') {
        throw workbenchError('DSH_MCP_UNAVAILABLE', '宿主 DeepShare MCP 服务不可用', 503)
      }
      const res = await capture.dshConnectMcpService({
        supplyId: cleanSupplyId,
        serviceId: cleanServiceId,
        values: values && typeof values === 'object' ? values : {},
        ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}),
      })
      notify({ kind: 'dsh_mcp_connected', supplyId: res.supplyId, serviceId: res.serviceId, integrationId: res.integrationId })
      return res
    },
    async dshPairMcpService({ code } = {}) {
      const cleanCode = string(code, 'H20 私有配对码', 160)
      if (typeof capture?.dshPairMcpService !== 'function') {
        throw workbenchError('DSH_MCP_UNAVAILABLE', '宿主 DeepShare MCP 服务不可用', 503)
      }
      const res = await capture.dshPairMcpService(cleanCode)
      notify({ kind: 'dsh_mcp_paired', supplyId: res.supplyId ?? null, serviceId: res.serviceId ?? null })
      return res
    },
    async refineRecording(taskUuid, { force = false, sync = false, route = '', providerId = '' } = {}) {
      const id = string(taskUuid, '录音 taskUuid', 160)
      if (sync) {
        if (typeof capture?.refineArchivedRecording !== 'function') {
          throw workbenchError('REFINE_UNAVAILABLE', '离线精修服务尚未就绪', 503)
        }
        const res = await capture.refineArchivedRecording(id, {
          force: Boolean(force),
          reason: 'manual_sync',
          ...(route ? { route: String(route) } : {}),
          ...(providerId ? { providerId: String(providerId) } : {}),
        })
        if (!res?.ok) {
          throw workbenchError('RECORDING_REFINE_FAILED', res?.error ?? res?.reason ?? '离线慢轨精修失败', res?.reason === 'source_not_found' ? 404 : 400)
        }
        notify({ kind: 'recording_refined', sourceId: res.sourceId })
        return { ...res, refineQueue: store.taskQueueStats({ types: ['audio_refine'] }) }
      }
      const res = capture?.enqueueRecordingRefine?.(id, {
        force: Boolean(force),
        reason: 'manual_queue',
        ...(route ? { route: String(route) } : {}),
        ...(providerId ? { providerId: String(providerId) } : {}),
      })
      if (!res?.ok) {
        throw workbenchError('RECORDING_REFINE_UNAVAILABLE', res?.reason ?? '无法入队离线慢轨精修', res?.reason === 'source_not_found' ? 404 : 400)
      }
      notify({ kind: 'recording_refine_queued', sourceId: res.sourceId })
      return { ...res, refineQueue: store.taskQueueStats({ types: ['audio_refine'] }) }
    },
    async batchRefineRecordingsParallel({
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
      route = 'compute_mesh',
      providerId = '',
    } = {}) {
      if (typeof capture?.runBatchRefineRecentParallel !== 'function') {
        throw workbenchError('REFINE_UNAVAILABLE', '个人算力网并行批量精修尚未就绪', 503)
      }
      const res = await capture.runBatchRefineRecentParallel({
        sinceDays: Number(sinceDays) || 30,
        limit: Number(limit) || 20,
        force: Boolean(force),
        highValueOnly: highValueOnly !== false,
        minAudioBytes: Number.isFinite(Number(minAudioBytes)) ? Number(minAudioBytes) : 400_000,
        minEvents: Number.isFinite(Number(minEvents)) ? Number(minEvents) : 8,
        excludeSystemOnly: excludeSystemOnly !== false,
        cleanupLegacyFragments: Boolean(cleanupLegacyFragments),
        skipOralTodos: skipOralTodos !== false,
        skipReDigest: skipReDigest !== false,
        route: route || 'compute_mesh',
        providerId: providerId || '',
      })
      if (!res?.ok && res?.reason) {
        throw workbenchError('RECORDING_REFINE_UNAVAILABLE', res.reason, 400)
      }
      notify({ kind: 'recording_refined' })
      return { ...res, refineQueue: store.taskQueueStats({ types: ['audio_refine'] }) }
    },
    batchRefineRecordings({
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
      route = '',
      providerId = '',
      parallelMesh = false,
    } = {}) {
      if (parallelMesh) {
        return this.batchRefineRecordingsParallel({
          sinceDays,
          limit,
          force,
          highValueOnly,
          minAudioBytes,
          minEvents,
          excludeSystemOnly,
          cleanupLegacyFragments,
          skipOralTodos,
          skipReDigest,
          route: route || 'compute_mesh',
          providerId,
        })
      }
      if (typeof capture?.enqueueBatchRefineRecent !== 'function') {
        throw workbenchError('REFINE_UNAVAILABLE', '离线慢轨精修服务尚未就绪', 503)
      }
      const res = capture.enqueueBatchRefineRecent({
        sinceDays: Number(sinceDays) || 30,
        limit: Number(limit) || 20,
        force: Boolean(force),
        highValueOnly: highValueOnly !== false,
        minAudioBytes: Number.isFinite(Number(minAudioBytes)) ? Number(minAudioBytes) : 400_000,
        minEvents: Number.isFinite(Number(minEvents)) ? Number(minEvents) : 8,
        excludeSystemOnly: excludeSystemOnly !== false,
        cleanupLegacyFragments: Boolean(cleanupLegacyFragments),
        skipOralTodos: skipOralTodos !== false,
        skipReDigest: skipReDigest !== false,
        ...(route ? { route: String(route) } : {}),
        ...(providerId ? { providerId: String(providerId) } : {}),
      })
      if (!res?.ok) {
        throw workbenchError('RECORDING_REFINE_UNAVAILABLE', res?.reason ?? '尚未启用远端语音服务或个人算力网精修路线', 400)
      }
      notify({ kind: 'recording_refine_queued' })
      return { ...res, refineQueue: store.taskQueueStats({ types: ['audio_refine'] }) }
    },
    async migrateVoiceprintsToRemote({ force = false, route = '', providerId = '' } = {}) {
      if (typeof capture?.migrateVoiceprintsToRemote !== 'function') {
        throw workbenchError('VOICEPRINT_UNAVAILABLE', '声纹迁移服务尚未就绪', 503)
      }
      const res = await capture.migrateVoiceprintsToRemote({
        force: Boolean(force),
        ...(route ? { route: String(route) } : {}),
        ...(providerId ? { providerId: String(providerId) } : {}),
      })
      notify({ kind: 'audio_voiceprint_migrated', migratedCount: res?.migratedCount ?? 0 })
      return res
    },
    cleanupVoiceprintFragments({
      legacyEnginesOnly = true,
      maxSampleCount = null,
      maxDurationMs = null,
      dryRun = false,
      removeAudioFiles = true,
    } = {}) {
      if (typeof capture?.cleanupVoiceprintFragments !== 'function') {
        throw workbenchError('VOICEPRINT_UNAVAILABLE', '声纹清理服务尚未就绪', 503)
      }
      const res = capture.cleanupVoiceprintFragments({
        legacyEnginesOnly: legacyEnginesOnly !== false,
        maxSampleCount: maxSampleCount != null ? Number(maxSampleCount) : null,
        maxDurationMs: maxDurationMs != null ? Number(maxDurationMs) : null,
        dryRun: Boolean(dryRun),
        removeAudioFiles: removeAudioFiles !== false,
      })
      if (!dryRun && (res?.dismissed ?? 0) > 0) {
        notify({ kind: 'audio_voiceprint_cleaned', dismissed: res.dismissed })
      }
      return res
    },
    searchRecordings(q, { limit = 20, contextWindow = 2 } = {}) {
      const queryText = String(q ?? '').trim()
      return {
        query: queryText,
        hits: queryText ? store.searchRecordingTranscripts(queryText, { limit, contextWindow }) : [],
      }
    },
    async refreshUnderstanding({ force = false } = {}) {
      capture?.settleAllEligibleSessions?.({ force: true, reason: 'user_refresh' })
      digester?.kick?.()
      await digester?.whenIdle?.()
      const synth = await synthesis?.synthesizeAttention?.({ triggerKind: 'user_demand', pool: 'user', force })
      notify()
      return { accepted: true, synthesis: synth }
    },
    async rebuildMemory({ wait = false, excludeSourceIds = [] } = {}) {
      const reset = store.resetDerivedMemoryForRebuild({
        excludeSourceIds,
        assistantWorkspacePath: resolveAssistantWorkspace(),
        analysisWorkspacePath: resolveAnalysisWorkspace(),
      })
      notify()
      const runJob = (async () => {
        digester?.kick?.()
        await digester?.whenIdle?.()
        const synth = await synthesis?.synthesizeAttention?.({ triggerKind: 'user_demand', pool: 'user', force: true })
        notify()
        return synth
      })()
      if (!wait) {
        void runJob.catch((err) => logger?.warn?.(`dsh-assistant: 后台重新梳理记忆失败: ${err?.message ?? err}`))
        return { accepted: true, running: true, reset }
      }
      const synth = await runJob
      return { accepted: true, running: false, reset, synthesis: synth }
    },
    async refreshFocusPresentations({ focusIds = [], force = false } = {}) {
      const results = []
      for (const id of focusIds.slice(0, 3)) {
        results.push(await synthesis?.synthesizeMatterPresentation?.(id, { force }))
      }
      notify()
      return { accepted: true, results }
    },
    focusPresentationStatus(id) {
      const pres = store.getMatterPresentation(id)
      const m = store.getMatter(id)
      return {
        focusId: id,
        status: pres ? (m?.presentationDirty ? 'stale' : 'ready') : 'missing',
        oneLine: pres?.payload?.oneLine ?? null,
        interpretations: pres?.payload?.interpretations ?? [],
      }
    },
    understandingStatus() {
      return {
        digester: digester?.status?.() ?? null,
        synthesis: synthesis?.status?.() ?? null,
        telemetry: telemetry?.status?.(store.settings()) ?? null,
      }
    },
    telemetryStatus: () => telemetry?.status?.(store.settings()) ?? null,
    resetCircuitBreaker: (opts = {}) => {
      const breaker = telemetry?.resetCircuitBreaker?.({ reason: opts?.reason ?? 'manual_reset' }) ?? null
      const recovery = opts?.requeueFailed === false
        ? (store.requeueRecoverableDigestTasks?.({ errorCodes: ['circuit_breaker_open'], onlyZeroTokenShortCircuit: false }) ?? null)
        : (store.requeueRecoverableDigestTasks?.({ onlyZeroTokenShortCircuit: !opts?.requeueAllFailed }) ?? null)
      if ((recovery?.totalRecovered ?? 0) > 0 || (store.taskQueueStats?.({ types: ['episode_digest'] })?.queued ?? 0) > 0) {
        digester?.kick?.()
      }
      notify()
      return breaker ? { ...breaker, recovery } : { tripped: false, reason: null, trippedAt: null, recovery }
    },
    async recoverBackgroundAnalysis({ requeueAllFailed = false, rerunTodayRsi = false } = {}) {
      const breaker = telemetry?.resetCircuitBreaker?.({ reason: 'diagnostic_recovery' }) ?? null
      const recovery = store.requeueRecoverableDigestTasks?.({
        onlyZeroTokenShortCircuit: !requeueAllFailed,
        includeDeferredQueued: true,
      }) ?? { requeuedFailed: 0, unpausedQueued: 0, totalRecovered: 0, taskIds: [] }
      if (recovery.totalRecovered > 0 || (store.taskQueueStats?.({ types: ['episode_digest'] })?.queued ?? 0) > 0) {
        digester?.kick?.()
      }
      let rsiResult = null
      if (rerunTodayRsi && rsi && typeof rsi.runDailyReview === 'function') {
        rsiResult = await rsi.runDailyReview({ force: true, pool: 'user', triggerKind: 'recovery' })
      }
      notify()
      return {
        breaker,
        recovery,
        rsi: rsiResult,
        queue: store.taskQueueStats?.({ types: ['episode_digest'] }) ?? null,
      }
    },
    isAnalysisSession,
    isRoutineSession,
    isAssistantSession,
    search: (q) => ({ query: q, l1: store.searchL1(q, 20), l2: store.findByEvidence(q, 20) }),
    sessions,
    createSession,
    ensureDedicatedSession,
    assistantSessionsSnapshot,
    listAssistantSessions,
    syncRemoteAssistantSessions,
    createAssistantSession,
    selectAssistantSession,
    renameAssistantSession,
    removeAssistantSession,
    quickReplyAssistantSession,
    syncAssistantInstructions,
    binding: bind,
    registerReference,
    resolveReferences,
    proposeChanges,
    applyChanges,
    handoffToWorkSession,
    isManagedWorkerSession: (sid) => !isAnalysisSession(sid) && !isRoutineSession(sid) && Boolean(orchestrator?.isManagedWorkerSession?.(sid)),
    listTickets: (opts = {}) => orchestrator ? orchestrator.listTickets(opts) : { tickets: [], counts: {}, workspaceCounts: {} },
    getTicketDetail: (ticketId) => {
      if (!orchestrator) throw workbenchError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎未就绪', 503)
      return orchestrator.getTicketDetail(string(ticketId, '工单 ID', 120))
    },
    createTicket: async (body = {}) => {
      if (!orchestrator) throw workbenchError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎未就绪', 503)
      object(body, '工单')
      const res = await orchestrator.createTicket({ ...body, actor: body.actor ?? 'human', origin: 'explicit' }, { awaitDispatch: body.awaitDispatch !== false })
      return { ticket: orchestrator.getTicketDetail(res.ticket.ticketId).ticket, replayed: Boolean(res.replayed), revision: store.revision() }
    },
    executeTicketCommand: async (ticketId, body = {}) => {
      if (!orchestrator) throw workbenchError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎未就绪', 503)
      object(body, '工单操作')
      const res = await orchestrator.executeTicketCommand(string(ticketId, '工单 ID', 120), body, { awaitDispatch: body.awaitDispatch !== false })
      return { ...res, ticket: orchestrator.getTicketDetail(res.ticket.ticketId).ticket, revision: store.revision() }
    },
    executeBatchTickets: async (body = {}) => {
      if (!orchestrator) throw workbenchError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎未就绪', 503)
      object(body, '批量工单操作')
      return orchestrator.executeBatchCommand(body)
    },
    submitWorkerReport: (args, sessionId, callId = null) => {
      if (!orchestrator) throw workbenchError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎未就绪', 503)
      const res = orchestrator.submitWorkerReport(args, sessionId, callId)
      return {
        ok: true,
        ticketId: res.ticket?.ticketId ?? null,
        status: res.ticket?.status ?? null,
        version: res.ticket?.version ?? null,
        replayed: Boolean(res.replayed),
        ignored: Boolean(res.ignored),
      }
    },
    listDailyTodos: (opts = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      return dailyTodo.listTodos(opts)
    },
    createDailyTodo: (body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body, '待办')
      const res = dailyTodo.createTodo(body)
      return { ...res, revision: store.revision() }
    },
    updateDailyTodo: (todoId, body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body, '待办更新')
      const res = dailyTodo.updateTodo(string(todoId, '待办 ID', 120), body)
      return { ...res, revision: store.revision() }
    },
    deleteDailyTodo: (todoId) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const res = dailyTodo.deleteTodo(string(todoId, '待办 ID', 120))
      return { ...res, revision: store.revision() }
    },
    submitDailyTodoFeedback: (targetId, body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body, '反馈参数')
      const res = dailyTodo.submitFeedback(string(targetId, '建议或待办 ID', 160), body)
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    authorizeSystemSchedule: async (body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const res = await dailyTodo.authorizeSystemSchedule(body ?? {})
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    startFeishuLogin: async (body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const res = await dailyTodo.startFeishuLogin(body ?? {})
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    completeFeishuLogin: async (body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const res = await dailyTodo.completeFeishuLogin(body ?? {})
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    promoteDailyTodoToTicket: async (todoId, body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body ?? {}, '派单参数')
      const res = await dailyTodo.promoteToTicket(string(todoId, '待办 ID', 120), body)
      return { ...res, revision: store.revision() }
    },
    refreshDailyTodos: async (body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const res = await dailyTodo.runHourlySynthesis({
        force: body?.force !== false,
        triggerKind: body?.triggerKind || 'manual',
        pool: body?.pool || 'user',
      })
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    receiveDailyTodoCallback: (body = {}, opts = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body, '推进项回调')
      const res = dailyTodo.receiveCallback(body, {
        todoId: opts.todoId ? string(opts.todoId, '待办 ID', 120) : null,
        channel: opts.channel ?? 'webhook',
        actor: opts.actor ?? 'external',
        sessionId: opts.sessionId ? String(opts.sessionId) : null,
      })
      return { ...res, revision: store.revision() }
    },
    listDailyTodoTemplates: (opts = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      return { templates: dailyTodo.listTemplates(opts), revision: store.revision() }
    },
    createDailyTodoTemplate: (body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body, '计划或代办模板')
      const template = dailyTodo.createTemplate(body)
      return { template, revision: store.revision() }
    },
    updateDailyTodoTemplate: (templateId, body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body, '计划或代办模板更新')
      const template = dailyTodo.updateTemplate(string(templateId, '模板 ID', 120), body)
      return { template, revision: store.revision() }
    },
    deleteDailyTodoTemplate: (templateId) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const res = dailyTodo.deleteTemplate(string(templateId, '模板 ID', 120))
      return { ...res, revision: store.revision() }
    },
    generateDailyPlan: async (templateId, body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body ?? {}, '计划生成参数')
      const res = await dailyTodo.generatePlanForToday(string(templateId, '模板 ID', 120), {
        day: body?.day || undefined,
        force: body?.force !== false,
        triggerKind: body?.triggerKind || 'manual',
        pool: body?.pool || 'user',
      })
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    runAssistantRoutine: async (templateId, body = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      object(body ?? {}, '助理代办参数')
      const awaitCompletion = body?.async === true ? false : (body?.awaitCompletion !== false)
      const res = await dailyTodo.runAssistantRoutine(string(templateId, '模板 ID', 120), {
        day: body?.day || undefined,
        force: body?.force !== false,
        triggerKind: body?.triggerKind || 'manual',
        awaitCompletion,
      })
      return { ...res, dailyTodo: dailyTodo.snapshotSummary(), revision: store.revision() }
    },
    listDailyRoutineRuns: (opts = {}) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      const runs = dailyTodo.listRoutineRuns({
        templateId: opts.templateId || null,
        owner: opts.owner || null,
        day: opts.day || null,
        limit: Number(opts.limit) || 30,
      })
      const template = opts.templateId ? store.getDailyTodoTemplate(opts.templateId) : null
      return { runs, ...(template ? { template } : {}), revision: store.revision() }
    },
    getDailyRoutineRun: (runId) => {
      if (!dailyTodo) throw workbenchError('DAILY_TODO_UNAVAILABLE', '今日待办引擎未就绪', 503)
      return { ...dailyTodo.getRoutineRun(string(runId, '运行记录 ID', 120)), revision: store.revision() }
    },
    async infraOverview({ refreshSync = false } = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '四层资源与沙箱引擎未就绪', 503)
      const syncStatus = cloudSync
        ? (refreshSync ? await cloudSync.probeStatus() : cloudSync.cachedStatus())
        : null
      return { ...sandbox.getOverview({ syncStatus }), revision: store.revision() }
    },
    upsertInfraCompute(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '四层资源与沙箱引擎未就绪', 503)
      object(body, '算力单元')
      const computeUnit = store.upsertInfraComputeUnit(body)
      const topologySync = sandbox.syncTopologyToFile()
      notify()
      return { computeUnit, topologySync, revision: store.revision() }
    },
    upsertInfraStorage(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '四层资源与沙箱引擎未就绪', 503)
      object(body, '存储单元')
      const storageUnit = store.upsertInfraStorageUnit(body)
      const topologySync = sandbox.syncTopologyToFile()
      notify()
      return { storageUnit, topologySync, revision: store.revision() }
    },
    upsertInfraTask(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '四层资源与沙箱引擎未就绪', 503)
      object(body, '任务算力映射')
      const taskMapping = store.upsertInfraTaskMapping(body)
      const topologySync = sandbox.syncTopologyToFile()
      notify()
      return { taskMapping, topologySync, revision: store.revision() }
    },
    sandboxStatus() {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      return { ...sandbox.getSandboxStatus(), revision: store.revision() }
    },
    async runSandboxAudit(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      const syncStatus = cloudSync ? await cloudSync.probeStatus() : null
      const audit = sandbox.runSelfAudit({
        includeRedTeam: body?.includeRedTeam !== false,
        syncStatus,
      })
      return { audit, sandbox: sandbox.getSandboxStatus(), revision: store.revision() }
    },
    upgradeSandboxProfile(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      object(body, '沙箱升级参数')
      const res = sandbox.upgradeSandboxProfile(string(body.version ?? body.targetVersion, '目标沙箱版本', 32), {
        changelog: body.changelog ? String(body.changelog) : '',
      })
      return { ...res, revision: store.revision() }
    },
    generateSandboxManifest(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      object(body, '沙箱模板参数')
      return sandbox.generateManifest({
        taskId: string(body.taskId, '任务 ID', 160),
        target: body.target ? String(body.target) : 'github_actions',
        scheduleCron: body.scheduleCron ? String(body.scheduleCron) : '',
        image: body.image ? String(body.image) : 'node:22-alpine',
        rotateSecret: Boolean(body.rotateSecret),
        egressAllowlist: Array.isArray(body.egressAllowlist) ? body.egressAllowlist : [],
      })
    },
    ingestSandboxEnvelope(body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      object(body, '回流信封参数')
      const rawEnvelope = body.envelope !== undefined ? body.envelope : body
      const res = sandbox.ingestEnvelope(rawEnvelope, {
        taskId: body.taskId ? String(body.taskId) : '',
        computeUnitId: body.computeUnitId ? String(body.computeUnitId) : '',
        sourcePath: body.sourcePath ? String(body.sourcePath) : null,
        persistToMemory: body.persistToMemory !== false,
      })
      return { ...res, revision: store.revision() }
    },
    listSandboxQuarantine(opts = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      const items = store.listSandboxQuarantine({
        status: opts.status || null,
        taskId: opts.taskId || null,
        limit: Number(opts.limit) || 50,
      })
      return {
        items,
        openCount: store.countSandboxQuarantine({ status: 'quarantined' }),
        totalCount: store.countSandboxQuarantine({ status: null }),
        revision: store.revision(),
      }
    },
    resolveSandboxQuarantine(quarantineId, body = {}) {
      if (!sandbox) throw workbenchError('INFRA_UNAVAILABLE', '沙箱引擎未就绪', 503)
      object(body, '隔离处置参数')
      const item = store.resolveSandboxQuarantine(string(quarantineId, '隔离 ID', 120), {
        status: body.status || 'reviewed_dismissed',
        resolutionNote: body.note ?? body.resolutionNote ?? '',
      })
      notify()
      return { item, revision: store.revision() }
    },
    async cloudSyncStatus() {
      if (!cloudSync) throw workbenchError('CLOUD_SYNC_UNAVAILABLE', '云存储同步总线未就绪', 503)
      return { ...(await cloudSync.probeStatus()), revision: store.revision() }
    },
    async runCloudSync(body = {}) {
      if (!cloudSync) throw workbenchError('CLOUD_SYNC_UNAVAILABLE', '云存储同步总线未就绪', 503)
      const res = await cloudSync.syncNow({
        scopes: body?.scopes ?? ['all'],
        dryRun: Boolean(body?.dryRun),
        olderThanDays: body?.olderThanDays !== undefined ? Number(body.olderThanDays) : 14,
        taskIds: Array.isArray(body?.taskIds) ? body.taskIds : null,
      })
      return { ...res, revision: store.revision() }
    },
    getProposal,
    listProposals,
    applyProposal,
    rejectProposal,
    revertProposal,
    submit,
    withdraw,
    sessionAllowed,
    readForAgent,
    readForAgentWithNovaMemory,
    novaMemoryStatus: () => novaMemoryBridge.status(),
    queryNovaMemory: (opts = {}) => novaMemoryBridge.query(opts),
    novaMemorySnapshot: (ns = null, opts = {}) => novaMemoryBridge.snapshot(ns, opts),
    drainNovaMemory: (ns = null, opts = {}) => novaMemoryBridge.drain(ns, opts),
    configureNovaMemory: (patch = {}) => {
      const res = novaMemoryBridge.configure(patch)
      notify({ kind: 'novamemory_configured' })
      return res
    },
    listNovaMemoryMcpServices: (opts = {}) => novaMemoryBridge.listMcpServices(opts),
    connectNovaMemoryMcpService: async (opts = {}) => {
      const res = await novaMemoryBridge.connectMcpService(opts)
      notify({ kind: 'novamemory_mcp_connected' })
      return res
    },
    pairNovaMemoryMcpService: async (opts = {}) => {
      const res = await novaMemoryBridge.pairMcpService(opts)
      notify({ kind: 'novamemory_mcp_paired' })
      return res
    },
    bridgeRecordingToNovaMemory: (sourceId, opts = {}) => novaMemoryBridge.bridgeRecordingSource(sourceId, opts),
    reply,
    agentUpdate: agentUpdateMatter,
    agentUpdateMaterial,
    agentUpdateStance,
    followup,
    hiddenWorkspacePolicy: buildHiddenWorkspacePolicy,
    pruneInternalWorkspacesFromRegistry,
    async models() {
      const llm = service('llm')
      const providers = typeof llm?.listProviders === 'function' ? (llm.listProviders() ?? []) : []
      let defaultModel = null
      const defaultModelSvc = service('agentDefaultModel')
      if (typeof defaultModelSvc?.currentSelection === 'function') {
        try {
          defaultModel = defaultModelSvc.currentSelection() ?? null
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 读取宿主默认模型配置失败: ${err?.message ?? err}`)
        }
      }
      const modelCtrl = service('modelController')
      let modelCatalog = null
      if (typeof modelCtrl?.catalog === 'function') {
        try {
          modelCatalog = (await modelCtrl.catalog()) ?? null
        } catch (err) {
          logger?.warn?.(`dsh-assistant: modelController.catalog() 读取失败，尝试降级构建模型目录: ${err?.message ?? err}`)
        }
      } else {
        const sessionCtrl = service('sessionController')
        if (typeof sessionCtrl?.modelCatalog === 'function') {
          try {
            modelCatalog = (await sessionCtrl.modelCatalog()) ?? null
          } catch (err) {
            logger?.warn?.(`dsh-assistant: sessionController.modelCatalog() 读取失败，尝试降级构建模型目录: ${err?.message ?? err}`)
          }
        }
      }
      const hasUsableCatalog = Boolean(
        modelCatalog
        && Array.isArray(modelCatalog.groups)
        && (modelCatalog.groups.length > 0 || providers.length === 0),
      )
      if (!hasUsableCatalog && typeof llm?.listModels === 'function' && providers.length > 0) {
        const built = await Promise.all(providers.map(async (provider) => {
          const providerId = String(provider?.id ?? '').trim()
          const providerName = String(provider?.name ?? providerId).trim() || providerId
          if (!providerId) return null
          try {
            const rawModels = (await llm.listModels(providerId)) ?? []
            const entries = await Promise.all(rawModels.map(async (model) => {
              const modelId = String(model?.id ?? '').trim()
              if (!modelId) return null
              let resolved = null
              if (typeof llm.resolveModelInfo === 'function') {
                try {
                  resolved = await llm.resolveModelInfo(providerId, modelId)
                } catch (err) {
                  logger?.debug?.(`dsh-assistant: 解析模型详情失败（${providerId}/${modelId}）: ${err?.message ?? err}`)
                }
              }
              const rawReasoning = resolved?.reasoning ?? model?.reasoning
              let reasoning
              if (rawReasoning && Array.isArray(rawReasoning.efforts)) {
                reasoning = {
                  efforts: rawReasoning.efforts.map((effort) => ({
                    id: effort.id,
                    name: effort.name ?? effort.id,
                    ...(effort.description === undefined ? {} : { description: effort.description }),
                  })),
                  ...(rawReasoning.defaultEffort === undefined ? {} : { defaultEffort: rawReasoning.defaultEffort }),
                }
              }
              return {
                id: modelId,
                name: String(model?.name ?? modelId).trim() || modelId,
                ...(model?.description === undefined ? {} : { description: model.description }),
                ...(reasoning === undefined ? {} : { reasoning }),
                ...(model?.badge === undefined ? {} : { badge: model.badge }),
              }
            }))
            return {
              kind: 'group',
              group: { id: providerId, name: providerName, models: entries.filter(Boolean) },
            }
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 列出模型提供方失败（${providerId}）: ${err?.message ?? err}`)
            return {
              kind: 'failure',
              failure: {
                id: providerId,
                name: providerName,
                message: err instanceof Error ? err.message : String(err),
              },
            }
          }
        }))
        const groups = built.filter((item) => item?.kind === 'group' && item.group.models.length > 0).map((item) => item.group)
        const failures = built.filter((item) => item?.kind === 'failure').map((item) => item.failure)
        if (!modelCatalog || !Array.isArray(modelCatalog.groups) || groups.length > 0 || failures.length > 0) {
          const existingFailures = Array.isArray(modelCatalog?.failures) ? modelCatalog.failures : []
          modelCatalog = {
            ...(defaultModel ? { default: { ...defaultModel } } : (modelCatalog?.default ? { default: modelCatalog.default } : {})),
            routableProviders: groups.map((group) => group.id),
            groups,
            failures: failures.length > 0 ? failures : existingFailures,
          }
        }
      }
      return {
        providers,
        modelCatalog,
        ...(defaultModel ? { defaultModel } : {}),
      }
    },
  }
}
