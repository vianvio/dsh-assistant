import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createEpisodeDigester } from '../src/workbench-episode-digest.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import {
  computeNorthStarMetrics,
  createRsiEngine,
  isPastDailyScheduleTarget,
} from '../src/workbench-rsi.js'
import { chromePath, launchBrowser } from './workbench-browser.mjs'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }
const HAS_CHROME = existsSync(chromePath())

function makeTmpDir(prefix = 'dsh-rsi-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('RSI A1: Schema v6 -> v7 原地无损迁移保留 L1/L2/L3 并创建全部 6 张 rsi_* 独立表', () => {
  const dir = makeTmpDir('dsh-rsi-mig-')
  const dbPath = join(dir, 'workbench.sqlite')
  try {
    const seed = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    seed.appendEpisodicEvents({
      source: { id: 'session:s1', kind: 'session', title: '业务会话', version: 1, occurredAt: '2026-11-22T01:00:00Z' },
      events: [{
        eventId: 'ev:v6:1',
        sourceSeq: 1,
        eventType: 'user_message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-11-22T01:00:00Z',
        content: '保留 v6 历史事件原文不丢失。',
      }],
    })
    seed.close()

    // 模拟真实 v6 库（无 rsi_* 表，user_version=6）
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS rsi_work_units;
      DROP TABLE IF EXISTS rsi_handoffs;
      DROP TABLE IF EXISTS rsi_reviews;
      DROP TABLE IF EXISTS rsi_proposals;
      DROP TABLE IF EXISTS rsi_rejected_memory;
      DROP TABLE IF EXISTS rsi_system_snapshots;
      PRAGMA user_version = 6;
    `)
    raw.close()

    const store = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(WORKBENCH_SCHEMA_VERSION, 13)
      assert.equal(store.getEvent('ev:v6:1')?.content, '保留 v6 历史事件原文不丢失。')
      const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'rsi_%'").all().map((r) => r.name).sort()
      assert.deepEqual(tables, [
        'rsi_handoffs',
        'rsi_proposals',
        'rsi_rejected_memory',
        'rsi_reviews',
        'rsi_system_snapshots',
        'rsi_work_units',
      ])
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RSI A2: 北极星 4 指标口径（排除亲自探索、扣除返工撤销、识别漏接任务、计算摩擦与信噪比）', () => {
  const result = computeNorthStarMetrics({
    units: [
      // 1. 有效小助理直办任务
      { unitId: 'wu:1', unitKey: 'prop:1', summary: '更新事项状态', intentType: 'new_task', origin: 'assistant_direct', delegability: 'delegable', proposalId: 'prop:1', outcome: 'completed', effective: true, occurredAt: '2026-11-23T01:00:00Z' },
      // 2. 有效小助理派发任务
      { unitId: 'wu:2', unitKey: 'handoff:1', summary: '修复封面图路径', intentType: 'new_task', origin: 'assistant_handoff', delegability: 'delegable', handoffId: 'handoff:1', outcome: 'completed', effective: true, occurredAt: '2026-11-23T02:00:00Z' },
      // 3. 被推翻返工的派发任务（不计入有效分子，拉低 G1）
      { unitId: 'wu:3', unitKey: 'handoff:2', summary: '错派接口重构', intentType: 'new_task', origin: 'assistant_handoff', delegability: 'delegable', handoffId: 'handoff:2', outcome: 'reworked', effective: false, occurredAt: '2026-11-23T03:00:00Z' },
      // 4. 漏接任务（可委派但用户绕开小助理手动发起）
      { unitId: 'wu:4', unitKey: 'flowengine:manual-bug', summary: '手动排查部署脚本报错', intentType: 'new_task', origin: 'user_manual', delegability: 'delegable', outcome: 'completed', occurredAt: '2026-11-23T04:00:00Z', metadata: { sourceTitle: 'flowengine 会话' } },
      // 5. 亲自深度头脑风暴（direct_exploration，绝不进入 NSM-1 分母）
      { unitId: 'wu:5', unitKey: 'sciops:brainstorm', summary: '系统自省机制研讨', intentType: 'new_task', origin: 'user_manual', delegability: 'direct_exploration', outcome: 'completed', occurredAt: '2026-11-23T05:00:00Z' },
      // 6. 延续调试（continuation，不重复计为新任务）
      { unitId: 'wu:6', unitKey: 'flowengine:manual-bug-cont', summary: '继续修测试', intentType: 'continuation', origin: 'user_manual', delegability: 'delegable', outcome: 'in_progress', occurredAt: '2026-11-23T06:00:00Z' },
    ],
    interactions: [
      { id: 'int:1', kind: 'briefing_impression', targetType: 'matter', targetId: 'mat:a', payload: {} },
      { id: 'int:2', kind: 'briefing_impression', targetType: 'matter', targetId: 'mat:b', payload: {} },
      { id: 'int:3', kind: 'briefing_action', targetType: 'matter', targetId: 'mat:a', payload: { action: 'delegate' } },
      { id: 'int:4', kind: 'briefing_action', targetType: 'matter', targetId: 'mat:b', payload: { action: 'snooze' } },
      { id: 'int:5', kind: 'manual_merge_matters', targetType: 'matter', targetId: 'mat:a', payload: {} },
      { id: 'int:6', kind: 'proposal_revert', targetType: 'proposal', targetId: 'prop:old', payload: {} },
    ],
    proposals: [],
    handoffs: [],
    chatFrictionCount: 1,
  })

  // 可委派总计=4（wu:1,2,3,4）；有效代理=2（wu:1,2）；NSM-1 = 2/4 = 0.5
  assert.equal(result.counts.totalDelegable, 4)
  assert.equal(result.counts.directExplorationCount, 1)
  assert.equal(result.counts.effectiveAssistant, 2)
  assert.equal(result.nsm1_effectiveDelegationShare, 0.5)
  // G1 = 2 / 3 ≈ 0.667
  assert.equal(result.g1_firstPassAcceptance, 0.667)
  // G2 = (1 manual + 1 revert + 1 chat) / 2 = 1.5
  assert.equal(result.g2_frictionPerUnit, 1.5)
  // G3 = 1 actioned (mat:a) / 2 impressed (mat:a, mat:b) = 0.5
  assert.equal(result.g3_briefingSignalRatio, 0.5)
  // 漏接任务精准识别出 wu:4
  assert.equal(result.missedDelegations.length, 1)
  assert.equal(result.missedDelegations[0].unitId, 'wu:4')
})

test('RSI A2b: Stage 1 零额外调用落库 workUnits 并按 rsi_handoffs 硬血缘区分 assistant_handoff 与 user_manual', async () => {
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  try {
    store.updateSettings({ provider: 'p', model: 'm' })
    // 预置一条 handoff 记录指向 sess-handoff-9
    store.saveRsiHandoff({
      handoffId: 'handoff:9',
      sessionId: 'sess-handoff-9',
      matterId: null,
      workspacePath: '/tmp/repo',
      title: '修复重试逻辑',
      objective: '修 bug',
    })
    store.appendEpisodicEvents({
      source: { id: 'session:sess-handoff-9', kind: 'session', title: '修复重试逻辑', version: 1, metadata: { sessionId: 'sess-handoff-9', cwd: '/tmp/repo' } },
      events: [{
        eventId: 'ev:h9:1',
        sourceSeq: 1,
        eventType: 'user_message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-11-23T01:00:00Z',
        content: '请修复支付网关重试抖动并补测试。',
      }],
    })
    const ep = store.createEpisode({
      sourceId: 'session:sess-handoff-9',
      sourceVersion: 1,
      fromSeq: 1,
      toSeq: 1,
      episodeKind: 'work_session',
      title: '修复重试逻辑',
      startedAt: '2026-11-23T01:00:00Z',
      endedAt: '2026-11-23T01:10:00Z',
      eventIds: ['ev:h9:1'],
    })

    const telemetry = createTelemetry({
      store,
      logger: silentLogger,
      transport: async () => ({
        text: JSON.stringify({
          nothingNew: false,
          episodeKind: 'work_session',
          significance: 'milestone',
          episodeSummary: '支付网关重试抖动已修复并通过单测。',
          domains: [{ ref: 'd1', name: '支付网关', definition: '支付核心服务', evidence: [{ eventId: 'E1', quote: '修复支付网关重试抖动' }] }],
          matters: [{ ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '支付重试修复' }, title: '支付网关重试修复', summary: '已修复抖动', lifecycleStatus: 'resolved', evidence: [{ eventId: 'E1', quote: '修复支付网关重试抖动' }] }],
          people: [],
          claims: [],
          relations: [],
          workUnits: [
            { unitKey: 'pay:retry-fix', matterRef: 'm1', summary: '修复支付网关重试抖动', intentType: 'new_task', delegability: 'delegable', outcome: 'completed' },
          ],
        }),
        usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
      }),
    })
    const digester = createEpisodeDigester({ store, telemetry, logger: silentLogger })
    await digester.digestEpisode(ep.episode.episodeId, { pool: 'user' })

    const units = store.listRsiWorkUnits({})
    assert.equal(units.length, 1)
    assert.equal(units[0].origin, 'assistant_handoff', '命中 rsi_handoffs 的会话必须确定性归属 assistant_handoff')
    assert.equal(units[0].handoffId, 'handoff:9')
    assert.equal(units[0].effective, true)
    assert.ok(units[0].matterId?.startsWith('mat:'))
  } finally {
    store.close()
  }
})

test('RSI A3/A4: 早 09:00 前调度 + 静默日 0 LLM + 证据白名单 + A类热生效回滚 + C类设计文档与独立研讨会话', async () => {
  const dir = makeTmpDir('dsh-rsi-e2e-')
  const repoDir = join(dir, 'fake-repo')
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  let llmCalls = 0
  const sessionCalls = []
  const attachedWorkspaces = []

  // 固定本地时钟：先测 08:10（未到 08:30 不触发），再测 08:35（触发早 09:00 前复盘）
  let fakeNowMs = new Date('2026-11-23T08:10:00+08:00').getTime()

  const ctx = {
    sessionQuery: {
      async listSessions() { return [] },
      async readSession(sid) {
        if (sid === 'sess-assistant') {
          return {
            events: [{
              seq: 12,
              time: fakeNowMs - 2 * 3600_000,
              type: 'user/message',
              data: { content: [{ type: 'text', text: '不对，我说过汇报不要超过三点，而且小助理对话怎么还要我选工作区？' }] },
            }],
          }
        }
        return { events: [] }
      },
    },
    sessionController: {
      async create(opts) {
        const sessionId = `sess-created-${sessionCalls.length + 1}`
        sessionCalls.push({ kind: 'create', sessionId, ...opts })
        return { sessionId }
      },
      async rename(opts) { sessionCalls.push({ kind: 'rename', ...opts }) },
      async prompt(opts) { sessionCalls.push({ kind: 'prompt', ...opts }); return { accepted: true } },
    },
    workspaceRegistry: {
      async resolveByPath(p) {
        if (p !== repoDir) return undefined
        return {
          id: 'ws-dsh-assistant',
          path: repoDir,
          async attachSession(sessionId) { attachedWorkspaces.push(sessionId) },
        }
      },
    },
    get(name) { return this[name] },
  }

  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now: () => fakeNowMs,
    transport: async ({ prompt }) => {
      llmCalls += 1
      // 从 prompt 中提取真实存在的漏接 ID 和 chat refId，同时故意塞入一条编造 ID 验证白名单拦截
      const wuMatch = /\[(wu:[^\]]+)\]/.exec(prompt)
      const chatMatch = /\[(chat:seq:[^\]]+)\]/.exec(prompt)
      const wuRef = wuMatch?.[1] ?? 'wu:missing'
      const chatRef = chatMatch?.[1] ?? 'chat:seq:12'
      return {
        text: JSON.stringify({
          summary: '昨日发现 1 项可委派漏接任务与 1 处汇报过长纠偏，建议同步固化 A 类汇报准则并研讨 C 类入口改造。',
          chatFrictionCount: 1,
          proposals: [
            {
              tier: 'A',
              category: 'persona_rules',
              title: '汇报严格不超过三点且结论先行',
              targetMetrics: ['G2'],
              evidence: [{ kind: 'assistant_chat', refId: chatRef, excerpt: '我说过汇报不要超过三点' }],
              rootCause: 'AGENTS.md 中缺少明确的三点上限硬约束，导致助理偶发展开过长。',
              designPlan: {
                summary: '在 AGENTS.md 增量准则区固化「每次汇报结论先行且不超过三点」。',
                aClassPatch: {
                  directiveTitle: '汇报三点上限',
                  directiveText: '每次回复结论先行，要点严格控制在 3 条以内，不展开冗余过程。',
                },
              },
              verificationCriteria: '未来 7 日关于汇报过长的对话纠偏降为 0',
              rollbackPlan: '通过 SystemSnapshot 一键移除该条 RSI 准则',
            },
            {
              tier: 'C',
              category: 'product_code',
              title: '优化简报漏接任务的快速派发卡片',
              targetMetrics: ['NSM-1', 'G3'],
              evidence: [{ kind: 'missed_delegation', refId: wuRef, excerpt: '手动修复部署配置' }],
              rootCause: '简报卡片缺少一键带仓库派发入口，导致用户绕开小助理直接开会话。',
              designPlan: {
                summary: '在简报卡片补充一键派发预设，并在研讨定稿后实现。',
                cClassDocOutline: {
                  problem: '用户面对明确代码任务仍倾向手动新建业务会话。',
                  options: ['方案A：简报卡片直接提供带工作区标签的一键派发', '方案B：点击交给助理后自动预填结构化派发草案'],
                  affectedModules: ['src/workbench-view.js', 'src/workbench-core.js'],
                  openQuestions: ['派发前是否需要二次确认目标工作区？'],
                },
              },
              verificationCriteria: '7 日 NSM-1 有效代理率提升 ≥ 15%',
              rollbackPlan: '按 git commit 回滚前端按钮改动',
            },
            {
              // 编造不存在的 refId：必须被证据白名单硬拦截丢弃！
              tier: 'A',
              category: 'persona_rules',
              title: '空泛编造提案（应被丢弃）',
              targetMetrics: ['NSM-1'],
              evidence: [{ kind: 'interaction', refId: 'int:fabricated_999', excerpt: '编造证据' }],
              rootCause: '编造根因',
              designPlan: { summary: '编造方案' },
            },
          ],
        }),
        usage: { inputTokens: 200, outputTokens: 240, totalTokens: 440 },
      }
    },
  })

  store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash' })
  store.setBinding({ sessionId: 'sess-assistant', title: '小助理', cwd: assistantDir, dedicated: true }, 0)

  const core = createWorkbenchCore({
    ctx,
    store,
    telemetry,
    defaultAssistantWorkspace: assistantDir,
    repoRoot: repoDir,
    logger: silentLogger,
    now: () => fakeNowMs,
  })

  try {
    // 1. 08:10 尚未到达 08:30 窗口 -> 不触发
    assert.equal(isPastDailyScheduleTarget(fakeNowMs, { timeZone: 'Asia/Shanghai' }), false)
    const beforeRes = await core.rsi.checkDailySchedule(fakeNowMs)
    assert.equal(beforeRes.ran, false)
    assert.equal(beforeRes.reason, 'before_schedule_window')
    assert.equal(llmCalls, 0)

    // 2. 静默日（无工作单元、无交互、无小助理对话）到 08:35 -> 0 LLM 跳过且不弹窗
    fakeNowMs = new Date('2026-11-22T08:35:00+08:00').getTime()
    const quietCtx = { ...ctx, sessionQuery: { async listSessions() { return [] }, async readSession() { return { events: [] } } } }
    const quietRsi = createRsiEngine({ ctx: quietCtx, store, telemetry, repoRoot: repoDir, logger: silentLogger, now: () => fakeNowMs })
    const quietRes = await quietRsi.checkDailySchedule(fakeNowMs)
    assert.equal(quietRes.skipped, true)
    assert.equal(quietRes.reason, 'quiet_day')
    assert.equal(llmCalls, 0, '静默日必须 0 LLM 调用')
    assert.equal(quietRsi.latestState(fakeNowMs).pendingPopup, null, '静默日绝不弹出复盘弹窗')

    // 3. 有真实行为日（写入漏接工作单元 + 08:40 触发，早于 09:00 完成）
    fakeNowMs = new Date('2026-11-23T08:40:00+08:00').getTime()
    store.upsertRsiWorkUnit({
      unitId: 'wu:missed-1',
      day: '2026-11-23',
      unitKey: 'flowengine:deploy-fix',
      summary: '手动修复部署配置',
      intentType: 'new_task',
      origin: 'user_manual',
      delegability: 'delegable',
      outcome: 'completed',
      occurredAt: new Date(fakeNowMs - 3 * 3600_000).toISOString(),
    })

    const runRes = await core.rsi.checkDailySchedule(fakeNowMs)
    assert.equal(runRes.ran, true)
    assert.equal(llmCalls, 1, '每日 RSI 归因严格限制单次 LLM 调用')
    // 编造 refId 的第 3 条提案应被白名单拦截，只留 2 条真证据提案
    assert.equal(runRes.review.proposals.length, 2, '无真实证据的白名单外提案必须被丢弃')

    // 4. 当日首次打开工作台：snapshot().rsi.pendingPopup 有值；ack 后不再重复弹窗
    const snap1 = core.snapshot()
    assert.equal(snap1.capabilities.storage, 'sqlite-v10')
    assert.ok(snap1.rsi?.pendingPopup, '当日首次打开应返回 pendingPopup 以触发自动弹出')
    core.rsiAckReview(snap1.rsi.pendingPopup.reviewId, { action: 'presented' })
    assert.equal(core.snapshot().rsi?.pendingPopup, null, '已展示后当日不再重复自动弹出')

    // 5. A 类提案批准热生效 -> 写入 AGENTS.md + 生成 SystemSnapshot -> 一键回滚干净移除
    const propA = runRes.review.proposals.find((p) => p.tier === 'A')
    const approvedA = await core.rsiApproveProposal(propA.proposalId)
    assert.equal(approvedA.proposal.status, 'approved')
    assert.ok(approvedA.snapshot?.snapshotId)
    const agentsAfterApprove = readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8')
    assert.equal(agentsAfterApprove.includes('汇报三点上限'), true, 'A 类批准后应热同步至 AGENTS.md')

    const revertedA = await core.rsiRevertProposal(propA.proposalId)
    assert.equal(revertedA.proposal.status, 'reverted')
    assert.equal(revertedA.snapshot.evaluationStatus, 'rolled_back')
    const agentsAfterRevert = readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8')
    assert.equal(agentsAfterRevert.includes('汇报三点上限'), false, '一键回滚后应从 AGENTS.md 移除该规则')

    // 6. C 类提案批准 -> 自动落盘 docs/rsi-proposals/YYYY-MM-DD-*.md + 新开独立研讨会话（先讨论后写码）
    const propC = runRes.review.proposals.find((p) => p.tier === 'C')
    const approvedC = await core.rsiApproveProposal(propC.proposalId)
    assert.equal(approvedC.proposal.status, 'doc_created')
    assert.ok(approvedC.relativePath.startsWith('docs/rsi-proposals/2026-11-23-'))
    assert.equal(existsSync(approvedC.artifactPath), true, 'C 类批准必须真实落盘设计文档')
    const docText = readFileSync(approvedC.artifactPath, 'utf8')
    assert.equal(docText.includes('未拍板前严禁直接改代码'), true)
    assert.equal(docText.includes('wu:missed-1'), true)
    assert.equal(approvedC.discussionSessionId, 'sess-created-1')
    assert.deepEqual(attachedWorkspaces, ['sess-created-1'], 'C 类研讨会话应挂入 dsh-assistant 工作区')
    const discussPrompt = sessionCalls.find((c) => c.kind === 'prompt')?.content?.[0]?.text ?? ''
    assert.equal(discussPrompt.includes('严禁直接修改任何业务代码'), true, 'C 类研讨会话首条指令必须锁定先讨论再改代码')

    // 7. 拒绝提案应写入 rsi_rejected_memory 排除记忆
    const extraProp = store.saveRsiProposal({
      reviewId: runRes.review.reviewId,
      tier: 'A',
      category: 'l3_ranking',
      title: '测试拒绝方向',
      rootCause: '测试根因',
      designPlan: { summary: '测试方案' },
    })
    const rej = await core.rsiRejectProposal(extraProp.proposalId, { reason: '不需要调整此排序' })
    assert.equal(rej.proposal.status, 'rejected')
    assert.ok(store.listRsiRejectedMemory().some((r) => r.sourceProposalId === extraProp.proposalId && r.reason === '不需要调整此排序'))

    // 8. 验证 HTTP 端点 /rsi/latest 与 /rsi/reviews 正常响应
    const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
    const invokeGet = async (path) => {
      let status = 0
      let raw = ''
      const res = {
        destroyed: false,
        writableEnded: false,
        headersSent: false,
        writeHead(s) { status = s; this.headersSent = true },
        end(b) { raw = String(b ?? ''); this.writableEnded = true },
      }
      await handler({ method: 'GET', url: `${WORKBENCH_ENDPOINT}${path}`, headers: { host: '127.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, res)
      return { status, json: JSON.parse(raw) }
    }
    const latestHttp = await invokeGet('/rsi/latest')
    assert.equal(latestHttp.status, 200)
    assert.equal(latestHttp.json.latest.reviewDay, '2026-11-23')
    const reviewsHttp = await invokeGet('/rsi/reviews?limit=5')
    assert.equal(reviewsHttp.status, 200)
    assert.ok(reviewsHttp.json.reviews.length >= 2)
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('RSI A5 (Real Headless Chrome E2E): 当日首开自动弹窗 + 明暗 WCAG AA 对比度 + A类热生效回滚 + C类研讨落盘 + ack 防复弹与简报曝光遥测', {
  skip: !HAS_CHROME ? 'Chrome binary unavailable' : false,
  timeout: 45_000,
}, async (t) => {
  const dir = makeTmpDir('dsh-rsi-e2e-')
  const assistantDir = join(dir, '.assistant-workspace')
  const repoDir = join(dir, 'dsh-assistant-repo')
  const store = createMemoryStore({ filePath: join(dir, 'workbench.sqlite'), logger: silentLogger })

  const createdSessions = []
  const ctx = {
    sessionQuery: {
      async listSessions() { return [] },
      async readSession() { return { events: [] } },
    },
    sessionController: {
      async create(opts) {
        const sessionId = `sess-rsi-discuss-${createdSessions.length + 1}`
        createdSessions.push({ kind: 'create', sessionId, ...opts })
        return { sessionId }
      },
      async rename(opts) { createdSessions.push({ kind: 'rename', ...opts }) },
      async prompt(opts) { createdSessions.push({ kind: 'prompt', ...opts }); return { accepted: true } },
    },
    workspaceRegistry: {
      async resolveByPath(p) {
        if (p !== repoDir) return undefined
        return { id: 'ws-e2e-repo', path: repoDir, async attachSession() {} }
      },
    },
    get(name) { return this[name] },
  }

  const fixedNow = () => Date.parse('2026-11-23T01:15:00Z') // 09:15 Asia/Shanghai
  const core = createWorkbenchCore({
    ctx,
    store,
    logger: silentLogger,
    now: fixedNow,
    defaultAssistantWorkspace: assistantDir,
    repoRoot: repoDir,
  })

  store.updateSettings({
    onboardingCompleted: true,
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    sessionEnabled: true,
    assistantWorkspacePath: assistantDir,
    workspacePaths: [repoDir],
  })
  store.setBinding({ sessionId: 'sess-e2e-assistant', title: '工作小助理', cwd: assistantDir }, 0)

  // 预置一条简报活跃事项，验证真实浏览器自动上报 briefing_impression
  store.appendEpisodicEvents({
    source: { id: 'session:biz-e2e', kind: 'session', title: '支付灰度会话', version: 1 },
    events: [{
      eventId: 'ev:rsi-e2e:1',
      sourceSeq: 1,
      eventType: 'user_message',
      role: 'user',
      authority: 'user_direct',
      occurredAt: '2026-11-22T10:00:00Z',
      content: '支付网关升级本周进入 10% 灰度放量。',
    }],
  })
  store.applyPlan({
    actorAuthority: 'user_direct',
    plan: {
      domains: [{ domainId: 'dom:pay', name: '支付系统', definition: '核心交易链路', evidence: [{ eventId: 'ev:rsi-e2e:1', quote: '支付网关升级' }] }],
      matters: [{
        matterId: 'mat:gw-e2e',
        domainId: 'dom:pay',
        title: '支付网关升级',
        summary: '10% 灰度放量准备',
        identityAttrs: { domain: 'pay', object: '支付网关升级', intent: '灰度放量' },
        evidence: [{ eventId: 'ev:rsi-e2e:1', quote: '支付网关升级本周进入 10% 灰度放量' }],
      }],
    },
  })

  // 预置今日 08:30 已完成的每日 RSI 复盘（尚未展示过 -> 首次打开工作台应自动弹出）
  const review = store.saveRsiReview({
    reviewDay: '2026-11-23',
    windowStart: '2026-11-22T00:30:00Z',
    windowEnd: '2026-11-23T00:30:00Z',
    status: 'ready',
    summary: '昨日有效代理率 67%，发现 1 项可代理漏接任务，建议收紧汇报字数并补充快捷转交入口。',
    metrics: {
      today: {
        nsm1_effectiveDelegationShare: 0.67,
        g1_firstPassAcceptance: 0.75,
        g2_frictionPerUnit: 0.5,
        g3_briefingSignalRatio: 0.5,
        counts: {
          totalDelegable: 3,
          effectiveAssistant: 2,
          effectiveDirect: 1,
          effectiveHandoff: 1,
          manualEdits: 1,
          revertsAndRejects: 0,
          chatFriction: 1,
          briefingImpressed: 2,
          briefingActioned: 1,
        },
      },
      baseline7d: {
        nsm1_effectiveDelegationShare: 0.5,
        g1_firstPassAcceptance: 0.6,
        g2_frictionPerUnit: 0.8,
        g3_briefingSignalRatio: 0.4,
      },
    },
    missedDelegations: [{
      unitId: 'wu:e2e-missed-1',
      unitKey: 'data:rerun-export',
      summary: '手动补跑导出脚本',
      sourceTitle: 'data-pipeline',
      cwd: '/tmp/data-pipeline',
    }],
  })
  const propA = store.saveRsiProposal({
    reviewId: review.reviewId,
    tier: 'A',
    category: 'persona_rules',
    title: '汇报控制在三点以内',
    targetMetrics: ['G2'],
    evidence: [{ kind: 'assistant_chat', refId: 'chat:1', excerpt: '太长了，每次最多给我三条重点' }],
    rootCause: '回复段落偏长触发用户二次纠偏。',
    designPlan: {
      summary: '将三条重点上限写入 AGENTS.md 长期准则。',
      aClassPatch: { directiveTitle: '三点回报法则', directiveText: '任何进展总结不超过 3 条核心要点。' },
    },
    verificationCriteria: '7 日内单位摩擦密度下降。',
    rollbackPlan: '通过系统快照一键移除。',
  })
  const propC = store.saveRsiProposal({
    reviewId: review.reviewId,
    tier: 'C',
    category: 'product_code',
    title: '简报卡片增加一键转交入口',
    targetMetrics: ['NSM-1', 'G3'],
    evidence: [{ kind: 'missed_delegation', refId: 'wu:e2e-missed-1', excerpt: '手动补跑导出脚本' }],
    rootCause: '常规简报卡缺少直达代码会话的派发入口。',
    designPlan: {
      summary: '在常规简报卡上补充轻量派发按钮（需先讨论交互方案）。',
      cClassDocOutline: {
        problem: '常规卡无法一步派发。',
        architectureChange: '简报卡增加一键转交操作按钮。',
        acceptanceCriteria: 'NSM-1 提升且不破坏界面简洁度。',
      },
    },
    verificationCriteria: '次周可委派漏接率下降。',
    rollbackPlan: 'Git 独立分支回退。',
  })

  const wbHandler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/e2e-rsi.html') {
      const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Workbench RSI E2E</title>
<style>html,body,#app{margin:0;padding:0;width:100%;height:100vh;overflow:hidden;font-family:-apple-system,sans-serif;}</style>
</head>
<body>
<div id="app"></div>
<script type="module">
  import { mountWorkbench } from '/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.8.0-v4'
  window.__openedSessions = []
  const listeners = { picker: new Set(), rail: new Set(), locate: new Set(), memoryChanged: new Set() }
  const bridge = {
    isRailOpen: () => true,
    toggleRail: () => true,
    setPickerActive: () => {},
    pushReference: () => {},
    removeReference: () => {},
    subscribe: (k, fn) => { listeners[k]?.add(fn); return () => listeners[k]?.delete(fn) },
  }
  mountWorkbench(document.getElementById('app'), {
    bridge,
    openSession: (id) => { window.__openedSessions.push(id) },
  })
  window.__ready = true
</script>
</body>
</html>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    await wbHandler(req, res)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  const browser = await launchBrowser({ width: 1440, height: 920 })

  t.after(async () => {
    browser.close()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  await browser.navigate(`http://127.0.0.1:${port}/e2e-rsi.html`)
  await wait(850)

  // 1) 首次打开当天工作台：自动弹出每日自我强化复盘弹窗，展示 4 项北极星指标、漏接任务与 A/C 类提案
  const popupCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div')?.shadowRoot
    const modal = sr?.querySelector('[data-wb-rsi-modal="true"]')
    const text = modal?.textContent || ''
    return {
      hasModal: Boolean(modal),
      hasNsm1: text.includes('NSM-1 有效代理率') && text.includes('67%'),
      hasG1: text.includes('G1 一次通过率') && text.includes('75%'),
      hasG2: text.includes('G2 单位摩擦密度') && text.includes('0.5'),
      hasG3: text.includes('G3 简报有效触发') && text.includes('50%'),
      hasMissed: text.includes('手动补跑导出脚本'),
      hasPropA: text.includes('汇报控制在三点以内'),
      hasPropC: text.includes('简报卡片增加一键转交入口'),
    }
  })()`)
  assert.equal(popupCheck.hasModal, true, '当日首次打开工作台应自动弹出每日自我强化复盘弹窗')
  assert.equal(popupCheck.hasNsm1, true)
  assert.equal(popupCheck.hasG1, true)
  assert.equal(popupCheck.hasG2, true)
  assert.equal(popupCheck.hasG3, true)
  assert.equal(popupCheck.hasMissed, true)
  assert.equal(popupCheck.hasPropA, true)
  assert.equal(popupCheck.hasPropC, true)

  // 2) 简报曝光遥测在切入「简报」页后验证（步骤 6）

  // 3) DSH 0.2.2 真实暗色与亮色模式下 RSI 弹窗元素 WCAG AA (>= 4.5) 对比度审计
  const rsiAuditScript = `(() => {
    const parseRgba = (s) => {
      const m = /rgba?\\(\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*([\\d.]+))?\\s*\\)/.exec(s || '')
      return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1] : null
    }
    const blend = (fg, bg) => {
      const a = fg[3] ?? 1
      return [
        Math.round(fg[0] * a + bg[0] * (1 - a)),
        Math.round(fg[1] * a + bg[1] * (1 - a)),
        Math.round(fg[2] * a + bg[2] * (1 - a)),
        1,
      ]
    }
    const effectiveBg = (el, fallback) => {
      const stack = []
      let cur = el
      while (cur && cur.nodeType === 1) {
        const bg = parseRgba(getComputedStyle(cur).backgroundColor)
        if (bg && bg[3] > 0) stack.push(bg)
        cur = cur.parentElement
      }
      let acc = fallback || [255, 255, 255, 1]
      for (let i = stack.length - 1; i >= 0; i--) acc = blend(stack[i], acc)
      return acc
    }
    const lum = ([r, g, b]) => {
      const f = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
    }
    const ratio = (a, b) => {
      const l1 = lum(a), l2 = lum(b)
      return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2))
    }
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-rsi-modal="true"]')
    const rootBg = parseRgba(getComputedStyle(sr.querySelector('.wb-root')).backgroundColor)
    const inspect = (sel) => [...modal.querySelectorAll(sel)]
      .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
      .map((el) => {
        const cs = getComputedStyle(el)
        const bg = effectiveBg(el, rootBg)
        const fg = parseRgba(cs.color)
        return { sel, text: el.textContent.trim().slice(0, 28), fg: cs.color, bg: cs.backgroundColor, contrast: bg && fg ? ratio(bg, fg) : 0 }
      })
    const rsiCards = [...modal.querySelectorAll('.wb-rsi-card')]
      .map((el) => parseRgba(getComputedStyle(el).backgroundColor))
    return {
      rsiCards,
      items: [
        ...inspect('.wb-rsi-title'),
        ...inspect('.wb-rsi-desc'),
        ...inspect('.wb-kpi-val'),
        ...inspect('.wb-kpi-label'),
        ...inspect('.wb-rsi-missed-row'),
        ...inspect('.wb-pill'),
        ...inspect('.wb-btn.is-primary'),
      ],
    }
  })()`

  // 3a) 暗色主题
  await browser.setDarkMode(true)
  await browser.evaluate(`(() => {
    document.body.setAttribute('data-ds-dark-theme', '')
    const dshDark = {
      '--dsw-alias-bg-base': '#151517',
      '--dsw-alias-bg-layer-1': '#232324',
      '--dsw-alias-bg-layer-2': '#2c2c2e',
      '--dsw-alias-bg-layer-3': '#353638',
      '--dsw-alias-card-fill': '#212123',
      '--dsw-alias-bg-overlay': '#61666b',
      '--dsw-alias-interactive-bg-hover': '#ffffff14',
      '--dsw-alias-border-l2': '#ffffff1f',
      '--dsw-alias-border-l3': '#ffffff29',
      '--dsw-alias-label-primary': '#f9fafb',
      '--dsw-alias-label-secondary': '#cfd3d6',
      '--dsw-alias-label-tertiary': '#adb2b8',
      '--dsw-alias-label-on-color': '#ffffff',
      '--dsw-alias-label-primary-inverted': '#353638',
      '--dsw-alias-brand-primary': '#f9fafb',
      '--dsw-alias-brand-text': '#f9fafb',
      '--dsw-alias-button-primary-fill': '#f9fafb',
    }
    for (const [k, v] of Object.entries(dshDark)) document.body.style.setProperty(k, v)
  })()`)
  await wait(200)
  const darkRes = await browser.evaluate(rsiAuditScript)
  assert.ok(darkRes.rsiCards.length >= 2, 'RSI 弹窗应渲染提案卡片 .wb-rsi-card')
  for (const bg of darkRes.rsiCards) {
    assert.deepEqual(bg, [21, 21, 23, 1], `RSI 卡片暗色背景应落到有效 --wb-bg (#151517) 而非未定义变量透明（实测 ${JSON.stringify(bg)}）`)
  }
  assert.ok(darkRes.items.length >= 10)
  for (const item of darkRes.items) {
    assert.ok(item.contrast >= 4.5, `RSI 弹窗暗色「${item.text}」(${item.sel}) WCAG 对比度必须 ≥ 4.5（实测 ${item.contrast}）`)
  }

  // 3b) 亮色主题
  await browser.setDarkMode(false)
  await browser.evaluate(`(() => {
    document.body.removeAttribute('data-ds-dark-theme')
    const dshLight = {
      '--dsw-alias-bg-base': '#ffffff',
      '--dsw-alias-bg-layer-1': '#ffffff',
      '--dsw-alias-bg-layer-2': '#ffffff',
      '--dsw-alias-bg-layer-3': '#ffffff',
      '--dsw-alias-card-fill': '#fafafa',
      '--dsw-alias-bg-overlay': '#e9ecf2',
      '--dsw-alias-interactive-bg-hover': '#2631480f',
      '--dsw-alias-border-l2': '#0000001a',
      '--dsw-alias-border-l3': '#0000001f',
      '--dsw-alias-label-primary': '#0f1115',
      '--dsw-alias-label-secondary': '#61666b',
      '--dsw-alias-label-tertiary': '#81858c',
      '--dsw-alias-label-on-color': '#ffffff',
      '--dsw-alias-label-primary-inverted': '#ffffff',
      '--dsw-alias-brand-primary': '#0f1115',
      '--dsw-alias-brand-text': '#0f1115',
      '--dsw-alias-button-primary-fill': '#0f1115',
    }
    for (const [k, v] of Object.entries(dshLight)) document.body.style.setProperty(k, v)
  })()`)
  await wait(200)
  const lightRes = await browser.evaluate(rsiAuditScript)
  for (const bg of lightRes.rsiCards) {
    assert.deepEqual(bg, [246, 247, 249, 1], `RSI 卡片亮色背景应落到有效 --wb-bg (#f6f7f9)（实测 ${JSON.stringify(bg)}）`)
  }
  for (const item of lightRes.items) {
    assert.ok(item.contrast >= 4.5, `RSI 弹窗亮色「${item.text}」(${item.sel}) WCAG 对比度必须 ≥ 4.5（实测 ${item.contrast}）`)
  }

  // 4) 在浏览器内点击 A 类「批准生效」-> 校验 AGENTS.md 热生效与「一键回滚」按钮 -> 点击回滚校验移除
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const cardA = sr.querySelector('[data-rsi-proposal-id="${propA.proposalId}"]')
    const btn = [...cardA.querySelectorAll('button')].find((b) => b.textContent.trim() === '批准生效')
    btn.click()
  })()`)
  await wait(450)
  const afterApproveA = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const cardA = sr.querySelector('[data-rsi-proposal-id="${propA.proposalId}"]')
    return {
      status: cardA?.dataset?.rsiStatus,
      hasRevertBtn: [...(cardA?.querySelectorAll('button') || [])].some((b) => b.textContent.includes('一键回滚')),
    }
  })()`)
  assert.equal(afterApproveA.status, 'approved')
  assert.equal(afterApproveA.hasRevertBtn, true)
  assert.equal(readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8').includes('三点回报法则'), true)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const cardA = sr.querySelector('[data-rsi-proposal-id="${propA.proposalId}"]')
    const btn = [...cardA.querySelectorAll('button')].find((b) => b.textContent.includes('一键回滚'))
    btn.click()
  })()`)
  await wait(450)
  const afterRevertA = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    return sr.querySelector('[data-rsi-proposal-id="${propA.proposalId}"]')?.dataset?.rsiStatus
  })()`)
  assert.equal(afterRevertA, 'reverted')
  assert.equal(readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8').includes('三点回报法则'), false)

  // 5) 点击 C 类「生成设计文档并开研讨会话 ↗」-> 校验落盘与「打开研讨会话 ↗」按钮 -> 点击触发 openSession
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const cardC = sr.querySelector('[data-rsi-proposal-id="${propC.proposalId}"]')
    const btn = [...cardC.querySelectorAll('button')].find((b) => b.textContent.includes('生成设计文档并开研讨会话'))
    btn.click()
  })()`)
  await wait(500)
  const afterApproveC = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const cardC = sr.querySelector('[data-rsi-proposal-id="${propC.proposalId}"]')
    const openBtn = [...(cardC?.querySelectorAll('button') || [])].find((b) => b.textContent.includes('打开研讨会话'))
    if (openBtn) openBtn.click()
    return {
      status: cardC?.dataset?.rsiStatus,
      hasOpenBtn: Boolean(openBtn),
      openedSessions: window.__openedSessions,
    }
  })()`)
  assert.equal(afterApproveC.status, 'doc_created')
  assert.equal(afterApproveC.hasOpenBtn, true)
  assert.deepEqual(afterApproveC.openedSessions, ['sess-rsi-discuss-1'])

  // 6) 重新打开页面：因当日已 ack(presented)，不应重复自动弹窗，但简报页保留轻量 RSI 提醒条
  await browser.navigate(`http://127.0.0.1:${port}/e2e-rsi.html`)
  await wait(600)
  const reloadCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div')?.shadowRoot
    return {
      hasAutoPopup: Boolean(sr?.querySelector('[data-wb-rsi-modal="true"]')),
      hasBanner: Boolean(sr?.querySelector('[data-wb-rsi-banner="true"]')),
    }
  })()`)
  assert.equal(reloadCheck.hasAutoPopup, false, '当日已弹出展示过，刷新或二次进入工作台不应再自动弹窗')
  assert.equal(reloadCheck.hasBanner, true, '工作台首屏应保留轻量可点击的复盘入口横幅')

  // 7) 切入「简报」页并校验简报曝光遥测自动静默上报至 workbench_interactions
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div')?.shadowRoot
    const briefTab = [...sr.querySelectorAll('.wb-nav-tab')].find((b) => b.textContent.includes('简报'))
    briefTab?.click()
  })()`)
  await wait(800)
  const impressions = store.listInteractions({ kind: 'briefing_impression' })
  assert.ok(impressions.length >= 1, `真实浏览器渲染简报后应上报 briefing_impression（实测 ${impressions.length}）`)

  assert.deepEqual(browser.exceptions, [], `RSI E2E 期间不允许出现未捕获异常: ${JSON.stringify(browser.exceptions)}`)
})
