import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createCapture } from '../src/workbench-capture.js'

const DAY_MS = 24 * 60 * 60 * 1000

async function touchFile(filePath, content, mtimeMs) {
  await writeFile(filePath, content, 'utf8')
  const sec = mtimeMs / 1000
  await utimes(filePath, sec, sec)
}

function makeUserEvent(seq, time, text) {
  return {
    seq,
    type: 'user/message',
    time,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

function makeTitleEvent(seq, time, title) {
  return {
    seq,
    type: 'session/title',
    time,
    data: { title },
  }
}

test('Capture pre-filter: 跳过超出 historyDays 与未变更的 v4/v3 冷会话，跨重启保留水位，扩展窗口与唤醒老会话均可精确补采', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-cap-prefilter-'))
  const dbPath = join(rootDir, 'workbench.sqlite')
  const bizDir = join(rootDir, 'biz')
  const logsDir = join(rootDir, 'logs')
  await writeFile(join(rootDir, '.keep'), '')
  await rm(join(rootDir, '.keep'))

  const { mkdir } = await import('node:fs/promises')
  await mkdir(bizDir, { recursive: true })
  await mkdir(logsDir, { recursive: true })

  let clock = Date.parse('2026-12-11T12:00:00.000Z')
  const oldV3Path = join(logsDir, 's-old-v3.v3.jsonl.zstd')
  const midV4Path = join(logsDir, 's-mid-v4.v4.jsonl.zstd')
  const freshV4Path = join(logsDir, 's-fresh-v4.v4.jsonl.zstd')

  await touchFile(oldV3Path, 'old-v3-payload', clock - 10 * DAY_MS)
  await touchFile(midV4Path, 'mid-v4-payload', clock - 2 * DAY_MS)
  await touchFile(freshV4Path, 'fresh-v4-payload', clock - 30 * 60_000)

  let corpusRev = 'corpus-1'
  let oldV3RevBase = 'dev:1:14:oldv3'
  let midV4Rev = 'dev:2:14:midv4'
  let freshV4Rev = 'dev:3:16:freshv4'

  const eventsById = new Map([
    ['s-old-v3', [
      makeTitleEvent(0, clock - 10 * DAY_MS, '十天前老会话'),
      makeUserEvent(1, clock - 10 * DAY_MS, '十天前的历史讨论。'),
    ]],
    ['s-mid-v4', [
      makeTitleEvent(0, clock - 2 * DAY_MS, '两天前会话'),
      makeUserEvent(1, clock - 2 * DAY_MS, '两天前的架构方案讨论。'),
    ]],
    ['s-fresh-v4', [
      makeTitleEvent(0, clock - 30 * 60_000, '刚聊完的会话'),
      makeUserEvent(1, clock - 30 * 60_000, '今天刚完成的 OOM 修复设计。'),
    ]],
  ])

  const metrics = {
    persistenceList: 0,
    persistenceOpen: [],
    readSession: [],
    readTitle: [],
    queryList: 0,
  }

  const persistenceIdentity = Symbol('jsonl-persistence-1')
  const buildCtx = (identity = persistenceIdentity) => {
    const snapshots = () => [
      {
        header: { id: 's-old-v3', cwd: bizDir, createdAt: clock - 10 * DAY_MS },
        formatStatus: 'migration-required',
        revision: `${oldV3RevBase}:${corpusRev}`,
        location: { kind: 'jsonl', path: oldV3Path },
      },
      {
        header: { id: 's-mid-v4', cwd: bizDir, createdAt: clock - 2 * DAY_MS },
        formatStatus: 'current',
        revision: midV4Rev,
        location: { kind: 'jsonl', path: midV4Path },
      },
      {
        header: { id: 's-fresh-v4', cwd: bizDir, createdAt: clock - 30 * 60_000 },
        formatStatus: 'current',
        revision: freshV4Rev,
        location: { kind: 'jsonl', path: freshV4Path },
      },
    ]
    const sessionPersistence = {
      identity,
      async list() {
        metrics.persistenceList += 1
        return snapshots()
      },
      async stat(id) {
        return snapshots().find((s) => s.header.id === id)
      },
      async open(id, access) {
        assert.equal(access, 'read')
        metrics.persistenceOpen.push(id)
        const snap = snapshots().find((s) => s.header.id === id)
        return {
          id,
          header: snap.header,
          inheritedEventCount: 0,
          async read(offset = 0) {
            const list = eventsById.get(id) ?? []
            return { eventState: 'shared-frozen', events: list.slice(offset) }
          },
          async close() {},
        }
      },
    }
    const sessions = {
      list() { return [] },
      get() { return undefined },
    }
    const sessionQuery = {
      async listSessions() {
        metrics.queryList += 1
        return snapshots().map((s) => ({ header: s.header, live: false, persisted: true, formatStatus: s.formatStatus }))
      },
      async readSession(id) {
        metrics.readSession.push(id)
        return { events: eventsById.get(id) ?? [] }
      },
      async readTitle(id) {
        metrics.readTitle.push(id)
        return { title: `fallback-${id}` }
      },
    }
    return {
      sessionPersistence,
      sessions,
      sessionQuery,
      get(name) { return this[name] },
    }
  }

  let store = createMemoryStore({ filePath: dbPath })
  try {
    store.updateSettings({
      sessionEnabled: true,
      historyDays: 1,
      workspacePaths: [bizDir],
    })
    let capture = createCapture({ ctx: buildCtx(), store, now: () => clock })

    // 1) 首次轮询（historyDays = 1）：仅解压 s-fresh-v4，old-v3 与 mid-v4 零打开、零 readSession、零 readTitle
    const r1 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r1.ok, true)
    assert.equal(r1.scoped, 3)
    assert.equal(r1.read, 1)
    assert.equal(r1.skippedOld, 2)
    assert.deepEqual(metrics.persistenceOpen, ['s-fresh-v4'])
    assert.deepEqual(metrics.readSession, [], '挂载 sessionPersistence 时绝不调用昂贵的 query.readSession')
    assert.deepEqual(metrics.readTitle, [], '冷会话直接从事件流折叠标题，绝不触发 query.readTitle 的全盘扫描')
    assert.equal(metrics.queryList, 0, 'persistence.list + sessions.list 单次合并，无需重复调 query.listSessions')
    assert.equal(store.getSource('session:s-fresh-v4')?.title, '刚聊完的会话')
    assert.equal(store.getSource('session:s-mid-v4'), null)
    assert.equal(store.getSource('session:s-old-v3'), null)

    // 2) 2 小时后二次轮询，且模拟其他会话变动导致 v3 的 corpusRevision 变化：仍应 0 打开！
    clock += 2 * 60 * 60 * 1000
    corpusRev = 'corpus-2-mutated'
    const r2 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r2.ok, true)
    assert.equal(r2.read, 0)
    assert.equal(r2.skippedUnchanged, 3)
    assert.deepEqual(metrics.persistenceOpen, ['s-fresh-v4'], '未变更的 v4/v3 会话（即使 v3 corpusRevision 抖动）必须 0 次打开')

    // 3) 模拟进程重启（关闭并重开 SQLite + 新 persistenceIdentity + 新 createCapture）：仍应 0 打开！
    store.close()
    store = createMemoryStore({ filePath: dbPath })
    capture = createCapture({ ctx: buildCtx(Symbol('jsonl-persistence-restarted')), store, now: () => clock })
    corpusRev = 'corpus-3-after-restart'
    const r3 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r3.ok, true)
    assert.equal(r3.read, 0)
    assert.equal(r3.skippedUnchanged, 3)
    assert.deepEqual(metrics.persistenceOpen, ['s-fresh-v4'], '重启后仍应命中持久化水位，0 次解压未变更会话')

    // 4) 用户将 historyDays 从 1 扩大到 5：两天前的 s-mid-v4 必须被补采，十天前的 s-old-v3 仍跳过！
    store.updateSettings({ historyDays: 5 })
    const r4 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r4.ok, true)
    assert.equal(r4.read, 1)
    assert.equal(r4.skippedOld, 1)
    assert.equal(r4.skippedUnchanged, 1)
    assert.deepEqual(metrics.persistenceOpen, ['s-fresh-v4', 's-mid-v4'])
    assert.equal(store.getSource('session:s-mid-v4')?.title, '两天前会话')
    assert.equal(store.getSource('session:s-old-v3'), null)

    // 5) 十天前创建的老会话被主人今天续聊（createdAt 仍是 10 天前，但文件 mtime/size 更新）：绝不能按 createdAt 误杀！
    store.updateSettings({ historyDays: 1 })
    eventsById.get('s-old-v3').push(makeUserEvent(2, clock, '今天把十天前的老会话续上了，补充关键结论。'))
    await touchFile(oldV3Path, 'old-v3-payload-appended-today', clock)
    oldV3RevBase = 'dev:1:29:oldv3-new'
    const r5 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r5.ok, true)
    assert.equal(r5.read, 1)
    assert.deepEqual(metrics.persistenceOpen, ['s-fresh-v4', 's-mid-v4', 's-old-v3'])
    const oldSrc = store.getSource('session:s-old-v3')
    assert.ok(oldSrc, '续聊老会话必须成功采入')
    assert.equal(oldSrc.capturedSeq, 2)
    assert.equal(store.listSourceEvents('session:s-old-v3').length, 1, '仅采入落在 historyDays 窗口内的续聊新事件')
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Capture legacy upgrade: 已有 captured_seq 但尚无水位的老 sources 行首次轮询即跳过，文件新增事件后再增量读取', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-cap-legacy-'))
  const bizDir = join(rootDir, 'biz')
  const logsDir = join(rootDir, 'logs')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(bizDir, { recursive: true })
  await mkdir(logsDir, { recursive: true })

  let clock = Date.parse('2026-12-11T12:00:00.000Z')
  const legacyPath = join(logsDir, 's-legacy.v4.jsonl.zstd')
  // 文件在 3 小时前最后修改，而老库 sources.updated_at 是 2 小时前（早于 updated_at 超过 5 分钟）
  await touchFile(legacyPath, 'legacy-v4-content', clock - 3 * 60 * 60 * 1000)

  const store = createMemoryStore({ filePath: ':memory:', now: () => clock - 2 * 60 * 60 * 1000 })
  try {
    store.updateSettings({ sessionEnabled: true, historyDays: 1, workspacePaths: [bizDir] })
    store.appendEpisodicEvents({
      source: {
        id: 'session:s-legacy',
        kind: 'session',
        title: '历史已采集会话',
        version: 1,
        occurredAt: new Date(clock - 5 * 60 * 60 * 1000).toISOString(),
        status: 'ready',
        capturedSeq: 5,
        metadata: { sessionId: 's-legacy', cwd: bizDir, title: '历史已采集会话' },
      },
      events: [],
    })

    let rev = 'dev:10:17:legacy1'
    const events = [
      makeUserEvent(0, clock - 5 * 60 * 60 * 1000, 'e0'),
      makeUserEvent(1, clock - 4 * 60 * 60 * 1000, 'e1'),
      makeUserEvent(2, clock - 4 * 60 * 60 * 1000, 'e2'),
      makeUserEvent(3, clock - 4 * 60 * 60 * 1000, 'e3'),
      makeUserEvent(4, clock - 4 * 60 * 60 * 1000, 'e4'),
      makeUserEvent(5, clock - 3 * 60 * 60 * 1000, 'e5'),
    ]
    const openCalls = []
    const readOffsets = []

    const ctx = {
      sessionPersistence: {
        identity: Symbol('legacy-p'),
        async list() {
          return [{
            header: { id: 's-legacy', cwd: bizDir, createdAt: clock - 5 * 60 * 60 * 1000 },
            formatStatus: 'current',
            revision: rev,
            location: { kind: 'jsonl', path: legacyPath },
          }]
        },
        async open(id) {
          openCalls.push(id)
          return {
            id,
            header: { id, cwd: bizDir, createdAt: clock - 5 * 60 * 60 * 1000 },
            inheritedEventCount: 0,
            async read(offset = 0) {
              readOffsets.push(offset)
              return { eventState: 'shared-frozen', events: events.slice(offset) }
            },
            async close() {},
          }
        },
      },
      sessions: { list: () => [], get: () => undefined },
      sessionQuery: { async listSessions() { return [] } },
      get(name) { return this[name] },
    }

    const capture = createCapture({ ctx, store, now: () => clock })
    const r1 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r1.read, 0)
    assert.equal(r1.skippedUnchanged, 1)
    assert.deepEqual(openCalls, [], '升级前已入库且未再改动的老会话，首次扫描即跳过')

    // 文件新增一条事件：立即检测到 mtime/size/revision 变动，从 offset=5 增量读取并补采 seq=6
    events.push(makeUserEvent(6, clock, '新增追问：请验证补采增量切片'))
    await touchFile(legacyPath, 'legacy-v4-content-appended', clock)
    rev = 'dev:10:26:legacy2'
    const r2 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r2.read, 1)
    assert.equal(r2.captured, 1)
    assert.deepEqual(openCalls, ['s-legacy'])
    assert.deepEqual(readOffsets, [5])
    assert.equal(store.getSource('session:s-legacy').capturedSeq, 6)
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('Capture live fast-path & targeted sessionIds: O(1) 内存增量切片，绝不触发全盘 listSessions 或 zstd 解压', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  let clock = Date.parse('2026-12-11T14:00:00.000Z')
  try {
    store.updateSettings({ sessionEnabled: true, historyDays: 1, workspacePaths: ['/tmp/biz-live'] })
    const log = [
      makeTitleEvent(0, clock, '实时活跃会话'),
      makeUserEvent(1, clock, '第一条活跃提问。'),
    ]
    const sliceCalls = []
    let persistenceListCalls = 0
    let queryListCalls = 0
    let readSessionCalls = 0

    const liveSession = {
      id: 'live-1',
      header: { id: 'live-1', cwd: '/tmp/biz-live', createdAt: clock },
      inheritedEventCount: 0,
      get seq() { return log.length },
      snapshotEvents(from = 0, to = log.length) {
        sliceCalls.push([from, to])
        return log.slice(from, to)
      },
    }
    const ctx = {
      sessions: {
        list: () => [liveSession],
        get: (id) => (id === 'live-1' ? liveSession : undefined),
      },
      sessionPersistence: {
        identity: Symbol('live-p'),
        async list() { persistenceListCalls += 1; return [] },
        async stat() { return undefined },
        async open() { throw new Error('活跃会话绝不应打开磁盘句柄') },
      },
      sessionQuery: {
        async listSessions() { queryListCalls += 1; return [] },
        async readSession() { readSessionCalls += 1; return { events: [] } },
      },
      get(name) { return this[name] },
    }

    const capture = createCapture({ ctx, store, now: () => clock })

    // 1) 定向采集 live-1（模拟 onSessionEvent turn/end 防抖）：0 次 listSessions、0 次 persistence.list
    const r1 = await capture.captureSessions({ sessionIds: ['live-1'] })
    assert.equal(r1.ok, true)
    assert.equal(r1.captured, 1)
    assert.equal(persistenceListCalls, 0)
    assert.equal(queryListCalls, 0)
    assert.equal(readSessionCalls, 0)
    assert.deepEqual(sliceCalls, [[0, 2]])
    assert.equal(store.getSource('session:live-1').title, '实时活跃会话')

    // 2) seq 未增长时再次触发：直接按 live.seq 跳过，连 snapshotEvents 都不调
    const r2 = await capture.captureSessions({ sessionIds: ['live-1'] })
    assert.equal(r2.read, 0)
    assert.equal(r2.skippedUnchanged, 1)
    assert.deepEqual(sliceCalls, [[0, 2]])

    // 3) 追加新事件后再次采集：仅切片增量区间 [1, 3)
    clock += 10_000
    log.push(makeUserEvent(2, clock, '第二条活跃追问。'))
    const r3 = await capture.captureSessions({ sessionIds: ['live-1'] })
    assert.equal(r3.captured, 1)
    assert.deepEqual(sliceCalls, [[0, 2], [1, 3]])
    assert.equal(store.getSource('session:live-1').capturedSeq, 2)
  } finally {
    store.close()
  }
})

test('Capture fallback updatedAt + 损坏会话隔离 + 并发 poll 防重入 + 2000 历史会话压测', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  let clock = Date.parse('2026-12-11T15:00:00.000Z')
  try {
    store.updateSettings({ sessionEnabled: true, historyDays: 1, workspacePaths: ['/tmp/biz-scale'] })

    // 构造 2,000 个历史冷会话：1,997 个超过 historyDays + 1 个损坏会话 + 2 个近期活跃会话
    const records = []
    for (let i = 0; i < 1997; i += 1) {
      records.push({
        header: { id: `old-${i}`, cwd: '/tmp/biz-scale', createdAt: clock - (3 + (i % 60)) * DAY_MS },
        updatedAt: clock - (2 + (i % 60)) * DAY_MS,
        live: false,
        persisted: true,
      })
    }
    let corruptUpdatedAt = clock - 30 * 60_000
    let corruptFixed = false
    const recent1UpdatedAt = clock - 20 * 60_000
    let recent2UpdatedAt = clock - 10 * 60_000
    const recent1Events = [makeUserEvent(1, clock - 20 * 60_000, '近期会话 1 首条消息。')]
    const recent2Events = [makeUserEvent(1, clock - 10 * 60_000, '近期会话 2 首条消息。')]

    const readCalls = []
    let releaseSlowRead = null
    let slowReadEntered = null
    const slowReadReady = new Promise((r) => { slowReadEntered = r })
    let holdFirstRead = true

    const ctx = {
      sessionQuery: {
        async listSessions() {
          return [
            ...records,
            {
              header: { id: 'corrupt-1', cwd: '/tmp/biz-scale', createdAt: clock - 30 * 60_000 },
              updatedAt: corruptUpdatedAt,
              live: false,
              persisted: true,
            },
            {
              header: { id: 'recent-1', cwd: '/tmp/biz-scale', createdAt: clock - 20 * 60_000 },
              updatedAt: recent1UpdatedAt,
              live: false,
              persisted: true,
            },
            {
              header: { id: 'recent-2', cwd: '/tmp/biz-scale', createdAt: clock - 10 * 60_000 },
              updatedAt: recent2UpdatedAt,
              live: false,
              persisted: true,
            },
          ]
        },
        async readSession(id) {
          readCalls.push(id)
          if (id === 'recent-1' && holdFirstRead) {
            holdFirstRead = false
            slowReadEntered()
            await new Promise((r) => { releaseSlowRead = r })
          }
          if (id === 'corrupt-1') {
            if (!corruptFixed) {
              const err = new Error('corrupt zstd frame')
              err.name = 'SessionPersistenceCorruptionError'
              throw err
            }
            return { events: [makeUserEvent(1, clock, '损坏修复后的消息。')] }
          }
          if (id === 'recent-1') return { events: [...recent1Events] }
          if (id === 'recent-2') return { events: [...recent2Events] }
          return { events: [] }
        },
      },
      get(name) { return this[name] },
    }

    const capture = createCapture({ ctx, store, now: () => clock })

    // 1) 启动首次全量扫描：recent-2 先扫完，扫到 recent-1 时暂停，期间并发触发重叠 poll:true 与对 recent-2 的定向更新
    const p1 = capture.captureSessions({ settleNow: false, poll: true })
    await slowReadReady
    const overlapPoll = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(overlapPoll.skipped, 'in_flight', '进行中的全量轮询必须阻止重叠定时轮询叠加内存')

    // 排队一个定向更新（针对已扫过的 recent-2）：在当前扫描结束后自动串行执行，不丢新增消息
    clock += 60_000
    recent2UpdatedAt = clock
    recent2Events.push(makeUserEvent(2, clock, '排队定向采集到的新增消息。'))
    const pTargeted = capture.captureSessions({ sessionIds: ['recent-2'] })

    releaseSlowRead()
    const [r1, rTargeted] = await Promise.all([p1, pTargeted])

    assert.equal(r1.ok, true)
    assert.equal(r1.scoped, 2000)
    assert.equal(r1.skippedOld, 1997, '1,997 个过期历史会话必须全部在 readSession 前跳过')
    assert.equal(r1.failed, 1, '单个损坏会话应隔离计数，不中断其余会话采集')
    assert.equal(r1.captured, 2, '2 个近期健康会话均应完整采集')
    assert.equal(rTargeted.ok, true)
    assert.equal(rTargeted.captured, 1, '并发排队的定向采集应紧随完成后捕获新增消息')
    assert.deepEqual(readCalls, ['recent-2', 'recent-1', 'corrupt-1', 'recent-2'])

    // 2) 2 小时后全量轮询：2,000 个会话全部跳过（含未变更的 corrupt-1），0 次 readSession！
    clock += 2 * 60 * 60 * 1000
    const beforePoll2 = readCalls.length
    const r2 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r2.ok, true)
    assert.equal(r2.read, 0)
    assert.equal(r2.failed, 0)
    assert.equal(r2.skippedUnchanged, 2000)
    assert.equal(readCalls.length, beforePoll2, '第 2 次 2 小时轮询必须 0 次调用 readSession')

    // 3) 若损坏文件后续被修复且 updatedAt 推进，应自动重试并成功采入
    corruptFixed = true
    corruptUpdatedAt = clock
    const r3 = await capture.captureSessions({ settleNow: false, poll: true })
    assert.equal(r3.read, 1)
    assert.equal(r3.captured, 1)
    assert.equal(store.getSource('session:corrupt-1')?.capturedSeq, 1)
  } finally {
    store.close()
  }
})

test('Capture SQLite persistence (DSH 0.3.0): 无 location 文件路径时按 eventCount 与持久 UUID revision 跨重启零重复读取', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-cap-sqlite-'))
  const dbPath = join(rootDir, 'workbench.sqlite')
  const bizDir = join(rootDir, 'biz')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(bizDir, { recursive: true })

  let clock = Date.parse('2026-12-13T00:00:00.000Z')
  let openCalls = 0
  const makePersistence = (identity) => ({
    identity,
    async list() {
      return [{
        header: { id: 'sess-sqlite-1', cwd: bizDir, createdAt: clock - 3600_000 },
        formatStatus: 'current',
        eventCount: 2,
        revision: 'seg-uuid-001:2',
      }]
    },
    async open(id, access) {
      assert.equal(id, 'sess-sqlite-1')
      assert.equal(access, 'read')
      openCalls += 1
      return {
        inheritedEventCount: 0,
        async read(offset) {
          const all = [
            makeTitleEvent(0, clock - 3500_000, 'SQLite 会话'),
            makeUserEvent(1, clock - 3400_000, '验证 DSH 0.3.0 SQLite 持久化增量采集。'),
          ]
          return { events: all.slice(offset) }
        },
        async close() {},
      }
    },
  })

  try {
    let store = createMemoryStore({ filePath: dbPath })
    store.updateSettings({ sessionEnabled: true, workspacePaths: [bizDir], historyDays: 7 })
    const ctx1 = {
      get(name) {
        if (name === 'sessionPersistence') return makePersistence(Symbol('p1'))
        if (name === 'sessions') return { list: () => [], get: () => undefined }
        return undefined
      },
    }
    const cap1 = createCapture({ ctx: ctx1, store, now: () => clock })
    const r1 = await cap1.captureSessions({ settleNow: false })
    assert.equal(r1.ok, true)
    assert.equal(r1.captured, 1)
    assert.equal(openCalls, 1)
    store.close()

    // 模拟重启（全新的 persistence.identity Symbol）：SQLite revision 与 eventCount 未变 → 0 次 open()
    store = createMemoryStore({ filePath: dbPath })
    const ctx2 = {
      get(name) {
        if (name === 'sessionPersistence') return makePersistence(Symbol('p2'))
        if (name === 'sessions') return { list: () => [], get: () => undefined }
        return undefined
      },
    }
    const cap2 = createCapture({ ctx: ctx2, store, now: () => clock + 60_000 })
    const r2 = await cap2.captureSessions({ settleNow: false })
    assert.equal(r2.ok, true)
    assert.equal(r2.read, 0)
    assert.equal(r2.skippedUnchanged, 1)
    assert.equal(openCalls, 1, '跨重启未变更的 DSH 0.3.0 SQLite 会话必须 0 次重新打开')
    store.close()
  } finally {
    await rm(rootDir, { recursive: true, force: true })
  }
})
