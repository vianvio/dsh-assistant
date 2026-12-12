/**
 * workbench-telemetry —— 两级认知路由、统一 LLM 传输、逐调用账本与异常循环熔断器。
 *
 * 核心纪律：
 *  1. 显式分角色路由（统一沿用宿主 ModelSelect 选定的 reasoningEffort，不再维护重复的独立强度配置）：
 *     - episode_digest（Stage 1 L2 增量建模）：maxTokens=16384
 *     - attention_synthesis（Stage 2 L3 全局场景重建）：maxTokens=24576（防深度思考截断）
 *     - matter_interpretation（按需单事情不同理解）：maxTokens=12288
 *  2. 每次物理 LLM 调用 100% 记入 llm_usage_ledger（包含 triggerKind/role/pool/input/cacheRead/cacheWrite/output/reasoning/latency/usefulDelta）。
 *  3. 后台池（background）与用户主动池（user）分离：异常熔断器只暂停后台循环，绝不阻塞用户主动操作。
 */

import { randomUUID } from 'node:crypto'
import { systemTimeZone } from './workbench-path-utils.js'
import { readService } from './dsh-context.js'
import {
  createAnalysisSessionChannel,
  detectChannelOutputIssue,
  isStatefulSessionProvider,
} from './workbench-session-llm.js'

const BREAKER_RESET_META_KEY = 'telemetry_breaker_reset_at'
const BREAKER_RESET_ROWID_META_KEY = 'telemetry_breaker_reset_rowid'

export const LLM_ROLES = Object.freeze([
  'episode_digest',
  'attention_synthesis',
  'matter_interpretation',
  'rsi_review',
  'daily_todo_plan',
  'daily_plan_generate',
])

export const DEFAULT_ROLE_DEFAULTS = Object.freeze({
  episode_digest: { defaultEffort: 'max', maxTokens: 16384 },
  attention_synthesis: { defaultEffort: 'max', maxTokens: 24576 },
  matter_interpretation: { defaultEffort: 'max', maxTokens: 12288 },
  rsi_review: { defaultEffort: 'max', maxTokens: 16384 },
  daily_todo_plan: { defaultEffort: 'max', maxTokens: 16384 },
  daily_plan_generate: { defaultEffort: 'max', maxTokens: 16384 },
})

export const DEFAULT_CIRCUIT_BREAKER = Object.freeze({
  consecutiveZeroDeltaLimit: 25,
  rollingWindowMs: 30 * 60_000,
  rollingBackgroundTokenGuard: 3_000_000,
})

export const BREAKER_ERROR_LABELS = Object.freeze({
  external_hook_blocked: '外部前置钩子/风控拦截',
  analysis_context_truncated: '切席历史上下文截断',
  bridge_stateless_unsupported: '远程代理无状态短路占位回复',
  empty_model_output: '模型返回空输出',
  analysis_session_unavailable: '持久化分析会话不可用',
  analysis_session_blocked: '分析会话被审批/输入阻塞',
  analysis_truncated: '模型输出达到 Token 上限被截断',
  plan_validation_failed: '输出解析或机械校验失败',
  invalid_json: '模型输出不是合法 JSON',
  llm_timeout: '模型响应超时',
  llm_failed: '模型调用失败',
  MESH_SEAT_OFFLINE: '匹配座席离线或停用',
  MESH_GUARDRAIL_BLOCKED: '远端安全护栏拦截',
})

export function formatCircuitBreakerReason(recent) {
  const count = Number(recent?.consecutiveZeroDelta ?? 0)
  const dominant = recent?.dominantErrorCode ? String(recent.dominantErrorCode).trim() : ''
  const dominantCount = Number(recent?.dominantErrorCount ?? 0)
  const errorCounts = recent?.errorCounts && typeof recent.errorCounts === 'object' ? recent.errorCounts : {}
  if (dominant) {
    const label = BREAKER_ERROR_LABELS[dominant]
    const detailParts = Object.entries(errorCounts)
      .filter(([, n]) => Number(n) > 0)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 3)
      .map(([code, n]) => `${code}×${n}`)
    const summaryTag = label ? `${dominant}（${label}）` : dominant
    const breakdown = detailParts.length > 1
      ? `；分布：${detailParts.join(' / ')}`
      : ` ×${dominantCount || count}`
    return `后台连续 ${count} 次调用异常：${summaryTag}${breakdown}`
  }
  return `后台连续 ${count} 次调用零有效产出，疑似空转`
}

export class TelemetryError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'TelemetryError'
    this.code = code
    this.detail = detail
  }
}

const safeToken = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : undefined)
const zero = (v) => safeToken(v) ?? 0

/** DSH TokenUsage 中 inputTokens / cacheReadTokens / cacheWriteTokens 互斥；reasoningTokens 含于 outputTokens。 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const val = safeToken(raw[key])
    if (val !== undefined) out[key] = val
  }
  if (out.cacheReadTokens === undefined && safeToken(raw.cachedInputTokens) !== undefined) {
    out.cacheReadTokens = raw.cachedInputTokens
  }
  if (!Object.keys(out).length) return null
  if (out.totalTokens === undefined) {
    out.totalTokens = zero(out.inputTokens) + zero(out.outputTokens) + zero(out.cacheReadTokens) + zero(out.cacheWriteTokens)
  }
  return out
}

export function dayKeyInZone(nowMs, timeZone = systemTimeZone()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || systemTimeZone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs))
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10)
  }
}

export function resolveRoleCallConfig(role, settings = {}, { ctx = null } = {}) {
  const provider = String(settings.provider ?? '').trim()
  const model = String(settings.model ?? '').trim()
  if (!provider || !model) {
    return { ok: false, code: 'needs_configuration', reason: '未配置后台模型 provider/model' }
  }
  const spec = DEFAULT_ROLE_DEFAULTS[role] ?? DEFAULT_ROLE_DEFAULTS.episode_digest
  const stateful = isStatefulSessionProvider(provider, { ctx, settings })
  const chosen = String(settings.reasoningEffort ?? '').trim()
  const reasoningEffort = chosen || (stateful ? '' : spec.defaultEffort)
  const maxTokens = role === 'episode_digest' && Number.isSafeInteger(settings.extractionMaxTokens) && settings.extractionMaxTokens > 0
    ? settings.extractionMaxTokens
    : spec.maxTokens
  return {
    ok: true,
    provider,
    model,
    reasoningEffort,
    maxTokens,
    transportMode: stateful ? 'analysis_session' : 'stateless_llm',
  }
}

export function createTelemetry({
  ctx,
  store,
  transport,
  sessionTransport,
  analysisChannel = null,
  analysisWorkspaceDir = '',
  analysisTurnTimeoutMs,
  analysisMaxTurnsPerSession,
  analysisMaxCursorPerSession,
  logger = console,
  now = () => Date.now(),
  circuitBreaker = {},
} = {}) {
  if (!store) throw new TelemetryError('invalid_argument', 'createTelemetry 需要 store')
  const cbConfig = { ...DEFAULT_CIRCUIT_BREAKER, ...circuitBreaker }
  let breakerState = {
    tripped: false,
    reason: null,
    errorCode: null,
    errorCounts: {},
    consecutiveFailures: 0,
    trippedAt: null,
  }
  const persistedResetAt = Number(store.getMeta?.(BREAKER_RESET_META_KEY, 0) ?? 0)
  let breakerResetAt = Number.isFinite(persistedResetAt) && persistedResetAt > 0 ? persistedResetAt : 0
  const persistedResetRowId = Number(store.getMeta?.(BREAKER_RESET_ROWID_META_KEY, 0) ?? 0)
  let breakerResetRowId = Number.isSafeInteger(persistedResetRowId) && persistedResetRowId > 0 ? persistedResetRowId : 0

  const ownedAnalysisChannel = !analysisChannel && !sessionTransport && ctx
    ? createAnalysisSessionChannel({
        ctx,
        store,
        analysisWorkspaceDir,
        logger,
        now,
        ...(analysisTurnTimeoutMs ? { turnTimeoutMs: analysisTurnTimeoutMs } : {}),
        ...(analysisMaxTurnsPerSession !== undefined ? { maxTurnsPerSession: analysisMaxTurnsPerSession } : {}),
        ...(analysisMaxCursorPerSession !== undefined ? { maxCursorPerSession: analysisMaxCursorPerSession } : {}),
      })
    : null
  const activeAnalysisChannel = analysisChannel ?? ownedAnalysisChannel

  async function defaultStatelessTransport({ provider, model, reasoningEffort, system, prompt, signal, maxTokens, purpose }) {
    const llm = readService(ctx, 'llm')
    if (!llm || typeof llm.stream !== 'function') {
      throw new TelemetryError('llm_unavailable', '当前 DSH 没有可用的 llm 服务')
    }
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
      purpose: purpose ?? 'workbench-memory',
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(maxTokens ? { maxTokens } : {}),
    })
    let text = ''
    let usage = null
    let finished = false
    let failure = null
    try {
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        else if (chunk?.type === 'usage' && chunk.usage) usage = { ...chunk.usage }
        else if (chunk?.type === 'finish') {
          finished = true
          const kind = chunk.reason?.kind
          if (kind === 'error') {
            const detail = chunk.reason.failure ?? {}
            failure = new TelemetryError('llm_failed', `模型调用失败: ${detail.message ?? detail.code ?? 'unknown'}`, detail)
          } else if (kind === 'aborted') {
            failure = new TelemetryError('llm_aborted', '模型调用被取消')
          } else if (kind === 'max-tokens') {
            failure = new TelemetryError('analysis_truncated', '模型输出达到 maxTokens 上限')
          } else if (kind !== 'stop') {
            failure = new TelemetryError('llm_failed', `模型未正常结束: ${kind ?? 'unknown'}`)
          }
        }
      }
      if (failure) throw failure
      if (signal?.aborted) throw new TelemetryError('llm_aborted', '模型调用被取消')
      if (!finished) throw new TelemetryError('analysis_incomplete', '模型流缺少完成标记')
      return { text, usage, transport: 'stateless_llm' }
    } catch (cause) {
      const error = cause instanceof TelemetryError ? cause : new TelemetryError(cause?.code ?? 'llm_failed', cause?.message ?? String(cause))
      error.usage = usage ?? error.usage
      throw error
    }
  }

  async function runRoutedTransport(req) {
    // 兼容仅传入单一自定义 transport 的测试桩：未传 sessionTransport/analysisChannel 时直通该 transport
    if (transport && !sessionTransport && !analysisChannel) {
      return transport(req)
    }
    if (req.transportMode === 'analysis_session') {
      if (sessionTransport) return sessionTransport(req)
      if (activeAnalysisChannel) return activeAnalysisChannel.generate(req)
      throw new TelemetryError(
        'analysis_session_unavailable',
        `所选模型（${req.provider}）属于有状态远程代理通道，但当前环境缺少持久化分析会话服务`,
        { provider: req.provider, model: req.model },
      )
    }
    const stateless = transport ?? defaultStatelessTransport
    return stateless(req)
  }

  function checkBudgetAndBreaker(settings, pool) {
    const day = dayKeyInZone(now(), settings?.timezone ?? 'Asia/Shanghai')
    const dailyLimit = Number(settings?.dailyTokenBudget ?? 0)
    if (dailyLimit > 0) {
      const used = store.dailyUsageTotal?.(day) ?? 0
      if (used >= dailyLimit) {
        throw new TelemetryError('budget_exhausted', `今日分析预算已用完 (${used}/${dailyLimit})`, { day, used, limit: dailyLimit })
      }
    }
    if (pool === 'background') {
      if (breakerState.tripped) {
        throw new TelemetryError('circuit_breaker_open', `后台异常熔断已触发: ${breakerState.reason}`, breakerState)
      }
      const windowSince = Math.max(now() - cbConfig.rollingWindowMs, breakerResetAt)
      const recent = store.recentBackgroundUsage?.(windowSince, cbConfig.consecutiveZeroDeltaLimit, { afterRowId: breakerResetRowId }) ?? null
      if (recent) {
        if (cbConfig.rollingBackgroundTokenGuard > 0 && recent.windowTokens >= cbConfig.rollingBackgroundTokenGuard) {
          breakerState = {
            tripped: true,
            reason: `30 分钟内后台消耗 ${recent.windowTokens} token，超过异常保护阈值 ${cbConfig.rollingBackgroundTokenGuard}`,
            errorCode: 'token_guard_exceeded',
            errorCounts: {},
            consecutiveFailures: 0,
            trippedAt: new Date(now()).toISOString(),
          }
          throw new TelemetryError('circuit_breaker_open', breakerState.reason, breakerState)
        }
        if (cbConfig.consecutiveZeroDeltaLimit > 0 && recent.consecutiveZeroDelta >= cbConfig.consecutiveZeroDeltaLimit) {
          breakerState = {
            tripped: true,
            reason: formatCircuitBreakerReason(recent),
            errorCode: recent.dominantErrorCode ?? null,
            errorCounts: recent.errorCounts ?? {},
            consecutiveFailures: recent.consecutiveZeroDelta,
            trippedAt: new Date(now()).toISOString(),
          }
          throw new TelemetryError('circuit_breaker_open', breakerState.reason, breakerState)
        }
      }
    }
  }

  async function callRole({
    role,
    pool = 'background',
    triggerKind = 'unknown',
    sourceId = null,
    episodeId = null,
    matterIds = [],
    retryOf = null,
    system,
    prompt,
    settings,
    signal,
    maxTokensOverride,
    effortOverride,
  }) {
    if (signal?.aborted) throw new TelemetryError('llm_aborted', '模型调用被取消')
    const cfg = resolveRoleCallConfig(role, settings, { ctx })
    if (!cfg.ok) throw new TelemetryError(cfg.code, cfg.reason)
    checkBudgetAndBreaker(settings, pool)

    const effort = effortOverride ?? cfg.reasoningEffort
    const maxTokens = maxTokensOverride ?? cfg.maxTokens
    const callId = `call:${randomUUID().slice(0, 16)}`
    const startedAt = now()
    const day = dayKeyInZone(startedAt, settings?.timezone ?? 'Asia/Shanghai')

    let status = 'ok'
    let usage = null
    let text = ''
    let thrown = null
    let usedTransport = cfg.transportMode

    try {
      const result = await runRoutedTransport({
        role,
        provider: cfg.provider,
        model: cfg.model,
        reasoningEffort: effort,
        system,
        prompt,
        settings,
        signal,
        maxTokens,
        transportMode: cfg.transportMode,
        purpose: `workbench:${role}`,
      })
      if (result?.transport) usedTransport = result.transport
      text = String(result?.text ?? '')
      usage = normalizeUsage(result?.usage)
      const reason = result?.finishReason?.kind ?? result?.finishReason
      if (reason === 'max-tokens' || reason === 'length' || result?.truncated === true) {
        throw new TelemetryError('analysis_truncated', '模型输出被截断')
      }
      if (reason === 'aborted') throw new TelemetryError('llm_aborted', '模型调用被取消')
      if (reason === 'error') throw new TelemetryError('llm_failed', '模型调用返回错误')

      const outputIssue = detectChannelOutputIssue(text, {
        provider: cfg.provider,
        model: cfg.model,
        actualProvider: result?.actualProvider ?? result?.source?.provider ?? '',
        actualModel: result?.actualModel ?? result?.source?.model ?? '',
        usage,
      })
      if (outputIssue) {
        throw new TelemetryError(outputIssue.code, outputIssue.message, {
          provider: cfg.provider,
          model: cfg.model,
          actualProvider: outputIssue.actualProvider ?? null,
          actualModel: outputIssue.actualModel ?? null,
          transport: usedTransport,
          preview: outputIssue.preview,
          ...(outputIssue.recreateSession ? { recreateSession: true } : {}),
        })
      }
    } catch (error) {
      thrown = error instanceof TelemetryError
        ? error
        : new TelemetryError(error?.code ?? 'llm_failed', error?.message ?? String(error), {
            ...(error?.detail && typeof error.detail === 'object' ? error.detail : {}),
            provider: cfg.provider,
            model: cfg.model,
            transport: usedTransport,
          })
      usage = usage ?? normalizeUsage(error?.usage)
      status = thrown.code === 'llm_aborted' ? 'aborted' : thrown.code === 'analysis_truncated' ? 'truncated' : 'error'
    }

    const latencyMs = Math.max(0, now() - startedAt)
    const entry = {
      id: callId,
      ts: startedAt,
      day,
      pool,
      triggerKind,
      role,
      sourceId,
      episodeId,
      matterIds: Array.isArray(matterIds) ? matterIds : [],
      provider: cfg.provider,
      model: cfg.model,
      reasoningEffort: effort ?? '',
      inputTokens: zero(usage?.inputTokens),
      cacheReadTokens: zero(usage?.cacheReadTokens),
      cacheWriteTokens: zero(usage?.cacheWriteTokens),
      outputTokens: zero(usage?.outputTokens),
      reasoningTokens: zero(usage?.reasoningTokens),
      totalTokens: zero(usage?.totalTokens),
      cacheObserved: usage ? (usage.cacheReadTokens !== undefined && usage.inputTokens !== undefined) : false,
      latencyMs,
      status,
      errorCode: thrown?.code ?? null,
      retryOf,
      usefulDeltaCount: 0,
      outcome: thrown ? 'error' : '',
    }
    try {
      store.recordUsageLedger?.(entry)
    } catch (err) {
      logger?.warn?.(`dsh-assistant: telemetry ledger 落库失败: ${err?.message ?? err}`)
    }

    if (thrown) throw thrown
    return {
      callId,
      text,
      usage,
      latencyMs,
      transport: usedTransport,
      model: { provider: cfg.provider, model: cfg.model, reasoningEffort: effort },
      markUsefulDelta(count, options = {}) {
        const n = Number(count) || 0
        const outcome = typeof options?.outcome === 'string'
          ? options.outcome
          : (n > 0 ? 'delta' : '')
        const errorCode = options?.errorCode ? String(options.errorCode) : null
        try {
          store.updateUsageDelta?.(callId, n, { outcome, errorCode })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 更新用量产出数失败: ${err?.message ?? err}`)
        }
      },
      markValidNoop() {
        try {
          store.updateUsageDelta?.(callId, 0, { outcome: 'noop_valid' })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 更新合法无增量标记失败: ${err?.message ?? err}`)
        }
      },
    }
  }

  function resetCircuitBreaker({ reason = null } = {}) {
    breakerState = {
      tripped: false,
      reason: null,
      errorCode: null,
      errorCounts: {},
      consecutiveFailures: 0,
      trippedAt: null,
    }
    breakerResetAt = Math.max(breakerResetAt, now())
    const latestRowId = Number(store.latestUsageLedgerRowId?.() ?? 0)
    if (Number.isSafeInteger(latestRowId) && latestRowId > breakerResetRowId) {
      breakerResetRowId = latestRowId
    }
    try {
      store.setMeta?.(BREAKER_RESET_META_KEY, breakerResetAt)
      store.setMeta?.(BREAKER_RESET_ROWID_META_KEY, breakerResetRowId)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 持久化熔断重置水位失败: ${err?.message ?? err}`)
    }
    if (reason) {
      logger?.info?.(`dsh-assistant: 已重置后台熔断器（reason=${reason}, watermark=${breakerResetAt}, rowId=${breakerResetRowId}）`)
    }
    return { ...breakerState, resetAt: breakerResetAt, resetRowId: breakerResetRowId }
  }

  async function syncAnalysisSessionModel(settings = {}) {
    if (!activeAnalysisChannel || typeof activeAnalysisChannel.syncModelSelection !== 'function') {
      return { synced: false, skipped: 'no_analysis_channel' }
    }
    return activeAnalysisChannel.syncModelSelection(settings)
  }

  function analysisSessionStatus() {
    return activeAnalysisChannel?.status?.() ?? null
  }

  function dispose() {
    ownedAnalysisChannel?.dispose?.()
  }

  function status(settings = {}) {
    const day = dayKeyInZone(now(), settings?.timezone ?? 'Asia/Shanghai')
    const summary = store.summarizeUsageLedger?.(day) ?? {
      day, calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, reasoningTokens: 0, totalTokens: 0, providerCacheHitRate: null,
      byRole: {}, byTrigger: {},
    }
    const provider = String(settings?.provider ?? '').trim()
    return {
      ...summary,
      transportMode: provider ? (isStatefulSessionProvider(provider, { ctx, settings }) ? 'analysis_session' : 'stateless_llm') : null,
      circuitBreaker: { ...breakerState, resetAt: breakerResetAt || null },
      analysisSession: analysisSessionStatus(),
    }
  }

  return {
    callRole,
    resolveRoleCallConfig,
    resetCircuitBreaker,
    syncAnalysisSessionModel,
    analysisSessionStatus,
    dispose,
    status,
  }
}
