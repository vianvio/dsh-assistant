/**
 * 工作台前端测试用的真实 HTTP fixture：只存在于 test/，产品代码不引用。
 * 形状严格按 docs/workbench-implementation-contract.md，出参由测试通过 reset/state 控制。
 */

import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const ROOT = new URL('../', import.meta.url)
const BASE = '/plugins/dsh-assistant/workbench'

const clone = (value) => JSON.parse(JSON.stringify(value))

function initial() {
  return {
    revision: 1,
    activityRevision: 1,
    bindingRevision: 1,
    settings: {
      sessionEnabled: true,
      workspacePaths: ['/Users/example/project'],
      recordingEnabled: false,
      dwsProfile: '',
      recordingScope: 'mine',
      pollMinutes: 30,
      dayStart: '08:00',
      dayEnd: '23:00',
      briefTimes: ['08:30', '12:30', '18:30', '22:30'],
      timezone: 'Asia/Shanghai',
      historyDays: 7,
      provider: 'fixture-provider',
      model: 'fixture-model',
      dailyTokenBudget: 0,
      archiveAudio: true,
      notifications: true,
    },
    binding: null,
    items: [
      {
        id: 'item-release',
        type: 'task',
        title: '确认发布清单',
        summary: '发布清单还差兼容性一项，确认后交给发布同学。',
        project: '发布',
        status: 'open',
        planDate: '2026-11-10T01:00:00.000Z',
        dueDate: '2026-11-11T10:00:00.000Z',
        owner: '我',
        priority: 'high',
        evidenceIds: ['ev-release-1', 'ev-release-2'],
        version: 1,
        updatedAt: '2026-11-09T08:30:00.000Z',
        userOverrides: {},
      },
      {
        id: 'item-review',
        type: 'question',
        title: '接口验收由谁收尾',
        summary: '接口组只回了部分意见，收尾责任人没有写清。',
        project: '接口联调',
        status: 'uncertain',
        planDate: null,
        dueDate: '2026-11-12T04:00:00.000Z',
        owner: '',
        priority: 'normal',
        evidenceIds: ['ev-review-1'],
        version: 4,
        updatedAt: '2026-11-09T09:15:00.000Z',
        userOverrides: {},
      },
    ],
    evidence: [
      {
        id: 'ev-release-1',
        sourceId: 'src-session-a',
        version: 2,
        text: '发布清单只差兼容性验证，明天上午一起看。',
        role: 'user',
        occurredAt: '2026-11-09T08:20:00.000Z',
        locator: { sessionId: 'sess-alpha', fromSeq: 120, toSeq: 124 },
      },
      {
        id: 'ev-release-2',
        sourceId: 'src-recording-a',
        version: 1,
        text: '兼容性这一项今天先不要合入，等结果出来。',
        role: 'assistant',
        occurredAt: '2026-11-09T08:28:00.000Z',
        locator: { recordingId: 'rec-a', startMs: 184000, endMs: 210000 },
      },
      {
        id: 'ev-review-1',
        sourceId: 'src-session-b',
        version: 3,
        text: '接口组回了部分验收意见，完整结论还没有给。',
        role: 'assistant',
        occurredAt: '2026-11-09T09:10:00.000Z',
        locator: { sessionId: 'sess-beta', fromSeq: 326, toSeq: 330 },
      },
    ],
    sources: [
      {
        id: 'src-session-a',
        kind: 'session',
        title: '发布协作会话',
        version: 3,
        discoveredAt: '2026-11-09T08:00:00.000Z',
        occurredAt: '2026-11-09T08:20:00.000Z',
        updatedAt: '2026-11-09T08:30:00.000Z',
        status: 'analyzed',
        metadata: { workspace: '/Users/example/project' },
        ingestedSeq: 124,
        analyzedSeq: 124,
      },
      {
        id: 'src-recording-a',
        kind: 'recording',
        title: '发布同步录音',
        version: 1,
        discoveredAt: '2026-11-09T08:25:00.000Z',
        occurredAt: '2026-11-09T08:28:00.000Z',
        updatedAt: '2026-11-09T08:31:00.000Z',
        status: 'transcribed',
        metadata: { durationMs: 900000 },
        ingestedSeq: 0,
        analyzedSeq: 0,
        error: '',
      },
    ],
    rawEvidence: [],
    evidenceDelayMs: 0,
    board: null,
    graphs: {},
    briefs: [
      {
        id: 'brief-1',
        slot: '08:30',
        title: '早间简报',
        version: 1,
        generatedAt: '2026-11-09T00:30:00.000Z',
        summary: '今天优先确认发布清单；接口验收仍缺完整结论。',
        text: '今天优先确认发布清单；接口验收仍缺完整结论。',
      },
    ],
    requests: [],
    notices: [],
    references: { references: [], draft: '' },
    bindingRevision: 1,
    sessions: [
      { id: 'sess-alpha', title: '发布协作', cwd: '/Users/example/project', workspaceId: 'ws-1' },
      { id: 'sess-beta', title: '接口联调', cwd: '/Users/example/project', workspaceId: 'ws-1' },
    ],
    capabilities: { sessions: true, recordings: true, models: true, focusPresentation: true },
    connectionStatus: {
      session: { available: true, running: false, pendingInput: false },
      ingestion: { running: true, lastSyncAt: '2026-11-09T10:00:00.000Z', nextRunAt: '2026-11-09T10:30:00.000Z' },
    },
    modelsResponse: { providers: ['fixture-provider'], modelCatalog: { 'fixture-provider': ['fixture-model', 'fixture-model-pro'] } },
    fail: {},
    receipts: {},
    nextSession: 1,
    nextRequest: 1,
    nextBrief: 2,
    briefOnRequest: false,
  }
}

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
}

export async function createFixtureServer() {
  let state = initial()
  const log = []

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    try {
      if (path === '/' || path === '/index.html') {
        const html = await readFile(fileURLToPath(new URL('./workbench-fixture-page.html', import.meta.url)), 'utf8')
        send(res, 200, html, MIME['.html'])
        return
      }
      if (path === '/workbench-view.js' || path === '/workbench-workspace-view.js' || path === '/workbench-references.js' || path === '/workbench.css') {
        const file = path.slice(1)
        const body = await readFile(fileURLToPath(new URL(`src/${file}`, ROOT)), 'utf8')
        send(res, 200, body, MIME[file.endsWith('.css') ? '.css' : '.js'])
        return
      }
      if (path === '/favicon.ico') { res.writeHead(204); res.end(); return }
      if (!path.startsWith(BASE)) { sendJson(res, 404, { error: { code: 'not_found', message: `no route ${path}` } }); return }

      const suffix = path.slice(BASE.length) || '/'
      const method = req.method ?? 'GET'
      const body = method === 'GET' || method === 'HEAD' ? {} : await readBody(req)

      if (state.fail.state && method === 'GET' && suffix === '/state') {
        sendJson(res, 503, { error: { code: 'unavailable', message: 'fixture state unavailable' } })
        return
      }

      if (method === 'GET' && suffix === '/state') {
        sendJson(res, 200, snapshot())
        return
      }
      if (method === 'GET' && suffix === '/sessions') {
        sendJson(res, 200, { sessions: state.sessions })
        return
      }
      if (method === 'POST' && suffix === '/sessions') {
        log.push({ method, path: suffix, body: clone(body) })
        const id = `sess-new-${state.nextSession++}`
        const session = { id, title: String(body.title ?? '新会话'), cwd: String(body.cwd ?? ''), workspaceId: 'ws-1' }
        state.sessions.push(session)
        mutate()
        sendJson(res, 200, { sessionId: id, title: session.title })
        return
      }
      if (method === 'PUT' && suffix === '/binding') {
        log.push({ method, path: suffix, body: clone(body) })
        if (body.expectedRevision !== undefined && body.expectedRevision !== state.bindingRevision) {
          sendJson(res, 409, { error: { code: 'binding_conflict', message: `绑定代次已变为 ${state.bindingRevision}` } })
          return
        }
        const sessionId = body.sessionId ?? null
        if (sessionId === null) {
          state.binding = null
        } else {
          const session = state.sessions.find((entry) => entry.id === sessionId)
          if (!session) { sendJson(res, 404, { error: { code: 'session_not_found', message: '会话不存在' } }); return }
          state.binding = { sessionId, title: session.title, workspaceId: session.workspaceId, revision: state.bindingRevision + 1, updatedAt: new Date().toISOString() }
        }
        state.bindingRevision += 1
        mutate()
        sendJson(res, 200, state.binding)
        return
      }
      if (method === 'PATCH' && suffix === '/settings') {
        log.push({ method, path: suffix, body: clone(body) })
        if (state.fail.settings) { sendJson(res, 503, { error: { code: 'unavailable', message: 'settings fixture failure' } }); return }
        state.settings = { ...state.settings, ...body }
        mutate()
        sendJson(res, 200, state.settings)
        return
      }
      if (method === 'PUT' && suffix === '/references') {
        log.push({ method, path: suffix, body: clone(body) })
        if (state.fail.references) { sendJson(res, 503, { error: { code: 'unavailable', message: 'references fixture failure' } }); return }
        state.references = { references: Array.isArray(body.references) ? body.references : [], draft: String(body.draft ?? '') }
        mutate()
        sendJson(res, 200, state.references)
        return
      }
      if (method === 'GET' && suffix === '/models') {
        if (state.fail.models) { sendJson(res, 503, { error: { code: 'unavailable', message: 'models fixture failure' } }); return }
        sendJson(res, 200, state.modelsResponse)
        return
      }
      if (method === 'POST' && suffix === '/requests') {
        log.push({ method, path: suffix, body: clone(body) })
        if (state.fail.requests) { sendJson(res, 502, { error: { code: 'delivery_failed', message: 'request fixture failure' } }); return }
        if (!state.binding) { sendJson(res, 409, { error: { code: 'not_bound', message: '尚未绑定主对话' } }); return }
        const request = {
          id: String(body.id ?? `req-${state.nextRequest++}`),
          sessionId: state.binding.sessionId,
          bindingRevision: body.bindingRevision ?? state.bindingRevision,
          itemId: body.itemId,
          question: String(body.question ?? ''),
          references: Array.isArray(body.references) ? body.references : [],
          replyTarget: body.replyTarget === 'session' ? 'session' : 'inline',
          status: 'prepared',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          answer: '',
          receipts: [],
        }
        state.requests.push(request)
        mutate()
        sendJson(res, 200, request)
        return
      }
      const withdrawMatch = /^\/requests\/([^/]+)\/withdraw$/.exec(suffix)
      if (method === 'POST' && withdrawMatch) {
        log.push({ method, path: suffix, body: clone(body) })
        const request = state.requests.find((entry) => entry.id === decodeURIComponent(withdrawMatch[1]))
        if (!request) { sendJson(res, 404, { error: { code: 'not_found', message: '请求不存在' } }); return }
        request.status = 'withdrawn'
        request.updatedAt = new Date().toISOString()
        mutate()
        sendJson(res, 200, request)
        return
      }
      const itemMatch = /^\/items\/([^/]+)$/.exec(suffix)
      if (method === 'PATCH' && itemMatch) {
        log.push({ method, path: suffix, body: clone(body) })
        const id = decodeURIComponent(itemMatch[1])
        const item = state.items.find((entry) => entry.id === id)
        if (!item) { sendJson(res, 404, { error: { code: 'not_found', message: '事项不存在' } }); return }
        if (state.forceItemConflict) {
          sendJson(res, 409, { error: { code: 'version_conflict', message: `事项版本已变为 ${item.version}` } })
          return
        }
        if (body.expectedVersion !== item.version) {
          sendJson(res, 409, { error: { code: 'version_conflict', message: `事项版本已变为 ${item.version}` } })
          return
        }
        const before = clone(item)
        Object.assign(item, body.patch ?? {}, { version: item.version + 1, updatedAt: new Date().toISOString() })
        state.receipts[String(body.operationId)] = { itemId: id, before }
        mutate()
        sendJson(res, 200, { item, receipt: { operationId: body.operationId, text: 'fixture 已提交', patch: clone(body.patch ?? {}) } })
        return
      }
      const undoMatch = /^\/receipts\/([^/]+)\/undo$/.exec(suffix)
      if (method === 'POST' && undoMatch) {
        log.push({ method, path: suffix, body: clone(body) })
        const operationId = decodeURIComponent(undoMatch[1])
        const receipt = state.receipts[operationId]
        if (!receipt) { sendJson(res, 404, { error: { code: 'not_found', message: '回执不存在' } }); return }
        const item = state.items.find((entry) => entry.id === receipt.itemId)
        if (item) Object.assign(item, receipt.before, { version: item.version + 1, updatedAt: new Date().toISOString() })
        delete state.receipts[operationId]
        mutate()
        sendJson(res, 200, { item, receipt: { operationId: body.operationId, text: 'fixture 已撤销' } })
        return
      }
      if (method === 'POST' && suffix === '/sync') {
        log.push({ method, path: suffix, body: clone(body) })
        if (state.fail.sync) { sendJson(res, 503, { error: { code: 'unavailable', message: 'sync fixture failure' } }); return }
        if (state.rejectSync) { sendJson(res, 200, { accepted: false }); return }
        mutate()
        sendJson(res, 200, { accepted: true })
        return
      }
      if (method === 'POST' && suffix === '/briefs') {
        log.push({ method, path: suffix, body: clone(body) })
        if (state.fail.briefs) { sendJson(res, 503, { error: { code: 'unavailable', message: 'brief fixture failure' } }); return }
        if (state.rejectBrief) { sendJson(res, 200, { accepted: false }); return }
        if (state.briefOnRequest) {
          state.briefs.push({ id: `brief-${state.nextBrief}`, slot: 'manual', title: `手动简报 ${state.nextBrief}`, version: 1, generatedAt: new Date().toISOString(), summary: 'fixture 生成的新简报。', text: 'fixture 生成的新简报。' })
          state.nextBrief += 1
        }
        mutate()
        sendJson(res, 200, { accepted: true })
        return
      }
      const evidenceMatch = /^\/evidence\/([^/]+)$/.exec(suffix)
      if (method === 'GET' && evidenceMatch) {
        log.push({ method, path: suffix, body: null })
        const id = decodeURIComponent(evidenceMatch[1])
        if (Number(state.evidenceDelayMs) > 0) await new Promise((resolve) => setTimeout(resolve, Number(state.evidenceDelayMs)))
        // 模拟 snapshot 只截最新 500 条：证据仍在库中，可通过单条 GET 读取。
        const evidence = state.evidence.find((entry) => entry.id === id)
          ?? (Array.isArray(state.rawEvidence) ? state.rawEvidence : []).find((entry) => entry.id === id)
        if (!evidence) { sendJson(res, 404, { error: { code: 'not_found', message: '依据不存在' } }); return }
        sendJson(res, 200, { evidence })
        return
      }
      if (method === 'POST' && suffix === '/interactions') {
        if (state.fail.interactions) { sendJson(res, 503, { error: { code: 'unavailable', message: 'interactions fixture failure' } }); return }
        log.push({ method, path: suffix, body })
        const events = Array.isArray(body?.events) ? body.events : []
        sendJson(res, 200, { accepted: events.length, records: events, revision: state.revision })
        return
      }
      if (method === 'POST' && suffix === '/focus-presentations') {
        log.push({ method, path: suffix, body })
        if (state.fail.presentation) { sendJson(res, 503, { error: { code: 'unavailable', message: 'presentation fixture failure' } }); return }
        if (state.fail.presentationAccepted === false) { sendJson(res, 202, { accepted: false, error: { code: 'not_accepted', message: 'fixture presentation not accepted' } }); return }
        sendJson(res, 202, { accepted: true, focusIds: body?.focusIds || [] })
        return
      }
      const presentationMatch = /^\/focuses\/([^/]+)\/presentation$/.exec(suffix)
      if (method === 'GET' && presentationMatch) {
        const id = decodeURIComponent(presentationMatch[1])
        const focus = (Array.isArray(state.board?.focuses) ? state.board.focuses : []).find((entry) => String(entry.id) === id)
        if (!focus) { sendJson(res, 404, { error: { code: 'not_found', message: '焦点不存在' } }); return }
        sendJson(res, 200, { focusId: id, status: focus.presentation?.state || 'ready', oneLine: focus.oneLine || '', interpretations: focus.interpretations || [], presentation: focus.presentation || {} })
        return
      }
      const decisionMatch = /^\/focuses\/([^/]+)\/decisions$/.exec(suffix)
      if (method === 'POST' && decisionMatch) {
        const id = decodeURIComponent(decisionMatch[1])
        log.push({ method, path: suffix, body })
        const focus = (Array.isArray(state.board?.focuses) ? state.board.focuses : []).find((entry) => String(entry.id) === id)
        if (!focus) { sendJson(res, 404, { error: { code: 'not_found', message: '焦点不存在' } }); return }
        if (state.fail.decision) { sendJson(res, 503, { error: { code: 'unavailable', message: 'decision fixture failure' } }); return }
        if (body?.choice === 'interpretation') {
          const option = (Array.isArray(focus.interpretations) ? focus.interpretations : []).find((entry) => String(entry.id) === String(body?.interpretationId))
          focus.understanding = { ...(focus.understanding || {}), interpretation: option ? { id: option.id, text: option.text } : { id: body?.interpretationId, text: '' } }
        } else if (body?.choice === 'note') {
          const next = { ...(focus.understanding || {}), decision: 'note', note: body?.note || '' }
          delete next.interpretation
          focus.understanding = next
        } else {
          focus.understanding = { ...(focus.understanding || {}), decision: body?.choice || '', note: body?.note || '' }
        }
        state.revision += 1
        sendJson(res, 200, { focus, interaction: { id: body?.id || `decision-${id}`, kind: 'decision', targetType: 'focus', targetId: id }, receipt: { operationId: body?.id || `decision-${id}` }, revision: state.revision })
        return
      }
      const graphMatch = /^\/focuses\/([^/]+)\/graph$/.exec(suffix)
      if (method === 'GET' && graphMatch) {
        if (state.fail.graph) { sendJson(res, 503, { error: { code: 'unavailable', message: 'graph fixture failure' } }); return }
        const id = decodeURIComponent(graphMatch[1])
        const focus = (Array.isArray(state.board?.focuses) ? state.board.focuses : []).find((entry) => String(entry.id) === id)
        if (!focus) { sendJson(res, 404, { error: { code: 'not_found', message: '焦点不存在' } }); return }
        if (state.graphs?.[id]) { sendJson(res, 200, state.graphs[id]); return }
        const nodes = [
          { id: String(focus.id), kind: 'focus', label: focus.title, status: focus.status, evidenceIds: focus.evidenceIds || [], metadata: {} },
          ...(focus.project ? [{ id: String(focus.project.id || focus.project.label), kind: 'project', label: focus.project.label, status: 'confirmed', evidenceIds: [], metadata: {} }] : []),
          ...(focus.primary ? [{ id: String(focus.primary.itemId), kind: 'item', label: focus.primary.title, status: focus.primary.status || '', evidenceIds: [], metadata: {} }] : []),
          ...(Array.isArray(focus.peopleIds) ? focus.peopleIds.map((personId) => {
            const person = (Array.isArray(state.board?.people) ? state.board.people : []).find((entry) => String(entry.id) === String(personId))
            return { id: String(personId), kind: 'person', label: person?.displayName || person?.label || String(personId), status: person?.status || 'candidate', evidenceIds: person?.evidenceIds || [], metadata: { version: person?.version, role: person?.metadata?.role || '' } }
          }) : []),
          { id: `judgment:${focus.id}`, kind: 'judgment', label: '合成判断', status: 'confirmed', evidenceIds: focus.evidenceIds || [], metadata: { note: '用户明确判断的合成备注' } },
          { id: `custom:${focus.id}`, kind: 'custom', label: '未知类型节点', status: 'candidate', evidenceIds: [], metadata: {} },
        ]
        const edges = nodes.slice(1).map((node, index) => ({ id: `edge-${index}`, fromId: String(focus.id), toId: node.id, kind: 'related_to', label: index ? '关联' : '项目', status: node.kind === 'judgment' ? 'confirmed' : 'candidate', evidenceIds: [] }))
        sendJson(res, 200, { focusId: id, nodes, edges, truncated: false })
        return
      }
      const entityMatch = /^\/entities\/([^/]+)$/.exec(suffix)
      if (method === 'PATCH' && entityMatch) {
        log.push({ method, path: suffix, body })
        if (state.fail.entity) { sendJson(res, 503, { error: { code: 'unavailable', message: 'entity fixture failure' } }); return }
        sendJson(res, 200, { entity: { id: decodeURIComponent(entityMatch[1]), ...(body?.patch || {}), version: body?.expectedVersion } })
        return
      }
      const identityMatch = /^\/entities\/([^/]+)\/identity$/.exec(suffix)
      if (method === 'POST' && identityMatch) {
        log.push({ method, path: suffix, body })
        if (state.fail.identity) { sendJson(res, 503, { error: { code: 'unavailable', message: 'identity fixture failure' } }); return }
        sendJson(res, 200, { relation: { id: `identity-${Date.now()}`, ...body } })
        return
      }
      sendJson(res, 404, { error: { code: 'not_found', message: `no route ${suffix}` } })
    } catch (error) {
      sendJson(res, 500, { error: { code: 'fixture_error', message: String(error?.message ?? error) } })
    }
  })

  function snapshot() {
    return {
      revision: state.revision,
      activityRevision: state.activityRevision,
      bindingRevision: state.bindingRevision,
      settings: state.settings,
      binding: state.binding,
      items: state.items,
      evidence: state.evidence,
      sources: state.sources,
      briefs: state.briefs,
      requests: state.requests,
      notices: state.notices,
      references: state.references,
      board: state.board,
      capabilities: state.capabilities,
      connectionStatus: state.connectionStatus,
    }
  }

  function mutate() { state.revision += 1; state.activityRevision += 1 }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const url = `http://127.0.0.1:${address.port}/`

  return {
    url,
    log,
    get state() { return state },
    reset(overrides = {}) {
      const base = initial()
      state = { ...base, ...clone(overrides) }
      if (overrides.settings) state.settings = { ...base.settings, ...clone(overrides.settings) }
      log.length = 0
    },
    mutate,
    touch() { mutate() },
    activity() { state.activityRevision += 1 },
    close() {
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  return JSON.parse(text)
}
