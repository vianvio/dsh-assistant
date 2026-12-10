/**
 * source-adapter —— L0 异构接入层统一契约与正交证据元数据归一化。
 *
 * 将输入证据拆解为三个正交维度（取代原先一锅烩的五级静态标签）：
 *  1. actor（发言主体）：user_calibration | user_direct | participant | system_record | ai_generated
 *  2. context（通道语境）：workbench_input | work_session | meeting | external_doc
 *  3. signalKind（信号性质）：fact_assertion | progress_signal | directive
 *
 * 规则消歧：ai_generated 仅能产出 progress_signal（参考推进提示），
 * 永远不能单独产出 verified 事实断言或他人承诺。
 */

export const EVIDENCE_ACTORS = Object.freeze([
  'user_calibration',
  'user_direct',
  'participant',
  'system_record',
  'ai_generated',
])

export const EVIDENCE_CONTEXTS = Object.freeze([
  'workbench_input',
  'work_session',
  'meeting',
  'external_doc',
])

export const EVIDENCE_SIGNAL_KINDS = Object.freeze([
  'fact_assertion',
  'progress_signal',
  'directive',
])

export function authorityToActor(authority) {
  if (authority === 'user_calibration') return 'user_calibration'
  if (authority === 'user_direct') return 'user_direct'
  if (authority === 'meeting_participant') return 'participant'
  if (authority === 'external_system') return 'system_record'
  if (authority === 'assistant_statement') return 'ai_generated'
  return 'system_record'
}

export function sourceKindToContext(sourceKind, authority) {
  if (authority === 'user_calibration' || sourceKind === 'workbench_input' || sourceKind === 'calibration') {
    return 'workbench_input'
  }
  if (sourceKind === 'recording' || authority === 'meeting_participant') return 'meeting'
  if (sourceKind === 'session') return 'work_session'
  return 'external_doc'
}

export function inferSignalKind({ authority, actor, eventType, claimKind } = {}) {
  const resolvedActor = actor ?? authorityToActor(authority)
  if (claimKind && ['directive', 'rule', 'background', 'stance'].includes(claimKind)) return 'directive'
  if (eventType === 'user_directive' || eventType === 'user_calibration') return 'directive'
  if (resolvedActor === 'ai_generated') return 'progress_signal'
  return 'fact_assertion'
}

export function normalizeOrthogonalMeta({ authority, sourceKind, eventType, claimKind, actor, context, signalKind } = {}) {
  const resolvedActor = EVIDENCE_ACTORS.includes(actor) ? actor : authorityToActor(authority)
  const resolvedContext = EVIDENCE_CONTEXTS.includes(context) ? context : sourceKindToContext(sourceKind, authority)
  const resolvedSignal = EVIDENCE_SIGNAL_KINDS.includes(signalKind)
    ? signalKind
    : inferSignalKind({ authority, actor: resolvedActor, eventType, claimKind })
  return {
    actor: resolvedActor,
    context: resolvedContext,
    signalKind: resolvedSignal,
  }
}

/** 构造统一 L0 SourceAdapter 描述对象，消除核心引擎中的通道特判。 */
export function defineSourceAdapter({
  id,
  sourceKind,
  context,
  boundaryPolicy = {},
  authorityPolicy = {},
  extractionProfile = {},
  ingest = null,
}) {
  return Object.freeze({
    id,
    sourceKind,
    context,
    boundaryPolicy: Object.freeze({ ...boundaryPolicy }),
    authorityPolicy: Object.freeze({ ...authorityPolicy }),
    extractionProfile: Object.freeze({ ...extractionProfile }),
    ingest,
  })
}
