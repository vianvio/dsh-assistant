/**
 * 采集/分析测试用的 DSH 侧替身。
 *
 * 形状照 Cordis Inspect 核实过的契约：
 *  - `sessionQuery.listSessions() -> SessionRecord[]`（{header,live,persisted}）
 *  - `sessionQuery.filterEvents(id, filters) -> [{sessionId,seq,type,time,surface,text}]`
 *  - `sessionQuery.readTitle(id) -> SessionTitleSnapshot|undefined`
 *  - `sessionQuery.readEvent({sessionId,seq,before,after}) -> {target}`
 *  - `llm.stream(GenerateOptions) -> AsyncIterable<StreamChunk>`
 */

export function userDoc(seq, time, text) {
  return { sessionId: 's1', seq, type: 'user/message', time, text, surface: 'current' }
}

export function assistantDoc(seq, time, text) {
  return { sessionId: 's1', seq, type: 'assistant/message', time, text, surface: 'current' }
}

export function toolDoc(seq, time, text, type = 'tool/result') {
  return { sessionId: 's1', seq, type, time, text, surface: 'current' }
}

export function sessionRecord({ id = 's1', cwd = '/workspace', createdAt = 1_700_000_000_000, origin } = {}) {
  return {
    header: { version: 1, id, createdAt, cwd, isSeeded: false, ...(origin ? { origin } : {}) },
    live: true,
    persisted: true,
  }
}

/** 原始事件里存 `message.source.rpcId`（用户消息归属的首选依据）。 */
export function userRawEvent(rpcId, text = '') {
  return {
    type: 'user/message',
    data: {
      id: 'm1',
      role: 'user',
      source: { kind: 'user', ...(rpcId ? { rpcId } : {}) },
      content: [{ type: 'text', text }],
    },
  }
}

/** 把测试里的"搜索文档"折成原始事件（只有 content 里的 text block 是可见正文）。 */
function deriveRawEvent(doc) {
  const base = { type: doc.type, seq: doc.seq, time: doc.time }
  if (doc.type === 'user/message') {
    return { ...base, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: doc.text }] } }
  }
  if (doc.type === 'assistant/message') {
    return { ...base, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: doc.text }] }, stream: [] } }
  }
  if (doc.type === 'tool/result') {
    return { ...base, data: { message: { role: 'tool', content: [{ type: 'text', text: doc.text }], toolCallId: `call-${doc.seq}` } } }
  }
  if (doc.type === 'tool/call') {
    return { ...base, data: { turn: 1, step: 1, callId: `call-${doc.seq}`, name: 'some_tool', arguments: doc.text } }
  }
  return { ...base, data: {} }
}

export function createSessionQuery({ sessions = [], events = {}, titles = {}, raw = {}, readSessionEnabled = true } = {}) {
  const calls = { list: 0, filterSessions: [], filterEvents: [], title: [], readEvent: [], readSession: [] }
  const rawFor = (sessionId, seq) => raw[`${sessionId}:${seq}`]
  // 覆盖用的 raw 可能只带 data（如 rpcId 测试），seq/time/type 仍取文档的
  const eventFor = (doc, sessionId) => {
    const base = deriveRawEvent(doc)
    const override = rawFor(sessionId, doc.seq)
    return override ? { ...base, ...override, seq: doc.seq, time: doc.time, type: doc.type } : base
  }
  const eventsFor = (sessionId) => (events[sessionId] ?? []).map((doc) => eventFor(doc, sessionId))
  const query = {
    calls,
    async listSessions() {
      calls.list += 1
      return sessions
    },
    async filterSessions(filters) {
      calls.filterSessions.push(filters)
      const cwdValues = new Set(filters?.find((filter) => filter.kind === 'cwd')?.values ?? [])
      const idValues = new Set(filters?.find((filter) => filter.kind === 'id')?.values ?? [])
      return sessions.filter((record) => {
        if (idValues.size) return idValues.has(record.header.id)
        return cwdValues.size === 0 || cwdValues.has(record.header.cwd)
      })
    },
    async filterEvents(sessionId, filters) {
      calls.filterEvents.push({ sessionId, filters })
      const seqFrom = filters?.find((filter) => filter.kind === 'seq')?.from ?? 1
      const timeFrom = filters?.find((filter) => filter.kind === 'time')?.from
      return (events[sessionId] ?? []).filter((doc) => doc.seq >= seqFrom && (timeFrom === undefined || doc.time >= timeFrom))
    },
    async readTitle(sessionId) {
      calls.title.push(sessionId)
      return titles[sessionId] ? { title: titles[sessionId] } : undefined
    },
    async readEvent({ sessionId, seq }) {
      calls.readEvent.push({ sessionId, seq })
      const doc = (events[sessionId] ?? []).find((item) => item.seq === seq)
      return { target: doc ? eventFor(doc, sessionId) : undefined }
    },
  }
  if (readSessionEnabled) {
    query.readSession = async (sessionId) => {
      calls.readSession.push(sessionId)
      return {
        session: { version: 1, id: sessionId, createdAt: 0, isSeeded: false },
        inheritedEventCount: 0,
        events: eventsFor(sessionId),
      }
    }
  }
  return query
}

/**
 * 假的 `ctx.llm`：按脚本逐次返回文本（或抛错）。
 * `replies` 每一项：字符串（模型文本）/ `{text, usage}` / `{error}`。
 */
export function createLlm(replies = []) {
  const calls = []
  const queue = [...replies]
  return {
    calls,
    stream(options) {
      calls.push(options)
      const reply = queue.length > 1 ? queue.shift() : queue[0]
      const resolved = typeof reply === 'function' ? reply(options) : reply
      const payload = typeof resolved === 'string' ? { text: resolved } : resolved ?? { text: '{"items":[]}' }
      return (async function* generate() {
        if (payload.error) throw payload.error
        const text = String(payload.text ?? '')
        if (text) yield { type: 'text-delta', index: 0, text }
        yield { type: 'usage', usage: payload.usage ?? { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

export function createCtx({ query, llm } = {}) {
  const services = { sessionQuery: query, llm }
  return {
    get(name) {
      return services[name]
    },
    ...services,
  }
}

/**
 * 假的 DWS 客户端（与 workbench-dws 的返回形状一致）。
 * `transcripts[taskUuid]` 可以是 `{segments, complete}` 或返回它的函数。
 */
export function createFakeDws({
  authenticated = true,
  rows = [],
  transcripts = {},
  archive = () => ({ status: 'unavailable', reason: 'no_media_address', detail: '临存过期' }),
  listComplete = true,
  authError,
} = {}) {
  const calls = { auth: 0, list: [], transcript: [], archive: [] }
  return {
    calls,
    async authStatus() {
      calls.auth += 1
      if (authError) return { authenticated: false, error: authError }
      return authenticated ? { authenticated: true } : { authenticated: false, error: new Error('dws 未授权') }
    },
    async listMinutes(options = {}) {
      calls.list.push(options)
      return { rows, complete: listComplete, nextToken: listComplete ? undefined : 'cursor-1', pages: 1, command: 'minutes +list-all' }
    },
    async readTranscript(taskUuid, options = {}) {
      calls.transcript.push({ taskUuid, options })
      const entry = transcripts[taskUuid]
      const value = typeof entry === 'function' ? entry() : entry
      return { segments: value?.segments ?? [], complete: value?.complete !== false, pages: 1 }
    },
    async archiveRecording(request) {
      calls.archive.push(request)
      return archive(request)
    },
  }
}

/** 生成一条录音目录行。 */
export function recordingRow(taskUuid, overrides = {}) {
  return {
    taskUuid,
    title: `会议 ${taskUuid}`,
    occurredAt: '2026-11-10T01:00:00Z',
    durationMs: 600_000,
    shareUrl: `https://shanji.dingtalk.com/app/transcribes/${taskUuid}`,
    ...overrides,
  }
}

export function transcriptOf(texts, { speaker = '甲', spacingMs = 5_000 } = {}) {
  return {
    complete: true,
    segments: texts.map((text, index) => ({ index, text, speaker, startMs: index * spacingMs })),
  }
}

/** 提炼结果的最小合法 JSON。 */
export function itemsJson({ evidenceId, title = '评审引导页', type = 'task' } = {}) {
  return JSON.stringify({
    items: [
      {
        type,
        title,
        summary: '来自证据的摘要',
        status: 'open',
        priority: 'high',
        evidenceIds: [evidenceId],
      },
    ],
  })
}

/**
 * 带事件总线的 ctx：`on(name, fn)` 返回取消订阅（与 Cordis `ctx.on` 一致），
 * `emit(name, ...args)` 供测试手动触发 `session/event`。
 */
export function createBusCtx({ query, llm } = {}) {
  const listeners = new Map()
  const base = createCtx({ query, llm })
  const bus = {
    ...base,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => {
        listeners.get(name)?.delete(fn)
      }
    },
    emit(name, ...args) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    },
    count(name) {
      return listeners.get(name)?.size ?? 0
    },
  }
  return bus
}

/** 假的 Session 对象（事件回调只用到 id）。 */
export function sessionStub(id = 's1') {
  return { id, header: { id } }
}
