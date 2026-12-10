/**
 * test/workbench-v2-pipeline.test.mjs —— 端到端链路测试：
 *  Capture(0 LLM) → Episode Digest(Stage 1, low) → L2 五分支冲突/复核 →
 *  L3 Attention Synthesis(Stage 2, high) → 0-LLM 用户校准(改名/合并/观点) →
 *  主会话 L1+L2 FTS5 工具读取 → 夜间零空转门控。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createCapture } from '../src/workbench-capture.js'
import { createEpisodeDigester } from '../src/workbench-episode-digest.js'
import { createSynthesis } from '../src/workbench-synthesis.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { Readable } from 'node:stream'

test('End-to-end v2.0 pipeline: meeting immediate digest + cross-source contested conflict + 0-LLM calibration + L3 synthesis + FTS5 agent read', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  const calls = []
  try {
    store.updateSettings({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      sessionIdleMinutes: 15,
    })

    const telemetry = createTelemetry({
      store,
      transport: async ({ role, reasoningEffort, prompt, purpose }) => {
        calls.push({ purpose, reasoningEffort, promptLen: prompt.length })
        if (purpose === 'workbench:episode_digest' && prompt.includes('张三负责周五前完成验收')) {
          return {
            text: JSON.stringify({
              nothingNew: false,
              episodeKind: 'meeting',
              episodeSummary: '项目评审会确定由张三在周五前完成支付网关验收。',
              domains: [{ ref: 'd1', name: '支付网关重构', definition: '新支付网关上线项目', evidence: [{ eventId: 'ev:rec:1:1', quote: '支付网关重构验收', polarity: 'support' }] }],
              matters: [{ ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '支付网关验收' }, title: '支付网关验收', summary: '推进支付网关上线前验收', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:rec:1:1', quote: '张三负责周五前完成验收', polarity: 'support' }] }],
              people: [{ ref: 'p1', label: '张三', aliases: ['发言人1'], evidence: [{ eventId: 'ev:rec:1:1', quote: '张三', polarity: 'support' }] }],
              claims: [
                { subjectKind: 'matter', subjectRef: 'm1', domainRef: 'd1', attribute: 'owner', claimKind: 'commitment', value: '张三', evidence: [{ eventId: 'ev:rec:1:1', quote: '张三负责周五前完成验收', polarity: 'support' }] },
                { subjectKind: 'matter', subjectRef: 'm1', domainRef: 'd1', attribute: 'deadline', claimKind: 'commitment', value: '2026-11-27', evidence: [{ eventId: 'ev:rec:1:1', quote: '周五前完成验收', polarity: 'support' }] },
              ],
              relations: [
                { fromKind: 'person', fromRef: 'p1', toKind: 'matter', toRef: 'm1', relationKind: 'responsible_for', evidence: [{ eventId: 'ev:rec:1:1', quote: '张三负责周五前完成验收', polarity: 'support' }] },
              ],
            }),
            usage: { inputTokens: 600, cacheReadTokens: 0, outputTokens: 250, totalTokens: 850 },
          }
        }
        if (purpose === 'workbench:episode_digest' && prompt.includes('李四接手验收')) {
          const existingMatter = store.listMatters()[0]
          return {
            text: JSON.stringify({
              nothingNew: false,
              episodeKind: 'work_session',
              episodeSummary: '工作会话提到改为由李四接手支付网关验收。',
              matters: [{ ref: 'm1', matterId: existingMatter.matterId, title: existingMatter.title, evidence: [{ eventId: 'ev:ses:1:1', quote: '李四接手验收', polarity: 'support' }] }],
              claims: [
                { subjectKind: 'matter', subjectRef: existingMatter.matterId, attribute: 'owner', claimKind: 'commitment', value: '李四', evidence: [{ eventId: 'ev:ses:1:1', quote: '李四接手验收', polarity: 'support' }] },
              ],
            }),
            usage: { inputTokens: 120, cacheReadTokens: 520, outputTokens: 180, totalTokens: 820 },
          }
        }
        if (purpose === 'workbench:attention_synthesis') {
          const m = store.listMatters()[0]
          return {
            text: JSON.stringify({
              ranked: [{
                matterId: m.matterId,
                tier: 'primary',
                oneLine: '支付网关验收负责人说法冲突（张三 vs 李四），需立即拍板 [ev:rec:1:1]。',
                whyNow: '会议记录由张三负责，但后续会话称李四接手，存在多源冲突。',
                conflicts: ['owner 冲突：会议称张三 [ev:rec:1:1]，会话称李四 [ev:ses:1:1]'],
                suggestedAction: { kind: 'discuss', label: '确认负责人', text: '核实究竟由张三还是李四负责周五验收。' },
                evidenceIds: ['ev:rec:1:1', 'ev:ses:1:1', 'ev:fake:hallucinated'],
              }],
              excludedSummary: ['已忽略纯工具日志与过程性代码片段。'],
              consolidationHints: [],
            }),
            usage: { inputTokens: 450, cacheReadTokens: 0, outputTokens: 320, reasoningTokens: 180, totalTokens: 770 },
          }
        }
        return { text: '{"nothingNew":true,"episodeKind":"routine_chat","episodeSummary":"无新增"}', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
      },
    })

    const synthesis = createSynthesis({ store, telemetry })
    const digester = createEpisodeDigester({
      store,
      telemetry,
      onDigested: (res) => {
        if (res.usefulDeltaCount > 0) {
          synthesis.markAttentionDirty({ immediate: res.episodeKind === 'meeting', triggerKind: res.episodeKind === 'meeting' ? 'recording_ready' : 'session_settled' })
        }
      },
    })
    const capture = createCapture({ store })
    const core = createWorkbenchCore({ store, telemetry, capture, digester, synthesis })

    // 1) 录入会议 L1 原文并建 meeting Episode → Stage 1 用 low 思考，会议变动立即触发 Stage 2
    store.appendEpisodicEvents({
      source: { id: 'recording:1', kind: 'recording', title: '支付网关周会', version: 1 },
      events: [{ eventId: 'ev:rec:1:1', sourceSeq: 1, role: '发言人1', authority: 'meeting_participant', content: '关于支付网关重构验收，确定由张三负责周五前完成验收。' }],
    })
    const ep1 = store.createEpisode({
      sourceId: 'recording:1', sourceVersion: 1, fromSeq: 1, toSeq: 1,
      episodeKind: 'meeting', status: 'settled', title: '支付网关周会', eventIds: ['ev:rec:1:1'], enqueueDigest: true,
    })
    assert.equal(ep1.created, true)
    await digester.drainQueue()
    // 等待会议立即触发的后台 Stage 2 完成
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(store.listMatters().length, 1)
    assert.equal(store.listPeople().length, 1)
    assert.equal(calls.length, 2) // 1次 Stage 1 + 1次会议立即 Stage 2，均沿用统一 reasoningEffort (max)
    assert.equal(calls[0].reasoningEffort, 'max')
    assert.equal(calls[1].reasoningEffort, 'max')

    // 2) 录入异源会话，提出不同 owner("李四") → 必须复用同一个 Matter，且 owner 槽位自动标 contested！
    store.appendEpisodicEvents({
      source: { id: 'session:1', kind: 'session', title: '联调跟进', version: 1 },
      events: [{ eventId: 'ev:ses:1:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '刚刚沟通了一下，支付网关这边改成李四接手验收了，今天需要确认下进度。' }],
    })
    // UI 关闭状态下会话结算：Stage 1 跑，但 Stage 2 不在无人值守时自动空转！
    const settled = capture.settleSessionSource('session:1', { force: true })
    assert.equal(settled.length, 1)
    const callsBeforeSessionDigest = calls.length
    await digester.drainQueue()
    assert.equal(calls.length, callsBeforeSessionDigest + 1) // 只有 Stage 1，无无人值守 Stage 2！
    assert.equal(store.listMatters().length, 1) // 零碎片爆炸：仍是同一个 Matter！

    const ownerClaims = store.listClaims({ subjectKind: 'matter', subjectId: store.listMatters()[0].matterId }).filter((c) => c.attribute === 'owner')
    assert.equal(ownerClaims.length, 2)
    assert.equal(ownerClaims.every((c) => c.status === 'contested'), true)

    // 3) 显式触发 L3 Attention Synthesis → 满血 max 思考 + 幻觉 evidenceId 被净化
    const synRes = await synthesis.synthesizeAttention({ triggerKind: 'user_demand', pool: 'user', force: true })
    assert.equal(synRes.modelCalled, true)
    const primaryCard = synRes.snapshot.payload.ranked[0]
    assert.equal(primaryCard.evidenceIds.includes('ev:fake:hallucinated'), false)
    assert.deepEqual(primaryCard.evidenceIds, ['ev:rec:1:1', 'ev:ses:1:1'])
    assert.equal(calls.at(-1).reasoningEffort, 'max')

    // 4) 用户校准（改人名 + 表达看法）→ 保存当下 0 次 LLM 调用！
    const callsBeforeCal = calls.length
    const person = store.listPeople()[0]
    const renamed = core.updateMaterial(person.personId, {
      targetType: 'person', expectedVersion: person.version, operationId: 'op:rename-1', patch: { label: '张三（架构组）' },
    })
    assert.equal(renamed.material.label, '张三（架构组）')
    const stance = core.decideFocus(store.listMatters()[0].matterId, {
      operationId: 'op:stance-1', choice: 'note', note: '以李四为主负责，张三配合复核',
    })
    assert.equal(stance.stance.status, 'verified')
    assert.equal(calls.length, callsBeforeCal) // 严格 0 LLM 调用！

    // 5) 主会话工具读取：L2 档案 + 证据链反查 + FTS5 搜 L1 原文
    store.setBinding({ sessionId: 'ses:main', title: '主会话' }, 0)
    const agentView = core.readForAgent({ query: '李四接手验收', matterIds: [store.listMatters()[0].matterId] }, 'ses:main')
    assert.equal(agentView.matters.length, 1)
    assert.equal(agentView.matters[0].contestedClaims.length, 2)
    assert.ok(agentView.evidenceChainHits.length >= 1)
    assert.ok(agentView.l1SearchResults.some((e) => e.eventId === 'ev:ses:1:1'))

    // 7) 遥测账本完整可归因
    const usage = core.telemetryStatus()
    assert.equal(usage.calls, calls.length)
    assert.ok(usage.byRole.episode_digest.calls >= 2)
    assert.ok(usage.byRole.attention_synthesis.calls >= 1)

    // 8) HTTP 端点 UI 契约冒烟（/workspace, /matters/:id, /materials, /stances, /telemetry, /search, /briefs, /events）
    const handler = createWorkbenchHandler(() => core)
    const callHttp = async (method, route, bodyObj) => {
      const payload = bodyObj !== undefined ? [Buffer.from(JSON.stringify(bodyObj))] : []
      const req = Readable.from(payload)
      req.method = method
      req.url = `${WORKBENCH_ENDPOINT}${route}`
      req.headers = {
        host: '127.0.0.1:3000',
        ...(bodyObj !== undefined ? { 'content-type': 'application/json' } : {}),
      }
      req.socket = { remoteAddress: '127.0.0.1' }
      let statusCode = 0
      let rawBody = ''
      const res = {
        headersSent: false,
        destroyed: false,
        writableEnded: false,
        writeHead(status) { statusCode = status; this.headersSent = true },
        end(chunk) { if (chunk) rawBody += String(chunk); this.writableEnded = true },
        once() {},
        off() {},
        destroy() { this.destroyed = true },
      }
      await handler(req, res)
      return { status: statusCode, json: rawBody ? JSON.parse(rawBody) : null }
    }

    const ws = await callHttp('GET', '/workspace')
    assert.equal(ws.status, 200)
    assert.equal(ws.json.matters.length, 1)
    assert.ok(ws.json.attention.length >= 1)

    const matterId = ws.json.matters[0].id
    const detail = await callHttp('GET', `/matters/${encodeURIComponent(matterId)}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.json.matter.id, matterId)

    const searchRes = await callHttp('GET', `/search?q=${encodeURIComponent('李四接手验收')}`)
    assert.equal(searchRes.status, 200)
    assert.ok(searchRes.json.l1.some((e) => e.eventId === 'ev:ses:1:1'))
    assert.ok(searchRes.json.l2.length >= 1)

    const telRes = await callHttp('GET', '/telemetry')
    assert.equal(telRes.status, 200)
    assert.equal(telRes.json.calls, calls.length)

    // 简报端点已下线
    const briefRes = await callHttp('POST', '/briefs', { slot: '18:30' })
    assert.equal(briefRes.status, 404)

    const evRes = await callHttp('GET', '/events?after=0')
    assert.equal(evRes.status, 200)
    assert.ok(evRes.json.revision > 0)
  } finally {
    store.close()
  }
})

test('Capture compaction guard: 仅含未获回复的新提问时暂缓 compaction 切分，待助手回复后再成对结算', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  let clock = Date.parse('2026-11-23T09:26:12.000Z')
  try {
    store.updateSettings({
      sessionEnabled: true,
      sessionIdleMinutes: 15,
      workspacePaths: ['/tmp/flowengine'],
    })
    const events = [
      { seq: 1, type: 'user/message', time: clock, data: { text: '现在模板创建流程只支持标准和对话两种类型，另外两种应用类型也能支持吗？' } },
      { seq: 2, type: 'compaction/end', time: clock + 5_000, data: {} },
    ]
    const ctx = {
      sessionQuery: {
        async listSessions() {
          return [{ header: { id: 'sess-comp', cwd: '/tmp/flowengine', origin: 'user', createdAt: clock } }]
        },
        async readSession() {
          return { events: [...events] }
        },
        async readTitle() {
          return { title: 'FlowEngine 流程编辑器' }
        },
      },
      get(name) { return this[name] },
    }
    const capture = createCapture({ ctx, store, now: () => clock })

    // 1) compaction 发生在用户刚提问、助手尚未回复时：L1 已落库，但不应提前切出半截 episode
    await capture.captureSessions({ sessionIds: ['sess-comp'] })
    assert.equal(store.listSourceEvents('session:sess-comp').length, 1, '提问事件本身应已进入 L1 原始账本')
    assert.equal(store.listEpisodes({ sourceId: 'session:sess-comp' }).length, 0, '未收到助手回复的单边提问不应被 compaction 提前切分')

    // 2) 助手完成回复并再次 compaction 后：应成对切出 1 条完整 episode（含问与答）
    clock += 90_000
    events.push(
      { seq: 3, type: 'assistant/message', time: clock, data: { text: '盘点后端四类应用后，标准表单类型可以支持自动创建，复杂批处理流程建议隐藏自动创建入口。' } },
      { seq: 4, type: 'compaction/end', time: clock + 1_000, data: {} },
    )
    await capture.captureSessions({ sessionIds: ['sess-comp'] })
    const eps = store.listEpisodes({ sourceId: 'session:sess-comp' })
    assert.equal(eps.length, 1, '助手回复补齐后应成对切出完整工作块')
    assert.equal(eps[0].status, 'settled')
    assert.ok(eps[0].metadata.condenseStats.assistantChars > 0)
  } finally {
    store.close()
  }
})
