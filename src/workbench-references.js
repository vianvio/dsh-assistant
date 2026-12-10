/**
 * workbench-references —— 工作台引用引擎（纯函数，无 DOM、无网络）。
 *
 * 职责边界：
 *   · 本模块只根据**宿主返回的字段**组装引用对象与可读材料；不猜字段、不造来源。
 *   · 选区定位使用 UTF-16 偏移 + 精确文本 + 前后缀 + 局部上下文，可回放、可校验。
 *   · 引用对象形状见 docs/workbench-implementation-contract.md 的 Reference。
 *
 * 界面层（workbench-view.js）负责从 DOM 选区算出 field/start/end，本模块负责把
 * 它们变成稳定的引用 id、快照与提问材料。这样引用语义可以脱离浏览器单测。
 */

/** 引用类型。 */
export const REFERENCE_CARD = 'card'
export const REFERENCE_SELECTION = 'selection'

/** 卡片引用 id 的稳定前缀（重挂载/刷新后仍能去重）。 */
export function cardReferenceId(itemId) {
  return `card:${String(itemId)}`
}

/** FNV-1a 32 位 → base36；只用于生成稳定短 id，不承担安全用途。 */
export function hashText(text) {
  let hash = 2166136261
  const source = String(text ?? '')
  for (let index = 0; index < source.length; index += 1) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 16777619)
  }
  return (hash >>> 0).toString(36)
}

/** 文本安全化：null/undefined → ''，对象不进入可读材料。 */
export function textOf(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 只序列化简单值，未知对象不编造内容。 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 对未知对象的展示：已知原始值按键值列出，其余忽略（不猜深层结构）。 */
export function primitiveEntries(value) {
  if (!isPlainObject(value)) return []
  return Object.entries(value)
    .filter(([, entry]) => ['string', 'number', 'boolean'].includes(typeof entry))
    .map(([key, entry]) => [key, String(entry)])
}

/** 时间：只做展示，不做推测。ISO 输入按本地时区格式化为“YYYY-MM-DD HH:mm”。 */
export function formatDateTime(value, timezone) {
  const text = textOf(value)
  if (!text) return ''
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone || undefined,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(date)
    const get = (type) => parts.find((part) => part.type === type)?.value ?? ''
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
  } catch {
    return text
  }
}

/** 时间：HH:MM:SS（本地系统时区）。无效输入返回原字符串或空串，绝不返回 undefined。 */
export function formatClock(value, timezone) {
  if (value === null || value === undefined || value === '') return ''
  const date = value instanceof Date ? value : typeof value === 'number' ? new Date(value) : new Date(String(value))
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : ''
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone || undefined,
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(date)
  } catch {
    return typeof value === 'string' ? value : ''
  }
}

/**
 * 来源 chip 的时间：
 *   · 与“当前工作台日期”同一天 → HH:mm
 *   · 不是同一天 → MM-DD HH:mm
 * 日期比较按工作台 timezone，不按浏览器本地时区。
 */
export function formatEvidenceChipTime(value, now = new Date(), timezone) {
  const text = textOf(value)
  if (!text) return ''
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  const nowDate = now instanceof Date ? now : new Date(now)
  try {
    const clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || undefined,
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date)
    const day = formatDate(text, timezone)
    const today = Number.isNaN(nowDate.getTime()) ? '' : formatDate(nowDate.toISOString(), timezone)
    if (!day || !today) return clock
    return day === today ? clock : `${day.slice(5)} ${clock}`
  } catch {
    // 非法时区/极端环境：退回已有的格式化，不把 undefined 写进 chip。
    return formatDateTime(text, timezone).slice(-5) || text
  }
}

/** 只有 task / question 完成时划掉标题；事实、决策等即使 status=done 也不表示“任务完成”。 */
export function shouldStrikeThroughTitle(item) {
  return item?.status === 'done' && (item?.type === 'task' || item?.type === 'question')
}

/** 日期：YYYY-MM-DD（用于 planDate/dueDate）。 */
export function formatDate(value, timezone) {
  const text = textOf(value)
  if (!text) return ''
  // 合同允许日期是纯日期（YYYY-MM-DD）。这种值没有时区语义，按原样展示，
  // 避免在负时区被 new Date 解析成前一天。
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || undefined,
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date)
  } catch {
    return text
  }
}

/** 事项的已知字段（合同 Item），顺序固定，缺省留空。 */
export const ITEM_STATUS_LABELS = Object.freeze({
  open: '待开始',
  in_progress: '进行中',
  implemented: '已实现',
  done: '已完成',
  waiting: '等待他人',
  uncertain: '待确认',
})

export const ITEM_TYPE_LABELS = Object.freeze({
  task: '任务',
  decision: '决策',
  fact: '事实',
  risk: '风险',
  question: '疑问',
  idea: '想法',
})

export const PRIORITY_LABELS = Object.freeze({
  high: '高',
  normal: '常规',
  low: '低',
})

export const SOURCE_KIND_LABELS = Object.freeze({
  session: '会话',
  recording: '录音',
})

/** 事项里能读给人看的字段；只取合同定义的键。 */
export function itemFields(item, { timezone } = {}) {
  if (!isPlainObject(item)) return {}
  const fields = {
    标题: textOf(item.title),
    类型: ITEM_TYPE_LABELS[item.type] ?? textOf(item.type),
    状态: ITEM_STATUS_LABELS[item.status] ?? textOf(item.status),
    优先级: PRIORITY_LABELS[item.priority] ?? textOf(item.priority),
    项目: textOf(item.project),
    负责人: textOf(item.owner),
    计划处理日: formatDate(item.planDate, timezone),
    截止日: formatDate(item.dueDate, timezone),
    摘要: textOf(item.summary),
    版本: item.version === undefined ? '' : String(item.version),
    更新时间: formatDateTime(item.updatedAt, timezone),
  }
  const overrides = primitiveEntries(item.userOverrides)
  if (overrides.length) fields.用户修正 = overrides.map(([key, value]) => `${key}=${value}`).join('；')
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ''))
}

/** 来源的已知字段（合同 Source）；metadata 只展示原始值。 */
export function sourceSummary(source) {
  if (!isPlainObject(source)) return null
  const summary = {
    id: textOf(source.id),
    kind: textOf(source.kind),
    kindLabel: SOURCE_KIND_LABELS[source.kind] ?? textOf(source.kind),
    title: textOf(source.title),
    status: textOf(source.status),
    version: source.version === undefined ? '' : String(source.version),
    discoveredAt: textOf(source.discoveredAt),
    occurredAt: textOf(source.occurredAt),
    updatedAt: textOf(source.updatedAt),
    ingestedSeq: source.ingestedSeq === undefined ? '' : String(source.ingestedSeq),
    analyzedSeq: source.analyzedSeq === undefined ? '' : String(source.analyzedSeq),
    error: textOf(source.error),
    metadata: primitiveEntries(source.metadata),
  }
  return summary
}

/** 证据的已知字段（合同 Evidence）。 */
export function evidenceSummary(evidence, source) {
  if (!isPlainObject(evidence)) return null
  const locator = isPlainObject(evidence.locator) ? evidence.locator : {}
  const parts = []
  if (locator.sessionId) parts.push(`会话 ${locator.sessionId}`)
  if (locator.fromSeq !== undefined || locator.toSeq !== undefined) {
    parts.push(`seq ${locator.fromSeq ?? '?'}–${locator.toSeq ?? '?'}`)
  }
  if (locator.startMs !== undefined || locator.endMs !== undefined) {
    // 这是录音内偏移，不是钟表时间；显式标注，避免和 occurredAt 的 HH:mm 混淆。
    parts.push(`录音偏移 ${formatMs(locator.startMs)}–${formatMs(locator.endMs)}`)
  }
  return {
    id: textOf(evidence.id),
    sourceId: textOf(evidence.sourceId),
    version: evidence.version === undefined ? '' : String(evidence.version),
    role: textOf(evidence.role),
    title: textOf(evidence.title),
    text: textOf(evidence.text),
    occurredAt: textOf(evidence.occurredAt),
    locator,
    locatorLabel: parts.join(' · '),
    source: sourceSummary(source),
  }
}

function formatMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < 0) return textOf(value) || '?'
  const total = Math.floor(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  const hours = Math.floor(minutes / 60)
  const mm = String(minutes % 60).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

/** 段落定位：sourceId + seq / 时间范围 / 会话 id，只拼已有字段。 */
export function evidenceLocatorText(evidence) {
  const summary = evidenceSummary(evidence)
  return summary ? summary.locatorLabel : ''
}

/** 把证据 id 解析为“可读依据”列表；缺失的证据不伪造，标注即可。 */
export function describeEvidenceIds(ids, evidenceById = {}, sourceById = {}) {
  const lines = []
  for (const id of Array.isArray(ids) ? ids : []) {
    const evidence = evidenceById[id]
    if (!evidence) {
      lines.push({ id: String(id), missing: true, text: `依据 ${id}（宿主快照未包含）` })
      continue
    }
    const summary = evidenceSummary(evidence, sourceById[evidence.sourceId])
    const sourceLine = summary.source
      ? `来源：${summary.source.title || summary.source.id} · ${summary.source.kindLabel} · 状态 ${summary.source.status || '未知'}`
      : `来源：${summary.sourceId || '未知'}`
    lines.push({
      id: summary.id,
      missing: false,
      text: [
        summary.title ? `标题：${summary.title}` : '',
        summary.role ? `角色：${summary.role}` : '',
        summary.occurredAt ? `发生时间：${formatDateTime(summary.occurredAt)}` : '',
        summary.locatorLabel ? `定位：${summary.locatorLabel}` : '',
        sourceLine,
        summary.text ? `原文：“${summary.text}”` : '',
      ].filter(Boolean).join('\n'),
      summary,
    })
  }
  return lines
}

/** 组装整卡引用的快照：事项 + 证据 + 来源，全部来自宿主字段。 */
export function referenceSnapshot(item, evidenceById = {}, sourceById = {}, { timezone } = {}) {
  const evidenceIds = Array.isArray(item?.evidenceIds) ? item.evidenceIds.map(String) : []
  const missingEvidenceIds = evidenceIds.filter((id) => !evidenceById[id])
  const evidence = evidenceIds
    .map((id) => evidenceById[id])
    .filter(Boolean)
    .map((entry) => evidenceSummary(entry, sourceById[entry.sourceId]))
  const sourceIds = [...new Set(evidence.map((entry) => entry.sourceId).filter(Boolean))]
  const sources = sourceIds
    .map((id) => sourceSummary(sourceById[id]))
    .filter(Boolean)
  return {
    capturedAt: new Date().toISOString(),
    item: {
      id: textOf(item?.id),
      type: textOf(item?.type),
      title: textOf(item?.title),
      summary: textOf(item?.summary),
      project: textOf(item?.project),
      status: textOf(item?.status),
      priority: textOf(item?.priority),
      planDate: textOf(item?.planDate),
      dueDate: textOf(item?.dueDate),
      owner: textOf(item?.owner),
      version: item?.version,
      updatedAt: textOf(item?.updatedAt),
      userOverrides: isPlainObject(item?.userOverrides) ? { ...item.userOverrides } : {},
    },
    fields: itemFields(item, { timezone }),
    evidence,
    sources,
    missingEvidenceIds,
  }
}

/** 整卡引用。 */
export function makeCardReference(item, context = {}) {
  const { evidenceById = {}, sourceById = {}, timezone, path } = context
  const fields = itemFields(item, { timezone })
  const text = Object.entries(fields)
    .map(([key, value]) => `${key}：${value}`)
    .join('\n')
  const evidenceIds = Array.isArray(item?.evidenceIds) ? item.evidenceIds.map(String) : []
  const title = textOf(item?.title) || textOf(item?.id) || '未命名事项'
  const snapshot = referenceSnapshot(item, evidenceById, sourceById, { timezone })
  const missingEvidenceIds = snapshot.missingEvidenceIds
  return {
    id: cardReferenceId(item?.id),
    kind: REFERENCE_CARD,
    itemId: textOf(item?.id),
    sourceId: '',
    evidenceIds,
    missingEvidenceIds,
    version: item?.version === undefined ? '' : String(item.version),
    title,
    text: missingEvidenceIds.length
      ? `${text}\n缺失依据：${missingEvidenceIds.length} 条（未加载，引用材料不完整）`
      : text,
    selectedText: '',
    location: { path: Array.isArray(path) ? path : ['工作台', '事项', title], field: '', anchors: [] },
    context: [],
    fields,
    snapshot,
  }
}

/**
 * 选区引用。surface 由界面层给出：
 * { itemId, sourceId, evidenceIds, title, version, path, fields, snapshot }
 * anchors 由界面层按 DOM 字段算出：
 * { field, label, start, end, offsetUnit:'utf16', exact, prefix, suffix, before, after }
 */
export function makeSelectionReference(surface, anchors) {
  const list = normalizeAnchors(anchors)
  if (!list.length) return null
  const text = list.map((anchor) => anchor.exact).join('\n')
  if (!text.trim()) return null
  const surfaceId = textOf(surface?.surfaceId) || textOf(surface?.itemId) || textOf(surface?.sourceId) || textOf(surface?.id) || 'surface'
  const signature = JSON.stringify([
    textOf(surface?.version),
    list.map((anchor) => [anchor.field, anchor.start, anchor.end, anchor.exact]),
  ])
  const path = Array.isArray(surface?.path) ? surface.path : ['工作台']
  return {
    id: `selection:${surfaceId}:${hashText(signature)}`,
    kind: REFERENCE_SELECTION,
    surfaceId: textOf(surface?.surfaceId),
    itemId: textOf(surface?.itemId),
    sourceId: textOf(surface?.sourceId),
    evidenceIds: Array.isArray(surface?.evidenceIds) ? surface.evidenceIds.map(String) : [],
    version: textOf(surface?.version),
    title: textOf(surface?.title) || text,
    text,
    selectedText: text,
    location: {
      path,
      field: list[0].field,
      offsets: list.map((anchor) => ({
        field: anchor.field,
        label: anchor.label,
        start: anchor.start,
        end: anchor.end,
        offsetUnit: anchor.offsetUnit,
        exact: anchor.exact,
      })),
      anchors: list,
    },
    context: list.map((anchor) => ({
      label: anchor.label,
      before: anchor.before,
      selected: anchor.exact,
      after: anchor.after,
    })),
    fields: isPlainObject(surface?.fields) ? { ...surface.fields } : {},
    snapshot: surface?.snapshot ? cloneJson(surface.snapshot) : null,
  }
}

/** 规范选区锚点：夹住范围、丢弃空选区、统一 offsetUnit。 */
export function normalizeAnchors(anchors) {
  if (!Array.isArray(anchors)) return []
  return anchors
    .map((anchor) => {
      const exact = textOf(anchor?.exact)
      if (!exact.trim()) return null
      const start = Number.isFinite(Number(anchor?.start)) ? Math.max(0, Math.trunc(Number(anchor.start))) : 0
      const end = Number.isFinite(Number(anchor?.end)) ? Math.max(start, Math.trunc(Number(anchor.end))) : start + exact.length
      return {
        field: textOf(anchor?.field),
        label: textOf(anchor?.label),
        start,
        end,
        offsetUnit: 'utf16',
        exact,
        prefix: textOf(anchor?.prefix),
        suffix: textOf(anchor?.suffix),
        before: textOf(anchor?.before),
        after: textOf(anchor?.after),
      }
    })
    .filter(Boolean)
}

/** 依据已知字段生成“位置路径”文本。 */
export function pathText(path) {
  return (Array.isArray(path) ? path : []).map(textOf).filter(Boolean).join(' / ')
}

/** 引用的可读材料（预览与持久化材料共用）。 */
export function readableReference(reference) {
  if (!isPlainObject(reference)) return ''
  const selection = reference.kind === REFERENCE_SELECTION
  const lines = []
  lines.push(selection ? '【用户重点选文】' : '【整卡材料】')
  lines.push(selection ? textOf(reference.selectedText || reference.text) : textOf(reference.title))
  if (!selection) lines.push(textOf(reference.text))
  const path = pathText(reference.location?.path)
  if (path) lines.push(`位置：${path}`)
  const anchors = Array.isArray(reference.location?.anchors) ? reference.location.anchors : []
  if (anchors.length) {
    lines.push(`选区定位：${anchors.map((anchor) => `${anchor.label || anchor.field}@${anchor.start}:${anchor.end} (${anchor.offsetUnit || 'utf16'})`).join(' / ')}`)
  }
  const fields = isPlainObject(reference.fields) ? reference.fields : {}
  const fieldLines = Object.entries(fields).filter(([, value]) => textOf(value) !== '')
  if (fieldLines.length) {
    lines.push(`字段：${fieldLines.map(([key, value]) => `${key}=${textOf(value)}`).join('；')}`)
  }
  if (Array.isArray(reference.context) && reference.context.length) {
    lines.push('辅助上下文（仅用于理解选文）：')
    for (const entry of reference.context) {
      lines.push(`${textOf(entry.label)}：${textOf(entry.before)}【重点】${textOf(entry.selected)}【/重点】${textOf(entry.after)}`)
    }
  }
  const snapshot = isPlainObject(reference.snapshot) ? reference.snapshot : null
  if (snapshot) {
    const version = reference.version || (snapshot.item?.version === undefined ? '' : String(snapshot.item.version))
    lines.push(`快照：版本 ${version || '未知'} · 采集 ${formatDateTime(snapshot.capturedAt)}`)
    const evidence = Array.isArray(snapshot.evidence) ? snapshot.evidence : []
    for (const entry of evidence) {
      const head = [entry.title || entry.id, entry.role, entry.occurredAt ? formatDateTime(entry.occurredAt) : '', entry.locatorLabel]
        .filter(Boolean).join(' · ')
      const source = entry.source
        ? `来源：${entry.source.title || entry.source.id}（${entry.source.kindLabel} · ${entry.source.status || '状态未知'}）`
        : ''
      lines.push(`依据：${head}`)
      if (source) lines.push(source)
      if (entry.text) lines.push(`原文：“${entry.text}”`)
    }
    const sources = Array.isArray(snapshot.sources) ? snapshot.sources : []
    for (const source of sources) {
      const detail = [source.title || source.id, source.kindLabel, source.status, source.occurredAt ? formatDateTime(source.occurredAt) : '']
        .filter(Boolean).join(' · ')
      lines.push(`来源：${detail || source.id}`)
      if (source.error) lines.push(`来源错误：${source.error}`)
    }
    const missing = Array.isArray(snapshot.missingEvidenceIds)
      ? snapshot.missingEvidenceIds
      : Array.isArray(reference.missingEvidenceIds) ? reference.missingEvidenceIds : []
    if (missing.length) lines.push(`缺失依据：${missing.length} 条未加载，引用材料不完整（${missing.map(String).join('、')}）`)
  }
  return lines.filter((line) => line !== '').join('\n')
}

/** 提问材料：引用优先，明确写清选区与出处，不携带界面状态。 */
export function bundleText(references, { includeMarkers = true } = {}) {
  const list = Array.isArray(references) ? references.filter(isPlainObject) : []
  if (!list.length) return ''
  const ordered = [...list].sort((left, right) => Number(right.kind === REFERENCE_SELECTION) - Number(left.kind === REFERENCE_SELECTION))
  const lines = ['以下为引用资料。优先关注明确选中的文字，其余内容用于理解背景。', '']
  ordered.forEach((reference, index) => {
    if (includeMarkers) {
      lines.push(`[引用 id:${textOf(reference.id)}；类型:${textOf(reference.kind)}；事项:${textOf(reference.itemId) || '无'}；版本:${textOf(reference.version) || '未知'}]`)
    }
    lines.push(`${index + 1}. ${readableReference(reference)}`)
    lines.push('')
    if (includeMarkers) lines.push('[/引用]')
    lines.push('')
  })
  return lines.join('\n').trimEnd()
}

/** 引用去重 id。 */
export function referenceKey(reference) {
  if (!isPlainObject(reference)) return ''
  if (textOf(reference.id)) return textOf(reference.id)
  if (reference.kind === REFERENCE_CARD) return cardReferenceId(reference.itemId)
  return `selection:${textOf(reference.itemId) || textOf(reference.sourceId)}:${hashText(JSON.stringify([
    reference.version, reference.location?.anchors, reference.text,
  ]))}`
}

/** 往引用篮里加一条；返回新增的引用或 null（重复）。 */
export function appendReference(references, reference) {
  const list = Array.isArray(references) ? references.slice() : []
  const key = referenceKey(reference)
  if (!key) return { references: list, added: null }
  if (list.some((entry) => referenceKey(entry) === key)) return { references: list, added: null }
  const next = { ...cloneJson(reference), id: key }
  list.push(next)
  return { references: list, added: next }
}

/** 移除一条引用。 */
export function removeReference(references, id) {
  return (Array.isArray(references) ? references : []).filter((reference) => referenceKey(reference) !== id)
}

/** 卡片引用是否过期：事项版本变了就提示用户更新快照，而不是悄悄改旧引用。 */
export function isReferenceStale(reference, item) {
  if (!isPlainObject(reference) || !isPlainObject(item)) return false
  if (reference.kind !== REFERENCE_CARD) return false
  if (textOf(reference.itemId) !== textOf(item.id)) return false
  return textOf(reference.version) !== (item.version === undefined ? '' : String(item.version))
}

/** 用最新事项刷新整卡引用；选区引用不自动改（选区文本必须保持不变）。 */
export function refreshCardReference(reference, item, context = {}) {
  if (reference?.kind !== REFERENCE_CARD) return reference
  const fresh = makeCardReference(item, context)
  return { ...fresh, id: referenceKey(reference) }
}

/** 引用篮计数：整卡 / 选区。 */
export function referenceCounts(references) {
  const list = Array.isArray(references) ? references : []
  const cards = list.filter((reference) => reference?.kind === REFERENCE_CARD).length
  return { total: list.length, cards, selections: list.length - cards }
}

/** 引用对象的浅校验：服务端回传的历史引用也走这里，坏数据不渲染成正常引用。 */
export function isValidReference(reference) {
  if (!isPlainObject(reference)) return false
  if (![REFERENCE_CARD, REFERENCE_SELECTION].includes(reference.kind)) return false
  if (!textOf(reference.id).trim()) return false
  // 宿主会校验 title/text（selection 还要求 selectedText）；形状不全的历史引用不渲染成正常引用。
  if (!textOf(reference.title).trim()) return false
  if (!textOf(reference.text).trim()) return false
  if (reference.kind === REFERENCE_SELECTION && !textOf(reference.selectedText || reference.text).trim()) return false
  return true
}

/** 本地持久化草稿：只留字符串，避免把 DOM 状态写进服务端。 */
export function normalizeDraft(value) {
  return typeof value === 'string' ? value : ''
}

function cloneJson(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}
