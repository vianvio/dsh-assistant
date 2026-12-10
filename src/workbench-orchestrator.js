/**
 * workbench-orchestrator —— Router-Worker 闭环工单回流与高并发编排引擎。
 *
 * 架构不变量（见 docs/workbench-superagent-orchestration-design.md v1.0）：
 *  1. 并发杠杆前提：以 7–10 并发为基线、面向 15–20+ 平滑扩展，绝不设 3–5 人工并发上限。
 *  2. 单写入口（Single-Writer）：所有工单状态跃迁统一经 applyCommand() 在 BEGIN IMMEDIATE 事务内原子落库，
 *     事务内严禁任何异步 I/O；所有外部副作用经事务化 Outbox（orch_effects）异步执行，同工单保序、跨工单并发。
 *  3. 三层幂等：建单 idempotency_key + 事件 event_key + Outbox effect_key（透传为 DSH prompt requestId 原生去重）。
 *  4. 三层回流：Worker 专属工具回调（Primary）+ 抗压缩上下文注入（Reinforcement）+ DSH session/event 0-LLM 兜底（Safety Net）。
 *  5. 分层 Watchdog：活跃长任务不误杀；静默 ≥8m 静默探针自愈；确认真卡死 ≥15m 升至 waiting_human(stalled) 不强杀。
 *  6. 严格写隔离：仅写 orch_* 表与 rsi_handoffs/rsi_work_units 真值同步，绝不旁路直写 L2 mem_* 业务表。
 */

import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import {
  SessionEventKind,
  TurnEndKind,
  asksUser,
  classifyTool,
  isSubagent,
  normalize as normalizeSessionEvent,
  sessionId as sessionIdOf,
  turnEndKind,
} from './events.js'
import { isPathInside, normalizePathForCompare, systemTimeZone } from './workbench-path-utils.js'
import { stripWorkbenchMarkers } from './workbench-memory-rules.js'
import { createWorktreeManager } from './workbench-worktree.js'

export const TICKET_STATUSES = Object.freeze([
  'queued',
  'working',
  'waiting_human',
  'reviewable',
  'done',
  'failed',
  'cancelled',
])

export const ACTIVE_TICKET_STATUSES = Object.freeze(new Set(['queued', 'working', 'waiting_human', 'reviewable']))
export const TRIAGE_TICKET_STATUSES = Object.freeze(new Set(['waiting_human', 'failed', 'reviewable']))
export const HEALTHY_TICKET_STATUSES = Object.freeze(new Set(['queued', 'working']))
export const TERMINAL_TICKET_STATUSES = Object.freeze(new Set(['done', 'cancelled']))

export const ALLOWED_TRANSITIONS = Object.freeze({
  queued: new Set(['queued', 'working', 'waiting_human', 'reviewable', 'failed', 'cancelled']),
  working: new Set(['working', 'waiting_human', 'reviewable', 'done', 'failed', 'cancelled']),
  waiting_human: new Set(['waiting_human', 'working', 'reviewable', 'done', 'failed', 'cancelled']),
  reviewable: new Set(['reviewable', 'working', 'waiting_human', 'done', 'failed', 'cancelled']),
  failed: new Set(['failed', 'queued', 'working', 'cancelled']),
  done: new Set(['done', 'working', 'queued']),
  cancelled: new Set(['cancelled', 'queued', 'working']),
})

const MAX_REPORT_HEADLINE = 80
const MAX_REPORT_DELIVERABLES = 8
const MAX_REPORT_OPTIONS = 4
const MAX_REPORT_BYTES = 4096
const MAX_FALLBACK_EXCERPT = 240
const HEARTBEAT_FLUSH_MS = 15_000
const WATCHDOG_INTERVAL_MS = 60_000
const PROGRESS_THROTTLE_MS = 60_000
const EFFECT_CONCURRENCY = 8

const WORKER_REPORT_TOOL_NAME = 'dsh_assistant_worker_report'

function orchError(code, message, status = 400, details) {
  return Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) })
}

function clipText(value, maxLen) {
  const s = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function sha256Short(value, len = 16) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, len)
}

function workspaceNameOf(p) {
  const cleaned = String(p ?? '').replace(/[\\/]+$/u, '')
  return cleaned ? basename(cleaned) : ''
}

function extractTextParts(ev) {
  const parts = ev?.data?.content ?? ev?.data?.message?.content ?? ev?.content ?? []
  if (typeof parts === 'string') return parts
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
    .map((p) => String(p.text ?? ''))
    .join('\n')
}

function extractUserRpcId(ev) {
  return ev?.data?.source?.rpcId
    ?? ev?.data?.message?.source?.rpcId
    ?? ev?.source?.rpcId
    ?? null
}

/**
 * 强校验与硬限幅 Worker 结构化 Report（注意力预算不变量：≤80字结论、≤8交付、≤4选项、≤4KB载荷）。
 */
export function sanitizeWorkerReport(raw = {}) {
  const kind = ['progress', 'waiting_human', 'reviewable', 'failed'].includes(raw?.kind)
    ? raw.kind
    : 'reviewable'
  const headline = clipText(raw?.headline || raw?.summary || '', MAX_REPORT_HEADLINE)
    || (kind === 'failed' ? '执行出现异常' : kind === 'waiting_human' ? '需要你确认下一步' : '本轮交付已完成')

  const deliverables = Array.isArray(raw?.deliverables)
    ? raw.deliverables.slice(0, MAX_REPORT_DELIVERABLES).map((item) => ({
      kind: ['file', 'commit', 'doc', 'test', 'command', 'other'].includes(item?.kind) ? item.kind : 'other',
      ref: clipText(item?.ref ?? '', 180),
      summary: clipText(item?.summary ?? '', 140),
    })).filter((d) => d.ref || d.summary)
    : []

  let verification = null
  if (raw?.verification && typeof raw.verification === 'object') {
    const status = ['passed', 'partial', 'skipped', 'failed'].includes(raw.verification.status)
      ? raw.verification.status
      : 'skipped'
    verification = {
      status,
      command: clipText(raw.verification.command ?? '', 160),
      summary: clipText(raw.verification.summary ?? '', 180),
    }
  }

  let decisionNeeded = null
  if (raw?.decisionNeeded && typeof raw.decisionNeeded === 'object') {
    const question = clipText(raw.decisionNeeded.question ?? '', 220)
    const options = Array.isArray(raw.decisionNeeded.options)
      ? raw.decisionNeeded.options.slice(0, MAX_REPORT_OPTIONS).map((o) => clipText(o, 72)).filter(Boolean)
      : []
    const recommended = clipText(raw.decisionNeeded.recommended ?? '', 72) || null
    if (question || options.length) {
      decisionNeeded = {
        question: question || headline,
        options,
        recommended,
        blocking: raw.decisionNeeded.blocking !== false,
      }
    }
  }

  const nextSuggestion = clipText(raw?.nextSuggestion ?? '', 120) || null
  const report = {
    kind,
    headline,
    ...(deliverables.length ? { deliverables } : {}),
    ...(verification ? { verification } : {}),
    ...(decisionNeeded ? { decisionNeeded } : {}),
    ...(nextSuggestion ? { nextSuggestion } : {}),
  }

  // 硬字节上限兜底（≤4KB）
  if (Buffer.byteLength(JSON.stringify(report), 'utf8') > MAX_REPORT_BYTES) {
    if (report.deliverables) report.deliverables = report.deliverables.slice(0, 4)
    if (report.nextSuggestion) report.nextSuggestion = clipText(report.nextSuggestion, 60)
  }
  return report
}

/**
 * 0-LLM 确定性兜底摘要器（方案 4A）：当 Worker 忘调回流工具直接 turn/end 时，
 * 从末条 assistant/message 截取高信噪比首段（≤240 字）与文件线索，零额外 token。
 */
export function buildFallbackReportFromEvents(events = [], { reasonKind = TurnEndKind.COMPLETED } = {}) {
  const list = Array.isArray(events) ? events : []
  let lastAssistantText = ''
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i]
    if (ev?.type === SessionEventKind.ASSISTANT_MESSAGE || ev?.type === 'assistant_message') {
      const raw = stripWorkbenchMarkers(extractTextParts(ev))
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gu, '')
        .trim()
      if (raw) {
        lastAssistantText = raw
        break
      }
    }
  }

  const cleanLines = lastAssistantText
    .split('\n')
    .map((line) => line.replace(/^#+\s*/u, '').replace(/^[-*]\s+/u, '').trim())
    .filter((line) => line && !line.startsWith('```'))

  const excerpt = clipText(cleanLines.slice(0, 3).join(' '), MAX_FALLBACK_EXCERPT)
  const headline = clipText(cleanLines[0] || excerpt || '', MAX_REPORT_HEADLINE)

  // 提取文内常见相对文件路径作为轻量交付锚点（最多 4 条）
  const fileRefs = []
  const filePattern = /\b((?:src|test|docs|scripts|native|packages)\/[a-zA-Z0-9._/-]+\.[a-zA-Z0-9]{1,8})\b/gu
  for (const m of lastAssistantText.matchAll(filePattern)) {
    if (!fileRefs.includes(m[1])) fileRefs.push(m[1])
    if (fileRefs.length >= 4) break
  }

  if (reasonKind === TurnEndKind.FAILED || reasonKind === TurnEndKind.MAX_TOKENS) {
    return sanitizeWorkerReport({
      kind: 'failed',
      headline: headline || (reasonKind === TurnEndKind.MAX_TOKENS ? '达到最大输出上限中断' : '执行回合异常终止'),
      nextSuggestion: excerpt && excerpt !== headline ? excerpt : undefined,
    })
  }
  if (reasonKind === TurnEndKind.BLOCKED) {
    return sanitizeWorkerReport({
      kind: 'waiting_human',
      headline: headline || 'Worker 等待你的输入或批复',
      decisionNeeded: {
        question: excerpt || '会话已暂停等待进一步指示',
        options: [],
        blocking: true,
      },
    })
  }
  return sanitizeWorkerReport({
    kind: 'reviewable',
    headline: headline || '本轮执行已结束（自动摘录）',
    deliverables: fileRefs.map((ref) => ({ kind: 'file', ref, summary: '自动摘录引用' })),
    nextSuggestion: excerpt && excerpt !== headline ? clipText(excerpt, 120) : undefined,
  })
}

export function buildTicketDispatchPrompt(ticket) {
  const lines = [
    `【小助理交办任务】${ticket.title}`,
    '',
    '## 任务目标',
    ticket.objective,
  ]
  if (ticket.contextSummary) {
    lines.push('', '## 背景与已拍板结论', ticket.contextSummary)
  }
  if (Array.isArray(ticket.constraints) && ticket.constraints.length) {
    lines.push('', '## 约束与注意事项', ...ticket.constraints.map((c) => `- ${c}`))
  }
  if (ticket.isolationMode === 'worktree' && ticket.worktreeBranch) {
    lines.push(
      '',
      '## 隔离工作树提示',
      `- 当前已为同仓并发写任务启用独立 Git worktree（分支 \`${ticket.worktreeBranch}\`，目录 \`${ticket.effectiveCwd}\`），可放心修改与验证，不干扰主工作区。`,
    )
  }
  lines.push(
    '',
    '## 结构化回流契约（请遵守）',
    `- 工单号：\`${ticket.ticketId}\``,
    `- 当本轮交付可验收、遇到需主人拍板的取舍/阻塞、或执行失败时，请调用工具 \`${WORKER_REPORT_TOOL_NAME}\` 回传简明结构化报告（\`headline\` ≤ 80 字，结论先行，附关键交付锚点与验证结果；勿贴长日志）。`,
    '- 请直接按以上目标在当前工作区推进并验证完成，如有阻塞或关键取舍及时回流。',
  )
  return lines.join('\n')
}

export function buildTicketFollowupPrompt({ ticket, action, message, selectedOption }) {
  const header = action === 'decide'
    ? `【小助理转发主人拍板｜工单 ${ticket.ticketId}】`
    : action === 'reopen'
      ? `【小助理重开工单｜工单 ${ticket.ticketId}】`
      : action === 'retry'
        ? `【小助理恢复续跑｜工单 ${ticket.ticketId}】`
        : `【小助理转发追补指令｜工单 ${ticket.ticketId}】`
  const lines = [header]
  if (selectedOption) lines.push(`已选定方案：${selectedOption}`)
  if (message) lines.push(message)
  lines.push('', `处理完毕或再次受阻时，请调用 \`${WORKER_REPORT_TOOL_NAME}\`（工单 \`${ticket.ticketId}\`）回传简洁结论（≤80 字）。`)
  return lines.join('\n')
}

/** Phase 2 默认空壳准入管线（off 态 0 LLM / 0 写入，为后续 Gate -> Eval + RSI Stage B 预留接缝）。 */
export const NoopIntakePipeline = Object.freeze({
  name: 'noop',
  evaluateCandidate() {
    return { accepted: false, mode: 'off', gateStatus: 'dropped', gateRule: 'intake_off' }
  },
})

export function createOrchestrator({
  ctx = null,
  store,
  resolveAssistantWorkspace = () => '',
  worktreeBaseDir = '',
  worktreeManager: worktreeOverride = null,
  onChanged = () => {},
  onPetNotice = null,
  logger = console,
  now = () => Date.now(),
  watchdogIntervalMs = WATCHDOG_INTERVAL_MS,
  heartbeatFlushMs = HEARTBEAT_FLUSH_MS,
  effectConcurrency = EFFECT_CONCURRENCY,
} = {}) {
  if (!store) throw new Error('createOrchestrator 需要 store')

  const service = (name) => ctx?.get?.(name) ?? ctx?.[name] ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()
  const worktrees = worktreeOverride ?? createWorktreeManager({ baseDir: worktreeBaseDir, logger })

  let started = false
  let stopped = false
  let eventDispose = null
  let promptContextDispose = null
  let watchdogTimer = null
  let heartbeatTimer = null
  let drainTimer = null
  let draining = false
  let drainAgain = false
  let activeDrainPromise = null
  let intakePipeline = NoopIntakePipeline

  /** 内存路由表：O(1) 判定受管 Worker 会话与流式心跳节流 */
  const activeSessionToTicket = new Map() // sessionId -> ticketId
  const managedSessions = new Set() // 所有活跃受管 Worker sessionId（供 tools.when 动态门控）
  const liveActivity = new Map() // ticketId -> { lastActivityMs, workingPhase, todoProgress, lastTool, dirty, turnStartSeq }
  const lastProgressReportMs = new Map() // ticketId -> ms（限流 progress 事件）
  const recentSentEffectKeys = new Set() // 用于区分引擎发出消息 vs 主人在原会话亲自回复（human_takeover）

  function settingsNow() {
    const cfg = store.settings()
    return {
      ...cfg,
      orchestration: {
        worktreePolicy: 'auto',
        stallProbeMinutes: 8,
        stallEscalateMinutes: 15,
        longRunningMinutes: 45,
        intakeMode: 'off',
        ...(cfg?.orchestration ?? {}),
      },
    }
  }

  function rebuildSessionIndex() {
    activeSessionToTicket.clear()
    managedSessions.clear()
    const tickets = store.listOrchTickets({ limit: 500 })
    for (const t of tickets) {
      if (!t.activeSessionId) continue
      if (ACTIVE_TICKET_STATUSES.has(t.status) || t.status === 'failed') {
        activeSessionToTicket.set(t.activeSessionId, t.ticketId)
        managedSessions.add(t.activeSessionId)
      }
    }
  }

  function syncSessionIndexForTicket(ticket) {
    if (!ticket) return
    // 清理指向该工单的旧 session 映射
    for (const [sid, tid] of activeSessionToTicket.entries()) {
      if (tid === ticket.ticketId && sid !== ticket.activeSessionId) {
        activeSessionToTicket.delete(sid)
        managedSessions.delete(sid)
      }
    }
    if (!ticket.activeSessionId) return
    if (ACTIVE_TICKET_STATUSES.has(ticket.status) || ticket.status === 'failed') {
      activeSessionToTicket.set(ticket.activeSessionId, ticket.ticketId)
      managedSessions.add(ticket.activeSessionId)
    } else {
      activeSessionToTicket.delete(ticket.activeSessionId)
      managedSessions.delete(ticket.activeSessionId)
    }
  }

  function assertTransition(fromStatus, toStatus) {
    const allowed = ALLOWED_TRANSITIONS[fromStatus]
    if (!allowed || !allowed.has(toStatus)) {
      throw orchError('INVALID_TICKET_TRANSITION', `不允许将工单从 ${fromStatus} 迁移到 ${toStatus}`, 409)
    }
  }

  /**
   * 同步更新 rsi_handoffs 与 rsi_work_units（严格在单写事务内调用，零额外 LLM，提供 RSI 真值）。
   */
  function syncRsiRecordsInner(ticket, { reason = null } = {}) {
    if (!ticket?.handoffId) return
    const existingHandoff = store.getRsiHandoff?.(ticket.handoffId)
    const rsiStatus = ticket.status === 'done'
      ? (ticket.reworkCount > 0 ? 'reworked' : 'completed')
      : ticket.status === 'cancelled'
        ? 'abandoned'
        : ticket.status === 'failed'
          ? 'active'
          : ticket.status === 'queued'
            ? 'dispatched'
            : 'active'

    const evaluation = {
      ...(existingHandoff?.evaluation ?? {}),
      source: 'orchestrator_ticket',
      ticketId: ticket.ticketId,
      ticketStatus: ticket.status,
      waitReason: ticket.waitReason,
      followupCount: ticket.followupCount,
      reworkCount: ticket.reworkCount,
      attemptCount: ticket.attemptCount,
      isolationMode: ticket.isolationMode,
      reportSource: ticket.lastReportSource,
      ...(reason ? { lastReason: reason } : {}),
    }

    if (!existingHandoff) {
      store.saveRsiHandoff?.({
        handoffId: ticket.handoffId,
        sessionId: ticket.activeSessionId || `pending:${ticket.ticketId}`,
        matterId: ticket.matterId,
        workspacePath: ticket.workspaceRoot,
        title: ticket.title,
        objective: ticket.objective,
        kind: 'business',
        status: rsiStatus,
        evaluation,
        createdAt: ticket.createdAt,
        evaluatedAt: TERMINAL_TICKET_STATUSES.has(ticket.status) ? ticket.updatedAt : null,
      })
    } else if (ticket.activeSessionId && existingHandoff.sessionId !== ticket.activeSessionId) {
      store.saveRsiHandoff?.({
        ...existingHandoff,
        sessionId: ticket.activeSessionId,
        status: rsiStatus,
        evaluation,
        evaluatedAt: TERMINAL_TICKET_STATUSES.has(ticket.status) ? ticket.updatedAt : existingHandoff.evaluatedAt,
      })
    } else {
      store.updateRsiHandoff?.(ticket.handoffId, {
        status: rsiStatus,
        evaluation,
        evaluatedAt: TERMINAL_TICKET_STATUSES.has(ticket.status) ? ticket.updatedAt : existingHandoff.evaluatedAt,
      })
    }

    const unitId = `wu:handoff:${ticket.handoffId}`
    const outcome = ticket.status === 'done'
      ? (ticket.reworkCount > 0 ? 'reworked' : 'completed')
      : ticket.status === 'cancelled'
        ? 'abandoned'
        : 'in_progress'
    const effective = ticket.status === 'done'
      ? ticket.reworkCount === 0
      : ticket.status === 'cancelled'
        ? false
        : null

    store.upsertRsiWorkUnit?.({
      unitId,
      day: String(ticket.createdAt).slice(0, 10),
      matterId: ticket.matterId,
      unitKey: `handoff:${ticket.handoffId}`,
      summary: ticket.title,
      intentType: 'new_task',
      origin: 'assistant_handoff',
      delegability: 'delegable',
      handoffId: ticket.handoffId,
      outcome,
      effective,
      metadata: {
        ticketId: ticket.ticketId,
        workspaceName: workspaceNameOf(ticket.workspaceRoot),
        workspacePath: ticket.workspaceRoot,
        sessionId: ticket.activeSessionId,
        isolationMode: ticket.isolationMode,
      },
      occurredAt: ticket.createdAt,
    })
  }

  function resolveWorkspaceForTicket({ workspacePath, matterId }) {
    const cfg = settingsNow()
    const pathOpts = { resolveReal: false, logger }
    const assistantDir = normalizePathForCompare(resolveAssistantWorkspace(), pathOpts)
    const allowedWorkspaces = (Array.isArray(cfg?.workspacePaths) ? cfg.workspacePaths : [])
      .map((p) => String(p ?? '').trim())
      .filter(Boolean)

    const dossier = matterId ? store.getMatterDossier(matterId) : null
    const rawWs = typeof workspacePath === 'string' ? workspacePath.trim() : ''
    let resolvedCwd = ''

    if (rawWs) {
      const exact = allowedWorkspaces.find((p) => normalizePathForCompare(p, pathOpts) === normalizePathForCompare(rawWs, pathOpts))
      const byBase = exact ?? allowedWorkspaces.find((p) => workspaceNameOf(p).toLowerCase() === rawWs.toLowerCase())
      resolvedCwd = byBase ?? rawWs
    } else if (dossier) {
      const sources = store.listSources()
      const byId = new Map(sources.map((s) => [s.id, s]))
      const linkedCwds = (dossier.episodes ?? [])
        .map((ep) => byId.get(ep.sourceId)?.metadata?.cwd)
        .filter((p) => typeof p === 'string' && p.trim())
      if (linkedCwds.length) resolvedCwd = linkedCwds[linkedCwds.length - 1]
    }
    if (!resolvedCwd && allowedWorkspaces.length === 1) {
      resolvedCwd = allowedWorkspaces[0]
    }
    if (!resolvedCwd) {
      const hint = allowedWorkspaces.length ? `可选工作区：${allowedWorkspaces.join('、')}` : '请先在工作台设置中添加业务工作区目录'
      throw orchError('WORKSPACE_REQUIRED', `未能确定目标业务工作区路径（${hint}）`, 400)
    }

    const normTarget = normalizePathForCompare(resolvedCwd, pathOpts)
    if (assistantDir && isPathInside(normTarget, assistantDir, pathOpts)) {
      throw orchError('INVALID_WORKSPACE', '不能把业务代码任务派发到小助理专属隐藏目录', 400)
    }

    return { resolvedCwd, allowedWorkspaces, dossier }
  }

  /**
   * 唯一状态写入口（Single-Writer）：所有命令在 BEGIN IMMEDIATE 事务内原子落库，
   * 事务内零异步 I/O，提交后自动刷新内存索引、广播 revision 并踢起 Effect Drain。
   */
  function applyCommand(cmd) {
    if (!cmd || typeof cmd !== 'object' || !cmd.type) {
      throw orchError('INVALID_COMMAND', '编排命令格式无效', 400)
    }

    let postTxTicket = null
    let shouldKickDrain = false
    let shouldNotify = false

    const result = store.withImmediateTx(() => {
      const at = iso()

      if (cmd.type === 'CREATE_TICKET') {
        const title = String(cmd.title ?? '').trim().slice(0, 160)
        const objective = String(cmd.objective ?? '').trim().slice(0, 4000)
        if (!title) throw orchError('INVALID_ARGUMENT', '工单标题不能为空', 400)
        if (!objective) throw orchError('INVALID_ARGUMENT', '任务目标不能为空', 400)

        const matterId = typeof cmd.matterId === 'string' && cmd.matterId.trim() ? cmd.matterId.trim() : null
        const { resolvedCwd, allowedWorkspaces, dossier } = resolveWorkspaceForTicket({
          workspacePath: cmd.workspacePath,
          matterId,
        })

        // 自动或显式建单幂等键（10 分钟窗口防模型重试重复建单）
        const explicitKey = typeof cmd.idempotencyKey === 'string' && cmd.idempotencyKey.trim()
          ? cmd.idempotencyKey.trim().slice(0, 160)
          : null
        const timeBucket = Math.floor(now() / (10 * 60_000))
        const idempotencyKey = explicitKey
          || `auto:${sha256Short(`${resolvedCwd}|${title}|${objective}|${timeBucket}`, 24)}`

        const existing = store.getOrchTicketByIdempotencyKey(idempotencyKey)
        if (existing) {
          postTxTicket = existing
          return {
            ticket: existing,
            mandate: store.getOrchMandate(existing.mandateId),
            dossier,
            replayed: true,
          }
        }

        const origin = cmd.origin === 'inferred' ? 'inferred' : 'explicit'
        const writeIntent = cmd.writeIntent === 'readonly' ? 'readonly' : 'write'
        const constraints = Array.isArray(cmd.constraints)
          ? cmd.constraints.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 12)
          : []

        let contextSummary = typeof cmd.contextSummary === 'string' ? cmd.contextSummary.trim() : ''
        if (dossier && !contextSummary) {
          const mat = dossier.matter
          const verifiedDecisions = (dossier.claims ?? [])
            .filter((c) => !['superseded', 'negated', 'archived'].includes(c.status) && ['decision', 'commitment', 'rule', 'directive'].includes(c.claimKind))
            .slice(0, 6)
            .map((c) => `- ${typeof c.value === 'string' ? c.value : JSON.stringify(c.value)}`)
          const parts = []
          if (mat?.title) parts.push(`关联事项：${mat.title}`)
          if (mat?.summary) parts.push(`当前脉络：${mat.summary}`)
          if (verifiedDecisions.length) parts.push(`已拍板结论与约束：\n${verifiedDecisions.join('\n')}`)
          contextSummary = parts.join('\n')
        }

        const cfg = settingsNow()
        const requestedIso = ['auto', 'shared', 'worktree'].includes(cmd.isolationMode) ? cmd.isolationMode : 'auto'
        const policy = cfg.orchestration.worktreePolicy || 'auto'
        const activeWriteCount = store.countActiveRepoWriteTickets(resolvedCwd)
        const needWorktree = origin === 'inferred'
          || requestedIso === 'worktree'
          || (requestedIso === 'auto' && policy === 'auto' && writeIntent === 'write' && activeWriteCount > 0)

        const mandate = store.saveOrchMandate({
          origin,
          sourceSessionId: cmd.sourceSessionId ?? null,
          allowedWorkspaces: allowedWorkspaces.length ? allowedWorkspaces : [resolvedCwd],
          writeIntent,
          allowExternalSideEffects: false,
          constraints,
          policyKey: cmd.policyKey ?? null,
          createdAt: at,
        })

        const ticketId = `tk_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        const handoffId = `handoff:${ticketId.slice(3)}`
        const priority = cmd.priority === 'high' || cmd.priority === 1 ? 1 : 0

        const ticket = store.insertOrchTicket({
          ticketId,
          idempotencyKey,
          handoffId,
          mandateId: mandate.mandateId,
          matterId: dossier ? matterId : null,
          title,
          objective,
          contextSummary,
          constraints,
          workspaceRoot: resolvedCwd,
          effectiveCwd: resolvedCwd,
          isolationMode: needWorktree ? 'worktree' : 'shared',
          worktreeStatus: needWorktree ? 'pending' : 'none',
          writeIntent,
          priority,
          status: 'queued',
          workingPhase: needWorktree ? 'preparing_worktree' : 'creating_session',
          lastActivityAt: at,
          createdAt: at,
          updatedAt: at,
        })

        store.appendOrchTicketEvent({
          eventKey: `create:${ticketId}`,
          ticketId,
          actor: origin === 'inferred' ? 'system' : (cmd.actor ?? 'router'),
          kind: 'created',
          fromStatus: null,
          toStatus: 'queued',
          payload: {
            mandateId: mandate.mandateId,
            origin,
            isolationMode: ticket.isolationMode,
            writeIntent,
            concurrentRepoWrites: activeWriteCount,
          },
          createdAt: at,
        })

        store.upsertOrchSubscription(`repo:${resolvedCwd}`, ticketId, true)
        if (ticket.matterId) store.upsertOrchSubscription(`matter:${ticket.matterId}`, ticketId, true)

        store.enqueueOrchEffect({
          effectKey: `create_session:${ticketId}:a1`,
          ticketId,
          kind: 'create_worker_session',
          payload: { attempt: 1, needWorktree },
          createdAt: at,
        })

        syncRsiRecordsInner(ticket)

        try {
          store.appendUserCalibrationEvent(
            `小助理已创建工单「${title}」（${ticketId}）并派发至工作区 ${workspaceNameOf(resolvedCwd)}${needWorktree ? '（独立 worktree 隔离）' : ''}`,
            {
              operationId: handoffId,
              ticketId,
              handoffId,
              matterId: ticket.matterId,
              workspacePath: resolvedCwd,
              isolationMode: ticket.isolationMode,
            },
          )
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 写入建单 L1 审计事件跳过: ${err?.message ?? err}`)
        }

        store.bumpRevision()
        postTxTicket = ticket
        shouldKickDrain = true
        shouldNotify = true
        return { ticket, mandate, dossier, replayed: false }
      }

      if (cmd.type === 'SESSION_BOUND') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) throw orchError('TICKET_NOT_FOUND', '工单不存在', 404)
        if (TERMINAL_TICKET_STATUSES.has(ticket.status)) return { ticket, skipped: true }

        const eventKey = `bound:${ticket.ticketId}:a${cmd.attempt ?? ticket.attemptCount}:${cmd.sessionId}`
        if (store.getOrchTicketEventByKey(eventKey)) {
          postTxTicket = ticket
          return { ticket, replayed: true }
        }

        const updated = store.updateOrchTicket(ticket.ticketId, {
          activeSessionId: cmd.sessionId,
          effectiveCwd: cmd.effectiveCwd ?? ticket.effectiveCwd,
          isolationMode: cmd.isolationMode ?? ticket.isolationMode,
          worktreeBranch: cmd.worktreeBranch !== undefined ? cmd.worktreeBranch : ticket.worktreeBranch,
          worktreeBaseSha: cmd.worktreeBaseSha !== undefined ? cmd.worktreeBaseSha : ticket.worktreeBaseSha,
          worktreeStatus: cmd.worktreeStatus !== undefined ? cmd.worktreeStatus : ticket.worktreeStatus,
          workingPhase: 'dispatching',
          errorCode: null,
          errorMessage: null,
          lastActivityAt: at,
          updatedAt: at,
        })

        store.upsertOrchSubscription(`session:${cmd.sessionId}`, ticket.ticketId, true)
        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: cmd.sessionId,
          actor: 'system',
          kind: 'session_bound',
          fromStatus: ticket.status,
          toStatus: updated.status,
          payload: {
            attempt: cmd.attempt ?? updated.attemptCount,
            effectiveCwd: updated.effectiveCwd,
            isolationMode: updated.isolationMode,
            worktreeBranch: updated.worktreeBranch,
          },
          createdAt: at,
        })

        const promptText = cmd.promptText || buildTicketDispatchPrompt(updated)
        store.enqueueOrchEffect({
          effectKey: `prompt:${ticket.ticketId}:a${cmd.attempt ?? updated.attemptCount}:initial`,
          ticketId: ticket.ticketId,
          kind: 'send_worker_prompt',
          payload: {
            sessionId: cmd.sessionId,
            mode: 'queue',
            text: promptText,
            isInitial: true,
          },
          createdAt: at,
        })

        syncRsiRecordsInner(updated)
        store.bumpRevision()
        postTxTicket = updated
        shouldKickDrain = true
        shouldNotify = true
        return { ticket: updated, replayed: false }
      }

      if (cmd.type === 'DISPATCH_CONFIRMED') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) return { ticket: null }
        if (TERMINAL_TICKET_STATUSES.has(ticket.status)) return { ticket, skipped: true }

        const eventKey = `dispatched:${cmd.effectKey}`
        if (store.getOrchTicketEventByKey(eventKey)) return { ticket, replayed: true }

        const nextStatus = ticket.status === 'queued' ? 'working' : ticket.status
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: nextStatus,
          workingPhase: nextStatus === 'working' ? 'thinking' : ticket.workingPhase,
          waitReason: nextStatus === 'working' ? null : ticket.waitReason,
          errorCode: null,
          errorMessage: null,
          lastActivityAt: at,
          updatedAt: at,
        })
        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: updated.activeSessionId,
          actor: 'system',
          kind: 'dispatched',
          fromStatus: ticket.status,
          toStatus: updated.status,
          payload: { effectKey: cmd.effectKey, mode: cmd.mode ?? 'queue' },
          createdAt: at,
        })
        syncRsiRecordsInner(updated)
        store.bumpRevision()
        postTxTicket = updated
        shouldNotify = true
        return { ticket: updated, replayed: false }
      }

      if (cmd.type === 'WORKER_REPORT') {
        const ticket = cmd.ticketId
          ? store.getOrchTicket(cmd.ticketId)
          : store.getOrchTicketBySession(cmd.sessionId)
        if (!ticket) throw orchError('TICKET_NOT_FOUND', '未找到当前会话对应的受管工单', 404)
        if (cmd.sessionId && ticket.activeSessionId && ticket.activeSessionId !== cmd.sessionId) {
          throw orchError('SESSION_MISMATCH', '当前会话与工单活跃会话不匹配', 403)
        }
        if (TERMINAL_TICKET_STATUSES.has(ticket.status)) {
          return { ticket, ignored: true, reason: 'ticket_terminal' }
        }

        const report = sanitizeWorkerReport(cmd.report)
        const eventKey = cmd.callId
          ? `toolcall:${cmd.callId}`
          : `report:${ticket.ticketId}:${sha256Short(`${report.kind}|${report.headline}|${now()}`, 12)}`
        if (store.getOrchTicketEventByKey(eventKey)) {
          return { ticket, report: ticket.lastReport, replayed: true }
        }

        // progress 汇报 60s 节流，避免 Worker 频繁汇报刷屏事件流
        if (report.kind === 'progress') {
          const prevMs = lastProgressReportMs.get(ticket.ticketId) ?? 0
          const curMs = now()
          lastProgressReportMs.set(ticket.ticketId, curMs)
          const updated = store.updateOrchTicket(ticket.ticketId, {
            lastReport: report,
            lastReportSource: 'tool_callback',
            lastActivityAt: at,
            stallWarningAt: null,
            updatedAt: at,
          }, { bumpVersion: curMs - prevMs >= PROGRESS_THROTTLE_MS })
          if (curMs - prevMs >= PROGRESS_THROTTLE_MS) {
            store.appendOrchTicketEvent({
              eventKey,
              ticketId: ticket.ticketId,
              sessionId: ticket.activeSessionId,
              actor: 'worker',
              kind: 'report',
              fromStatus: ticket.status,
              toStatus: updated.status,
              payload: { report, source: 'tool_callback' },
              createdAt: at,
            })
            store.bumpRevision()
            shouldNotify = true
          }
          postTxTicket = updated
          return { ticket: updated, report, replayed: false }
        }

        const targetStatus = report.kind === 'waiting_human'
          ? 'waiting_human'
          : report.kind === 'failed'
            ? 'failed'
            : 'reviewable'
        assertTransition(ticket.status, targetStatus)

        const nextReportSeq = Math.max(ticket.lastEventSeq, ticket.lastReportSeq) + 1
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: targetStatus,
          waitReason: targetStatus === 'waiting_human' ? 'decision' : null,
          workingPhase: null,
          lastReport: report,
          lastReportSource: 'tool_callback',
          lastReportSeq: nextReportSeq,
          lastActivityAt: at,
          stallWarningAt: null,
          errorCode: targetStatus === 'failed' ? 'worker_failed' : null,
          errorMessage: targetStatus === 'failed' ? report.headline : null,
          updatedAt: at,
        })

        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: ticket.activeSessionId,
          actor: 'worker',
          kind: 'report',
          fromStatus: ticket.status,
          toStatus: targetStatus,
          payload: { report, source: 'tool_callback' },
          createdAt: at,
        })

        if (targetStatus === 'waiting_human' || targetStatus === 'failed') {
          store.enqueueOrchEffect({
            effectKey: `pet:${ticket.ticketId}:${targetStatus}:v${updated.version}`,
            ticketId: ticket.ticketId,
            kind: 'notify_pet',
            payload: {
              status: targetStatus,
              waitReason: updated.waitReason,
              title: updated.title,
              headline: report.headline,
              workspaceName: workspaceNameOf(updated.workspaceRoot),
              sessionId: updated.activeSessionId,
            },
            createdAt: at,
          })
          shouldKickDrain = true
        }

        syncRsiRecordsInner(updated)
        store.bumpRevision()
        postTxTicket = updated
        shouldNotify = true
        return { ticket: updated, report, replayed: false }
      }

      if (cmd.type === 'SESSION_SIGNAL') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket || TERMINAL_TICKET_STATUSES.has(ticket.status)) return { ticket: ticket ?? null, ignored: true }

        const seq = Number.isFinite(Number(cmd.seq)) ? Number(cmd.seq) : ticket.lastEventSeq
        const eventKey = cmd.eventKey || `sig:${ticket.ticketId}:${cmd.signalKind}:${seq}`
        if (store.getOrchTicketEventByKey(eventKey)) return { ticket, replayed: true }

        if (cmd.signalKind === 'approval_asked' || cmd.signalKind === 'question_asked') {
          const waitReason = cmd.signalKind === 'approval_asked' ? 'approval' : 'question'
          const toolLabel = clipText(cmd.toolName || 'tool', 40)
          const headline = waitReason === 'approval'
            ? `等待批复：${toolLabel}`
            : `等待回答：${toolLabel}`
          const updated = store.updateOrchTicket(ticket.ticketId, {
            status: 'waiting_human',
            waitReason,
            workingPhase: null,
            lastEventSeq: Math.max(ticket.lastEventSeq, seq),
            lastActivityAt: at,
            stallWarningAt: null,
            lastReport: sanitizeWorkerReport({
              kind: 'waiting_human',
              headline,
              decisionNeeded: { question: headline, options: [], blocking: true },
            }),
            lastReportSource: 'event_fallback',
            updatedAt: at,
          })
          store.appendOrchTicketEvent({
            eventKey,
            ticketId: ticket.ticketId,
            sessionId: ticket.activeSessionId,
            actor: 'system',
            kind: 'state_change',
            fromStatus: ticket.status,
            toStatus: 'waiting_human',
            payload: { waitReason, toolName: toolLabel, seq },
            createdAt: at,
          })
          store.enqueueOrchEffect({
            effectKey: `pet:${ticket.ticketId}:waiting_human:v${updated.version}`,
            ticketId: ticket.ticketId,
            kind: 'notify_pet',
            payload: {
              status: 'waiting_human',
              waitReason,
              title: updated.title,
              headline,
              workspaceName: workspaceNameOf(updated.workspaceRoot),
              sessionId: updated.activeSessionId,
            },
            createdAt: at,
          })
          store.bumpRevision()
          postTxTicket = updated
          shouldKickDrain = true
          shouldNotify = true
          return { ticket: updated, replayed: false }
        }

        if (cmd.signalKind === 'human_takeover') {
          const shouldResume = ['waiting_human', 'reviewable'].includes(ticket.status)
          const nextStatus = shouldResume ? 'working' : ticket.status
          const updated = store.updateOrchTicket(ticket.ticketId, {
            status: nextStatus,
            waitReason: shouldResume ? null : ticket.waitReason,
            workingPhase: shouldResume ? 'thinking' : ticket.workingPhase,
            lastEventSeq: Math.max(ticket.lastEventSeq, seq),
            lastActivityAt: at,
            stallWarningAt: null,
            updatedAt: at,
          })
          store.appendOrchTicketEvent({
            eventKey,
            ticketId: ticket.ticketId,
            sessionId: ticket.activeSessionId,
            actor: 'human',
            kind: 'human_takeover',
            fromStatus: ticket.status,
            toStatus: nextStatus,
            payload: { reason: cmd.reason ?? 'direct_session_reply', seq },
            createdAt: at,
          })
          store.bumpRevision()
          postTxTicket = updated
          shouldNotify = true
          return { ticket: updated, replayed: false }
        }

        if (cmd.signalKind === 'turn_ended') {
          // 若 Worker 本轮已经通过工具回调提交结构化 Report，绝不用兜底覆盖
          const turnStartSeq = Number(cmd.turnStartSeq ?? 0)
          if (
            ticket.lastReportSource === 'tool_callback'
            && ticket.lastReportSeq > 0
            && ticket.lastReportSeq >= turnStartSeq
            && ['reviewable', 'waiting_human', 'failed'].includes(ticket.status)
          ) {
            const touched = store.updateOrchTicket(ticket.ticketId, {
              lastEventSeq: Math.max(ticket.lastEventSeq, seq),
              lastActivityAt: at,
              updatedAt: at,
            }, { bumpVersion: false })
            postTxTicket = touched
            return { ticket: touched, respectedToolReport: true }
          }

          const reasonKind = cmd.reasonKind ?? TurnEndKind.COMPLETED
          let nextStatus = 'reviewable'
          let waitReason = null
          let errorCode = null
          let errorMessage = null
          if (reasonKind === TurnEndKind.BLOCKED) {
            nextStatus = 'waiting_human'
            waitReason = ticket.waitReason || 'blocked'
          } else if (reasonKind === TurnEndKind.FAILED || reasonKind === TurnEndKind.MAX_TOKENS) {
            nextStatus = 'failed'
            errorCode = reasonKind === TurnEndKind.MAX_TOKENS ? 'max_tokens' : 'worker_failed'
            errorMessage = cmd.fallbackReport?.headline || (reasonKind === TurnEndKind.MAX_TOKENS ? '达到最大输出上限中断' : '执行回合异常终止')
          } else if (reasonKind === TurnEndKind.ABORTED) {
            nextStatus = 'waiting_human'
            waitReason = 'aborted'
          }

          const report = cmd.fallbackReport ?? sanitizeWorkerReport({
            kind: nextStatus === 'failed' ? 'failed' : nextStatus === 'waiting_human' ? 'waiting_human' : 'reviewable',
            headline: errorMessage || '本轮执行已结束（自动摘录）',
          })

          const updated = store.updateOrchTicket(ticket.ticketId, {
            status: nextStatus,
            waitReason,
            workingPhase: null,
            lastReport: report,
            lastReportSource: 'event_fallback',
            lastEventSeq: Math.max(ticket.lastEventSeq, seq),
            lastActivityAt: at,
            stallWarningAt: null,
            errorCode,
            errorMessage,
            updatedAt: at,
          })

          store.appendOrchTicketEvent({
            eventKey,
            ticketId: ticket.ticketId,
            sessionId: ticket.activeSessionId,
            actor: 'system',
            kind: 'report',
            fromStatus: ticket.status,
            toStatus: nextStatus,
            payload: { report, source: 'event_fallback', reasonKind, seq },
            createdAt: at,
          })

          if (nextStatus === 'waiting_human' || nextStatus === 'failed') {
            store.enqueueOrchEffect({
              effectKey: `pet:${ticket.ticketId}:${nextStatus}:v${updated.version}`,
              ticketId: ticket.ticketId,
              kind: 'notify_pet',
              payload: {
                status: nextStatus,
                waitReason,
                title: updated.title,
                headline: report.headline,
                workspaceName: workspaceNameOf(updated.workspaceRoot),
                sessionId: updated.activeSessionId,
              },
              createdAt: at,
            })
            shouldKickDrain = true
          }

          syncRsiRecordsInner(updated)
          store.bumpRevision()
          postTxTicket = updated
          shouldNotify = true
          return { ticket: updated, report, replayed: false }
        }

        return { ticket }
      }

      if (cmd.type === 'FOLLOWUP' || cmd.type === 'DECIDE' || cmd.type === 'REOPEN') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) throw orchError('TICKET_NOT_FOUND', '工单不存在', 404)
        const opId = String(cmd.operationId || `${cmd.type.toLowerCase()}:${randomUUID().slice(0, 10)}`)
        const eventKey = `cmd:${ticket.ticketId}:${opId}`
        if (store.getOrchTicketEventByKey(eventKey)) {
          postTxTicket = ticket
          return { ticket, replayed: true }
        }

        if (cmd.type !== 'REOPEN' && ticket.status === 'cancelled') {
          throw orchError('TICKET_CANCELLED', '已取消的工单需先重开才能发送指令', 409)
        }
        const message = String(cmd.message ?? '').trim().slice(0, 4000)
        const selectedOption = typeof cmd.selectedOption === 'string' ? cmd.selectedOption.trim().slice(0, 200) : ''
        if (!message && !selectedOption) {
          throw orchError('INVALID_ARGUMENT', '请提供追补指令或选定方案', 400)
        }

        const deliveryMode = cmd.deliveryMode === 'steer' && ticket.status === 'working' ? 'steer' : 'queue'
        const hasSession = Boolean(ticket.activeSessionId)
        const nextStatus = hasSession ? 'working' : 'queued'
        assertTransition(ticket.status, nextStatus)

        const isRework = Boolean(cmd.isRework)
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: nextStatus,
          waitReason: null,
          workingPhase: hasSession ? 'thinking' : 'creating_session',
          followupCount: ticket.followupCount + 1,
          reworkCount: ticket.reworkCount + (isRework ? 1 : 0),
          stallWarningAt: null,
          errorCode: null,
          errorMessage: null,
          completedAt: null,
          lastActivityAt: at,
          updatedAt: at,
        }, { expectedVersion: cmd.expectedVersion ?? null })

        const promptText = buildTicketFollowupPrompt({
          ticket: updated,
          action: cmd.type === 'DECIDE' ? 'decide' : cmd.type === 'REOPEN' ? 'reopen' : 'followup',
          message,
          selectedOption,
        })

        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: updated.activeSessionId,
          actor: cmd.actor ?? 'human',
          kind: cmd.type === 'DECIDE' ? 'decision_reply' : cmd.type === 'REOPEN' ? 'reopened' : 'followup',
          fromStatus: ticket.status,
          toStatus: nextStatus,
          payload: { message, selectedOption: selectedOption || null, deliveryMode, isRework },
          createdAt: at,
        })

        if (hasSession) {
          store.upsertOrchSubscription(`session:${updated.activeSessionId}`, ticket.ticketId, true)
          store.enqueueOrchEffect({
            effectKey: `followup:${ticket.ticketId}:${opId}`,
            ticketId: ticket.ticketId,
            kind: 'send_worker_prompt',
            payload: {
              sessionId: updated.activeSessionId,
              mode: deliveryMode,
              text: promptText,
              isInitial: false,
            },
            createdAt: at,
          })
        } else {
          store.enqueueOrchEffect({
            effectKey: `create_session:${ticket.ticketId}:a${updated.attemptCount}`,
            ticketId: ticket.ticketId,
            kind: 'create_worker_session',
            payload: {
              attempt: updated.attemptCount,
              needWorktree: updated.isolationMode === 'worktree',
              promptText,
            },
            createdAt: at,
          })
        }

        syncRsiRecordsInner(updated, { reason: isRework ? 'followup_rework' : null })
        store.bumpRevision()
        postTxTicket = updated
        shouldKickDrain = true
        shouldNotify = true
        return { ticket: updated, deliveryMode, replayed: false }
      }

      if (cmd.type === 'ACCEPT') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) throw orchError('TICKET_NOT_FOUND', '工单不存在', 404)
        if (ticket.status === 'done') return { ticket, replayed: true }
        assertTransition(ticket.status, 'done')

        const opId = String(cmd.operationId || `accept:${ticket.version}`)
        const eventKey = `accept:${ticket.ticketId}:${opId}`
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: 'done',
          waitReason: null,
          workingPhase: null,
          stallWarningAt: null,
          completedAt: at,
          updatedAt: at,
        }, { expectedVersion: cmd.expectedVersion ?? null })

        store.deactivateOrchSubscriptionsForTicket(ticket.ticketId)
        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: ticket.activeSessionId,
          actor: cmd.actor ?? 'human',
          kind: 'accepted',
          fromStatus: ticket.status,
          toStatus: 'done',
          payload: { note: clipText(cmd.note ?? '', 240) || null },
          createdAt: at,
        })

        if (ticket.isolationMode === 'worktree' && ticket.effectiveCwd !== ticket.workspaceRoot && ticket.worktreeStatus === 'active') {
          store.enqueueOrchEffect({
            effectKey: `cleanup_wt:${ticket.ticketId}:done:${updated.version}`,
            ticketId: ticket.ticketId,
            kind: 'cleanup_worktree',
            payload: {
              repoRoot: ticket.workspaceRoot,
              worktreePath: ticket.effectiveCwd,
              branch: ticket.worktreeBranch,
              baseSha: ticket.worktreeBaseSha,
              force: Boolean(cmd.forceCleanupWorktree),
            },
            createdAt: at,
          })
          shouldKickDrain = true
        }

        syncRsiRecordsInner(updated, { reason: 'accepted' })
        try {
          const summaryLine = updated.lastReport?.headline ? `：${updated.lastReport.headline}` : ''
          store.appendUserCalibrationEvent(`已验收闭环工单「${updated.title}」（${updated.ticketId}）${summaryLine}`, {
            operationId: `accept:${updated.ticketId}`,
            ticketId: updated.ticketId,
            handoffId: updated.handoffId,
            matterId: updated.matterId,
          })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 写入验收 L1 审计事件跳过: ${err?.message ?? err}`)
        }

        store.bumpRevision()
        postTxTicket = updated
        shouldNotify = true
        return { ticket: updated, replayed: false }
      }

      if (cmd.type === 'RETRY') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) throw orchError('TICKET_NOT_FOUND', '工单不存在', 404)
        const opId = String(cmd.operationId || `retry:${ticket.attemptCount + 1}:${randomUUID().slice(0, 6)}`)
        const eventKey = `retry:${ticket.ticketId}:${opId}`
        if (store.getOrchTicketEventByKey(eventKey)) return { ticket, replayed: true }

        const forceNewSession = Boolean(cmd.newSession)
          || !ticket.activeSessionId
          || ticket.errorCode === 'session_missing'
          || ticket.errorCode === 'dispatch_error'
        const nextAttempt = forceNewSession ? ticket.attemptCount + 1 : ticket.attemptCount
        const nextStatus = forceNewSession ? 'queued' : 'working'
        assertTransition(ticket.status, nextStatus)

        store.cancelPendingOrchEffectsForTicket(ticket.ticketId)
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: nextStatus,
          waitReason: null,
          workingPhase: forceNewSession ? 'creating_session' : 'thinking',
          activeSessionId: forceNewSession ? null : ticket.activeSessionId,
          attemptCount: nextAttempt,
          stallWarningAt: null,
          errorCode: null,
          errorMessage: null,
          completedAt: null,
          lastActivityAt: at,
          updatedAt: at,
        })

        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: updated.activeSessionId,
          actor: cmd.actor ?? 'human',
          kind: 'retried',
          fromStatus: ticket.status,
          toStatus: nextStatus,
          payload: { attempt: nextAttempt, newSession: forceNewSession, note: clipText(cmd.message ?? '', 300) || null },
          createdAt: at,
        })

        if (forceNewSession) {
          const priorNote = ticket.lastReport?.headline ? `\n\n上一次尝试摘要：${ticket.lastReport.headline}` : ''
          const extraNote = cmd.message ? `\n\n主人补充要求：${String(cmd.message).trim()}` : ''
          store.enqueueOrchEffect({
            effectKey: `create_session:${ticket.ticketId}:a${nextAttempt}`,
            ticketId: ticket.ticketId,
            kind: 'create_worker_session',
            payload: {
              attempt: nextAttempt,
              needWorktree: ticket.isolationMode === 'worktree',
              promptText: buildTicketDispatchPrompt(updated) + priorNote + extraNote,
            },
            createdAt: at,
          })
        } else {
          store.upsertOrchSubscription(`session:${updated.activeSessionId}`, ticket.ticketId, true)
          store.enqueueOrchEffect({
            effectKey: `retry_prompt:${ticket.ticketId}:${opId}`,
            ticketId: ticket.ticketId,
            kind: 'send_worker_prompt',
            payload: {
              sessionId: updated.activeSessionId,
              mode: 'queue',
              text: buildTicketFollowupPrompt({
                ticket: updated,
                action: 'retry',
                message: String(cmd.message || '请基于当前进度继续推进完成任务，并调用结构化回流工具汇报结果。').trim(),
              }),
              isInitial: false,
            },
            createdAt: at,
          })
        }

        syncRsiRecordsInner(updated)
        store.bumpRevision()
        postTxTicket = updated
        shouldKickDrain = true
        shouldNotify = true
        return { ticket: updated, newSession: forceNewSession, replayed: false }
      }

      if (cmd.type === 'CANCEL') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) throw orchError('TICKET_NOT_FOUND', '工单不存在', 404)
        if (ticket.status === 'cancelled') return { ticket, replayed: true }
        assertTransition(ticket.status, 'cancelled')

        const opId = String(cmd.operationId || `cancel:${ticket.version}`)
        store.cancelPendingOrchEffectsForTicket(ticket.ticketId)
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: 'cancelled',
          waitReason: null,
          workingPhase: null,
          stallWarningAt: null,
          completedAt: at,
          updatedAt: at,
        })
        store.deactivateOrchSubscriptionsForTicket(ticket.ticketId)
        store.appendOrchTicketEvent({
          eventKey: `cancel:${ticket.ticketId}:${opId}`,
          ticketId: ticket.ticketId,
          sessionId: ticket.activeSessionId,
          actor: cmd.actor ?? 'human',
          kind: 'cancelled',
          fromStatus: ticket.status,
          toStatus: 'cancelled',
          payload: { reason: clipText(cmd.reason ?? '', 240) || 'user_cancelled' },
          createdAt: at,
        })

        if (ticket.activeSessionId) {
          store.enqueueOrchEffect({
            effectKey: `cancel_session:${ticket.ticketId}:${updated.version}`,
            ticketId: ticket.ticketId,
            kind: 'cancel_worker_session',
            payload: { sessionId: ticket.activeSessionId },
            maxAttempts: 2,
            createdAt: at,
          })
          shouldKickDrain = true
        }
        if (ticket.isolationMode === 'worktree' && ticket.effectiveCwd !== ticket.workspaceRoot && ticket.worktreeStatus === 'active') {
          store.enqueueOrchEffect({
            effectKey: `cleanup_wt:${ticket.ticketId}:cancel:${updated.version}`,
            ticketId: ticket.ticketId,
            kind: 'cleanup_worktree',
            payload: {
              repoRoot: ticket.workspaceRoot,
              worktreePath: ticket.effectiveCwd,
              branch: ticket.worktreeBranch,
              baseSha: ticket.worktreeBaseSha,
              force: Boolean(cmd.forceCleanupWorktree),
            },
            createdAt: at,
          })
          shouldKickDrain = true
        }

        syncRsiRecordsInner(updated, { reason: 'cancelled' })
        store.bumpRevision()
        postTxTicket = updated
        shouldNotify = true
        return { ticket: updated, replayed: false }
      }

      if (cmd.type === 'WATCHDOG_STALL') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket || ticket.status !== 'working') return { ticket: ticket ?? null, ignored: true }
        const eventKey = `stall:${ticket.ticketId}:${cmd.bucket}`
        if (store.getOrchTicketEventByKey(eventKey)) return { ticket, replayed: true }

        const silentMin = Math.max(1, Math.round(Number(cmd.silentMs ?? 0) / 60_000))
        const lastTool = cmd.lastTool ? `（最后活动：${cmd.lastTool}）` : ''
        const headline = `已静默 ${silentMin} 分钟无进展${lastTool}`
        const report = sanitizeWorkerReport({
          kind: 'waiting_human',
          headline,
          decisionNeeded: {
            question: `${headline}，请确认继续等待、发探活指令或取消重开`,
            options: ['发探活提示继续推进', '新会话重开任务'],
            recommended: '发探活提示继续推进',
            blocking: true,
          },
        })
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: 'waiting_human',
          waitReason: 'stalled',
          workingPhase: null,
          lastReport: report,
          lastReportSource: 'watchdog',
          stallWarningAt: at,
          updatedAt: at,
        })
        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: ticket.activeSessionId,
          actor: 'watchdog',
          kind: 'watchdog_stall',
          fromStatus: ticket.status,
          toStatus: 'waiting_human',
          payload: { silentMs: cmd.silentMs, lastTool: cmd.lastTool ?? null },
          createdAt: at,
        })
        store.enqueueOrchEffect({
          effectKey: `pet:${ticket.ticketId}:stalled:v${updated.version}`,
          ticketId: ticket.ticketId,
          kind: 'notify_pet',
          payload: {
            status: 'waiting_human',
            waitReason: 'stalled',
            title: updated.title,
            headline,
            workspaceName: workspaceNameOf(updated.workspaceRoot),
            sessionId: updated.activeSessionId,
          },
          createdAt: at,
        })
        store.bumpRevision()
        postTxTicket = updated
        shouldKickDrain = true
        shouldNotify = true
        return { ticket: updated, replayed: false }
      }

      if (cmd.type === 'MARK_FAILED') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket || TERMINAL_TICKET_STATUSES.has(ticket.status)) return { ticket: ticket ?? null, ignored: true }
        const eventKey = cmd.eventKey || `fail:${ticket.ticketId}:${cmd.errorCode || 'failed'}:${ticket.version}`
        if (store.getOrchTicketEventByKey(eventKey)) return { ticket, replayed: true }

        const msg = clipText(cmd.errorMessage || '执行异常失败', 200)
        const report = sanitizeWorkerReport({ kind: 'failed', headline: msg })
        const updated = store.updateOrchTicket(ticket.ticketId, {
          status: 'failed',
          waitReason: null,
          workingPhase: null,
          lastReport: report,
          lastReportSource: 'watchdog',
          errorCode: cmd.errorCode || 'dispatch_error',
          errorMessage: msg,
          updatedAt: at,
        })
        store.appendOrchTicketEvent({
          eventKey,
          ticketId: ticket.ticketId,
          sessionId: ticket.activeSessionId,
          actor: cmd.actor ?? 'system',
          kind: 'failed',
          fromStatus: ticket.status,
          toStatus: 'failed',
          payload: { errorCode: updated.errorCode, errorMessage: msg },
          createdAt: at,
        })
        store.enqueueOrchEffect({
          effectKey: `pet:${ticket.ticketId}:failed:v${updated.version}`,
          ticketId: ticket.ticketId,
          kind: 'notify_pet',
          payload: {
            status: 'failed',
            title: updated.title,
            headline: msg,
            workspaceName: workspaceNameOf(updated.workspaceRoot),
            sessionId: updated.activeSessionId,
          },
          createdAt: at,
        })
        syncRsiRecordsInner(updated)
        store.bumpRevision()
        postTxTicket = updated
        shouldKickDrain = true
        shouldNotify = true
        return { ticket: updated, replayed: false }
      }

      if (cmd.type === 'WORKTREE_UPDATED') {
        const ticket = store.getOrchTicket(cmd.ticketId)
        if (!ticket) return { ticket: null }
        const updated = store.updateOrchTicket(ticket.ticketId, {
          worktreeStatus: cmd.worktreeStatus,
          updatedAt: at,
        }, { bumpVersion: false })
        store.appendOrchTicketEvent({
          eventKey: cmd.eventKey || `wt:${ticket.ticketId}:${cmd.worktreeStatus}:${now()}`,
          ticketId: ticket.ticketId,
          sessionId: ticket.activeSessionId,
          actor: 'system',
          kind: 'worktree_status',
          fromStatus: ticket.status,
          toStatus: ticket.status,
          payload: cmd.details ?? { worktreeStatus: cmd.worktreeStatus },
          createdAt: at,
        })
        store.bumpRevision()
        postTxTicket = updated
        shouldNotify = true
        return { ticket: updated }
      }

      throw orchError('UNKNOWN_COMMAND', `未知的编排命令类型: ${cmd.type}`, 400)
    })

    if (postTxTicket) syncSessionIndexForTicket(postTxTicket)
    if (shouldNotify) onChanged(postTxTicket ? enrichTicket(postTxTicket) : null)
    if (shouldKickDrain && !stopped) kickEffectDrain()
    return result
  }

  // ------------------------------------------------------------ Outbox Effect Executor

  async function executeSingleEffect(effect) {
    const ticket = store.getOrchTicket(effect.ticketId)
    if (!ticket) {
      store.completeOrchEffect(effect.effectId)
      return
    }

    if (effect.kind === 'create_worker_session') {
      if (TERMINAL_TICKET_STATUSES.has(ticket.status)) {
        store.completeOrchEffect(effect.effectId)
        return
      }
      // 幂等防护：若本轮 attempt 已经绑定了会话，直接完成
      if (ticket.activeSessionId && Number(effect.payload?.attempt ?? 1) === ticket.attemptCount) {
        store.completeOrchEffect(effect.effectId)
        return
      }

      const ctrl = service('sessionController')
      if (!ctrl || typeof ctrl.create !== 'function') {
        throw Object.assign(new Error('sessionController 尚未就绪'), { retryable: true })
      }

      let effectiveCwd = ticket.workspaceRoot
      let isolationMode = 'shared'
      let worktreeBranch = null
      let worktreeBaseSha = null
      let worktreeStatus = 'none'

      if (effect.payload?.needWorktree || ticket.isolationMode === 'worktree') {
        const wtRes = await worktrees.prepareWorktree({
          repoRoot: ticket.workspaceRoot,
          ticketId: ticket.ticketId,
          branchName: ticket.worktreeBranch,
        })
        if (wtRes.ok) {
          effectiveCwd = wtRes.worktreePath
          isolationMode = 'worktree'
          worktreeBranch = wtRes.branch
          worktreeBaseSha = wtRes.baseSha ?? null
          worktreeStatus = 'active'
        } else if (wtRes.fallbackShared) {
          effectiveCwd = wtRes.effectiveCwd || ticket.workspaceRoot
          isolationMode = 'shared'
          worktreeStatus = 'none'
          logger?.info?.(`dsh-assistant: 工单 ${ticket.ticketId} 降级共享目录执行（${wtRes.reason}）`)
        } else {
          throw Object.assign(new Error(wtRes.error || '创建 worktree 失败'), { permanent: true, errorCode: 'worktree_error' })
        }
      }

      const created = await ctrl.create({ cwd: effectiveCwd })
      if (!created?.sessionId) {
        throw Object.assign(new Error('创建 Worker 会话未返回 sessionId'), { retryable: true })
      }

      // 将新会话挂入对应 DSH 工作区（按原始业务目录解析，防止 worktree 路径落入未分组）
      const wsRegistry = service('workspaceRegistry') ?? ctx?.root?.get?.('workspaceRegistry') ?? null
      if (wsRegistry && typeof wsRegistry.resolveByPath === 'function') {
        try {
          const ws = await wsRegistry.resolveByPath(ticket.workspaceRoot)
          if (ws && typeof ws.attachSession === 'function') await ws.attachSession(created.sessionId)
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 将工单会话挂入业务工作区跳过: ${err?.message ?? err}`)
        }
      }
      try {
        await ctrl.rename?.({ sessionId: created.sessionId, title: ticket.title })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 重命名工单会话跳过: ${err?.message ?? err}`)
      }

      applyCommand({
        type: 'SESSION_BOUND',
        ticketId: ticket.ticketId,
        sessionId: created.sessionId,
        attempt: effect.payload?.attempt ?? ticket.attemptCount,
        effectiveCwd,
        isolationMode,
        worktreeBranch,
        worktreeBaseSha,
        worktreeStatus,
        promptText: effect.payload?.promptText,
      })
      store.completeOrchEffect(effect.effectId)
      return
    }

    if (effect.kind === 'send_worker_prompt') {
      if (TERMINAL_TICKET_STATUSES.has(ticket.status)) {
        store.completeOrchEffect(effect.effectId)
        return
      }
      const ctrl = service('sessionController')
      if (!ctrl || typeof ctrl.prompt !== 'function') {
        throw Object.assign(new Error('sessionController.prompt 不可用'), { retryable: true })
      }
      const sid = effect.payload?.sessionId || ticket.activeSessionId
      if (!sid) {
        throw Object.assign(new Error('工单缺少目标会话 ID'), { permanent: true, errorCode: 'session_missing' })
      }

      recentSentEffectKeys.add(effect.effectKey)
      if (recentSentEffectKeys.size > 500) {
        const first = recentSentEffectKeys.values().next().value
        if (first) recentSentEffectKeys.delete(first)
      }

      const mode = effect.payload?.mode === 'steer' ? 'steer' : 'queue'
      const res = await ctrl.prompt({
        sessionId: sid,
        requestId: effect.effectKey, // 透传 effectKey 复用 DSH 原生 requestId 幂等去重！
        mode,
        content: [{ type: 'text', text: String(effect.payload?.text ?? '') }],
        clientTimeZone: systemTimeZone(),
      }, new AbortController().signal)

      if (res && res.accepted === false) {
        throw Object.assign(new Error('宿主未确认接收工单指令'), { retryable: true })
      }

      applyCommand({
        type: 'DISPATCH_CONFIRMED',
        ticketId: ticket.ticketId,
        effectKey: effect.effectKey,
        mode,
      })
      store.completeOrchEffect(effect.effectId)
      return
    }

    if (effect.kind === 'cancel_worker_session') {
      const ctrl = service('sessionController')
      const sid = effect.payload?.sessionId || ticket.activeSessionId
      if (ctrl && typeof ctrl.cancel === 'function' && sid) {
        try {
          await ctrl.cancel({ sessionId: sid })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 取消 Worker 会话 ${sid} 返回提示（可能已空闲）: ${err?.message ?? err}`)
        }
      }
      store.completeOrchEffect(effect.effectId)
      return
    }

    if (effect.kind === 'cleanup_worktree') {
      const res = await worktrees.cleanupWorktree({
        repoRoot: effect.payload?.repoRoot || ticket.workspaceRoot,
        worktreePath: effect.payload?.worktreePath || ticket.effectiveCwd,
        branch: effect.payload?.branch || ticket.worktreeBranch,
        baseSha: effect.payload?.baseSha || ticket.worktreeBaseSha,
        force: Boolean(effect.payload?.force),
      })
      applyCommand({
        type: 'WORKTREE_UPDATED',
        ticketId: ticket.ticketId,
        worktreeStatus: res.status || 'cleaned',
        eventKey: `wt:${effect.effectId}:${res.status}`,
        details: res,
      })
      store.completeOrchEffect(effect.effectId)
      return
    }

    if (effect.kind === 'notify_pet') {
      if (typeof onPetNotice === 'function') {
        try {
          const p = effect.payload ?? {}
          onPetNotice({
            id: `ticket:${effect.ticketId}:${p.status || 'alert'}`,
            project: p.workspaceName || workspaceNameOf(ticket.workspaceRoot) || '工单',
            state: p.status === 'failed' ? 'error' : 'waiting',
            title: p.status === 'failed' ? `异常：${p.title}` : `需拍板：${p.title}`,
            detail: clipText(p.headline || '', 60),
            sessionId: p.sessionId || ticket.activeSessionId || undefined,
          })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 透传工单高优宠物通知跳过: ${err?.message ?? err}`)
        }
      }
      store.completeOrchEffect(effect.effectId)
      return
    }

    store.completeOrchEffect(effect.effectId)
  }

  async function runDrainLoop() {
    if (draining) {
      drainAgain = true
      return activeDrainPromise
    }
    draining = true
    activeDrainPromise = (async () => {
      try {
        while (!stopped) {
          drainAgain = false
          const batch = store.claimNextOrchEffects(effectConcurrency)
          if (!batch.length) {
            // 若有待退避重试的 Effect，挂一个精准单次定时器
            const pending = store.listOrchEffects({ status: 'pending', limit: 20 })
            const nextRetryTs = pending
              .map((e) => (e.nextRetryAt ? Date.parse(e.nextRetryAt) : NaN))
              .filter(Number.isFinite)
              .sort((a, b) => a - b)[0]
            if (Number.isFinite(nextRetryTs) && !stopped) {
              const delay = Math.max(150, Math.min(30_000, nextRetryTs - now() + 50))
              if (drainTimer) clearTimeout(drainTimer)
              drainTimer = setTimeout(() => {
                drainTimer = null
                if (!stopped) kickEffectDrain()
              }, delay)
              drainTimer.unref?.()
            }
            if (!drainAgain) break
            continue
          }

          await Promise.all(batch.map(async (effect) => {
            try {
              await executeSingleEffect(effect)
            } catch (err) {
              const msg = err?.message ?? String(err)
              const code = err?.code || err?.errorCode || ''
              const isSessionMissing = code === 'session/not-found' || code === 'session_missing'
              const isPermanent = Boolean(err?.permanent) || isSessionMissing
              const failed = store.failOrchEffect(effect.effectId, {
                error: msg,
                permanent: isPermanent,
              })
              logger?.warn?.(`dsh-assistant: 执行编排 Effect(${effect.kind}, ${effect.ticketId}) 失败: ${msg}`)
              if (failed?.permanent && ['create_worker_session', 'send_worker_prompt'].includes(effect.kind)) {
                try {
                  applyCommand({
                    type: 'MARK_FAILED',
                    ticketId: effect.ticketId,
                    errorCode: isSessionMissing ? 'session_missing' : (err?.errorCode || 'dispatch_error'),
                    errorMessage: msg,
                    eventKey: `eff_fail:${effect.effectId}`,
                  })
                } catch (markErr) {
                  logger?.debug?.(`dsh-assistant: 标记工单派发失败跳过: ${markErr?.message ?? markErr}`)
                }
              }
            }
          }))
        }
      } finally {
        draining = false
        activeDrainPromise = null
      }
    })()
    return activeDrainPromise
  }

  function kickEffectDrain() {
    if (stopped) return Promise.resolve()
    return runDrainLoop()
  }

  async function waitForTicketEffects(ticketId, { timeoutMs = 8_000 } = {}) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !stopped) {
      await kickEffectDrain()
      const pending = store.listOrchEffects({ ticketId, status: 'pending', limit: 10 })
      const running = store.listOrchEffects({ ticketId, status: 'running', limit: 10 })
      const immediatePending = pending.filter((e) => !e.nextRetryAt || Date.parse(e.nextRetryAt) <= now())
      if (immediatePending.length === 0 && running.length === 0) break
      await new Promise((r) => setTimeout(r, 25))
    }
    return store.getOrchTicket(ticketId)
  }

  // ------------------------------------------------------------ 全局 session/event 实时监听（O(1) 过滤 + 0-LLM 兜底）

  async function buildFallbackForSession(sessionId, reasonKind) {
    const q = service('sessionQuery')
    if (q && typeof q.readSession === 'function') {
      try {
        const snap = await q.readSession(sessionId)
        if (Array.isArray(snap?.events) && snap.events.length) {
          return buildFallbackReportFromEvents(snap.events, { reasonKind })
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 读取 Worker 会话 ${sessionId} 兜底摘要跳过: ${err?.message ?? err}`)
      }
    }
    return buildFallbackReportFromEvents([], { reasonKind })
  }

  function handleSessionEvent(session, rawEvent) {
    if (!started || stopped || !rawEvent) return
    if (isSubagent(session)) return
    const sid = sessionIdOf(session)
    const ticketId = activeSessionToTicket.get(sid)
    if (!ticketId) return

    const norm = normalizeSessionEvent(rawEvent)
    if (!norm) return

    const curMs = now()
    const entry = liveActivity.get(ticketId) ?? {
      lastActivityMs: curMs,
      workingPhase: 'thinking',
      todoProgress: null,
      lastTool: null,
      dirty: false,
      turnStartSeq: 0,
    }
    entry.lastActivityMs = curMs
    entry.dirty = true

    if (norm.kind === SessionEventKind.TURN_START) {
      entry.workingPhase = 'thinking'
      entry.turnStartSeq = norm.seq
      liveActivity.set(ticketId, entry)
      return
    }

    if (norm.kind === SessionEventKind.STEP_START || norm.kind === SessionEventKind.ASSISTANT_CHUNK || norm.kind === SessionEventKind.ASSISTANT_MESSAGE) {
      if (!entry.workingPhase) entry.workingPhase = 'thinking'
      liveActivity.set(ticketId, entry)
      return
    }

    if (norm.kind === SessionEventKind.TODO_WRITE && norm.progress) {
      entry.todoProgress = norm.progress
      liveActivity.set(ticketId, entry)
      const curTicket = store.getOrchTicket(ticketId)
      if (curTicket) onChanged(enrichTicket(curTicket))
      return
    }

    if (norm.kind === SessionEventKind.TOOL_CALL) {
      const tName = norm.tool || rawEvent?.data?.name || ''
      entry.lastTool = tName || entry.lastTool
      entry.workingPhase = classifyTool(tName)
      liveActivity.set(ticketId, entry)
      if (asksUser(tName)) {
        try {
          applyCommand({
            type: 'SESSION_SIGNAL',
            ticketId,
            signalKind: 'question_asked',
            toolName: tName,
            seq: norm.seq,
          })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 处理 Worker 提问信号跳过: ${err?.message ?? err}`)
        }
      }
      return
    }

    if (norm.kind === SessionEventKind.TOOL_RESULT) {
      entry.workingPhase = 'thinking'
      liveActivity.set(ticketId, entry)
      return
    }

    if (norm.kind === SessionEventKind.APPROVAL_ASKED) {
      const tName = norm.tool || rawEvent?.data?.toolName || 'tool'
      entry.lastTool = tName
      liveActivity.set(ticketId, entry)
      try {
        applyCommand({
          type: 'SESSION_SIGNAL',
          ticketId,
          signalKind: 'approval_asked',
          toolName: tName,
          seq: norm.seq,
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 处理审批阻塞信号跳过: ${err?.message ?? err}`)
      }
      return
    }

    if (norm.kind === SessionEventKind.APPROVAL_DECIDED) {
      liveActivity.set(ticketId, entry)
      try {
        applyCommand({
          type: 'SESSION_SIGNAL',
          ticketId,
          signalKind: 'human_takeover',
          reason: 'approval_decided',
          seq: norm.seq,
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 处理审批通过信号跳过: ${err?.message ?? err}`)
      }
      return
    }

    if (norm.kind === SessionEventKind.USER_MESSAGE) {
      const rpcId = extractUserRpcId(rawEvent)
      // 忽略本引擎自己发出去的 prompt/followup；只有主人直接在原会话输入才算 human_takeover
      if (rpcId && recentSentEffectKeys.has(rpcId)) return
      liveActivity.set(ticketId, entry)
      const ticket = store.getOrchTicket(ticketId)
      if (ticket && ['waiting_human', 'reviewable'].includes(ticket.status)) {
        try {
          applyCommand({
            type: 'SESSION_SIGNAL',
            ticketId,
            signalKind: 'human_takeover',
            reason: 'direct_session_reply',
            seq: norm.seq,
          })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 处理主人直接插话信号跳过: ${err?.message ?? err}`)
        }
      }
      return
    }

    if (norm.kind === SessionEventKind.TURN_END) {
      liveActivity.set(ticketId, entry)
      const reasonKind = turnEndKind(rawEvent)
      const turnStartSeq = entry.turnStartSeq
      void buildFallbackForSession(sid, reasonKind).then((fallbackReport) => {
        if (stopped) return
        try {
          applyCommand({
            type: 'SESSION_SIGNAL',
            ticketId,
            signalKind: 'turn_ended',
            reasonKind,
            seq: norm.seq,
            turnStartSeq,
            fallbackReport,
          })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 处理回合结束兜底信号跳过: ${err?.message ?? err}`)
        }
      })
    }
  }

  function flushLiveHeartbeats() {
    const dirtyIds = []
    for (const [tid, entry] of liveActivity.entries()) {
      if (entry.dirty) dirtyIds.push([tid, entry])
    }
    if (!dirtyIds.length) return
    store.withImmediateTx(() => {
      for (const [tid, entry] of dirtyIds) {
        const ticket = store.getOrchTicket(tid)
        if (!ticket || ticket.status !== 'working') {
          entry.dirty = false
          continue
        }
        store.updateOrchTicket(tid, {
          lastActivityAt: iso(entry.lastActivityMs),
          workingPhase: entry.workingPhase || ticket.workingPhase,
          updatedAt: ticket.updatedAt,
        }, { bumpVersion: false })
        entry.dirty = false
      }
    })
  }

  // ------------------------------------------------------------ 冷启动对账 & 分层 Watchdog

  async function reconcileSingleTicket(ticket) {
    if (!ticket) return
    if (ticket.status === 'queued' && !ticket.activeSessionId) {
      const existing = store.listOrchEffects({ ticketId: ticket.ticketId, status: 'pending', limit: 5 })
      if (!existing.some((e) => e.kind === 'create_worker_session')) {
        store.withImmediateTx(() => {
          store.enqueueOrchEffect({
            effectKey: `create_session:${ticket.ticketId}:a${ticket.attemptCount}:recover`,
            ticketId: ticket.ticketId,
            kind: 'create_worker_session',
            payload: { attempt: ticket.attemptCount, needWorktree: ticket.isolationMode === 'worktree' },
          })
        })
      }
      return
    }
    if (!ticket.activeSessionId) return

    const ctrl = service('sessionController')
    const q = service('sessionQuery')
    let sessionState = null
    if (ctrl && typeof ctrl.state === 'function') {
      try {
        sessionState = await ctrl.state({ sessionId: ticket.activeSessionId }, new AbortController().signal)
      } catch (err) {
        if (err?.code === 'session/not-found') {
          applyCommand({
            type: 'MARK_FAILED',
            ticketId: ticket.ticketId,
            errorCode: 'session_missing',
            errorMessage: '关联的 Worker 会话已不存在，可一键新开会话重试',
            eventKey: `reconcile_missing:${ticket.ticketId}:${ticket.version}`,
            actor: 'watchdog',
          })
          return
        }
        logger?.debug?.(`dsh-assistant: 对账读取会话 ${ticket.activeSessionId} 状态跳过: ${err?.message ?? err}`)
      }
    }

    // 增量扫描未处理的会话日志事件（修复重启期间错过的 turn/end 或 approval/asked）
    if (q && typeof q.readSession === 'function') {
      try {
        const snap = await q.readSession(ticket.activeSessionId)
        const unseen = (snap?.events ?? []).filter((e) => Number(e?.seq ?? 0) > ticket.lastEventSeq)
        if (unseen.length) {
          const lastApproval = [...unseen].reverse().find((e) => e?.type === SessionEventKind.APPROVAL_ASKED)
          const approvalResolved = lastApproval && unseen.some((e) => e?.type === SessionEventKind.APPROVAL_DECIDED && Number(e.seq) > Number(lastApproval.seq))
          if (lastApproval && !approvalResolved && ticket.status === 'working') {
            applyCommand({
              type: 'SESSION_SIGNAL',
              ticketId: ticket.ticketId,
              signalKind: 'approval_asked',
              toolName: lastApproval?.data?.toolName || 'tool',
              seq: Number(lastApproval.seq),
            })
            return
          }
          const lastEnd = [...unseen].reverse().find((e) => e?.type === SessionEventKind.TURN_END)
          if (lastEnd && ticket.status === 'working') {
            const reasonKind = turnEndKind(lastEnd)
            const fallbackReport = buildFallbackReportFromEvents(snap.events, { reasonKind })
            applyCommand({
              type: 'SESSION_SIGNAL',
              ticketId: ticket.ticketId,
              signalKind: 'turn_ended',
              reasonKind,
              seq: Number(lastEnd.seq),
              turnStartSeq: ticket.lastEventSeq,
              fallbackReport,
            })
            return
          }
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 对账增量读会话 ${ticket.activeSessionId} 跳过: ${err?.message ?? err}`)
      }
    }

    // 若宿主明确回报该会话已处于 idle（不再 running）但工单仍停留在 working，则兜底转 reviewable
    const isRunning = Boolean(sessionState?.running || sessionState?.busy || sessionState?.status === 'running')
    const hasPendingApproval = Boolean(sessionState?.pendingApproval || sessionState?.waitingApproval || (Array.isArray(sessionState?.pendingApprovals) && sessionState.pendingApprovals.length > 0))
    if (hasPendingApproval && ticket.status === 'working') {
      applyCommand({
        type: 'SESSION_SIGNAL',
        ticketId: ticket.ticketId,
        signalKind: 'approval_asked',
        toolName: sessionState?.pendingApproval?.toolName || 'tool',
        seq: ticket.lastEventSeq + 1,
      })
    } else if (sessionState && !isRunning && ticket.status === 'working') {
      const fallbackReport = await buildFallbackForSession(ticket.activeSessionId, TurnEndKind.COMPLETED)
      applyCommand({
        type: 'SESSION_SIGNAL',
        ticketId: ticket.ticketId,
        signalKind: 'turn_ended',
        reasonKind: TurnEndKind.COMPLETED,
        seq: ticket.lastEventSeq + 1,
        turnStartSeq: ticket.lastEventSeq,
        fallbackReport,
      })
    }
  }

  async function reconcileOnStart() {
    const recovered = store.recoverCrashedOrchEffects()
    if (recovered.requeuedEffects > 0) {
      logger?.info?.(`dsh-assistant: 冷启动恢复 ${recovered.requeuedEffects} 条未完成编排 Effect`)
    }
    rebuildSessionIndex()
    const active = store.listOrchTickets({ statuses: ['queued', 'working', 'waiting_human'], limit: 100 })
    for (const t of active) {
      if (stopped) break
      try {
        await reconcileSingleTicket(t)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 冷启动对账工单 ${t.ticketId} 跳过: ${err?.message ?? err}`)
      }
    }
    if (!stopped) void kickEffectDrain()
  }

  /**
   * 分层 Watchdog 巡检（可由单测虚拟时钟直接调用）：
   *  - L0 活跃（< probeMs）：零打扰；
   *  - L1 静默探针（>= probeMs）：静默对账自愈漏事件/审批阻塞；
   *  - L2 确认静默超时（>= escalateMs）：绝不强杀，转 waiting_human(stalled) 精准上浮；
   *  - L3 长跑（活跃 >= longRunningMs）：仅静默打标 long_running。
   */
  async function runWatchdogTick(nowMs = now()) {
    flushLiveHeartbeats()
    const cfg = settingsNow().orchestration
    const probeMs = Math.max(60_000, Number(cfg.stallProbeMinutes ?? 8) * 60_000)
    const escalateMs = Math.max(probeMs, Number(cfg.stallEscalateMinutes ?? 15) * 60_000)
    const longRunningMs = Math.max(escalateMs, Number(cfg.longRunningMinutes ?? 45) * 60_000)

    const workingTickets = store.listOrchTickets({ statuses: ['working'], limit: 100 })
    const summary = { checked: workingTickets.length, probed: 0, escalated: 0, longRunning: 0 }

    for (const t of workingTickets) {
      const live = liveActivity.get(t.ticketId)
      const lastActMs = Math.max(Date.parse(t.lastActivityAt || t.updatedAt || t.createdAt) || 0, live?.lastActivityMs ?? 0)
      const silentMs = Math.max(0, nowMs - lastActMs)
      const totalRunMs = Math.max(0, nowMs - (Date.parse(t.createdAt) || nowMs))

      if (silentMs < probeMs) {
        if (totalRunMs >= longRunningMs && t.workingPhase !== 'long_running') {
          store.updateOrchTicket(t.ticketId, { workingPhase: 'long_running', updatedAt: t.updatedAt }, { bumpVersion: false })
          summary.longRunning += 1
        }
        continue
      }

      // L1: 先静默探针自愈（可能实际已结束或挂在审批上）
      summary.probed += 1
      await reconcileSingleTicket(t)
      const latest = store.getOrchTicket(t.ticketId)
      if (!latest || latest.status !== 'working') continue

      // L2: 确认仍在运行且真静默超阈值 → 不强杀，精准上浮 waiting_human(stalled)
      if (silentMs >= escalateMs) {
        applyCommand({
          type: 'WATCHDOG_STALL',
          ticketId: latest.ticketId,
          silentMs,
          lastTool: live?.lastTool ?? latest.workingPhase,
          bucket: Math.floor(nowMs / escalateMs),
        })
        summary.escalated += 1
      }
    }

    return summary
  }

  // ------------------------------------------------------------ 面向外部的高层 API

  async function createTicket(input, { awaitDispatch = true, timeoutMs = 8_000 } = {}) {
    const created = applyCommand({ type: 'CREATE_TICKET', ...input })
    if (awaitDispatch && !created.replayed && created.ticket?.status === 'queued') {
      const after = await waitForTicketEffects(created.ticket.ticketId, { timeoutMs })
      return {
        ...created,
        ticket: after ?? created.ticket,
      }
    }
    return created
  }

  function submitWorkerReport(args, sessionId, callId = null) {
    return applyCommand({
      type: 'WORKER_REPORT',
      ticketId: typeof args?.ticketId === 'string' && args.ticketId.trim() ? args.ticketId.trim() : null,
      sessionId,
      callId,
      report: args,
    })
  }

  async function executeTicketCommand(ticketId, body = {}, { awaitDispatch = true } = {}) {
    const action = String(body?.action ?? '').trim()
    let cmd
    if (action === 'followup') {
      cmd = {
        type: 'FOLLOWUP',
        ticketId,
        message: body.message,
        deliveryMode: body.deliveryMode,
        isRework: body.isRework,
        operationId: body.operationId,
        expectedVersion: body.expectedVersion,
        actor: body.actor ?? 'human',
      }
    } else if (action === 'decide') {
      cmd = {
        type: 'DECIDE',
        ticketId,
        message: body.message,
        selectedOption: body.selectedOption,
        deliveryMode: body.deliveryMode,
        isRework: body.isRework,
        operationId: body.operationId,
        expectedVersion: body.expectedVersion,
        actor: body.actor ?? 'human',
      }
    } else if (action === 'accept') {
      cmd = {
        type: 'ACCEPT',
        ticketId,
        note: body.note,
        forceCleanupWorktree: body.forceCleanupWorktree,
        operationId: body.operationId,
        expectedVersion: body.expectedVersion,
        actor: body.actor ?? 'human',
      }
    } else if (action === 'retry') {
      cmd = {
        type: 'RETRY',
        ticketId,
        newSession: body.newSession,
        message: body.message,
        operationId: body.operationId,
        actor: body.actor ?? 'human',
      }
    } else if (action === 'cancel') {
      cmd = {
        type: 'CANCEL',
        ticketId,
        reason: body.reason,
        forceCleanupWorktree: body.forceCleanupWorktree,
        operationId: body.operationId,
        actor: body.actor ?? 'human',
      }
    } else if (action === 'reopen') {
      cmd = {
        type: 'REOPEN',
        ticketId,
        message: body.message || '请重新开启并继续跟进该工单。',
        operationId: body.operationId,
        actor: body.actor ?? 'human',
      }
    } else {
      throw orchError('INVALID_ACTION', `不支持的工单动作: ${action}`, 400)
    }

    const res = applyCommand(cmd)
    if (awaitDispatch && ['followup', 'decide', 'retry', 'reopen', 'cancel', 'accept'].includes(action)) {
      const latest = await waitForTicketEffects(ticketId, { timeoutMs: 4_000 })
      return { ...res, ticket: latest ?? res.ticket }
    }
    return res
  }

  async function executeBatchCommand(body = {}) {
    const action = String(body?.action ?? '').trim()
    if (!['accept', 'retry', 'cancel'].includes(action)) {
      throw orchError('INVALID_ACTION', `批量操作仅支持 accept / retry / cancel，收到: ${action}`, 400)
    }
    const ticketIds = [...new Set((Array.isArray(body?.ticketIds) ? body.ticketIds : []).map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 50)
    if (!ticketIds.length) throw orchError('INVALID_ARGUMENT', '请选择至少 1 条工单', 400)

    const results = []
    for (const tid of ticketIds) {
      try {
        const res = await executeTicketCommand(tid, {
          action,
          message: body.message,
          newSession: body.newSession,
          reason: body.reason,
          actor: body.actor ?? 'human',
        }, { awaitDispatch: false })
        results.push({ ticketId: tid, ok: true, status: res.ticket?.status ?? null, replayed: Boolean(res.replayed) })
      } catch (err) {
        results.push({ ticketId: tid, ok: false, code: err?.code ?? 'BATCH_ITEM_FAILED', message: err?.message ?? String(err) })
      }
    }
    void kickEffectDrain()
    return {
      action,
      total: ticketIds.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
      revision: store.revision(),
    }
  }

  function enrichTicket(ticket) {
    if (!ticket) return null
    const live = liveActivity.get(ticket.ticketId)
    const matter = ticket.matterId ? store.getMatter(ticket.matterId) : null
    return {
      ...ticket,
      workspaceName: workspaceNameOf(ticket.workspaceRoot),
      matterTitle: matter?.title ?? null,
      livePhase: live?.workingPhase ?? ticket.workingPhase,
      todoProgress: live?.todoProgress ?? null,
      lastTool: live?.lastTool ?? null,
      lastActivityAt: live && live.lastActivityMs > (Date.parse(ticket.lastActivityAt) || 0)
        ? iso(live.lastActivityMs)
        : ticket.lastActivityAt,
    }
  }

  function listTickets({ status = null, workspace = null, matterId = null, limit = 100 } = {}) {
    const statuses = status === 'triage'
      ? ['waiting_human', 'failed', 'reviewable']
      : status === 'healthy' || status === 'running'
        ? ['working', 'queued']
        : status === 'active'
          ? ['waiting_human', 'failed', 'reviewable', 'working', 'queued']
          : status === 'archived'
            ? ['done', 'cancelled']
            : status && TICKET_STATUSES.includes(status)
              ? [status]
              : null
    const all = store.listOrchTickets({ matterId, limit: Math.max(200, Number(limit) || 100) })
    const counts = {
      total: all.length,
      active: 0,
      triage: 0,
      healthy: 0,
      queued: 0,
      working: 0,
      waiting_human: 0,
      reviewable: 0,
      failed: 0,
      done: 0,
      cancelled: 0,
    }
    const workspaceCounts = {}
    for (const t of all) {
      counts[t.status] = (counts[t.status] ?? 0) + 1
      if (ACTIVE_TICKET_STATUSES.has(t.status)) counts.active += 1
      if (TRIAGE_TICKET_STATUSES.has(t.status)) counts.triage += 1
      if (HEALTHY_TICKET_STATUSES.has(t.status)) counts.healthy += 1
      if (ACTIVE_TICKET_STATUSES.has(t.status) || t.status === 'failed') {
        const wsName = workspaceNameOf(t.workspaceRoot)
        workspaceCounts[wsName] = (workspaceCounts[wsName] ?? 0) + 1
      }
    }

    let filtered = all
    if (statuses) filtered = filtered.filter((t) => statuses.includes(t.status))
    if (workspace) {
      const targetWs = String(workspace).trim().toLowerCase()
      filtered = filtered.filter((t) => (
        workspaceNameOf(t.workspaceRoot).toLowerCase() === targetWs
        || t.workspaceRoot.toLowerCase() === targetWs
      ))
    }

    return {
      tickets: filtered.slice(0, Math.max(1, Math.min(200, Number(limit) || 100))).map(enrichTicket),
      counts,
      workspaceCounts,
    }
  }

  function getTicketDetail(ticketId) {
    const ticket = store.getOrchTicket(ticketId)
    if (!ticket) throw orchError('TICKET_NOT_FOUND', '工单不存在', 404)
    return {
      ticket: enrichTicket(ticket),
      mandate: store.getOrchMandate(ticket.mandateId),
      events: store.listOrchTicketEvents(ticketId, 40),
      effects: store.listOrchEffects({ ticketId, limit: 20 }),
    }
  }

  function snapshotSummary() {
    const { tickets, counts, workspaceCounts } = listTickets({ limit: 80 })
    // 默认保留全部活跃 + 异常 + 最近 15 条已归档，保证 20+ 并发视图完整且快照紧凑
    const activeAndFailed = tickets.filter((t) => ACTIVE_TICKET_STATUSES.has(t.status) || t.status === 'failed')
    const recentClosed = tickets.filter((t) => TERMINAL_TICKET_STATUSES.has(t.status)).slice(0, 15)
    return {
      counts,
      workspaceCounts,
      items: [...activeAndFailed, ...recentClosed],
      intakeMode: settingsNow().orchestration.intakeMode,
      worktreePolicy: settingsNow().orchestration.worktreePolicy,
    }
  }

  function isManagedWorkerSession(sessionId) {
    if (!sessionId) return false
    const sid = String(sessionId)
    if (managedSessions.has(sid)) return true
    const hit = store.getOrchTicketBySession(sid)
    if (hit && (ACTIVE_TICKET_STATUSES.has(hit.status) || hit.status === 'failed')) {
      syncSessionIndexForTicket(hit)
      return true
    }
    return false
  }

  function start() {
    if (started) return
    started = true
    stopped = false
    rebuildSessionIndex()

    const bus = ctx?.root ?? ctx
    if (bus && typeof bus.on === 'function') {
      try {
        const dispose = bus.on('session/event', handleSessionEvent, { global: true })
        eventDispose = typeof dispose === 'function' ? dispose : null
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 编排引擎订阅 session/event 失败: ${err?.message ?? err}`)
      }
    }

    // 可选抗压缩上下文注入（DSH systemPrompt 服务可用时为受管 Worker 每步附加 ≤120 token 回流提醒）
    const sysPrompt = service('systemPrompt') ?? ctx?.root?.get?.('systemPrompt') ?? null
    if (sysPrompt && typeof sysPrompt.context === 'function') {
      try {
        const dispose = sysPrompt.context({
          name: 'dsh-assistant-worker-ticket',
          order: 85,
          interpolate: false,
          text(context) {
            const sid = context?.scope?.id ?? context?.agent?.id ?? null
            if (!sid || !isManagedWorkerSession(sid)) return ''
            const tid = activeSessionToTicket.get(String(sid))
            const ticket = tid ? store.getOrchTicket(tid) : store.getOrchTicketBySession(String(sid))
            if (!ticket || TERMINAL_TICKET_STATUSES.has(ticket.status)) return ''
            return `[Managed Ticket ${ticket.ticketId} | status=${ticket.status}] 本轮可验收、需拍板/受阻或失败时，请调用 ${WORKER_REPORT_TOOL_NAME} 回传简明结论（headline ≤80字）。`
          },
        })
        promptContextDispose = typeof dispose === 'function' ? dispose : null
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 注入受管 Worker systemPrompt.context 跳过: ${err?.message ?? err}`)
      }
    }

    heartbeatTimer = setInterval(() => {
      if (!stopped) flushLiveHeartbeats()
    }, Math.max(2_000, heartbeatFlushMs))
    heartbeatTimer.unref?.()

    watchdogTimer = setInterval(() => {
      if (!stopped) {
        void runWatchdogTick().catch((err) => logger?.warn?.(`dsh-assistant: Watchdog 巡检异常: ${err?.message ?? err}`))
      }
    }, Math.max(5_000, watchdogIntervalMs))
    watchdogTimer.unref?.()

    void reconcileOnStart().catch((err) => logger?.warn?.(`dsh-assistant: 编排冷启动对账异常: ${err?.message ?? err}`))
  }

  async function stop() {
    stopped = true
    started = false
    if (drainTimer) { clearTimeout(drainTimer); drainTimer = null }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null }
    try { eventDispose?.() } catch (err) { logger?.debug?.(`dsh-assistant: 释放编排事件订阅失败: ${err?.message ?? err}`) }
    eventDispose = null
    try { promptContextDispose?.() } catch (err) { logger?.debug?.(`dsh-assistant: 释放 Worker 提示注入失败: ${err?.message ?? err}`) }
    promptContextDispose = null
    flushLiveHeartbeats()
    if (activeDrainPromise) {
      await activeDrainPromise.catch((err) => logger?.debug?.(`dsh-assistant: 等待编排 Outbox 收尾异常: ${err?.message ?? err}`))
    }
  }

  return {
    start,
    stop,
    applyCommand,
    createTicket,
    submitWorkerReport,
    executeTicketCommand,
    executeBatchCommand,
    listTickets,
    getTicketDetail,
    snapshotSummary,
    isManagedWorkerSession,
    getTicketBySession: (sid) => {
      const tid = activeSessionToTicket.get(String(sid ?? ''))
      return tid ? store.getOrchTicket(tid) : store.getOrchTicketBySession(String(sid ?? ''))
    },
    kickEffectDrain,
    waitForTicketEffects,
    reconcileOnStart,
    runWatchdogTick,
    flushLiveHeartbeats,
    handleSessionEvent,
    // Phase 2 接缝：自主准入管线（默认 NoopIntakePipeline，mode=off）
    setIntakePipeline(pipeline) { intakePipeline = pipeline ?? NoopIntakePipeline },
    evaluateIntakeSignal(signal) {
      const mode = settingsNow().orchestration.intakeMode || 'off'
      if (mode === 'off') return { accepted: false, mode: 'off', gateStatus: 'dropped', gateRule: 'intake_off' }
      return intakePipeline.evaluateCandidate(signal, { mode, store })
    },
    status: () => ({
      started,
      draining,
      managedWorkers: managedSessions.size,
      counts: listTickets({ limit: 1 }).counts,
      intakeMode: settingsNow().orchestration.intakeMode,
      worktreePolicy: settingsNow().orchestration.worktreePolicy,
    }),
  }
}
