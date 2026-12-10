/**
 * workbench-workspace-view —— 工作台 v2.0 纯展示与领域格式化辅助（无 DOM / 无 I/O）。
 *
 * 与后端 nova-ddd v2.0 语义严格对齐：
 *  - 五级证据权威（user_calibration > user_direct > meeting_participant > external_system > assistant_statement）
 *  - 断言状态（verified / unverified / contested / superseded / negated / expired）
 *  - 两级思考强度（Stage 1 extractionEffort / Stage 2 reasoningEffort）与双密度布局（comfortable / compact）
 */

import { textOf, evidenceSummary, sourceSummary } from './workbench-references.js?v=0.7.4-v2'

const list = (value) => (Array.isArray(value) ? value : [])
const copy = (value) => JSON.parse(JSON.stringify(value))

export const AUTHORITY_META = Object.freeze({
  user_calibration: { label: '校准', short: '校准', rank: 5, tone: 'calibration', hint: '用户显式拍板或修订' },
  user_direct: { label: '本人', short: '本人', rank: 4, tone: 'user', hint: '用户在会话中的直接表达' },
  meeting_participant: { label: '会议', short: '会议', rank: 3, tone: 'meeting', hint: '会议录音逐字稿' },
  external_system: { label: '系统', short: '系统', rank: 2, tone: 'system', hint: '工具或外部系统观测' },
  assistant_statement: { label: 'AI', short: 'AI', rank: 1, tone: 'ai', hint: 'AI 参考建议（未核实）' },
})

export const CLAIM_KIND_LABELS = Object.freeze({
  decision: '决定',
  commitment: '承诺',
  fact: '事实',
  risk: '风险',
  question: '待确认',
  directive: '设定',
  rule: '规则',
  background: '背景',
  stance: '看法',
})

export const CLAIM_STATUS_META = Object.freeze({
  verified: { label: '已核实', tone: 'verified' },
  unverified: { label: '待核实', tone: 'unverified' },
  contested: { label: '冲突', tone: 'contested' },
  superseded: { label: '已更新', tone: 'excluded' },
  negated: { label: '已否定', tone: 'excluded' },
  expired: { label: '已过期', tone: 'excluded' },
})

/** 四态核实闭环映射（与后端 workbench-memory-rules.js 严格对齐）。 */
export function verificationStateOf(claim) {
  const status = typeof claim === 'string' ? claim : claim?.status
  if (status === 'verified') return { state: 'confirmed', label: '已确认', tone: 'verified', needsAction: false }
  if (status === 'contested') return { state: 'conflicted', label: '存在分歧', tone: 'contested', needsAction: true }
  if (status === 'superseded' || status === 'negated' || status === 'expired') {
    return { state: 'historical', label: '历史归档', tone: 'excluded', needsAction: false }
  }
  return { state: 'pending_verify', label: '待核实', tone: 'unverified', needsAction: true }
}

export const MATTER_STATUS_META = Object.freeze({
  active: { label: '进行中', tone: 'active' },
  waiting: { label: '等待中', tone: 'waiting' },
  snoozed: { label: '已暂缓', tone: 'muted' },
  resolved: { label: '已解决', tone: 'verified' },
  archived: { label: '已归档', tone: 'muted' },
})

export const RELATION_KIND_LABELS = Object.freeze({
  depends_on: { outgoing: '依赖', incoming: '被依赖', person: '依赖' },
  blocks: { outgoing: '阻塞', incoming: '被阻塞', person: '阻塞' },
  part_of: { outgoing: '归属于', incoming: '包含', person: '归属' },
  participates: { outgoing: '参与', incoming: '参与', person: '参与' },
  responsible_for: { outgoing: '负责', incoming: '负责人', person: '负责' },
  causal_outcome: { outgoing: '引发', incoming: '源自', person: '引发' },
  same_as: { outgoing: '同一主体', incoming: '同一主体', person: '同一主体' },
  not_same_as: { outgoing: '非同一主体', incoming: '非同一主体', person: '非同一主体' },
  owner_relation: { outgoing: '与我的关系', incoming: '与我的关系', person: '与我的关系' },
})

export const RELATED_MATTER_LINK_LABELS = Object.freeze({
  relation: '显式关联',
  shared_episode: '同场提及',
  same_domain: '同项目',
})

const ATTRIBUTE_ZH = Object.freeze({
  owner: '负责人',
  assignee: '负责人',
  deadline: '截止时间',
  due: '截止时间',
  due_date: '截止时间',
  eta: '预计时间',
  status: '进展',
  progress: '进展',
  priority: '优先级',
  scope: '范围',
  area: '范围',
  blocker: '阻塞',
  blockers: '阻塞',
  next_step: '下一步',
  nextStep: '下一步',
  goal: '目标',
  objective: '目标',
  target: '目标',
  decision: '结论',
  risk: '风险',
  question: '待确认',
  stance: '看法',
  rule: '规则',
  background: '背景',
})

const CLAIM_VALUE_PRIMARY_KEYS = [
  'pending', 'question', 'decision', 'change', 'goal', 'problem', 'issue',
  'symptom', 'risks', 'mismatch', 'error', 'pointingTo', 'rule', 'rootCause',
  'proposedFix', 'requires', 'options', 'requirement', 'proposal', 'action',
  'plan', 'resolution', 'answer', 'outcome', 'result', 'finding', 'report',
  'content', 'summary', 'statement', 'guidance', 'request', 'principle',
  'behavior', 'description', 'detail', 'text', 'value', 'todo', 'cause',
  'rationale', 'implication', 'constraint', 'fallback', 'reason', 'note',
]

const CLAIM_VALUE_CONTEXT_KEYS = ['area', 'page', 'scope', 'module', 'component', 'target', 'topic', 'subject', 'feature', 'env', 'pipeline']

const CLAIM_VALUE_IGNORE_KEYS = new Set([
  'requestedBy', 'reportedBy', 'statedBy', 'decidedBy', 'askedBy', 'raisedBy',
  'author', 'actor', 'speaker', 'by', 'resident', 'status', 'kind', 'type',
  'source', 'confidence', 'verified', 'matterId', 'eventId', 'id',
  'sha256', 'tokenFree', 'registered', 'routeChanged', 'sharedRootCause',
  'allPassed', 'committed',
])

const CLAIM_VALUE_META_LABELS = Object.freeze({
  purpose: '目的',
  placement: '位置',
  interaction: '交互',
  current: '当前',
  currentSupport: '当前支持',
  pending: '待确认',
  pointingTo: '指向',
  requires: '需先',
  options: '可选方案',
  proposedFix: '拟修复',
  rootCause: '根因',
  detail: '详情',
  risks: '风险',
  mismatch: '偏差',
  error: '报错',
  domains: '域名',
  param: '参数',
  task: '任务',
  appliesTo: '适用',
  layer: '层级',
  frontend: '前端',
  branch: '分支',
  issues: '涉及',
  flows: '流程',
  trigger: '触发',
  action: '行动',
  impact: '影响',
  implication: '影响',
  details: '详情',
  reason: '原因',
  cause: '根因',
  rationale: '理由',
  symptom: '现象',
  behavior: '行为',
  context: '背景',
  constraint: '约束',
  fallback: '兜底',
  todo: '待办',
  next: '下一步',
  nextStep: '下一步',
  then: '接着',
  optimize: '优化',
  stage1: '一阶段',
  stage2: '二阶段',
  condition: '条件',
  effect: '效果',
  scope: '范围',
  area: '范围',
  env: '环境',
  owner: '负责人',
  deadline: '截止',
  state: '状态',
  note: '备注',
})

export const MATERIAL_KINDS = Object.freeze({
  directive: '设定',
  person: '人物',
  project: '项目',
  rule: '规则',
  background: '背景',
})

export const CREATE_MATERIAL_KINDS = Object.freeze({
  directive: '设定',
  person: '人物',
  project: '项目',
})

export const STAGE1_EFFORT_OPTIONS = Object.freeze([
  { value: 'max', label: 'Max', title: '最高思考深度，准确且低噪音（默认）' },
  { value: 'high', label: 'High', title: '高思考深度，均衡速度与质量' },
  { value: 'low', label: 'Low', title: '轻量模式，省 Token' },
  { value: 'off', label: 'Off', title: '关闭深度思考' },
])

export const STAGE2_EFFORT_OPTIONS = Object.freeze([
  { value: 'max', label: 'Max', title: '满血深度综合排序与多视角分析' },
  { value: 'high', label: 'High', title: '高强度综合' },
  { value: 'low', label: 'Low', title: '轻量综合' },
])

export const DENSITY_OPTIONS = Object.freeze([
  { value: 'comfortable', label: '舒朗', title: '舒朗视图：更宽松的卡片与留白' },
  { value: 'compact', label: '紧凑', title: '紧凑视图：高密度单行列表' },
])

export const REQUEST_STATUS_LABELS = Object.freeze({
  prepared: '待发',
  sending: '发送中',
  queued: '排队',
  running: '处理中',
  needs_input: '待补充',
  completed: '已回复',
  partial: '部分完成',
  failed: '失败',
  unknown: '未知',
  withdrawn: '已撤回',
})

export const ROLE_LABELS = Object.freeze({
  episode_digest: '经历整理',
  attention_synthesis: '重点综合',
  matter_interpretation: '多视角分析',
  rsi_review: '每日自我强化',
  daily_todo_plan: '今日待办重排',
  daily_plan_generate: '每日计划生成',
})

export const TRIGGER_LABELS = Object.freeze({
  recording_ready: '会议录音',
  meeting_ready: '会后汇总',
  session_settled: '会话结算',
  ui_open_catchup: '打开补跑',
  ui_active_daily: '每日综合',
  rsi_daily: '每日自我强化',
  hourly_todo: '每小时重排',
  plan_generate: '计划生成',
  assistant_routine: '助理代办',
  startup_catchup: '启动补跑',
  user_demand: '手动触发',
  user_calibration: '用户校准',
  user_stance: '用户看法',
  user_material: '用户资料',
})

export function authorityMeta(authority) {
  return AUTHORITY_META[authority] ?? { label: textOf(authority) || '未知来源', short: '未知', rank: 0, tone: 'system', hint: '' }
}

export function claimKindLabel(kind) {
  return (CLAIM_KIND_LABELS[kind] ?? textOf(kind)) || '断言'
}

export function claimStatusMeta(status) {
  return CLAIM_STATUS_META[status] ?? { label: textOf(status) || '未知', tone: 'unverified' }
}

export function matterStatusMeta(status) {
  return MATTER_STATUS_META[status] ?? { label: textOf(status) || '进行中', tone: 'active' }
}

export function relationKindLabel(kind, direction = 'outgoing') {
  const entry = RELATION_KIND_LABELS[kind]
  if (!entry) return textOf(kind) || '关联'
  return entry[direction] ?? entry.outgoing
}

export function humanizeAttribute(attribute) {
  const raw = textOf(attribute).trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  if (ATTRIBUTE_ZH[raw]) return ATTRIBUTE_ZH[raw]
  if (ATTRIBUTE_ZH[lower]) return ATTRIBUTE_ZH[lower]
  const colonIdx = raw.indexOf(':')
  if (colonIdx > 0) {
    const tail = raw.slice(colonIdx + 1).trim()
    if (/[\u4e00-\u9fff]/.test(tail)) return tail
    if (ATTRIBUTE_ZH[tail.toLowerCase()]) return ATTRIBUTE_ZH[tail.toLowerCase()]
  }
  if (/[\u4e00-\u9fff]/.test(raw)) return raw
  // 纯 ASCII 机器 slug（如 status:work_list_fix、decision:layout_and_theme）隐藏以免制造技术噪音
  if (/^[a-zA-Z0-9_.:/-]+$/.test(raw)) return ''
  return raw
}

function clampText(text, max = 72) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s || s.length <= max) return s
  return `${s.slice(0, max - 1).trimEnd()}…`
}

/** 将原始 Claim（含结构化 JSON 对象值与机器属性名）转成可读要点。 */
export function humanizeClaim(claim) {
  const attrLabel = humanizeAttribute(claim?.attribute)
  const val = claim?.value
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    let context = ''
    for (const k of CLAIM_VALUE_CONTEXT_KEYS) {
      const v = val[k]
      if (typeof v === 'string' && v.trim()) { context = v.trim(); break }
    }
    let primaryKey = ''
    let primaryText = ''
    for (const k of CLAIM_VALUE_PRIMARY_KEYS) {
      const v = val[k]
      const formatted = formatClaimValue(v).trim()
      if (formatted) { primaryKey = k; primaryText = formatted; break }
    }
    const meta = []
    const fallbackParts = []
    for (const [k, v] of Object.entries(val)) {
      if (k === primaryKey || CLAIM_VALUE_IGNORE_KEYS.has(k) || typeof v === 'boolean') continue
      if (context && CLAIM_VALUE_CONTEXT_KEYS.includes(k) && String(v).trim() === context) continue
      const formatted = formatClaimValue(v).trim()
      if (!formatted || (primaryText && primaryText.includes(formatted))) continue
      // 当已有核心正文时，过滤掉历史 Stage 1 遗留的 AI 旁观元注释（如「用户以提问方式提出，尚未答复」）
      if (primaryText && k === 'note' && /^(?:用户|该用户)(?:以提问方式|在.+中)?(?:提出|询问|要求|表达)/u.test(formatted)) continue
      const zhKey = CLAIM_VALUE_META_LABELS[k] || (/[\u4e00-\u9fff]/.test(k) ? k : '')
      const entry = zhKey ? `${zhKey}：${formatted}` : formatted
      meta.push(entry)
      fallbackParts.push({ key: k, raw: formatted, entry })
    }
    if (!primaryText && fallbackParts.length) {
      // 无标准主键时：若存在长自然语言描述则取为主句，否则拼接关键信息，避免只剩“测试环境”等孤立词
      const longPart = fallbackParts.find((p) => p.raw.length >= 10 && /[\u4e00-\u9fff]/.test(p.raw))
      if (longPart && fallbackParts.length <= 3) {
        primaryText = fallbackParts.map((p) => p.entry).join('；')
        meta.length = 0
      } else if (longPart) {
        primaryText = longPart.raw
        const idx = meta.indexOf(longPart.entry)
        if (idx >= 0) meta.splice(idx, 1)
      } else {
        primaryText = fallbackParts.slice(0, 3).map((p) => p.entry).join(' · ')
        meta.splice(0, 3)
      }
    }
    const label = attrLabel || context
    const text = primaryText || formatClaimValue(val)
    const cleanLabel = label && text.startsWith(label) ? '' : label
    return { label: cleanLabel, text, meta: meta.slice(0, 2) }
  }
  const text = formatClaimValue(val).trim()
  const cleanLabel = attrLabel && text.startsWith(attrLabel) ? '' : attrLabel
  return { label: cleanLabel, text, meta: [] }
}

/** 清理 Episode 纪要中的多窗模板套话与内部 ID，便于在时间线节点内精炼展示。 */
export function cleanEpisodeSummary(summary, maxShort = 150) {
  const raw = textOf(summary).trim()
  if (!raw) return { short: '', full: '', isLong: false }
  const stripped = raw
    .replace(/[（(]\s*(?:mat|dom|ep|ev|clm|rel|per):[a-zA-Z0-9:_-]+\s*[）)]/g, '')
    .replace(/\[(?:mat|dom|ep|ev|clm|rel|per):[a-zA-Z0-9:_-]+\]/g, '')
    .replace(/(?:Stage\s*[12]|L[123]\s+)/gi, '')
    .trim()
  const cleaned = stripped
    .split(/[；;]\s*/)
    .map((part) => part
      .replace(/^本(?:次)?窗(?:口)?(?:唯一实质用户输入是|主要为|主要是|已完成|完成了)?[：:\s]*/u, '')
      .replace(/^(?:用户|该用户)在([^。；;]{1,40}?)(?:相关上下文)?中(?:提出|询问|指出|要求)[：:\s]*/u, (_m, ctx) => {
        const c = String(ctx ?? '').trim()
        return c ? `围绕${/^[a-zA-Z0-9]/.test(c) ? ' ' : ''}${c}讨论：` : ''
      })
      .replace(/^(?:用户|该用户)明确(?:拍板|确认|决定|要求|指出)[：:\s]*/u, '已明确：')
      .replace(/^(?:用户|该用户)(?:提出|询问|指出|要求|反馈|以提问方式提出)[：:\s]*/u, '')
      .replace(/([，,；;。]\s*)(?:用户|该用户)明确(?:拍板|确认|决定)[：:\s]*/gu, '$1已拍板：')
      .replace(/其余段落为[^。；;]*[。]?/gu, '')
      .replace(/(?:上述结论[^。；;]*|相关结论[^。；;]*|该内容已被[^。；;]*)?本窗无新(?:增|的)?(?:实质)?(?:可建模|独立)?(?:信息|事情|模型变化)[。]?/gu, '')
      .trim())
    .filter((part) => part.length >= 2)
    .join('；')
    .replace(/\s+/g, ' ')
    .trim()
  const full = cleaned || stripped
  const isLong = full.length > maxShort
  return {
    short: isLong ? clampText(full, maxShort) : full,
    full,
    isLong,
  }
}

export function operationSummaryLabel(operation) {
  const kind = textOf(operation?.kind)
  const patch = operation?.patch ?? {}
  if (patch.lifecycleStatus) return `状态调整为「${matterStatusMeta(patch.lifecycleStatus).label}」`
  if (typeof patch.pinned === 'boolean') return patch.pinned ? '置顶到此刻关注' : '取消置顶'
  if (kind.includes('merge')) return '合并关联事情'
  if (patch.title) return `标题修订为「${clampText(patch.title, 36)}」`
  if (patch.summary) return '更新事情摘要'
  return '人工调整事情状态'
}

/** 为发展脉络中的单个关键节点提炼醒目且不重复的节点标题。 */
export function deriveMilestoneHeadline(milestone) {
  if (!milestone) return '进展节点'
  if (milestone.nodeKind === 'operation') return operationSummaryLabel(milestone.operation)
  if (milestone.nodeKind === 'request') {
    return clampText(milestone.request?.question || milestone.summary || '主会话协作请求', 64)
  }
  const claims = list(milestone.claims)
  if (claims.length) {
    const primary = claims.find((c) => !c.isCorroboration && !claimAuthoritySummary(c).onlyAi)
      ?? claims.find((c) => !c.isCorroboration)
      ?? claims[0]
    const h = humanizeClaim(primary)
    const composed = h.label ? `${h.label}：${h.text}` : h.text
    if (composed) return clampText(composed, 66)
  }
  const cleaned = cleanEpisodeSummary(milestone.summary, 66)
  if (cleaned.short) {
    const firstSentence = cleaned.short.split(/[。！？；]/)[0]?.trim()
    if (firstSentence && firstSentence.length >= 6) return clampText(firstSentence, 66)
    return clampText(cleaned.short, 66)
  }
  return clampText(milestone.sourceTitle || '工作记录', 66)
}

/**
 * 兜底解析事情发展脉络节点：
 * 优先使用后端返回的 `detail.milestones`；若前后端热更新存在版本差导致 `milestones` 缺失/为空，
 * 但 `episodes` / `timeline` / `evidence` / `claims` 有真实数据时，确定性降级拼装脉络节点，
 * 绝不把有数据的事情渲染成「暂无发展节点记录」。
 */
export function resolveMatterMilestones(detail) {
  const direct = list(detail?.milestones)
  if (direct.length) return direct

  const sourcesById = new Map(list(detail?.sources).map((s) => [s.id, s]))
  const allClaims = [
    ...list(detail?.claims?.contested),
    ...list(detail?.claims?.active),
    ...list(detail?.claims?.excluded),
  ]
  const allEvidence = list(detail?.evidence)
  const allRelations = list(detail?.relations)
  const episodes = list(detail?.episodes)
  const nodes = []

  if (episodes.length) {
    const evBySource = new Map()
    for (const ev of allEvidence) {
      const sid = ev.sourceId || ''
      if (!evBySource.has(sid)) evBySource.set(sid, [])
      evBySource.get(sid).push(ev)
    }
    const claimsBySource = new Map()
    for (const c of allClaims) {
      const sid = c.evidence?.[0]?.sourceId || ''
      if (!claimsBySource.has(sid)) claimsBySource.set(sid, [])
      claimsBySource.get(sid).push(c)
    }
    for (const ep of episodes) {
      const src = sourcesById.get(ep.sourceId)
      const epEvs = allEvidence.filter((e) => (
        (Array.isArray(e.episodeIds) && e.episodeIds.includes(ep.episodeId))
        || e.episodeId === ep.episodeId
        || (e.sourceId === ep.sourceId && Number.isFinite(e.sourceSeq) && Number.isFinite(ep.fromSeq) && Number.isFinite(ep.toSeq)
          && e.sourceSeq >= ep.fromSeq && e.sourceSeq <= ep.toSeq)
      ))
      const epEvIdSet = new Set(epEvs.map((e) => e.eventId ?? e.id))
      const epClaims = allClaims.filter((c) => (
        list(c.evidence).some((e) => (
          (Array.isArray(e.episodeIds) && e.episodeIds.includes(ep.episodeId))
          || e.episodeId === ep.episodeId
          || epEvIdSet.has(e.eventId)
        ))
      ))
      const occurredAt = ep.endedAt || ep.startedAt || ep.createdAt || detail?.matter?.updatedAt || ''
      const cwd = ep.cwd || (src?.metadata?.cwd ? String(src.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : '')
      nodes.push({
        id: ep.episodeId,
        nodeKind: ep.episodeKind === 'meeting' ? 'meeting' : 'session',
        sourceId: ep.sourceId,
        sourceTitle: ep.sourceTitle || src?.title || ep.title || ep.sourceId || '工作记录',
        sourceKind: ep.sourceKind || src?.kind || ep.episodeKind || 'session',
        cwd,
        hasAudio: Boolean(src?.audioUrl),
        audioUrl: src?.audioUrl ?? null,
        startedAt: ep.startedAt || occurredAt,
        endedAt: ep.endedAt || occurredAt,
        occurredAt,
        summary: ep.summary || '',
        claims: epClaims.length ? epClaims : (episodes.length === 1 ? (claimsBySource.get(ep.sourceId) ?? []) : []),
        relations: [],
        entities: {
          people: list(ep.people),
          domain: detail?.domain ? { id: detail.domain.domainId, name: detail.domain.name } : null,
          workspace: cwd,
        },
        relatedEvents: {
          coMatters: list(ep.coMatters),
          relations: [],
        },
        evidence: epEvs.length ? epEvs : (episodes.length === 1 ? (evBySource.get(ep.sourceId) ?? []) : []),
        importance: epClaims.some((c) => c.status === 'contested') ? 'conflict' : (epClaims.length ? 'milestone' : 'update'),
      })
    }
  } else if (list(detail?.timeline).length || allClaims.length || allEvidence.length) {
    const groups = new Map()
    for (const ev of allEvidence) {
      const sid = ev.sourceId || 'misc'
      if (!groups.has(sid)) groups.set(sid, { sourceId: sid, events: [], claims: [], summary: '' })
      groups.get(sid).events.push(ev)
    }
    for (const c of allClaims) {
      const sid = c.evidence?.[0]?.sourceId || 'misc'
      if (!groups.has(sid)) groups.set(sid, { sourceId: sid, events: [], claims: [], summary: '' })
      groups.get(sid).claims.push(c)
    }
    for (const g of groups.values()) {
      const src = sourcesById.get(g.sourceId)
      const times = [...g.events.map((e) => e.occurredAt || e.recordedAt), ...g.claims.map((c) => c.observedAt || c.createdAt)].filter(Boolean).sort()
      const occurredAt = times[times.length - 1] || detail?.matter?.updatedAt || ''
      const cwd = src?.metadata?.cwd ? String(src.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : ''
      nodes.push({
        id: `fallback:${g.sourceId}`,
        nodeKind: src?.kind === 'recording' ? 'meeting' : (g.sourceId === 'calibration:user' ? 'calibration' : 'session'),
        sourceId: g.sourceId,
        sourceTitle: src?.title || g.sourceId || '记录',
        sourceKind: src?.kind || 'session',
        cwd,
        hasAudio: Boolean(src?.audioUrl),
        audioUrl: src?.audioUrl ?? null,
        startedAt: times[0] || occurredAt,
        endedAt: occurredAt,
        occurredAt,
        summary: g.summary,
        claims: g.claims,
        relations: [],
        entities: {
          people: [],
          domain: detail?.domain ? { id: detail.domain.domainId, name: detail.domain.name } : null,
          workspace: cwd,
        },
        relatedEvents: { coMatters: [], relations: allRelations.filter((r) => r.otherKind !== 'person') },
        evidence: g.events,
        importance: g.claims.some((c) => c.status === 'contested') ? 'conflict' : (g.claims.length ? 'milestone' : 'update'),
      })
    }
  }

  nodes.sort((a, b) => String(a.occurredAt ?? a.startedAt ?? '').localeCompare(String(b.occurredAt ?? b.startedAt ?? '')))
  return nodes.map((n, idx) => ({
    ...n,
    index: idx,
    isOrigin: idx === 0 && nodes.length > 1,
    isLatest: idx === nodes.length - 1,
  }))
}

export function resolveRelatedMatters(detail) {
  const direct = list(detail?.relatedMatters)
  if (direct.length) return direct
  const byId = new Map()
  for (const r of list(detail?.relations)) {
    if (r?.otherKind !== 'matter' || !r.otherId) continue
    const existing = byId.get(r.otherId) ?? {
      matterId: r.otherId,
      id: r.otherId,
      title: r.otherLabel || r.otherId,
      lifecycleStatus: r.otherStatus || 'active',
      linkKinds: ['relation'],
      relations: [],
      sharedEpisodeIds: [],
      sharedEpisodeCount: 0,
    }
    existing.relations.push({ relationId: r.relationId, relationKind: r.relationKind, direction: r.direction, outcome: r.outcome, conditionText: r.conditionText })
    byId.set(r.otherId, existing)
  }
  return [...byId.values()]
}

/** 将当前有效断言整理为右栏「最新态势」三大聚焦分组（按权威度与新近度排序）。 */
export function buildMatterSnapshotBuckets(activeClaims, contestedClaims = []) {
  const rankClaim = (c) => {
    const auth = claimAuthoritySummary(c)
    const authScore = auth.onlyAi ? 0 : (AUTHORITY_META[auth.highest]?.rank ?? 1)
    const verifiedBonus = c.status === 'verified' ? 3 : 0
    return authScore * 10 + verifiedBonus
  }
  const byPriority = (a, b) => (
    rankClaim(b) - rankClaim(a)
    || String(b.observedAt ?? b.createdAt ?? '').localeCompare(String(a.observedAt ?? a.createdAt ?? ''))
  )
  const toItem = (c) => {
    const auth = claimAuthoritySummary(c)
    return {
      claim: c,
      humanized: humanizeClaim(c),
      auth,
      isAiOnly: auth.onlyAi,
      primaryEpisodeId: c.evidence?.[0]?.episodeId ?? null,
    }
  }
  const active = list(activeClaims)
  const urgent = active.filter((c) => ['risk', 'question'].includes(c.claimKind)).sort(byPriority).map(toItem)
  const decisions = active.filter((c) => ['decision', 'commitment', 'stance'].includes(c.claimKind)).sort(byPriority).map(toItem)
  const facts = active.filter((c) => ['fact', 'directive', 'rule', 'background'].includes(c.claimKind)).sort(byPriority).map(toItem)
  return {
    contestedCount: list(contestedClaims).length,
    urgent,
    decisions,
    facts,
  }
}

export function formatTokens(count) {
  const n = Number(count) || 0
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`
  return String(n)
}

export function formatPercent(ratio) {
  const n = Number(ratio)
  if (!Number.isFinite(n) || n <= 0) return '0%'
  return `${(n * 100).toFixed(1)}%`
}

export function formatDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '-'
  if (n < 1000) return `${Math.round(n)}ms`
  return `${(n / 1000).toFixed(1)}s`
}

export function formatClaimValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(formatClaimValue).filter(Boolean).join('、')
  if (typeof value === 'object') {
    return Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}: ${formatClaimValue(v)}`)
      .join(' · ')
  }
  return String(value)
}

/** 将同一 Matter 下的 contested 冲突断言按 attribute 分组，便于并列对比裁决。 */
export function groupContestedClaims(claims) {
  const map = new Map()
  for (const c of list(claims)) {
    const key = String(c?.attribute ?? '未命名槽位')
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(c)
  }
  return [...map.entries()].map(([attribute, items]) => ({ attribute, items }))
}

/** 计算一条 Claim 的最高权威级别以及是否仅来自 AI 自述。 */
export function claimAuthoritySummary(claim) {
  const evs = list(claim?.evidence)
  const authorities = [...new Set(evs.map((e) => e?.authority).filter(Boolean))]
  if (!authorities.length) return { highest: null, onlyAi: false, authorities: [] }
  authorities.sort((a, b) => (AUTHORITY_META[b]?.rank ?? 0) - (AUTHORITY_META[a]?.rank ?? 0))
  const onlyAi = authorities.every((a) => a === 'assistant_statement')
  return { highest: authorities[0], onlyAi, authorities }
}

export function attentionCopy(focus) {
  const action = focus?.suggestedAction
  return {
    oneLine: textOf(focus?.oneLine) || textOf(focus?.summary) || textOf(focus?.title) || '当前活跃事情',
    whyNow: textOf(focus?.whyNow) || '当前值得留意',
    nextStep: textOf(action?.text) || textOf(action) || '查看来龙去脉，核对原始依据。',
    actionLabel: textOf(action?.label) || '和主对话讨论',
  }
}

export function workspaceReference(type, object, { fields = {}, evidence = [], sources = [], revision, capturedAt = new Date().toISOString(), path = [], field = '' } = {}) {
  const id = textOf(object?.id ?? object?.matterId ?? object?.claimId ?? object?.eventId ?? object?.personId)
  if (!id || !type) throw new TypeError('引用需要对象类型和稳定 ID')
  const version = object?.version ?? object?.revision ?? revision ?? ''
  const title = textOf(object?.title || object?.label || object?.name || object?.attribute) || (type === 'stance' ? '我的看法' : id)
  const evidenceIds = list(object?.evidenceIds).map(String)
  const relevantEvidence = evidence.filter((entry) => evidenceIds.includes(String(entry.id ?? entry.eventId)))
  const sourceIds = new Set([...list(object?.sourceIds).map(String), ...relevantEvidence.map((entry) => String(entry.sourceId))])
  const relevantSources = sources.filter((entry) => sourceIds.has(String(entry.id)))
  const missingEvidenceIds = evidenceIds.filter((eid) => !relevantEvidence.some((entry) => String(entry.id ?? entry.eventId) === eid))
  const surfaceId = type + ':' + id + (field ? ':' + field : '')
  const content = textOf(object?.oneLine || object?.body || object?.statement || object?.summary || object?.content || object?.text || formatClaimValue(object?.value))
  const allFields = Object.fromEntries(Object.entries({ 标题: title, 内容: content, ...fields }).filter(([, value]) => textOf(value)))
  return {
    id: 'card:' + surfaceId,
    kind: 'card',
    surfaceId,
    itemId: type === 'matter' || type === 'item' ? id : null,
    sourceId: type === 'source' ? id : null,
    evidenceIds,
    missingEvidenceIds,
    version,
    title,
    text: Object.entries(allFields).map(([key, value]) => `${key}：${value}`).join('\n'),
    selectedText: '',
    location: { path: ['工作台', ...path, title], field, anchors: [] },
    context: [],
    fields: copy(allFields),
    snapshot: {
      capturedAt,
      objectRef: { type, id, revision: version, ...(field ? { field } : {}) },
      object: copy(object),
      fields: copy(allFields),
      evidence: relevantEvidence.map((entry) => evidenceSummary({ ...entry, id: entry.id ?? entry.eventId, text: entry.text ?? entry.content }, sources.find((s) => String(s.id) === String(entry.sourceId)))),
      sources: relevantSources.map(sourceSummary),
      missingEvidenceIds,
    },
  }
}

export function materialPatch(material, draft) {
  const target = material?.targetType
  if (target === 'person') {
    const patch = { label: draft.title.trim(), summary: draft.body.trim() }
    if (typeof draft.aliases === 'string') {
      patch.aliases = draft.aliases.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean)
    }
    return patch
  }
  if (target === 'project' || target === 'domain') {
    return { name: draft.title.trim(), definition: draft.body.trim() }
  }
  if (target === 'matter' || target === 'item') {
    return { title: draft.title.trim(), summary: draft.body.trim() }
  }
  return {
    title: draft.title.trim(),
    body: draft.body.trim(),
    scope: draft.scope.trim(),
    validFrom: draft.validFrom.trim() || null,
    validTo: draft.validTo.trim() || null,
  }
}

export function materialDraft(material = {}) {
  return {
    kind: material.kind || 'directive',
    title: textOf(material.title || material.label || material.name),
    body: textOf(material.body || material.definition || material.summary),
    aliases: Array.isArray(material.aliases) ? material.aliases.join('、') : '',
    scope: textOf(material.scope),
    validFrom: textOf(material.validFrom),
    validTo: textOf(material.validTo),
  }
}
