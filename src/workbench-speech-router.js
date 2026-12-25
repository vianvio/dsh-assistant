/**
 * workbench-speech-router —— 通用听觉计算能力契约（SpeechProvider）与多路线路由器（SpeechRouter）。
 *
 * 设计原则（严格区分「通用能力」与「个人实例」）：
 *  1. 听觉计算本身是产品级共性能力，按延迟与精度需求拆分为 4 个正交能力槽位：
 *     - `stream_asr`       ：低延迟实时流式转写（会议/对话边听边出字）
 *     - `batch_transcribe` ：离线整段音频快速转写
 *     - `deep_refine`      ：离线高保真精修（降噪 + 说话人分离 + 强模型重识别 + 领域词典纠错）
 *     - `voiceprint_embed` ：说话人声纹特征向量提取
 *  2. 每个槽位可自由编排多条可插拔执行路线（`SpeechProvider`）：
 *     - `local_edge`       ：本机端侧路线（Apple Silicon MLX / 本地推理，零配置离线兜底）
 *     - `remote_service`   ：常驻远端语音服务路线（DeepShare MCP / Streamable HTTP MCP / 直连 HTTP+WS）
 *     - `compute_mesh`     ：星河启智个人算力网按需批处理路线（复用宿主 `sciverseDispatch`，支持 GPU 分片并行）
 *     - `cloud_api`        ：第三方/标准云端 ASR API 扩展位
 *  3. 同一台个人机器（例如用户自建 GPU 服务器）既可以作为常驻 `remote_service` 承载低延迟实时流，
 *     也可以作为 `compute_mesh` 算力节点承载历史批量精修与全量声纹迁移；插件内核不硬编码任何具体硬件或个人实例名。
 *  4. 向后兼容：自动兼容旧版 `audioSources.remoteAsr`（`mode: auto | remote_h20 | local_mlx`）配置并无损映射到新版四槽位路由。
 */

export const SPEECH_CAPABILITIES = Object.freeze([
  'stream_asr',
  'batch_transcribe',
  'deep_refine',
  'voiceprint_embed',
])

export const SPEECH_PROVIDER_KINDS = Object.freeze([
  'local_edge',
  'remote_service',
  'compute_mesh',
  'cloud_api',
])

export const DEFAULT_SPEECH_ROUTES = Object.freeze({
  stream_asr: Object.freeze(['direct_h20', 'local_edge', 'dstn_mcp']),
  batch_transcribe: Object.freeze(['local_edge', 'direct_h20', 'dstn_mcp', 'compute_mesh']),
  deep_refine: Object.freeze(['direct_h20', 'dstn_mcp', 'compute_mesh']),
  voiceprint_embed: Object.freeze(['direct_h20', 'dstn_mcp', 'compute_mesh']),
})

export const DEFAULT_REMOTE_SERVICE_LABEL = '远端语音服务'

const NON_FALLBACK_ERROR_CODES = new Set([
  'AUDIO_MISSING',
  'SOURCE_NOT_FOUND',
  'INVALID_AUDIO_PATH',
  'ABORT_ERR',
  'MESH_AUDIO_TOO_LARGE',
])

function isAbortError(err) {
  if (!err) return false
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return true
  return /aborted|abort/i.test(String(err.message ?? ''))
}

function normalizeProviderIdList(raw, fallback = []) {
  const list = Array.isArray(raw) ? raw : fallback
  const out = []
  for (const item of list) {
    const canonical = canonicalProviderRef(item)
    if (!canonical) continue
    if (!out.includes(canonical)) out.push(canonical)
  }
  return out
}

/**
 * 归一化语音识别模式（同时兼容新版通用名与旧版 `remote_h20` / `local_mlx`）。
 */
export function normalizeSpeechMode(rawMode) {
  const raw = String(rawMode ?? 'auto').trim().toLowerCase()
  if (raw === 'local_mlx' || raw === 'local_edge' || raw === 'local_only') {
    return { mode: 'local_edge', legacyMode: 'local_mlx', localOnly: true }
  }
  if (raw === 'remote_h20' || raw === 'remote_service' || raw === 'remote_only') {
    return { mode: 'remote_service', legacyMode: 'remote_h20', localOnly: false }
  }
  if (raw === 'compute_mesh' || raw === 'mesh_only') {
    return { mode: 'compute_mesh', legacyMode: 'auto', localOnly: false }
  }
  return { mode: 'auto', legacyMode: 'auto', localOnly: false }
}

function normalizeStringArray(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s ?? '').trim()).filter(Boolean))]
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[,，\s]+/u).map((s) => s.trim()).filter(Boolean))]
  }
  return []
}

/**
 * 从 store.settings() 统一解析通用听觉路由配置与算力网批处理路线配置（100% 兼容旧版 `audioSources.remoteAsr`）。
 */
export function resolveSpeechRoutingConfig(settings = {}) {
  const audioSources = settings?.audioSources && typeof settings.audioSources === 'object'
    ? settings.audioSources
    : {}
  const remoteAsr = audioSources.remoteAsr && typeof audioSources.remoteAsr === 'object'
    ? audioSources.remoteAsr
    : {}
  const speech = audioSources.speech && typeof audioSources.speech === 'object'
    ? audioSources.speech
    : {}
  const rawMesh = speech.computeMesh && typeof speech.computeMesh === 'object'
    ? speech.computeMesh
    : (audioSources.computeMeshSpeech && typeof audioSources.computeMeshSpeech === 'object'
      ? audioSources.computeMeshSpeech
      : {})

  const rawMode = speech.mode ?? remoteAsr.mode ?? settings?.asrBackendMode ?? 'auto'
  const { mode, legacyMode, localOnly } = normalizeSpeechMode(rawMode)

  const explicitRoutes = speech.routes && typeof speech.routes === 'object' ? speech.routes : {}
  const meshEnabled = localOnly ? false : Boolean(rawMesh.enabled)
  const preferMeshForBatch = meshEnabled && rawMesh.preferForBatchRefine !== false
  const preferMeshForVoiceprint = meshEnabled && Boolean(rawMesh.preferForVoiceprintMigration)

  const defaultDeepRefine = mode === 'compute_mesh'
    ? ['compute_mesh', 'direct_h20', 'dstn_mcp']
    : DEFAULT_SPEECH_ROUTES.deep_refine
  const defaultVoiceprint = mode === 'compute_mesh'
    ? ['compute_mesh', 'direct_h20', 'dstn_mcp']
    : DEFAULT_SPEECH_ROUTES.voiceprint_embed

  const routes = {
    stream_asr: normalizeProviderIdList(explicitRoutes.stream_asr, DEFAULT_SPEECH_ROUTES.stream_asr),
    batch_transcribe: normalizeProviderIdList(explicitRoutes.batch_transcribe, DEFAULT_SPEECH_ROUTES.batch_transcribe),
    deep_refine: normalizeProviderIdList(explicitRoutes.deep_refine, defaultDeepRefine),
    voiceprint_embed: normalizeProviderIdList(explicitRoutes.voiceprint_embed, defaultVoiceprint),
  }

  if (localOnly) {
    routes.stream_asr = ['local_edge']
    routes.batch_transcribe = ['local_edge']
    routes.deep_refine = []
    routes.voiceprint_embed = []
  }

  const rawReq = rawMesh.requirements && typeof rawMesh.requirements === 'object' ? rawMesh.requirements : {}
  const preferredMachineIdRaw = String(rawReq.preferredMachineId ?? rawMesh.preferredMachineId ?? '').trim()
  const preferredMachineId = preferredMachineIdRaw || null
  const minGpuMemoryMb = Number.isFinite(Number(rawReq.minGpuMemoryMb ?? rawMesh.minGpuMemoryMb))
    ? Math.max(0, Math.round(Number(rawReq.minGpuMemoryMb ?? rawMesh.minGpuMemoryMb)))
    : 12_000
  const requireGpu = (rawReq.requireGpu ?? rawMesh.requireGpu) !== false
  const reqOs = String(rawReq.os ?? rawMesh.os ?? '').trim()
  const reqTags = normalizeStringArray(rawReq.tags ?? rawMesh.tags)
  const excludeMachineIds = normalizeStringArray(rawReq.excludeMachineIds ?? rawMesh.excludeMachineIds)

  const rawWorkerMode = String(rawMesh.workerMode ?? 'auto').trim().toLowerCase()
  const workerMode = ['auto', 'loopback_service', 'custom_command', 'openai_asr_api', 'local_python_asr'].includes(rawWorkerMode)
    ? rawWorkerMode
    : 'auto'

  const asrModeRaw = String(rawMesh.asrMode ?? remoteAsr.slowRefineAsrMode ?? 'firered').trim().toLowerCase()
  const asrMode = ['firered', 'vibevoice', 'ensemble', 'whisper'].includes(asrModeRaw) ? asrModeRaw : 'firered'

  const remoteServiceLabel = String(
    speech.remoteServiceLabel
    ?? remoteAsr.displayName
    ?? remoteAsr.label
    ?? '',
  ).trim() || DEFAULT_REMOTE_SERVICE_LABEL

  return {
    mode,
    legacyMode,
    localOnly,
    remoteServiceLabel,
    routes,
    computeMesh: {
      enabled: meshEnabled,
      preferForBatchRefine: preferMeshForBatch,
      preferForVoiceprintMigration: preferMeshForVoiceprint,
      requirements: {
        requireGpu,
        minGpuMemoryMb,
        ...(reqOs ? { os: reqOs } : {}),
        ...(reqTags.length ? { tags: reqTags } : {}),
        ...(preferredMachineId ? { preferredMachineId } : {}),
        ...(excludeMachineIds.length ? { excludeMachineIds } : {}),
      },
      workerMode,
      workerEndpointUrl: String(rawMesh.workerEndpointUrl ?? '').trim(),
      workerEnvFile: String(rawMesh.workerEnvFile ?? '').trim(),
      workerCommand: String(rawMesh.workerCommand ?? '').trim(),
      asrMode,
      enableEnhance: (rawMesh.enableEnhance ?? remoteAsr.enableEnhance) !== false,
      enableSeparate: (rawMesh.enableSeparate ?? remoteAsr.enableSeparate) !== false,
      enableAlign: (rawMesh.enableAlign ?? remoteAsr.enableAlign) !== false,
      enableRefineLlm: (rawMesh.enableRefineLlm ?? remoteAsr.enableRefineLlm) !== false,
      timeoutMs: Math.max(10_000, Math.min(3_600_000, Number(rawMesh.timeoutMs) || 600_000)),
      maxTasksPerJob: Math.max(1, Math.min(32, Math.round(Number(rawMesh.maxTasksPerJob) || 8))),
      windowSec: Math.max(120, Math.min(3600, Math.round(Number(rawMesh.windowSec) || 1080))),
    },
  }
}

/**
 * 构造标准可插拔 SpeechProvider 描述对象。
 */
export function defineSpeechProvider(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('SpeechProvider 必须是对象')
  const id = String(spec.id ?? '').trim()
  if (!id) throw new Error('SpeechProvider 需要唯一 id')
  const kind = SPEECH_PROVIDER_KINDS.includes(spec.kind) ? spec.kind : 'remote_service'
  const capabilities = [...new Set(
    (Array.isArray(spec.capabilities) ? spec.capabilities : [])
      .filter((c) => SPEECH_CAPABILITIES.includes(c)),
  )]
  if (!capabilities.length) {
    throw new Error(`SpeechProvider(${id}) 至少声明一种有效听觉能力槽位`)
  }
  const latencyClass = ['realtime', 'interactive', 'batch'].includes(spec.latencyClass)
    ? spec.latencyClass
    : (kind === 'compute_mesh' ? 'batch' : (kind === 'local_edge' ? 'realtime' : 'interactive'))

  return Object.freeze({
    id,
    name: typeof spec.name === 'function' ? spec.name : () => String(spec.name || id),
    kind,
    capabilities: Object.freeze(capabilities),
    latencyClass,
    description: String(spec.description || ''),
    isConfigured: typeof spec.isConfigured === 'function' ? spec.isConfigured : () => true,
    isAvailable: typeof spec.isAvailable === 'function' ? spec.isAvailable : () => true,
    status: typeof spec.status === 'function' ? spec.status : () => ({ ok: true }),
    probeHealth: typeof spec.probeHealth === 'function' ? spec.probeHealth : async () => ({ ok: true }),
    openStream: typeof spec.openStream === 'function' ? spec.openStream : null,
    transcribe: typeof spec.transcribe === 'function' ? spec.transcribe : null,
    refine: typeof spec.refine === 'function' ? spec.refine : null,
    refineBatch: typeof spec.refineBatch === 'function' ? spec.refineBatch : null,
    extractVoiceprint: typeof spec.extractVoiceprint === 'function' ? spec.extractVoiceprint : null,
    stop: typeof spec.stop === 'function' ? spec.stop : async () => {},
  })
}

function providerDisplayName(provider) {
  if (!provider) return ''
  try {
    return typeof provider.name === 'function' ? String(provider.name() || provider.id) : String(provider.name || provider.id)
  } catch {
    return provider.id
  }
}

export function canonicalProviderRef(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (!s) return ''
  if (s === 'remote_h20' || s === 'h20' || s === 'remote_service' || s === 'remote') return 'remote_service'
  if (s === 'direct_h20' || s === 'direct' || s === 'direct_http' || s === 'h20_direct' || s === 'mcp_http') return 'direct_h20'
  if (s === 'dstn_mcp' || s === 'dstn' || s === 'dsh_host_mcp' || s === 'deepshare') return 'dstn_mcp'
  if (s === 'local_mlx' || s === 'local' || s === 'local_edge') return 'local_edge'
  if (s === 'mesh' || s === 'compute_mesh') return 'compute_mesh'
  return s
}

/**
 * 创建通用听觉多路线路由器（SpeechRouter）。
 */
export function createSpeechRouter({
  getConfig = () => resolveSpeechRoutingConfig({}),
  logger = console,
} = {}) {
  const providers = new Map()

  function registerProvider(spec) {
    const provider = defineSpeechProvider(spec)
    providers.set(provider.id, provider)
    return () => {
      if (providers.get(provider.id) === provider) {
        providers.delete(provider.id)
      }
    }
  }

  function unregisterProvider(id) {
    return providers.delete(canonicalProviderRef(id))
  }

  function getProvider(id) {
    const key = canonicalProviderRef(id)
    if (!key) return null
    const exact = providers.get(key)
    if (exact) return exact
    if (key === 'remote_service') {
      const remotes = [...providers.values()].filter((p) => p.kind === 'remote_service')
      return remotes.find((p) => p.isAvailable()) ?? remotes.find((p) => p.isConfigured()) ?? remotes[0] ?? null
    }
    if ((key === 'direct_h20' || key === 'dstn_mcp') && providers.has('remote_service')) {
      return providers.get('remote_service')
    }
    return null
  }

  function listProviders() {
    return [...providers.values()]
  }

  /**
   * 为指定能力槽位解析有序执行路线链（含显式指定、场景偏好与降级回退顺序）。
   */
  function resolveChain(capability, {
    providerId = '',
    preferRoute = '',
    preferBatch = false,
    excludeProviderIds = [],
  } = {}) {
    if (!SPEECH_CAPABILITIES.includes(capability)) return []
    const cfg = getConfig()
    const excluded = new Set((excludeProviderIds ?? []).map(canonicalProviderRef).filter(Boolean))

    // 1. 显式指定 providerId（仅返回该 provider 或其兼容别名组，不偷偷路由到无关后端）
    const explicitId = canonicalProviderRef(providerId)
    if (explicitId && explicitId !== 'auto') {
      const p = providers.get(explicitId)
      if (p) {
        if (!p.capabilities.includes(capability) || excluded.has(p.id)) return []
        return [p]
      }
      // 兼容旧别名 remote_service / remote_h20：在拆分 direct_h20 + dstn_mcp 后依次级联所有 kind=remote_service 的路线
      const byKind = [...providers.values()]
        .filter((item) => item.kind === explicitId && item.capabilities.includes(capability) && !excluded.has(item.id))
      if (byKind.length) return byKind
      if ((explicitId === 'direct_h20' || explicitId === 'dstn_mcp') && providers.has('remote_service')) {
        const legacy = providers.get('remote_service')
        if (legacy && legacy.capabilities.includes(capability) && !excluded.has(legacy.id)) return [legacy]
      }
      return []
    }

    // 2. 从配置路由表构建候选顺序
    const orderedIds = [...(cfg.routes?.[capability] ?? DEFAULT_SPEECH_ROUTES[capability] ?? [])]

    // 批处理场景（如历史录音批量精修）且启用了个人算力网偏好时，将 compute_mesh 置顶
    if (preferBatch && capability === 'deep_refine' && cfg.computeMesh?.preferForBatchRefine) {
      const idx = orderedIds.indexOf('compute_mesh')
      if (idx > 0) orderedIds.splice(idx, 1)
      if (!orderedIds.includes('compute_mesh')) orderedIds.unshift('compute_mesh')
      else if (idx !== 0) orderedIds.unshift('compute_mesh')
    }

    // 声纹批量迁移场景若开启算力网偏好，将 compute_mesh 置顶
    if (preferBatch && capability === 'voiceprint_embed' && cfg.computeMesh?.preferForVoiceprintMigration) {
      const idx = orderedIds.indexOf('compute_mesh')
      if (idx > 0) orderedIds.splice(idx, 1)
      if (!orderedIds.includes('compute_mesh')) orderedIds.unshift('compute_mesh')
      else if (idx !== 0) orderedIds.unshift('compute_mesh')
    }

    // 单次调用显式偏好某条路线（但保留降级链）
    const pref = canonicalProviderRef(preferRoute)
    if (pref && pref !== 'auto') {
      const matching = [...providers.values()]
        .filter((p) => (p.id === pref || p.kind === pref) && p.capabilities.includes(capability))
        .map((p) => p.id)
      for (const mId of matching.reverse()) {
        const idx = orderedIds.indexOf(mId)
        if (idx >= 0) orderedIds.splice(idx, 1)
        orderedIds.unshift(mId)
      }
    }

    // 3. 收集命中的已注册 Provider，并追加其他支持该能力且未被排除的扩展 Provider（localOnly 时仅保留 local_edge）
    const result = []
    const seen = new Set()
    const pushIfEligible = (p) => {
      if (!p || seen.has(p.id) || excluded.has(p.id)) return
      if (!p.capabilities.includes(capability)) return
      if (cfg.localOnly && p.kind !== 'local_edge') return
      seen.add(p.id)
      result.push(p)
    }

    const hasSplitRemoteProviders = providers.has('direct_h20') || providers.has('dstn_mcp')
    // 兼容 0.5.2 升级：历史默认未拆分路由 ['remote_service', 'local_edge'] 在拆分直连/DSTN 后自动升级为
    // 直连 H20 → 本机端侧 MLX → DSTN，避免未自定义过路由的老用户被高 RTT DSTN 拖慢实时流。
    const effectiveOrderedIds = (
      capability === 'stream_asr'
      && hasSplitRemoteProviders
      && !pref
      && orderedIds.length === 2
      && orderedIds[0] === 'remote_service'
      && orderedIds[1] === 'local_edge'
    )
      ? [...DEFAULT_SPEECH_ROUTES.stream_asr]
      : orderedIds
    for (const id of effectiveOrderedIds) {
      const exact = providers.get(id)
      if (exact) {
        pushIfEligible(exact)
      } else if ((id === 'direct_h20' || id === 'dstn_mcp') && !hasSplitRemoteProviders && providers.has('remote_service')) {
        // 兼容仅注册了单一 remote_service 的单测或旧扩展
        pushIfEligible(providers.get('remote_service'))
      } else {
        // 也允许路由表填 kind（如 'remote_service' / 'cloud_api'）匹配该类所有 provider
        for (const p of providers.values()) {
          if (p.kind === id) pushIfEligible(p)
        }
      }
    }

    if (!cfg.localOnly) {
      for (const p of providers.values()) {
        pushIfEligible(p)
      }
    }

    return result
  }

  function isConfiguredFor(capability, opts = {}) {
    return resolveChain(capability, opts).some((p) => Boolean(p.isConfigured(capability)))
  }

  function hasCapability(capability, opts = {}) {
    return resolveChain(capability, opts).some((p) => Boolean(p.isAvailable(capability)))
  }

  function activeProviderFor(capability, opts = {}) {
    const chain = resolveChain(capability, opts)
    const ready = chain.find((p) => Boolean(p.isAvailable(capability)))
    if (!ready) return null
    return {
      providerId: ready.id,
      kind: ready.kind,
      name: providerDisplayName(ready),
      latencyClass: ready.latencyClass,
    }
  }

  async function executeWithFallback(capability, methodName, opts = {}) {
    const chain = resolveChain(capability, {
      providerId: opts.providerId,
      preferRoute: opts.preferRoute ?? opts.route,
      preferBatch: Boolean(opts.preferBatch),
      excludeProviderIds: opts.excludeProviderIds,
    })
    if (!chain.length) {
      const err = new Error(
        opts.providerId
          ? `未找到支持 ${capability} 的听觉执行路线: ${opts.providerId}`
          : `当前未配置支持 ${capability} 的听觉执行路线`,
      )
      err.code = 'SPEECH_ROUTE_UNAVAILABLE'
      throw err
    }

    const errors = []
    let attempted = 0
    for (const provider of chain) {
      if (typeof provider[methodName] !== 'function') continue
      // 若非显式点名 providerId，则跳过未配置或当前不可用的路线
      if (!opts.providerId && !provider.isAvailable(capability)) {
        continue
      }
      attempted += 1
      try {
        const res = await provider[methodName](opts)
        if (res && typeof res === 'object' && !Array.isArray(res)) {
          return {
            ...res,
            providerId: res.providerId || provider.id,
            providerKind: res.providerKind || provider.kind,
            providerName: res.providerName || providerDisplayName(provider),
          }
        }
        return res
      } catch (err) {
        if (isAbortError(err) || NON_FALLBACK_ERROR_CODES.has(err?.code)) {
          throw err
        }
        errors.push({ providerId: provider.id, kind: provider.kind, err })
        if (chain.length > 1) {
          logger?.warn?.(`dsh-assistant: 听觉路线 ${provider.id} 执行 ${capability} 失败，尝试下一候选路线: ${err?.message ?? err}`)
        }
      }
    }

    // 若所有 isAvailable() 的路线均不可用（如全部未就绪），但显式调用需要清晰报错：
    // 尝试把第一条已配置路线（即便暂时熔断/离线）的真实报错透出，或返回汇总错误
    if (attempted === 0) {
      const configured = chain.find((p) => p.isConfigured(capability) && typeof p[methodName] === 'function')
      if (configured) {
        return configured[methodName](opts)
      }
      const err = new Error(`当前没有可用的 ${capability} 听觉路线`)
      err.code = 'SPEECH_ROUTE_UNAVAILABLE'
      throw err
    }

    const primaryErr = errors[0]?.err
    if (primaryErr) {
      if (errors.length > 1) {
        primaryErr.fallbackErrors = errors.slice(1).map((e) => ({
          providerId: e.providerId,
          code: e.err?.code ?? null,
          message: e.err?.message ?? String(e.err),
        }))
      }
      throw primaryErr
    }
    const err = new Error(`所有 ${capability} 听觉路线均执行失败`)
    err.code = 'SPEECH_ROUTE_FAILED'
    throw err
  }

  async function refine(opts = {}) {
    return executeWithFallback('deep_refine', 'refine', opts)
  }

  /**
   * 批量精修：优先委派支持并行批处理的路线（如 `compute_mesh` 算力网多任务并行作业），
   * 若无并行批处理路线可用则平滑退化为逐条 `refine()`。
   */
  async function refineBatch(items = [], opts = {}) {
    const list = Array.isArray(items) ? items : []
    if (!list.length) return { ok: true, results: [], routeKind: 'none', providerId: null }

    const chain = resolveChain('deep_refine', {
      providerId: opts.providerId,
      preferRoute: opts.preferRoute ?? opts.route,
      preferBatch: true,
      excludeProviderIds: opts.excludeProviderIds,
    })

    for (const provider of chain) {
      if (typeof provider.refineBatch !== 'function') continue
      if (!opts.providerId && !provider.isAvailable('deep_refine')) continue
      try {
        const batchRes = await provider.refineBatch(list, opts)
        return {
          ...batchRes,
          providerId: batchRes?.providerId || provider.id,
          providerKind: batchRes?.providerKind || provider.kind,
          providerName: batchRes?.providerName || providerDisplayName(provider),
        }
      } catch (err) {
        if (isAbortError(err) || opts.providerId) throw err
        logger?.warn?.(`dsh-assistant: 批量精修路线 ${provider.id} 失败，尝试回退其他路线: ${err?.message ?? err}`)
      }
    }

    // 回退逐条执行
    const results = []
    for (const item of list) {
      try {
        const res = await refine({ ...opts, ...item, preferBatch: false })
        results.push({
          itemId: item.itemId ?? item.taskUuid ?? item.sourceId ?? '',
          sourceId: item.sourceId ?? '',
          ok: true,
          result: res,
          providerId: res?.providerId ?? null,
          providerKind: res?.providerKind ?? null,
        })
      } catch (err) {
        if (isAbortError(err)) throw err
        results.push({
          itemId: item.itemId ?? item.taskUuid ?? item.sourceId ?? '',
          sourceId: item.sourceId ?? '',
          ok: false,
          error: err?.message ?? String(err),
          code: err?.code ?? 'REFINE_FAILED',
        })
      }
    }
    return {
      ok: results.some((r) => r.ok),
      mode: 'sequential_fallback',
      results,
    }
  }

  async function extractVoiceprint(opts = {}) {
    return executeWithFallback('voiceprint_embed', 'extractVoiceprint', opts)
  }

  async function transcribe(opts = {}) {
    return executeWithFallback('batch_transcribe', 'transcribe', opts)
  }

  async function openStream(opts = {}) {
    return executeWithFallback('stream_asr', 'openStream', opts)
  }

  async function probeHealth({ providerId = '', force = true } = {}) {
    const targetId = canonicalProviderRef(providerId)
    if (targetId && targetId !== 'auto') {
      const p = providers.get(targetId)
      if (p) {
        const res = await p.probeHealth({ force })
        return { ...res, providerId: p.id, kind: p.kind, name: providerDisplayName(p) }
      }
      const group = [...providers.values()].filter((item) => item.kind === targetId)
      if (group.length) {
        const entries = await Promise.all(group.map(async (item) => {
          try {
            const r = await item.probeHealth({ force })
            return [item.id, { ...r, providerId: item.id, kind: item.kind, name: providerDisplayName(item) }]
          } catch (err) {
            return [item.id, { ok: false, providerId: item.id, kind: item.kind, name: providerDisplayName(item), error: err?.message ?? String(err) }]
          }
        }))
        const byProvider = Object.fromEntries(entries)
        const anyOk = entries.some(([, v]) => Boolean(v?.ok))
        return { ok: anyOk, providerId: targetId, providers: byProvider }
      }
      return { ok: false, reason: 'provider_not_found', providerId: targetId }
    }
    const entries = await Promise.all([...providers.values()].map(async (p) => {
      if (!p.isConfigured()) {
        return [p.id, { ok: false, configured: false, reason: 'not_configured', providerId: p.id, kind: p.kind, name: providerDisplayName(p) }]
      }
      try {
        const r = await p.probeHealth({ force })
        return [p.id, { ...r, providerId: p.id, kind: p.kind, name: providerDisplayName(p) }]
      } catch (err) {
        return [p.id, { ok: false, providerId: p.id, kind: p.kind, name: providerDisplayName(p), error: err?.message ?? String(err) }]
      }
    }))
    const byProvider = Object.fromEntries(entries)
    const anyOk = entries.some(([, v]) => Boolean(v?.ok))
    return { ok: anyOk, providers: byProvider }
  }

  function status() {
    const cfg = getConfig()
    const providerSummaries = [...providers.values()].map((p) => {
      const st = p.status?.() ?? {}
      return {
        id: p.id,
        name: providerDisplayName(p),
        kind: p.kind,
        latencyClass: p.latencyClass,
        description: p.description,
        capabilities: [...p.capabilities],
        configured: Boolean(p.isConfigured()),
        available: Boolean(p.isAvailable()),
        availableByCapability: Object.fromEntries(
          p.capabilities.map((cap) => [cap, Boolean(p.isAvailable(cap))]),
        ),
        status: st,
      }
    })
    return {
      mode: cfg.mode,
      legacyMode: cfg.legacyMode,
      localOnly: cfg.localOnly,
      remoteServiceLabel: cfg.remoteServiceLabel,
      routes: {
        stream_asr: [...cfg.routes.stream_asr],
        batch_transcribe: [...cfg.routes.batch_transcribe],
        deep_refine: [...cfg.routes.deep_refine],
        voiceprint_embed: [...cfg.routes.voiceprint_embed],
      },
      computeMesh: {
        enabled: cfg.computeMesh.enabled,
        preferForBatchRefine: cfg.computeMesh.preferForBatchRefine,
        preferForVoiceprintMigration: cfg.computeMesh.preferForVoiceprintMigration,
        workerMode: cfg.computeMesh.workerMode,
        requirements: cfg.computeMesh.requirements,
      },
      activeByCapability: {
        stream_asr: activeProviderFor('stream_asr'),
        batch_transcribe: activeProviderFor('batch_transcribe'),
        deep_refine: activeProviderFor('deep_refine'),
        voiceprint_embed: activeProviderFor('voiceprint_embed'),
      },
      providers: providerSummaries,
    }
  }

  async function stop() {
    await Promise.allSettled([...providers.values()].map((p) => p.stop?.()))
  }

  return {
    registerProvider,
    unregisterProvider,
    getProvider,
    listProviders,
    resolveChain,
    isConfiguredFor,
    hasCapability,
    activeProviderFor,
    openStream,
    transcribe,
    refine,
    refineBatch,
    extractVoiceprint,
    probeHealth,
    status,
    stop,
  }
}
