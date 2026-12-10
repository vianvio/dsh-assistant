/**
 * workbench-user-input-adapter —— 统一的工作台用户输入源适配器（0 LLM 确定性编译）。
 *
 * 设计定位（输入源 → 记忆建模 → 判断输出）：
 *  - 用户在工作台中的看法、长期规则/背景设定、单条断言核实/否定、多源冲突裁决、
 *    实体改名/合并、关系边调整、以及确认应用的 Agent 提案卡，全部属于高权威输入源；
 *  - 本适配器将它们统一：
 *      1) 写入 L1 不可变情景账本（sourceId='workbench:input', actor='user_calibration', context='workbench_input'）；
 *      2) 确定性编译为标准 MemoryPatch (BatchPlan)，0 LLM 调用直接经唯一写入口 store.applyPlan() 落 L2；
 *  - 纯 L3 展示/排序偏好（pin / snooze / dismiss_sunk）不经本适配器污染 L2，直接落 L3 view_preferences。
 */

import { defineSourceAdapter } from './source-adapter.js'
import { isExcluded, sha256Hex, stableStringify } from '../workbench-memory-rules.js'

export const WORKBENCH_INPUT_SOURCE_ID = 'workbench:input'

export function createWorkbenchUserInputAdapter({ store, logger = console } = {}) {
  if (!store) throw new Error('createWorkbenchUserInputAdapter 需要 store')

  const descriptor = defineSourceAdapter({
    id: 'workbench-user-input',
    sourceKind: 'workbench_input',
    context: 'workbench_input',
    boundaryPolicy: { atomicPerAction: true },
    authorityPolicy: {
      calibration: { authority: 'user_calibration', actor: 'user_calibration', signalKind: 'directive' },
      factVerdict: { authority: 'user_calibration', actor: 'user_calibration', signalKind: 'fact_assertion' },
    },
    extractionProfile: {
      deterministic: true,
      llmCalls: 0,
      immediateSynthesis: false,
    },
  })

  function ensureInputSource() {
    if (!store.getSource(WORKBENCH_INPUT_SOURCE_ID)) {
      store.putSource({
        id: WORKBENCH_INPUT_SOURCE_ID,
        kind: 'workbench_input',
        title: '工作台用户输入与校准',
        version: 1,
        status: 'ready',
      })
    }
    return WORKBENCH_INPUT_SOURCE_ID
  }

  function recordInputEvent(text, { operationId, intent, targetType, targetId, signalKind = 'fact_assertion' } = {}) {
    const sourceId = ensureInputSource()
    const cleanText = String(text ?? '').trim() || `工作台校准(${intent ?? 'update'})`
    const eventId = `ev:wbin:${sha256Hex(operationId ?? '', intent ?? '', targetType ?? '', targetId ?? '', cleanText).slice(0, 16)}`
    store.appendEpisodicEvents({
      events: [{
        eventId,
        sourceId,
        sourceVersion: 1,
        eventType: intent === 'directive' ? 'user_directive' : 'user_calibration',
        role: 'user',
        authority: 'user_calibration',
        actor: 'user_calibration',
        context: 'workbench_input',
        signalKind,
        content: cleanText,
        locator: { operationId, intent, targetType, targetId },
      }],
    })
    return { eventId, quote: cleanText }
  }

  /**
   * 将结构化用户意图确定性编译为 MemoryPatch 并经唯一写入口 applyPlan() 提交 L2。
   */
  function commitPatch({
    operationId,
    intent,
    targetType,
    targetId,
    auditText,
    signalKind = 'fact_assertion',
    buildPlan,
    payloadForHash,
    meta = {},
  }) {
    const payloadHash = sha256Hex('wbin', intent, targetType ?? '', targetId ?? '', stableStringify(payloadForHash ?? {}))
    const prior = operationId ? store.checkOperationIdempotency(operationId, payloadHash) : null
    if (prior) {
      return { replayed: true, prior, receipt: prior.receipt, revision: store.revision() }
    }

    const { eventId, quote } = recordInputEvent(auditText, { operationId, intent, targetType, targetId, signalKind })
    const plan = buildPlan({ eventId, quote })
    const applied = store.applyPlan({
      actorAuthority: 'user_calibration',
      allowUserOnlyRelations: true,
      plan,
    })
    if (!applied.ok) {
      logger?.warn?.(`dsh-assistant: 工作台用户输入提交 L2 被拒（${intent}）: ${JSON.stringify(applied.violations)}`)
      const err = new Error(applied.violations?.[0]?.message || '工作台输入校验未通过')
      err.code = applied.violations?.[0]?.code || 'WORKBENCH_INPUT_REJECTED'
      err.status = err.code === 'VERSION_CONFLICT' ? 409 : err.code === 'NOT_FOUND' ? 404 : 400
      err.details = { violations: applied.violations }
      throw err
    }

    const receipt = operationId ? store.recordOperationReceipt({
      operationId,
      kind: intent,
      targetType: targetType ?? 'memory',
      targetId: targetId ?? applied.batchId,
      beforeVersion: applied.beforeVersion ?? 0,
      afterVersion: applied.afterVersion ?? 1,
      before: applied.beforeSnapshot ?? {},
      after: applied.afterSnapshot ?? {},
      patch: payloadForHash ?? {},
      payloadHash,
      requestId: meta.requestId ?? null,
      callId: meta.callId ?? null,
    }) : null

    return {
      replayed: false,
      eventId,
      applied,
      receipt,
      revision: store.revision(),
    }
  }

  /** 1) 写入/更新用户设定（统一原规则/背景/看法，支持全局、项目、事情、人物作用域及有效期）。 */
  function submitDirective({
    operationId,
    subjectKind = 'global',
    subjectId = 'global',
    domainId = null,
    attribute = 'user_directive',
    claimKind = 'directive',
    value,
    condition = null,
    conditionText = null,
    scopeLevel = 'subject',
    validFrom = null,
    validTo = null,
    polarity = 'support',
    meta = {},
  }) {
    const valStr = typeof value === 'string' ? value : JSON.stringify(value)
    const res = commitPatch({
      operationId,
      intent: claimKind,
      targetType: 'claim',
      targetId: `${subjectKind}:${subjectId}:${attribute}`,
      auditText: valStr,
      signalKind: 'directive',
      payloadForHash: { subjectKind, subjectId, domainId, attribute, claimKind, value, condition, validFrom, validTo, polarity },
      meta,
      buildPlan: ({ eventId, quote }) => ({
        claims: [{
          subjectKind,
          subjectId,
          domainId,
          attribute,
          claimKind,
          value,
          condition,
          conditionText,
          scopeLevel,
          validFrom,
          validTo,
          evidence: [{ eventId, quote, polarity }],
        }],
      }),
    })
    const attrClaims = store.listClaims({ subjectKind, subjectId }).filter((c) => c.attribute === attribute)
    const latest = attrClaims.find((c) => !isExcluded(c.status)) ?? attrClaims[0] ?? null
    return { claim: latest, receipt: res.receipt, revision: res.revision, replayed: res.replayed, decisions: res.applied?.decisions ?? [] }
  }

  /** 2) 核实或否定单条断言（PendingVerify / Conflicted 闭环操作）。 */
  function submitClaimVerdict({ operationId, claimId, verdict, note = '', meta = {} }) {
    if (!['verify', 'negate'].includes(verdict)) {
      throw Object.assign(new Error('verdict 必须为 verify 或 negate'), { code: 'INVALID_ARGUMENT', status: 400 })
    }
    const existing = store.getClaim(claimId)
    if (!existing) throw Object.assign(new Error('断言不存在'), { code: 'NOT_FOUND', status: 404 })
    const summaryText = note.trim()
      || `${verdict === 'verify' ? '用户确认' : '用户否定'}断言 ${existing.attribute}=${typeof existing.value === 'string' ? existing.value : JSON.stringify(existing.value)}`
    const res = commitPatch({
      operationId,
      intent: verdict === 'verify' ? 'verify_claim' : 'negate_claim',
      targetType: 'claim',
      targetId: claimId,
      auditText: summaryText,
      signalKind: 'fact_assertion',
      payloadForHash: { claimId, verdict, note },
      meta,
      buildPlan: ({ eventId, quote }) => ({
        claimVerdicts: [{
          claimId,
          verdict,
          note: note.trim(),
          evidence: [{ eventId, quote, polarity: verdict === 'negate' ? 'negate' : 'support' }],
        }],
      }),
    })
    return { claim: store.getClaim(claimId), receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  /** 3) 更新实体（Matter / Domain / Person）—— 经 applyPlan() 落 L2，不再旁路直写。 */
  function submitEntityUpdate({ operationId, targetKind, targetId, expectedVersion, patch, meta = {} }) {
    const auditText = `更新${targetKind}(${targetId}): ${JSON.stringify(patch)}`
    const res = commitPatch({
      operationId,
      intent: `update_${targetKind}`,
      targetType: targetKind,
      targetId,
      auditText,
      signalKind: 'fact_assertion',
      payloadForHash: { targetKind, targetId, patch },
      meta,
      buildPlan: ({ eventId, quote }) => ({
        entityUpdates: [{
          targetKind,
          targetId,
          expectedVersion,
          patch,
          evidence: [{ eventId, quote, polarity: 'support' }],
        }],
      }),
    })
    const entity = targetKind === 'matter' ? store.getMatter(targetId)
      : targetKind === 'domain' ? store.getDomain(targetId)
      : store.getPerson(targetId)
    return { entity, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  /** 4) 合并实体（Matter / Domain）—— 经 applyPlan() 原子落 L2。 */
  function submitEntityMerge({ operationId, targetKind, targetId, sourceIds, meta = {} }) {
    const cleanSources = [...new Set((sourceIds ?? []).map((id) => String(id).trim()).filter((id) => id && id !== targetId))]
    const auditText = `合并${targetKind}(${cleanSources.join(',')}) -> ${targetId}`
    const res = commitPatch({
      operationId,
      intent: `merge_${targetKind}s`,
      targetType: targetKind,
      targetId,
      auditText,
      signalKind: 'fact_assertion',
      payloadForHash: { targetKind, targetId, sourceIds: cleanSources.sort() },
      meta,
      buildPlan: ({ eventId, quote }) => ({
        entityMerges: [{
          targetKind,
          targetId,
          sourceIds: cleanSources,
          evidence: [{ eventId, quote, polarity: 'support' }],
        }],
      }),
    })
    const entity = targetKind === 'matter' ? store.getMatter(targetId) : store.getDomain(targetId)
    return { entity, mergedIds: cleanSources, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  /** 5) 增改或移除关系边（经 applyPlan() 落 L2）。 */
  function submitRelationChange({ operationId, action = 'upsert', relation, relationId, meta = {} }) {
    if (action === 'remove') {
      const auditText = `归档关系边 ${relationId}`
      const res = commitPatch({
        operationId,
        intent: 'remove_relation',
        targetType: 'relation',
        targetId: relationId,
        auditText,
        signalKind: 'fact_assertion',
        payloadForHash: { action, relationId },
        meta,
        buildPlan: ({ eventId, quote }) => ({
          relationRemovals: [{ relationId, evidence: [{ eventId, quote, polarity: 'negate' }] }],
        }),
      })
      return { removedId: relationId, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
    }
    const auditText = `建立关系 ${relation.fromKind}:${relation.fromId} -[${relation.relationKind}]-> ${relation.toKind}:${relation.toId}`
    const res = commitPatch({
      operationId,
      intent: 'upsert_relation',
      targetType: 'relation',
      targetId: `${relation.fromId}:${relation.relationKind}:${relation.toId}`,
      auditText,
      signalKind: 'fact_assertion',
      payloadForHash: { action, relation },
      meta,
      buildPlan: ({ eventId, quote }) => ({
        relations: [{
          ...relation,
          evidence: [{ eventId, quote, polarity: 'support' }],
        }],
      }),
    })
    return { applied: res.applied, receipt: res.receipt, revision: res.revision, replayed: res.replayed }
  }

  return {
    descriptor,
    recordInputEvent,
    commitPatch,
    submitDirective,
    submitClaimVerdict,
    submitEntityUpdate,
    submitEntityMerge,
    submitRelationChange,
  }
}
