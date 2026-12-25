import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import http from 'node:http'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { ANALYSIS_SESSION_META_KEY } from '../src/workbench-session-llm.js'

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url))
const SIBLING_NOVAMEM_ENTRY = resolve(
  THIS_DIR,
  '../../../projects/ai/projects/novaMemory/packages/dsh-plugin-novamemory/src/index.js',
)

function makeDir(prefix = 'wb-novamem-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeFakeCordis({ llmResponder = null, deepshareMcp = null } = {}) {
  const services = new Map()
  const listeners = new Map()
  const tools = new Map()
  const routes = []
  const effects = []
  const sessions = new Map()

  services.set('sessions', {
    get: (id) => sessions.get(String(id)),
    setMock: (s) => sessions.set(String(s.id ?? s.header?.id), s),
  })
  services.set('agentDefaultModel', {
    currentSelection: () => ({ provider: 'mock-provider', model: 'mock-host' }),
  })
  if (deepshareMcp) services.set('deepshareMcp', deepshareMcp)
  if (llmResponder) {
    services.set('llm', {
      listProviders: () => [{ id: 'mock-provider', models: ['mock-host'] }],
      async *stream(req) {
        const text = await llmResponder(req)
        yield { type: 'text-delta', text: String(text) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
  }
  services.set('tools', {
    register(def, opts) {
      tools.set(def.name, { def, opts })
      return () => tools.delete(def.name)
    },
  })
  services.set('systemPrompt', {
    getSectionOrder: () => 500,
    section() { return () => {} },
  })
  services.set('webServer', {
    register(route) {
      routes.push(route)
      return () => {}
    },
  })

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: (name) => services.get(name),
    provide: (name, value) => services.set(name, value),
    inject(deps, fn) {
      if (deps.every((d) => services.has(d))) fn(ctx)
      return () => {}
    },
    on(eventName, handler) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set())
      listeners.get(eventName).add(handler)
      return () => listeners.get(eventName)?.delete(handler)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    async emitSessionEvent(session, event) {
      services.get('sessions').setMock(session)
      for (const h of listeners.get('session/event') ?? []) {
        await h(session, event)
      }
    },
    tools,
    routes,
    services,
    async disposeAll() {
      for (const d of effects.reverse()) await d()
    },
  }
  return ctx
}

function buildPatch2(prompt) {
  const ids = [...prompt.matchAll(/\bevt_[A-Za-z0-9_-]+\b/g)].map((m) => m[0])
  const e1 = ids[0] || 'evt_missing'
  const e2 = ids[1] || e1
  return [
    '<<<OPS>>>',
    JSON.stringify({ op: 'put_entity', entity: { id: 'ent_project', name: 'Project', definition: '项目发布与预算审批事项' } }),
    JSON.stringify({ op: 'put_entity', entity: { id: 'ent_person', name: 'Stakeholder', definition: '相关责任人与决策人' } }),
    JSON.stringify({ op: 'put_instance', instance: { id: 'ins_release_q4', entity: 'ent_project', label: 'Q4 预算审批与发布', attrs: { priority: 'P0' } } }),
    JSON.stringify({
      op: 'put_claim',
      claim: {
        id: 'clm_budget_friday',
        entity: 'ent_project',
        instance: 'ins_release_q4',
        attribute: 'deadline',
        value: { epistemic_status: 'requirement', statement: '预算审批截止时间为本周五 18:00', evidence_ids: [e1] },
      },
    }),
    JSON.stringify({
      op: 'put_claim',
      claim: {
        id: 'clm_owner_confirm',
        entity: 'ent_project',
        instance: 'ins_release_q4',
        attribute: 'owner',
        value: { epistemic_status: 'observed', statement: '李四负责汇总审批材料并提交财务', evidence_ids: [e2] },
      },
    }),
    JSON.stringify({ op: 'add_ev', ev: ['clm_budget_friday', e1, 0, 10, 'support'] }),
    JSON.stringify({ op: 'add_ev', ev: ['clm_owner_confirm', e2, 0, 10, 'support'] }),
  ].join('\n')
}

test('1. 软依赖降级：未安装 dsh-plugin-novamemory 时 dsh-assistant 零崩溃且自动回退内置 L2', async () => {
  const dir = makeDir()
  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite') })
  const ctx = makeFakeCordis()
  const core = createWorkbenchCore({
    ctx,
    store,
    defaultAssistantWorkspace: join(dir, '.assistant-workspace'),
    analysisWorkspaceDir: join(dir, '.analysis-workspace'),
    routineWorkspaceDir: join(dir, '.routine-workspace'),
    logger: ctx.logger,
  })
  core.start()

  const handler = createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: ctx.logger })
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}${WORKBENCH_ENDPOINT}`

  try {
    const st = core.novaMemoryStatus()
    assert.equal(st.available, false)
    assert.equal(st.effectiveMode, 'builtin')
    assert.equal(core.snapshot().capabilities.novaMemory, false)

    // 同步 readForAgent 保持 100% 兼容
    store.setBinding({ sessionId: 'sess-wb', title: '小助理', cwd: join(dir, '.assistant-workspace') }, 0)
    const view = core.readForAgent({ query: '测试' }, 'sess-wb')
    assert.equal(view.novaMemory, undefined)

    const httpSt = await (await fetch(`${base}/memory/novamem/status`)).json()
    assert.equal(httpSt.available, false)
    assert.equal(httpSt.effectiveMode, 'builtin')
  } finally {
    await new Promise((r) => server.close(r))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('2. 真实双插件联调：dsh-plugin-novamemory + dsh-assistant 听觉精修桥接、内部会话排除、L3 联合查询与 HTTP 透传', async (t) => {
  if (!existsSync(SIBLING_NOVAMEM_ENTRY)) {
    t.skip(`未找到同级 dsh-plugin-novamemory: ${SIBLING_NOVAMEM_ENTRY}`)
    return
  }

  const { apply: applyNovaMemory } = await import(pathToFileURL(SIBLING_NOVAMEM_ENTRY).href)
  const dir = makeDir()
  const wbDbPath = join(dir, 'wb.sqlite')
  const nmDbPath = join(dir, 'novamem.sqlite')

  const fakeMcp = {
    async listServices() {
      return { services: [{ serviceId: 'nova-memory', supplyId: 'sup-nova', integrationId: 'int-nova-1' }] }
    },
    async redeemPair(code) {
      assert.equal(code, 'PAIR-NOVA-2026')
      return { integrationId: 'int-paired-nova', supplyId: 'sup-nova', serviceId: 'nova-memory' }
    },
    async callTool() {
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  }

  const ctx = makeFakeCordis({
    deepshareMcp: fakeMcp,
    llmResponder: async (req) => {
      const txt = req.messages?.[0]?.content?.[0]?.text ?? ''
      if (req.purpose === 'novamemory-l2-rolling') {
        return buildPatch2(txt)
      }
      const ids = [...txt.matchAll(/\bevt_[A-Za-z0-9_-]+\b/g)].map((m) => m[0])
      return `【L3 综合结论】预算审批截止本周五 18:00，由李四汇总提交财务 [${ids[0] || ''}]。`
    },
  })

  // 1) 挂载真实 dsh-plugin-novamemory 插件（提供 ctx.provide('novaMemory', service)）
  const applyRet = applyNovaMemory(ctx, {
    dbPath: nmDbPath,
    engine: { idleDebounceMs: 60_000, incrementalMinEvents: 100 },
  })
  assert.equal(applyRet, undefined, 'apply() 必须返回 undefined 以兼容 Cordis 4.2')
  const nmService = ctx.get('novaMemory')
  assert.equal(nmService?.version, 1)

  // 2) 挂载真实 dsh-assistant 工作台核心 + 工具 + HTTP 端点
  const store = createMemoryStore({ filePath: wbDbPath })
  store.setMeta(ANALYSIS_SESSION_META_KEY, { sessionId: 'sess-internal-analysis' })
  store.setBinding({ sessionId: 'sess-assistant', title: '小助理', cwd: join(dir, '.assistant-workspace') }, 0)

  const core = createWorkbenchCore({
    ctx,
    store,
    defaultAssistantWorkspace: join(dir, '.assistant-workspace'),
    analysisWorkspaceDir: join(dir, '.analysis-workspace'),
    routineWorkspaceDir: join(dir, '.routine-workspace'),
    logger: ctx.logger,
  })
  const disposeTools = registerWorkbenchTools(ctx, core)
  core.start()

  const handler = createWorkbenchHandler(() => core, { archiveDir: join(dir, 'rec'), logger: ctx.logger })
  const server = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}${WORKBENCH_ENDPOINT}`

  try {
    // 0) 默认暂停隔离校验：即使宿主挂载了 dsh-plugin-novamemory，未显式启用前也保持 builtin 隔离态
    const initSt = core.novaMemoryStatus()
    assert.equal(initSt.available, true)
    assert.equal(initSt.mode, 'builtin')
    assert.equal(initSt.effectiveMode, 'builtin')
    assert.equal(initSt.paused, true)
    assert.equal(core.snapshot().capabilities.novaMemory, false)
    const isolatedQuery = await core.queryNovaMemory({ query: '预算审批' })
    assert.equal(isolatedQuery.ok, false)
    assert.equal(isolatedQuery.paused, true)
    assert.equal(isolatedQuery.reason, 'mode_disabled')
    const isolatedDrain = await core.drainNovaMemory('assistant:workbench')
    assert.equal(isolatedDrain.ok, false)
    assert.equal(isolatedDrain.paused, true)

    // 显式开启影子并行模式后再验证完整双插件联调链路
    core.updateSettings({
      novaMemory: {
        mode: 'novamemory_shadow',
        bridgeRecordings: true,
        includeWorkspacesInQuery: true,
      },
    })
    const st = core.novaMemoryStatus()
    assert.equal(st.available, true)
    assert.equal(st.effectiveMode, 'novamemory_shadow')
    assert.equal(st.paused, false)
    assert.equal(core.snapshot().capabilities.novaMemory, true)

    // 校验 dsh-assistant 内部后台分析会话已被自动排除，绝不污染 novaMemory！
    await ctx.emitSessionEvent(
      { id: 'sess-internal-analysis', header: { id: 'sess-internal-analysis', cwd: '/tmp/any-dir', origin: 'user' } },
      { seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'INTERNAL_ANALYSIS_SHOULD_NOT_INGEST' }] } },
    )
    assert.equal(nmService.listNamespaces().length, 0, '内部后台分析会话严禁写入 novaMemory')

    // 校验真实 DSH 代码主会话由 dsh-plugin-novamemory 原生摄取至 ws:repo-alpha:...
    await ctx.emitSessionEvent(
      { id: 'sess-code-1', header: { id: 'sess-code-1', cwd: '/tmp/repo-alpha', origin: 'user' } },
      { seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '预算审批接口已切到 /api/v2/budget，周五前上线。' }] } },
    )

    // 校验 P1 精修录音完成后，通过 notify('recording_refined') 自动桥接至 assistant:workbench 命名空间
    const recSourceId = 'recording:rec-meeting-01'
    store.appendEpisodicEvents({
      source: {
        id: recSourceId,
        kind: 'recording',
        title: 'Q4 预算审批周会',
        version: 2,
        metadata: { audio: { activeVersion: 2, ingestTier: 'refined', refineRouteKind: 'compute_mesh' } },
      },
      events: [
        {
          eventId: 'ev-rec-1',
          sourceSeq: 1,
          eventType: 'audio_utterance',
          role: '主人',
          authority: 'user_direct',
          occurredAt: '2026-12-13T10:00:00Z',
          content: '预算审批截止时间定在本周五 18:00，不要延期。',
          locator: { isOwner: true },
        },
        {
          eventId: 'ev-rec-2',
          sourceSeq: 2,
          eventType: 'audio_utterance',
          role: '李四',
          authority: 'meeting_participant',
          occurredAt: '2026-12-13T10:01:00Z',
          content: '收到，我负责汇总审批材料并在周四提交财务审核。',
          locator: { isOwner: false, voiceprintProfileId: 'vp_lisi' },
        },
      ],
    })

    // 触发精修完成事件 -> 桥接至 novaMemory，且重复触发必须幂等不重复写入
    core.notify({ kind: 'recording_refined', sourceId: recSourceId, version: 2, inserted: 2 })
    core.notify({ kind: 'recording_refined', sourceId: recSourceId, version: 2, inserted: 2 })

    const afterBridge = core.novaMemoryStatus()
    assert.equal(afterBridge.stats.bridgedEventsTotal, 2, '重复通知必须幂等，只写入 2 条录音事件')

    // 通过 HTTP /memory/novamem/drain 触发真实 L2 滚动建模
    const drainRes = await (await fetch(`${base}/memory/novamem/drain`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'assistant:workbench' }),
    })).json()
    assert.equal(drainRes.ok, true)
    assert.equal(drainRes.steps, 1)

    // 通过 HTTP /memory/novamem/snapshot 验证结构化 L2 模型
    const snapRes = await (await fetch(`${base}/memory/novamem/snapshot`)).json()
    assert.equal(snapRes.ok, true)
    assert.equal(snapRes.claims.length, 2)

    // 通过专属小助理工具 dsh_assistant_read(includeNovaMemory=true) 联合查询会议记忆 + 代码工作区记忆！
    const readTool = ctx.tools.get('dsh_assistant_read')
    assert.ok(readTool, 'dsh_assistant_read 应已注册')
    const toolOut = await readTool.def.execute(
      { query: '预算审批', includeNovaMemory: true, includeWorkspaces: true },
      { agent: { id: 'sess-assistant' } },
    )
    assert.equal(toolOut.novaMemory.ok, true)
    assert.equal(toolOut.novaMemory.l3.status, 'ok')
    assert.ok(toolOut.novaMemory.l3.text.includes('周五 18:00'))
    assert.ok(toolOut.novaMemory.l3.citations.length >= 1, 'L3 输出应携带真实 evt_ 引用')
    assert.equal(toolOut.novaMemory.workspaces.length, 1, '应同时联合检索出代码工作区 ws:repo-alpha 中的预算审批线索')
    assert.ok(toolOut.novaMemory.workspaces[0].l1Hits.length >= 1)

    // 通过 HTTP /memory/novamem/mcp/pair 透传配对码激活双 LoRA 配置
    const pairRes = await (await fetch(`${base}/memory/novamem/mcp/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: 'PAIR-NOVA-2026',
        l2Model: 'v22-16k',
        l3Model: 'l3-24k',
      }),
    })).json()
    assert.equal(pairRes.ok, true)
    assert.equal(pairRes.config.models.mcp.enabled, true)
    assert.equal(pairRes.config.models.mcp.integrationId, 'int-paired-nova')
    assert.equal(pairRes.config.models.mcp.l2Model, 'v22-16k')
    assert.equal(pairRes.config.models.mcp.l3Model, 'l3-24k')

    // 底层插件关闭 enabled=false 时，即使工作台处于 shadow 模式也必须立即完全暂停隔离
    nmService.updateConfig({ enabled: false, l3InjectionMode: 'off', registerTools: false })
    const pausedSt = core.novaMemoryStatus()
    assert.equal(pausedSt.pluginEnabled, false)
    assert.equal(pausedSt.paused, true)
    assert.equal(pausedSt.effectiveMode, 'builtin')
    assert.equal(core.snapshot().capabilities.novaMemory, false)
    const blockedIngest = nmService.ingestBatch('assistant:workbench', [{ sessionId: 's', sourceEventId: 'blocked-1', content: 'should not write' }])
    assert.equal(blockedIngest.ok, false)
    assert.equal(blockedIngest.paused, true)
    assert.equal(blockedIngest.reason, 'plugin_disabled')
    const blockedL3 = await nmService.queryL3('assistant:workbench', '预算审批')
    assert.equal(blockedL3.ok, false)
    assert.equal(blockedL3.paused, true)
    const isolatedToolOut = await readTool.def.execute(
      { query: '预算审批', includeNovaMemory: true },
      { agent: { id: 'sess-assistant' } },
    )
    assert.equal(isolatedToolOut.novaMemory, undefined, '暂停隔离时小助理检索结果不应暴露 novaMemory 字段')
  } finally {
    await new Promise((r) => server.close(r))
    disposeTools()
    await core.stop()
    store.close()
    await ctx.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
