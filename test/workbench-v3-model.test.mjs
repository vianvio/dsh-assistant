import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createSynthesis } from '../src/workbench-synthesis.js'
import { createWorkbenchUserInputAdapter } from '../src/adapters/workbench-user-input-adapter.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-assistant-v3-model-'))
}

test('Phase 2: Schema v5 -> v6 无损原地迁移保留所有 L1/L2 数据并搬迁 L3 展示偏好', () => {
  const dir = makeTmpDir()
  const dbPath = join(dir, 'workbench.sqlite')
  try {
    // 1. 先用当前 store 建库，再模拟回退为真实的 Schema v5（移除 v6 列/表并设置 PRAGMA user_version = 5）
    const seed = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    seed.appendEpisodicEvents({
      source: { id: 'session:s1', kind: 'session', title: '测试会话', version: 1, occurredAt: '2026-04-01T00:00:00Z' },
      events: [{
        eventId: 'ev:1',
        sourceSeq: 1,
        eventType: 'user_message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-04-01T00:00:00Z',
        content: 'Alpha 核心项目必须按期交付，保留这条原文。',
      }],
    })
    const res = seed.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [{
          domainId: 'dom:alpha',
          name: 'Alpha 项目',
          definition: '核心研发',
          evidence: [{ eventId: 'ev:1', quote: 'Alpha 核心项目必须按期交付' }],
        }],
        matters: [{
          matterId: 'mat:1',
          domainId: 'dom:alpha',
          title: '置顶事项',
          summary: '摘要',
          identityAttrs: { domain: 'alpha', object: '置顶事项', intent: '按期交付' },
          evidence: [{ eventId: 'ev:1', quote: 'Alpha 核心项目必须按期交付' }],
        }],
      },
    })
    assert.equal(res.ok, true, JSON.stringify(res.violations ?? []))
    seed.close()

    // 模拟真实 v5 状态：把 legacy pinned/snooze_until 写入 mem_matters，删掉 view_preferences/mem_proposals 并设 user_version=5
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      UPDATE mem_matters
      SET snooze_until = '2099-01-01T00:00:00Z',
          user_overrides_json = '{"pinned":true}',
          version = 3
      WHERE matter_id = 'mat:1';
      DROP TABLE IF EXISTS view_preferences;
      DROP TABLE IF EXISTS mem_proposals;
      PRAGMA user_version = 5;
    `)
    raw.close()

    // 2. 用新版 store 打开，触发 v5 -> v9 原地无损迁移
    const store = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(WORKBENCH_SCHEMA_VERSION, 13)
      assert.equal(store.getEvent('ev:1')?.content, 'Alpha 核心项目必须按期交付，保留这条原文。')
      assert.equal(store.getDomain('dom:alpha')?.name, 'Alpha 项目')
      const mat = store.getMatter('mat:1')
      assert.equal(mat?.title, '置顶事项')
      assert.equal(mat?.version, 3)

      // 验证旧 pinned & snooze_until 已无损迁入 view_preferences
      const pref = store.getViewPreference('matter', 'mat:1')
      assert.equal(pref?.pinned, true)
      assert.equal(pref?.snoozeUntil, '2099-01-01T00:00:00Z')

      // 验证 mem_proposals 表已创建并可读写
      const prop = store.saveProposal({
        proposalId: 'prop:test1',
        sessionId: 'sess-1',
        title: '确认进展',
        rationale: '有明确依据',
        changes: [{ id: 'chg:1', op: 'verify_claim', claimId: 'clm:1' }],
      })
      assert.equal(prop.proposalId, 'prop:test1')
      assert.equal(store.getProposal('prop:test1')?.status, 'pending')
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 2: L3 展示偏好（pin/snooze/dismiss_sunk）严禁污染 L2 mem_matters 版本与状态', () => {
  const dir = makeTmpDir()
  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  const core = createWorkbenchCore({ store, logger: silentLogger, now: () => Date.parse('2026-04-10T10:00:00Z') })
  try {
    store.appendEpisodicEvents({
      source: { id: 'session:s1', kind: 'session', title: 'S1', version: 1 },
      events: [{
        eventId: 'ev:u1',
        sourceSeq: 1,
        eventType: 'user_message',
        role: 'user',
        authority: 'user_direct',
        content: '周五上线准备需要在晚 8 点前完成发布前回归测试',
        occurredAt: '2026-04-10T09:00:00Z',
      }],
    })
    const applied = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        matters: [{
          matterId: 'mat:launch',
          title: '周五上线准备',
          summary: '发布前回归测试',
          lifecycleStatus: 'active',
          identityAttrs: { domain: 'release', object: '周五上线准备', intent: '回归发版' },
          evidence: [{ eventId: 'ev:u1', quote: '周五上线准备需要在晚 8 点前完成发布前回归测试' }],
        }],
      },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.violations ?? []))

    const before = store.getMatter('mat:launch')
    assert.equal(before.version, 1)
    assert.equal(before.lifecycleStatus, 'active')

    // 1. pin -> 仅写 L3 view_preferences，L2 version 不动
    core.setViewPreference({ targetKind: 'matter', targetId: 'mat:launch', pinned: true })
    assert.equal(store.getMatter('mat:launch').version, 1)
    assert.equal(store.getViewPreference('matter', 'mat:launch').pinned, true)

    // 2. decideFocus('snooze') -> 仅写 L3 view_preferences，L2 lifecycleStatus 仍为 active 且 version 不变
    core.decideFocus('mat:launch', { choice: 'snooze', operationId: 'op:snz1', until: '2026-04-12T10:00:00Z' })
    const afterSnooze = store.getMatter('mat:launch')
    assert.equal(afterSnooze.version, 1)
    assert.equal(afterSnooze.lifecycleStatus, 'active')
    assert.equal(store.getViewPreference('matter', 'mat:launch').snoozeUntil, '2026-04-12T10:00:00Z')

    // 3. 结构化下沉列表应包含被暂缓的事项，支持 dismiss_sunk 与 pull_back
    const snapSnoozed = core.snapshot()
    const sunkEntry = snapSnoozed.excludedSummary.find((e) => e.matterId === 'mat:launch')
    assert.ok(sunkEntry, '被暂缓事项应出现在结构化 excludedSummary 中')
    assert.equal(sunkEntry.reasonCode, 'snoozed')

    core.setViewPreference({ targetKind: 'matter', targetId: 'mat:launch', action: 'dismiss_sunk' })
    assert.equal(core.snapshot().excludedSummary.find((e) => e.matterId === 'mat:launch'), undefined)

    core.setViewPreference({ targetKind: 'matter', targetId: 'mat:launch', action: 'pull_back' })
    const pulled = store.getViewPreference('matter', 'mat:launch')
    assert.equal(pulled.pinned, true)
    assert.equal(pulled.snoozeUntil, null)
    assert.equal(pulled.dismissedSunk, false)
    assert.equal(store.getMatter('mat:launch').version, 1)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 2: WorkbenchUserInputAdapter 统一路由（0 LLM + L1 审计 + applyPlan）与四态核实闭环', () => {
  const dir = makeTmpDir()
  const store = createMemoryStore({ filePath: join(dir, 'wb.sqlite'), logger: silentLogger })
  const core = createWorkbenchCore({ store, logger: silentLogger, now: () => Date.parse('2026-04-10T10:00:00Z') })
  try {
    store.appendEpisodicEvents({
      source: { id: 'session:s2', kind: 'session', title: 'S2', version: 1 },
      events: [
        {
          eventId: 'ev:u2',
          sourceSeq: 1,
          eventType: 'user_message',
          role: 'user',
          authority: 'user_direct',
          content: '基础设施网关超时调优需要尽快敲定参数',
          occurredAt: '2026-04-10T08:55:00Z',
        },
        {
          eventId: 'ev:ai1',
          sourceSeq: 2,
          eventType: 'assistant_message',
          role: 'assistant',
          authority: 'assistant_statement',
          content: '建议把超时改成 30 秒，并把重试次数设为 5 次',
          occurredAt: '2026-04-10T09:00:00Z',
        },
      ],
    })
    const applied = store.applyPlan({
      actorAuthority: 'assistant_statement',
      plan: {
        domains: [{
          domainId: 'dom:infra',
          name: '基础设施',
          definition: '网关与存储',
          evidence: [{ eventId: 'ev:u2', quote: '基础设施网关超时调优' }],
        }],
        matters: [{
          matterId: 'mat:timeout',
          domainId: 'dom:infra',
          title: '网关超时调优',
          summary: '调大超时阈值',
          identityAttrs: { domain: 'infra', object: '网关超时调优', intent: '调优参数' },
          evidence: [{ eventId: 'ev:u2', quote: '基础设施网关超时调优需要尽快敲定参数' }],
        }],
        claims: [
          {
            claimId: 'clm:pending1',
            subjectKind: 'matter',
            subjectId: 'mat:timeout',
            domainId: 'dom:infra',
            attribute: 'timeout_sec',
            claimKind: 'decision',
            value: '30 秒',
            evidence: [{ eventId: 'ev:ai1', quote: '建议把超时改成 30 秒' }],
          },
          {
            claimId: 'clm:pending2',
            subjectKind: 'matter',
            subjectId: 'mat:timeout',
            domainId: 'dom:infra',
            attribute: 'retry_count',
            claimKind: 'fact',
            value: '重试 5 次',
            evidence: [{ eventId: 'ev:ai1', quote: '把重试次数设为 5 次' }],
          },
        ],
      },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.violations ?? []))
    const claimsBefore = store.listClaims({ subjectKind: 'matter', subjectId: 'mat:timeout' })
    const c1 = claimsBefore.find((c) => c.attribute === 'timeout_sec')
    const c2 = claimsBefore.find((c) => c.attribute === 'retry_count')
    assert.equal(c1?.status, 'unverified', 'AI 自述默认必须是 unverified (PendingVerify)')
    assert.equal(c2?.status, 'unverified')

    // 1. 确认待核实断言 -> confirmed，且产生 workbench:input L1 审计事件与 mem_batches 记录
    const v1 = core.verdictClaim(c1.claimId, { verdict: 'verify', operationId: 'op:ver1' })
    assert.equal(v1.verification.state, 'confirmed')
    assert.equal(v1.verification.needsAction, false)
    assert.equal(store.getClaim(c1.claimId).status, 'verified')

    // 2. 否定待核实断言 -> historical (negated)
    const v2 = core.verdictClaim(c2.claimId, { verdict: 'negate', operationId: 'op:ver2' })
    assert.equal(v2.verification.state, 'historical')
    assert.equal(store.getClaim(c2.claimId).status, 'negated')

    // 验证 L1 审计源 workbench:input 已落盘
    const auditSrc = store.getSource('workbench:input')
    assert.ok(auditSrc, '应自动记录 workbench:input 审计来源')

    // 3. 统一「设定 (directive)」+ 兼容「背景 (background)」+ 领域范围绑定，均被 L3 切片消费
    core.createMaterial({
      operationId: 'op:dir1',
      kind: 'directive',
      title: '发布禁令',
      body: '每周五下午不允许变更网关核心参数',
      scope: 'dom:infra',
      validFrom: '2026-04-01',
      validTo: '2026-12-31',
    })
    core.createMaterial({
      operationId: 'op:bg1',
      kind: 'background',
      title: '团队架构背景',
      body: '网关组目前只有两人值班，重大变更需提前一天评审',
      scope: '',
    })

    const telemetry = createTelemetry({ store, logger: silentLogger, now: () => Date.parse('2026-04-10T10:00:00Z') })
    const syn = createSynthesis({ store, telemetry, logger: silentLogger, now: () => Date.parse('2026-04-10T10:00:00Z') })
    const sliced = syn.sliceAttentionInput()
    assert.ok(sliced.globalStances.some((d) => d.attribute === '团队架构背景'), '全局 background 必须进入 L3 综合切片')
    const timeoutBlock = sliced.matterBlocks.find((b) => b.matter.matterId === 'mat:timeout')
    assert.ok(timeoutBlock?.domainDirectives?.some((d) => d.attribute === '发布禁令' && d.subjectId === 'dom:infra'), '项目级 directive 必须进入所属事情的 L3 综合切片')

    const prompt = syn.renderAttentionPrompt(sliced)
    assert.ok(prompt.includes('团队架构背景'), 'L3 Prompt 应包含全局背景')
    assert.ok(prompt.includes('发布禁令'), 'L3 Prompt 应包含项目级设定')

    // 4. Adapter 独立契约检查
    const adapter = createWorkbenchUserInputAdapter({ store })
    assert.equal(adapter.descriptor.id, 'workbench-user-input')
    assert.equal(adapter.descriptor.sourceKind, 'workbench_input')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
