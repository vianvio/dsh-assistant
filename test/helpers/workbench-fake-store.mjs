/**
 * 测试用工作台存储替身（fake store）。
 *
 * 形状与语义**对齐 workbench-storage 的真实实现**（见对方同步的 7 条约定）：
 *  - 游标按 (sourceId, version) 分别存，analyzedSeq 只推进连续前缀；
 *  - commitAnalysis 幂等键 = (sourceId, sourceVersion, fromSeq, toSeq) + 内容哈希，
 *    同范围不同内容抛 range_conflict；
 *  - 租约：同 owner 续租 generation 不变，别人持有返回 null；holdsLease 只读；
 *  - getMeta 缺失返回 null；
 *  - putSource.version 单调，同版本合并 ingestedSeq 取 max。
 *
 * 这是**测试替身**，不是第二套实现：真实 store 落盘后，集成用例会换成它再跑一遍。
 */

import { createHash } from 'node:crypto'

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

const PERSON_KINDS_CHECK = new Set(['part_of', 'related_to', 'participates', 'responsible_for', 'depends_on', 'mentioned_with', 'same_as', 'not_same_as'])

class StoreError extends Error {
  constructor(code, message, status = 400, details) {
    super(message)
    this.name = 'WorkbenchStoreError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export const FAKE_DEFAULT_SETTINGS = {
  sessionEnabled: false,
  workspacePaths: [],
  recordingEnabled: false,
  dwsProfile: '',
  recordingScope: 'mine',
  pollMinutes: 30,
  dayStart: '08:00',
  dayEnd: '23:00',
  briefTimes: ['08:30', '12:30', '18:30', '22:30'],
  timezone: 'Asia/Shanghai',
  historyDays: 7,
  provider: '',
  model: '',
  dailyTokenBudget: 100000,
  archiveAudio: true,
  notifications: true,
}

export function createFakeStore({ now = () => Date.now(), settings = {}, binding = null, evidenceLimit = Infinity, sourceLimit = Infinity } = {}) {
  let revision = 0
  let currentSettings = { ...FAKE_DEFAULT_SETTINGS, ...settings }
  let currentBinding = binding
  const sources = new Map()
  const evidence = new Map()
  const items = new Map()
  /** `${sourceId}|${version}` → {ingestedSeq, analyzedSeq, ranges} */
  const cursors = new Map()
  /** `${sourceId}|${version}|${from}|${to}` → 内容哈希 */
  const commits = new Map()
  const meta = new Map()
  const briefs = []
  const notices = []
  const requests = new Map()
  const references = { references: [], draft: '' }
  const leases = new Map()
  const entities = new Map()
  const relations = new Map()
  const interactions = []
  const knowledgeOps = new Map()
  let closed = false

  function bump() {
    revision += 1
    return revision
  }

  function assertOpen() {
    if (closed) throw new StoreError('store_closed', 'store 已关闭', 500)
  }

  function cursorKey(sourceId, version) {
    return `${sourceId}|${version}`
  }

  function ensureCursor(sourceId, version) {
    const key = cursorKey(sourceId, version)
    let cursor = cursors.get(key)
    if (!cursor) {
      cursor = { ingestedSeq: 0, analyzedSeq: 0, ranges: [] }
      cursors.set(key, cursor)
    }
    return cursor
  }

  /** 相邻/重叠区间合并。 */
  function mergeRanges(ranges) {
    const sorted = [...ranges].sort((a, b) => a.fromSeq - b.fromSeq)
    const out = []
    for (const range of sorted) {
      const last = out[out.length - 1]
      if (last && range.fromSeq <= last.toSeq + 1) {
        last.toSeq = Math.max(last.toSeq, range.toSeq)
      } else {
        out.push({ ...range })
      }
    }
    return out
  }

  /** analyzedSeq 只推进连续前缀（初始 0，range.fromSeq <= analyzedSeq+1 才推进）。 */
  function advancePrefix(cursor) {
    let progressed = true
    while (progressed) {
      progressed = false
      for (const range of cursor.ranges) {
        if (range.fromSeq <= cursor.analyzedSeq + 1 && range.toSeq > cursor.analyzedSeq) {
          cursor.analyzedSeq = range.toSeq
          progressed = true
        }
      }
    }
    return cursor.analyzedSeq
  }

  const store = {
    revision() {
      return revision
    },

    snapshot() {
      return {
        revision,
        settings: currentSettings,
        binding: currentBinding,
        items: [...items.values()],
        evidence: [...evidence.values()],
        sources: [...sources.values()],
        briefs: [...briefs],
        requests: [...requests.values()],
        notices: [...notices],
        references,
      }
    },

    settings() {
      return { ...currentSettings }
    },

    updateSettings(patch) {
      currentSettings = { ...currentSettings, ...patch }
      bump()
      return { ...currentSettings }
    },

    binding() {
      return currentBinding
    },

    setBinding(next) {
      currentBinding = next
      bump()
      return currentBinding
    },

    putSource(source) {
      assertOpen()
      if (!source?.id) throw new StoreError('invalid_source', 'source.id 必填', 400)
      const existing = sources.get(source.id)
      if (existing && Number(source.version ?? 0) < Number(existing.version ?? 0)) {
        return existing
      }
      if (existing && Number(source.version) === Number(existing.version)) {
        const merged = {
          ...existing,
          ...source,
          ingestedSeq: Math.max(Number(existing.ingestedSeq ?? 0), Number(source.ingestedSeq ?? 0)),
          metadata: { ...(existing.metadata ?? {}), ...(source.metadata ?? {}) },
        }
        const changed = hash({ ...merged, metadata: merged.metadata }) !== hash(existing)
        sources.set(source.id, merged)
        const mergedCursor = ensureCursor(source.id, Number(merged.version ?? 1))
        mergedCursor.ingestedSeq = Math.max(mergedCursor.ingestedSeq, Number(merged.ingestedSeq ?? 0))
        if (changed) bump()
        return merged
      }
      const record = {
        status: 'unknown',
        metadata: {},
        ...source,
        discoveredAt: source.discoveredAt ?? new Date(now()).toISOString(),
        updatedAt: source.updatedAt ?? new Date(now()).toISOString(),
      }
      sources.set(source.id, record)
      const cursor = ensureCursor(source.id, Number(record.version ?? 1))
      if (Number(record.ingestedSeq ?? 0) > cursor.ingestedSeq) cursor.ingestedSeq = Number(record.ingestedSeq)
      bump()
      return record
    },

    getSource(id) {
      return sources.get(id) ?? null
    },

    listSources(limit = sourceLimit) {
      const all = [...sources.values()]
      const count = Number.isFinite(limit) ? limit : all.length
      if (count >= all.length) return all
      // 模拟真实语义：UI 列表按发现时间倒序、只给前 N 条
      return [...all]
        .sort((a, b) => String(b.updatedAt ?? b.discoveredAt ?? '').localeCompare(String(a.updatedAt ?? a.discoveredAt ?? '')) || String(a.id).localeCompare(String(b.id)))
        .slice(0, count)
    },

    /** 后台全量迭代（与 storage 的 iterateSources 同形：同步 generator、按 id 升序）。 */
    * iterateSources() {
      const all = [...sources.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      for (const source of all) yield source
    },

    putEvidence(record) {
      assertOpen()
      if (!record?.id || !record?.sourceId) throw new StoreError('invalid_evidence', 'evidence 缺少 id/sourceId', 400)
      const existing = evidence.get(record.id)
      evidence.set(record.id, { ...existing, ...record })
      if (!existing || hash(existing) !== hash(record)) bump()
      return record
    },

    getEvidence(id) {
      return evidence.get(id) ?? null
    },

    listEvidence(sourceId, limit = evidenceLimit) {
      const all = [...evidence.values()]
      const scoped = sourceId ? all.filter((item) => item.sourceId === sourceId) : all
      const count = Number.isFinite(limit) ? limit : scoped.length
      if (count >= scoped.length) return scoped
      // 模拟真实语义：按 occurredAt 倒序、只给前 N 条（默认 500）
      return [...scoped]
        .sort((a, b) => String(b.occurredAt ?? '').localeCompare(String(a.occurredAt ?? '')) || String(a.id).localeCompare(String(b.id)))
        .slice(0, count)
    },

    /** 后台全量迭代（与 storage 的 iterateEvidence 同形：同步 generator、按 id 升序）。 */
    * iterateEvidence(sourceId, { version, fromSeq, toSeq } = {}) {
      const all = [...evidence.values()]
        .filter((item) => !sourceId || item.sourceId === sourceId)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      for (const item of all) {
        if (version !== undefined && Number(item.version ?? 1) !== Number(version)) continue
        const seq = Number(item?.locator?.fromSeq ?? 0)
        if (fromSeq !== undefined && seq < Number(fromSeq)) continue
        if (toSeq !== undefined && seq > Number(toSeq)) continue
        yield item
      }
    },

    /**
     * 采集提交（source + 证据 + 水位同事务）。失败整笔回滚 —— 与 storage 正在实现的
     * `commitIngestion` 同语义，用来测"崩在中间不会让证据永久丢失"。
     */
    commitIngestion({ source, evidence: incoming = [], ingestedSeq } = {}) {
      assertOpen()
      if (!source?.id) throw new StoreError('invalid_source', 'source.id 必填', 400)
      const existing = sources.get(source.id)
      if (existing && Number(source.version ?? 1) < Number(existing.version ?? 1)) {
        return { source: existing, evidence: 0, revision, ignored: true }
      }
      const locatorKeys = new Set(['sessionId', 'fromSeq', 'toSeq', 'startMs', 'endMs'])
      for (const record of incoming) {
        if (!record?.id) throw new StoreError('invalid_evidence', 'evidence.id 必填', 400)
        if (record.sourceId !== source.id) throw new StoreError('invalid_evidence', 'evidence 不属于该来源', 400)
        for (const key of Object.keys(record.locator ?? {})) {
          if (!locatorKeys.has(key)) throw new StoreError('invalid_evidence', `locator 不允许的键: ${key}`, 400)
        }
      }
      const snapshot = {
        sources: new Map(sources),
        evidence: new Map(evidence),
        cursors: new Map([...cursors.entries()].map(([key, value]) => [key, { ...value, ranges: value.ranges.map((range) => ({ ...range })) }])),
        revision,
      }
      try {
        const version = Number(source.version ?? existing?.version ?? 1)
        const record = {
          status: 'unknown',
          ...existing,
          ...source,
          version,
          metadata: { ...(existing?.metadata ?? {}), ...(source.metadata ?? {}) },
          ingestedSeq: Math.max(Number(existing?.ingestedSeq ?? 0), Number(ingestedSeq ?? source.ingestedSeq ?? 0)),
          discoveredAt: existing?.discoveredAt ?? source.discoveredAt ?? new Date(now()).toISOString(),
          updatedAt: source.updatedAt ?? new Date(now()).toISOString(),
        }
        sources.set(source.id, record)
        const cursor = ensureCursor(source.id, version)
        cursor.ingestedSeq = Math.max(cursor.ingestedSeq, record.ingestedSeq)
        for (const item of incoming) evidence.set(item.id, { ...evidence.get(item.id), ...item })
        bump()
        return { source: record, evidence: incoming.length, revision, atomic: true }
      } catch (error) {
        sources.clear()
        for (const [key, value] of snapshot.sources) sources.set(key, value)
        evidence.clear()
        for (const [key, value] of snapshot.evidence) evidence.set(key, value)
        cursors.clear()
        for (const [key, value] of snapshot.cursors) cursors.set(key, value)
        revision = snapshot.revision
        throw error
      }
    },

    commitAnalysis({ sourceId, sourceVersion, fromSeq, toSeq, items: incoming = [], evidence: incomingEvidence = [] }) {
      assertOpen()
      if (!sourceId) throw new StoreError('invalid_source', 'sourceId 必填', 400)
      const source = sources.get(sourceId)
      if (!source) throw new StoreError('unknown_source', `未知来源 ${sourceId}`, 404)
      const version = Number(sourceVersion ?? source.version ?? 1)
      const from = Number(fromSeq ?? toSeq)
      const to = Number(toSeq ?? fromSeq)
      if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
        throw new StoreError('invalid_range', '范围不合法', 400)
      }
      const cursor = ensureCursor(sourceId, version)
      const commitKey = `${sourceId}|${version}|${from}|${to}`
      const contentHash = hash({ items: incoming, evidence: incomingEvidence })
      const prior = commits.get(commitKey)
      if (prior && prior !== contentHash) {
        throw new StoreError('range_conflict', '同范围提交了不同内容', 409, { sourceId, version, from, to })
      }
      const replay = Boolean(prior)

      if (!replay) {
        commits.set(commitKey, contentHash)
        for (const record of incomingEvidence) {
          if (record?.id) evidence.set(record.id, { ...evidence.get(record.id), ...record })
        }
        for (const item of incoming) {
          if (!item?.id) throw new StoreError('invalid_item', 'item.id 必填', 400)
          const existing = items.get(item.id)
          const merged = {
            version: Number(existing?.version ?? 0) + 1,
            updatedAt: new Date(now()).toISOString(),
            userOverrides: existing?.userOverrides ?? {},
            ...existing,
            ...item,
            evidenceIds: [...new Set([...(existing?.evidenceIds ?? []), ...(item.evidenceIds ?? [])])],
          }
          items.set(item.id, merged)
        }
        if (!cursor.ranges.some((range) => range.fromSeq === from && range.toSeq === to)) {
          cursor.ranges = mergeRanges([...cursor.ranges, { fromSeq: from, toSeq: to }])
        }
        advancePrefix(cursor)
        bump()
      }

      return {
        items: incoming.map((item) => items.get(item.id)).filter(Boolean),
        revision,
        ranges: cursor.ranges.map((range) => ({ ...range })),
        ...(replay ? { replayed: true } : {}),
      }
    },

    ranges(sourceId, version) {
      const source = sources.get(sourceId)
      const effective = Number(version ?? source?.version ?? 1)
      return (cursors.get(cursorKey(sourceId, effective))?.ranges ?? []).map((range) => ({ ...range }))
    },

    getCursor(sourceId) {
      const source = sources.get(sourceId)
      const version = Number(source?.version ?? 1)
      const cursor = cursors.get(cursorKey(sourceId, version))
      if (!cursor) {
        return { ingestedSeq: Number(source?.ingestedSeq ?? 0), analyzedSeq: 0, ranges: [], version }
      }
      return {
        ingestedSeq: Math.max(cursor.ingestedSeq, Number(source?.ingestedSeq ?? 0)),
        analyzedSeq: cursor.analyzedSeq,
        ranges: cursor.ranges.map((range) => ({ ...range })),
        version,
      }
    },

    listItems() {
      return [...items.values()]
    },

    * iterateItems() {
      for (const item of items.values()) yield item
    },

    /* ---------------------------------------------------------- knowledge */

    getEntity(id) {
      return entities.get(id) ?? null
    },

    listEntities({ kind, status, limit = 100 } = {}) {
      return [...entities.values()]
        .filter((entity) => (!kind || entity.kind === kind) && (!status || entity.status === status))
        .slice(0, limit)
    },

    * iterateEntities({ kind, status } = {}) {
      for (const entity of entities.values()) {
        if (kind && entity.kind !== kind) continue
        if (status && entity.status !== status) continue
        yield entity
      }
    },

    getRelation(id) {
      return relations.get(id) ?? null
    },

    listRelations({ entityId, limit = 200 } = {}) {
      return [...relations.values()]
        .filter((relation) => !entityId || relation.fromId === entityId || relation.toId === entityId)
        .slice(0, limit)
    },

    * iterateRelations({ entityId } = {}) {
      for (const relation of relations.values()) {
        if (entityId && relation.fromId !== entityId && relation.toId !== entityId) continue
        yield relation
      }
    },

    commitKnowledge({ operationId, entities: incomingEntities = [], relations: incomingRelations = [], provenance } = {}) {
      assertOpen()
      if (!operationId) throw new StoreError('invalid_argument', 'operationId 必填', 400)
      const payloadHash = hash({ entities: incomingEntities, relations: incomingRelations })
      const prior = knowledgeOps.get(operationId)
      if (prior) {
        if (prior.hash !== payloadHash) throw new StoreError('operation_conflict', '同 operationId 不同载荷', 409)
        return prior.result
      }
      if (incomingEntities.length > 1000 || incomingRelations.length > 3000) {
        throw new StoreError('invalid_argument', 'knowledge 载荷超限', 400)
      }
      const entityIds = new Set(entities.keys())
      for (const entity of incomingEntities) entityIds.add(entity.id)
      const evidenceIds = new Set(evidence.keys())
      const itemIds = new Set(items.keys())
      const sourceIds = new Set(sources.keys())

      for (const entity of incomingEntities) {
        if (!entity?.id || !['project', 'focus', 'person'].includes(entity.kind) || !entity.label) {
          throw new StoreError('invalid_item', '非法 knowledge entity', 400)
        }
        for (const id of entity.evidenceIds ?? []) if (!evidenceIds.has(id)) throw new StoreError('invalid_evidence', `未知 evidence ${id}`, 400)
        for (const id of entity.itemIds ?? []) if (!itemIds.has(id)) throw new StoreError('invalid_item', `未知 item ${id}`, 400)
        for (const id of entity.sourceIds ?? []) if (!sourceIds.has(id)) throw new StoreError('invalid_source', `未知 source ${id}`, 400)
      }
      for (const relation of incomingRelations) {
        if (!relation?.id || !PERSON_KINDS_CHECK.has(relation.kind)) {
          throw new StoreError('invalid_argument', `非法 relation ${relation?.id}`, 400)
        }
        for (const endpoint of [relation.fromId, relation.toId]) {
          if (!entityIds.has(endpoint) && !itemIds.has(endpoint) && !sourceIds.has(endpoint)) {
            throw new StoreError('not_found', `关系端点不存在 ${endpoint}`, 404)
          }
        }
        for (const id of relation.evidenceIds ?? []) if (!evidenceIds.has(id)) throw new StoreError('invalid_evidence', `未知 evidence ${id}`, 400)
      }

      const mergedEntities = []
      for (const entity of incomingEntities) {
        const existing = entities.get(entity.id)
        if (!existing) {
          const record = {
            ...entity,
            aliases: [...new Set(entity.aliases ?? [])],
            evidenceIds: [...new Set(entity.evidenceIds ?? [])],
            itemIds: [...new Set(entity.itemIds ?? [])],
            sourceIds: [...new Set(entity.sourceIds ?? [])],
            metadata: { ...(entity.metadata ?? {}) },
            userOverrides: { ...(entity.userOverrides ?? {}) },
            status: entity.status ?? 'candidate',
            version: 1,
            updatedAt: new Date(now()).toISOString(),
          }
          entities.set(record.id, record)
          mergedEntities.push(record)
          continue
        }
        const overrides = existing.userOverrides ?? {}
        const incomingOverrides = entity.userOverrides ?? {}
        const confirmed = existing.status === 'confirmed'
        const next = {
          ...existing,
          aliases: [...new Set([...(existing.aliases ?? []), ...(entity.aliases ?? [])])],
          evidenceIds: [...new Set([...(existing.evidenceIds ?? []), ...(entity.evidenceIds ?? [])])],
          itemIds: [...new Set([...(existing.itemIds ?? []), ...(entity.itemIds ?? [])])],
          sourceIds: [...new Set([...(existing.sourceIds ?? []), ...(entity.sourceIds ?? [])])],
          metadata: { ...(existing.metadata ?? {}), ...(entity.metadata ?? {}) },
          // 测试里用 commitKnowledge 模拟用户校准时允许写入 overrides；模型提交不带该字段
          userOverrides: { ...(existing.userOverrides ?? {}), ...(entity.userOverrides ?? {}) },
          version: Number(existing.version ?? 1) + 1,
          updatedAt: new Date(now()).toISOString(),
        }
        // 用户覆盖 / 已确认的实体不被模型候选覆盖
        if (confirmed) next.status = 'confirmed'
        else next.status = entity.status ?? existing.status ?? 'candidate'
        for (const field of ['label', 'summary', 'aliases']) {
          // 用户校准带了该字段 → 采用用户值；否则已有用户覆盖保护旧值（模型不能改）
          if (incomingOverrides[field] !== undefined) next[field] = entity[field] ?? existing[field]
          else if (overrides[field]) next[field] = existing[field]
        }
        if (overrides.metadata) {
          next.metadata = { ...next.metadata }
          for (const key of Object.keys(overrides.metadata)) next.metadata[key] = existing.metadata?.[key]
        }
        entities.set(next.id, next)
        mergedEntities.push(next)
      }
      const mergedRelations = []
      for (const relation of incomingRelations) {
        const existing = relations.get(relation.id)
        if (!existing) {
          const record = {
            ...relation,
            evidenceIds: [...new Set(relation.evidenceIds ?? [])],
            status: relation.status ?? 'candidate',
            metadata: { ...(relation.metadata ?? {}) },
            userOverrides: {},
            version: 1,
            updatedAt: new Date(now()).toISOString(),
          }
          relations.set(record.id, record)
          mergedRelations.push(record)
          continue
        }
        const next = {
          ...existing,
          evidenceIds: [...new Set([...(existing.evidenceIds ?? []), ...(relation.evidenceIds ?? [])])],
          metadata: { ...(existing.metadata ?? {}), ...(relation.metadata ?? {}) },
          version: Number(existing.version ?? 1) + 1,
          updatedAt: new Date(now()).toISOString(),
        }
        relations.set(next.id, next)
        mergedRelations.push(next)
      }
      const result = { entities: mergedEntities, relations: mergedRelations, revision: bump(), provenance: provenance ?? null }
      knowledgeOps.set(operationId, { hash: payloadHash, result })
      return result
    },

    updateEntity(id, patch, expectedVersion, operationId, options = {}) {
      assertOpen()
      const entity = entities.get(id)
      if (!entity) throw new StoreError('not_found', `未知实体 ${id}`, 404)
      if (Number(expectedVersion) !== Number(entity.version)) {
        throw new StoreError('version_conflict', '实体版本冲突', 409, { expectedVersion, currentVersion: entity.version })
      }
      const key = `entity:${id}:${operationId}`
      const prior = knowledgeOps.get(key)
      if (prior) return prior.result
      const allowed = new Set(['label', 'summary', 'aliases', 'status', 'metadata'])
      for (const field of Object.keys(patch)) if (!allowed.has(field)) throw new StoreError('invalid_patch', `不允许的字段 ${field}`, 400)
      const overrides = { ...(entity.userOverrides ?? {}) }
      const next = {
        ...entity,
        ...patch,
        aliases: patch.aliases ? [...new Set(patch.aliases)] : entity.aliases,
        metadata: patch.metadata ? { ...(entity.metadata ?? {}), ...patch.metadata } : entity.metadata,
        userOverrides: overrides,
        version: Number(entity.version ?? 1) + 1,
        updatedAt: new Date(now()).toISOString(),
      }
      for (const field of Object.keys(patch)) {
        if (field === 'metadata') {
          overrides.metadata = { ...(overrides.metadata ?? {}) }
          for (const metaKey of Object.keys(patch.metadata ?? {})) overrides.metadata[metaKey] = true
        } else {
          overrides[field] = true
        }
      }
      next.userOverrides = overrides
      entities.set(id, next)
      let interaction = null
      if (options.interaction) interaction = this.appendInteraction({ id: options.interaction.id ?? `int-${next.version}`, ...options.interaction })
      const result = {
        entity: next,
        receipt: {
          schemaVersion: 1, operationId, changeKind: 'update', entityType: 'entity', entityId: id,
          beforeVersion: entity.version, afterVersion: next.version, status: 'committed', changedFields: Object.keys(patch),
        },
        revision: bump(),
        interaction,
      }
      knowledgeOps.set(key, { hash: hash({ patch, expectedVersion }), result })
      return result
    },

    appendInteraction(event) {
      if (!event?.id) throw new StoreError('invalid_argument', 'interaction.id 必填', 400)
      const existing = interactions.find((item) => item.id === event.id)
      if (existing) {
        if (hash(existing) !== hash(event)) throw new StoreError('operation_conflict', '同 interaction id 不同内容', 409)
        return existing
      }
      const record = { createdAt: new Date(now()).toISOString(), ...event }
      interactions.push(record)
      if (['decision', 'note', 'calibration'].includes(record.kind)) bump()
      return record
    },

    * iterateInteractions({ kinds, targetType, targetId } = {}) {
      for (const item of interactions) {
        if (kinds && !kinds.includes(item.kind)) continue
        if (targetType && item.targetType !== targetType) continue
        if (targetId && item.targetId !== targetId) continue
        yield item
      }
    },

    listInteractions({ kinds, targetType, targetId, limit = 50 } = {}) {
      return interactions
        .filter((item) => (!kinds || kinds.includes(item.kind))
          && (!targetType || item.targetType === targetType)
          && (!targetId || item.targetId === targetId))
        .slice()
        .reverse()
        .slice(0, limit)
    },

    knowledgeSnapshot() {
      return { entities: [...entities.values()], relations: [...relations.values()], recentInteractions: interactions.slice(-20) }
    },

    getItem(id) {
      return items.get(id) ?? null
    },

    updateItem(id, patch, expectedVersion, operationId, metaIn = {}) {
      const item = items.get(id)
      if (!item) throw new StoreError('not_found', `未知事项 ${id}`, 404)
      if (Number(expectedVersion) !== Number(item.version)) {
        throw new StoreError('version_conflict', '版本冲突', 409, { expectedVersion, currentVersion: item.version })
      }
      const overrides = { ...(item.userOverrides ?? {}) }
      for (const key of Object.keys(patch)) overrides[key] = true
      const next = { ...item, ...patch, userOverrides: overrides, version: item.version + 1, updatedAt: new Date(now()).toISOString() }
      items.set(id, next)
      bump()
      return {
        item: next,
        receipt: {
          schemaVersion: 1,
          operationId,
          changeKind: 'update',
          entityType: 'item',
          entityId: id,
          requestId: metaIn.requestId ?? null,
          callId: metaIn.callId ?? null,
          scopeId: metaIn.scopeId ?? null,
          beforeVersion: item.version,
          afterVersion: next.version,
          status: 'committed',
          changedFields: Object.keys(patch),
          changes: {},
          undoRef: null,
        },
      }
    },

    saveRequest(request) {
      if (!request?.id) throw new StoreError('invalid_request', 'request.id 必填', 400)
      const existing = requests.get(request.id)
      if (existing) return existing
      const record = { status: 'prepared', references: [], createdAt: new Date(now()).toISOString(), ...request }
      requests.set(request.id, record)
      bump()
      return record
    },

    getRequest(id) {
      return requests.get(id) ?? null
    },

    updateRequest(id, patch) {
      const record = requests.get(id)
      if (!record) throw new StoreError('not_found', `未知请求 ${id}`, 404)
      const next = { ...record, ...patch, updatedAt: new Date(now()).toISOString() }
      requests.set(id, next)
      bump()
      return next
    },

    saveReferences(payload) {
      references.references = payload?.references ?? []
      references.draft = payload?.draft ?? ''
      bump()
      return { ...references }
    },

    references() {
      return { ...references }
    },

    putBrief(brief) {
      const existing = briefs.findIndex((item) => item.id === brief?.id)
      if (existing >= 0) briefs[existing] = brief
      else briefs.push(brief)
      bump()
      return brief
    },

    listBriefs() {
      return [...briefs]
    },

    putNotice(notice) {
      notices.push(notice)
      bump()
      return notice
    },

    listNotices() {
      return [...notices]
    },

    addBudgetUsage(day, delta) {
      const key = `workbench.budget.${day}`
      const current = this.getMeta(key) ?? { input: 0, output: 0, total: 0 }
      const next = {
        input: Number(current.input ?? 0) + Number(delta?.input ?? 0),
        output: Number(current.output ?? 0) + Number(delta?.output ?? 0),
        total: Number(current.total ?? 0) + Number(delta?.total ?? 0),
      }
      this.setMeta(key, next)
      return next
    },

    getMeta(key) {
      return meta.has(key) ? structuredClone(meta.get(key)) : null
    },

    setMeta(key, value) {
      meta.set(key, structuredClone(value))
      bump()
      return value
    },

    claimLease(key, owner, ttlMs) {
      const at = now()
      const current = leases.get(key)
      if (current && current.owner === owner && current.expiresAt > at) {
        current.expiresAt = at + ttlMs
        return { ...current }
      }
      if (current && current.expiresAt > at && current.owner !== owner) return null
      const generation = (current?.generation ?? 0) + 1
      const lease = { owner, generation, expiresAt: at + ttlMs }
      leases.set(key, lease)
      return { ...lease }
    },

    renewLease(key, owner, generation, ttlMs) {
      const at = now()
      const current = leases.get(key)
      if (!current) return null
      if (current.owner !== owner || Number(current.generation) !== Number(generation)) return null
      if (!(current.expiresAt > at)) return null
      current.expiresAt = at + ttlMs
      return { ...current }
    },

    releaseLease(key, owner, generation) {
      const current = leases.get(key)
      if (!current) return false
      if (current.owner !== owner || Number(current.generation) !== Number(generation)) return false
      leases.delete(key)
      return true
    },

    holdsLease(key, owner, generation) {
      const current = leases.get(key)
      if (!current) return false
      return current.owner === owner && Number(current.generation) === Number(generation) && current.expiresAt > now()
    },

    close() {
      closed = true
    },

    /** 测试观察点。 */
    debug() {
      return {
        revision,
        sources: [...sources.values()],
        evidence: [...evidence.values()],
        items: [...items.values()],
        cursors: Object.fromEntries([...cursors.entries()]),
        meta: Object.fromEntries([...meta.entries()]),
        briefs: [...briefs],
        requests: [...requests.values()],
      }
    },
  }

  return store
}
