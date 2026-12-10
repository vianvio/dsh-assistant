/**
 * dsh-session-adapter —— DSH 工作区会话通道策略（Adapter + Strategy）。
 *
 * 内聚会话通道的切块边界、杂音预压缩、硬隔离与抽取能力画像（默认不从代码会话抽人物），
 * 供 workbench-capture 与 Stage 1 消化统一读取，消除核心管线中的通道硬编码。
 */

import { defineSourceAdapter } from './source-adapter.js'

export function createDshSessionAdapter(settings = {}) {
  return defineSourceAdapter({
    id: 'dsh-session',
    sourceKind: 'session',
    context: 'work_session',
    boundaryPolicy: {
      idleMinutes: Math.max(1, Number(settings.sessionIdleMinutes ?? 15)),
      maxDeltaChars: Math.max(2_000, Number(settings.sessionMaxDeltaChars ?? 15_000)),
      historyDays: Math.max(1, Number(settings.historyDays ?? 7)),
      pollIntervalMinutes: Math.max(5, Number(settings.syncPolicies?.sessions?.intervalMinutes ?? 30)),
      preCondenseNoise: true,
    },
    authorityPolicy: {
      userMessage: { authority: 'user_direct', actor: 'user_direct', signalKind: 'fact_assertion' },
      assistantMessage: { authority: 'assistant_statement', actor: 'ai_generated', signalKind: 'progress_signal' },
      toolRecord: { authority: 'external_system', actor: 'system_record', signalKind: 'fact_assertion' },
    },
    extractionProfile: {
      episodeKind: 'work_session',
      extractPeople: Boolean(settings.extractPeopleFromSessions),
      immediateSynthesis: false,
      allowProgressSignals: true,
    },
  })
}
