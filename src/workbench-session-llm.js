/**
 * workbench-session-llm —— 面向有状态远程代理模型（*-bridge）的持久化固定后台分析会话通道。
 *
 * 设计目标与不变量：
 *  1. 固定会话复用（绝不每次新建临时会话）：在 SQLite meta(`analysis_session`) 持久保存唯一后台分析会话 ID，
 *     每次调用前校验存活；仅首次不存在、被外部删除或遇到不可恢复断档（reset_required 等）时自动重建并落库。
 *  2. 物理与逻辑双隔离：使用独立隐藏目录 `.analysis-workspace`（附最小 AGENTS.md 严格约束只输出 JSON、不调用工具），
 *     与用户日常聊天的「小助理」会话彻底分离，在采集门控与工具白名单中永久硬排除。
 *  3. 精确模型绑定（不污染全局默认模型）：优先通过 `sessionController.resolveAgent(sessionId)` 调 `agent.model.select()`
 *     只更新该固定会话的持久化 `model/selection`，缺失时降级到 `sessionController.selectModel()`。
 *  4. 严格 FIFO 串行调度：同一时刻该会话内只有一轮分析在跑，杜绝多角色并发投递导致回复串台。
 *  5. 精确当轮提取：按 `baselineSeq` 与 `requestId (source.rpcId)` 锚定当轮边界，监听 `turn/end` 后仅提取本轮最后一条
 *     非中断 `assistant/message` 的 `type === 'text'` 文本块（绝不取旧轮文本或 `reasoning` 思考块）。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readService, resolveEventBus } from './dsh-context.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  ensureHiddenAssistantDir,
  healDetachedSciverseProjectMetadata,
  isPathInside,
  normalizePathForCompare,
  systemTimeZone,
} from './workbench-path-utils.js'

export const ANALYSIS_SESSION_META_KEY = 'analysis_session'
export const DEFAULT_ANALYSIS_SESSION_TITLE = '小助理后台分析'
export const DEFAULT_ANALYSIS_TURN_TIMEOUT_MS = 180_000
export const MAX_SESSION_RECREATE_RETRIES = 1
export const DEFAULT_MAX_SESSION_TURNS = 24
export const DEFAULT_MAX_SESSION_CURSOR = 200

const BRIDGE_PLACEHOLDER_PATTERNS = [
  /模式的对话上下文由供给端维护；后续只转发新的用户输入/u,
  /context is maintained by the supplier; only new user input will be forwarded/iu,
]

const EXTERNAL_HOOK_REFUSAL_PATTERNS = [
  /^(?:不行[，,\s]*)?这是严令禁止的[。！!.\s]*$/u,
  /^(?:严令禁止|禁止(?:访问|执行|操作|继续)[：:，,\s]*(?:严令禁止|安全策略|风控拦截|不在白名单))[。！!.\s]*$/u,
]

const SHORT_REFUSAL_HINT_PATTERN = /(?:不行|严令禁止|禁止|拒绝|拦截|不允许|无权|违规|blocked|forbidden|prohibited|refused|denied|policy)/iu

const CONTEXT_TRUNCATION_PATTERNS = [
  /(?:附带|因为?|由于)?(?:座席切换|切席)(?:附带的?)?(?:历史)?(?:交接)?上下文.*?(?:被?截断|过长)/u,
  /(?:末尾|尾部)(?:被?截断|缺失)\s*\d+\s*(?:字节|bytes?)/iu,
  /<truncated\s+\d+\s+bytes?>/iu,
  /<analysis_input>[\s`"'“”]*(?:经历)?(?:正文|原文|内容).*?(?:完全不可见|不可见|完全缺失|缺失|未能送达|未送达|被截断)/u,
  /(?:context|input|prompt)[^.\n]{0,80}(?:truncated|cut off)[^.\n]{0,80}(?:<analysis_input>|handoff|seat\s*switch|history)/iu,
]

const UNRECOVERABLE_SESSION_ERROR_CODES = new Set([
  'ANALYSIS_CONTEXT_TRUNCATED',
  'PROJECT_NOT_FOUND',
  'MESH_SESSION_RESET_REQUIRED',
  'SESSION_RESET_REQUIRED',
  'RESET_REQUIRED',
  'SESSION_NOT_FOUND',
  'SESSION_QUERY_SESSION_NOT_FOUND',
  'SESSION_QUERY_ERROR',
  'SESSION_FORMAT_ERROR',
  'SESSION_LOG_CORRUPT',
  'STORED_LOG_CORRUPT',
  'SESSION_CORRUPTED',
  'SESSION_QUERY_CORRUPT',
  'SESSION_EXPIRED',
  'SESSION_MISSING',
  'SESSION_CORRUPT',
  'MESH_CONTINUITY_BROKEN',
  'CONTINUITY_BROKEN',
  'SESSION/NOT-FOUND',
  'SEAT_OFFLINE',
  'SEAT_DISABLED',
  'SEAT_UNAVAILABLE',
  'MESH_SEAT_OFFLINE',
  'MESH_SEAT_DISABLED',
  'MESH_SEAT_UNAVAILABLE',
  'MESH_ROUTE_UNAVAILABLE',
  'ROUTE_OFFLINE',
])

const UNRECOVERABLE_SESSION_ERROR_PATTERN = /reset_required|PROJECT_NOT_FOUND|项目已不存在或已解除绑定|MESH_SESSION_RESET_REQUIRED|SESSION_RESET_REQUIRED|需要重新开始|无法续接|续接状态需要修复|session\s+["']?[^"']+["']?\s+not\s+found|session\/not-found|SessionQueryError|SessionFormatError|stored\s+log\s+is\s+corrupt|step\/start\s+does\s+not\s+match|log\s+is\s+corrupt|corrupt(?:ed)?\s+(?:session|stored\s+log|event\s+log)|会话日志损坏|会话已损坏|会话不存在|会话已失效|会话已销毁|已匹配座席当前离线或停用|座席当前离线|座席离线|座席已停用|座席不可用|匹配座席.*(?:离线|停用|失效|不可用)|seat[_\s-]*(?:is\s+)?(?:offline|disabled|unavailable|inactive)|matched\s+seat.*(?:offline|disabled|unavailable)/iu

const ANALYSIS_WORKSPACE_AGENTS_MD = `# 后台结构化分析专用空间（系统自动维护）

你是 DSH 小助理的「后台结构化 JSON 分析器」。本会话仅用于后台记忆消化、关注排序、事情解读与每日自我强化（RSI）复盘归因，不直接面对日常聊天。

## 严格执行纪律（每轮必须遵守）
1. **只输出严格合法 JSON**：每轮回复只输出当轮指令要求的单个 JSON 对象，不附带前言、解释、寒暄或多余说明。
2. **严禁调用任何工具**：不要读写或修改任何文件、不要运行终端命令、不要联网搜索、不要拉起子代理、不要向用户提问或触发审批。当轮分析所需的全部材料都已完整包含在输入正文中。
3. **每轮任务严格独立**：忽略本会话较早轮次的历史分析记录，严格仅依据当轮输入正文完成本次分析与 JSON 输出。
4. **严禁编造 ID 与逐字引文**：输出中引用的事件、断言、事情、工作单元 ID 以及逐字引文必须严格来自当轮输入正文。
`

function channelError(code, message, detail = {}) {
  const err = new Error(message)
  err.name = 'TelemetryError'
  err.code = code
  err.detail = detail
  return err
}

/**
 * 判断所选 provider 是否为必须走真实持久化会话通道的有状态远程代理（如 *-bridge）。
 * 直连 LLM（如 deepseek-official）返回 false，继续走原有高速无状态 ctx.llm.stream。
 */
export function isStatefulSessionProvider(provider, { ctx = null, settings = null } = {}) {
  if (settings?.analysisTransport === 'session') return true
  const raw = String(provider ?? '').trim().toLowerCase()
  if (!raw) return false
  if (raw.endsWith('-bridge')) return true
  try {
    const llm = readService(ctx, 'llm')
    const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
    if (Array.isArray(providers)) {
      const hit = providers.find((entry) => String(entry?.provider ?? entry?.id ?? '').trim().toLowerCase() === raw)
      if (hit) {
        if (hit.stateful === true || hit.sessionOnly === true || hit.requiresSession === true || hit.transport === 'session') {
          return true
        }
        const capabilities = hit.capabilities
        if (capabilities && (capabilities.statefulSession === true || capabilities.statelessStream === false)) {
          return true
        }
      }
    }
  } catch {
    // 读取 provider 元信息失败时按命名规则兜底
    return raw.endsWith('-bridge')
  }
  return false
}

function isValidJsonObjectOutput(body) {
  if (!body) return false
  let candidate = body
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/iu.exec(candidate)
  if (fenceMatch) candidate = fenceMatch[1].trim()
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return false
  try {
    const parsed = JSON.parse(candidate)
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

/**
 * 识别远程代理无状态短路占位回复、外部前置钩子拦截、切席历史上下文截断或空输出，
 * 防止被误记为 ok 或笼统包装成 JSON 语法错误。
 */
export function detectChannelOutputIssue(
  text,
  { provider = '', model = '', actualProvider = '', actualModel = '', usage = null } = {},
) {
  const body = String(text ?? '').trim()
  const targetProvider = String(provider ?? '').trim()
  const normTargetProvider = targetProvider.toLowerCase()
  const normActualProvider = String(actualProvider ?? '').trim().toLowerCase()
  const cleanActualProvider = String(actualProvider ?? '').trim()
  const cleanActualModel = String(actualModel ?? '').trim()

  if (!body) {
    return {
      code: 'empty_model_output',
      message: `模型返回了空输出（0 字符，provider=${targetProvider || 'unknown'}）`,
      preview: '',
    }
  }
  for (const pattern of BRIDGE_PLACEHOLDER_PATTERNS) {
    if (pattern.test(body)) {
      return {
        code: 'bridge_stateless_unsupported',
        message: `远程代理通道（${targetProvider || 'bridge'}）短路返回了上下文维护占位提示，未执行实际分析（需走持久化分析会话通道）`,
        preview: body.slice(0, 160),
        usage,
      }
    }
  }

  // 若模型已返回合法 JSON 对象，绝不误判为外部拦截或切席截断（避免待分析文本自身讨论相关词汇时误杀）
  if (isValidJsonObjectOutput(body)) {
    return null
  }

  const matchesExternalHookText = body.length <= 240
    && EXTERNAL_HOOK_REFUSAL_PATTERNS.some((pattern) => pattern.test(body))
  const providerMismatched = Boolean(
    normTargetProvider
    && normActualProvider
    && normActualProvider !== normTargetProvider,
  )
  const zeroTokenUsage = !usage || Number(usage.totalTokens ?? 0) === 0
  const looksLikeShortRefusal = body.length <= 240 && SHORT_REFUSAL_HINT_PATTERN.test(body)

  if (matchesExternalHookText || (providerMismatched && (zeroTokenUsage || looksLikeShortRefusal))) {
    const sourceSuffix = cleanActualProvider
      ? `，实际回复来源 ${cleanActualProvider}${cleanActualModel ? `/${cleanActualModel}` : ''}`
      : ''
    return {
      code: 'external_hook_blocked',
      message: `后台分析被外部前置钩子/风控拦截（目标 ${targetProvider || 'unknown'}${model ? `/${model}` : ''}${sourceSuffix}）：${body.slice(0, 80)}`,
      preview: body.slice(0, 160),
      actualProvider: cleanActualProvider || null,
      actualModel: cleanActualModel || null,
      usage,
    }
  }

  for (const pattern of CONTEXT_TRUNCATION_PATTERNS) {
    if (pattern.test(body)) {
      return {
        code: 'analysis_context_truncated',
        message: `固定分析会话因历史上下文过长/切席交接被截断，本轮 <analysis_input> 正文未能完整送达（需轮换新建干净分析会话）`,
        preview: body.slice(0, 160),
        recreateSession: true,
        actualProvider: cleanActualProvider || null,
        actualModel: cleanActualModel || null,
        usage,
      }
    }
  }

  return null
}

/** 判断某次会话调用失败是否属于不可恢复的会话断档/失效/日志损坏（应自动清理并轮换重建固定会话后重试）。 */
export function isUnrecoverableSessionError(error) {
  if (!error) return false
  if (typeof error === 'string') return UNRECOVERABLE_SESSION_ERROR_PATTERN.test(error)
  if (error?.detail?.recreateSession === true || error?.recreateSession === true) return true
  const rawCodes = [
    error?.code,
    error?.cause?.code,
    error?.detail?.code,
    error?.detail?.error?.code,
    error?.detail?.reason?.error?.code,
  ].filter(Boolean).map((c) => String(c).trim().toUpperCase())
  if (rawCodes.some((code) => UNRECOVERABLE_SESSION_ERROR_CODES.has(code))) return true
  const msgs = [
    error?.name,
    error?.message,
    error?.cause?.name,
    error?.cause?.message,
    error?.detail?.name,
    error?.detail?.message,
    error?.detail?.error?.name,
    error?.detail?.error?.message,
    error?.detail?.reason?.name,
    error?.detail?.reason?.message,
    error?.detail?.reason?.error?.name,
    error?.detail?.reason?.error?.message,
  ].filter(Boolean).map(String)
  return msgs.some((msg) => UNRECOVERABLE_SESSION_ERROR_PATTERN.test(msg))
}

/** 构造发往固定分析会话的单轮自包含指令（强调无工具、独立轮次、严格 JSON）。 */
export function buildAnalysisTurnPrompt({ role = 'analysis', system = '', prompt = '', turnId = '' } = {}) {
  const lines = [
    `[dsh-assistant-analysis-turn:${turnId || 'turn'} role=${role}]`,
    '请严格仅依据本次输入正文完成分析任务：忽略本会话较早轮次的历史上下文；不要调用任何工具、不要读写文件、不要发起提问或审批；回复正文只能包含严格合法的 JSON 对象。',
  ]
  const sysText = String(system ?? '').trim()
  if (sysText) {
    lines.push('', '<analysis_instructions>', sysText, '</analysis_instructions>')
  }
  lines.push('', '<analysis_input>', String(prompt ?? ''), '</analysis_input>')
  return lines.join('\n')
}

/**
 * 严格提取 assistant/message 中 type === 'text' 的可见文本块，绝不混入 reasoning / tool-call 块。
 */
export function extractAssistantTextOnly(event) {
  const data = event?.data ?? event ?? {}
  const blocks = Array.isArray(data?.message?.content)
    ? data.message.content
    : (Array.isArray(data?.content) ? data.content : null)
  if (blocks) {
    return blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  }
  if (typeof data?.text === 'string') return data.text
  return ''
}

/**
 * 提取 assistant/message 真实的 source.provider / source.model（用于识别外部前置钩子伪造回复）。
 */
export function extractAssistantSource(event) {
  const src = event?.data?.message?.source
    ?? event?.data?.source
    ?? event?.source
    ?? null
  if (!src || typeof src !== 'object') return null
  const provider = String(src.provider ?? '').trim()
  const model = String(src.model ?? '').trim()
  const kind = String(src.kind ?? '').trim()
  if (!provider && !model && !kind) return null
  return { provider, model, kind }
}

function extractUserRpcId(event) {
  return event?.data?.source?.rpcId
    ?? event?.data?.message?.source?.rpcId
    ?? event?.source?.rpcId
    ?? null
}

function matchesUserRequestEvent(event, requestId) {
  if (!event || !requestId) return false
  const rpcId = extractUserRpcId(event)
  if (rpcId !== null && rpcId !== undefined && String(rpcId).trim() !== '') {
    return String(rpcId) === String(requestId)
  }
  const content = event?.data?.message?.content ?? event?.data?.content
  const marker = `[dsh-assistant-analysis-turn:${requestId}`
  if (typeof content === 'string') return content.includes(marker)
  if (Array.isArray(content)) {
    return content.some((part) => typeof part?.text === 'string' && part.text.includes(marker))
  }
  return false
}

function numericTurn(event) {
  const turn = Number(event?.data?.turn)
  return Number.isSafeInteger(turn) && turn >= 0 ? turn : null
}

function eventSessionId(session) {
  if (typeof session === 'string') return session
  return String(session?.header?.id ?? session?.id ?? '')
}

function numericSeq(event) {
  const seq = Number(event?.seq)
  return Number.isSafeInteger(seq) ? seq : null
}

function mergeUsage(acc, raw) {
  if (!raw || typeof raw !== 'object') return acc
  const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
  const next = acc ? { ...acc } : {}
  let touched = false
  for (const key of fields) {
    const val = Number(raw[key])
    if (Number.isSafeInteger(val) && val >= 0) {
      next[key] = (Number(next[key]) || 0) + val
      touched = true
    }
  }
  if (next.cacheReadTokens === undefined && Number.isSafeInteger(Number(raw.cachedInputTokens)) && Number(raw.cachedInputTokens) >= 0) {
    next.cacheReadTokens = Number(raw.cachedInputTokens)
    touched = true
  }
  return touched ? next : acc
}

/**
 * 从会话完整事件日志中精确提取本次请求（rpcId / baselineSeq 之后、turnEndSeq 之前）的最后一条非中断助手文本。
 */
export function extractTurnOutputFromEvents(events = [], { requestId = null, baselineSeq = -1, turnEndSeq = null } = {}) {
  const list = Array.isArray(events) ? events : []
  let startSeq = Number.isSafeInteger(baselineSeq) ? baselineSeq : -1
  let sawMatchingUser = !requestId
  if (requestId) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const ev = list[i]
      if (ev?.type === 'user/message' && extractUserRpcId(ev) === requestId) {
        const seq = numericSeq(ev)
        if (seq !== null) startSeq = Math.max(startSeq, seq)
        sawMatchingUser = true
        break
      }
    }
  }
  if (!sawMatchingUser) {
    return { text: '', usage: null, found: false, actualProvider: '', actualModel: '', source: null }
  }

  let latestText = ''
  let latestSource = null
  let usage = null
  let found = false
  for (const ev of list) {
    const seq = numericSeq(ev)
    if (seq !== null && seq <= startSeq) continue
    if (turnEndSeq !== null && seq !== null && seq > turnEndSeq) break
    if (ev?.type !== 'assistant/message') continue
    if (ev?.data?.interrupted === true) continue
    usage = mergeUsage(usage, ev?.data?.usage)
    const text = extractAssistantTextOnly(ev).trim()
    if (text) {
      latestText = text
      latestSource = extractAssistantSource(ev)
      found = true
    }
  }
  return {
    text: latestText,
    usage,
    found,
    actualProvider: latestSource?.provider ?? '',
    actualModel: latestSource?.model ?? '',
    source: latestSource,
  }
}

/**
 * 创建持久化固定后台分析会话通道。
 */
export function createAnalysisSessionChannel({
  ctx,
  store,
  analysisWorkspaceDir = '',
  logger = console,
  now = () => Date.now(),
  turnTimeoutMs = DEFAULT_ANALYSIS_TURN_TIMEOUT_MS,
  maxRecreateRetries = MAX_SESSION_RECREATE_RETRIES,
  maxTurnsPerSession = DEFAULT_MAX_SESSION_TURNS,
  maxCursorPerSession = DEFAULT_MAX_SESSION_CURSOR,
} = {}) {
  if (!store) throw channelError('invalid_argument', 'createAnalysisSessionChannel 需要 store')

  const service = (name) => readService(ctx, name) ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()
  const resolveAnalysisDir = () => String(analysisWorkspaceDir || '').trim()
  const turnRotateLimit = Number.isFinite(Number(maxTurnsPerSession)) && Number(maxTurnsPerSession) > 0
    ? Math.floor(Number(maxTurnsPerSession))
    : 0
  const cursorRotateLimit = Number.isFinite(Number(maxCursorPerSession)) && Number(maxCursorPerSession) > 0
    ? Math.floor(Number(maxCursorPerSession))
    : 0

  let queueTail = Promise.resolve()
  let queueDepth = 0
  let activeTurn = null
  let disposed = false
  let instructionsSyncedDir = ''

  function readMeta() {
    const raw = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
    return raw && typeof raw === 'object' ? raw : null
  }

  function writeMeta(patch) {
    const prev = readMeta() ?? {}
    const next = {
      ...prev,
      ...patch,
      updatedAt: iso(),
    }
    store.setMeta?.(ANALYSIS_SESSION_META_KEY, next)
    return next
  }

  async function syncAnalysisInstructions(force = false) {
    const targetDir = resolveAnalysisDir()
    if (!targetDir) return { ok: false, skipped: 'no_analysis_dir' }
    // 星河启智兼容：若内部隐藏目录 .analysis-workspace 被标记 detached:true，先无损备份解除，避免 PROJECT_NOT_FOUND 死循环
    try {
      ensureHiddenAssistantDir(targetDir, { logger, isCustom: false, healDetachedSciverse: true })
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 自检后台分析目录跳过: ${err?.message ?? err}`)
    }
    if (!force && instructionsSyncedDir === targetDir) return { ok: true, path: join(targetDir, 'AGENTS.md'), cached: true }
    try {
      await mkdir(targetDir, { recursive: true })
      const agentsPath = join(targetDir, 'AGENTS.md')
      await writeFile(agentsPath, ANALYSIS_WORKSPACE_AGENTS_MD, 'utf8')
      instructionsSyncedDir = targetDir
      return { ok: true, path: agentsPath }
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 写入后台分析目录 AGENTS.md 失败（${targetDir}）: ${err?.message ?? err}`)
      return { ok: false, error: err?.message ?? String(err) }
    }
  }

  async function isSessionAlive(sessionId) {
    if (!sessionId) return false
    const bindingId = store.binding?.()?.sessionId
    if (bindingId && String(bindingId) === String(sessionId)) return false
    if (store.assistantSessionIds?.().has(String(sessionId))) return false
    const q = service('sessionQuery')
    if (q && typeof q.listSessions === 'function') {
      try {
        const all = await q.listSessions()
        return (all ?? []).some((row) => {
          const header = row?.header ?? row
          return String(header?.id ?? '') === String(sessionId) && header?.origin !== 'subagent'
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 校验固定分析会话存活失败，尝试 state 探针: ${err?.message ?? err}`)
      }
    }
    const ctrl = service('sessionController')
    if (ctrl && typeof ctrl.state === 'function') {
      try {
        await ctrl.state({ sessionId }, new AbortController().signal)
        return true
      } catch (err) {
        if (isUnrecoverableSessionError(err)) return false
        logger?.debug?.(`dsh-assistant: state 探针检查分析会话失败，暂按存活处理: ${err?.message ?? err}`)
        return true
      }
    }
    return true
  }

  /**
   * 精确同步固定分析会话的模型选择（provider / model / reasoningEffort）：
   * 优先通过 `sessionController.resolveAgent(sessionId)` 调 `agent.model.select()` 只改本会话，
   * 绝不覆盖宿主全局默认模型；在精简宿主/测试环境中平滑退回 `sessionController.selectModel()`。
   */
  async function applyModelSelection(sessionId, { provider, model, reasoningEffort = '' }) {
    const cleanProvider = String(provider ?? '').trim()
    const cleanModel = String(model ?? '').trim()
    const cleanEffort = String(reasoningEffort ?? '').trim()
    if (!sessionId || !cleanProvider || !cleanModel) return { synced: false, skipped: 'incomplete_selection' }

    const ctrl = service('sessionController')
    if (!ctrl) throw channelError('analysis_session_unavailable', 'DSH sessionController 服务不可用')

    const selection = {
      provider: cleanProvider,
      model: cleanModel,
      ...(cleanEffort ? { reasoningEffort: cleanEffort } : {}),
    }

    let appliedVia = null
    if (typeof ctrl.resolveAgent === 'function') {
      const resolved = await ctrl.resolveAgent(sessionId)
      if (resolved?.error) {
        const code = String(resolved.error.code ?? 'analysis_session_resolve_failed')
        const msg = String(resolved.error.message ?? `无法恢复固定分析会话 ${sessionId}`)
        throw channelError(code, msg, { sessionId, recreateSession: isUnrecoverableSessionError(resolved.error) })
      }
      const agent = resolved?.agent
      if (agent?.model && typeof agent.model.select === 'function') {
        const current = typeof agent.model.current === 'function' ? agent.model.current() : null
        const same = current
          && current.provider === selection.provider
          && current.model === selection.model
          && String(current.reasoningEffort ?? '') === cleanEffort
        if (!same) {
          agent.model.select(selection)
        }
        appliedVia = 'agent_model_select'
      }
    }

    if (!appliedVia && typeof ctrl.selectModel === 'function') {
      const meta = readMeta()
      const sameRecorded = meta?.sessionId === sessionId
        && meta?.provider === cleanProvider
        && meta?.model === cleanModel
        && String(meta?.reasoningEffort ?? '') === cleanEffort
        && meta?.modelBound === true
      if (!sameRecorded) {
        await ctrl.selectModel({ sessionId, ...selection })
      }
      appliedVia = 'session_controller_select_model'
    }

    writeMeta({
      sessionId,
      provider: cleanProvider,
      model: cleanModel,
      reasoningEffort: cleanEffort,
      modelBound: Boolean(appliedVia),
      modelSyncedVia: appliedVia,
      lastError: null,
    })
    return { synced: Boolean(appliedVia), via: appliedVia, selection }
  }

  async function ensureAnalysisSession({
    provider = '',
    model = '',
    reasoningEffort = '',
    forceRecreate = false,
    rotateReason = '',
  } = {}) {
    const ctrl = service('sessionController')
    if (!ctrl || typeof ctrl.create !== 'function' || typeof ctrl.prompt !== 'function') {
      throw channelError('analysis_session_unavailable', '当前 DSH 缺少 sessionController.create/prompt，无法建立持久化分析会话通道')
    }

    await syncAnalysisInstructions()
    const targetDir = resolveAnalysisDir()
    const pathOpts = { resolveReal: false, logger }
    const normTargetDir = targetDir ? normalizePathForCompare(targetDir, pathOpts) : ''

    const existing = readMeta()
    const normExistingCwd = existing?.cwd ? normalizePathForCompare(existing.cwd, pathOpts) : ''
    const cwdMatches = !normTargetDir
      || (Boolean(normExistingCwd) && isPathInside(normExistingCwd, normTargetDir, pathOpts))

    let shouldRecreate = Boolean(forceRecreate)
    let effectiveRotateReason = String(rotateReason || (forceRecreate ? 'force_recreate' : '')).trim()

    if (existing?.sessionId && !shouldRecreate && cwdMatches) {
      const persistedTurns = Number(existing.turnCount ?? 0)
      const persistedCursor = Number.isSafeInteger(Number(existing.lastCursor)) ? Number(existing.lastCursor) : -1
      if (turnRotateLimit > 0 && persistedTurns >= turnRotateLimit) {
        shouldRecreate = true
        effectiveRotateReason = 'turn_limit'
        logger?.info?.(
          `dsh-assistant: 固定后台分析会话 ${existing.sessionId} 累计轮次已达 ${persistedTurns}/${turnRotateLimit}，自动轮换新建干净会话`,
        )
      } else if (cursorRotateLimit > 0 && persistedCursor >= cursorRotateLimit) {
        shouldRecreate = true
        effectiveRotateReason = 'cursor_limit'
        logger?.info?.(
          `dsh-assistant: 固定后台分析会话 ${existing.sessionId} 事件游标已达 ${persistedCursor}/${cursorRotateLimit}，自动轮换新建干净会话`,
        )
      } else {
        const alive = await isSessionAlive(existing.sessionId)
        if (alive) {
          if (cursorRotateLimit > 0) {
            const baseline = await readBaselineState(existing.sessionId)
            if (baseline.cursor >= cursorRotateLimit) {
              shouldRecreate = true
              effectiveRotateReason = 'cursor_limit'
              logger?.info?.(
                `dsh-assistant: 固定后台分析会话 ${existing.sessionId} 实测事件游标已达 ${baseline.cursor}/${cursorRotateLimit}，自动轮换新建干净会话`,
              )
            }
          }
          if (!shouldRecreate) {
            if (provider && model) {
              await applyModelSelection(existing.sessionId, { provider, model, reasoningEffort })
            }
            return { sessionId: existing.sessionId, created: false, repaired: false, record: readMeta() }
          }
        } else {
          logger?.warn?.(`dsh-assistant: 固定后台分析会话 ${existing.sessionId} 已不存在，自动重建`)
        }
      }
    }

    if (shouldRecreate && existing?.sessionId) {
      await cancelSessionBestEffort(existing.sessionId, effectiveRotateReason || 'force_recreate')
      const prevRetiredIds = [
        ...(Array.isArray(existing?.retiredSessionIds) ? existing.retiredSessionIds : []),
        existing?.retiredSessionId,
      ].map((x) => String(x || '').trim()).filter(Boolean)
      const nextRetiredIds = [...new Set([...prevRetiredIds, String(existing.sessionId).trim()])].slice(-100)
      writeMeta({
        sessionId: null,
        retiredSessionId: existing.sessionId,
        retiredSessionIds: nextRetiredIds,
        modelBound: false,
        turnCount: 0,
        lastCursor: -1,
        rotatedAt: iso(),
        lastRotationReason: effectiveRotateReason || 'force_recreate',
      })
    }

    if (targetDir) {
      try {
        await mkdir(targetDir, { recursive: true })
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 创建后台分析隐藏目录失败（${targetDir}）: ${err?.message ?? err}`)
      }
    }

    const created = await ctrl.create(targetDir ? { cwd: targetDir } : {})
    if (!created?.sessionId) {
      throw channelError('analysis_session_create_failed', '创建固定后台分析会话失败')
    }

    const sessionId = String(created.sessionId)
    const recreatedCount = (Number(existing?.recreatedCount) || 0) + (existing?.sessionId ? 1 : 0)
    const mergedRetiredIds = [
      ...(Array.isArray(existing?.retiredSessionIds) ? existing.retiredSessionIds : []),
      existing?.retiredSessionId,
      existing?.sessionId,
    ].map((x) => String(x || '').trim()).filter((id) => id && id !== sessionId)
    const uniqueRetiredIds = [...new Set(mergedRetiredIds)].slice(-100)
    // 创建后立即落库，确保并发采集门控与工具白名单第一时间识别并硬排除
    writeMeta({
      sessionId,
      title: DEFAULT_ANALYSIS_SESSION_TITLE,
      cwd: targetDir || null,
      provider: String(provider ?? '').trim(),
      ...(existing?.sessionId && String(existing.sessionId) !== sessionId ? { retiredSessionId: existing.sessionId } : {}),
      ...(uniqueRetiredIds.length > 0 ? { retiredSessionIds: uniqueRetiredIds } : {}),
      model: String(model ?? '').trim(),
      reasoningEffort: String(reasoningEffort ?? '').trim(),
      modelBound: false,
      createdAt: iso(),
      recreatedCount,
      turnCount: 0,
      lastCursor: -1,
      ...(effectiveRotateReason ? { lastRotationReason: effectiveRotateReason } : {}),
      lastError: null,
    })

    if (typeof ctrl.rename === 'function') {
      try {
        await ctrl.rename({ sessionId, title: DEFAULT_ANALYSIS_SESSION_TITLE })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 重命名固定分析会话失败: ${err?.message ?? err}`)
      }
    }

    if (provider && model) {
      await applyModelSelection(sessionId, { provider, model, reasoningEffort })
    }

    logger?.info?.(
      `dsh-assistant: ${existing?.sessionId ? '已自愈重建' : '已创建'}持久化后台分析会话 ${sessionId}`
      + `${provider && model ? `（${provider} / ${model}）` : ''}`,
    )
    return {
      sessionId,
      created: true,
      repaired: Boolean(existing?.sessionId),
      record: readMeta(),
    }
  }

  async function readBaselineState(sessionId, signal) {
    const ctrl = service('sessionController')
    if (ctrl && typeof ctrl.state === 'function') {
      try {
        const st = await ctrl.state({ sessionId }, signal)
        return {
          cursor: Number.isSafeInteger(st?.cursor) ? st.cursor : -1,
          running: Boolean(st?.running),
          queueLength: Array.isArray(st?.queue) ? st.queue.length : 0,
        }
      } catch (err) {
        if (isUnrecoverableSessionError(err)) {
          throw channelError(String(err?.code ?? 'SESSION_NOT_FOUND'), err?.message ?? '固定分析会话已不存在', {
            sessionId,
            recreateSession: true,
          })
        }
        logger?.debug?.(`dsh-assistant: 读取固定分析会话状态失败，降级读取历史游标: ${err?.message ?? err}`)
      }
    }
    const q = service('sessionQuery')
    if (q && typeof q.readSession === 'function') {
      try {
        const snap = await q.readSession(sessionId)
        const events = Array.isArray(snap?.events) ? snap.events : []
        const lastSeq = events.length ? numericSeq(events[events.length - 1]) : -1
        return { cursor: lastSeq ?? -1, running: false, queueLength: 0 }
      } catch (err) {
        if (isUnrecoverableSessionError(err)) {
          throw channelError(String(err?.code ?? 'SESSION_NOT_FOUND'), err?.message ?? '固定分析会话已不存在', {
            sessionId,
            recreateSession: true,
          })
        }
        logger?.debug?.(`dsh-assistant: 读取固定分析会话历史游标失败: ${err?.message ?? err}`)
      }
    }
    return { cursor: -1, running: false, queueLength: 0 }
  }

  async function cancelSessionBestEffort(sessionId, reason) {
    const ctrl = service('sessionController')
    if (!ctrl || typeof ctrl.cancel !== 'function') return
    try {
      await ctrl.cancel({ sessionId })
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 取消固定分析会话回合跳过（${reason}）: ${err?.message ?? err}`)
    }
  }

  /**
   * 取消正在运行的残留回合，并等待宿主真正发出 turn/end 且 state.running 归零，
   * 防止旧回合异步收尾的 turn/end(aborted) 串入下一轮新请求引发误取消。
   */
  async function cancelAndWaitUntilIdle(sessionId, reason, { maxWaitMs = 6_000, pollIntervalMs = 100, signal = null } = {}) {
    await cancelSessionBestEffort(sessionId, reason)
    let state = await readBaselineState(sessionId, signal)
    if (!state.running) return state

    const bus = resolveEventBus(ctx)
    const deadline = Date.now() + Math.max(200, maxWaitMs)
    let sawTurnEnd = false
    let unsub = null
    if (bus && typeof bus.on === 'function') {
      try {
        const d = bus.on('session/event', (session, event) => {
          if (eventSessionId(session) !== sessionId) return
          if (String(event?.type ?? '') === 'turn/end') sawTurnEnd = true
        }, { global: true })
        unsub = typeof d === 'function' ? d : null
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 等待分析会话空闲订阅跳过: ${err?.message ?? err}`)
      }
    }
    try {
      while (state.running && Date.now() < deadline && !disposed && !signal?.aborted) {
        const sleepMs = sawTurnEnd ? 20 : Math.min(pollIntervalMs, Math.max(15, deadline - Date.now()))
        await new Promise((r) => {
          const t = setTimeout(r, sleepMs)
          t.unref?.()
        })
        sawTurnEnd = false
        state = await readBaselineState(sessionId, signal)
      }
    } finally {
      try {
        unsub?.()
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 清理分析会话空闲等待订阅跳过: ${err?.message ?? err}`)
      }
    }
    return state
  }

  async function executeSingleTurn({
    sessionId,
    role,
    provider,
    model,
    system,
    prompt,
    settings,
    signal,
    timeoutMs,
  }) {
    if (disposed || signal?.aborted) {
      throw channelError('llm_aborted', '模型调用被取消')
    }

    const ctrl = service('sessionController')
    const q = service('sessionQuery')
    const bus = resolveEventBus(ctx)
    const opController = new AbortController()
    const requestId = `wb-analysis:${randomUUID().slice(0, 16)}`
    const wrappedPrompt = buildAnalysisTurnPrompt({ role, system, prompt, turnId: requestId })

    let baseline = await readBaselineState(sessionId, opController.signal)
    if (baseline.queueLength > 0) {
      logger?.warn?.(`dsh-assistant: 固定分析会话 ${sessionId} 存在 ${baseline.queueLength} 条失效排队指令，轮换新建干净会话`)
      await cancelSessionBestEffort(sessionId, 'dirty_queue_rotate')
      throw channelError('analysis_session_dirty_queue', '固定后台分析会话存在积压的失效队列指令，已触发自动轮换', {
        sessionId,
        requestId,
        queueLength: baseline.queueLength,
        recreateSession: true,
      })
    }
    if (baseline.running) {
      logger?.warn?.(`dsh-assistant: 固定分析会话 ${sessionId} 上一轮仍在运行，先执行取消清理`)
      baseline = await cancelAndWaitUntilIdle(sessionId, 'stale_running_turn', { maxWaitMs: 6_000, signal: opController.signal })
      if (baseline.running || baseline.queueLength > 0) {
        logger?.warn?.(`dsh-assistant: 固定分析会话 ${sessionId} 取消旧回合后仍未空闲（running=${baseline.running}, queue=${baseline.queueLength}），自动轮换重建`)
        throw channelError('analysis_session_stuck', '固定后台分析会话上一轮取消后仍未空闲，已触发自动轮换', {
          sessionId,
          requestId,
          recreateSession: true,
        })
      }
    }
    const baselineSeq = baseline.cursor

    let matchedUserSeq = null
    let currentTurnNum = null
    let matchedTurnNum = null
    let turnStarted = false
    let lastObservedSeq = baselineSeq
    let promptAccepted = false
    let turnCountRecorded = false
    let willRecreateSession = false
    let needsCancelDrain = false
    const assistantMessages = []
    let turnUsage = null
    let disposeBus = null
    let timer = null
    let settled = false
    let resolveTurn = null
    let rejectTurn = null

    const turnPromise = new Promise((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    // 防止 prompt() 先报错时 turnPromise 成为未处理 rejection
    turnPromise.catch((err) => {
      logger?.debug?.(`dsh-assistant: 分析回合等待链路提前终止: ${err?.code ?? err?.message ?? err}`)
    })

    const finishOk = (payload) => {
      if (settled) return
      settled = true
      resolveTurn(payload)
    }
    const finishErr = (err) => {
      if (settled) return
      settled = true
      rejectTurn(err)
    }

    const onAbort = () => {
      opController.abort()
      needsCancelDrain = true
      void cancelSessionBestEffort(sessionId, 'caller_aborted')
      finishErr(channelError('llm_aborted', '模型调用被取消', { sessionId, requestId }))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const effectiveTimeout = Math.max(100, Number(timeoutMs ?? turnTimeoutMs) || DEFAULT_ANALYSIS_TURN_TIMEOUT_MS)
    timer = setTimeout(() => {
      opController.abort()
      needsCancelDrain = true
      void cancelSessionBestEffort(sessionId, 'timeout')
      finishErr(channelError('llm_timeout', `后台分析会话响应超时（${Math.round(effectiveTimeout / 1000)}s）`, {
        sessionId,
        requestId,
        timeoutMs: effectiveTimeout,
      }))
    }, effectiveTimeout)
    timer.unref?.()

    const onSessionEvent = (session, event) => {
      if (settled) return
      if (eventSessionId(session) !== sessionId) return
      const type = String(event?.type ?? '')
      const seq = numericSeq(event)
      if (seq !== null && seq > lastObservedSeq) lastObservedSeq = seq
      if (seq !== null && seq <= baselineSeq) return

      if (type === 'turn/start') {
        const turnNum = numericTurn(event)
        if (turnNum !== null) currentTurnNum = turnNum
        if (matchedUserSeq !== null) {
          turnStarted = true
          if (matchedTurnNum === null && turnNum !== null) matchedTurnNum = turnNum
        }
        return
      }

      if (type === 'user/message') {
        if (matchesUserRequestEvent(event, requestId)) {
          matchedUserSeq = seq ?? baselineSeq
          turnStarted = true
          matchedTurnNum = currentTurnNum
          assistantMessages.length = 0
          turnUsage = null
        }
        return
      }

      // 必须先观测到归属本次 requestId 的 user/message 才受理后续助手输出与 turn/end，
      // 彻底杜绝上一轮延迟送达的 assistant/message(interrupted) 或 turn/end(aborted) 误杀当前分析。
      if (matchedUserSeq === null) return
      if (seq !== null && seq <= matchedUserSeq) return
      const evTurn = numericTurn(event)
      if (matchedTurnNum !== null && evTurn !== null && evTurn < matchedTurnNum) return

      if (type === 'approval/asked') {
        needsCancelDrain = true
        void cancelSessionBestEffort(sessionId, 'approval_asked')
        finishErr(channelError('analysis_session_blocked', '后台分析会话触发了工具审批请求，已自动取消本轮', {
          sessionId,
          requestId,
          toolName: event?.data?.toolName ?? null,
        }))
        return
      }

      if (type === 'assistant/message') {
        const interrupted = event?.data?.interrupted === true
        turnUsage = mergeUsage(turnUsage, event?.data?.usage)
        const text = extractAssistantTextOnly(event)
        const source = extractAssistantSource(event)
        assistantMessages.push({ seq, text, interrupted, source })
        return
      }

      if (type === 'turn/end') {
        if (!turnStarted && matchedUserSeq === null && seq === null) return
        const reason = event?.data?.reason ?? {}
        const kind = String(reason?.kind ?? event?.data?.kind ?? '')
        if (kind === 'completed') {
          finishOk({ turnEndSeq: seq, reason })
          return
        }
        if (kind === 'max-tokens' || kind === 'length') {
          finishErr(channelError('analysis_truncated', '后台分析会话输出达到最大 Token 上限', { sessionId, requestId, reason }))
          return
        }
        if (kind === 'aborted') {
          finishErr(channelError('llm_aborted', '后台分析会话回合被取消', { sessionId, requestId, reason }))
          return
        }
        if (kind === 'blocked') {
          needsCancelDrain = true
          void cancelSessionBestEffort(sessionId, 'turn_blocked')
          finishErr(channelError('analysis_session_blocked', '后台分析会话被阻塞（等待外部审批或输入）', { sessionId, requestId, reason }))
          return
        }
        if (kind === 'error' || kind === 'failed') {
          const errObj = (reason?.error && typeof reason.error === 'object' ? reason.error : null)
            ?? (event?.data?.error && typeof event.data.error === 'object' ? event.data.error : null)
            ?? reason
            ?? {}
          const rawCode = String(errObj?.code ?? reason?.code ?? event?.data?.code ?? 'llm_failed')
          const rawMsg = String(
            errObj?.message
            ?? reason?.message
            ?? event?.data?.message
            ?? (typeof reason?.error === 'string' ? reason.error : '')
            ?? (typeof event?.data?.error === 'string' ? event.data.error : '')
            ?? '后台分析会话执行失败',
          )
          const probeErr = { code: rawCode, message: rawMsg }
          finishErr(channelError(rawCode, rawMsg, {
            sessionId,
            requestId,
            reason,
            recreateSession: isUnrecoverableSessionError(probeErr),
          }))
          return
        }
        finishErr(channelError('analysis_incomplete', `后台分析会话异常结束: ${kind || 'unknown'}`, { sessionId, requestId, reason }))
      }
    }

    const subscribedBus = Boolean(bus && typeof bus.on === 'function')
    if (subscribedBus) {
      try {
        const d = bus.on('session/event', onSessionEvent, { global: true })
        disposeBus = typeof d === 'function' ? d : null
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 订阅固定分析会话事件失败: ${err?.message ?? err}`)
      }
    }

    activeTurn = {
      sessionId,
      requestId,
      role,
      startedAt: iso(),
      cancel: () => {
        opController.abort()
        void cancelSessionBestEffort(sessionId, 'channel_disposed')
        finishErr(channelError('llm_aborted', '分析通道已停止', { sessionId, requestId }))
      },
    }

    try {
      const promptRes = await ctrl.prompt({
        sessionId,
        requestId,
        mode: 'queue',
        content: [{ type: 'text', text: wrappedPrompt }],
        clientTimeZone: settings?.timezone || systemTimeZone(),
      }, opController.signal)
      if (!promptRes?.accepted) {
        throw channelError('analysis_prompt_rejected', 'DSH 宿主未确认接收后台分析指令', { sessionId, requestId })
      }
      promptAccepted = true

      let turnResult
      if (disposeBus) {
        turnResult = await turnPromise
      } else if (typeof ctrl.wait === 'function') {
        const waited = await ctrl.wait({ sessionId, afterSeq: baselineSeq, timeoutMs: effectiveTimeout }, opController.signal)
        if (waited?.reason === 'timeout') {
          needsCancelDrain = true
          void cancelSessionBestEffort(sessionId, 'wait_timeout')
          throw channelError('llm_timeout', `后台分析会话等待超时（${Math.round(effectiveTimeout / 1000)}s）`, { sessionId, requestId })
        }
        if (waited?.reason === 'input-required') {
          needsCancelDrain = true
          void cancelSessionBestEffort(sessionId, 'wait_input_required')
          throw channelError('analysis_session_blocked', '后台分析会话进入等待人工输入态，已自动取消', { sessionId, requestId })
        }
        const records = Array.isArray(waited?.output?.records) ? waited.output.records : []
        for (const rec of [...records].reverse()) {
          const ev = rec?.event ?? rec
          const evSeq = numericSeq(ev)
          if (evSeq !== null && evSeq > lastObservedSeq) lastObservedSeq = evSeq
          if (ev?.type === 'assistant/message') {
            turnUsage = mergeUsage(turnUsage, ev?.data?.usage)
            assistantMessages.push({
              seq: evSeq,
              text: extractAssistantTextOnly(ev),
              interrupted: ev?.data?.interrupted === true,
              source: extractAssistantSource(ev),
            })
          }
        }
        turnResult = { turnEndSeq: waited?.state?.cursor ?? null, reason: { kind: 'completed' } }
      } else {
        throw channelError('analysis_session_unavailable', '当前环境既不支持 session/event 订阅也不支持 sessionController.wait')
      }

      if (Number.isSafeInteger(turnResult?.turnEndSeq) && turnResult.turnEndSeq > lastObservedSeq) {
        lastObservedSeq = turnResult.turnEndSeq
      }

      let finalText = ''
      let actualSource = null
      for (let i = assistantMessages.length - 1; i >= 0; i -= 1) {
        const msg = assistantMessages[i]
        if (msg.interrupted) continue
        const trimmed = String(msg.text ?? '').trim()
        if (trimmed) {
          finalText = trimmed
          actualSource = msg.source ?? null
          break
        }
      }

      if (!finalText && q && typeof q.readSession === 'function') {
        try {
          const snap = await q.readSession(sessionId)
          const extracted = extractTurnOutputFromEvents(snap?.events ?? [], {
            requestId,
            baselineSeq,
            turnEndSeq: turnResult?.turnEndSeq ?? null,
          })
          if (extracted.found && extracted.text) {
            finalText = extracted.text
            turnUsage = turnUsage ?? extracted.usage
            actualSource = actualSource ?? extracted.source ?? null
          }
        } catch (err) {
          if (isUnrecoverableSessionError(err)) {
            throw channelError(String(err?.code ?? 'SESSION_CORRUPT'), err?.message ?? '固定分析会话日志损坏', {
              sessionId,
              requestId,
              recreateSession: true,
            })
          }
          logger?.debug?.(`dsh-assistant: 回读固定分析会话事件提取输出失败: ${err?.message ?? err}`)
        }
      }

      const actualProvider = actualSource?.provider ?? ''
      const actualModel = actualSource?.model ?? ''
      const issue = detectChannelOutputIssue(finalText, {
        provider,
        model,
        actualProvider,
        actualModel,
        usage: turnUsage,
      })
      if (issue) {
        if (issue.recreateSession) willRecreateSession = true
        throw channelError(issue.code, issue.message, {
          sessionId,
          requestId,
          provider,
          model,
          actualProvider: actualProvider || null,
          actualModel: actualModel || null,
          preview: issue.preview,
          ...(issue.recreateSession ? { recreateSession: true } : {}),
        })
      }

      const currentMeta = readMeta()
      const nextTurnCount = currentMeta?.sessionId === sessionId
        ? (Number(currentMeta?.turnCount) || 0) + 1
        : 1
      const finalCursor = Math.max(
        Number.isSafeInteger(turnResult?.turnEndSeq) ? turnResult.turnEndSeq : -1,
        lastObservedSeq,
        baselineSeq,
      )
      writeMeta({
        lastError: null,
        lastCompletedAt: iso(),
        turnCount: nextTurnCount,
        lastCursor: finalCursor,
      })
      turnCountRecorded = true
      return {
        text: finalText,
        usage: turnUsage,
        sessionId,
        requestId,
        transport: 'analysis_session',
        ...(actualProvider ? { actualProvider } : {}),
        ...(actualModel ? { actualModel } : {}),
      }
    } catch (err) {
      if (isUnrecoverableSessionError(err)) willRecreateSession = true
      throw err
    } finally {
      if (promptAccepted && !turnCountRecorded && !willRecreateSession) {
        const currentMeta = readMeta()
        if (currentMeta?.sessionId === sessionId) {
          writeMeta({
            turnCount: (Number(currentMeta?.turnCount) || 0) + 1,
            lastCursor: Math.max(lastObservedSeq, baselineSeq),
          })
        }
      }
      if (activeTurn?.requestId === requestId) activeTurn = null
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      try {
        disposeBus?.()
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 释放分析会话事件监听失败: ${err?.message ?? err}`)
      }
      // 在释放串行锁前等待已取消回合真正停稳，避免把正在收尾的旧回合泄漏给队列里的下一笔调用
      if (needsCancelDrain && !disposed) {
        try {
          await cancelAndWaitUntilIdle(sessionId, 'post_turn_drain', { maxWaitMs: 4_000 })
        } catch (drainErr) {
          logger?.debug?.(`dsh-assistant: 回收取消中的分析回合跳过: ${drainErr?.message ?? drainErr}`)
        }
      }
    }
  }

  function enqueueSerial(taskFn, signal) {
    if (disposed || signal?.aborted) {
      return Promise.reject(channelError('llm_aborted', '模型调用被取消'))
    }
    queueDepth += 1
    const run = queueTail.then(async () => {
      if (disposed || signal?.aborted) {
        throw channelError('llm_aborted', '模型调用被取消')
      }
      return taskFn()
    })
    queueTail = run.then(
      () => { queueDepth = Math.max(0, queueDepth - 1) },
      () => { queueDepth = Math.max(0, queueDepth - 1) },
    )
    return run
  }

  /**
   * 通道主入口：串行排队、自动校验/复用固定会话、精确同步模型并在不可恢复断档时有限次自愈重建。
   */
  async function generate({
    role = 'analysis',
    provider,
    model,
    reasoningEffort = '',
    system = '',
    prompt = '',
    settings = null,
    signal = null,
    timeoutMs = turnTimeoutMs,
  }) {
    return enqueueSerial(async () => {
      const retries = Math.max(0, Number(maxRecreateRetries) || 0)
      let forceRecreate = false
      let rotateReason = ''
      let lastErr = null

      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (disposed || signal?.aborted) {
          throw channelError('llm_aborted', '模型调用被取消')
        }
        try {
          const ensured = await ensureAnalysisSession({
            provider,
            model,
            reasoningEffort,
            forceRecreate,
            rotateReason,
          })
          return await executeSingleTurn({
            sessionId: ensured.sessionId,
            role,
            provider,
            model,
            system,
            prompt,
            settings,
            signal,
            timeoutMs,
          })
        } catch (err) {
          lastErr = err
          const canRecreate = attempt < retries && isUnrecoverableSessionError(err) && !signal?.aborted && !disposed
          writeMeta({
            lastError: {
              code: String(err?.code ?? 'llm_failed'),
              message: String(err?.message ?? err),
              at: iso(),
            },
          })
          if (!canRecreate) throw err
          try {
            const analysisDir = resolveAnalysisDir()
            if (analysisDir) healDetachedSciverseProjectMetadata(analysisDir, { logger })
          } catch (healErr) {
            logger?.debug?.(`dsh-assistant: 重建分析会话前修复 detached 元数据跳过: ${healErr?.message ?? healErr}`)
          }
          forceRecreate = true
          rotateReason = String(err?.code ?? 'session_error')
          logger?.warn?.(
            `dsh-assistant: 固定分析会话遇到不可恢复断档 (${err?.code ?? 'session_error'}: ${err?.message ?? err})，`
            + `自动重建固定会话并重试 (${attempt + 1}/${retries})`,
          )
        }
      }
      throw lastErr
    }, signal)
  }

  /**
   * 当用户在设置中切换模型/推理档位时，若固定分析会话已存在则同步更新该会话的模型绑定（不提前空建会话）。
   */
  async function syncModelSelection(settings = {}) {
    const existing = readMeta()
    if (!existing?.sessionId) return { synced: false, skipped: 'session_not_created' }
    const provider = String(settings?.provider ?? '').trim()
    const model = String(settings?.model ?? '').trim()
    const reasoningEffort = String(settings?.reasoningEffort ?? '').trim()
    if (!provider || !model) return { synced: false, skipped: 'model_not_configured' }
    if (!isStatefulSessionProvider(provider, { ctx, settings })) {
      return { synced: false, skipped: 'direct_provider' }
    }
    return enqueueSerial(async () => {
      const latest = readMeta()
      if (!latest?.sessionId) return { synced: false, skipped: 'session_not_created' }
      const alive = await isSessionAlive(latest.sessionId)
      if (!alive) {
        writeMeta({ sessionId: null, retiredSessionId: latest.sessionId, provider, model, reasoningEffort, modelBound: false })
        return { synced: false, skipped: 'session_not_alive' }
      }
      try {
        return await applyModelSelection(latest.sessionId, { provider, model, reasoningEffort })
      } catch (err) {
        if (isUnrecoverableSessionError(err)) {
          logger?.warn?.(`dsh-assistant: 同步模型时检测到固定分析会话 ${latest.sessionId} 损坏，已清理等待下次自动轮换: ${err?.message ?? err}`)
          writeMeta({ sessionId: null, retiredSessionId: latest.sessionId, provider, model, reasoningEffort, modelBound: false })
          return { synced: false, skipped: 'session_corrupt_cleared' }
        }
        throw err
      }
    })
  }

  function status() {
    const meta = readMeta()
    return {
      sessionId: meta?.sessionId ?? null,
      title: meta?.title ?? DEFAULT_ANALYSIS_SESSION_TITLE,
      cwd: meta?.cwd ?? (resolveAnalysisDir() || null),
      provider: meta?.provider ?? null,
      model: meta?.model ?? null,
      reasoningEffort: meta?.reasoningEffort ?? null,
      recreatedCount: Number(meta?.recreatedCount ?? 0),
      turnCount: Number(meta?.turnCount ?? 0),
      lastCursor: Number.isSafeInteger(Number(meta?.lastCursor)) ? Number(meta.lastCursor) : -1,
      maxTurnsPerSession: turnRotateLimit || null,
      maxCursorPerSession: cursorRotateLimit || null,
      lastRotationReason: meta?.lastRotationReason ?? null,
      lastError: meta?.lastError ?? null,
      lastCompletedAt: meta?.lastCompletedAt ?? null,
      busy: Boolean(activeTurn),
      activeRole: activeTurn?.role ?? null,
      queueDepth,
    }
  }

  function dispose() {
    disposed = true
    try {
      activeTurn?.cancel?.()
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 清理活跃分析回合失败: ${err?.message ?? err}`)
    }
  }

  return {
    generate,
    ensureAnalysisSession,
    syncModelSelection,
    syncAnalysisInstructions,
    status,
    dispose,
    sessionId: () => readMeta()?.sessionId ?? null,
    analysisWorkspaceDir: () => resolveAnalysisDir() || readMeta()?.cwd || '',
  }
}

export { HIDDEN_ANALYSIS_DIR_NAME }
