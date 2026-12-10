/**
 * workbench-memory-rules —— L1/L2/L3 确定性领域规则引擎（零 I/O、零模型调用）。
 *
 * 针对个人助理工作台的确定性领域建模纪律：
 *  1. 五级证据权威：user_calibration > user_direct > meeting_participant > external_system > assistant_statement；
 *     assistant_statement 永远不能单独将 Claim 升格为 verified 或进入「已知事实」。
 *  2. 严格逐字引文：verifyQuote 不做任何归一化，quote 必须是 L1 content 的连续子串。
 *  3. 身份与状态解耦：identity_attrs 禁止包含状态/阶段/批次/时刻字段。
 *  4. 五分支值更新：extend / idempotent / corroborate / cover / contest；异源异值并存不裁决。
 *  5. 排除口径单一所有权：EXCLUDED_STATUSES / isExcluded 全仓唯一。
 *  6. 条件必须可排除：非恒真条件校验 + 判不了按排除处理（宁可少收，不外推）。
 *  7. 按事件边界切 32KB 窗 + 会话入模前确定性预压缩（保持保留段逐字连续，verifyQuote 恒成立）。
 *  8. L3 出处白名单净化：sanitizeCitations 拦截模型编造的 ID。
 */

import { createHash } from 'node:crypto'

// ---------------------------------------------------------------- 错误

export class MemoryRuleError extends Error {
  constructor(code, message, hint) {
    super(message)
    this.name = 'MemoryRuleError'
    this.code = code
    if (hint) this.hint = hint
  }
}

// ---------------------------------------------------------------- 常量与枚举（唯一所有者）

export const AUTHORITIES = Object.freeze([
  'user_calibration',
  'user_direct',
  'meeting_participant',
  'external_system',
  'assistant_statement',
])

export const AUTHORITY_RANK = Object.freeze({
  user_calibration: 5,
  user_direct: 4,
  meeting_participant: 3,
  external_system: 2,
  assistant_statement: 1,
})

export const CLAIM_STATUSES = Object.freeze([
  'unverified',
  'verified',
  'contested',
  'negated',
  'expired',
  'superseded',
])

/** 全仓唯一排除状态名单：整理侧提示词、L3 综合、详情投影、主会话工具共用。 */
export const EXCLUDED_STATUSES = Object.freeze([
  'negated',
  'contested',
  'expired',
  'superseded',
])

const EXCLUDED_SET = new Set(EXCLUDED_STATUSES)

export const CLAIM_STATUS_REASON = Object.freeze({
  unverified: '有单源依据，尚未独立复核',
  verified: '已独立复核或经用户确认',
  contested: '多源分歧并存，待核对裁决',
  negated: '已被反例或用户否定',
  expired: '适用条件或有效期已过',
  superseded: '已被同源修订或更高权威取代（版本链）',
})

export const CLAIM_KINDS = Object.freeze([
  'fact',
  'commitment',
  'decision',
  'risk',
  'question',
  'directive',
  'stance',
  'rule',
  'background',
])

export const DIRECTIVE_CLAIM_KINDS = Object.freeze(['directive', 'rule', 'background', 'stance'])
const DIRECTIVE_KIND_SET = new Set(DIRECTIVE_CLAIM_KINDS)

export function isDirectiveClaimKind(kind) {
  return DIRECTIVE_KIND_SET.has(kind)
}

/**
 * 面向用户的 4 态核验状态机（每个非确认态必带闭环动作）：
 *  - confirmed：已确认（用户校准或 >=2 独立非 AI 源互证）
 *  - pending_verify：待核实（单源记录或仅 AI 提炼）
 *  - conflicted：存在分歧（多源异值并存）
 *  - historical：历史归档（superseded / negated / expired）
 */
export function verificationStateOf(claim) {
  const status = typeof claim === 'string' ? claim : claim?.status
  if (status === 'verified') return { state: 'confirmed', label: '已确认', tone: 'verified', needsAction: false }
  if (status === 'contested') return { state: 'conflicted', label: '存在分歧', tone: 'contested', needsAction: true }
  if (status === 'superseded' || status === 'negated' || status === 'expired') {
    return { state: 'historical', label: '历史归档', tone: 'excluded', needsAction: false }
  }
  return { state: 'pending_verify', label: '待核实', tone: 'unverified', needsAction: true }
}

export const MATTER_STATUSES = Object.freeze([
  'active',
  'waiting',
  'snoozed',
  'resolved',
  'archived',
])

export const OWNER_KINDS = Object.freeze([
  'domain',
  'matter',
  'person',
  'claim',
  'relation',
])

export const RELATION_KINDS = Object.freeze([
  'depends_on',
  'blocks',
  'part_of',
  'participates',
  'responsible_for',
  'same_as',
  'not_same_as',
  'owner_relation',
  'causal_outcome',
])

export const STRUCTURAL_RELATION_KINDS = new Set([
  'part_of',
  'participates',
  'responsible_for',
  'same_as',
  'not_same_as',
  'owner_relation',
])

export const USER_ONLY_RELATION_KINDS = new Set(['same_as', 'not_same_as', 'owner_relation'])

export const SUBJECT_KINDS = Object.freeze(['matter', 'person', 'domain', 'global'])

/** 禁止进入 identity_attrs 的瞬态字段（状态/阶段/批次/时刻不是身份键）。 */
export const FORBIDDEN_IDENTITY_KEYS = new Set([
  'status', 'state', 'phase', 'stage', 'batch', 'seq', 'source_seq', 'sourceSeq',
  'time', 'timestamp', 'occurred_at', 'occurredAt', 'observed_at', 'observedAt',
  'updated_at', 'updatedAt', 'created_at', 'createdAt', 'recorded_at', 'recordedAt',
])

export const DEFAULT_WINDOW_BUDGET_BYTES = 64_000
export const DEFAULT_MAX_NEW_MATTERS_PER_EPISODE = 4
export const DEFAULT_ACTIVE_MATTERS_SOFT_CAP = 40
export const DEFAULT_ACTIVE_MATTERS_HARD_CAP = 60

export const WORKBENCH_MARKERS = Object.freeze({
  requestTagOpen: '<dsh-assistant:workbench-request',
  requestTagClose: '</dsh-assistant:workbench-request>',
  requestPrefix: '[dsh-assistant-request:',
  receiptTagOpen: '<dsh-assistant:workbench-receipt',
  receiptTagClose: '</dsh-assistant:workbench-receipt>',
  briefTagOpen: '<dsh-assistant:workbench-brief',
  briefTagClose: '</dsh-assistant:workbench-brief>',
  referenceOpen: '[workbench-reference',
  referenceClose: '[/workbench-reference]',
})

export const WORKBENCH_TOOL_NAMES = new Set([
  'dsh_assistant_read',
  'dsh_assistant_resolve_ref',
  'dsh_assistant_apply_changes',
  'dsh_assistant_handoff_session',
  'dsh_assistant_propose_changes',
  'dsh_assistant_recordings',
  'dsh_assistant_reply',
  'dsh_assistant_update_item',
  'dsh_assistant_update_matter',
  'dsh_assistant_update_material',
  'dsh_assistant_update_stance',
  'dsh_assistant_followup',
])

// ---------------------------------------------------------------- 基础守卫

export function isExcluded(status) {
  return EXCLUDED_SET.has(String(status ?? ''))
}

export function assertAuthority(authority) {
  if (!AUTHORITIES.includes(authority)) {
    throw new MemoryRuleError('invalid_authority', `未知证据权威等级: ${String(authority)}`)
  }
  return authority
}

export function authorityRank(authority) {
  return AUTHORITY_RANK[authority] ?? 0
}

export function isFactEligibleAuthority(authority) {
  return authority !== 'assistant_statement' && authorityRank(authority) >= AUTHORITY_RANK.external_system
}

export function assertOwnerKind(kind) {
  if (!OWNER_KINDS.includes(kind)) {
    throw new MemoryRuleError('invalid_owner_kind', `未知证据归属类型: ${String(kind)}`)
  }
  return kind
}

export function sha256Hex(...parts) {
  return createHash('sha256').update(parts.map(String).join('\u0000'), 'utf8').digest('hex')
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

// ---------------------------------------------------------------- 身份键（身份与状态解耦）

export function checkIdentityAttrs(attrs) {
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) {
    return { ok: false, code: 'invalid_identity_attrs', message: 'identity_attrs 必须是非空对象' }
  }
  const entries = Object.entries(attrs).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
  if (!entries.length) {
    return { ok: false, code: 'invalid_identity_attrs', message: 'identity_attrs 至少包含一个定义身份的稳定属性' }
  }
  for (const [key, value] of entries) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      return {
        ok: false,
        code: 'state_in_identity_attrs',
        message: `身份键不能包含状态/阶段/时间字段 "${key}"（状态变化应写成 Claim，而非新建对象）`,
      }
    }
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      return { ok: false, code: 'invalid_identity_attrs', message: `identity_attrs.${key} 必须是基础标量` }
    }
  }
  return { ok: true }
}

export function identityKeyOf(namespace, attrs) {
  const checked = checkIdentityAttrs(attrs)
  if (!checked.ok) throw new MemoryRuleError(checked.code, checked.message)
  const normalized = Object.keys(attrs)
    .filter((k) => attrs[k] !== undefined && attrs[k] !== null && String(attrs[k]).trim() !== '')
    .sort()
    .map((k) => [k, typeof attrs[k] === 'string' ? attrs[k].trim().toLowerCase() : attrs[k]])
  return sha256Hex(namespace, JSON.stringify(normalized)).slice(0, 32)
}

// ---------------------------------------------------------------- 严格逐字引文校验

/**
 * 严格逐字连续子串校验：不做归一化、不改空白、不折行、不忽略大小写。
 */
export function verifyQuote(content, quote) {
  if (typeof quote !== 'string' || quote.length === 0) {
    return {
      ok: false,
      code: 'quote_not_verbatim',
      message: '引文为空',
      hint: '从 L1 原文里逐字复制一段支持结论的连续文本',
    }
  }
  const source = String(content ?? '')
  const at = source.indexOf(quote)
  if (at < 0) {
    return {
      ok: false,
      code: 'quote_not_verbatim',
      message: `引文不是原文的连续子串: ${JSON.stringify(quote.slice(0, 80))}`,
      hint: `请逐字抄录原文连续子串，不要改写或拼接。原文片段参考: ${JSON.stringify(source.slice(0, 140))}`,
    }
  }
  return { ok: true, spanStart: at, spanEnd: at + quote.length }
}

// ---------------------------------------------------------------- 条件校验与求值（条件必须能排除东西）

function isVacuousRange(range) {
  return range.min === undefined && range.max === undefined && range.eq === undefined
}

/**
 * 校验结构化适用条件。
 * - `requireExclusion = true`（默认，用于 condition 级 Claim 和因果边）：不能恒真，必须至少能排除某些范围或场景。
 * - `allowGlobal = true`（用于规则/背景 Material）：允许显式 `{ scope: { global: true } }`，但仍校验字段格式。
 */
export function checkCondition(condition, { allowGlobal = false } = {}) {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
    return { ok: false, code: 'invalid_condition', message: '条件必须是对象' }
  }
  let hasConstraint = false
  let hasGlobal = false

  if (condition.scope !== undefined) {
    if (!condition.scope || typeof condition.scope !== 'object' || Array.isArray(condition.scope)) {
      return { ok: false, code: 'invalid_condition', message: 'condition.scope 必须是对象' }
    }
    if (condition.scope.global === true) {
      hasGlobal = true
    }
    for (const key of ['domainIds', 'matterIds', 'personIds']) {
      if (condition.scope[key] !== undefined) {
        if (!Array.isArray(condition.scope[key]) || condition.scope[key].some((v) => typeof v !== 'string' || !v.trim())) {
          return { ok: false, code: 'invalid_condition', message: `condition.scope.${key} 必须是非空字符串数组` }
        }
        if (condition.scope[key].length > 0) hasConstraint = true
      }
    }
  }

  for (const field of ['validFrom', 'validTo']) {
    if (condition[field] !== undefined && condition[field] !== null) {
      if (typeof condition[field] !== 'string' || !Number.isFinite(Date.parse(condition[field]))) {
        return { ok: false, code: 'invalid_condition', message: `condition.${field} 必须是合法 ISO 时间` }
      }
      hasConstraint = true
    }
  }
  if (condition.validFrom && condition.validTo && Date.parse(condition.validFrom) >= Date.parse(condition.validTo)) {
    return { ok: false, code: 'invalid_condition', message: 'condition.validTo 必须晚于 validFrom' }
  }

  if (condition.instances !== undefined) {
    if (!Array.isArray(condition.instances) || condition.instances.some((v) => typeof v !== 'string' || !v.trim())) {
      return { ok: false, code: 'invalid_condition', message: 'condition.instances 必须是非空字符串数组' }
    }
    if (condition.instances.length > 0) hasConstraint = true
  }

  if (condition.ranges !== undefined) {
    if (!Array.isArray(condition.ranges)) {
      return { ok: false, code: 'invalid_condition', message: 'condition.ranges 必须是数组' }
    }
    for (const r of condition.ranges) {
      if (!r || typeof r !== 'object' || typeof r.attr !== 'string' || !r.attr.trim()) {
        return { ok: false, code: 'invalid_condition', message: 'condition.ranges 条目需要非空 attr' }
      }
      if (isVacuousRange(r)) {
        return { ok: false, code: 'condition_always_true', message: `range(${r.attr}) 无上下界且无等值，恒真无约束` }
      }
      if (r.eq !== undefined && (r.min !== undefined || r.max !== undefined)) {
        return { ok: false, code: 'invalid_condition', message: `range(${r.attr}) 不能同时指定 eq 与 min/max` }
      }
      if (r.min !== undefined && r.max !== undefined && r.min > r.max) {
        return { ok: false, code: 'invalid_condition', message: `range(${r.attr}) min 大于 max` }
      }
      hasConstraint = true
    }
  }

  if (condition.predicates !== undefined) {
    if (!Array.isArray(condition.predicates) || condition.predicates.some((p) => typeof p !== 'string' || !p.trim())) {
      return { ok: false, code: 'invalid_condition', message: 'condition.predicates 必须是非空字符串数组' }
    }
    if (condition.predicates.length > 0) hasConstraint = true
  }

  if (!hasConstraint) {
    if (allowGlobal && hasGlobal) return { ok: true }
    return {
      ok: false,
      code: 'condition_always_true',
      message: '条件恒真（没有任何可排除的 scope / 有效期 / instances / ranges / predicates）',
    }
  }
  return { ok: true }
}

/**
 * 在给定当前上下文上机械求值条件。
 * 严格口径：恒真判 violated；判不了（unknown）按排除处理，宁可少收不外推。
 */
export function evaluateCondition(condition, context = {}) {
  const checked = checkCondition(condition, { allowGlobal: true })
  if (!checked.ok) {
    return { verdict: 'violated', reason: checked.message }
  }
  const nowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now()
  if (condition.validFrom && nowMs < Date.parse(condition.validFrom)) {
    return { verdict: 'violated', reason: `尚未到生效时间 ${condition.validFrom}` }
  }
  if (condition.validTo && nowMs >= Date.parse(condition.validTo)) {
    return { verdict: 'violated', reason: `已过有效期 ${condition.validTo}` }
  }

  if (condition.scope && !condition.scope.global) {
    const scope = condition.scope
    const hasScopedTargets = ['domainIds', 'matterIds', 'personIds'].some((k) => Array.isArray(scope[k]) && scope[k].length > 0)
    if (hasScopedTargets) {
      const domainSet = new Set(context.domainIds ?? [])
      const matterSet = new Set(context.matterIds ?? [])
      const personSet = new Set(context.personIds ?? [])
      const matchDomain = (scope.domainIds ?? []).some((id) => domainSet.has(id))
      const matchMatter = (scope.matterIds ?? []).some((id) => matterSet.has(id))
      const matchPerson = (scope.personIds ?? []).some((id) => personSet.has(id))
      if (!matchDomain && !matchMatter && !matchPerson) {
        return { verdict: 'violated', reason: '当前场景不在条件指定的项目/事情/人物范围内' }
      }
    }
  }

  if (Array.isArray(condition.instances) && condition.instances.length > 0) {
    const active = context.instances instanceof Set ? context.instances : new Set(context.instances ?? [])
    for (const inst of condition.instances) {
      if (!active.has(inst)) {
        return { verdict: 'unknown', reason: `条件要求的实例「${inst}」未在当前场景中出现` }
      }
    }
  }

  if (Array.isArray(condition.ranges) && condition.ranges.length > 0) {
    const values = context.values ?? {}
    for (const r of condition.ranges) {
      const raw = values[r.attr]
      if (raw === undefined || raw === null) {
        return { verdict: 'unknown', reason: `当前场景缺少可比较量「${r.attr}」` }
      }
      const n = Number(raw)
      if (!Number.isFinite(n)) {
        return { verdict: 'unknown', reason: `「${r.attr}」=${String(raw)} 不可数值比较` }
      }
      if (r.eq !== undefined && n !== r.eq) return { verdict: 'violated', reason: `${r.attr}=${n} 不等于 ${r.eq}` }
      if (r.min !== undefined && n < r.min) return { verdict: 'violated', reason: `${r.attr}=${n} < ${r.min}` }
      if (r.max !== undefined && n > r.max) return { verdict: 'violated', reason: `${r.attr}=${n} > ${r.max}` }
    }
  }

  if (Array.isArray(condition.predicates) && condition.predicates.length > 0) {
    const activePreds = context.predicates instanceof Set ? context.predicates : new Set(context.predicates ?? [])
    if (!context.skipPredicateMatch) {
      for (const pred of condition.predicates) {
        if (!activePreds.has(pred)) {
          return { verdict: 'unknown', reason: `前提条件「${pred}」尚未在当前场景证实` }
        }
      }
    }
  }

  return { verdict: 'satisfied', reason: '条件在当前场景下成立' }
}

// ---------------------------------------------------------------- 五分支值更新代数

function canonicalValueString(raw) {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { value = raw }
  }
  if (typeof value === 'string') return value.trim().replace(/\s+/gu, ' ').toLowerCase()
  return stableStringify(value).toLowerCase()
}

export function isSameClaimValue(left, right) {
  return canonicalValueString(left) === canonicalValueString(right)
}

const ROLLING_SNAPSHOT_ATTR_RE = /^(?:status|progress|verification|build|test|deploy|release|snapshot)(?::|$)|^(?:eta|next_step|nextStep|current_state|phase|stage|milestone)$/u

export function isHumanAuthority(authority) {
  return authority === 'user_calibration' || authority === 'user_direct' || authority === 'meeting_participant'
}

export function isRollingSnapshotSlot(attribute, claimKind = '') {
  const attr = String(attribute ?? '').trim()
  if (!attr) return false
  if (ROLLING_SNAPSHOT_ATTR_RE.test(attr)) return true
  if (claimKind === 'fact' && /(?:_status|_progress|_verification|_snapshot|_check|_build|_test)$/u.test(attr)) return true
  return false
}

/**
 * 确定性五分支值更新决策（v4 自治演进：本人/会议结论直接有效 + 滚动快照自动新盖旧 + AI 不得与人类制造假冲突）：
 *  - `negate`：输入极性为 negate 且命中同值活 claim → 将该 claim 标 `negated` 并保留反例
 *  - `extend`：槽位无活值 → 新增（本人/会议/校准直接 verified；仅 assistant_statement / external_system 保持 unverified）
 *  - `idempotent`：同值同事件、同值已被 user_calibration 否定、或 AI 自述试图反驳人类权威结论 → 空操作
 *  - `corroborate`：同值异事件 → 追加依据；任一人类权威或独立非 AI 来源 ≥2 升 verified（AI 永不自证 verified）
 *  - `cover`：同源修订、user_calibration 覆写、人类权威覆写纯 AI 猜测、或滚动状态快照新盖旧 → 版本链 supersedes，旧值 superseded
 *  - `contest`：异源人类对稳定非快照槽位存在真正异值分歧 → 双方并存 contested（提上简报请主人拍板）
 */
export function decideClaimUpdate(incoming, existing = []) {
  const incomingAuth = assertAuthority(incoming.authority)
  const polarity = incoming.polarity === 'negate' ? 'negate' : 'support'
  const incomingEventId = String(incoming.eventId ?? '')
  const incomingSourceId = String(incoming.sourceId ?? incomingEventId)
  const incomingIsHuman = isHumanAuthority(incomingAuth)
  const rollingSlot = isRollingSnapshotSlot(incoming.attribute, incoming.claimKind)

  // 先处理 negate 极性（允许通过同 attribute 的 negate 自动闭环旧 question/risk，或按同值匹配否定）
  if (polarity === 'negate') {
    const live = existing.filter((v) => !['superseded', 'expired', 'negated'].includes(v.status))
    const match = live.find((v) => isSameClaimValue(v.valueJson, incoming.value))
      ?? (incomingIsHuman && live.length === 1 ? live[0] : null)
    if (match) {
      if (match.authorities?.includes('user_calibration') && incomingAuth !== 'user_calibration') {
        return {
          action: 'contest',
          target: match.claimId,
          rationale: '外部反例与人工校准冲突，并存标 contested 待拍板',
        }
      }
      return {
        action: 'negate',
        target: match.claimId,
        rationale: '收到否定/闭环依据，将既有断言标记 negated 并保留反例',
      }
    }
    return {
      action: 'extend',
      initialStatus: 'negated',
      rationale: '直接记录一条已否定断言（反例入库，防后续重复提出）',
    }
  }

  // 若相同值曾被 user_calibration 否定，且新来者不是 user_calibration，不再复活它
  const userNegatedSame = existing.find(
    (v) => v.status === 'negated'
      && isSameClaimValue(v.valueJson, incoming.value)
      && (v.authorities ?? []).includes('user_calibration'),
  )
  if (userNegatedSame && incomingAuth !== 'user_calibration') {
    return {
      action: 'idempotent',
      target: userNegatedSame.claimId,
      rationale: '该值已被人工显式否定，不因非校准观测重新复活',
    }
  }

  const live = existing.filter((v) => !['superseded', 'expired', 'negated'].includes(v.status))
  if (live.length === 0) {
    return {
      action: 'extend',
      initialStatus: incomingIsHuman ? 'verified' : 'unverified',
      rationale: incomingIsHuman ? '本人或会议明确结论新增，直接有效 (verified)' : 'AI/系统观测新增，暂标 unverified',
    }
  }

  const sameValue = live.filter((v) => isSameClaimValue(v.valueJson, incoming.value))
  const sameEvent = (v) => (v.eventIds ?? []).includes(incomingEventId)
  const sameSource = (v) => (v.sourceIds ?? []).includes(incomingSourceId)

  // ② 同值同事件 → 幂等空操作
  const exact = sameValue.find(sameEvent)
  if (exact) {
    return { action: 'idempotent', target: exact.claimId, rationale: '同一事件已记录相同值' }
  }

  // ③ 同值异事件 → corroborate（任一人类权威或独立非 AI 来源 ≥2 升 verified；AI 永不自证）
  if (sameValue.length > 0) {
    const target = sameValue[0]
    const nonAiSources = new Set(target.nonAiSourceIds ?? [])
    if (isFactEligibleAuthority(incomingAuth)) nonAiSources.add(incomingSourceId)
    const canVerify = target.status === 'verified'
      || incomingIsHuman
      || nonAiSources.size >= 2
    const supersedeOtherIds = incomingAuth === 'user_calibration'
      ? live.filter((v) => v.claimId !== target.claimId).map((v) => v.claimId)
      : []
    return {
      action: 'corroborate',
      target: target.claimId,
      nextStatus: target.status === 'contested' && incomingAuth !== 'user_calibration'
        ? 'contested'
        : (canVerify ? 'verified' : 'unverified'),
      supersedeOtherIds,
      rationale: canVerify
        ? `同值复核（独立非 AI 来源=${nonAiSources.size} / 权威=${incomingAuth}），状态 verified`
        : '同值追加依据（仅 AI 自述或低权威，保持 unverified）',
    }
  }

  // ④ 人工校准覆盖槽位内既有活值 → 版本链 cover
  if (incomingAuth === 'user_calibration') {
    const target = live[live.length - 1]
    return {
      action: 'cover',
      target: target.claimId,
      coverAllIds: live.map((v) => v.claimId),
      initialStatus: 'verified',
      rationale: '人工显式校准覆盖既有值，走版本链 supersedes',
    }
  }

  const liveHasUserCal = live.some((v) => (v.authorities ?? []).includes('user_calibration'))
  const liveHasHuman = live.some((v) => (v.authorities ?? []).some((a) => isHumanAuthority(a)))

  // ④a AI 自述不得将已有本人/会议/校准结论拖成假冲突
  if (incomingAuth === 'assistant_statement' && liveHasHuman) {
    return {
      action: 'idempotent',
      target: live[live.length - 1].claimId,
      rationale: '槽位已有高权威人类结论，忽略 AI 自述的异形复述以免制造假冲突',
    }
  }

  // ④b 人类权威直接覆写纯 AI / 低权威未核实推测（不制造人机对等假冲突）
  if (incomingIsHuman && !liveHasHuman) {
    const target = live[live.length - 1]
    return {
      action: 'cover',
      target: target.claimId,
      coverAllIds: live.map((v) => v.claimId),
      initialStatus: 'verified',
      rationale: '人类明确表述覆盖先前 AI/系统推测，走版本链 supersedes',
    }
  }

  // ④c 滚动状态快照槽位（测试/构建/进展/阶段等）天然新盖旧，绝不产生多轮快照假冲突
  if (rollingSlot && !liveHasUserCal) {
    const target = live[live.length - 1]
    return {
      action: 'cover',
      target: target.claimId,
      coverAllIds: live.map((v) => v.claimId),
      initialStatus: incomingIsHuman ? 'verified' : 'unverified',
      rationale: '滚动状态快照新值覆盖旧快照，不触发伪冲突',
    }
  }

  // ④d 同源修订（不能用低权威覆盖 user_calibration）
  const fromSameSource = live.find((v) => (sameEvent(v) || sameSource(v)) && !(v.authorities ?? []).includes('user_calibration'))
  if (fromSameSource) {
    return {
      action: 'cover',
      target: fromSameSource.claimId,
      coverAllIds: [fromSameSource.claimId],
      initialStatus: incomingIsHuman ? 'verified' : 'unverified',
      rationale: '同一来源给出修订值，旧值标记 superseded 走版本链',
    }
  }

  // ⑤ 异源人类对稳定决策/非快照槽位存在真正异值分歧 → contest 并存提上简报请主人拍板
  return {
    action: 'contest',
    target: live[0].claimId,
    contestedIds: live.map((v) => v.claimId),
    initialStatus: 'contested',
    rationale: '异源存在实质分歧，双方并存标 contested，由简报呈报拍板',
  }
}

// ---------------------------------------------------------------- 准入预算守卫

export function checkAdmissionBudget({
  activeMatters = 0,
  newMattersInBatch = 0,
  maxNewPerEpisode = DEFAULT_MAX_NEW_MATTERS_PER_EPISODE,
  hardActiveCap = DEFAULT_ACTIVE_MATTERS_HARD_CAP,
} = {}) {
  if (newMattersInBatch > maxNewPerEpisode) {
    return {
      ok: false,
      code: 'episode_matter_budget_exceeded',
      message: `单次经历新开 Matter 数 ${newMattersInBatch} 超过上限 ${maxNewPerEpisode}（请把状态/子步骤归并到已有 Matter 的 Claim，不要把观测拆成独立事情）`,
    }
  }
  if (activeMatters + newMattersInBatch > hardActiveCap) {
    return {
      ok: false,
      code: 'active_matter_budget_exceeded',
      message: `活跃 Matter 总数将达 ${activeMatters + newMattersInBatch}，超过硬上限 ${hardActiveCap}（请先合并或归档过期事情）`,
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------- 按事件边界切 32KB 窗

export function planWindows(events, budgetBytes = DEFAULT_WINDOW_BUDGET_BYTES) {
  const list = Array.isArray(events) ? events : []
  if (!list.length) return []
  const windows = []
  let from = 0
  let used = 0
  for (let i = 0; i < list.length; i += 1) {
    const content = String(list[i]?.rendered ?? list[i]?.content ?? '')
    const cost = Buffer.byteLength(content, 'utf8') + 20
    if (i > from && used + cost > budgetBytes) {
      windows.push({ from, to: i, events: list.slice(from, i) })
      from = i
      used = 0
    }
    used += cost
  }
  windows.push({ from, to: list.length, events: list.slice(from) })
  return windows
}

// ---------------------------------------------------------------- 会话入模前确定性预压缩（保持保留段逐字连续）

/**
 * 折叠单条 assistant 回复中的长代码块与大表格，仅在块边界替换为占位符。
 * 保留下的每一段正文均是原 `content` 的逐字连续子串，确保 verifyQuote 100% 兼容 L1 原文。
 */
export function condenseAssistantText(raw) {
  const text = String(raw ?? '')
  if (text.length <= 300 && !text.includes('```')) return text

  // 1) 折叠超过 8 行或 300 字的围栏代码块
  let out = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (match, lang, body) => {
    const lines = body.split('\n').length
    if (lines <= 8 && body.length <= 300) return match
    return `[已折叠代码块: ${lang || 'text'}, ${lines}行]`
  })

  // 2) 折叠超过 10 行的 Markdown 表格块
  out = out.replace(/(?:^\|[^\n]+\|\n){10,}/gm, (match) => {
    const rows = match.trim().split('\n').length
    return `[已折叠表格: ${rows}行]\n`
  })

  // 3) 若仍超过 820 字，保留头 340 + 尾 450 逐字连续片段（保住结尾完成/验收结论，同时确保 verifyQuote 恒成立）
  if (out.length > 820) {
    const head = out.slice(0, 340)
    const tail = out.slice(-450)
    out = `${head}\n[已省略中间 ${out.length - 790} 字过程细节]\n${tail}`
  }
  return out
}

/**
 * 折叠超长用户消息中的巨型日志/代码粘贴（仅 >3000 字才触发，常规人类表达 100% 原样保留）。
 * 保留段严格为原文逐字连续子串，确保 verifyQuote 100% 成立。
 */
export function condenseUserText(raw) {
  const text = String(raw ?? '')
  if (text.length <= 3000) return text
  let out = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (match, lang, body) => {
    const lines = body.split('\n').length
    if (lines <= 12 && body.length <= 600) return match
    return `[已折叠用户代码块: ${lang || 'text'}, ${lines}行]`
  })
  if (out.length > 3000) {
    const head = out.slice(0, 1400)
    const tail = out.slice(-1200)
    out = `${head}\n[已省略中间 ${out.length - 2600} 字长文本粘贴]\n${tail}`
  }
  return out
}

/**
 * 对一段会话工作块做入模前确定性预过滤与预压缩。
 * - 先剥离 DSH Harness 注入噪音（<system-reminder> / Time sampled / 自动检查点）；
 * - 常规 user_direct 原样保留，仅对 >3000 字超长日志粘贴做头尾折叠；
 * - 折叠 assistant_statement 里的代码/表格噪音与冗长正文；
 * - 判定该工作块是否为空白/纯系统噪音/纯 AI 独白/纯寒暄（trivial=true 时 0 LLM 直接记 skipped_trivial）。
 */
export function condenseSessionEvents(events, { minMeaningfulChars = 60, allowAssistantOnly = false } = {}) {
  const list = Array.isArray(events) ? events : []
  const rendered = []
  let userChars = 0
  let assistantChars = 0
  let totalKeptChars = 0

  for (const ev of list) {
    if (!ev || ev.excludeFromModel) continue
    const content = stripHarnessNoise(ev.content ?? '').trim()
    if (!content) continue
    if (ev.authority === 'assistant_statement') {
      const condensed = condenseAssistantText(content)
      // 跳过纯由折叠占位组成的无语义回复
      const proseOnly = condensed.replace(/\[已(?:折叠|省略)[^\]]*\]/g, '').trim()
      if (proseOnly.length < 16) continue
      assistantChars += proseOnly.length
      totalKeptChars += proseOnly.length
      rendered.push({ ...ev, rendered: condensed })
    } else {
      const condensedUser = condenseUserText(content)
      const proseOnly = condensedUser.replace(/\[已(?:折叠|省略)[^\]]*\]/g, '').trim()
      if (!proseOnly) continue
      userChars += proseOnly.length
      totalKeptChars += proseOnly.length
      rendered.push({ ...ev, rendered: condensedUser })
    }
  }

  // 无任何人类原话时：默认记为 trivial；若调用方明确处于已建档会话的长轮次后续（allowAssistantOnly）
  // 且助手输出了实质性交付/验收总结（>=100 字），则保留供增量更新脉络与完结状态。
  const substantiveAssistantDelivery = allowAssistantOnly && userChars === 0 && assistantChars >= 100
  const trivial = rendered.length === 0
    || (userChars === 0 && !substantiveAssistantDelivery)
    || (userChars > 0 && userChars < 16 && totalKeptChars < minMeaningfulChars)

  return {
    events: rendered,
    trivial,
    stats: {
      inputEvents: list.length,
      keptEvents: rendered.length,
      userChars,
      assistantChars,
      totalKeptChars,
    },
  }
}

// ---------------------------------------------------------------- 会话语料清洗（防自身回执循环与框架噪音注入）

/**
 * 剥离 DSH Harness 自动注入进 user/message 的框架级系统提醒（非人类发言）：
 *  1. <system-reminder>...</system-reminder>（技能目录、工作区指令、环境信息等）
 *  2. Time sampled while preparing turn N, step M: ...（每步时钟采样块，含 step context / model-visible message）
 *  3. This is an automatically generated checkpoint ... + <compacted-summary>（自动压缩检查点）
 *  4. background job <id> (...) finished [...]. Read its output with job_output.（后台任务完成回执）
 */
export function stripHarnessNoise(text) {
  let body = String(text ?? '')
  if (!body) return ''
  // 1) <system-reminder>...</system-reminder>（含未闭合尾部）
  body = body.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, '')
  // 2) 自动压缩检查点（整段 + <compacted-summary> 块）
  body = body.replace(
    /This is an automatically generated checkpoint condensing an earlier span of the conversation[\s\S]*?(?:<\/compacted-summary>|(?:\n{2,}|$))/gi,
    '',
  )
  body = body.replace(/<compacted-summary>[\s\S]*?(?:<\/compacted-summary>|$)/gi, '')
  // 3) DSH 每步准备时的时钟采样提示块
  body = body.replace(
    /^Time sampled while preparing turn \d+,\s*step \d+:[^\n]*(?:\n(?:Browser time zone for this request:|Elapsed since the preceding [^\n]*|Local time:)[^\n]*)*\s*/gmi,
    '',
  )
  // 4) DSH 后台任务完成系统回执
  body = body.replace(
    /^background job [a-zA-Z0-9_-]+ \([\s\S]*?\) finished \[[^\]]*\](?:\.\s*Read its output with job_output\.)?\s*$/gmi,
    '',
  )
  return body.replace(/\n{3,}/g, '\n\n').trim()
}

export function stripWorkbenchMarkers(text) {
  let body = String(text ?? '')
  for (const [open, close] of [
    [WORKBENCH_MARKERS.requestTagOpen, WORKBENCH_MARKERS.requestTagClose],
    [WORKBENCH_MARKERS.receiptTagOpen, WORKBENCH_MARKERS.receiptTagClose],
    [WORKBENCH_MARKERS.briefTagOpen, WORKBENCH_MARKERS.briefTagClose],
    [WORKBENCH_MARKERS.referenceOpen, WORKBENCH_MARKERS.referenceClose],
  ]) {
    for (;;) {
      const start = body.indexOf(open)
      if (start < 0) break
      const end = body.indexOf(close, start)
      if (end < 0) { body = body.slice(0, start); break }
      body = body.slice(0, start) + body.slice(end + close.length)
    }
  }
  body = body.replace(/^\[dsh-assistant-request:[a-zA-Z0-9:_-]{8,128}\]\s*/gm, '')
  return stripHarnessNoise(body)
}

/** DSH 协议中唯一代表真实人类输入的 user/message source.kind 白名单（对齐 @deepseek-ai/dsh-session-title）。 */
export const HUMAN_USER_MESSAGE_SOURCES = Object.freeze(new Set(['user', 'user-question-reply']))

export function extractVisibleEventText(event) {
  if (!event || typeof event !== 'object') return { text: '', role: null, authority: null }
  const type = String(event.type ?? '')
  const data = event.data ?? {}
  if (type === 'user/message') {
    const sourceObj = data.source ?? data.message?.source ?? null
    const sourceKind = typeof sourceObj?.kind === 'string' ? sourceObj.kind.trim() : ''
    // 协议级门控：仅放行真实人类消息（user / user-question-reply），直接过滤 time-context / skill-catalog / agent-instructions / runtime-context / compact-checkpoint 等所有框架注入
    if (sourceKind && !HUMAN_USER_MESSAGE_SOURCES.has(sourceKind)) {
      return { text: '', role: 'user', authority: null, skipped: `non_human_source:${sourceKind}` }
    }
    const blocks = Array.isArray(data.content) ? data.content : (Array.isArray(data.message?.content) ? data.message.content : [])
    const raw = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
      || (typeof data.text === 'string' ? data.text : '')
    return { text: raw, role: 'user', authority: 'user_direct', rpcId: sourceObj?.rpcId ?? null }
  }
  if (type === 'assistant/message') {
    const blocks = Array.isArray(data.content) ? data.content : (Array.isArray(data.message?.content) ? data.message.content : [])
    const raw = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
      || (typeof data.text === 'string' ? data.text : '')
    return { text: raw, role: 'assistant', authority: 'assistant_statement', rpcId: null }
  }
  if (type === 'tool/result') {
    const toolName = String(data.toolName ?? data.name ?? '')
    if (WORKBENCH_TOOL_NAMES.has(toolName)) return { text: '', role: 'tool', authority: null, skipped: 'workbench_tool' }
    const raw = typeof data.output === 'string' ? data.output : (typeof data.text === 'string' ? data.text : '')
    return { text: raw.slice(0, 4000), role: 'tool', authority: 'external_system', excludeFromModel: true }
  }
  return { text: '', role: null, authority: null }
}

// ---------------------------------------------------------------- 出处白名单净化 & JSON 解析

const CITATION_RE = /\[((?:ev|evt|clm|mat|per|dom|rel|ep):[A-Za-z0-9:._-]{2,140})\]/g

/** 清理模型输出中任何不在本次输入白名单里的引用 ID，防幻觉伪造出处。 */
export function sanitizeCitations(text, knownIds) {
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds ?? [])
  const resolved = []
  const removed = []
  const cleaned = String(text ?? '').replace(CITATION_RE, (full, id) => {
    if (known.has(id)) {
      if (!resolved.includes(id)) resolved.push(id)
      return full
    }
    if (!removed.includes(id)) removed.push(id)
    return ''
  }).replace(/[ \t]{2,}/g, ' ').trim()
  return { text: cleaned, resolved, removed }
}

export function parseModelJson(text) {
  const body = String(text ?? '').trim()
  if (!body) throw new MemoryRuleError('empty_model_output', '模型输出为空')
  if (/模式的对话上下文由供给端维护；后续只转发新的用户输入/u.test(body)) {
    throw new MemoryRuleError(
      'bridge_stateless_unsupported',
      '远程代理通道返回了无状态短路占位提示而非分析结果（需走持久化分析会话通道）',
      body.slice(0, 120),
    )
  }
  const tryParse = (s) => { try { return { ok: true, value: JSON.parse(s) } } catch { return { ok: false } } }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(body)
  const candidate = fenced ? fenced[1].trim() : body
  const direct = tryParse(candidate)
  if (direct.ok) return direct.value
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const start = candidate.indexOf(open)
    const end = candidate.lastIndexOf(close)
    if (start === -1 || end <= start) continue
    const sliced = tryParse(candidate.slice(start, end + 1))
    if (sliced.ok) return sliced.value
  }
  const preview = body.replace(/\s+/gu, ' ').slice(0, 120)
  throw new MemoryRuleError('invalid_json', `模型输出不是合法 JSON（实际片段：${preview}）`, preview)
}
