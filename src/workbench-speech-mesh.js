/**
 * workbench-speech-mesh —— 基于星河启智个人算力网（`sciverseDispatch`）的通用听觉批处理路线（ComputeMeshSpeechProvider）。
 *
 * 定位与原则：
 *  1. 100% 通用能力插件层：零个人服务器硬编码、零明文凭据传输、零常驻守护进程强耦合。
 *  2. 复用星河启智宿主提供的 `ctx.get('sciverseDispatch')` 个人算力网能力：
 *     - 节点发现与硬件匹配：`listPool()` 实时筛选满足 GPU/显存/OS/标签约束的在线算力单元；
 *     - 音频分窗与压缩：自动压缩为 32kbps Opus 并按窗口切分，严格遵守算力网单文件（≤12MB < 16MB）与作业总输入（≤96MB < 128MB）安全红线；
 *     - 并行派发与回收：单条超长录音按窗口并行派发、多条历史录音打包单作业并行批处理；
 *     - 0-LLM 安全守门：所有回收产物强制经由本机 `sanitizeRefineEnvelope()` 清洗、编辑距离防幻觉与剥离远端权威字段，并在 `finally` 彻底清理本机临时目录。
 */

import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readService } from './dsh-context.js'
import {
  DEFAULT_COMPRESS_THRESHOLD_BYTES,
  DEFAULT_REFINE_WINDOW_SEC,
  DEFAULT_SPEECH_EMBEDDING_ENGINE,
  mergeWindowedRefineEnvelopes,
  probeAudioDurationSec,
  sanitizeRefineEnvelope,
  transcodeAudioWindowToOpus,
} from './workbench-remote-asr.js'
import { defineSpeechProvider, resolveSpeechRoutingConfig } from './workbench-speech-router.js'

export const DEFAULT_MESH_WORKER_SCRIPT = fileURLToPath(new URL('../scripts/mesh-speech-worker.py', import.meta.url))
export const MAX_MESH_BLOB_BYTES = 12 * 1024 * 1024 // 留足余量低于 DISPATCH_LIMITS.MAX_BLOB_BYTES (16 MB)
export const MAX_MESH_JOB_INPUT_BYTES = 96 * 1024 * 1024 // 留足余量低于 DISPATCH_LIMITS.MAX_JOB_INPUT_BYTES (128 MB)
export const POOL_CACHE_TTL_MS = 15_000

function runExecFileAsync(file, args, { timeoutMs = 120_000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      signal: signal ?? undefined,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || error).trim()
        reject(new Error(detail || `${file} 执行失败`))
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    child?.unref?.()
  })
}

function normalizePoolNodes(raw) {
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw?.nodes)) return raw.nodes
  return []
}

function extractNodeGpuStats(node) {
  const gpus = Array.isArray(node?.resources?.gpus) ? node.resources.gpus : []
  let maxTotalMb = 0
  let maxFreeMb = 0
  let hasFreeReported = false
  for (const g of gpus) {
    const total = Number(g?.memoryTotalMb ?? 0)
    const free = Number(g?.memoryFreeMb)
    if (Number.isFinite(total) && total > maxTotalMb) maxTotalMb = total
    if (Number.isFinite(free) && free >= 0) {
      hasFreeReported = true
      if (free > maxFreeMb) maxFreeMb = free
    }
  }
  const tags = Array.isArray(node?.tags)
    ? node.tags.map((t) => String(t).toLowerCase())
    : (Array.isArray(node?.resources?.tags) ? node.resources.tags.map((t) => String(t).toLowerCase()) : [])
  const hasGpu = gpus.length > 0 || tags.includes('gpu') || tags.includes('cuda') || tags.includes('mps')
  return {
    gpus: gpus.map((g) => ({
      name: String(g?.name ?? 'GPU'),
      vendor: String(g?.vendor ?? ''),
      memoryTotalMb: Number(g?.memoryTotalMb ?? 0) || 0,
      memoryFreeMb: Number.isFinite(Number(g?.memoryFreeMb)) ? Number(g.memoryFreeMb) : null,
      utilPct: Number.isFinite(Number(g?.utilPct)) ? Number(g.utilPct) : null,
    })),
    hasGpu,
    maxTotalMb,
    maxFreeMb: hasFreeReported ? maxFreeMb : maxTotalMb,
    tags,
  }
}

/**
 * 评估算力池中的节点是否满足听觉批处理路由约束。
 */
export function evaluateMeshNodeEligibility(node, requirements = {}) {
  const id = String(node?.id ?? '').trim()
  const name = String(node?.name ?? id)
  const online = Boolean(node?.online) && String(node?.status ?? '').toUpperCase() !== 'OFFLINE'
  const computeReady = node?.computeReady !== false && online
  const gpu = extractNodeGpuStats(node)

  const reasons = []
  if (!online) reasons.push('offline')
  else if (!computeReady) reasons.push('not_compute_ready')

  const excludes = new Set((requirements.excludeMachineIds ?? []).map((x) => String(x).trim()).filter(Boolean))
  if (excludes.has(id)) reasons.push('excluded')

  if (requirements.os) {
    const wantOs = String(requirements.os).trim().toLowerCase()
    const nodeOs = String(node?.os ?? '').trim().toLowerCase()
    if (nodeOs && nodeOs !== wantOs) reasons.push(`os_mismatch:${nodeOs}`)
  }

  if (Array.isArray(requirements.tags) && requirements.tags.length) {
    const tagSet = new Set(gpu.tags)
    for (const t of requirements.tags) {
      if (!tagSet.has(String(t).trim().toLowerCase())) {
        reasons.push(`missing_tag:${t}`)
      }
    }
  }

  if (requirements.requireGpu) {
    if (!gpu.hasGpu) {
      reasons.push('no_gpu')
    } else if (Number(requirements.minGpuMemoryMb) > 0 && gpu.maxFreeMb > 0 && gpu.maxFreeMb < Number(requirements.minGpuMemoryMb)) {
      reasons.push(`gpu_mem_low:${gpu.maxFreeMb}MB<${requirements.minGpuMemoryMb}MB`)
    }
  }

  const preferred = Boolean(requirements.preferredMachineId && String(requirements.preferredMachineId).trim() === id)
  const eligible = reasons.length === 0

  return {
    id,
    name,
    type: String(node?.type ?? ''),
    os: String(node?.os ?? ''),
    arch: String(node?.arch ?? ''),
    status: String(node?.status ?? ''),
    online,
    isCurrent: Boolean(node?.isCurrent),
    computeReady,
    parallelLimit: Number(node?.parallelLimit ?? node?.resources?.maxDispatchTasks ?? 1) || 1,
    resourceSummary: String(node?.resourceSummary ?? ''),
    gpus: gpu.gpus,
    hasGpu: gpu.hasGpu,
    maxGpuMemoryMb: gpu.maxTotalMb,
    freeGpuMemoryMb: gpu.maxFreeMb,
    tags: gpu.tags,
    preferred,
    eligible,
    ineligibleReasons: reasons,
  }
}

function normalizeDispatchMachineId(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw
  const s = String(raw ?? '').trim()
  if (!s) return null
  if (/^\d+$/.test(s)) {
    const n = Number(s)
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  return s
}

export function buildDispatchRequirements(cfgReq = {}) {
  const out = {}
  if (cfgReq.requireGpu) out.requireGpu = true
  if (Number(cfgReq.minGpuMemoryMb) > 0) out.minGpuMemoryMb = Math.round(Number(cfgReq.minGpuMemoryMb))
  if (cfgReq.os) out.os = String(cfgReq.os).trim()
  if (Array.isArray(cfgReq.tags) && cfgReq.tags.length) out.tags = [...cfgReq.tags]
  if (cfgReq.preferredMachineId) {
    const pref = normalizeDispatchMachineId(cfgReq.preferredMachineId)
    if (pref !== null) out.preferredMachineId = pref
  }
  if (Array.isArray(cfgReq.excludeMachineIds) && cfgReq.excludeMachineIds.length) {
    const cleaned = cfgReq.excludeMachineIds
      .map(normalizeDispatchMachineId)
      .filter((v) => v !== null)
    if (cleaned.length) out.excludeMachineIds = cleaned
  }
  return out
}

function safeFileToken(raw, fallback = 'item') {
  const s = String(raw ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[_.-]+|[_.-]+$/g, '').slice(0, 32)
  return s || fallback
}

export function createComputeMeshSpeechClient({
  ctx = null,
  dispatchClient = null,
  store = null,
  getConfig = null,
  workerScriptPath = DEFAULT_MESH_WORKER_SCRIPT,
  ffmpegBin = 'ffmpeg',
  ffprobeBin = 'ffprobe',
  execFileImpl = runExecFileAsync,
  compressThresholdBytes = DEFAULT_COMPRESS_THRESHOLD_BYTES,
  maxBlobBytes = MAX_MESH_BLOB_BYTES,
  maxJobInputBytes = MAX_MESH_JOB_INPUT_BYTES,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const state = {
    lastPoolCheckAt: null,
    lastPoolCheckMs: 0,
    lastPool: null,
    lastError: null,
    lastErrorCode: null,
    lastJobId: null,
    lastJobAt: null,
    lastJobStatus: null,
    activeJobs: 0,
    completedJobs: 0,
    failedJobs: 0,
  }

  function resolveDispatch() {
    if (dispatchClient) return dispatchClient
    return readService(ctx, 'sciverseDispatch') ?? null
  }

  function isHostSupported() {
    const d = resolveDispatch()
    return Boolean(
      d
      && typeof d.listPool === 'function'
      && typeof d.createJob === 'function'
      && typeof d.waitForJob === 'function'
      && typeof d.collectArtifacts === 'function',
    )
  }

  function currentMeshConfig() {
    if (typeof getConfig === 'function') {
      const res = getConfig()
      return res?.computeMesh ? res.computeMesh : res
    }
    return resolveSpeechRoutingConfig(store?.settings?.() ?? {}).computeMesh
  }

  function isConfigured() {
    const cfg = currentMeshConfig()
    return Boolean(cfg?.enabled && isHostSupported())
  }

  function isAvailable() {
    if (!isConfigured()) return false
    if (state.lastPool && state.lastPool.checkedAt) {
      return state.lastPool.eligibleNodes.length > 0
    }
    // 未探活前先认为已配置的宿主算力网可用，待首次探测/派发时确认
    return true
  }

  async function listPool({ force = false, includeOffline = true, signal = null } = {}) {
    const cfg = currentMeshConfig()
    if (!isHostSupported()) {
      const summary = {
        hostSupported: false,
        ok: false,
        reason: 'host_dispatch_unavailable',
        checkedAt: new Date(now()).toISOString(),
        totalNodes: 0,
        onlineNodes: 0,
        readyNodes: 0,
        eligibleNodes: [],
        allNodes: [],
      }
      state.lastPool = summary
      state.lastPoolCheckAt = summary.checkedAt
      state.lastPoolCheckMs = now()
      return summary
    }

    if (!force && state.lastPool && (now() - state.lastPoolCheckMs) < POOL_CACHE_TTL_MS) {
      return state.lastPool
    }

    try {
      const dispatch = resolveDispatch()
      const raw = await dispatch.listPool({ includeOffline, signal })
      const nodes = normalizePoolNodes(raw)
      const evaluated = nodes.map((n) => evaluateMeshNodeEligibility(n, cfg.requirements))
      const eligibleNodes = evaluated
        .filter((n) => n.eligible)
        .sort((a, b) => Number(b.preferred) - Number(a.preferred) || b.freeGpuMemoryMb - a.freeGpuMemoryMb || b.parallelLimit - a.parallelLimit)

      const summary = {
        hostSupported: true,
        ok: eligibleNodes.length > 0,
        reason: eligibleNodes.length > 0 ? 'ready' : 'no_eligible_node',
        checkedAt: new Date(now()).toISOString(),
        totalNodes: evaluated.length,
        onlineNodes: evaluated.filter((n) => n.online).length,
        readyNodes: evaluated.filter((n) => n.computeReady).length,
        eligibleNodes,
        allNodes: evaluated,
      }
      state.lastPool = summary
      state.lastPoolCheckAt = summary.checkedAt
      state.lastPoolCheckMs = now()
      if (eligibleNodes.length > 0) {
        state.lastError = null
        state.lastErrorCode = null
      }
      return summary
    } catch (err) {
      const msg = err?.message ?? String(err)
      state.lastError = msg
      state.lastErrorCode = err?.code ?? 'MESH_POOL_ERROR'
      const summary = {
        hostSupported: true,
        ok: false,
        reason: 'pool_query_failed',
        error: msg,
        checkedAt: new Date(now()).toISOString(),
        totalNodes: 0,
        onlineNodes: 0,
        readyNodes: 0,
        eligibleNodes: [],
        allNodes: [],
      }
      state.lastPool = summary
      state.lastPoolCheckAt = summary.checkedAt
      state.lastPoolCheckMs = now()
      return summary
    }
  }

  async function probeHealth({ force = true, signal = null } = {}) {
    const cfg = currentMeshConfig()
    if (!isHostSupported()) {
      return { ok: false, enabled: Boolean(cfg.enabled), hostSupported: false, reason: 'host_dispatch_unavailable' }
    }
    const pool = await listPool({ force, includeOffline: true, signal })
    return {
      ok: Boolean(cfg.enabled && pool.eligibleNodes.length > 0),
      enabled: Boolean(cfg.enabled),
      hostSupported: true,
      reason: !cfg.enabled ? 'disabled' : pool.reason,
      eligibleNodeCount: pool.eligibleNodes.length,
      onlineNodeCount: pool.onlineNodes,
      totalNodeCount: pool.totalNodes,
      topNode: pool.eligibleNodes[0] ?? null,
      pool,
    }
  }

  /**
   * 将单个音频准备为满足算力网单文件上限（≤12MB）的 1 个或多个分窗文件，写入 `stageDir/input/`。
   */
  async function stageAudioWindows(audioPath, { stageDir, itemPrefix, windowSec, signal }) {
    if (!audioPath || !existsSync(audioPath)) {
      const err = new Error(`音频文件不存在: ${audioPath || '(empty)'}`)
      err.code = 'AUDIO_MISSING'
      throw err
    }
    const fileSize = (await stat(audioPath)).size
    if (!fileSize) {
      const err = new Error(`音频文件为空: ${audioPath}`)
      err.code = 'AUDIO_MISSING'
      throw err
    }

    const inputDir = join(stageDir, 'input')
    await mkdir(inputDir, { recursive: true })
    const ext = extname(audioPath).toLowerCase() || '.wav'
    const isWav = ext === '.wav'
    const effWindowSec = Math.max(120, Number(windowSec) || DEFAULT_REFINE_WINDOW_SEC)

    let durSec = null
    if (fileSize >= compressThresholdBytes || fileSize > maxBlobBytes) {
      durSec = await probeAudioDurationSec(audioPath, { execImpl: execFileImpl, ffprobeBin, signal, logger })
      if (!durSec && isWav && fileSize > 44) {
        durSec = (fileSize - 44) / 32_000
      }
    }

    // 多窗切分：超长录音（> 1.05 * windowSec）或超过单文件上限
    if ((durSec && durSec > effWindowSec * 1.05) || fileSize > maxBlobBytes) {
      const effectiveDur = durSec && durSec > 0 ? durSec : Math.max(effWindowSec + 60, fileSize / 16_000)
      const windowTotal = Math.max(1, Math.ceil(effectiveDur / effWindowSec))
      const windows = []
      for (let idx = 0; idx < windowTotal; idx += 1) {
        const startSec = idx * effWindowSec
        const spanSec = Math.min(effWindowSec, Math.max(1, effectiveDur - startSec))
        const relPath = `input/${itemPrefix}_w${idx}.ogg`
        const outPath = join(stageDir, relPath)
        const bytes = await transcodeAudioWindowToOpus({
          audioPath,
          outPath,
          startSec,
          durationSec: spanSec,
          bitrateKbps: 32,
          execImpl: execFileImpl,
          ffmpegBin,
          signal,
        })
        if (!bytes || bytes.length < 32) continue
        if (bytes.length > maxBlobBytes) {
          const err = new Error(`分窗音频压缩后仍超过算力网单文件上限 (${bytes.length} > ${maxBlobBytes})`)
          err.code = 'MESH_AUDIO_TOO_LARGE'
          throw err
        }
        windows.push({
          windowIndex: idx,
          windowTotal,
          offsetMs: Math.round(startSec * 1000),
          audioRelPath: relPath,
          bytes: bytes.length,
        })
      }
      if (windows.length) return windows
    }

    // 单文件大音频优先压 32kbps Opus（极大节省跨机传输耗时）；ffmpeg 不可用时且文件 <= maxBlobBytes 则原样复制
    if (fileSize >= compressThresholdBytes) {
      const relPath = `input/${itemPrefix}_w0.ogg`
      const outPath = join(stageDir, relPath)
      try {
        const bytes = await transcodeAudioWindowToOpus({
          audioPath,
          outPath,
          bitrateKbps: 32,
          execImpl: execFileImpl,
          ffmpegBin,
          signal,
        })
        if (bytes && bytes.length >= 32 && bytes.length <= maxBlobBytes) {
          return [{
            windowIndex: 0,
            windowTotal: 1,
            offsetMs: 0,
            audioRelPath: relPath,
            bytes: bytes.length,
          }]
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 算力网音频 Opus 压缩降级原文件传输（${basename(audioPath)}）: ${err?.message ?? err}`)
      }
    }

    if (fileSize > maxBlobBytes) {
      const err = new Error(`音频文件过大 (${Math.round(fileSize / 1024 / 1024)}MB) 且本机 ffmpeg 压缩失败，超出算力网 16MB 单文件上限`)
      err.code = 'MESH_AUDIO_TOO_LARGE'
      throw err
    }

    const relPath = `input/${itemPrefix}_w0${ext}`
    await copyFile(audioPath, join(stageDir, relPath))
    return [{
      windowIndex: 0,
      windowTotal: 1,
      offsetMs: 0,
      audioRelPath: relPath,
      bytes: fileSize,
    }]
  }

  async function ensureWorkerStaged(stageDir) {
    if (!existsSync(workerScriptPath)) {
      const err = new Error(`缺少算力网听觉执行脚本: ${workerScriptPath}`)
      err.code = 'MESH_WORKER_SCRIPT_MISSING'
      throw err
    }
    const relPath = 'worker/mesh-speech-worker.py'
    await mkdir(join(stageDir, 'worker'), { recursive: true })
    await copyFile(workerScriptPath, join(stageDir, relPath))
    return relPath
  }

  function assertHostReady(cfg) {
    if (!isHostSupported()) {
      const err = new Error('当前宿主环境未提供个人算力网调度服务（sciverseDispatch）')
      err.code = 'MESH_HOST_UNAVAILABLE'
      throw err
    }
    if (!cfg.enabled) {
      const err = new Error('个人算力网听觉批处理路线尚未启用')
      err.code = 'MESH_SPEECH_DISABLED'
      throw err
    }
  }

  async function runMeshJob({ title, stageDir, inputPaths, tasks, timeoutMs, signal }) {
    const dispatch = resolveDispatch()
    const artifactDir = await mkdtemp(join(tmpdir(), 'dsh-mesh-speech-out-'))
    state.activeJobs += 1
    try {
      const created = await dispatch.createJob({
        title,
        projectType: 'LOCAL',
        policy: { failFast: false },
        tasks,
      }, {
        localInputDir: stageDir,
        inputPaths,
        signal,
      })
      const jobId = String(created?.id ?? '').trim()
      if (!jobId) {
        const err = new Error('个人算力网 createJob 未返回有效 jobId')
        err.code = 'MESH_JOB_CREATE_FAILED'
        throw err
      }
      state.lastJobId = jobId
      state.lastJobAt = new Date(now()).toISOString()

      const finalJob = await dispatch.waitForJob(jobId, { timeoutMs, signal })
      state.lastJobStatus = String(finalJob?.status ?? 'unknown')
      if (finalJob?.timedOutWaiting) {
        const err = new Error(`个人算力网听觉作业等待超时 (${jobId})`)
        err.code = 'MESH_JOB_TIMEOUT'
        throw err
      }

      const collected = await dispatch.collectArtifacts(jobId, { outDir: artifactDir, signal })
      const filesByTask = new Map()
      for (const f of (collected?.files ?? [])) {
        const tid = String(f.taskId ?? '')
        if (!filesByTask.has(tid)) filesByTask.set(tid, [])
        filesByTask.get(tid).push(f)
      }

      const taskMap = new Map()
      for (const t of (finalJob?.tasks ?? [])) {
        taskMap.set(String(t.id ?? ''), t)
      }

      const parsedByTask = new Map()
      for (const taskSpec of tasks) {
        const taskRow = taskMap.get(taskSpec.id)
        const files = filesByTask.get(taskSpec.id) ?? []
        const resultFile = files.find((f) => f.relPath === 'out/result.json' || f.relPath.endsWith('/result.json'))
        const assignedMachineName = String(
          resultFile?.assignedMachineName
          || taskRow?.assignedMachineName
          || taskRow?.assignedMachineId
          || '',
        ).trim() || null
        if (resultFile && existsSync(resultFile.localPath)) {
          try {
            const rawJson = JSON.parse(await readFile(resultFile.localPath, 'utf8'))
            parsedByTask.set(taskSpec.id, {
              ok: true,
              data: rawJson,
              assignedMachineName,
              taskStatus: taskRow?.status ?? 'completed',
            })
            continue
          } catch (parseErr) {
            parsedByTask.set(taskSpec.id, {
              ok: false,
              error: `算力网产物 JSON 解析失败: ${parseErr?.message ?? parseErr}`,
              code: 'MESH_ARTIFACT_INVALID',
              assignedMachineName,
            })
            continue
          }
        }
        const errText = String(
          taskRow?.error
          || taskRow?.result?.stderr
          || taskRow?.result?.outputPreview
          || taskRow?.outputPreview
          || `算力任务 ${taskSpec.id} 未产出结果文件 (${taskRow?.status ?? 'unknown'})`,
        ).trim()
        parsedByTask.set(taskSpec.id, {
          ok: false,
          error: errText.slice(0, 600),
          code: 'MESH_TASK_FAILED',
          assignedMachineName,
          taskStatus: taskRow?.status ?? 'failed',
        })
      }

      const anySuccess = [...parsedByTask.values()].some((x) => x.ok)
      if (anySuccess) {
        state.completedJobs += 1
        state.lastError = null
        state.lastErrorCode = null
      } else {
        state.failedJobs += 1
        const firstErr = [...parsedByTask.values()].find((x) => !x.ok)
        state.lastError = firstErr?.error ?? '算力网作业全部子任务失败'
        state.lastErrorCode = firstErr?.code ?? 'MESH_JOB_FAILED'
      }

      return { jobId, job: finalJob, parsedByTask }
    } catch (err) {
      state.failedJobs += 1
      state.lastError = err?.message ?? String(err)
      state.lastErrorCode = err?.code ?? 'MESH_JOB_FAILED'
      throw err
    } finally {
      state.activeJobs = Math.max(0, state.activeJobs - 1)
      await rm(artifactDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * 单条录音经个人算力网执行高精度精修（超长录音自动多窗并行派发 + 跨窗 192d 说话人归并 + 0-LLM 防幻觉守门）。
   */
  async function refineAudio({
    audioPath = null,
    sourceId = '',
    language = 'zh',
    hotwords = [],
    domainEntities = [],
    asrMode = null,
    enableEnhance = null,
    enableSeparate = null,
    enableAlign = null,
    enableRefineLlm = null,
    signal = null,
    timeoutMs = null,
    onProgress = null,
  } = {}) {
    const cfg = currentMeshConfig()
    assertHostReady(cfg)

    const pool = await listPool({ force: false, includeOffline: true, signal })
    if (!pool.eligibleNodes.length) {
      const err = new Error('个人算力网当前无满足听觉精修约束的在线算力节点')
      err.code = 'MESH_NO_ELIGIBLE_NODE'
      throw err
    }

    const stageDir = await mkdtemp(join(tmpdir(), 'dsh-mesh-speech-stage-'))
    try {
      const workerRel = await ensureWorkerStaged(stageDir)
      const itemPrefix = safeFileToken(sourceId || basename(audioPath || 'audio'), 'rec')
      const windows = await stageAudioWindows(audioPath, {
        stageDir,
        itemPrefix,
        windowSec: cfg.windowSec,
        signal,
      })

      const inputPaths = [workerRel]
      const tasks = []
      const requirements = buildDispatchRequirements(cfg.requirements)
      const jobTimeoutMs = Math.max(10_000, Number(timeoutMs ?? cfg.timeoutMs) || 600_000)

      for (const win of windows) {
        const taskId = `win_${win.windowIndex}`
        const manifestRel = `input/manifest_${taskId}.json`
        const manifest = {
          task: 'deep_refine',
          sourceId: windows.length > 1 ? `${sourceId || itemPrefix}#w${win.windowIndex + 1}/${windows.length}` : String(sourceId || itemPrefix),
          audioRelPath: win.audioRelPath,
          outputRelPath: 'out/result.json',
          language: String(language || 'zh'),
          hotwords: Array.isArray(hotwords) ? hotwords.slice(0, 128) : [],
          domainEntities: Array.isArray(domainEntities) ? domainEntities.slice(0, 200) : [],
          asrMode: asrMode || cfg.asrMode,
          enableEnhance: enableEnhance ?? cfg.enableEnhance,
          enableSeparate: enableSeparate ?? cfg.enableSeparate,
          enableAlign: enableAlign ?? cfg.enableAlign,
          enableRefineLlm: enableRefineLlm ?? cfg.enableRefineLlm,
          workerMode: cfg.workerMode,
          ...(cfg.workerEndpointUrl ? { workerEndpointUrl: cfg.workerEndpointUrl } : {}),
          ...(cfg.workerEnvFile ? { workerEnvFile: cfg.workerEnvFile } : {}),
          ...(cfg.workerCommand ? { workerCommand: cfg.workerCommand } : {}),
          timeoutMs: jobTimeoutMs,
        }
        await writeFile(join(stageDir, manifestRel), JSON.stringify(manifest, null, 2), 'utf8')
        inputPaths.push(win.audioRelPath, manifestRel)
        tasks.push({
          id: taskId,
          kind: 'exec',
          title: `听觉精修 ${sourceId || itemPrefix} (${win.windowIndex + 1}/${windows.length})`,
          payload: {
            command: `python3 ${workerRel} --manifest ${manifestRel} --output out/result.json`,
            outputPaths: ['out/result.json'],
            timeoutMs: jobTimeoutMs,
          },
          requirements,
        })
      }

      onProgress?.({ stage: 'mesh_dispatched', windows: windows.length, sourceId })
      const { jobId, parsedByTask } = await runMeshJob({
        title: `小助理听觉精修 · ${sourceId || basename(audioPath)}`,
        stageDir,
        inputPaths,
        tasks,
        timeoutMs: jobTimeoutMs,
        signal,
      })

      const windowResults = []
      const assignedMachines = new Set()
      for (const win of windows) {
        const taskId = `win_${win.windowIndex}`
        const res = parsedByTask.get(taskId)
        if (!res?.ok) {
          const err = new Error(res?.error || `个人算力网分窗精修失败 (${taskId})`)
          err.code = res?.code || 'MESH_TASK_FAILED'
          throw err
        }
        if (res.assignedMachineName) assignedMachines.add(res.assignedMachineName)
        const sanitized = sanitizeRefineEnvelope(res.data)
        windowResults.push({ offsetMs: win.offsetMs, envelope: sanitized })
      }

      const merged = mergeWindowedRefineEnvelopes(windowResults, { sourceId: String(sourceId || '') })
      return {
        ...merged,
        routeKind: 'compute_mesh',
        providerId: 'compute_mesh',
        meshJobId: jobId,
        assignedMachines: [...assignedMachines],
        windowCount: windows.length,
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * 多条录音打包为个人算力网并行批处理作业（自动遵守单作业 96MB 输入与并发上限分批，支持部分成功隔离）。
   */
  async function refineBatch(items = [], {
    language = 'zh',
    hotwords = [],
    domainEntities = [],
    asrMode = null,
    signal = null,
    timeoutMs = null,
    onItemCompleted = null,
  } = {}) {
    const cfg = currentMeshConfig()
    assertHostReady(cfg)
    const list = Array.isArray(items) ? items : []
    if (!list.length) return { ok: true, mode: 'compute_mesh_batch', jobs: [], results: [] }

    const pool = await listPool({ force: false, includeOffline: true, signal })
    if (!pool.eligibleNodes.length) {
      const err = new Error('个人算力网当前无满足批量精修约束的在线算力节点')
      err.code = 'MESH_NO_ELIGIBLE_NODE'
      throw err
    }

    const requirements = buildDispatchRequirements(cfg.requirements)
    const jobTimeoutMs = Math.max(10_000, Number(timeoutMs ?? cfg.timeoutMs) || 600_000)
    const maxTasks = Math.max(1, cfg.maxTasksPerJob || 8)
    const allResults = []
    const jobIds = []

    let cursor = 0
    while (cursor < list.length) {
      if (signal?.aborted) {
        const err = new Error('个人算力网批量精修已取消')
        err.code = 'ABORT_ERR'
        throw err
      }
      const stageDir = await mkdtemp(join(tmpdir(), 'dsh-mesh-batch-stage-'))
      try {
        const workerRel = await ensureWorkerStaged(stageDir)
        const inputPaths = [workerRel]
        const tasks = []
        const batchEntries = []
        let batchBytes = 0

        while (cursor < list.length && tasks.length < maxTasks) {
          const item = list[cursor]
          const itemId = String(item.itemId ?? item.taskUuid ?? item.sourceId ?? `item_${cursor}`)
          const sourceId = String(item.sourceId ?? itemId)
          const itemPrefix = `i${cursor}_${safeFileToken(itemId, 'rec')}`

          let windows
          try {
            windows = await stageAudioWindows(item.audioPath, {
              stageDir,
              itemPrefix,
              windowSec: cfg.windowSec,
              signal,
            })
          } catch (stageErr) {
            allResults.push({
              itemId,
              sourceId,
              ok: false,
              error: stageErr?.message ?? String(stageErr),
              code: stageErr?.code ?? 'STAGE_FAILED',
            })
            cursor += 1
            continue
          }

          const itemBytes = windows.reduce((sum, w) => sum + (w.bytes || 0), 0)
          // 若当前批次非空且加入该条目会超过总输入/任务上限，留给下一作业批
          if (batchEntries.length > 0 && (batchBytes + itemBytes > maxJobInputBytes || tasks.length + windows.length > maxTasks)) {
            break
          }

          const itemTasks = []
          for (const win of windows) {
            const taskId = `b${cursor}_w${win.windowIndex}`
            const manifestRel = `input/manifest_${taskId}.json`
            const manifest = {
              task: 'deep_refine',
              sourceId: windows.length > 1 ? `${sourceId}#w${win.windowIndex + 1}/${windows.length}` : sourceId,
              audioRelPath: win.audioRelPath,
              outputRelPath: 'out/result.json',
              language: String(item.language || language || 'zh'),
              hotwords: Array.isArray(item.hotwords ?? hotwords) ? (item.hotwords ?? hotwords).slice(0, 128) : [],
              domainEntities: Array.isArray(item.domainEntities ?? domainEntities) ? (item.domainEntities ?? domainEntities).slice(0, 200) : [],
              asrMode: item.asrMode || asrMode || cfg.asrMode,
              enableEnhance: item.enableEnhance ?? cfg.enableEnhance,
              enableSeparate: item.enableSeparate ?? cfg.enableSeparate,
              enableAlign: item.enableAlign ?? cfg.enableAlign,
              enableRefineLlm: item.enableRefineLlm ?? cfg.enableRefineLlm,
              workerMode: cfg.workerMode,
              ...(cfg.workerEndpointUrl ? { workerEndpointUrl: cfg.workerEndpointUrl } : {}),
              ...(cfg.workerEnvFile ? { workerEnvFile: cfg.workerEnvFile } : {}),
              ...(cfg.workerCommand ? { workerCommand: cfg.workerCommand } : {}),
              timeoutMs: jobTimeoutMs,
            }
            await writeFile(join(stageDir, manifestRel), JSON.stringify(manifest, null, 2), 'utf8')
            inputPaths.push(win.audioRelPath, manifestRel)
            tasks.push({
              id: taskId,
              kind: 'exec',
              title: `批量精修 ${sourceId} (${win.windowIndex + 1}/${windows.length})`,
              payload: {
                command: `python3 ${workerRel} --manifest ${manifestRel} --output out/result.json`,
                outputPaths: ['out/result.json'],
                timeoutMs: jobTimeoutMs,
              },
              requirements,
            })
            itemTasks.push({ taskId, offsetMs: win.offsetMs })
          }

          batchBytes += itemBytes
          batchEntries.push({ item, itemId, sourceId, itemTasks })
          cursor += 1
        }

        if (!tasks.length) continue

        const { jobId, parsedByTask } = await runMeshJob({
          title: `小助理批量听觉精修（${batchEntries.length} 场 / ${tasks.length} 分片）`,
          stageDir,
          inputPaths,
          tasks,
          timeoutMs: jobTimeoutMs,
          signal,
        })
        jobIds.push(jobId)

        for (const entry of batchEntries) {
          const winResults = []
          const machines = new Set()
          let itemErr = null
          for (const t of entry.itemTasks) {
            const r = parsedByTask.get(t.taskId)
            if (!r?.ok) {
              itemErr = r ?? { error: `分片 ${t.taskId} 失败`, code: 'MESH_TASK_FAILED' }
              break
            }
            if (r.assignedMachineName) machines.add(r.assignedMachineName)
            winResults.push({ offsetMs: t.offsetMs, envelope: sanitizeRefineEnvelope(r.data) })
          }
          if (itemErr) {
            const failRec = {
              itemId: entry.itemId,
              sourceId: entry.sourceId,
              ok: false,
              error: itemErr.error,
              code: itemErr.code || 'MESH_TASK_FAILED',
              meshJobId: jobId,
            }
            allResults.push(failRec)
            await onItemCompleted?.(failRec)
          } else {
            const merged = mergeWindowedRefineEnvelopes(winResults, { sourceId: entry.sourceId })
            const okRec = {
              itemId: entry.itemId,
              sourceId: entry.sourceId,
              ok: true,
              meshJobId: jobId,
              assignedMachines: [...machines],
              result: {
                ...merged,
                routeKind: 'compute_mesh',
                providerId: 'compute_mesh',
                meshJobId: jobId,
                assignedMachines: [...machines],
                windowCount: winResults.length,
              },
            }
            allResults.push(okRec)
            await onItemCompleted?.(okRec)
          }
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {})
      }
    }

    return {
      ok: allResults.some((r) => r.ok),
      mode: 'compute_mesh_batch',
      routeKind: 'compute_mesh',
      providerId: 'compute_mesh',
      jobs: jobIds,
      results: allResults,
    }
  }

  /**
   * 经个人算力网提取说话人声纹特征向量。
   */
  async function extractVoiceprint({
    audioPath = null,
    audioBuffer = null,
    filename = 'sample.wav',
    signal = null,
    timeoutMs = 120_000,
  } = {}) {
    const cfg = currentMeshConfig()
    assertHostReady(cfg)

    const pool = await listPool({ force: false, includeOffline: true, signal })
    if (!pool.eligibleNodes.length) {
      const err = new Error('个人算力网当前无满足声纹提取约束的在线算力节点')
      err.code = 'MESH_NO_ELIGIBLE_NODE'
      throw err
    }

    const stageDir = await mkdtemp(join(tmpdir(), 'dsh-mesh-vp-stage-'))
    try {
      const workerRel = await ensureWorkerStaged(stageDir)
      await mkdir(join(stageDir, 'input'), { recursive: true })
      const safeName = safeFileToken(filename || (audioPath ? basename(audioPath) : 'sample'), 'sample')
      const ext = extname(filename || audioPath || '.wav') || '.wav'
      const audioRel = `input/${safeName}${safeName.endsWith(ext) ? '' : ext}`
      if (Buffer.isBuffer(audioBuffer) && audioBuffer.length) {
        await writeFile(join(stageDir, audioRel), audioBuffer)
      } else if (audioPath && existsSync(audioPath)) {
        await copyFile(audioPath, join(stageDir, audioRel))
      } else {
        const err = new Error('算力网声纹提取需要有效的 audioPath 或 audioBuffer')
        err.code = 'AUDIO_MISSING'
        throw err
      }

      const manifestRel = 'input/manifest_vp.json'
      const manifest = {
        task: 'voiceprint_embed',
        audioRelPath: audioRel,
        outputRelPath: 'out/result.json',
        workerMode: cfg.workerMode,
        ...(cfg.workerEndpointUrl ? { workerEndpointUrl: cfg.workerEndpointUrl } : {}),
        ...(cfg.workerEnvFile ? { workerEnvFile: cfg.workerEnvFile } : {}),
        ...(cfg.workerCommand ? { workerCommand: cfg.workerCommand } : {}),
        timeoutMs: Math.max(15_000, Number(timeoutMs) || 120_000),
      }
      await writeFile(join(stageDir, manifestRel), JSON.stringify(manifest, null, 2), 'utf8')

      const requirements = buildDispatchRequirements(cfg.requirements)
      const { jobId, parsedByTask } = await runMeshJob({
        title: `小助理声纹提取 · ${basename(audioPath || filename)}`,
        stageDir,
        inputPaths: [workerRel, audioRel, manifestRel],
        tasks: [{
          id: 'vp_embed',
          kind: 'exec',
          title: '提取声纹特征向量',
          payload: {
            command: `python3 ${workerRel} --manifest ${manifestRel} --output out/result.json`,
            outputPaths: ['out/result.json'],
            timeoutMs: manifest.timeoutMs,
          },
          requirements,
        }],
        timeoutMs: manifest.timeoutMs,
        signal,
      })

      const res = parsedByTask.get('vp_embed')
      if (!res?.ok) {
        const err = new Error(res?.error || '算力网声纹提取失败')
        err.code = res?.code || 'MESH_VOICEPRINT_FAILED'
        throw err
      }
      const vec = Array.isArray(res.data?.embedding)
        ? res.data.embedding.map((v) => Number(v)).filter((v) => Number.isFinite(v))
        : []
      if (vec.length < 64) {
        const err = new Error(`算力网返回声纹向量维度无效 (${vec.length})`)
        err.code = 'MESH_VOICEPRINT_INVALID'
        throw err
      }
      return {
        ok: true,
        embedding: vec,
        embeddingDim: vec.length,
        embeddingEngine: String(res.data?.embeddingEngine || DEFAULT_SPEECH_EMBEDDING_ENGINE),
        routeKind: 'compute_mesh',
        providerId: 'compute_mesh',
        meshJobId: jobId,
        assignedMachineName: res.assignedMachineName,
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  function status() {
    const cfg = currentMeshConfig()
    return {
      hostSupported: isHostSupported(),
      enabled: Boolean(cfg.enabled),
      available: isAvailable(),
      workerMode: cfg.workerMode,
      workerEndpointUrl: cfg.workerEndpointUrl || null,
      hasWorkerEnvFile: Boolean(cfg.workerEnvFile),
      hasWorkerCommand: Boolean(cfg.workerCommand),
      preferForBatchRefine: Boolean(cfg.preferForBatchRefine),
      preferForVoiceprintMigration: Boolean(cfg.preferForVoiceprintMigration),
      requirements: cfg.requirements,
      activeJobs: state.activeJobs,
      completedJobs: state.completedJobs,
      failedJobs: state.failedJobs,
      lastJobId: state.lastJobId,
      lastJobAt: state.lastJobAt,
      lastJobStatus: state.lastJobStatus,
      lastError: state.lastError,
      lastErrorCode: state.lastErrorCode,
      lastPoolCheckAt: state.lastPoolCheckAt,
      pool: state.lastPool
        ? {
            ok: state.lastPool.ok,
            reason: state.lastPool.reason,
            totalNodes: state.lastPool.totalNodes,
            onlineNodes: state.lastPool.onlineNodes,
            readyNodes: state.lastPool.readyNodes,
            eligibleNodeCount: state.lastPool.eligibleNodes.length,
            eligibleNodes: state.lastPool.eligibleNodes.map((n) => ({
              id: n.id,
              name: n.name,
              os: n.os,
              freeGpuMemoryMb: n.freeGpuMemoryMb,
              maxGpuMemoryMb: n.maxGpuMemoryMb,
              preferred: n.preferred,
              resourceSummary: n.resourceSummary,
            })),
          }
        : null,
    }
  }

  function asSpeechProvider() {
    return defineSpeechProvider({
      id: 'compute_mesh',
      name: () => '个人算力网批处理',
      kind: 'compute_mesh',
      capabilities: ['deep_refine', 'voiceprint_embed', 'batch_transcribe'],
      latencyClass: 'batch',
      description: '复用星河启智个人算力网（sciverseDispatch）按需调度任意匹配 GPU/计算节点执行离线精修、并行批量回刷与声纹提取。',
      isConfigured,
      isAvailable,
      status,
      probeHealth,
      refine: refineAudio,
      refineBatch,
      transcribe: refineAudio,
      extractVoiceprint,
    })
  }

  return {
    isHostSupported,
    isConfigured,
    isAvailable,
    currentConfig: currentMeshConfig,
    listPool,
    probeHealth,
    refineAudio,
    refineBatch,
    extractVoiceprint,
    status,
    asSpeechProvider,
  }
}
