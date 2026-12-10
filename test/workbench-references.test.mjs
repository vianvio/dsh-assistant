import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ITEM_STATUS_LABELS,
  SOURCE_KIND_LABELS,
  appendReference,
  bundleText,
  cardReferenceId,
  describeEvidenceIds,
  evidenceSummary,
  formatClock,
  formatDate,
  formatDateTime,
  formatEvidenceChipTime,
  hashText,
  isReferenceStale,
  isValidReference,
  itemFields,
  makeCardReference,
  makeSelectionReference,
  normalizeAnchors,
  normalizeDraft,
  readableReference,
  referenceCounts,
  referenceKey,
  refreshCardReference,
  removeReference,
  shouldStrikeThroughTitle,
  sourceSummary,
} from '../src/workbench-references.js'

const item = {
  id: 'item-1',
  type: 'task',
  title: '确认发布清单',
  summary: '兼容性一项还没确认。',
  project: '发布',
  status: 'open',
  planDate: '2026-11-10T01:00:00.000Z',
  dueDate: '2026-11-11T10:00:00.000Z',
  owner: '我',
  priority: 'high',
  evidenceIds: ['ev-1'],
  version: 3,
  updatedAt: '2026-11-09T08:30:00.000Z',
  userOverrides: { planDate: '2026-11-10' },
}

const evidence = {
  id: 'ev-1',
  sourceId: 'src-1',
  version: 2,
  text: '兼容性验证今天先不要合入。',
  role: 'assistant',
  occurredAt: '2026-11-09T08:28:00.000Z',
  locator: { sessionId: 'sess-alpha', fromSeq: 120, toSeq: 124 },
}

const source = {
  id: 'src-1',
  kind: 'session',
  title: '发布协作会话',
  version: 4,
  discoveredAt: '2026-11-09T08:00:00.000Z',
  occurredAt: '2026-11-09T08:20:00.000Z',
  updatedAt: '2026-11-09T08:30:00.000Z',
  status: 'analyzed',
  metadata: { workspace: '/Users/example/project', nested: { ignored: true }, count: 3 },
  ingestedSeq: 124,
  analyzedSeq: 124,
}

function context() {
  return { evidenceById: { 'ev-1': evidence }, sourceById: { 'src-1': source }, timezone: 'Asia/Shanghai' }
}

test('整卡引用只使用合同字段，并带可读快照', () => {
  const reference = makeCardReference(item, context())
  assert.equal(reference.id, cardReferenceId('item-1'))
  assert.equal(reference.kind, 'card')
  assert.equal(reference.itemId, 'item-1')
  assert.equal(reference.version, '3')
  assert.deepEqual(reference.evidenceIds, ['ev-1'])
  assert.match(reference.text, /标题：确认发布清单/)
  assert.match(reference.text, /状态：待开始/)
  assert.match(reference.text, /计划处理日：2026-11-10/)
  assert.match(reference.text, /用户修正：planDate=2026-11-10/)
  assert.equal(reference.snapshot.evidence.length, 1)
  assert.equal(reference.snapshot.sources.length, 1)
  assert.equal(reference.snapshot.sources[0].title, '发布协作会话')

  const readable = readableReference(reference)
  assert.match(readable, /【整卡材料】/)
  assert.match(readable, /来源：发布协作会话（会话 · analyzed）/)
  assert.match(readable, /原文：“兼容性验证今天先不要合入。”/)
  assert.match(readable, /快照：版本 3/)
  assert.match(readable, /会话 sess-alpha · seq 120–124/)
})

test('来源只渲染已知字段，metadata 里嵌套对象不会被编造成文本', () => {
  const summary = sourceSummary(source)
  assert.equal(summary.kindLabel, SOURCE_KIND_LABELS.session)
  assert.deepEqual(summary.metadata, [['workspace', '/Users/example/project'], ['count', '3']])
  assert.equal(JSON.stringify(summary).includes('ignored'), false)

  const reference = makeCardReference(item, context())
  assert.equal(JSON.stringify(reference).includes('ignored'), false)
  assert.equal(reference.snapshot.sources[0].metadata.some(([key]) => key === 'nested'), false)
})

test('选区引用保留精确文本、UTF-16 偏移与局部上下文', () => {
  const full = '发布清单只差兼容性验证，明天上午一起看。'
  const start = full.indexOf('兼容性')
  const end = start + '兼容性验证'.length
  const reference = makeSelectionReference({
    itemId: 'item-1',
    title: '确认发布清单',
    version: '3',
    path: ['工作台', '事项', '确认发布清单'],
    fields: { 摘要: full },
    snapshot: { capturedAt: '2026-11-09T00:00:00.000Z', item: null, evidence: [], sources: [], fields: {} },
  }, [{
    field: 'summary',
    label: '摘要',
    start,
    end,
    offsetUnit: 'utf16',
    exact: full.slice(start, end),
    prefix: full.slice(0, start),
    suffix: full.slice(end),
    before: full.slice(Math.max(0, start - 100), start),
    after: full.slice(end, end + 100),
  }])
  assert.equal(reference.kind, 'selection')
  assert.equal(reference.selectedText, '兼容性验证')
  assert.equal(reference.text, '兼容性验证')
  assert.equal(reference.location.path.join('/'), '工作台/事项/确认发布清单')
  assert.deepEqual(reference.location.offsets.map((offset) => [offset.field, offset.start, offset.end, offset.offsetUnit]), [['summary', start, end, 'utf16']])
  assert.equal(reference.location.path.length, 3)
  assert.match(reference.id, /^selection:item-1:/)
  assert.match(readableReference(reference), /完整选区|重点|辅助上下文/)
  assert.match(readableReference(reference), /摘要@\d+:\d+ \(utf16\)/)
})

test('同一选区生成稳定 id，重复加入不会复制引用', () => {
  const meta = {
    itemId: 'item-1', title: '确认发布清单', version: '3', path: ['工作台'],
    fields: { 摘要: 'abcdef' }, snapshot: { capturedAt: 'x', item: null, evidence: [], sources: [], fields: {} },
  }
  const anchors = [{ field: 'summary', label: '摘要', start: 1, end: 3, exact: 'bc' }]
  const first = makeSelectionReference(meta, anchors)
  const second = makeSelectionReference(meta, anchors.map((anchor) => ({ ...anchor })))
  assert.equal(first.id, second.id)
  const one = appendReference([], first)
  assert.equal(one.references.length, 1)
  const two = appendReference(one.references, second)
  assert.equal(two.references.length, 1)
  assert.equal(two.added, null)

  const other = appendReference(one.references, makeSelectionReference(meta, [{ field: 'summary', label: '摘要', start: 2, end: 5, exact: 'cde' }]))
  assert.equal(other.references.length, 2)
  assert.deepEqual(referenceCounts(other.references), { total: 2, cards: 0, selections: 2 })
})

test('bundleText 优先选文、写清定位，更新快照不改变选区', () => {
  const card = makeCardReference(item, context())
  const selection = makeSelectionReference({
    itemId: 'item-1', title: item.title, version: '3', fields: { 标题: item.title },
    snapshot: { capturedAt: 'x', item: null, evidence: [], sources: [], fields: {} },
  }, [{ field: 'title', label: '标题', start: 0, end: 2, exact: '确认', before: '', after: '发布清单' }])
  const text = bundleText([card, selection])
  assert.match(text, /优先关注明确选中的文字/)
  const selectionIndex = text.indexOf('【用户重点选文】')
  const cardIndex = text.indexOf('【整卡材料】')
  assert.ok(selectionIndex > -1 && selectionIndex < cardIndex)
  assert.match(text, /选区定位：标题@0:2 \(utf16\)/)
  assert.match(text, /局部上下文|辅助上下文/)
  assert.match(text, /\[引用 id:card:item-1；类型:card/)

  const markerless = bundleText([card, selection], { includeMarkers: false })
  assert.equal(markerless.includes('[引用 id:'), false)

  const refreshed = refreshCardReference(card, { ...item, version: 4 }, context())
  assert.equal(refreshed.id, card.id)
  assert.equal(refreshed.version, '4')
  assert.equal(selection.version, '3')
})

test('过期判断只针对整卡引用，并且按版本比较', () => {
  const reference = makeCardReference(item, context())
  assert.equal(isReferenceStale(reference, item), false)
  assert.equal(isReferenceStale(reference, { ...item, version: 4 }), true)
  const selection = makeSelectionReference({ itemId: 'item-1', version: '3', fields: {}, snapshot: null }, [{ field: 'title', label: '标题', start: 0, end: 1, exact: '确' }])
  assert.equal(isReferenceStale(selection, { ...item, version: 99 }), false)
})

test('来源 chip 日期：同日 HH:mm，异日 MM-DD HH:mm（按工作台时区）', () => {
  const now = new Date('2026-11-10T00:10:00.000Z') // 北京 08:10
  assert.equal(formatEvidenceChipTime('2026-11-10T00:02:00.000Z', now, 'Asia/Shanghai'), '08:02')
  assert.equal(formatEvidenceChipTime('2026-10-10T02:54:00.000Z', now, 'Asia/Shanghai'), '10-10 10:54')
  // 日期边界：UTC 仍是 11-09，但工作台时区已到 11-10。
  assert.equal(formatEvidenceChipTime('2026-11-09T16:30:00.000Z', now, 'Asia/Shanghai'), '00:30')
  assert.equal(formatEvidenceChipTime('not-a-date', now, 'Asia/Shanghai'), 'not-a-date')
  assert.equal(formatEvidenceChipTime('', now, 'Asia/Shanghai'), '')
})

test('录音 locator 标成录音偏移，不冒充钟表时间', () => {
  const recordingEvidence = {
    ...evidence,
    locator: { fromSeq: 3, toSeq: 3, startMs: 626630, endMs: 785680 },
  }
  assert.equal(evidenceSummary(recordingEvidence).locatorLabel, 'seq 3–3 · 录音偏移 10:26–13:05')
  assert.equal(evidenceSummary(evidence).locatorLabel, '会话 sess-alpha · seq 120–124')
})

test('只有 task/question 的 done 划掉标题', () => {
  assert.equal(shouldStrikeThroughTitle({ type: 'task', status: 'done' }), true)
  assert.equal(shouldStrikeThroughTitle({ type: 'question', status: 'done' }), true)
  for (const type of ['fact', 'decision', 'risk', 'idea', 'task']) {
    assert.equal(shouldStrikeThroughTitle({ type, status: type === 'task' ? 'open' : 'done' }), false)
  }
})

test('证据缺失不会被伪造成内容', () => {
  const lines = describeEvidenceIds(['ev-1', 'ev-missing'], { 'ev-1': evidence }, { 'src-1': source })
  assert.equal(lines.length, 2)
  assert.equal(lines[0].missing, false)
  assert.match(lines[0].text, /发布协作会话/)
  assert.equal(lines[1].missing, true)
  assert.match(lines[1].text, /宿主快照未包含/)
})

test('formatClock 对无效时间返回空态/原文本，不产生 undefined', () => {
  assert.equal(formatClock(null), '')
  assert.equal(formatClock(undefined), '')
  assert.equal(formatClock(''), '')
  assert.equal(formatClock('not-a-date'), 'not-a-date')
  assert.equal(formatClock({ time: 1 }), '')
  assert.match(formatClock(1762704000000), /^\d{2}:\d{2}:\d{2}$/)
  assert.match(formatClock('2026-11-09T16:30:00.000Z'), /^\d{2}:\d{2}:\d{2}$/)
  assert.equal(formatClock('2026-11-09T10:30:00.000Z', 'Asia/Shanghai'), '18:30:00')
  assert.equal(formatClock('2026-11-09T10:30:00.000Z', 'UTC'), '10:30:00')
})

test('时间与字段格式化固定按给定时区', () => {
  assert.equal(formatDate('2026-11-09T16:30:00.000Z', 'Asia/Shanghai'), '2026-11-10')
  assert.equal(formatDateTime('2026-11-09T16:30:00.000Z', 'Asia/Shanghai'), '2026-11-10 00:30')
  const fields = itemFields(item, { timezone: 'Asia/Shanghai' })
  assert.equal(fields['状态'], ITEM_STATUS_LABELS.open)
  assert.equal(fields['更新时间'], '2026-11-09 16:30')
  assert.equal('不存在的字段' in fields, false)
})

test('引用对象校验、去重与裁剪只接受明确的形状', () => {
  assert.equal(isValidReference(null), false)
  assert.equal(isValidReference({ id: 'x', kind: 'wat' }), false)
  assert.equal(isValidReference({ id: 'x', kind: 'card', title: '标题', text: '内容' }), true)
  assert.equal(isValidReference({ id: 'x', kind: 'card' }), false)
  assert.equal(isValidReference({ id: 'x', kind: 'selection', title: '标题', text: '文字', selectedText: '  ' }), false)
  assert.equal(isValidReference({ id: 'x', kind: 'selection', title: '标题', text: '文字', selectedText: '文字' }), true)

  const refs = [
    { id: 'a', kind: 'card', itemId: '1' },
    { id: 'b', kind: 'selection', selectedText: 'x', itemId: '1' },
    { id: 'c', kind: 'card', itemId: '2' },
  ]
  assert.equal(referenceCounts(refs).cards, 2)
  assert.equal(removeReference(refs, 'b').length, 2)
  assert.equal(referenceKey(refs[0]), 'a')
})

test('hash 稳定；null 输入不会变成字符串 null', () => {
  assert.equal(hashText('同样的文字'), hashText('同样的文字'))
  assert.notEqual(hashText('a'), hashText('b'))
  assert.equal(normalizeDraft(undefined), '')
  assert.equal(normalizeDraft(42), '')
  assert.equal(normalizeDraft({}), '')
  assert.equal(normalizeDraft(null), '')
  assert.equal(normalizeDraft('草稿'), '草稿')
  assert.deepEqual(normalizeAnchors([{ field: 'x', start: -4, end: 2, exact: '  ' }, { field: 'x', start: 1, end: 2, exact: '好' }]), [{
    field: 'x', label: '', start: 1, end: 2, offsetUnit: 'utf16', exact: '好', prefix: '', suffix: '', before: '', after: '',
  }])
})
