/**
 * workbench-host —— 工作台 v2.0 宿主生命周期装配。
 */

import { join, dirname } from 'node:path'
import { createMemoryStore } from './workbench-memory-store.js'
import { createTelemetry } from './workbench-telemetry.js'
import { createCapture } from './workbench-capture.js'
import { createLocalAsrRunner } from './workbench-local-asr.js'
import { DEFAULT_A1_CONFIG_PATH } from './workbench-audio-a1.js'
import { createEpisodeDigester } from './workbench-episode-digest.js'
import { createSynthesis } from './workbench-synthesis.js'
import { createWorkbenchCore } from './workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT, WORKBENCH_ASSETS } from './workbench-endpoint.js'
import { registerWorkbenchTools } from './workbench-tools.js'
import { readService } from './dsh-context.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
  ensureHiddenAssistantDir,
  resolveAnalysisWorkspaceDir,
  resolveAssistantWorkspaceDir,
  resolveRoutineWorkspaceDir,
  resolveWorkbenchDataPath,
} from './workbench-path-utils.js'

export function workbenchDataPath(env = process.env) {
  return resolveWorkbenchDataPath(env)
}

export function mountWorkbench(ctx, logger = console, options = {}) {
  const filePath = options.filePath ?? workbenchDataPath()
  const archiveDir = join(dirname(filePath), 'recordings')
  const worktreeBaseDir = options.worktreeBaseDir ?? join(dirname(filePath), 'worktrees')
  const defaultAssistantWorkspace = options.assistantWorkspaceDir
    ?? (options.filePath ? join(dirname(filePath), HIDDEN_ASSISTANT_DIR_NAME) : resolveAssistantWorkspaceDir())
  const analysisWorkspaceDir = options.analysisWorkspaceDir
    ?? (options.filePath ? join(dirname(filePath), HIDDEN_ANALYSIS_DIR_NAME) : resolveAnalysisWorkspaceDir())
  const routineWorkspaceDir = options.routineWorkspaceDir
    ?? (options.filePath ? join(dirname(filePath), HIDDEN_ROUTINE_DIR_NAME) : resolveRoutineWorkspaceDir())
  const assistantDirHealth = ensureHiddenAssistantDir(defaultAssistantWorkspace, { logger })
  if (analysisWorkspaceDir) {
    ensureHiddenAssistantDir(analysisWorkspaceDir, { logger })
  }
  if (routineWorkspaceDir) {
    ensureHiddenAssistantDir(routineWorkspaceDir, { logger })
  }
  let active
  let activeStore
  let lastPetSyncSig = ''
  let lastPetSyncWriteAt = 0
  let stopped = false
  const effects = []
  const retirements = new Set()
  const report = (msg, err) => logger?.error?.(`dsh-assistant: ${msg}: ${err?.message ?? String(err)}`)

  const attach = (scope) => {
    let retired = false
    let localCore, store, disposeTools
    const ready = (async () => {
      try {
        store = createMemoryStore({ filePath, logger })
        if (retired || stopped) { store.close(); return }
        const telemetry = createTelemetry({
          ctx: scope,
          store,
          logger,
          transport: options.transport,
          sessionTransport: options.sessionTransport,
          analysisWorkspaceDir,
        })
        const synthesis = createSynthesis({
          store,
          telemetry,
          logger,
          onSynthesized: () => localCore?.notify?.(),
        })
        const digester = createEpisodeDigester({
          store,
          telemetry,
          logger,
          onDigested: (res) => {
            localCore?.notify?.()
            if (res.usefulDeltaCount > 0) {
              // 会议录音/语音备忘变动立即触发单次 L3 综合（20-30s 及时可见）；普通会话受 UI 可见性与冷却门控！
              const isAudioEpisode = ['meeting', 'voice_memo'].includes(res.episodeKind)
              synthesis.markAttentionDirty({
                immediate: isAudioEpisode,
                triggerKind: isAudioEpisode ? 'recording_ready' : 'session_settled',
              })
              localCore?.dailyTodo?.syncDeterministic?.({ reason: 'episode_digested' })
              localCore?.dailyTodo?.notifySignal?.(isAudioEpisode ? 'audio_digested' : 'session_digested')
            }
          },
        })
        const remoteAsrSecretPath = options.remoteAsrSecretPath !== undefined
          ? options.remoteAsrSecretPath
          : (options.filePath ? join(dirname(filePath), 'ear-remote.json') : '')
        const localAsr = createLocalAsrRunner({
          ctx: scope,
          store,
          remoteSecretPath: remoteAsrSecretPath,
          remoteIgnoreEnv: options.filePath ? true : false,
          ...(options.dispatchClient ? { dispatchClient: options.dispatchClient } : {}),
          ...(options.meshWorkerScriptPath ? { meshWorkerScriptPath: options.meshWorkerScriptPath } : {}),
          logger,
        })
        const defaultA1ConfigPath = options.defaultA1ConfigPath !== undefined
          ? options.defaultA1ConfigPath
          : (options.filePath ? '' : DEFAULT_A1_CONFIG_PATH)
        const enableNativeMacAudio = options.enableNativeMacAudio !== undefined
          ? Boolean(options.enableNativeMacAudio)
          : !options.filePath
        const capture = createCapture({
          ctx: scope,
          store,
          localAsr,
          archiveDir,
          defaultA1ConfigPath,
          a1HelperPath: options.a1HelperPath,
          macAudioHelperPath: options.macAudioHelperPath,
          enableNativeMacAudio,
          defaultAssistantWorkspace,
          analysisWorkspaceDir,
          routineWorkspaceDir,
          worktreeBaseDir,
          logger,
          onCaptured: (ev) => {
            localCore?.notify?.(ev)
            if (ev?.kind === 'audio_oral_todo') {
              localCore?.dailyTodo?.notifySignal?.('oral_todo')
            }
          },
          onEpisodeEnqueued: () => digester.kick(),
        })
        localCore = createWorkbenchCore({
          ctx: scope,
          store,
          telemetry,
          capture,
          digester,
          synthesis,
          archiveDir,
          remoteAsrSecretPath,
          topologyPath: options.topologyPath ?? '',
          cloudSyncLocalMockRoot: options.cloudSyncLocalMockRoot ?? '',
          rcloneBin: options.rcloneBin,
          cloudSyncExecFile: options.cloudSyncExecFile ?? null,
          worktreeBaseDir,
          onPetNotice: options.onPetNotice ?? null,
          onPetNoticeClear: options.onPetNoticeClear ?? null,
          onAssistantSessionsChanged: options.onAssistantSessionsChanged ?? null,
          defaultAssistantWorkspace,
          analysisWorkspaceDir,
          routineWorkspaceDir,
          assistantDirHealth,
          logger,
        })
        disposeTools = registerWorkbenchTools(scope, localCore)
        active = localCore
        activeStore = store
        localCore.start()
        logger?.info?.('dsh-assistant: 工作台 v2.0（nova-ddd）已就绪')
      } catch (error) {
        disposeTools?.()
        if (localCore) await localCore.stop().catch((c) => report('工作台初始化清理失败', c))
        store?.close()
        if (active === localCore) active = undefined
        if (activeStore === store) activeStore = undefined
        report('工作台初始化失败', error)
      }
    })()

    const retire = () => {
      if (retired) return
      retired = true
      if (active === localCore) active = undefined
      if (activeStore === store) activeStore = undefined
      const job = ready.then(async () => {
        disposeTools?.()
        if (localCore) await localCore.stop()
        store?.close()
      }).catch((e) => report('工作台关闭失败', e)).finally(() => retirements.delete(job))
      retirements.add(job)
    }
    scope.effect?.(() => retire, 'dsh-assistant: 工作台数据与后台任务')
    return retire
  }

  const routes = (scope) => {
    const server = readService(scope, 'webServer')
    if (!server?.register) return
    const handler = createWorkbenchHandler(() => active, { archiveDir, logger })
    const disposers = [
      server.register({ kind: 'prefix', path: WORKBENCH_ENDPOINT, handler }),
      server.register({ kind: 'prefix', path: WORKBENCH_ASSETS.replace(/\/$/, ''), handler }),
    ]
    const dispose = () => { for (const end of disposers) end() }
    scope.effect?.(() => dispose, 'dsh-assistant: 工作台端点')
    return dispose
  }

  try {
    if (typeof ctx.inject === 'function') {
      effects.push(ctx.inject(['webServer'], routes))
      effects.push(ctx.inject(['sessionController', 'sessionQuery', 'tools', 'llm'], attach))
    } else {
      const routeDispose = routes(ctx)
      if (routeDispose) effects.push(routeDispose)
      if (readService(ctx, 'sessionController') && readService(ctx, 'sessionQuery')) {
        effects.push(attach(ctx))
      }
    }
  } catch (error) { report('工作台挂载失败', error) }

  return {
    get core() { return active },
    recordPetRemoteSync(status) {
      if (!activeStore?.setMeta || !status || typeof status !== 'object') return false
      try {
        const sig = JSON.stringify({
          count: status.count,
          focusState: status.focusState,
          taskIds: status.taskIds,
          meta: status.meta ?? null,
        })
        const now = Date.now()
        if (sig === lastPetSyncSig && now - lastPetSyncWriteAt < 60_000) return false
        lastPetSyncSig = sig
        lastPetSyncWriteAt = now
        activeStore.setMeta('pet_remote_sync_status', status)
        return true
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 写入跨端同步状态失败: ${err?.message ?? String(err)}`)
        return false
      }
    },
    async stop() {
      if (stopped) return
      stopped = true
      for (const dispose of effects.reverse()) { if (typeof dispose === 'function') dispose() }
      await Promise.allSettled([...retirements])
    },
  }
}
