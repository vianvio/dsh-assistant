/** Real SQLite + production core + production HTTP handler; no user profile access. */
import http from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createWorkbenchCore } from '../../src/workbench-core.js'
import { createWorkbenchStore } from '../../src/workbench-store.js'
import { createWorkbenchHandler, WORKBENCH_ASSETS } from '../../src/workbench-endpoint.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
export const NOW = Date.parse('2026-11-13T02:00:00Z')

export async function createV1Harness({ populated = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-workbench-v1-ui-'))
  const store = await createWorkbenchStore({ filePath: join(directory, 'workbench.sqlite'), now: () => NOW })
  const calls = { presentation: [], prompts: [], analysis: [] }
  const focusPresentation = {
    status: () => ({ details: {} }),
    async refresh(input) { calls.presentation.push(input); if(calls.presentationDelay)await new Promise((done)=>setTimeout(done,calls.presentationDelay)); return { accepted: true } },
    async stop() {},
  }
  const understanding = {
    status: () => ({ state: 'idle', running: false, lastError: null }),
    async refresh(input) { calls.analysis.push(input); return { accepted: true } },
    async stop() {},
  }
  const services = {
    sessionController: {
      async prompt(payload) { calls.prompts.push(payload); return { accepted: true } },
      async state() { return { queue: [], pendingInput: [], cursor: 0 } },
      async list() { return { items: [{ sessionId: 'test-main-session', cwd: '/test/workspace', projections: { values: { title: '测试主对话' } } }] } },
      async create() { return { sessionId: 'test-main-session' } },
      async rename() { return {} },
      async modelCatalog() { return null },
    },
    sessionQuery: {
      async listSessions() { return [{ header: { id: 'test-main-session', cwd: '/test/workspace', origin: 'main', createdAt: NOW } }] },
      async readTitle() { return { title: '测试主对话' } },
      async readSession() { return { events: [] } },
    },
  }
  const core = createWorkbenchCore({ ctx: { get: (name) => services[name] }, store, understanding, focusPresentation, logger: quiet, now: () => NOW })
  if (populated) seedV1(store)
  const handler = createWorkbenchHandler(() => core, { logger: quiet })
  const log = []
  const server = http.createServer(async (req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      const html = (await readFile(new URL('../workbench-fixture-page.html', import.meta.url), 'utf8'))
        .replace("'/workbench-view.js'", "'" + WORKBENCH_ASSETS + "workbench-view.js'")
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return
    }
    if (req.url === '/favicon.ico') { res.writeHead(204);res.end();return }
    log.push({ method: req.method, url: req.url })
    await handler(req,res)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  return {
    store, core, calls, log, directory, url: 'http://127.0.0.1:' + server.address().port + '/',
    async close() {
      await new Promise((done) => server.close(done))
      await core.stop()
      store.close()
      const target = resolve(directory)
      if (!target.startsWith(resolve(tmpdir()) + '/') || !target.includes('/dsh-workbench-v1-ui-')) throw new Error('Unexpected test cleanup path')
      await rm(target,{ recursive:true,force:true })
    },
  }
}

function seedV1(store) {
  store.updateSettings({ sessionEnabled:true, workspacePaths:['/test/workspace'], provider:'fixture-provider', model:'fixture-model', reasoningEffort:'max', dailyTokenBudget:0 })
  store.commitIngestion({
    source:{ id:'source-demo',kind:'session',title:'合成试点会议',version:1,occurredAt:'2026-11-12T01:00:00Z',status:'ready' },
    evidence:[
      {id:'evidence-demo',sourceId:'source-demo',version:1,text:'试点范围仍需确认；先完成兼容性验证，再比较扩大范围的代价。',role:'user',occurredAt:'2026-11-12T01:00:00Z',locator:{sessionId:'test-main-session',fromSeq:1,toSeq:1}},
      {id:'evidence-undated',sourceId:'source-demo',version:1,text:'验收责任尚未说明。',role:'user',locator:{sessionId:'test-main-session',fromSeq:2,toSeq:2}},
    ], ingestedSeq:2,
  })
  store.commitAnalysis({
    sourceId:'source-demo',fromSeq:1,toSeq:2,evidence:[],
    items:[
      {id:'task-scope',type:'task',title:'确认试点范围',summary:'兼容性验证完成后再确定范围。',status:'open',priority:'high',owner:'我',dueDate:'2026-11-14',evidenceIds:['evidence-demo','evidence-undated']},
      {id:'question-owner',type:'question',title:'核对验收负责人',summary:'目前负责人尚未说明。',status:'uncertain',priority:'normal',evidenceIds:['evidence-undated']},
      {id:'task-wait',type:'task',title:'等待合作方回复',summary:'继续等书面验收意见。',status:'waiting',priority:'normal',evidenceIds:['evidence-demo']},
      {id:'task-extra',type:'task',title:'准备下一次评审',summary:'整理已有评审资料。',status:'open',priority:'low',evidenceIds:['evidence-demo']},
      {id:'fact-background',type:'fact',title:'试点背景',summary:'本轮只验证兼容性。',status:'open',priority:'low',evidenceIds:['evidence-demo']},
      {id:'task-unfocused',type:'task',title:'未聚合的日常事项',status:'open',priority:'low',evidenceIds:['evidence-demo']},
    ],
  })
  store.commitKnowledge({
    operationId:'seed-knowledge-v1',entities:[
      {id:'project-demo',kind:'project',label:'合成试点项目',summary:'先验证兼容性，再讨论范围。',evidenceIds:['evidence-demo'],metadata:{canonicalKey:'demo-project'}},
      {id:'person-demo',kind:'person',label:'林同学',summary:'负责试点协调。',status:'confirmed',evidenceIds:['evidence-demo'],metadata:{nameStatus:'confirmed'}},
      ...['task-scope','question-owner','task-wait','task-extra'].map((itemId,index)=>({
        id:'focus-' + index,kind:'focus',label:['确认试点范围','核对验收负责人','等待合作方回复','准备评审资料'][index],
        summary:['兼容性验证与范围决定','核对验收责任','等待书面意见','继续整理资料'][index],status:'confirmed',itemIds:[itemId],evidenceIds:index===0?['evidence-demo','evidence-undated']:['evidence-demo'],
        metadata:{projectId:'project-demo',primaryItemId:itemId,secondaryItemIds:[],peopleIds:['person-demo'],importance:index===0?'high':'normal',urgency:index===0?'today':'later'},
      })),
    ],relations:[{id:'person-focus',fromId:'person-demo',toId:'focus-0',kind:'participates',status:'confirmed',evidenceIds:['evidence-demo']}],
  })
  store.appendInteraction({id:'stance-original',kind:'note',origin:'user',targetType:'focus',targetId:'focus-0',value:{note:'这次先验证价值，暂不扩大范围。'},context:{scope:'当前试点'}})
}
