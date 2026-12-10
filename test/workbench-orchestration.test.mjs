/**
 * test/workbench-orchestration.test.mjs —— Router-Worker 闭环工单回流与高并发编排全链路测试（M1–M3）。
 *
 * 覆盖：
 *  1. Schema v7 -> v8 原地无损迁移、.v7.bak 备份、6 张 orch_* 独立表与 Mandate SQLite 不可变触发器；
 *  2. 单写入口建单幂等 + Outbox 崩溃重启恢复 + DSH 原生 requestId 去重不双发；
 *  3. 三层回流协议：tools.when 仅受管 Worker 可见 / 工具回调结构化限幅 / approval_asked 与 human_takeover /
 *     忘调工具时 0-LLM turn/end 确定性兜底（且不覆盖已有工具回流）；
 *  4. Router 追补路由（ticket_list + ticket_command：queue vs steer / decide / accept / retry / cancel / reopen + batch）；
 *  5. 分层 Watchdog（活跃长跑不误杀 / 8m 静默探针自愈漏 turn/end / 15m 真卡死上浮 waiting_human(stalled) + 宠物通知）；
 *  6. 冲突感知可选 Git Worktree（真实临时 Git 仓：跨仓 0 worktree / 同仓只读 0 worktree / 同仓并发写自动隔离 /
 *     干净自动回收 / 脏改动或未合入提交保留 kept_dirty）；
 *  7. RSI 确定性真值同步与 Phase 2 NoopIntakePipeline 接缝验证。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { sanitizeWorkerReport } from '../src/workbench-orchestrator.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function createEventBus() {
  const listeners = new Map()
  return {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name)?.delete(fn)
    },
    emit(name, ...args) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    },
  }
}

function createFakeHost({ failNextPromptCount = 0 } = {}) {
  const bus = createEventBus()
  const registeredTools = new Map()
  const promptContexts = new Map()
  const createdSessions = []
  const prompts = []
  const promptRequestIdsBySession = new Map()
  const cancelledSessions = []
  const sessionStates = new Map() // sid -> { running, pendingApproval? }
  const sessionEvents = new Map() // sid -> Event[]
  let remainingPromptFailures = failNextPromptCount
  let seqCounter = 0

  const ctx = {
    root: bus,
    on: bus.on,
    tools: {
      register(def, opts) {
        registeredTools.set(def.name, { def, opts })
        return () => registeredTools.delete(def.name)
      },
    },
    systemPrompt: {
      context(def) {
        promptContexts.set(def.name, def)
        return () => promptContexts.delete(def.name)
      },
    },
    workspaceRegistry: {
      async resolveByPath(p) {
        return {
          id: `ws:${p}`,
          path: p,
          async attachSession() {},
        }
      },
    },
    sessionController: {
      async create(opts) {
        seqCounter += 1
        const sid = `sess-w-${seqCounter}`
        createdSessions.push({ sessionId: sid, cwd: opts?.cwd })
        sessionStates.set(sid, { running: true })
        sessionEvents.set(sid, [])
        return { sessionId: sid }
      },
      async rename() {},
      async prompt(opts) {
        if (remainingPromptFailures > 0) {
          remainingPromptFailures -= 1
          throw new Error('transient_host_busy')
        }
        const seen = promptRequestIdsBySession.get(opts.sessionId) ?? new Set()
        promptRequestIdsBySession.set(opts.sessionId, seen)
        // 模拟 DSH 0.2.2 hasPromptRequest 原生 requestId 幂等去重
        if (opts.requestId && seen.has(opts.requestId)) {
          return { accepted: true, deduplicated: true }
        }
        if (opts.requestId) seen.add(opts.requestId)
        prompts.push(opts)
        sessionStates.set(opts.sessionId, { running: true })
        return { accepted: true }
      },
      async cancel({ sessionId }) {
        cancelledSessions.push(sessionId)
        sessionStates.set(sessionId, { running: false })
        return { accepted: true }
      },
      async state({ sessionId }) {
        const st = sessionStates.get(sessionId)
        if (!st) throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        return st
      },
    },
    sessionQuery: {
      async listSessions() { return [] },
      async readSession(sid) {
        return { events: sessionEvents.get(sid) ?? [] }
      },
    },
    get(name) { return this[name] },
  }

  return {
    ctx,
    bus,
    registeredTools,
    promptContexts,
    createdSessions,
    prompts,
    cancelledSessions,
    sessionStates,
    sessionEvents,
    setPromptFailures(n) { remainingPromptFailures = n },
  }
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

test('M1: Schema v7 -> v8 无损原地迁移保留历史数据，创建全部 6 张 orch_* 表且 Mandate 触发器防篡改', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-v8-'))
  const dbPath = join(dir, 'workbench.sqlite')
  try {
    // 1. 先建库再回退模拟真实的 Schema v7 生产库
    const seed = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    seed.appendEpisodicEvents({
      source: { id: 'session:legacy-v7', kind: 'session', title: '旧会话', version: 1 },
      events: [{ eventId: 'ev:v7:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: 'v7 历史记录必须完整保留。' }],
    })
    seed.saveRsiHandoff({
      handoffId: 'handoff:legacy-v7',
      sessionId: 'sess-legacy-v7',
      workspacePath: '/tmp/legacy-repo',
      title: '旧版发后即忘任务',
      objective: '旧目标',
    })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS orch_intake_candidates;
      DROP TABLE IF EXISTS orch_subscriptions;
      DROP TABLE IF EXISTS orch_effects;
      DROP TABLE IF EXISTS orch_ticket_events;
      DROP TABLE IF EXISTS orch_tickets;
      DROP TABLE IF EXISTS orch_mandates;
      PRAGMA user_version = 7;
    `)
    raw.close()

    // 2. 用新版打开，验证自动备份 + 无损迁移 + 不可变 Mandate 触发器
    const store = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(WORKBENCH_SCHEMA_VERSION, 13)
      assert.equal(existsSync(`${dbPath}.v7.bak`), true, '升级前应自动备份 .v7.bak')
      assert.equal(store.getEvent('ev:v7:1')?.content, 'v7 历史记录必须完整保留。')
      assert.equal(store.getRsiHandoff('handoff:legacy-v7')?.title, '旧版发后即忘任务')

      const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'orch_%'").all().map((r) => r.name).sort()
      assert.deepEqual(tables, [
        'orch_effects',
        'orch_intake_candidates',
        'orch_mandates',
        'orch_subscriptions',
        'orch_ticket_events',
        'orch_tickets',
      ])

      const mnd = store.saveOrchMandate({ origin: 'explicit', allowedWorkspaces: ['/tmp/a'] })
      assert.throws(() => {
        store.db.prepare('UPDATE orch_mandates SET origin = ? WHERE mandate_id = ?').run('inferred', mnd.mandateId)
      }, /immutable/)
      assert.throws(() => {
        store.db.prepare('DELETE FROM orch_mandates WHERE mandate_id = ?').run(mnd.mandateId)
      }, /immutable/)
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M1/M2: 同 key 建单幂等 + Outbox 崩溃恢复不双发 + 三层回流（工具回调 / 审批阻塞 / 0-LLM 兜底）+ 追补路由', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-flow-'))
  const dbPath = join(dir, 'workbench.sqlite')
  const assistantDir = join(dir, '.assistant-hidden')
  const repoA = join(dir, 'pay-gateway')
  mkdirSync(repoA, { recursive: true })

  let fakeNow = Date.parse('2026-11-24T02:00:00Z')
  const petNotices = []
  const host = createFakeHost()
  const store = createMemoryStore({ filePath: dbPath, logger: silentLogger, now: () => fakeNow })
  const core = createWorkbenchCore({
    ctx: host.ctx,
    store,
    rsi: false,
    defaultAssistantWorkspace: assistantDir,
    worktreeBaseDir: join(dir, 'worktrees'),
    onPetNotice: (p) => petNotices.push(p),
    logger: silentLogger,
    now: () => fakeNow,
  })
  const disposeTools = registerWorkbenchTools(host.ctx, core)
  store.setBinding({ sessionId: 'sess-assistant', title: '小助理', cwd: assistantDir }, 0)
  store.updateSettings({ workspacePaths: [repoA] })
  core.start()

  try {
    // 1. 建单幂等：相同 idempotencyKey 连调 2 次只创建 1 个 Worker 会话
    const handoffTool = host.registeredTools.get('dsh_assistant_handoff_session').def
    const h1 = await handoffTool.execute({
      title: '修复网关重试超时',
      objective: '排查 pay-gateway 超时并补回归单测',
      workspacePath: 'pay-gateway',
      idempotencyKey: 'idem-gw-1',
    }, { agent: { id: 'sess-assistant' }, callId: 'c-h1' })
    const h2 = await handoffTool.execute({
      title: '修复网关重试超时',
      objective: '排查 pay-gateway 超时并补回归单测',
      workspacePath: 'pay-gateway',
      idempotencyKey: 'idem-gw-1',
    }, { agent: { id: 'sess-assistant' }, callId: 'c-h2' })

    assert.equal(h1.ticketId, h2.ticketId)
    assert.equal(h2.replayed, true)
    assert.equal(host.createdSessions.length, 1)
    assert.equal(h1.status, 'working')
    assert.equal(h1.sessionId, 'sess-w-1')

    // 2. tools.when 动态可见性：dsh_assistant_worker_report 仅受管 Worker 会话可见
    const workerReportReg = host.registeredTools.get('dsh_assistant_worker_report')
    assert.equal(workerReportReg.opts.when({ agent: { id: 'sess-w-1' } }), true, '受管 Worker 应看到回流工具')
    assert.equal(workerReportReg.opts.when({ agent: { id: 'sess-assistant' } }), false, '专属小助理不应看到 Worker 回流工具')
    assert.equal(workerReportReg.opts.when({ agent: { id: 'sess-random-user' } }), false, '普通用户会话不应看到 Worker 回流工具')

    // 验证抗压缩 systemPrompt.context 仅对受管 Worker 渲染
    const ctxProvider = host.promptContexts.get('dsh-assistant-worker-ticket')
    assert.equal(typeof ctxProvider.text, 'function')
    assert.equal(ctxProvider.render, undefined)
    assert.ok(ctxProvider.text({ scope: { id: 'sess-w-1' } }).includes(h1.ticketId))
    assert.equal(ctxProvider.text({ scope: { id: 'sess-random-user' } }), '')

    // 3. Primary 路径：Worker 调用结构化回调进入 waiting_human（含硬限幅校验与宠物高优通知）
    const longHeadline = '超长结论'.repeat(40)
    const repWait = await workerReportReg.def.execute({
      kind: 'waiting_human',
      headline: longHeadline,
      decisionNeeded: {
        question: '重试策略选哪个？',
        options: ['指数退避+熔断', '固定3次'],
        recommended: '指数退避+熔断',
      },
    }, { agent: { id: 'sess-w-1' }, callId: 'w-rep-1' })
    assert.equal(repWait.status, 'waiting_human')
    await core.orchestrator.waitForTicketEffects(h1.ticketId)

    const detail1 = core.getTicketDetail(h1.ticketId)
    assert.equal(detail1.ticket.waitReason, 'decision')
    assert.ok(detail1.ticket.lastReport.headline.length <= 80, 'Report headline 必须硬限 ≤80 字')
    assert.equal(petNotices.length, 1, 'waiting_human 应触发轻量宠物通知')

    // 4. Router 工具查询 + 拍板回复（ticket_list & ticket_command decide）
    const listTool = host.registeredTools.get('dsh_assistant_ticket_list').def
    const listed = await listTool.execute({ status: 'triage' }, { agent: { id: 'sess-assistant' }, callId: 'c-list' })
    assert.equal(listed.counts.waiting_human, 1)
    assert.equal(listed.tickets[0].ticketId, h1.ticketId)

    const cmdTool = host.registeredTools.get('dsh_assistant_ticket_command').def
    const decided = await cmdTool.execute({
      ticketId: h1.ticketId,
      action: 'decide',
      selectedOption: '指数退避+熔断',
      message: '按推荐方案执行并跑完回归测试',
      operationId: 'op-dec-1',
    }, { agent: { id: 'sess-assistant' }, callId: 'c-dec' })
    assert.equal(decided.ticket.status, 'working')
    assert.equal(host.prompts.at(-1).mode, 'queue')

    // 5. 在途 steer 追补路由
    const steered = await cmdTool.execute({
      ticketId: h1.ticketId,
      action: 'followup',
      deliveryMode: 'steer',
      message: '顺便给熔断器补一个边界单测',
      operationId: 'op-steer-1',
    }, { agent: { id: 'sess-assistant' }, callId: 'c-steer' })
    assert.equal(steered.deliveryMode, 'steer')
    assert.equal(host.prompts.at(-1).mode, 'steer')

    // 6. Safety Net 1：DSH approval/asked 实时捕获 + 主人在原会话亲自回复（human_takeover）恢复 working
    host.bus.emit('session/event', { id: 'sess-w-1', header: { id: 'sess-w-1', origin: 'human' } }, {
      type: 'approval/asked',
      seq: 10,
      data: { id: 'ap-1', toolName: 'bash' },
    })
    assert.equal(core.getTicketDetail(h1.ticketId).ticket.status, 'waiting_human')
    assert.equal(core.getTicketDetail(h1.ticketId).ticket.waitReason, 'approval')

    host.bus.emit('session/event', { id: 'sess-w-1', header: { id: 'sess-w-1', origin: 'human' } }, {
      type: 'user/message',
      seq: 11,
      data: { content: [{ type: 'text', text: '我批准了，继续跑' }] },
    })
    assert.equal(core.getTicketDetail(h1.ticketId).ticket.status, 'working')

    // 7. Safety Net 2（方案 4A）：Worker 忘调回调工具直接 turn/end(completed) → 0-LLM 确定性兜底摘录
    host.sessionEvents.set('sess-w-1', [
      {
        type: 'assistant/message',
        seq: 12,
        data: { content: [{ type: 'text', text: '已完成网关指数退避重试与熔断器改造，修改 src/retry.js 与 test/retry.test.mjs，14 项单测全绿。' }] },
      },
      { type: 'turn/end', seq: 13, data: { reason: { kind: 'completed' } } },
    ])
    host.bus.emit('session/event', { id: 'sess-w-1', header: { id: 'sess-w-1', origin: 'human' } }, {
      type: 'turn/end',
      seq: 13,
      data: { reason: { kind: 'completed' } },
    })
    await new Promise((r) => setTimeout(r, 40))

    const afterFallback = core.getTicketDetail(h1.ticketId).ticket
    assert.equal(afterFallback.status, 'reviewable')
    assert.equal(afterFallback.lastReportSource, 'event_fallback')
    assert.ok(afterFallback.lastReport.headline.includes('已完成网关指数退避重试'))
    assert.ok(afterFallback.lastReport.deliverables.some((d) => d.ref === 'src/retry.js'))

    // 8. 验收闭环 + RSI 确定性真值同步
    const accepted = await cmdTool.execute({ ticketId: h1.ticketId, action: 'accept' }, { agent: { id: 'sess-assistant' }, callId: 'c-acc' })
    assert.equal(accepted.ticket.status, 'done')
    assert.equal(store.getRsiHandoff(h1.handoffId)?.status, 'completed')
    const wu = store.listRsiWorkUnits({ handoffId: h1.handoffId })[0]
    assert.equal(wu?.outcome, 'completed')
    assert.equal(wu?.effective, true)
    assert.equal(workerReportReg.opts.when({ agent: { id: 'sess-w-1' } }), false, '终态工单应自动收回 Worker 回流工具可见性')

    // 9. Outbox 崩溃重启恢复 + requestId 原生去重验证
    const tCrash = core.orchestrator.applyCommand({
      type: 'CREATE_TICKET',
      title: '崩溃恢复演练任务',
      objective: '验证重启后 Outbox 续跑且不双发',
      workspacePath: repoA,
      idempotencyKey: 'idem-crash-1',
    }).ticket
    // 模拟进程在 running 状态崩溃
    const effs = store.listOrchEffects({ ticketId: tCrash.ticketId })
    store.db.prepare(`UPDATE orch_effects SET status = 'running' WHERE effect_id = ?`).run(effs[0].effectId)
    await core.stop()
    disposeTools()
    store.close()

    // 新建 store + core 模拟 DSH 重启
    const store2 = createMemoryStore({ filePath: dbPath, logger: silentLogger, now: () => fakeNow })
    const core2 = createWorkbenchCore({
      ctx: host.ctx,
      store: store2,
      rsi: false,
      defaultAssistantWorkspace: assistantDir,
      worktreeBaseDir: join(dir, 'worktrees'),
      logger: silentLogger,
      now: () => fakeNow,
    })
    core2.start()
    await core2.orchestrator.waitForTicketEffects(tCrash.ticketId)
    const recovered = core2.getTicketDetail(tCrash.ticketId).ticket
    assert.equal(recovered.status, 'working', '重启后僵尸 Effect 应被自动恢复并完成派发')
    assert.ok(recovered.activeSessionId)

    // 确认对相同 requestId 重复投递不会在宿主侧产生重复消息
    const promptCountBefore = host.prompts.length
    const resend = await host.ctx.sessionController.prompt({
      sessionId: recovered.activeSessionId,
      requestId: `prompt:${tCrash.ticketId}:a1:initial`,
      mode: 'queue',
      content: [{ type: 'text', text: 'dup' }],
    })
    assert.equal(resend.deduplicated, true)
    assert.equal(host.prompts.length, promptCountBefore)

    // Phase 2 接缝默认 off：0 LLM / 0 写入
    const intakeRes = core2.orchestrator.evaluateIntakeSignal({ title: '潜在自动任务' })
    assert.equal(intakeRes.accepted, false)
    assert.equal(intakeRes.mode, 'off')

    await core2.stop()
    store2.close()
  } finally {
    try { await core.stop() } catch (err) { void err }
    try { store.close() } catch (err) { void err }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3: 分层 Watchdog（活跃长跑不误杀 / 8m 探针自愈漏事件 / 15m 确认卡死上浮 stalled 不强杀）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-wd-'))
  const repoA = join(dir, 'repo-a')
  mkdirSync(repoA, { recursive: true })
  let fakeNow = Date.parse('2026-11-24T04:00:00Z')
  const host = createFakeHost()
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now: () => fakeNow })
  const core = createWorkbenchCore({
    ctx: host.ctx,
    store,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
    now: () => fakeNow,
  })
  store.updateSettings({ workspacePaths: [repoA] })
  core.start()

  try {
    // 工单 A：持续活跃运行 50 分钟 → 仅打标 long_running，绝不误杀或上浮告警
    const tActive = (await core.orchestrator.createTicket({ title: '大仓全量编译', objective: '跑完长耗时构建', workspacePath: repoA, idempotencyKey: 'wd-a' })).ticket
    // 工单 B：静默 9 分钟，但底层会话已悄悄 idle（漏发 turn/end）→ 探针自动自愈为 reviewable
    const tHeal = (await core.orchestrator.createTicket({ title: '漏事件自愈任务', objective: '修小配置', workspacePath: repoA, writeIntent: 'readonly', idempotencyKey: 'wd-b' })).ticket
    // 工单 C：底层仍在 running 但静默 16 分钟无任何事件 → 升级 waiting_human(stalled)，不调用 cancel
    const tStall = (await core.orchestrator.createTicket({ title: '真静默卡死任务', objective: '跑挂起命令', workspacePath: repoA, writeIntent: 'readonly', idempotencyKey: 'wd-c' })).ticket

    host.sessionStates.set(tHeal.activeSessionId, { running: false })
    host.sessionEvents.set(tHeal.activeSessionId, [
      { type: 'assistant/message', seq: 5, data: { content: [{ type: 'text', text: '配置已更新并校验通过。' }] } },
    ])

    // 推进 50 分钟，同时给 tActive 持续发送心跳事件（最后一次距今仅 1 分钟）
    fakeNow += 49 * 60_000
    host.bus.emit('session/event', { id: tActive.activeSessionId, header: { id: tActive.activeSessionId } }, { type: 'tool/call', seq: 20, data: { name: 'bash', callId: 'c20' } })
    fakeNow += 1 * 60_000

    const summary = await core.orchestrator.runWatchdogTick(fakeNow)
    assert.equal(summary.longRunning, 1)
    assert.equal(summary.escalated, 1)

    const aAfter = core.getTicketDetail(tActive.ticketId).ticket
    const bAfter = core.getTicketDetail(tHeal.ticketId).ticket
    const cAfter = core.getTicketDetail(tStall.ticketId).ticket

    assert.equal(aAfter.status, 'working', '活跃长跑工单绝不能被 Watchdog 误杀或判卡死')
    assert.equal(aAfter.workingPhase, 'long_running')
    assert.equal(bAfter.status, 'reviewable', '漏 turn/end 的静默工单应被 L1 探针自愈为 reviewable')
    assert.equal(cAfter.status, 'waiting_human', '确认静默超阈值的工单应上浮 waiting_human')
    assert.equal(cAfter.waitReason, 'stalled')
    assert.equal(host.cancelledSessions.length, 0, 'Watchdog 上浮 stalled 绝不悄悄强杀破坏现场')
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M3 (决策 2A): 冲突感知可选 Git Worktree（跨仓0隔离 / 同仓只读0隔离 / 同仓并发写自动隔离 / 干净回收 / 脏改动保护）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-wt-'))
  const repoA = join(dir, 'repo-alpha')
  const repoB = join(dir, 'repo-beta')
  const wtBase = join(dir, 'managed-worktrees')
  initGitRepo(repoA)
  initGitRepo(repoB)

  const host = createFakeHost()
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const core = createWorkbenchCore({
    ctx: host.ctx,
    store,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    worktreeBaseDir: wtBase,
    logger: silentLogger,
  })
  store.updateSettings({ workspacePaths: [repoA, repoB] })
  core.start()

  try {
    // 1. 仓库 A 首条写工单 → shared（0 成本）
    const tA1 = (await core.orchestrator.createTicket({ title: 'A仓任务1', objective: '修改模块1', workspacePath: repoA, idempotencyKey: 'wt-a1' })).ticket
    assert.equal(tA1.isolationMode, 'shared')
    assert.equal(tA1.effectiveCwd, repoA)

    // 2. 仓库 B 并发写工单 → 跨仓天然隔离，仍为 shared（0 worktree）
    const tB1 = (await core.orchestrator.createTicket({ title: 'B仓任务1', objective: '修改模块B', workspacePath: repoB, idempotencyKey: 'wt-b1' })).ticket
    assert.equal(tB1.isolationMode, 'shared')
    assert.equal(tB1.effectiveCwd, repoB)

    // 3. 仓库 A 并发只读调研工单 → readonly 不建 worktree
    const tARead = (await core.orchestrator.createTicket({ title: 'A仓只读排查', objective: '只读分析日志', workspacePath: repoA, writeIntent: 'readonly', idempotencyKey: 'wt-ar' })).ticket
    assert.equal(tARead.isolationMode, 'shared')
    assert.equal(tARead.effectiveCwd, repoA)

    // 4. 仓库 A 第 2 条并发写工单 → 触发同仓写冲突，自动在受控目录建独立 worktree！
    const tA2 = (await core.orchestrator.createTicket({ title: 'A仓任务2-干净回收', objective: '并行改模块2', workspacePath: repoA, idempotencyKey: 'wt-a2' })).ticket
    assert.equal(tA2.isolationMode, 'worktree')
    assert.ok(tA2.effectiveCwd.startsWith(wtBase), 'worktree 必须落在受控目录而非业务仓内部')
    assert.equal(existsSync(tA2.effectiveCwd), true)
    assert.ok(tA2.worktreeBranch?.startsWith('dsh/'))

    // 验收干净 worktree → 自动清理目录
    await core.executeTicketCommand(tA2.ticketId, { action: 'accept' })
    const tA2Done = core.getTicketDetail(tA2.ticketId).ticket
    assert.equal(tA2Done.worktreeStatus, 'cleaned')
    assert.equal(existsSync(tA2.effectiveCwd), false, '干净 worktree 关闭后应自动回收')

    // 5. 仓库 A 第 3 条并发写工单（产生未提交代码改动）→ 关闭时绝不删代码，保留 kept_dirty！
    const tA3 = (await core.orchestrator.createTicket({ title: 'A仓任务3-脏保护', objective: '并行改模块3', workspacePath: repoA, idempotencyKey: 'wt-a3' })).ticket
    assert.equal(tA3.isolationMode, 'worktree')
    const dirtyFile = join(tA3.effectiveCwd, 'unsaved-work.txt')
    writeFileSync(dirtyFile, 'important work\n', 'utf8')

    await core.executeTicketCommand(tA3.ticketId, { action: 'cancel' })
    const tA3Cancelled = core.getTicketDetail(tA3.ticketId).ticket
    assert.equal(tA3Cancelled.worktreeStatus, 'kept_dirty')
    assert.equal(existsSync(dirtyFile), true, '存在未提交改动时绝不能强制删除 worktree')
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('M2/M3: sanitizeWorkerReport 严格遵守注意力预算硬限幅 + 批量分诊与 RSI 返工真值口径', async () => {
  const rep = sanitizeWorkerReport({
    kind: 'reviewable',
    headline: 'A'.repeat(200),
    deliverables: Array.from({ length: 15 }, (_, i) => ({ kind: 'file', ref: `src/f${i}.js`, summary: '更新' })),
    decisionNeeded: { question: 'Q', options: ['1', '2', '3', '4', '5', '6'] },
  })
  assert.ok(rep.headline.length <= 80)
  assert.equal(rep.deliverables.length, 8)
  assert.equal(rep.decisionNeeded.options.length, 4)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-batch-'))
  const repoA = join(dir, 'repo-a')
  mkdirSync(repoA, { recursive: true })
  const host = createFakeHost()
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const core = createWorkbenchCore({ ctx: host.ctx, store, defaultAssistantWorkspace: join(dir, '.assistant'), logger: silentLogger })
  store.updateSettings({ workspacePaths: [repoA] })
  core.start()

  try {
    const t1 = (await core.orchestrator.createTicket({ title: '批量任务1', objective: '目标1', workspacePath: repoA, writeIntent: 'readonly', idempotencyKey: 'b1' })).ticket
    const t2 = (await core.orchestrator.createTicket({ title: '批量任务2-返工', objective: '目标2', workspacePath: repoA, writeIntent: 'readonly', idempotencyKey: 'b2' })).ticket
    core.submitWorkerReport({ kind: 'reviewable', headline: '任务1完成' }, t1.activeSessionId, 'c-b1')
    core.submitWorkerReport({ kind: 'reviewable', headline: '任务2初版完成' }, t2.activeSessionId, 'c-b2')

    // 对 t2 标记方向返工追补后再次验收 → RSI 应判定 reworked / effective=false
    await core.executeTicketCommand(t2.ticketId, { action: 'followup', message: '方向不对，重写', isRework: true })
    core.submitWorkerReport({ kind: 'reviewable', headline: '任务2重写完成' }, t2.activeSessionId, 'c-b2-r2')

    const batchRes = await core.executeBatchTickets({ action: 'accept', ticketIds: [t1.ticketId, t2.ticketId] })
    assert.equal(batchRes.succeeded, 2)
    assert.equal(store.getRsiHandoff(t1.handoffId)?.status, 'completed')
    assert.equal(store.getRsiHandoff(t2.handoffId)?.status, 'reworked')

    // 调用 RSI evaluateRecentHandoffs 应直接命中工单真值，不回退猜想
    const evaluated = await core.rsi.evaluateRecentHandoffs()
    assert.ok(evaluated.some((h) => h.handoffId === t1.handoffId && h.status === 'completed'))
    assert.ok(evaluated.some((h) => h.handoffId === t2.handoffId && h.status === 'reworked'))
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
