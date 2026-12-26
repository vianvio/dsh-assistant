import { readFile, stat, realpath } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { resolve, sep } from 'node:path'
import { guardLocalRequest, readJsonBody } from './pet-endpoint.js'
import { workbenchError } from './workbench-core.js'
import { handleLocalMcpHttpRequest } from './workbench-dstn-mcp.js'

export const WORKBENCH_ENDPOINT = '/plugins/dsh-assistant/workbench'
export const WORKBENCH_ASSETS = '/plugins/dsh-assistant/workbench-assets/'

const ASSETS = new Map([
  ['workbench-workspace-view.js', { file: new URL('./workbench-workspace-view.js', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['workbench-view.js', { file: new URL('./workbench-view.js', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['workbench-graph-view.js', { file: new URL('./workbench-graph-view.js', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['vendor/workbench-graph-libs.mjs', { file: new URL('./vendor/workbench-graph-libs.mjs', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['workbench-references.js', { file: new URL('./workbench-references.js', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['workbench-model-picker.js', { file: new URL('./workbench-model-picker.js', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['workbench-workspace-picker.js', { file: new URL('./workbench-workspace-picker.js', import.meta.url), mime: 'text/javascript; charset=utf-8' }],
  ['workbench.css', { file: new URL('./workbench.css', import.meta.url), mime: 'text/css; charset=utf-8' }],
])

function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function decode(value) {
  try { return decodeURIComponent(value) } catch { throw workbenchError('INVALID_PATH', '路径无效') }
}

export function createWorkbenchHandler(getCore, { archiveDir, logger = console } = {}) {
  return async (req, res) => {
    if (!guardLocalRequest(req, res, () => {}, (response, status, payload) => json(response, status, { error: { code: 'ACCESS_DENIED', message: payload.error } }))) return
    try {
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname
      if (path.startsWith(WORKBENCH_ASSETS)) {
        if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '不支持此方法' } })
        const asset = ASSETS.get(path.slice(WORKBENCH_ASSETS.length))
        if (!asset) throw workbenchError('NOT_FOUND', '资源不存在', 404)
        const body = await readFile(asset.file)
        res.writeHead(200, { 'content-type': asset.mime, 'content-length': body.length, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' })
        res.end(req.method === 'HEAD' ? undefined : body)
        return
      }
      if (path !== WORKBENCH_ENDPOINT && !path.startsWith(WORKBENCH_ENDPOINT + '/')) throw workbenchError('NOT_FOUND', '端点不存在', 404)
      const core = getCore()
      if (!core) throw workbenchError('NOT_READY', '工作台正在初始化，请稍后重试', 503)
      const route = path.slice(WORKBENCH_ENDPOINT.length) || '/state'
      const method = req.method
      const body = async (maxBytes = 350_000) => {
        if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw workbenchError('CONTENT_TYPE', '需要 JSON 请求', 415)
        try { return await readJsonBody(req, maxBytes) } catch (error) { throw workbenchError('INVALID_BODY', error.message, /large/.test(error.message) ? 413 : 400) }
      }
      const rawBody = async (maxBytes = 2 * 1024 * 1024) => {
        const chunks = []
        let total = 0
        for await (const chunk of req) {
          total += chunk.length
          if (total > maxBytes) throw workbenchError('INVALID_BODY', '请求体过大', 413)
          chunks.push(chunk)
        }
        return Buffer.concat(chunks)
      }

      if (method === 'GET' && route === '/workspace') return json(res, 200, core.workspace())
      if (method === 'GET' && route === '/state') return json(res, 200, core.snapshot())
      if (method === 'GET' && route === '/graph') {
        return json(res, 200, core.memoryGraph({
          domainId: url.searchParams.get('domainId') || null,
          includeDirectives: url.searchParams.get('includeDirectives') !== '0',
          since: url.searchParams.get('since') || null,
        }))
      }
      if (method === 'POST' && route === '/relations') return json(res, 201, core.upsertRelation(await body()))
      if (method === 'GET' && route === '/telemetry') return json(res, 200, core.telemetryStatus())
      if (method === 'POST' && route === '/telemetry/reset-breaker') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, core.resetCircuitBreaker(opts))
      }
      if (method === 'POST' && route === '/telemetry/recover') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.recoverBackgroundAnalysis(opts))
      }
      if (method === 'GET' && route === '/search') return json(res, 200, core.search(url.searchParams.get('q') ?? ''))
      if (method === 'GET' && route === '/understanding') return json(res, 200, core.understandingStatus())
      if (method === 'GET' && route === '/memory/novamem/status') return json(res, 200, core.novaMemoryStatus())
      if (method === 'POST' && route === '/memory/novamem/query') return json(res, 200, await core.queryNovaMemory(await body()))
      if (method === 'GET' && route === '/memory/novamem/snapshot') {
        const ns = url.searchParams.get('namespace') || null
        const includeText = url.searchParams.get('text') !== '0'
        return json(res, 200, core.novaMemorySnapshot(ns, { includeText }))
      }
      if (method === 'POST' && route === '/memory/novamem/drain') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.drainNovaMemory(opts?.namespace || null, opts))
      }
      if (method === 'PATCH' && route === '/memory/novamem/config') {
        return json(res, 200, core.configureNovaMemory(await body()))
      }
      if (method === 'GET' && route === '/memory/novamem/mcp/services') {
        return json(res, 200, await core.listNovaMemoryMcpServices({ force: url.searchParams.get('force') === '1' }))
      }
      if (method === 'POST' && route === '/memory/novamem/mcp/connect') {
        return json(res, 200, await core.connectNovaMemoryMcpService(await body()))
      }
      if (method === 'POST' && route === '/memory/novamem/mcp/pair') {
        return json(res, 200, await core.pairNovaMemoryMcpService(await body()))
      }
      if (method === 'POST' && (route === '/understanding/refresh' || route === '/synthesis/refresh')) return json(res, 202, await core.refreshUnderstanding(await body()))
      if (method === 'POST' && route === '/understanding/rebuild') return json(res, 202, await core.rebuildMemory(await body()))
      if (method === 'POST' && route === '/materials') return json(res, 201, core.createMaterial(await body()))
      if (method === 'POST' && route === '/matters/merge') return json(res, 200, core.mergeMatters(await body()))
      if (method === 'POST' && route === '/domains/merge') return json(res, 200, core.mergeDomains(await body()))
      if (method === 'POST' && route === '/interactions') return json(res, 200, core.submitInteractions(await body()))
      if (method === 'POST' && route === '/view-preferences') return json(res, 200, core.setViewPreference(await body()))
      if (method === 'POST' && route === '/focus-presentations') return json(res, 202, await core.refreshFocusPresentations(await body()))
      if (method === 'GET' && route === '/sessions') return json(res, 200, await core.sessions())
      if (method === 'POST' && route === '/sessions') return json(res, 201, await core.createSession(await body()))
      if (method === 'GET' && route === '/models') return json(res, 200, await core.models())
      if (method === 'PUT' && route === '/binding') return json(res, 200, await core.binding(await body()))
      if (method === 'PATCH' && route === '/settings') return json(res, 200, await core.updateSettings(await body()))
      if (method === 'POST' && route === '/assistant-workspace/repair') return json(res, 200, await core.repairAssistantWorkspace(await body().catch(() => ({}))))
      if (method === 'POST' && route === '/assistant-session/ensure') return json(res, 200, await core.ensureDedicatedSession(await body().catch(() => ({}))))
      if (method === 'GET' && route === '/assistant-sessions') {
        return json(res, 200, await core.listAssistantSessions({ refresh: url.searchParams.get('refresh') === '1' }))
      }
      if (method === 'POST' && route === '/assistant-sessions/remote-sync') {
        return json(res, 200, core.syncRemoteAssistantSessions(await body().catch(() => ({}))))
      }
      if (method === 'POST' && (route === '/assistant-sessions' || route === '/assistant-session/create')) {
        return json(res, 201, await core.createAssistantSession(await body().catch(() => ({}))))
      }
      if (method === 'POST' && route === '/assistant-session/select') {
        const input = await body()
        return json(res, 200, await core.selectAssistantSession(input?.sessionId))
      }
      if (method === 'POST' && route === '/assistant-session/quick-reply') {
        return json(res, 200, await core.quickReplyAssistantSession(await body().catch(() => ({}))))
      }
      if (method === 'POST' && route === '/references/register') return json(res, 201, core.registerReference(await body()))
      if (method === 'GET' && route === '/proposals') {
        return json(res, 200, {
          proposals: core.listProposals({
            sessionId: url.searchParams.get('sessionId') || null,
            status: url.searchParams.get('status') || null,
          }),
        })
      }
      if (method === 'PUT' && route === '/references') return json(res, 200, core.saveReferences(await body()))
      if (method === 'POST' && route === '/requests') return json(res, 202, core.submit(await body()))
      if (method === 'POST' && route === '/sync') return json(res, 202, await core.sync((await body()).source))
      if (method === 'GET' && route === '/recordings') return json(res, 200, core.listRecordings())
      if (method === 'GET' && route === '/recordings/search') return json(res, 200, core.searchRecordings(url.searchParams.get('q') ?? ''))
      if (method === 'POST' && route === '/recordings/sync') {
        const rawOpts = await body().catch(() => ({}))
        const qOpts = {
          ...(url.searchParams.has('providerId') ? { providerId: url.searchParams.get('providerId') } : {}),
          ...(url.searchParams.has('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
          ...(url.searchParams.has('sinceDays') ? { sinceDays: Number(url.searchParams.get('sinceDays')) } : {}),
          ...(url.searchParams.has('fullSync') ? { fullSync: url.searchParams.get('fullSync') === '1' || url.searchParams.get('fullSync') === 'true' } : {}),
          ...(url.searchParams.has('date') ? { date: url.searchParams.get('date') } : {}),
          ...(url.searchParams.has('taskUuid') ? { taskUuid: url.searchParams.get('taskUuid') } : {}),
        }
        return json(res, 202, await core.syncRecordings({ ...qOpts, ...(rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) }))
      }
      if (method === 'GET' && route === '/audio/sources') return json(res, 200, core.audioStatus())
      if (method === 'GET' && route === '/audio/speech/routes') {
        return json(res, 200, core.speechRoutesStatus())
      }
      if (method === 'GET' && route === '/audio/speech/mesh/pool') {
        return json(res, 200, await core.speechMeshPoolStatus({
          force: url.searchParams.get('force') === '1',
          includeOffline: url.searchParams.get('includeOffline') !== '0',
        }))
      }
      if (method === 'POST' && route === '/audio/speech/health') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.probeSpeechHealth(opts))
      }
      if (method === 'GET' && route === '/audio/asr/health') {
        return json(res, 200, await core.asrHealth({
          force: url.searchParams.get('force') !== '0',
          providerId: url.searchParams.get('providerId') || '',
        }))
      }
      if (route === '/audio/mcp') {
        const bodyText = method === 'POST' ? (await rawBody(16 * 1024 * 1024)).toString('utf8') : ''
        const mcpResp = await handleLocalMcpHttpRequest({
          method,
          headers: req.headers,
          bodyText,
          listTools: () => core.listAudioMcpTools({ force: false }).then((r) => r.tools),
          callTool: (name, args) => core.callAudioMcpTool({ name, arguments: args }).then((r) => r.result),
          readResource: (uri) => core.readAudioMcpResource(uri),
          logger,
        })
        if (!res.destroyed && !res.writableEnded) {
          const outHeaders = {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            ...(mcpResp.headers ?? {}),
            ...(mcpResp.body ? { 'content-length': Buffer.byteLength(mcpResp.body) } : {}),
          }
          res.writeHead(mcpResp.status, outHeaders)
          res.end(mcpResp.body || '')
        }
        return
      }
      if (method === 'GET' && route === '/audio/mcp/tools') {
        return json(res, 200, await core.listAudioMcpTools({ force: url.searchParams.get('force') === '1' }))
      }
      if (method === 'POST' && route === '/audio/mcp/call') {
        return json(res, 200, await core.callAudioMcpTool(await body(16 * 1024 * 1024)))
      }
      if (method === 'POST' && route === '/audio/dstn/send-code') {
        return json(res, 200, await core.dstnSendEmailCode(await body()))
      }
      if (method === 'POST' && route === '/audio/dstn/verify-code') {
        return json(res, 200, await core.dstnVerifyEmailCode(await body()))
      }
      if (method === 'POST' && route === '/audio/dstn/pair') {
        return json(res, 200, await core.dstnPairMcp(await body()))
      }
      if (method === 'GET' && route === '/audio/dstn/directory') {
        return json(res, 200, await core.dstnListDirectory())
      }
      if (method === 'GET' && route === '/audio/dsh-mcp/services') {
        return json(res, 200, await core.dshListMcpServices({ force: url.searchParams.get('force') === '1' }))
      }
      if (method === 'POST' && route === '/audio/dsh-mcp/connect') {
        return json(res, 200, await core.dshConnectMcpService(await body()))
      }
      if (method === 'POST' && route === '/audio/dsh-mcp/pair') {
        return json(res, 200, await core.dshPairMcpService(await body()))
      }
      if (method === 'POST' && route === '/audio/refine/batch') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        const result = await core.batchRefineRecordings(opts)
        return json(res, opts?.parallelMesh ? 200 : 202, result)
      }
      if (method === 'POST' && route === '/audio/mute') return json(res, 200, await core.setAudioMuted(await body().catch(() => ({}))))
      if (method === 'GET' && route === '/audio/live-context') {
        return json(res, 200, core.liveAudioContext({
          windowMinutes: url.searchParams.has('windowMinutes') ? Number(url.searchParams.get('windowMinutes')) : 10,
        }))
      }
      if (method === 'GET' && route === '/audio/recent') {
        return json(res, 200, core.recentHeard({
          limit: Number(url.searchParams.get('limit')) || 30,
          sinceMinutes: url.searchParams.has('sinceMinutes') ? Number(url.searchParams.get('sinceMinutes')) : 60,
          sourceId: url.searchParams.get('sourceId') || null,
          providerId: url.searchParams.get('providerId') || null,
        }))
      }
      if (method === 'GET' && route === '/voiceprints') return json(res, 200, core.listVoiceprints())
      if (method === 'GET' && route === '/voiceprints/pending') {
        return json(res, 200, core.listPendingVoiceprints({
          status: url.searchParams.get('status') || 'pending',
          limit: Number(url.searchParams.get('limit')) || 50,
        }))
      }
      if (method === 'POST' && route === '/voiceprints/migrate-engine') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.migrateVoiceprintsToRemote(opts))
      }
      if (method === 'POST' && route === '/voiceprints/cleanup-fragments') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, core.cleanupVoiceprintFragments(opts))
      }
      if (method === 'POST' && route === '/audio/ingest/stream/start') return json(res, 201, await core.pushAudioStreamStart(await body()))
      if (method === 'POST' && route === '/audio/ingest/file') return json(res, 202, await core.pushAudioFile(await body(48 * 1024 * 1024)))
      if (method === 'GET' && route === '/rsi/latest') return json(res, 200, core.rsiLatest())
      if (method === 'GET' && route === '/rsi/reviews') return json(res, 200, { reviews: core.rsiListReviews(Number(url.searchParams.get('limit')) || 14) })
      if (method === 'POST' && route === '/rsi/run') return json(res, 200, await core.rsiRunDaily(await body().catch(() => ({}))))
      if (method === 'GET' && route === '/tickets') {
        return json(res, 200, core.listTickets({
          status: url.searchParams.get('status') || null,
          workspace: url.searchParams.get('workspace') || null,
          matterId: url.searchParams.get('matterId') || null,
          limit: Number(url.searchParams.get('limit')) || 100,
        }))
      }
      if (method === 'POST' && route === '/tickets') return json(res, 201, await core.createTicket(await body()))
      if (method === 'POST' && route === '/tickets/batch') return json(res, 200, await core.executeBatchTickets(await body()))
      if (method === 'GET' && route === '/todos') {
        return json(res, 200, core.listDailyTodos({
          day: url.searchParams.get('day') || undefined,
          bucket: url.searchParams.get('bucket') || null,
          origin: url.searchParams.get('origin') || null,
          includeDeleted: url.searchParams.get('includeDeleted') === '1',
        }))
      }
      if (method === 'POST' && route === '/todos') return json(res, 201, core.createDailyTodo(await body()))
      if (method === 'POST' && route === '/todos/refresh') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.refreshDailyTodos(opts))
      }
      if (method === 'POST' && route === '/todos/schedule/authorize') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.authorizeSystemSchedule(opts))
      }
      if (method === 'POST' && route === '/todos/feishu/auth/start') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.startFeishuLogin(opts))
      }
      if (method === 'POST' && route === '/todos/feishu/auth/complete') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.completeFeishuLogin(opts))
      }
      if (method === 'POST' && route === '/todos/callback') return json(res, 200, core.receiveDailyTodoCallback(await body(), { channel: 'webhook', actor: 'webhook' }))
      if (method === 'GET' && route === '/todo-templates') {
        return json(res, 200, core.listDailyTodoTemplates({
          owner: url.searchParams.get('owner') || null,
          generationMode: url.searchParams.get('generationMode') || null,
        }))
      }
      if (method === 'POST' && route === '/todo-templates') return json(res, 201, core.createDailyTodoTemplate(await body()))
      if (method === 'GET' && route === '/routine-runs') {
        return json(res, 200, core.listDailyRoutineRuns({
          templateId: url.searchParams.get('templateId') || null,
          owner: url.searchParams.get('owner') || null,
          day: url.searchParams.get('day') || null,
          limit: Number(url.searchParams.get('limit')) || 30,
        }))
      }
      if (method === 'GET' && route === '/infra') {
        return json(res, 200, await core.infraOverview({
          refreshSync: url.searchParams.get('refreshSync') === '1',
        }))
      }
      if ((method === 'PUT' || method === 'POST') && route === '/infra/compute') {
        return json(res, 200, core.upsertInfraCompute(await body()))
      }
      if ((method === 'PUT' || method === 'POST') && route === '/infra/storage') {
        return json(res, 200, core.upsertInfraStorage(await body()))
      }
      if ((method === 'PUT' || method === 'POST') && route === '/infra/tasks') {
        return json(res, 200, core.upsertInfraTask(await body()))
      }
      if (method === 'GET' && route === '/infra/sandbox') {
        return json(res, 200, core.sandboxStatus())
      }
      if (method === 'POST' && route === '/infra/sandbox/audit') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.runSandboxAudit(opts))
      }
      if (method === 'POST' && route === '/infra/sandbox/upgrade') {
        return json(res, 200, core.upgradeSandboxProfile(await body()))
      }
      if (method === 'POST' && route === '/infra/sandbox/manifest') {
        return json(res, 200, core.generateSandboxManifest(await body()))
      }
      if (method === 'POST' && route === '/infra/sandbox/ingest') {
        const result = core.ingestSandboxEnvelope(await body(512 * 1024))
        return json(res, result.accepted ? 200 : 202, result)
      }
      if (method === 'GET' && route === '/infra/sandbox/quarantine') {
        return json(res, 200, core.listSandboxQuarantine({
          status: url.searchParams.get('status') || null,
          taskId: url.searchParams.get('taskId') || null,
          limit: Number(url.searchParams.get('limit')) || 50,
        }))
      }
      if (method === 'GET' && route === '/infra/sync') {
        return json(res, 200, await core.cloudSyncStatus())
      }
      if (method === 'POST' && route === '/infra/sync/now') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.runCloudSync(opts))
      }

      let m
      if ((m = /^\/infra\/sandbox\/quarantine\/([^/]+)\/resolve$/.exec(route)) && method === 'POST') {
        return json(res, 200, core.resolveSandboxQuarantine(decode(m[1]), await body()))
      }
      if ((m = /^\/todos\/([^/]+)\/callback$/.exec(route)) && method === 'POST') return json(res, 200, core.receiveDailyTodoCallback(await body(), { todoId: decode(m[1]), channel: 'webhook', actor: 'webhook' }))
      if ((m = /^\/todos\/([^/]+)\/feedback$/.exec(route)) && method === 'POST') return json(res, 200, core.submitDailyTodoFeedback(decode(m[1]), await body()))
      if ((m = /^\/todos\/([^/]+)\/promote-ticket$/.exec(route)) && method === 'POST') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 201, await core.promoteDailyTodoToTicket(decode(m[1]), opts))
      }
      if ((m = /^\/todos\/([^/]+)$/.exec(route)) && method === 'PATCH') return json(res, 200, core.updateDailyTodo(decode(m[1]), await body()))
      if ((m = /^\/todos\/([^/]+)$/.exec(route)) && method === 'DELETE') return json(res, 200, core.deleteDailyTodo(decode(m[1])))
      if ((m = /^\/todo-templates\/([^/]+)\/generate$/.exec(route)) && method === 'POST') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.generateDailyPlan(decode(m[1]), opts))
      }
      if ((m = /^\/todo-templates\/([^/]+)\/run$/.exec(route)) && method === 'POST') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        const result = await core.runAssistantRoutine(decode(m[1]), opts)
        return json(res, opts?.async === true ? 202 : 200, result)
      }
      if ((m = /^\/todo-templates\/([^/]+)\/runs$/.exec(route)) && method === 'GET') {
        return json(res, 200, core.listDailyRoutineRuns({
          templateId: decode(m[1]),
          limit: Number(url.searchParams.get('limit')) || 20,
        }))
      }
      if ((m = /^\/routine-runs\/([^/]+)$/.exec(route)) && method === 'GET') {
        return json(res, 200, core.getDailyRoutineRun(decode(m[1])))
      }
      if ((m = /^\/todo-templates\/([^/]+)$/.exec(route)) && method === 'PATCH') return json(res, 200, core.updateDailyTodoTemplate(decode(m[1]), await body()))
      if ((m = /^\/todo-templates\/([^/]+)$/.exec(route)) && method === 'DELETE') return json(res, 200, core.deleteDailyTodoTemplate(decode(m[1])))
      if ((m = /^\/tickets\/([^/]+)\/command$/.exec(route)) && method === 'POST') return json(res, 200, await core.executeTicketCommand(decode(m[1]), await body()))
      if ((m = /^\/tickets\/([^/]+)$/.exec(route)) && method === 'GET') return json(res, 200, core.getTicketDetail(decode(m[1])))
      if ((m = /^\/rsi\/reviews\/([^/]+)\/ack$/.exec(route)) && method === 'POST') return json(res, 200, core.rsiAckReview(decode(m[1]), await body().catch(() => ({}))))
      if ((m = /^\/rsi\/proposals\/([^/]+)\/approve$/.exec(route)) && method === 'POST') return json(res, 200, await core.rsiApproveProposal(decode(m[1])))
      if ((m = /^\/rsi\/proposals\/([^/]+)\/reject$/.exec(route)) && method === 'POST') return json(res, 200, await core.rsiRejectProposal(decode(m[1]), await body().catch(() => ({}))))
      if ((m = /^\/rsi\/proposals\/([^/]+)\/revert$/.exec(route)) && method === 'POST') return json(res, 200, await core.rsiRevertProposal(decode(m[1])))
      if ((m = /^\/audio\/sources\/([^/]+)\/toggle$/.exec(route)) && method === 'POST') return json(res, 200, await core.setAudioSourceEnabled(decode(m[1]), await body()))
      if ((m = /^\/audio\/sources\/([^/]+)\/sync$/.exec(route)) && method === 'POST') {
        const rawOpts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        const qOpts = {
          ...(url.searchParams.has('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
          ...(url.searchParams.has('sinceDays') ? { sinceDays: Number(url.searchParams.get('sinceDays')) } : {}),
          ...(url.searchParams.has('fullSync') ? { fullSync: url.searchParams.get('fullSync') === '1' || url.searchParams.get('fullSync') === 'true' } : {}),
          ...(url.searchParams.has('date') ? { date: url.searchParams.get('date') } : {}),
          ...(url.searchParams.has('taskUuid') ? { taskUuid: url.searchParams.get('taskUuid') } : {}),
        }
        return json(res, 202, await core.syncRecordings({ ...qOpts, ...(rawOpts && typeof rawOpts === 'object' ? rawOpts : {}), providerId: decode(m[1]) }))
      }
      if ((m = /^\/audio\/ingest\/stream\/([^/]+)\/chunk$/.exec(route)) && method === 'POST') {
        const sid = decode(m[1])
        const ctype = String(req.headers['content-type'] ?? '').toLowerCase()
        if (ctype.startsWith('application/octet-stream') || ctype.startsWith('audio/')) {
          const pcmBuffer = await rawBody(2 * 1024 * 1024)
          return json(res, 200, await core.pushAudioStreamChunk(sid, { pcmBuffer }))
        }
        return json(res, 200, await core.pushAudioStreamChunk(sid, await body(2 * 1024 * 1024)))
      }
      if ((m = /^\/audio\/ingest\/stream\/([^/]+)\/stop$/.exec(route)) && method === 'POST') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        return json(res, 200, await core.pushAudioStreamStop(decode(m[1]), opts))
      }
      if ((m = /^\/voiceprints\/samples\/([^/]+)\/audio$/.exec(route)) && ['GET', 'HEAD'].includes(method)) {
        const sample = core.getVoiceprintSampleAudio(decode(m[1]))
        if (!sample?.audioPath) throw workbenchError('AUDIO_UNAVAILABLE', '这条声纹没有可试听的音频样本', 404)
        await serveAudio(req, res, { metadata: { audioPath: sample.audioPath, audioMime: sample.audioMime } }, archiveDir)
        return
      }
      if ((m = /^\/voiceprints\/pending\/([^/]+)\/resolve$/.exec(route)) && method === 'POST') {
        return json(res, 200, core.resolveVoiceprint(decode(m[1]), await body()))
      }
      if ((m = /^\/voiceprints\/([^/]+)$/.exec(route)) && method === 'DELETE') {
        return json(res, 200, core.deleteVoiceprint(decode(m[1])))
      }
      if ((m = /^\/recordings\/([^/]+)\/transcript$/.exec(route)) && method === 'GET') {
        return json(res, 200, core.getRecordingTranscript(decode(m[1]), {
          limit: Number(url.searchParams.get('limit')) || 500,
          offset: Number(url.searchParams.get('offset')) || 0,
        }))
      }
      if ((m = /^\/recordings\/([^/]+)\/transcribe$/.exec(route)) && method === 'POST') return json(res, 202, core.transcribeRecording(decode(m[1]), await body()))
      if ((m = /^\/recordings\/([^/]+)\/refine$/.exec(route)) && method === 'POST') {
        const opts = req.headers['content-type'] ? await body().catch(() => ({})) : {}
        const result = await core.refineRecording(decode(m[1]), opts)
        return json(res, opts?.sync ? 200 : 202, result)
      }
      if ((m = /^\/matters\/([^/]+)$/.exec(route)) && method === 'GET') return json(res, 200, core.matter(decode(m[1])))
      if ((m = /^\/materials\/([^/]+)$/.exec(route)) && method === 'PATCH') return json(res, 200, core.updateMaterial(decode(m[1]), await body()))
      if ((m = /^\/stances\/([^/]+)$/.exec(route)) && method === 'PATCH') return json(res, 200, core.updateStance(decode(m[1]), await body()))
      if ((m = /^\/references\/([^/]+)$/.exec(route)) && method === 'GET') {
        const list = core.resolveReferences([decode(m[1])])
        if (!list[0]?.found) throw workbenchError('NOT_FOUND', '引用快照不存在', 404)
        return json(res, 200, list[0])
      }
      if ((m = /^\/proposals\/([^/]+)$/.exec(route)) && method === 'GET') return json(res, 200, core.getProposal(decode(m[1])))
      if ((m = /^\/proposals\/([^/]+)\/apply$/.exec(route)) && method === 'POST') return json(res, 200, core.applyProposal(decode(m[1]), await body().catch(() => ({}))))
      if ((m = /^\/proposals\/([^/]+)\/reject$/.exec(route)) && method === 'POST') return json(res, 200, core.rejectProposal(decode(m[1]), await body().catch(() => ({}))))
      if ((m = /^\/proposals\/([^/]+)\/revert$/.exec(route)) && method === 'POST') return json(res, 200, core.revertProposal(decode(m[1])))
      if ((m = /^\/claims\/([^/]+)\/verdict$/.exec(route)) && method === 'POST') return json(res, 200, core.verdictClaim(decode(m[1]), await body()))
      if ((m = /^\/relations\/([^/]+)$/.exec(route)) && method === 'DELETE') return json(res, 200, core.removeRelation(decode(m[1]), {}))
      if ((m = /^\/focuses\/([^/]+)\/presentation$/.exec(route)) && method === 'GET') return json(res, 200, core.focusPresentationStatus(decode(m[1])))
      if ((m = /^\/focuses\/([^/]+)\/graph$/.exec(route)) && method === 'GET') return json(res, 200, core.focusGraph(decode(m[1])))
      if ((m = /^\/focuses\/([^/]+)\/decisions$/.exec(route)) && method === 'POST') return json(res, 200, core.decideFocus(decode(m[1]), await body()))
      if ((m = /^\/entities\/([^/]+)$/.exec(route)) && method === 'PATCH') return json(res, 200, core.updateKnowledgeEntity(decode(m[1]), await body()))
      if ((m = /^\/entities\/([^/]+)\/identity$/.exec(route)) && method === 'POST') return json(res, 200, core.calibrateIdentity(decode(m[1]), await body()))
      if ((m = /^\/requests\/([^/]+)\/withdraw$/.exec(route)) && method === 'POST') return json(res, 200, await core.withdraw(decode(m[1])))
      if ((m = /^\/requests\/([^/]+)$/.exec(route)) && method === 'GET') {
        const request = core.store.getRequest(decode(m[1]))
        if (!request) throw workbenchError('NOT_FOUND', '请求不存在', 404)
        return json(res, 200, request)
      }
      if ((m = /^\/assistant-sessions\/([^/]+)\/select$/.exec(route)) && method === 'POST') {
        return json(res, 200, await core.selectAssistantSession(decode(m[1])))
      }
      if ((m = /^\/assistant-sessions\/([^/]+)$/.exec(route)) && method === 'PATCH') {
        const input = await body()
        return json(res, 200, await core.renameAssistantSession(decode(m[1]), input?.title))
      }
      if ((m = /^\/assistant-sessions\/([^/]+)$/.exec(route)) && method === 'DELETE') {
        return json(res, 200, await core.removeAssistantSession(decode(m[1]), { archive: url.searchParams.get('archive') === '1' }))
      }
      if ((m = /^\/items\/([^/]+)$/.exec(route)) && method === 'PATCH') return json(res, 200, core.updateItem(decode(m[1]), await body()))
      if ((m = /^\/evidence\/([^/]+)$/.exec(route)) && method === 'GET') {
        const value = core.store.getEvent(decode(m[1]))
        if (!value) throw workbenchError('NOT_FOUND', '来源片段不可用', 404)
        return json(res, 200, value)
      }
      if ((m = /^\/sources\/([^/]+)\/audio$/.exec(route)) && ['GET', 'HEAD'].includes(method)) {
        const source = core.store.getSource(decode(m[1]))
        await serveAudio(req, res, source, archiveDir)
        return
      }
      if (route === '/events' && method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? -1)
        if (!Number.isSafeInteger(after)) throw workbenchError('INVALID_CURSOR', '事件游标无效')
        const audioAfter = url.searchParams.has('audioAfter') ? Number(url.searchParams.get('audioAfter')) : null
        if (audioAfter !== null && !Number.isSafeInteger(audioAfter)) throw workbenchError('INVALID_CURSOR', '听觉事件游标无效')
        const makePayload = () => {
          const audioSt = core.audioStatus?.() ?? null
          return {
            revision: core.store.revision(),
            audioRevision: typeof core.audioRevision === 'function' ? core.audioRevision() : 0,
            activityRevision: typeof core.activityRevision === 'function' ? core.activityRevision() : 0,
            isListeningLive: Boolean(audioSt?.activeStreams?.length),
            arbiterState: audioSt?.arbiter?.state ?? null,
            activeEar: audioSt?.arbiter?.activeEar ?? null,
            macCaptureMode: audioSt?.arbiter?.macCaptureMode ?? null,
            macMicActive: Boolean(audioSt?.arbiter?.macMicActive),
            macSystemAudioActive: Boolean(audioSt?.arbiter?.macSystemAudioActive),
            parallelSystemAudioActive: Boolean(audioSt?.arbiter?.parallelSystemAudioActive),
            audioMuted: Boolean(audioSt?.arbiter?.muted),
            lastAudioEvent: typeof core.lastAudioEvent === 'function' ? core.lastAudioEvent() : null,
          }
        }
        const hasPending = () => (
          core.store.revision() > after
          || (audioAfter !== null && typeof core.audioRevision === 'function' && core.audioRevision() > audioAfter)
        )
        if (hasPending()) return json(res, 200, makePayload())
        await new Promise((done) => {
          let timeout
          let dispose = () => {}
          const finish = () => { clearTimeout(timeout); dispose(); res.off('close', finish); done() }
          dispose = core.subscribe(finish)
          timeout = setTimeout(finish, 20_000)
          res.once('close', finish)
        })
        return json(res, 200, makePayload())
      }
      throw workbenchError('NOT_FOUND', '端点不存在或方法不支持', 404)
    } catch (error) {
      const status = error.status ?? (error.code === 'ENOENT' ? 404 : 500)
      if (status >= 500) logger?.warn?.(`dsh-assistant: workbench endpoint: ${error.code ?? 'INTERNAL'} ${error.message}`)
      if (res.headersSent) { res.destroy(); return }
      json(res, status, { error: { code: error.code ?? 'INTERNAL', message: error.message ?? '操作失败', ...(error.details ? { details: error.details } : {}) } })
    }
  }
}

async function serveAudio(req, res, source, archiveDir) {
  const filePath = source?.metadata?.audioPath
  if (!filePath || !archiveDir) throw workbenchError('AUDIO_UNAVAILABLE', '这条录音没有本地音频归档', 404)
  const directory = await realpath(resolve(archiveDir))
  const file = await realpath(resolve(filePath))
  if (!file.startsWith(directory + sep)) throw workbenchError('AUDIO_SCOPE', '音频不在归档目录内', 403)
  const info = await stat(file)
  if (!info.isFile()) throw workbenchError('AUDIO_UNAVAILABLE', '音频文件不可用', 404)
  let start = 0, end = info.size - 1, status = 200
  const headers = {
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
    'content-type': ['audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4'].includes(source.metadata.audioMime) ? source.metadata.audioMime : 'application/octet-stream',
  }
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range)
    if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'content-range': 'bytes */' + info.size }); res.end(); return }
    if (!match[1]) start = Math.max(0, info.size - Number(match[2]))
    else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])) }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start < 0 || start >= info.size) {
      res.writeHead(416, { 'content-range': 'bytes */' + info.size }); res.end(); return
    }
    status = 206
    headers['content-range'] = `bytes ${start}-${end}/${info.size}`
  }
  headers['content-length'] = Math.max(0, end - start + 1)
  res.writeHead(status, headers)
  if (req.method === 'HEAD' || info.size === 0) { res.end(); return }
  await pipeline(createReadStream(file, { start, end }), res)
}
