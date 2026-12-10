/**
 * test/workbench-v2-invariants.test.mjs —— 锁死 v2.0 架构全部 12 条领域建模与记忆不变量。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EXCLUDED_STATUSES,
  checkAdmissionBudget,
  checkCondition,
  checkIdentityAttrs,
  condenseSessionEvents,
  decideClaimUpdate,
  evaluateCondition,
  isExcluded,
  planWindows,
  sanitizeCitations,
  verifyQuote,
} from '../src/workbench-memory-rules.js'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'

test('Invariant #1: L1 episodic_events is strictly append-only (UPDATE & DELETE rejected by SQLite trigger)', () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    store.appendEpisodicEvents({
      source: { id: 'recording:m1', kind: 'recording', title: '周会', version: 1 },
      events: [{ eventId: 'ev:m1:1', sourceSeq: 1, role: '发言人1', authority: 'meeting_participant', content: '周五完成接口联调' }],
    })
    assert.throws(() => {
      store.db.prepare(`UPDATE episodic_events SET content = '篡改' WHERE event_id = 'ev:m1:1'`).run()
    }, /append-only/)
    assert.throws(() => {
      store.db.prepare(`DELETE FROM episodic_events WHERE event_id = 'ev:m1:1'`).run()
    }, /append-only/)
  } finally {
    store.close()
  }
})

test('Invariant #2 & #3: verifyQuote is strictly verbatim and failed BatchPlan rolls back atomically', () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    store.appendEpisodicEvents({
      source: { id: 'recording:m2', kind: 'recording', title: '评审', version: 1 },
      events: [{ eventId: 'ev:m2:1', sourceSeq: 1, role: '发言人1', authority: 'meeting_participant', content: '下周三下午三点评审灰度方案。' }],
    })
    assert.equal(verifyQuote('下周三下午三点评审灰度方案。', '评审灰度方案').ok, true)
    assert.equal(verifyQuote('下周三下午三点评审灰度方案。', '评审 灰度方案').ok, false)

    // 整批含 1 条合法 + 1 条非逐字引文 → 整批回滚，库里不留半成品
    const bad = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        domains: [{ ref: 'd1', name: '灰度发布', definition: '发布项目', evidence: [{ eventId: 'ev:m2:1', quote: '评审灰度方案', polarity: 'support' }] }],
        matters: [{ ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '灰度方案评审' }, title: '灰度方案评审', evidence: [{ eventId: 'ev:m2:1', quote: '改写过的假引文', polarity: 'support' }] }],
      },
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.violations[0].code, 'quote_not_verbatim')
    assert.equal(store.listDomains().length, 0)
    assert.equal(store.listMatters().length, 0)
    const batches = store.db.prepare('SELECT status, rejected_json FROM mem_batches').all()
    assert.equal(batches.length, 1)
    assert.equal(batches[0].status, 'rolled_back')
  } finally {
    store.close()
  }
})

test('Invariant #4 & #5: 5-branch decideClaimUpdate respects authority (AI cannot self-verify; cross-source conflict -> contested)', () => {
  // 1) assistant_statement 单源或双源都不能升 verified
  const d1 = decideClaimUpdate({ value: '周五上线', eventId: 'e1', sourceId: 's1', authority: 'assistant_statement' }, [])
  assert.equal(d1.action, 'extend')
  assert.equal(d1.initialStatus, 'unverified')

  const d2 = decideClaimUpdate(
    { value: '周五上线', eventId: 'e2', sourceId: 's2', authority: 'assistant_statement' },
    [{ claimId: 'c1', valueJson: JSON.stringify('周五上线'), status: 'unverified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: [], authorities: ['assistant_statement'] }],
  )
  assert.equal(d2.action, 'corroborate')
  assert.equal(d2.nextStatus, 'unverified')

  // 2) 独立非 AI 来源 ≥ 2 → 自动升 verified
  const d3 = decideClaimUpdate(
    { value: '周五上线', eventId: 'e3', sourceId: 's3', authority: 'meeting_participant' },
    [{ claimId: 'c1', valueJson: JSON.stringify('周五上线'), status: 'unverified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['user_direct'] }],
  )
  assert.equal(d3.action, 'corroborate')
  assert.equal(d3.nextStatus, 'verified')

  // 3) 异源异值 → contest 并存，不私自裁决
  const d4 = decideClaimUpdate(
    { value: '下周二上线', eventId: 'e4', sourceId: 's4', authority: 'meeting_participant' },
    [{ claimId: 'c1', valueJson: JSON.stringify('周五上线'), status: 'verified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['meeting_participant'] }],
  )
  assert.equal(d4.action, 'contest')

  // 4) user_calibration 显式覆写 → cover 走版本链且直接 verified
  const d5 = decideClaimUpdate(
    { value: '下周三上线', eventId: 'e5', sourceId: 'cal', authority: 'user_calibration' },
    [{ claimId: 'c1', valueJson: JSON.stringify('周五上线'), status: 'contested', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['meeting_participant'] }],
  )
  assert.equal(d5.action, 'cover')
  assert.equal(d5.initialStatus, 'verified')
})

test('Invariant #6, #7, #8, #9: unified isExcluded, counterexample retention, non-vacuous condition, identity vs state', () => {
  // 统一排除口径
  for (const s of EXCLUDED_STATUSES) assert.equal(isExcluded(s), true)
  assert.equal(isExcluded('verified'), false)
  assert.equal(isExcluded('unverified'), false)

  // 状态字段禁止进 identityAttrs
  assert.equal(checkIdentityAttrs({ topic: '接口联调', status: 'in_progress' }).ok, false)
  assert.equal(checkIdentityAttrs({ topic: '接口联调', project: '小助理' }).ok, true)

  // 恒真条件拒绝；未知条件按排除处理
  assert.equal(checkCondition({ instances: [], ranges: [] }).ok, false)
  assert.equal(checkCondition({ ranges: [{ attr: 'days' }] }).ok, false)
  const ev = evaluateCondition({ ranges: [{ attr: 'budget', max: 1000 }] }, { values: {} })
  assert.equal(ev.verdict, 'unknown')

  // 准入预算拦截单次经历爆炸新开 Matter
  assert.equal(checkAdmissionBudget({ activeMatters: 5, newMattersInBatch: 10 }).ok, false)

  // 更新关系时丢弃反例直接报错
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    store.appendEpisodicEvents({
      source: { id: 'recording:r1', kind: 'recording', title: '复盘', version: 1 },
      events: [
        { eventId: 'ev:r1:1', sourceSeq: 1, role: 'A', authority: 'meeting_participant', content: 'A依赖B完成联调' },
        { eventId: 'ev:r1:2', sourceSeq: 2, role: 'B', authority: 'meeting_participant', content: '实际上无需等待B也可单测' },
      ],
    })
    const first = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        matters: [
          { ref: 'm1', identityAttrs: { topic: '模块A' }, title: '模块A', evidence: [{ eventId: 'ev:r1:1', quote: 'A依赖B', polarity: 'support' }] },
          { ref: 'm2', identityAttrs: { topic: '模块B' }, title: '模块B', evidence: [{ eventId: 'ev:r1:1', quote: 'B完成联调', polarity: 'support' }] },
        ],
        relations: [{
          fromKind: 'matter', fromRef: 'm1', toKind: 'matter', toRef: 'm2', relationKind: 'depends_on',
          condition: { predicates: ['集成联调阶段'] }, conditionText: '集成联调阶段', outcome: '需先完成B',
          evidence: [
            { eventId: 'ev:r1:1', quote: 'A依赖B完成联调', polarity: 'support' },
            { eventId: 'ev:r1:2', quote: '实际上无需等待B也可单测', polarity: 'negate' },
          ],
        }],
      },
    })
    assert.equal(first.ok, true)
    const allMatters = store.listMatters()
    const m1 = allMatters.find((m) => m.title === '模块A')
    const m2 = allMatters.find((m) => m.title === '模块B')
    assert.throws(() => {
      store.applyPlan({
        actorAuthority: 'meeting_participant',
        plan: {
          relations: [{
            fromKind: 'matter', fromRef: m1.matterId, toKind: 'matter', toRef: m2.matterId, relationKind: 'depends_on',
            condition: { predicates: ['集成联调阶段'] }, conditionText: '集成联调阶段', outcome: '需先完成B',
            evidence: [{ eventId: 'ev:r1:1', quote: 'A依赖B完成联调', polarity: 'support' }],
          }],
        },
      })
    }, /丢掉了已有反例/)
  } finally {
    store.close()
  }
})

test('Invariant #10, #11, #12: 0-LLM calibration, citation sanitization, session condenser, windowing & circuit breaker', async () => {
  // 引文白名单净化
  const clean = sanitizeCitations('详见 [ev:ok:1] 以及伪造的 [ev:fake:999] 与 [clm:ok:2]', new Set(['ev:ok:1', 'clm:ok:2']))
  assert.deepEqual(clean.resolved, ['ev:ok:1', 'clm:ok:2'])
  assert.deepEqual(clean.removed, ['ev:fake:999'])
  assert.equal(clean.text.includes('ev:fake:999'), false)

  // 会话预压缩保留逐字子串 + 折叠大代码块 + 识别纯寒暄
  const bigCode = '```js\n' + 'const x = 1\n'.repeat(30) + '```'
  const rawAssistant = `已经定位到根因：缓存键包含了全量人物表。\n${bigCode}\n建议按块哈希隔离。`
  const condensed = condenseSessionEvents([
    { eventId: 'e1', authority: 'user_direct', content: '帮我查一下为什么 people 缓存老是失效？需要彻底修掉。' },
    { eventId: 'e2', authority: 'assistant_statement', content: rawAssistant },
  ])
  assert.equal(condensed.trivial, false)
  assert.equal(condensed.events[1].rendered.includes('[已折叠代码块: js'), true)
  // 保留下的正文片段依然严格逐字命中原文！
  assert.equal(verifyQuote(rawAssistant, '缓存键包含了全量人物表').ok, true)
  assert.equal(verifyQuote(rawAssistant, '建议按块哈希隔离').ok, true)

  const trivialRes = condenseSessionEvents([
    { eventId: 'e3', authority: 'user_direct', content: '好的谢谢' },
  ])
  assert.equal(trivialRes.trivial, true)

  // 按事件边界切窗
  const wins = planWindows([
    { content: 'a'.repeat(20_000) },
    { content: 'b'.repeat(20_000) },
    { content: 'c'.repeat(5_000) },
  ], 32_000)
  assert.equal(wins.length, 2)
  assert.equal(wins[0].events.length, 1)
  assert.equal(wins[1].events.length, 2)

  // 熔断器：连续零产出触发后台熔断，但绝不阻塞用户主动池
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    const telemetry = createTelemetry({
      store,
      circuitBreaker: { consecutiveZeroDeltaLimit: 2, rollingBackgroundTokenGuard: 1_000_000 },
      transport: async ({ reasoningEffort }) => ({
        text: `{"ok":true,"effort":"${reasoningEffort}"}`,
        usage: { inputTokens: 100, cacheReadTokens: 80, outputTokens: 50, totalTokens: 230 },
      }),
    })
    const c1 = await telemetry.callRole({ role: 'episode_digest', pool: 'background', triggerKind: 'session_settled', system: 's', prompt: 'p', settings: store.settings() })
    c1.markUsefulDelta(0)
    const c2 = await telemetry.callRole({ role: 'episode_digest', pool: 'background', triggerKind: 'session_settled', system: 's', prompt: 'p', settings: store.settings() })
    c2.markUsefulDelta(0)
    await assert.rejects(
      () => telemetry.callRole({ role: 'episode_digest', pool: 'background', triggerKind: 'session_settled', system: 's', prompt: 'p', settings: store.settings() }),
      (err) => err.code === 'circuit_breaker_open',
    )
    // 用户池不受后台熔断影响！
    const u1 = await telemetry.callRole({ role: 'attention_synthesis', pool: 'user', triggerKind: 'user_demand', system: 's', prompt: 'p', settings: store.settings() })
    assert.equal(u1.model.reasoningEffort, 'high')
    assert.equal(c1.model.reasoningEffort, 'high')
    const stat = telemetry.status(store.settings())
    assert.equal(stat.calls, 3)
    assert.equal(stat.byRole.episode_digest.calls, 2)
    assert.equal(stat.byRole.attention_synthesis.calls, 1)
  } finally {
    store.close()
  }
})

test('Invariant #13 (v4 Assistant-First Autonomy): human conclusions default verified, rolling snapshots auto-cover, AI never contests human, human negate auto-closes question/risk', () => {
  // 1) 本人/会议明确结论新增直接有效 (verified)，无需主人前台二次核实
  const u1 = decideClaimUpdate({ value: '采用双栏布局', eventId: 'e1', sourceId: 's1', authority: 'user_direct', attribute: 'decision:layout', claimKind: 'decision' }, [])
  assert.equal(u1.action, 'extend')
  assert.equal(u1.initialStatus, 'verified')

  const m1 = decideClaimUpdate({ value: '周五上线灰度', eventId: 'e2', sourceId: 'r1', authority: 'meeting_participant', attribute: 'decision:release', claimKind: 'decision' }, [])
  assert.equal(m1.action, 'extend')
  assert.equal(m1.initialStatus, 'verified')

  // 2) AI 自述试图用不同措辞反驳已有高权威人类结论 → idempotent 忽略，绝不制造假冲突
  const aiVsHuman = decideClaimUpdate(
    { value: '可能用三栏布局', eventId: 'e3', sourceId: 's2', authority: 'assistant_statement', attribute: 'decision:layout', claimKind: 'decision' },
    [{ claimId: 'c1', valueJson: JSON.stringify('采用双栏布局'), status: 'verified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['user_direct'] }],
  )
  assert.equal(aiVsHuman.action, 'idempotent')

  // 3) 人类明确结论覆写先前纯 AI 猜测 → cover 版本链升级，不制造人机假冲突
  const humanOverAi = decideClaimUpdate(
    { value: '固定 420px 宽度', eventId: 'e4', sourceId: 's2', authority: 'user_direct', attribute: 'decision:width', claimKind: 'decision' },
    [{ claimId: 'c2', valueJson: JSON.stringify('建议 360px 宽度'), status: 'unverified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: [], authorities: ['assistant_statement'] }],
  )
  assert.equal(humanOverAi.action, 'cover')
  assert.equal(humanOverAi.initialStatus, 'verified')

  // 4) 滚动状态快照槽位（status:*/progress:*/verification:* 等）跨会话新盖旧 → cover，绝不产生伪冲突
  const rolling = decideClaimUpdate(
    { value: '185/185 单测全部通过', eventId: 'e5', sourceId: 's2', authority: 'user_direct', attribute: 'status:verification', claimKind: 'fact' },
    [{ claimId: 'c3', valueJson: JSON.stringify('120/120 单测通过'), status: 'verified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['user_direct'] }],
  )
  assert.equal(rolling.action, 'cover')
  assert.equal(rolling.initialStatus, 'verified')

  // 5) 非滚动核心决策出现异源人类分歧 → 仍然诚实标记 contest 上报主人拍板
  const realConflict = decideClaimUpdate(
    { value: '改用三栏布局', eventId: 'e6', sourceId: 's3', authority: 'meeting_participant', attribute: 'decision:layout', claimKind: 'decision' },
    [{ claimId: 'c1', valueJson: JSON.stringify('采用双栏布局'), status: 'verified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['user_direct'] }],
  )
  assert.equal(realConflict.action, 'contest')

  // 6) 单槽位 open question/risk 收到人类 negate 依据 → 自动闭环为 negated
  const autoClose = decideClaimUpdate(
    { value: '已排查并修复权限问题', polarity: 'negate', eventId: 'e7', sourceId: 's4', authority: 'user_direct', attribute: 'question:permission', claimKind: 'question' },
    [{ claimId: 'c4', valueJson: JSON.stringify('确认隐藏目录权限是否足够'), status: 'verified', eventIds: ['e1'], sourceIds: ['s1'], nonAiSourceIds: ['s1'], authorities: ['user_direct'] }],
  )
  assert.equal(autoClose.action, 'negate')
  assert.equal(autoClose.target, 'c4')
})
