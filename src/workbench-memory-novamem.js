/**
 * workbench-memory-novamem —— dsh-assistant 与通用记忆插件 `dsh-plugin-novamemory` 的软依赖桥接层。
 *
 * 架构职责（严格不重复摄取、严格隔离、零硬依赖崩溃）：
 *  1. 动态探测宿主 Cordis Service `novaMemory`（`readService(ctx, 'novaMemory')`），未安装时静默回退内置 L2。
 *  2. 主动将小助理的内部后台分析会话与日常例行会话加入 `novaMemory.excludeSession(...)`，绝不污染通用记忆。
 *  3. 不重复摄取 DSH 主会话（已由 `dsh-plugin-novamemory` 原生零阻塞摄取至 `ws:*`）；
 *     仅将 P1 听觉通道产出的会议/录音转写与精修结果（携带本地声纹解析出的说话人归属与权威分级）
 *     幂等桥接至 `assistant:workbench` 命名空间，让通用 L2/L3 记忆框架同时掌握代码会话 + 现实会议上下文。
 *  4. 为小助理专属会话（`dsh_assistant_read`）、HTTP 端点与设置面板提供 L3 查询、快照、排空与双 LoRA 路由配置透传。
 */

import { readService } from './dsh-context.js'

export const NOVAMEMORY_MODES = Object.freeze(['auto', 'builtin', 'novamemory_shadow', 'novamemory_primary'])

export const DEFAULT_NOVAMEMORY_SETTINGS = Object.freeze({
  mode: 'builtin', // 默认暂停隔离（novaMemory 底层重构中仅使用内置工作台记忆）；完备后可切回 'auto' | 'novamemory_shadow' | 'novamemory_primary'
  namespace: 'assistant:workbench',
  bridgeRecordings: false,
  includeWorkspacesInQuery: false,
})

export function normalizeNovaMemorySettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const rawMode = String(src.mode ?? DEFAULT_NOVAMEMORY_SETTINGS.mode).trim().toLowerCase()
  const mode = NOVAMEMORY_MODES.includes(rawMode) ? rawMode : DEFAULT_NOVAMEMORY_SETTINGS.mode
  const ns = String(src.namespace ?? DEFAULT_NOVAMEMORY_SETTINGS.namespace).trim() || DEFAULT_NOVAMEMORY_SETTINGS.namespace
  return {
    mode,
    namespace: ns,
    bridgeRecordings: src.bridgeRecordings !== undefined ? Boolean(src.bridgeRecordings) : DEFAULT_NOVAMEMORY_SETTINGS.bridgeRecordings,
    includeWorkspacesInQuery: src.includeWorkspacesInQuery !== undefined
      ? Boolean(src.includeWorkspacesInQuery)
      : DEFAULT_NOVAMEMORY_SETTINGS.includeWorkspacesInQuery,
  }
}

function mapWorkbenchEventToNovaMemory(ev, { sourceId, sourceVersion, title, reason, extraMeta = {} }) {
  const rawText = String(ev?.content ?? '').trim()
  if (!rawText) return null
  if (ev?.locator?.echoSuperseded) return null

  const isOwner = Boolean(ev?.locator?.isOwner || ev?.authority === 'user_direct' || ev?.actor === 'user')
  const roleLabel = String(ev?.role || (isOwner ? '主人' : '参会人')).trim()
  const prefix = title ? `[${title} · ${roleLabel}]` : `[${roleLabel}]`
  const content = `${prefix} ${rawText}`

  let authority = 'agent_statement'
  let eventType = 'system_event'
  let producer = 'audio_hub'

  if (isOwner) {
    authority = 'user'
    eventType = 'user_message'
    producer = 'user'
  } else if (
    ev?.authority === 'meeting_participant'
    || ev?.authority === 'external_system'
    || ev?.authority === 'tool'
    || ev?.eventType === 'audio_utterance'
    || ev?.eventType === 'recording_segment'
  ) {
    authority = 'tool'
    eventType = 'system_event'
    producer = 'audio_hub'
  }

  const parsedMs = ev?.occurredAt ? Date.parse(String(ev.occurredAt)) : NaN
  const observedAt = Number.isFinite(parsedMs) ? parsedMs / 1000 : Date.now() / 1000

  return {
    sessionId: `wb_audio:${sourceId}:v${sourceVersion}`,
    sourceEventId: `wb:${sourceId}:v${sourceVersion}:${ev.eventId ?? ev.id ?? ev.sourceSeq ?? observedAt}`,
    ...(ev?.sourceSeq !== null && ev?.sourceSeq !== undefined ? { sourceSeq: Number(ev.sourceSeq) } : {}),
    eventType,
    producer,
    role: roleLabel,
    authority,
    content,
    observedAt,
    metadata: {
      workbenchSourceId: sourceId,
      sourceVersion,
      ...(title ? { title } : {}),
      reason,
      speakerRole: roleLabel,
      isOwner,
      ...(ev?.locator?.voiceprintProfileId ? { voiceprintProfileId: ev.locator.voiceprintProfileId } : {}),
      ...(ev?.locator?.personId ? { personId: ev.locator.personId } : {}),
      ...extraMeta,
    },
  }
}

export function createNovaMemoryBridge({
  ctx,
  store,
  logger = console,
} = {}) {
  const excludedIds = new Set()
  const stats = {
    bridgedRecordingsTotal: 0,
    bridgedEventsTotal: 0,
    lastBridgedAt: null,
    lastBridgedSourceId: null,
    lastBridgedVersion: null,
    lastError: null,
  }

  function getService() {
    const svc = readService(ctx, 'novaMemory')
    if (!svc || typeof svc.ingestBatch !== 'function' || typeof svc.queryL3 !== 'function') return null
    return svc
  }

  function isPluginEnabled(svc = getService()) {
    if (!svc) return false
    const pCfg = svc.getConfig?.({ redactSecrets: true })
    if (pCfg && pCfg.enabled === false) return false
    return true
  }

  function currentSettings() {
    return normalizeNovaMemorySettings(store?.settings?.()?.novaMemory ?? {})
  }

  function effectiveMode() {
    const svc = getService()
    if (!svc || !isPluginEnabled(svc)) return 'builtin'
    const cfg = currentSettings()
    if (cfg.mode === 'auto') return 'novamemory_shadow'
    return cfg.mode
  }

  function shouldBridgeRecordings() {
    const svc = getService()
    const cfg = currentSettings()
    return Boolean(svc && isPluginEnabled(svc) && cfg.bridgeRecordings && effectiveMode() !== 'builtin')
  }

  function syncExcludedSessions(sessionIds = []) {
    for (const sid of sessionIds) {
      if (sid) excludedIds.add(String(sid))
    }
    const svc = getService()
    if (!svc || typeof svc.excludeSession !== 'function') return false
    for (const sid of excludedIds) {
      try {
        svc.excludeSession(sid)
      } catch (err) {
        logger?.warn?.(`dsh-assistant: novaMemory.excludeSession(${sid}) 失败: ${err?.message ?? err}`)
      }
    }
    return true
  }

  function bridgeRecordingSource(sourceId, { version = null, reason = 'recording_refined', autoSchedule = true } = {}) {
    if (!sourceId) return { ok: false, skipped: 'missing_source_id' }
    if (!shouldBridgeRecordings()) {
      return { ok: true, skipped: getService() ? 'mode_disabled' : 'plugin_unavailable', sourceId }
    }
    const svc = getService()
    try {
      const src = store?.getSource?.(sourceId)
      if (!src) return { ok: false, skipped: 'source_not_found', sourceId }
      const targetVersion = Number(version ?? src.metadata?.audio?.activeVersion ?? src.version ?? 1) || 1
      const rawEvents = store?.listSourceEvents?.(sourceId, { version: targetVersion }) ?? []
      if (!rawEvents.length) return { ok: true, skipped: 'no_events', sourceId, version: targetVersion }

      const title = String(src.title || src.metadata?.audio?.title || sourceId).trim()
      const extraMeta = {
        ...(src.metadata?.audio?.ingestTier ? { ingestTier: src.metadata.audio.ingestTier } : {}),
        ...(src.metadata?.audio?.refineRouteKind ? { refineRouteKind: src.metadata.audio.refineRouteKind } : {}),
        ...(src.metadata?.audio?.refineProviderId ? { refineProviderId: src.metadata.audio.refineProviderId } : {}),
      }

      const mapped = rawEvents
        .map((ev) => mapWorkbenchEventToNovaMemory(ev, { sourceId, sourceVersion: targetVersion, title, reason, extraMeta }))
        .filter(Boolean)

      if (!mapped.length) return { ok: true, skipped: 'all_filtered', sourceId, version: targetVersion }

      const ns = currentSettings().namespace
      const res = svc.ingestBatch(ns, mapped, { autoSchedule })
      if (res?.inserted > 0) {
        stats.bridgedRecordingsTotal += 1
        stats.bridgedEventsTotal += Number(res.inserted)
        stats.lastBridgedAt = new Date().toISOString()
        stats.lastBridgedSourceId = sourceId
        stats.lastBridgedVersion = targetVersion
      }
      stats.lastError = null
      return {
        ok: true,
        sourceId,
        version: targetVersion,
        namespace: ns,
        inserted: Number(res?.inserted ?? 0),
        total: mapped.length,
      }
    } catch (err) {
      stats.lastError = err?.message ?? String(err)
      logger?.warn?.(`dsh-assistant: 桥接录音至 novaMemory 失败 (${sourceId}): ${stats.lastError}`)
      return { ok: false, sourceId, error: stats.lastError }
    }
  }

  function status() {
    const svc = getService()
    const cfg = currentSettings()
    const eff = effectiveMode()
    if (!svc) {
      return {
        available: false,
        pluginEnabled: false,
        paused: true,
        version: null,
        mode: cfg.mode,
        effectiveMode: 'builtin',
        namespace: cfg.namespace,
        bridgeRecordings: cfg.bridgeRecordings,
        includeWorkspacesInQuery: cfg.includeWorkspacesInQuery,
        health: null,
        pluginConfig: null,
        stats: { ...stats },
      }
    }
    const pluginEnabled = isPluginEnabled(svc)
    const paused = !pluginEnabled || eff === 'builtin'
    syncExcludedSessions([])
    return {
      available: true,
      pluginEnabled,
      paused,
      version: svc.version ?? 1,
      mode: cfg.mode,
      effectiveMode: eff,
      namespace: cfg.namespace,
      bridgeRecordings: cfg.bridgeRecordings,
      includeWorkspacesInQuery: cfg.includeWorkspacesInQuery,
      health: svc.getHealth(cfg.namespace),
      pluginConfig: svc.getConfig?.({ redactSecrets: true }) ?? null,
      stats: { ...stats },
    }
  }

  async function query({
    query: queryText,
    namespace = null,
    includeWorkspaces = null,
    drainBeforeQuery = true,
    limit = 12,
  } = {}) {
    const svc = getService()
    if (!svc) {
      return { ok: false, available: false, reason: 'plugin_unavailable', text: '', l1Hits: [], workspaces: [] }
    }
    if (!isPluginEnabled(svc) || effectiveMode() === 'builtin') {
      return {
        ok: false,
        available: true,
        paused: true,
        reason: !isPluginEnabled(svc) ? 'plugin_disabled' : 'mode_disabled',
        text: '',
        l1Hits: [],
        workspaces: [],
      }
    }
    const cfg = currentSettings()
    const q = String(queryText ?? '').trim()
    if (!q) {
      return { ok: false, available: true, reason: 'empty_query', text: '', l1Hits: [], workspaces: [] }
    }

    const targetNs = String(namespace || cfg.namespace).trim() || cfg.namespace
    const wantWorkspaces = includeWorkspaces !== null && includeWorkspaces !== undefined
      ? Boolean(includeWorkspaces)
      : (!namespace && cfg.includeWorkspacesInQuery)

    const [l3Res, l1Res] = await Promise.all([
      svc.queryL3(targetNs, q, { drainBeforeQuery, includeFreshTail: true }).catch((err) => ({
        ok: false,
        status: 'error',
        error: err?.message ?? String(err),
        text: '',
        citations: [],
      })),
      Promise.resolve(svc.searchL1(targetNs, q, { limit })),
    ])

    const workspaceResults = []
    if (wantWorkspaces) {
      const allNs = svc.listNamespaces?.() ?? []
      const wsCandidates = allNs
        .filter((n) => n?.namespace && n.namespace !== targetNs && n.namespace.startsWith('ws:'))
        .slice(0, 3)

      for (const ws of wsCandidates) {
        const wsL1 = svc.searchL1(ws.namespace, q, { limit: Math.min(8, limit) })
        const hasHits = (wsL1?.hits?.length ?? 0) > 0
        let wsL3 = null
        if (hasHits || ws.roundIndex > 0) {
          wsL3 = await svc.queryL3(ws.namespace, q, { drainBeforeQuery: false, includeFreshTail: true }).catch(() => null)
        }
        if (hasHits || (wsL3?.status === 'ok' && wsL3.text)) {
          workspaceResults.push({
            namespace: ws.namespace,
            roundIndex: ws.roundIndex,
            eventCount: ws.eventCount,
            l3: wsL3,
            l1Hits: wsL1?.hits ?? [],
          })
        }
      }
    }

    return {
      ok: true,
      available: true,
      effectiveMode: effectiveMode(),
      namespace: targetNs,
      l3: l3Res,
      l1Hits: l1Res?.hits ?? [],
      workspaces: workspaceResults,
    }
  }

  function snapshot(namespace = null, opts = {}) {
    const svc = getService()
    if (!svc) return { ok: false, available: false, reason: 'plugin_unavailable' }
    const ns = String(namespace || currentSettings().namespace).trim()
    return {
      ok: true,
      available: true,
      ...svc.getSnapshot(ns, opts),
    }
  }

  async function drain(namespace = null, opts = {}) {
    const svc = getService()
    if (!svc) return { ok: false, available: false, reason: 'plugin_unavailable' }
    if (!isPluginEnabled(svc) || effectiveMode() === 'builtin') {
      return {
        ok: false,
        available: true,
        paused: true,
        reason: !isPluginEnabled(svc) ? 'plugin_disabled' : 'mode_disabled',
      }
    }
    const ns = String(namespace || currentSettings().namespace).trim()
    return svc.drain(ns, opts)
  }

  function configure(patch = {}) {
    const svc = getService()
    if (!svc || typeof svc.updateConfig !== 'function') {
      return { ok: false, available: false, reason: 'plugin_unavailable' }
    }
    const updated = svc.updateConfig(patch)
    return { ok: true, available: true, config: updated, health: svc.getHealth(currentSettings().namespace) }
  }

  async function listMcpServices(opts = {}) {
    const svc = getService()
    if (!svc || typeof svc.listMcpServices !== 'function') {
      return { ok: false, available: false, supported: false, services: [] }
    }
    const res = await svc.listMcpServices(opts)
    return { ok: true, available: true, ...res }
  }

  async function connectMcpService(opts = {}) {
    const svc = getService()
    if (!svc || typeof svc.connectMcpService !== 'function') {
      return { ok: false, available: false, reason: 'plugin_unavailable' }
    }
    const connection = await svc.connectMcpService(opts)
    if (opts.activate !== false && connection?.integrationId) {
      svc.updateConfig({
        models: {
          mcp: {
            enabled: true,
            integrationId: String(connection.integrationId),
            ...(opts.supplyId ? { supplyId: String(opts.supplyId) } : {}),
            ...(opts.serviceId ? { serviceId: String(opts.serviceId) } : {}),
            ...(opts.l2Model !== undefined ? { l2Model: String(opts.l2Model) } : {}),
            ...(opts.l3Model !== undefined ? { l3Model: String(opts.l3Model) } : {}),
          },
        },
      })
    }
    return { ok: true, available: true, connection, config: svc.getConfig({ redactSecrets: true }) }
  }

  async function pairMcpService({ code, serviceId, l2Model, l3Model, activate = true } = {}) {
    const svc = getService()
    if (!svc || typeof svc.pairMcpService !== 'function') {
      return { ok: false, available: false, reason: 'plugin_unavailable' }
    }
    const paired = await svc.pairMcpService(code)
    if (activate !== false && paired?.integrationId) {
      svc.updateConfig({
        models: {
          mcp: {
            enabled: true,
            integrationId: String(paired.integrationId),
            ...(paired.supplyId ? { supplyId: String(paired.supplyId) } : {}),
            ...(paired.serviceId || serviceId ? { serviceId: String(paired.serviceId || serviceId) } : {}),
            ...(l2Model !== undefined ? { l2Model: String(l2Model) } : {}),
            ...(l3Model !== undefined ? { l3Model: String(l3Model) } : {}),
          },
        },
      })
    }
    return { ok: true, available: true, paired, config: svc.getConfig({ redactSecrets: true }) }
  }

  return {
    getService,
    effectiveMode,
    shouldBridgeRecordings,
    syncExcludedSessions,
    bridgeRecordingSource,
    status,
    query,
    snapshot,
    drain,
    configure,
    listMcpServices,
    connectMcpService,
    pairMcpService,
  }
}
