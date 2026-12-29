/**
 * test/workbench-daily-todo.test.mjs —— 「今日 Todo」双速引擎全链路验收测试。
 *
 * 覆盖：
 *  - T1: Schema v8 -> v9 无损原地迁移（保留 L1/L2/L3/RSI/Orch 数据，自动备份 .v8.bak，创建 4 张 daily_todo_* 表 + append-only 触发器）
 *  - T2: 确定性前置同步（0 LLM：例行模板每日幂等实例化且删除当日实例不复活、未完成手动任务跨日滚存、到期暂缓项唤醒、今日已解决 L2 事项自动归入已完成）
 *  - T3: 慢回路每小时重排 + 0-LLM 指纹复用 + 静默时段跳过 + 「快优先于慢」铁律（绝不覆盖 userLocked / 手动 / 例行 / done / deleted / snoozed / in_progress / 更新鲜回调项）+ 证据/事项白名单 + 严禁直写 L2 mem_*
 *  - T4: 快回路三通道实时回调（0 LLM）：
 *        通道 1 受管工单（状态跃迁 + TODO_WRITE 进度 + 验收归入已完成 + 取消隐藏）
 *        通道 2 手开活跃 DSH 会话（白名单工作区实时阶段/进度/审批阻塞 + 严格跳过工单会话/subagent/小助理会话/分析会话/白名单外会话）
 *        通道 3 开放 Webhook & 工具回调（todoId / callbackKey / externalRef 路由 + autoCreate + eventKey 幂等去重 + done 自动入已完成）
 *  - T5: HTTP 端点完整闭环 + 小助理工具（dsh_assistant_daily_todo / dsh_assistant_todo_callback）+ promote-ticket 无缝升级 + todo 引用解析
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { HIDDEN_ROUTINE_DIR_NAME } from '../src/workbench-path-utils.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function makeTmpDir(prefix = 'dsh-daily-todo-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeFakeBusCtx({ workspaces = [], onCreateSession = null } = {}) {
  const listeners = new Map()
  let sidSeq = 0
  return {
    sessionController: {
      async create(opts) {
        sidSeq += 1
        const sessionId = `sess-w-${sidSeq}`
        onCreateSession?.({ sessionId, ...opts })
        return { sessionId, cwd: opts?.cwd ?? workspaces[0] ?? '' }
      },
      async rename() {},
      async prompt() { return { accepted: true } },
      async cancel() { return { accepted: true } },
      async state() { return { running: true } },
    },
    sessionQuery: {
      async listSessions() { return [] },
      async readSession() { return { events: [] } },
      async readTitle(sid) { return { title: `会话标题 ${sid}` } },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
    },
    get(name) { return this[name] },
  }
}

test('T1: Schema v8/v9 -> v10 无损原地迁移保留历史数据，平滑升级双主体字段并创建 daily_routine_runs 与不可篡改回调日志', () => {
  const dir = makeTmpDir('dsh-todo-mig-')
  const dbPath = join(dir, 'wb.sqlite')
  try {
    // 1) 构造真实 Schema v9 库（含旧版 daily_todo_templates、daily_todos、daily_todo_callbacks 与 L1/Orch 历史数据）
    const seed = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    seed.appendEpisodicEvents({
      source: { id: 'session:v8', kind: 'session', title: 'V8 历史会话', version: 1 },
      events: [{ eventId: 'ev:v8:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: 'v8 历史数据必须完整保留。' }],
    })
    const mnd = seed.saveOrchMandate({ origin: 'explicit', allowedWorkspaces: ['/tmp/repo'] })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS daily_routine_runs;
      DROP TABLE IF EXISTS daily_todo_runs;
      DROP TABLE IF EXISTS daily_todo_callbacks;
      DROP TABLE IF EXISTS daily_todos;
      DROP TABLE IF EXISTS daily_todo_templates;

      CREATE TABLE daily_todo_templates (
        template_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
        domain_id TEXT REFERENCES mem_domains(domain_id) ON DELETE SET NULL,
        matter_id TEXT REFERENCES mem_matters(matter_id) ON DELETE SET NULL,
        workspace_path TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE daily_todos (
        todo_id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        bucket TEXT NOT NULL DEFAULT 'daily' CHECK (bucket IN ('daily', 'in_progress', 'done')),
        origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'recurring', 'auto_hourly', 'ticket', 'session', 'external')),
        template_id TEXT REFERENCES daily_todo_templates(template_id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'waiting', 'reviewable', 'blocked', 'failed', 'done', 'snoozed', 'cancelled')),
        phase_text TEXT,
        progress_percent INTEGER,
        todo_progress_json TEXT,
        needs_attention INTEGER NOT NULL DEFAULT 0,
        wait_reason TEXT,
        matter_id TEXT REFERENCES mem_matters(matter_id) ON DELETE SET NULL,
        domain_id TEXT REFERENCES mem_domains(domain_id) ON DELETE SET NULL,
        ticket_id TEXT REFERENCES orch_tickets(ticket_id) ON DELETE SET NULL,
        session_id TEXT,
        workspace_path TEXT,
        callback_key TEXT,
        external_ref TEXT,
        source_ref TEXT,
        evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        pinned INTEGER NOT NULL DEFAULT 0,
        snooze_until TEXT,
        user_locked INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        last_callback_at TEXT,
        last_synthesized_at TEXT,
        completed_at TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_daily_todos_day_template ON daily_todos(day, template_id) WHERE template_id IS NOT NULL;
      CREATE TABLE daily_todo_callbacks (
        callback_id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT UNIQUE,
        todo_id TEXT NOT NULL REFERENCES daily_todos(todo_id),
        channel TEXT NOT NULL CHECK (channel IN ('ticket', 'session', 'webhook', 'tool', 'system')),
        actor TEXT NOT NULL DEFAULT 'external',
        status TEXT,
        phase_text TEXT,
        progress_percent INTEGER,
        todo_progress_json TEXT,
        summary TEXT,
        needs_attention INTEGER,
        wait_reason TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      INSERT INTO daily_todo_templates(template_id, title, notes, priority, enabled, sort_order, created_at, updated_at)
      VALUES ('tpl_legacy_v9', '旧版每日例行', 'v9 历史例行模板', 2, 1, 0, '2026-11-25T08:00:00.000Z', '2026-11-25T08:00:00.000Z');
      INSERT INTO daily_todos(todo_id, day, bucket, origin, template_id, title, summary, priority, status, created_at, updated_at)
      VALUES ('td_legacy_v9', '2026-11-25', 'daily', 'recurring', 'tpl_legacy_v9', '旧版每日例行', '保留记录', 2, 'open', '2026-11-25T08:00:00.000Z', '2026-11-25T08:00:00.000Z');
      INSERT INTO daily_todo_callbacks(event_key, todo_id, channel, actor, status, phase_text, created_at)
      VALUES ('evt_legacy_v9', 'td_legacy_v9', 'system', 'legacy', 'open', '旧日志', '2026-11-25T08:00:00.000Z');

      PRAGMA user_version = 9;
      PRAGMA foreign_keys = ON;
    `)
    raw.close()

    const store = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(WORKBENCH_SCHEMA_VERSION, 14)
      assert.equal(existsSync(`${dbPath}.v9.bak`), true, '升级前应自动备份 .v9.bak')
      assert.equal(store.getEvent('ev:v8:1')?.content, 'v8 历史数据必须完整保留。')
      assert.equal(store.getOrchMandate(mnd.mandateId)?.origin, 'explicit')

      // 旧模板无损兼容为 owner='user', generationMode='static'
      const legacyTpl = store.getDailyTodoTemplate('tpl_legacy_v9')
      assert.ok(legacyTpl)
      assert.equal(legacyTpl.owner, 'user')
      assert.equal(legacyTpl.generationMode, 'static')
      assert.equal(legacyTpl.scheduleTime, '09:00')
      assert.equal(legacyTpl.notifyPolicy, 'always')
      assert.deepEqual(legacyTpl.seenKeys, [])

      // 旧 todo 与旧 callback 100% 完整保留
      assert.equal(store.getDailyTodo('td_legacy_v9')?.title, '旧版每日例行')
      assert.equal(store.getDailyTodoCallbackByEventKey('evt_legacy_v9')?.phaseText, '旧日志')

      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'daily_todo%' OR name = 'daily_routine_runs')")
        .all()
        .map((r) => r.name)
        .sort()
      assert.deepEqual(tables, [
        'daily_routine_runs',
        'daily_todo_callbacks',
        'daily_todo_drilldown_cache',
        'daily_todo_runs',
        'daily_todo_templates',
        'daily_todos',
      ])

      // v10 允许同一动态计划模板同一天写入多条 plan_generated 项目，并支持 assistant_routine 与 runId
      const planTpl = store.createDailyTodoTemplate({
        owner: 'user',
        generationMode: 'plan_generated',
        title: '体能训练计划',
        planSpec: { goal: '8周体能提升', cycleDays: 56 },
      })
      const run = store.insertDailyRoutineRun({ templateId: planTpl.templateId, owner: 'user', day: '2026-11-26', status: 'completed', headline: 'Day 1' })
      const p1 = store.createDailyTodo({ day: '2026-11-26', origin: 'plan_generated', templateId: planTpl.templateId, runId: run.runId, title: '热身与快走 30 分钟' })
      const p2 = store.createDailyTodo({ day: '2026-11-26', origin: 'plan_generated', templateId: planTpl.templateId, runId: run.runId, title: '核心平板支撑 3 组' })
      assert.equal(p1.origin, 'plan_generated')
      assert.equal(p2.runId, run.runId)

      const td = store.createDailyTodo({ day: '2026-11-26', title: '测试不可变回调日志', bucket: 'in_progress', origin: 'assistant_routine' })
      const { callback } = store.appendDailyTodoCallback({
        eventKey: 'evt-immutable-1',
        todoId: td.todoId,
        channel: 'webhook',
        status: 'in_progress',
        phaseText: '构建中',
      })
      assert.throws(() => {
        store.db.prepare('UPDATE daily_todo_callbacks SET phase_text = ? WHERE callback_id = ?').run('篡改', callback.callbackId)
      }, /append-only/)
      assert.throws(() => {
        store.db.prepare('DELETE FROM daily_todo_callbacks WHERE callback_id = ?').run(callback.callbackId)
      }, /append-only/)
    } finally {
      store.close()
    }

    // 再次打开 v10 库必须完全幂等
    const reopen = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(reopen.getDailyTodoTemplate('tpl_legacy_v9')?.owner, 'user')
    } finally {
      reopen.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T2: 确定性前置同步（0 LLM）：例行模板幂等实例化与删除不复活、手动任务跨日滚存、到期暂缓唤醒与已解决事项归档', async () => {
  const dir = makeTmpDir('dsh-todo-sync-')
  let fakeNowMs = Date.parse('2026-11-25T10:00:00+08:00')
  const now = () => fakeNowMs
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })
  const core = createWorkbenchCore({
    store,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
    now,
  })

  try {
    // 1) 创建例行模板与昨日手动任务（1 条未完成 + 1 条已完成 + 1 条未来暂缓）
    const tpl = core.createDailyTodoTemplate({ title: '检查线上告警与值班工单', notes: '每日早 9 点核对', priority: 2 })
    assert.equal(tpl.template.enabled, true)

    const openManual = core.createDailyTodo({ title: '确认 Q4 预算审批表', priority: 2 }).todo
    const doneManual = core.createDailyTodo({ title: '昨日已完成的会议纪要整理', priority: 1 }).todo
    core.updateDailyTodo(doneManual.todoId, { status: 'done', bucket: 'done' })
    const snoozedManual = core.createDailyTodo({ title: '跟进供应商合同条款', priority: 1 }).todo
    core.updateDailyTodo(snoozedManual.todoId, { snoozeUntil: '2026-11-26T08:00:00+08:00' })

    // 确认昨日例行实例存在
    const day1 = core.snapshot().dailyTodo
    assert.equal(day1.day, '2026-11-25')
    assert.equal(day1.daily.some((t) => t.templateId === tpl.template.templateId), true)

    // 2) 时间推进到次日 09:30（2026-11-26）
    fakeNowMs = Date.parse('2026-11-26T09:30:00+08:00')

    // 同时在今日解决一条 L2 事项
    store.appendEpisodicEvents({
      source: { id: 'session:m', kind: 'session', title: '测试会话', version: 1 },
      events: [{ eventId: 'ev:res:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '灰度发布已顺利收官。' }],
    })
    store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        matters: [{
          ref: 'm1',
          identityAttrs: { topic: '支付灰度收官' },
          title: '支付灰度发布收官',
          summary: '全量放量无异常，已闭环',
          lifecycleStatus: 'resolved',
          evidence: [{ eventId: 'ev:res:1', quote: '灰度发布已顺利收官。' }],
        }],
      },
    })

    const day2 = core.snapshot().dailyTodo
    assert.equal(day2.day, '2026-11-26')

    // 例行模板次日自动生成新实例
    const day2TplInst = day2.daily.find((t) => t.templateId === tpl.template.templateId)
    assert.ok(day2TplInst, '次日应自动实例化启用的例行模板')
    assert.equal(day2TplInst.origin, 'recurring')

    // 昨日未完成手动任务跨日滚存到今天且带 carriedOver 标记
    const carried = day2.daily.find((t) => t.todoId === openManual.todoId)
    assert.ok(carried, '未完成手动任务应自动滚存至次日')
    assert.equal(carried.day, '2026-11-26')
    assert.equal(carried.metadata?.carriedOver, true)

    // 昨日已完成的手动任务不应混入今天的已完成或每日任务
    assert.equal(day2.daily.some((t) => t.todoId === doneManual.todoId), false)
    assert.equal(day2.done.some((t) => t.todoId === doneManual.todoId), false)

    // 昨日暂缓到今日 08:00 的任务在 09:30 已自动唤醒为 open
    const woke = day2.daily.find((t) => t.todoId === snoozedManual.todoId)
    assert.ok(woke, '到期暂缓任务应随跨日同步唤醒')
    assert.equal(woke.status, 'open')
    assert.equal(woke.snoozeUntil, null)

    // 今日已解决的 L2 事项自动归入「今天已完成的工作」
    assert.equal(day2.done.some((t) => t.title === '支付灰度发布收官' && t.metadata?.resolvedMatter), true)

    // 删除当日例行实例后，再次确定性同步绝不复活
    core.deleteDailyTodo(day2TplInst.todoId)
    core.dailyTodo.syncDeterministic({ day: '2026-11-26', reason: 'recheck' })
    const afterDel = core.snapshot().dailyTodo
    assert.equal(afterDel.daily.some((t) => t.templateId === tpl.template.templateId), false, '删除当日例行实例后绝不可重复复活')
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T3: 慢回路每小时重排 + 0-LLM 指纹复用 + 静默时段 + 「快优先于慢」保护 + 白名单校验与零污染 L2', async () => {
  const dir = makeTmpDir('dsh-todo-slow-')
  let fakeNowMs = Date.parse('2026-11-26T10:05:00+08:00')
  const now = () => fakeNowMs
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })

  let llmCalls = 0
  let modelPayload = null
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now,
    transport: async ({ role }) => {
      assert.equal(role, 'daily_todo_plan')
      llmCalls += 1
      return {
        text: JSON.stringify(modelPayload),
        usage: { inputTokens: 320, outputTokens: 140, cacheReadTokens: 100 },
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }
    },
  })

  const core = createWorkbenchCore({
    store,
    telemetry,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
    now,
  })

  try {
    store.updateSettings({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      dailyTodo: { enabled: true, intervalMinutes: 60, quietHoursStart: 23, quietHoursEnd: 7 },
    })

    // 灌入一条真实 L2 活跃事情
    store.appendEpisodicEvents({
      source: { id: 'session:biz', kind: 'session', title: '评审会', version: 1 },
      events: [{ eventId: 'ev:real:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '周五前敲定支付灰度切流方案。' }],
    })
    store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        matters: [{
          ref: 'm1',
          identityAttrs: { topic: '支付灰度切流' },
          title: '支付灰度切流方案',
          summary: '需确认灰度放量比例与回滚预案',
          lifecycleStatus: 'active',
          evidence: [{ eventId: 'ev:real:1', quote: '周五前敲定支付灰度切流方案。' }],
        }],
      },
    })
    const realMatter = store.listMatters()[0]
    const matterVersionBefore = realMatter.version

    // 手动项 + 正在推进项（必须被慢回路绝对保护）
    const manualTodo = core.createDailyTodo({ title: '给设计团队发排期反馈', priority: 2 }).todo
    const extProgress = core.receiveDailyTodoCallback({
      externalRef: 'ci:deploy-42',
      autoCreate: true,
      title: '预发集群部署流水线',
      status: 'in_progress',
      phase: '执行冒烟测试',
      progressPercent: 70,
    }).todo

    // 构造模型输出：包含合法事项、伪造 matterId/evidenceId、以及企图篡改手动项与推进项的恶意/陈旧建议
    modelPayload = {
      dailyTasks: [
        {
          matterId: realMatter.matterId,
          title: '敲定支付灰度放量比例',
          summary: '核对回滚预案并在周五前拍板',
          priority: 3,
          needsAttention: true,
          evidenceIds: ['ev:real:1', 'ev:fake:999'],
        },
        {
          matterId: 'mat:fabricated_id',
          title: '补充压测报告复核',
          summary: '确认峰值 QPS 达标',
          priority: 2,
          needsAttention: false,
          evidenceIds: ['ev:fabricated_ev'],
        },
        {
          todoId: manualTodo.todoId,
          title: '被慢回路企图改写的手动任务',
          summary: '绝不应生效',
          priority: 0,
        },
        {
          todoId: extProgress.todoId,
          title: '被慢回路企图回退的推进项',
          summary: '绝不应生效',
          priority: 0,
        },
      ],
      dropTodoIds: [manualTodo.todoId, extProgress.todoId],
    }

    // 1) 首次每小时重排：调用 1 次 LLM
    const r1 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(r1.ok, true)
    assert.equal(r1.modelCalled, true)
    assert.equal(llmCalls, 1)

    const snap1 = core.snapshot().dailyTodo
    const aiReal = snap1.daily.find((t) => t.title === '敲定支付灰度放量比例')
    assert.ok(aiReal, '合法自动提炼项应落库')
    assert.equal(aiReal.matterId, realMatter.matterId)
    assert.deepEqual(aiReal.evidenceIds, ['ev:real:1'], '白名单外伪造 evidenceId 必须被剥离')

    const aiFake = snap1.daily.find((t) => t.title === '补充压测报告复核')
    assert.ok(aiFake)
    assert.equal(aiFake.matterId, null, '白名单外伪造 matterId 必须置空')
    assert.deepEqual(aiFake.evidenceIds, [])

    // 快优先于慢：手动任务与推进项纹丝不动，且未被 drop
    const checkManual = store.getDailyTodo(manualTodo.todoId)
    assert.equal(checkManual.title, '给设计团队发排期反馈')
    assert.equal(checkManual.deleted, false)
    const checkExt = store.getDailyTodo(extProgress.todoId)
    assert.equal(checkExt.title, '预发集群部署流水线')
    assert.equal(checkExt.bucket, 'in_progress')
    assert.equal(checkExt.progressPercent, 70)
    assert.equal(checkExt.deleted, false)

    // 严禁直写 L2 mem_matters
    assert.equal(store.getMatter(realMatter.matterId).version, matterVersionBefore, '今日待办慢回路绝不得旁路污染 L2 mem_matters')

    // 2) 同小时内再次调度：跳过
    const skipSameHour = await core.dailyTodo.checkHourlySchedule(fakeNowMs + 5 * 60_000)
    assert.equal(skipSameHour.skipped, true)
    assert.equal(skipSameHour.reason, 'already_ran_this_hour')
    assert.equal(llmCalls, 1)

    // 3) 推进到下一个整点（11:05），输入无变化 → 0-LLM 指纹复用
    fakeNowMs = Date.parse('2026-11-26T11:05:00+08:00')
    const r2 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(r2.ok, true)
    assert.equal(r2.reused, true)
    assert.equal(r2.modelCalled, false, '输入指纹未变化必须 0-LLM 复用')
    assert.equal(llmCalls, 1)

    // 4) 用户编辑了 AI 项使其 userLocked=1，随后强制重排企图改写它 → 仍受保护
    core.updateDailyTodo(aiReal.todoId, { title: '主人手动改定的标题' })
    assert.equal(store.getDailyTodo(aiReal.todoId).userLocked, true)
    modelPayload = {
      dailyTasks: [{ todoId: aiReal.todoId, title: '模型企图覆写已锁定项', summary: '覆写', priority: 1 }],
      dropTodoIds: [aiReal.todoId],
    }
    const r3 = await core.refreshDailyTodos({ force: true })
    assert.equal(r3.ok, true)
    assert.equal(llmCalls, 2)
    assert.equal(store.getDailyTodo(aiReal.todoId).title, '主人手动改定的标题', 'userLocked=1 绝不可被慢回路覆盖或删除')
    assert.equal(store.getDailyTodo(aiReal.todoId).deleted, false)

    // 5) 静默时段（23:30）定时巡检跳过（但手动强制刷新不受限）
    fakeNowMs = Date.parse('2026-11-26T23:30:00+08:00')
    const quietRes = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(quietRes.skipped, true)
    assert.equal(quietRes.reason, 'quiet_hours')
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T4: 快回路三通道实时回调（受管工单 + 全目录活跃会话解耦记忆白名单 + 开放 Webhook/工具幂等回调）', async () => {
  const dir = makeTmpDir('dsh-todo-fast-')
  const bizDir = join(dir, 'pay-repo')
  const outsideDir = join(dir, 'external-service')
  const assistantDir = join(dir, '.assistant-workspace')
  const analysisDir = join(dir, '.analysis-workspace')
  const routineDir = join(dir, HIDDEN_ROUTINE_DIR_NAME)
  for (const p of [bizDir, outsideDir, assistantDir, analysisDir, routineDir]) mkdirSync(p, { recursive: true })

  const ctx = makeFakeBusCtx({ workspaces: [bizDir] })
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const capture = createCapture({
    ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    logger: silentLogger,
  })
  const core = createWorkbenchCore({
    ctx,
    store,
    capture,
    rsi: false,
    defaultAssistantWorkspace: assistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    logger: silentLogger,
  })

  try {
    store.updateSettings({
      sessionEnabled: true,
      workspacePaths: [bizDir],
      dailyTodo: { trackActiveSessions: true },
    })
    store.setBinding({ sessionId: 'sess-assistant-1', title: '小助理', cwd: assistantDir }, 0)
    core.start()

    // ── 通道 1：受管工单实时投影 ──
    const tkRes = await core.createTicket({
      title: '修复网关超时重试',
      objective: '添加指数退避与单测',
      workspacePath: bizDir,
      writeIntent: 'readonly',
      idempotencyKey: 'tk-ch1-1',
    })
    const tk = tkRes.ticket
    let snap = core.snapshot().dailyTodo
    const tkTodo1 = snap.inProgress.find((t) => t.ticketId === tk.ticketId)
    assert.ok(tkTodo1, '创建受管工单后必须毫秒级投影到「正在推进的工作」')
    assert.equal(tkTodo1.origin, 'ticket')
    assert.equal(tkTodo1.status, 'in_progress')

    // 模拟受管工单回合内 TODO_WRITE 进度推进 → 同步 progressPercent
    ctx.emit('session/event', { id: tk.activeSessionId, cwd: bizDir }, {
      seq: 2,
      type: 'todo/write',
      data: {
        todos: [
          { content: '排查超时根因', status: 'completed' },
          { content: '编写退避单测', status: 'in_progress' },
        ],
      },
    })
    snap = core.snapshot().dailyTodo
    const tkTodoProg = snap.inProgress.find((t) => t.ticketId === tk.ticketId)
    assert.equal(tkTodoProg.progressPercent, 50)
    assert.match(tkTodoProg.phaseText || '', /1\/2/)

    // Worker 提交 reviewable → 不再滞留中间推进区「需你处理」，直接自动下沉至下方「今天已完成的工作」
    core.submitWorkerReport({
      kind: 'reviewable',
      headline: '修复完毕，单测 12/12 全绿',
      verification: { status: 'passed', command: 'npm test', summary: '12 passed' },
    }, tk.activeSessionId, 'rep-ch1-1')
    snap = core.snapshot().dailyTodo
    assert.equal(snap.inProgress.some((t) => t.ticketId === tk.ticketId), false, '已交付 reviewable 工单不得留在中间「正在推进的工作」')
    assert.equal(snap.counts.inProgressTriage, 0, 'reviewable 工单不得计入 inProgressTriage')
    assert.equal(snap.counts.inProgressReviewable, 0)
    const tkReviewDone = snap.done.find((t) => t.ticketId === tk.ticketId)
    assert.ok(tkReviewDone, '已交付 reviewable 工单必须自动落入下方「今天已完成的工作」')
    assert.equal(tkReviewDone.bucket, 'done')
    assert.equal(tkReviewDone.status, 'done')
    assert.equal(tkReviewDone.needsAttention, false)
    assert.equal(tkReviewDone.isTriage, false)
    assert.equal(tkReviewDone.progressPercent, 100)
    assert.equal(tkReviewDone.phaseText, '已完成')
    assert.ok(tkReviewDone.completedAt, '已交付工单落入已完成区必须补齐 completedAt')
    assert.equal(tkReviewDone.metadata?.ticketStatus, 'reviewable')

    // 验收闭环 → 同样保留在「今天已完成的工作」并更新阶段文案
    await core.executeTicketCommand(tk.ticketId, { action: 'accept', operationId: 'op-acc-1' })
    snap = core.snapshot().dailyTodo
    assert.equal(snap.inProgress.some((t) => t.ticketId === tk.ticketId), false)
    const tkAcceptedDone = snap.done.find((t) => t.ticketId === tk.ticketId)
    assert.ok(tkAcceptedDone, '工单验收闭环后必须留在「今天已完成的工作」')
    assert.equal(tkAcceptedDone.phaseText, '已验收闭环')
    assert.equal(tkAcceptedDone.metadata?.ticketStatus, 'done')

    // ── 通道 2：活跃 DSH 会话实时追踪（与 L1/L2 记忆白名单 workspacePaths 解耦，仅硬排除内部/重复会话） ──
    // (a) 记忆白名单内的活跃手开会话
    const manualSess = { id: 'sess-manual-biz-1', cwd: bizDir, title: '重构缓存失效逻辑' }
    ctx.emit('session/event', manualSess, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', manualSess, {
      seq: 2,
      type: 'todo/write',
      data: {
        todos: [
          { content: '定位脏缓存键', status: 'completed' },
          { content: '更新失效逻辑', status: 'completed' },
          { content: '跑回归验证', status: 'in_progress' },
        ],
      },
    })
    snap = core.snapshot().dailyTodo
    const sessTodo = snap.inProgress.find((t) => t.sessionId === 'sess-manual-biz-1')
    assert.ok(sessTodo, '活跃工作会话必须秒级出现在推进区')
    assert.equal(sessTodo.origin, 'session')
    assert.equal(sessTodo.progressPercent, 67)
    assert.equal(sessTodo.workspaceName, 'pay-repo')

    // 审批阻塞事件 → 立刻标为 waiting + needsAttention + isTriage
    ctx.emit('session/event', manualSess, { seq: 3, type: 'approval/asked', data: { toolName: 'bash' } })
    snap = core.snapshot().dailyTodo
    const sessWait = snap.inProgress.find((t) => t.sessionId === 'sess-manual-biz-1')
    assert.equal(sessWait.status, 'waiting')
    assert.equal(sessWait.needsAttention, true)
    assert.equal(sessWait.isTriage, true)
    assert.equal(sessWait.waitReason, 'approval')

    // 审批通过 + 本轮正常完成（TURN_END: completed）→ 自动下沉至下方「今天已完成的工作」，无需用户点完成
    ctx.emit('session/event', manualSess, { seq: 4, type: 'approval/decided', data: { decision: 'allow' } })
    ctx.emit('session/event', manualSess, { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } })
    snap = core.snapshot().dailyTodo
    assert.equal(snap.inProgress.some((t) => t.sessionId === 'sess-manual-biz-1'), false, '回合正常完成后不得滞留中间推进区')
    const sessDone = snap.done.find((t) => t.sessionId === 'sess-manual-biz-1')
    assert.ok(sessDone, '回合正常完成后必须自动落入下方「今天已完成的工作」')
    assert.equal(sessDone.bucket, 'done')
    assert.equal(sessDone.status, 'done')
    assert.equal(sessDone.needsAttention, false)
    assert.equal(sessDone.isTriage, false)
    assert.equal(sessDone.progressPercent, 100)
    assert.equal(sessDone.phaseText, '本轮已完成')
    assert.ok(sessDone.completedAt)

    // 同一会话后续发起新一轮（user/message 或 turn/start）→ 自动重新浮回中间推进区
    ctx.emit('session/event', manualSess, { seq: 6, type: 'user/message', data: { text: '继续补边界用例' } })
    snap = core.snapshot().dailyTodo
    const sessReopened = snap.inProgress.find((t) => t.sessionId === 'sess-manual-biz-1')
    assert.ok(sessReopened, '已完成会话收到新消息后必须自动重新浮回中间推进区')
    assert.equal(sessReopened.bucket, 'in_progress')
    assert.equal(sessReopened.status, 'in_progress')
    assert.equal(sessReopened.completedAt, null)
    assert.equal(snap.done.some((t) => t.sessionId === 'sess-manual-biz-1'), false)

    // 仅 blocked / failed / max_tokens 留在中间「需你处理」
    const blockedSess = { id: 'sess-blocked-1', cwd: bizDir, title: '阻塞待确认会话' }
    ctx.emit('session/event', blockedSess, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', blockedSess, { seq: 2, type: 'turn/end', data: { reason: { kind: 'blocked' } } })
    snap = core.snapshot().dailyTodo
    const blockedRow = snap.inProgress.find((t) => t.sessionId === 'sess-blocked-1')
    assert.ok(blockedRow && blockedRow.status === 'waiting' && blockedRow.isTriage === true)
    // 清理该临时会话到 done 以免影响下方白名单断言
    ctx.emit('session/event', blockedSess, { seq: 3, type: 'turn/start', data: {} })
    ctx.emit('session/event', blockedSess, { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } })

    // (b) 非记忆白名单目录（如 external-service）的真实活跃会话：
    //     - capture 必须仍按 workspacePaths 拦截（不污染 L1/L2 长期记忆）；
    //     - 但推进区必须正常秒级追踪，确保在跑数量与宠物完全一致！
    assert.equal(capture.isSessionEligibleForCapture({ id: 'sess-outside-1', cwd: outsideDir }).reason, 'outside_workspace')
    const outsideSess = { id: 'sess-outside-1', cwd: outsideDir, title: '核心服务联调' }
    ctx.emit('session/event', outsideSess, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', outsideSess, { seq: 2, type: 'tool/call', data: { name: 'edit_file', callId: 'td-e1' } })
    snap = core.snapshot().dailyTodo
    const outsideTodo = snap.inProgress.find((t) => t.sessionId === 'sess-outside-1')
    assert.ok(outsideTodo, '非 workspacePaths 目录的真实活跃会话必须进入正在推进区，不可被记忆白名单误拦')
    assert.equal(outsideTodo.origin, 'session')
    assert.equal(outsideTodo.workspaceName, 'external-service')

    // (c) 硬排除校验：subagent / 专属小助理会话 & .assistant-workspace / 后台分析会话 & .analysis-workspace / 助理代办会话 & .routine-workspace / 已绑工单会话均不得进入通道 2
    const activeTk = (await core.createTicket({
      title: '测试通道 1 独占工单',
      objective: '防止通道 2 重复投影已绑工单会话',
      workspacePath: bizDir,
      writeIntent: 'readonly',
      idempotencyKey: 'tk-ch1-dedup-2',
    })).ticket
    const routineTplForCheck = core.createDailyTodoTemplate({
      owner: 'assistant',
      generationMode: 'assistant_routine',
      title: '测试代办防重复',
      executionPrompt: '测试',
    }).template
    store.insertDailyRoutineRun({
      templateId: routineTplForCheck.templateId,
      owner: 'assistant',
      day: '2026-11-26',
      status: 'running',
      sessionId: 'sess-routine-bound-1',
    })
    store.setMeta('analysis_session', { sessionId: 'sess-analysis-meta-1', cwd: analysisDir })

    ctx.emit('session/event', { id: 'sess-sub-1', cwd: bizDir, origin: 'subagent' }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-sub-2', cwd: bizDir, delegationDepth: 1 }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-assistant-1', cwd: assistantDir }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-assistant-other', cwd: assistantDir }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-analysis-1', cwd: analysisDir }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-analysis-meta-1', cwd: outsideDir }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-routine-dir-1', cwd: routineDir }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: 'sess-routine-bound-1', cwd: outsideDir }, { seq: 1, type: 'turn/start', data: {} })
    ctx.emit('session/event', { id: activeTk.activeSessionId, cwd: bizDir }, { seq: 1, type: 'turn/start', data: {} })

    snap = core.snapshot().dailyTodo
    const sessionOrigins = snap.inProgress.filter((t) => t.origin === 'session').map((t) => t.sessionId).sort()
    assert.deepEqual(
      sessionOrigins,
      ['sess-manual-biz-1', 'sess-outside-1'],
      '非白名单活跃会话应进入推进区，同时严格硬排除子代理、专属小助理、分析会话、代办隔离会话与已绑工单会话',
    )

    // ── 通道 3：开放外部回调（autoCreate + callbackKey 路由 + eventKey 幂等去重 + done 入已完成） ──
    const cb1 = core.receiveDailyTodoCallback({
      externalRef: 'pr:pay-98',
      eventKey: 'evt-pr-1',
      autoCreate: true,
      title: 'PR #98 CI 集成流水线',
      status: 'in_progress',
      phase: '运行 E2E 用例',
      progressPercent: 40,
      summary: '已完成构建与单测',
    }, { channel: 'webhook', actor: 'github-actions' })
    assert.equal(cb1.ok, true)
    assert.equal(cb1.replayed, false)
    const cbKey = cb1.todo.callbackKey
    assert.ok(cbKey)

    // 重复 eventKey 幂等重放
    const cb1Dup = core.receiveDailyTodoCallback({
      externalRef: 'pr:pay-98',
      eventKey: 'evt-pr-1',
      status: 'in_progress',
      progressPercent: 99,
    })
    assert.equal(cb1Dup.replayed, true)
    assert.equal(store.getDailyTodo(cb1.todo.todoId).progressPercent, 40, '重复 eventKey 必须幂等跳过')

    // 按 callbackKey 推送阻塞再推送完成
    core.receiveDailyTodoCallback({
      callbackKey: cbKey,
      eventKey: 'evt-pr-2',
      status: 'blocked',
      phase: '等待审批合并',
      waitReason: 'manual_gate',
      progressPercent: 80,
    })
    assert.equal(store.getDailyTodo(cb1.todo.todoId).needsAttention, true)

    core.receiveDailyTodoCallback({
      callbackKey: cbKey,
      eventKey: 'evt-pr-3',
      status: 'completed',
      phase: '合并发布完成',
      summary: '已合入 main 分支',
    })
    snap = core.snapshot().dailyTodo
    assert.equal(snap.inProgress.some((t) => t.todoId === cb1.todo.todoId), false)
    const doneExt = snap.done.find((t) => t.todoId === cb1.todo.todoId)
    assert.ok(doneExt, '外部回调报 completed 后必须自动归入「今天已完成的工作」')
    assert.equal(doneExt.progressPercent, 100)

    // 外部回调报 reviewable（含 autoCreate 与更新已有推进项）一律自动落入下方 done、needsAttention=false
    const cbReviewAuto = core.receiveDailyTodoCallback({
      externalRef: 'pr:pay-99',
      eventKey: 'evt-pr-99-rev',
      autoCreate: true,
      title: 'PR #99 自动验收完成',
      status: 'reviewable',
      phase: '全部检查已通过',
    })
    assert.equal(cbReviewAuto.todo.bucket, 'done')
    assert.equal(cbReviewAuto.todo.status, 'done')
    assert.equal(cbReviewAuto.todo.needsAttention, false)
    assert.ok(cbReviewAuto.todo.completedAt)

    const cbReviewUpdInit = core.receiveDailyTodoCallback({
      externalRef: 'pr:pay-100',
      eventKey: 'evt-pr-100-1',
      autoCreate: true,
      title: 'PR #100 构建流水线',
      status: 'in_progress',
    })
    assert.equal(cbReviewUpdInit.todo.bucket, 'in_progress')
    const cbReviewUpd = core.receiveDailyTodoCallback({
      externalRef: 'pr:pay-100',
      eventKey: 'evt-pr-100-2',
      status: 'reviewable',
      phase: '已交付',
    })
    assert.equal(cbReviewUpd.todo.bucket, 'done')
    assert.equal(cbReviewUpd.todo.status, 'done')
    assert.equal(cbReviewUpd.todo.needsAttention, false)
    assert.ok(cbReviewUpd.todo.completedAt)

    // ── 存量平滑归位：遗留在 bucket='in_progress' 且 status='reviewable' 的历史条目经 syncDeterministic 自动迁至 done ──
    const legacyRow = store.createDailyTodo({
      day: '2026-11-26',
      bucket: 'in_progress',
      origin: 'session',
      title: '历史遗留已完结会话',
      status: 'reviewable',
      phaseText: '可验收',
      needsAttention: true,
      sessionId: 'sess-legacy-reviewable-1',
      completedAt: null,
    })
    assert.equal(legacyRow.bucket, 'in_progress')
    assert.equal(legacyRow.status, 'reviewable')

    core.dailyTodo.syncDeterministic({ day: '2026-11-26', reason: 'legacy_migration_test' })
    const migrated = store.getDailyTodo(legacyRow.todoId)
    assert.equal(migrated.bucket, 'done', '存量 in_progress+reviewable 必须自动归位至 done')
    assert.equal(migrated.status, 'done')
    assert.equal(migrated.needsAttention, false)
    assert.equal(migrated.progressPercent, 100)
    assert.equal(migrated.phaseText, '本轮已完成')
    assert.ok(migrated.completedAt, '存量归位必须补齐 completedAt')
    snap = core.snapshot().dailyTodo
    assert.equal(snap.inProgress.some((t) => t.todoId === legacyRow.todoId), false)
    assert.equal(snap.done.some((t) => t.todoId === legacyRow.todoId), true)
    assert.equal(snap.counts.inProgressReviewable, 0)
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T5: HTTP 端点完整闭环 + 小助理工具（daily_todo / todo_callback）+ 待办一键派单 + todo 引用解析', async () => {
  const dir = makeTmpDir('dsh-todo-http-')
  const bizDir = join(dir, 'service-a')
  const assistantDir = join(dir, '.assistant')
  mkdirSync(bizDir, { recursive: true })
  mkdirSync(assistantDir, { recursive: true })

  const registeredTools = new Map()
  const ctx = makeFakeBusCtx({ workspaces: [bizDir] })
  ctx.tools = {
    register(def, opts) {
      registeredTools.set(def.name, { def, opts })
      return () => registeredTools.delete(def.name)
    },
  }

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const core = createWorkbenchCore({
    ctx,
    store,
    rsi: false,
    defaultAssistantWorkspace: assistantDir,
    logger: silentLogger,
  })
  const disposeTools = registerWorkbenchTools(ctx, core)
  const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const baseUrl = `http://127.0.0.1:${server.address().port}/plugins/dsh-assistant/workbench`

  const reqJson = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, data: await res.json() }
  }

  try {
    store.updateSettings({ workspacePaths: [bizDir] })
    store.setBinding({ sessionId: 'sess-assistant-http', title: '小助理', cwd: assistantDir }, 0)
    core.start()

    // 1) HTTP CRUD: POST /todos (含 asTemplate=true) & GET /todo-templates
    const createdTplTodo = await reqJson('/todos', {
      method: 'POST',
      body: { title: '晨间巡检指标看板', priority: 2, asTemplate: true },
    })
    assert.equal(createdTplTodo.status, 201)
    assert.equal(createdTplTodo.data.todo.origin, 'recurring')
    assert.ok(createdTplTodo.data.template?.templateId)

    const tplList = await reqJson('/todo-templates')
    assert.equal(tplList.status, 200)
    assert.equal(tplList.data.templates.length, 1)

    // 2) HTTP POST /todos/:id/promote-ticket → 无缝升级为受管工单且不重复留存
    const manualRes = await reqJson('/todos', {
      method: 'POST',
      body: { title: '优化数据库连接池参数', summary: '定位慢查询并补充压测', priority: 3 },
    })
    assert.equal(manualRes.status, 201)
    const todoId = manualRes.data.todo.todoId

    const promoted = await reqJson(`/todos/${encodeURIComponent(todoId)}/promote-ticket`, {
      method: 'POST',
      body: { workspacePath: bizDir },
    })
    assert.equal(promoted.status, 201)
    assert.equal(promoted.data.todo.bucket, 'in_progress')
    assert.equal(promoted.data.todo.origin, 'ticket')
    assert.ok(promoted.data.ticket?.ticketId)

    const todosNow = await reqJson('/todos')
    const sameTicketRows = todosNow.data.items.filter((i) => i.ticketId === promoted.data.ticket.ticketId)
    assert.equal(sameTicketRows.length, 1, '待办升级工单后不得在清单中重复出现')

    // 3) HTTP POST /todos/callback (autoCreate + todoId 路由)
    const cbCreate = await reqJson('/todos/callback', {
      method: 'POST',
      body: {
        externalRef: 'job:nightly-7',
        autoCreate: true,
        title: '夜间回归测试任务',
        status: 'in_progress',
        phase: '已跑 30/50',
        progressPercent: 60,
      },
    })
    assert.equal(cbCreate.status, 200)
    const extId = cbCreate.data.todo.todoId

    const cbDone = await reqJson(`/todos/${encodeURIComponent(extId)}/callback`, {
      method: 'POST',
      body: { status: 'done', phase: '50/50 通过', eventKey: 'nightly-7-done' },
    })
    assert.equal(cbDone.status, 200)
    assert.equal(cbDone.data.todo.bucket, 'done')

    // 4) 小助理工具调用（dsh_assistant_daily_todo + dsh_assistant_todo_callback）
    const todoTool = registeredTools.get('dsh_assistant_daily_todo')
    const cbTool = registeredTools.get('dsh_assistant_todo_callback')
    assert.ok(todoTool && cbTool)

    const execCtx = { agent: { id: 'sess-assistant-http' }, callId: 'call-1' }
    const addedByTool = await todoTool.def.execute({
      action: 'add',
      title: '给客户发版本说明邮件',
      bucket: 'in_progress',
      externalRef: 'mail:release-1',
    }, execCtx)
    assert.ok(addedByTool.todo?.todoId)

    const cbByTool = await cbTool.def.execute({
      externalRef: 'mail:release-1',
      status: 'done',
      phase: '邮件已发出',
      eventKey: 'mail-sent-1',
    }, execCtx)
    assert.equal(cbByTool.todo.bucket, 'done')

    // 5) 引用注册与 resolve_ref 支持 type='todo'
    const regRef = core.registerReference({
      type: 'todo',
      id: addedByTool.todo.todoId,
      label: addedByTool.todo.title,
      snapshot: { objectRef: { type: 'todo', id: addedByTool.todo.todoId } },
    })
    const resolved = core.resolveReferences([regRef.refId])
    assert.equal(resolved[0].found, true)
    assert.equal(resolved[0].live?.todoId, addedByTool.todo.todoId)
    assert.equal(Array.isArray(resolved[0].live?.callbacks), true)
    assert.equal(resolved[0].live.callbacks.length >= 1, true)
  } finally {
    disposeTools()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T6: 每日任务信噪比校准（不搬运 L2 研发项目）+ 每小时失败指数退避冷却（根治每分钟重试风暴）', async () => {
  const dir = makeTmpDir('dsh-todo-backoff-')
  let fakeNowMs = Date.parse('2026-11-26T10:00:00+08:00')
  const now = () => fakeNowMs
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })

  let llmCalls = 0
  let shouldFail = true
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now,
    transport: async () => {
      llmCalls += 1
      if (shouldFail) throw new Error('已匹配座席当前离线或停用')
      return {
        text: JSON.stringify({ dailyTasks: [], dropTodoIds: [] }),
        usage: { inputTokens: 100, outputTokens: 20 },
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }
    },
  })

  const core = createWorkbenchCore({
    store,
    telemetry,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
    now,
  })

  try {
    // 1) 写入 1 条普通活跃 L2 研发项目 + 1 条带分歧待拍板 L2 事项
    store.appendEpisodicEvents({
      source: { id: 'session:dev-a', kind: 'session', title: '研发推进 A', version: 1 },
      events: [
        { eventId: 'ev:dev:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '正在推进 MemCore 小模型 LoRA 训练与评测。' },
        { eventId: 'ev:dec:1', sourceSeq: 2, role: 'user', authority: 'meeting_participant', content: '研发甲主张新架构消息通道采用异步队列。' },
      ],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:dev-b', kind: 'session', title: '架构评审 B', version: 1 },
      events: [
        { eventId: 'ev:dec:2', sourceSeq: 1, role: 'user', authority: 'meeting_participant', content: '研发乙主张新架构消息通道采用同步直连。' },
      ],
    })
    store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        matters: [
          {
            ref: 'm_dev',
            identityAttrs: { topic: 'LoRA训练' },
            title: 'MemCore 小模型 LoRA 训练与评测',
            summary: '持续训练评测中',
            lifecycleStatus: 'active',
            evidence: [{ eventId: 'ev:dev:1', quote: '正在推进 MemCore 小模型 LoRA 训练与评测。' }],
          },
          {
            ref: 'm_dec',
            identityAttrs: { topic: '同步异步分歧' },
            title: '新架构消息通道选型',
            summary: '需要确定同步还是异步方案',
            lifecycleStatus: 'active',
            evidence: [{ eventId: 'ev:dec:1', quote: '研发甲主张新架构消息通道采用异步队列。' }],
          },
        ],
        claims: [
          {
            subjectKind: 'matter',
            subjectRef: 'm_dec',
            claimKind: 'decision',
            attribute: 'channel_mode',
            value: '异步队列',
            evidence: [{ eventId: 'ev:dec:1', quote: '研发甲主张新架构消息通道采用异步队列。' }],
          },
        ],
      },
    })
    const decMatter = store.listMatters().find((m) => m.title === '新架构消息通道选型')
    assert.ok(decMatter)
    store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        claims: [
          {
            subjectKind: 'matter',
            subjectId: decMatter.matterId,
            claimKind: 'decision',
            attribute: 'channel_mode',
            value: '同步直连',
            evidence: [{ eventId: 'ev:dec:2', quote: '研发乙主张新架构消息通道采用同步直连。' }],
          },
        ],
      },
    })
    assert.equal(store.listClaims({ subjectKind: 'matter', subjectId: decMatter.matterId, status: 'contested' }).length, 2)

    // 确定性同步：绝不可把普通 L2 研发项目搬进每日任务，仅投影真正待拍板的分歧动作
    const snap0 = core.snapshot().dailyTodo
    assert.equal(snap0.daily.some((t) => t.title.includes('LoRA 训练与评测')), false, '禁止把普通 L2 研发项目搬进每日任务')
    const decisionTodo = snap0.daily.find((t) => t.title.includes('新架构消息通道选型'))
    assert.ok(decisionTodo, '存在分歧待拍板的事项应提炼为拍板动作')
    assert.match(decisionTodo.title, /^拍板：/u)

    // 2) 每小时失败指数冷却退避：1st fail -> 15m, 2nd fail -> 30m, 3rd fail -> 60m
    store.updateSettings({ provider: 'deepseek', model: 'deepseek-reasoner' })
    const f1 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(f1.ok, false)
    assert.equal(llmCalls, 1)

    // 1 分钟后（10:01）与 14 分钟后（10:14）均应跳过，绝不每分钟重试
    fakeNowMs = Date.parse('2026-11-26T10:01:00+08:00')
    const skip1 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(skip1.skipped, true)
    assert.equal(skip1.reason, 'failure_backoff')
    assert.equal(skip1.consecutiveFailures, 1)
    assert.equal(skip1.backoffMinutes, 15)
    assert.equal(llmCalls, 1)

    fakeNowMs = Date.parse('2026-11-26T10:14:00+08:00')
    const skip1b = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(skip1b.skipped, true)
    assert.equal(skip1b.reason, 'failure_backoff')
    assert.equal(llmCalls, 1)

    // 16 分钟后（10:16）允许第 2 次重试 → 再次失败后退避升级至 30 分钟
    fakeNowMs = Date.parse('2026-11-26T10:16:00+08:00')
    const f2 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(f2.ok, false)
    assert.equal(llmCalls, 2)

    fakeNowMs = Date.parse('2026-11-26T10:40:00+08:00')
    const skip2 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(skip2.skipped, true)
    assert.equal(skip2.reason, 'failure_backoff')
    assert.equal(skip2.consecutiveFailures, 2)
    assert.equal(skip2.backoffMinutes, 30)
    assert.equal(llmCalls, 2)

    // 31 分钟后（10:47）允许第 3 次重试 → 再次失败后退避升级至 60 分钟
    fakeNowMs = Date.parse('2026-11-26T10:47:00+08:00')
    const f3 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(f3.ok, false)
    assert.equal(llmCalls, 3)

    fakeNowMs = Date.parse('2026-11-26T11:30:00+08:00')
    const skip3 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(skip3.skipped, true)
    assert.equal(skip3.reason, 'failure_backoff')
    assert.equal(skip3.consecutiveFailures, 3)
    assert.equal(skip3.backoffMinutes, 60)
    assert.equal(llmCalls, 3)

    // 恢复正常后手动触发成功 → 立即清零连续失败计数
    shouldFail = false
    const okManual = await core.refreshDailyTodos({ force: true })
    assert.equal(okManual.ok, true)
    assert.equal(core.snapshot().dailyTodo.schedule.consecutiveFailures, 0)
    assert.equal(core.snapshot().dailyTodo.schedule.backoffUntil, null)
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T7: 主体 A（owner=user 动态每日计划）：结合近 7 天打卡记录生成今日具体训练项、步骤打卡与重生成绝不覆盖已完成项', async () => {
  const dir = makeTmpDir('dsh-todo-plan-')
  const fakeNowMs = Date.parse('2026-11-26T08:30:00+08:00')
  const now = () => fakeNowMs
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })

  let receivedPrompts = []
  let genRound = 0
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now,
    transport: async ({ role, prompt }) => {
      assert.equal(role, 'daily_plan_generate')
      receivedPrompts.push(prompt)
      genRound += 1
      if (genRound === 1) {
        return {
          text: JSON.stringify({
            planDayLabel: '第 2 天 · 有氧燃脂与核心',
            headline: '昨日已完成上肢力量，今日安排慢跑与核心稳定',
            items: [
              {
                slotKey: 'cardio',
                title: '户外慢跑 35 分钟（心率 135）',
                summary: '保护膝盖，跑前动态热身、跑后拉伸',
                priority: 2,
                checklist: ['动态热身 5 分钟', '匀速慢跑 35 分钟', '腿部拉伸 8 分钟'],
              },
              {
                slotKey: 'core',
                title: '核心平板支撑与卷腹 15 分钟',
                summary: '每组 45 秒共 3 组，注意腰背平直',
                priority: 1,
                checklist: ['平板支撑 3 组', '死虫式 3 组'],
              },
            ],
          }),
          usage: { inputTokens: 200, outputTokens: 120 },
          model: { provider: 'deepseek', model: 'deepseek-reasoner' },
        }
      }
      return {
        text: JSON.stringify({
          planDayLabel: '第 2 天 · 轻量化替代方案',
          headline: '已保留你完成的有氧项，调整剩余核心训练',
          items: [
            {
              slotKey: 'cardio',
              title: '户外慢跑 35 分钟（心率 135）',
              summary: '重复项应自动跳过',
              priority: 2,
              checklist: ['热身'],
            },
            {
              slotKey: 'stretch',
              title: '睡前泡沫轴放松与拉伸 12 分钟',
              summary: '缓解大腿与背部紧绷',
              priority: 1,
              checklist: ['滚压大腿前侧', '猫牛式伸展'],
            },
          ],
        }),
        usage: { inputTokens: 180, outputTokens: 90 },
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }
    },
  })

  const core = createWorkbenchCore({
    store,
    telemetry,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
    now,
  })

  try {
    store.updateSettings({ provider: 'deepseek', model: 'deepseek-reasoner' })
    const { template: planTpl } = core.createDailyTodoTemplate({
      owner: 'user',
      generationMode: 'plan_generated',
      title: '8 周体能与耐力训练计划',
      planSpec: {
        goal: '8 周耐力与体能训练，每天 30-45 分钟无器械与慢跑交替',
        cycleDays: 56,
        startDay: '2026-11-25',
        itemsPerDay: 2,
      },
      priority: 2,
    })
    assert.equal(planTpl.owner, 'user')
    assert.equal(planTpl.generationMode, 'plan_generated')

    // 灌入昨日（Day 1）已完成打卡记录
    store.createDailyTodo({
      day: '2026-11-25',
      bucket: 'done',
      origin: 'plan_generated',
      templateId: planTpl.templateId,
      title: 'Day 1 上肢徒手力量训练 30 分钟',
      status: 'done',
      completedAt: '2026-11-25T19:20:00+08:00',
    })

    // 确定性同步不得把 plan_generated 模板误建成静态 recurring 项
    core.dailyTodo.syncDeterministic({ day: '2026-11-26', reason: 'test' })
    assert.equal(
      core.snapshot().dailyTodo.daily.some((t) => t.templateId === planTpl.templateId && t.origin === 'recurring'),
      false,
    )

    // 1) 调度或手动触发今日动态计划生成
    const gen1 = await core.dailyTodo.checkRoutineSchedules(fakeNowMs)
    assert.deepEqual(gen1.triggeredPlans, [planTpl.templateId])
    assert.equal(receivedPrompts.length, 1)
    assert.match(receivedPrompts[0], /Day 1 上肢徒手力量训练/u, '动态计划 Prompt 必须注入近 7 天打卡完成历史')
    assert.match(receivedPrompts[0], /第 2 天 \/ 共 56 天/u)

    const snap1 = core.snapshot().dailyTodo
    const planItems = snap1.daily.filter((t) => t.templateId === planTpl.templateId && t.origin === 'plan_generated')
    assert.equal(planItems.length, 2, '动态计划应在当日写入 2 条可执行项目')
    assert.equal(planItems[0].metadata.planDayLabel, '第 2 天 · 有氧燃脂与核心')
    assert.equal(planItems[0].metadata.checklist.length, 3)

    // 2) 步骤勾选打卡：勾选第 1 步 → 同步 progressPercent=33%
    const cardio = planItems.find((t) => t.title.includes('慢跑'))
    const coreItem = planItems.find((t) => t.title.includes('平板支撑'))
    const stepUpd = core.updateDailyTodo(cardio.todoId, {
      checklist: cardio.metadata.checklist.map((s, idx) => ({ text: s.text, done: idx === 0 })),
    }).todo
    assert.equal(stepUpd.progressPercent, 33)
    assert.equal(stepUpd.todoProgress.completed, 1)
    assert.equal(stepUpd.todoProgress.total, 3)

    // 3) 勾选完成慢跑项，随后手动重新生成今日项：已完成项绝不被覆盖/删除，未锁定项被平滑替换
    core.updateDailyTodo(cardio.todoId, { status: 'done', bucket: 'done' })
    const gen2 = await core.generateDailyPlan(planTpl.templateId, { force: true })
    assert.equal(gen2.ok, true)
    assert.equal(gen2.preservedCount, 1)

    const snap2 = core.snapshot().dailyTodo
    assert.equal(snap2.done.some((t) => t.todoId === cardio.todoId), true, '已完成计划项重生成后必须完好保留在已完成区')
    assert.equal(snap2.daily.some((t) => t.todoId === coreItem.todoId), false, '旧未锁定未完成项应被替换')
    assert.equal(snap2.daily.some((t) => t.title.includes('泡沫轴放松')), true, '应出现新生成的替代项')

    // 运行台账 daily_routine_runs 完整落库
    const runs = core.listDailyRoutineRuns({ templateId: planTpl.templateId }).runs
    assert.equal(runs.length, 2)
    assert.equal(runs[0].owner, 'user')
    assert.equal(runs[0].status, 'completed')
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T8: 主体 B（owner=assistant 助理每日代办）：定时触发、隔离目录硬排除、工具白名单、实时回调进度、去重 seen_keys、有新发现高亮与无新增静默收口', async () => {
  const dir = makeTmpDir('dsh-todo-routine-')
  const bizDir = join(dir, 'biz-repo')
  const assistantDir = join(dir, '.assistant-workspace')
  const analysisDir = join(dir, '.analysis-workspace')
  const routineDir = join(dir, HIDDEN_ROUTINE_DIR_NAME)
  for (const p of [bizDir, assistantDir, analysisDir, routineDir]) mkdirSync(p, { recursive: true })

  let fakeNowMs = Date.parse('2026-11-26T08:30:00+08:00')
  const now = () => fakeNowMs

  const listeners = new Map()
  const createdSessions = []
  const promptHistory = []
  const petNotices = []
  const registeredTools = new Map()
  let sidCounter = 0
  let routineRunRound = 0
  let onPromptHook = null

  const bus = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name)?.delete(fn)
    },
    emit(name, ...args) {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
    },
  }

  const ctx = {
    root: bus,
    on: bus.on,
    sessionController: {
      async create({ cwd } = {}) {
        sidCounter += 1
        const sessionId = `sess-routine-${sidCounter}`
        createdSessions.push({ sessionId, cwd })
        return { sessionId, cwd }
      },
      async rename() {},
      async prompt(req) {
        promptHistory.push(req)
        queueMicrotask(() => { void Promise.resolve(onPromptHook?.(req)) })
        return { accepted: true }
      },
      async cancel() { return { accepted: true } },
      async state() { return { running: false } },
    },
    sessionQuery: {
      async listSessions() { return createdSessions.map((s) => ({ header: { id: s.sessionId, cwd: s.cwd } })) },
      async readSession() { return { events: [] } },
    },
    tools: {
      register(def, opts) {
        registeredTools.set(def.name, { def, opts })
        return () => registeredTools.delete(def.name)
      },
    },
    get(name) { return this[name] },
  }

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })
  const capture = createCapture({
    ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    logger: silentLogger,
    now,
  })
  const core = createWorkbenchCore({
    ctx,
    store,
    capture,
    rsi: false,
    defaultAssistantWorkspace: assistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    onPetNotice: (n) => petNotices.push(n),
    logger: silentLogger,
    now,
  })
  const disposeTools = registerWorkbenchTools(ctx, core)

  try {
    store.updateSettings({
      sessionEnabled: true,
      workspacePaths: [bizDir],
      provider: 'deepseek',
      model: 'deepseek-reasoner',
    })
    store.setBinding({ sessionId: 'sess-main-assistant', title: '小助理', cwd: assistantDir }, 0)
    await core.syncAssistantInstructions()

    // 1) 通过 dsh_assistant_daily_todo 工具创建助理每日代办（09:00 定时 + 仅新发现提醒）
    const todoTool = registeredTools.get('dsh_assistant_daily_todo')
    const cbTool = registeredTools.get('dsh_assistant_todo_callback')
    const applyTool = registeredTools.get('dsh_assistant_apply_changes')
    assert.ok(todoTool && cbTool && applyTool)

    const mainExecCtx = { agent: { id: 'sess-main-assistant' }, callId: 'call-main-1' }
    const createdTplRes = await todoTool.def.execute({
      action: 'add_template',
      owner: 'assistant',
      generationMode: 'assistant_routine',
      title: '关注开源项目最新稳定版本发布',
      executionPrompt: '每天检索重点关注的开源项目新版本发布记录并去重汇总',
      scheduleTime: '09:00',
      scheduleDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      notifyPolicy: 'only_on_new_findings',
      priority: 2,
    }, mainExecCtx)
    const tplId = createdTplRes.template.templateId
    assert.equal(createdTplRes.template.owner, 'assistant')
    assert.equal(createdTplRes.template.generationMode, 'assistant_routine')
    assert.equal(createdTplRes.template.notifyPolicy, 'only_on_new_findings')

    // 2) 08:30 尚未到 09:00 → 调度器不应提前触发
    const earlyCheck = await core.dailyTodo.checkRoutineSchedules(fakeNowMs)
    assert.deepEqual(earlyCheck.triggeredRoutines, [])

    // 3) 09:05 到点触发（第 1 轮：检索发现 2 条新发布，并验证隔离、工具权限与实时进度）
    fakeNowMs = Date.parse('2026-11-26T09:05:00+08:00')
    let livePhaseObserved = null
    let toolVisibilityChecked = false

    onPromptHook = async (req) => {
      routineRunRound += 1
      const sid = req.sessionId
      const sessObj = { id: sid, header: { id: sid, cwd: routineDir } }

      // 验证硬隔离：capture 永久排除该会话与 .routine-workspace；L2 写工具隐藏并拒绝；仅开放 dsh_assistant_todo_callback
      assert.equal(capture.isSessionEligibleForCapture({ id: sid, cwd: routineDir }).ok, false)
      assert.equal(capture.isSessionEligibleForCapture({ id: sid, cwd: bizDir }).reason, 'routine_session')
      assert.equal(applyTool.opts.when({ agent: { id: sid } }), false, '助理代办会话严禁挂载 L2 写工具')
      assert.equal(todoTool.opts.when({ agent: { id: sid } }), false, '助理代办会话不挂载主控管理工具')
      assert.equal(cbTool.opts.when({ agent: { id: sid } }), true, '助理代办会话必须开放 dsh_assistant_todo_callback')
      await assert.rejects(
        () => applyTool.def.execute({ title: '企图越权写L2', changes: [] }, { agent: { id: sid }, callId: 'bad-1' }),
        /只能在专属小助理会话中执行/u,
      )
      toolVisibilityChecked = true

      // 实时进度 1：session/event web_search 工具调用
      bus.emit('session/event', sessObj, { seq: 1, type: 'turn/start', data: {} })
      bus.emit('session/event', sessObj, { seq: 2, type: 'tool/call', data: { name: 'web_search', callId: 'ws-1' } })

      // 实时进度 2：代办会话调用 dsh_assistant_todo_callback（缺省 todoId 自动按 sessionId 路由！）
      const cbRes = await cbTool.def.execute({
        status: 'in_progress',
        phase: '已筛选出 2 个重点开源项目候选发布',
        progressPercent: 65,
        summary: '正在核对变更说明与兼容性',
      }, { agent: { id: sid }, callId: 'cb-live-1' })
      assert.equal(cbRes.ok, true)
      const inProg = core.snapshot().dailyTodo.inProgress.find((t) => t.templateId === tplId)
      livePhaseObserved = { phase: inProg?.phaseText, pct: inProg?.progressPercent, origin: inProg?.origin }

      const payload = routineRunRound === 1
        ? {
          hasNewFindings: true,
          headline: '今日新增 2 个开源项目稳定版发布',
          reportMarkdown: '## 今日新发现发布\n- **Project Alpha v2.4**：新增增量索引能力\n- **Project Beta v1.8**：降低内存占用 30%',
          items: [
            { key: 'rel:alpha-204', title: 'Project Alpha v2.4 稳定版', detail: '新增增量索引能力', url: 'https://releases.example.com/alpha/204', isNew: true },
            { key: 'rel:beta-108', title: 'Project Beta v1.8 稳定版', detail: '降低内存占用 30%', url: 'https://releases.example.com/beta/108', isNew: true },
          ],
          newSeenKeys: ['rel:alpha-204', 'rel:beta-108'],
        }
        : {
          // 第 2 轮故意返回与第 1 轮完全相同的 2 条发布键，验证服务端强制去重 + only_on_new_findings 静默收口！
          hasNewFindings: true,
          headline: '未发现新增版本',
          reportMarkdown: '今日全量比对后无新增发布。',
          items: [
            { key: 'rel:alpha-204', title: 'Project Alpha v2.4 稳定版', detail: '已汇报', isNew: true },
            { key: 'rel:beta-108', title: 'Project Beta v1.8 稳定版', detail: '已汇报', isNew: true },
          ],
          newSeenKeys: ['rel:alpha-204'],
        }

      bus.emit('session/event', sessObj, {
        seq: 3,
        type: 'assistant/message',
        data: {
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `<dsh-assistant:routine-result>\n${JSON.stringify(payload)}\n</dsh-assistant:routine-result>` }],
          },
        },
      })
      bus.emit('session/event', sessObj, { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }

    const run1 = await core.runAssistantRoutine(tplId, { force: true, awaitCompletion: true })
    assert.equal(run1.ok, true)
    assert.equal(run1.hasNewFindings, true)
    assert.equal(run1.silentCompleted, false)
    assert.equal(toolVisibilityChecked, true)
    assert.deepEqual(livePhaseObserved, {
      phase: '已筛选出 2 个重点开源项目候选发布',
      pct: 65,
      origin: 'assistant_routine',
    })
    assert.equal(createdSessions[0].cwd, routineDir, '默认应在 .routine-workspace 隔离目录启动会话')
    assert.equal(existsSync(join(routineDir, 'AGENTS.md')), true, '应自动维护 .routine-workspace/AGENTS.md')
    assert.equal(petNotices.length, 1, '有新发现时应触发提醒')

    // 完成后流转至「今天已完成的工作」，带 hasNewFindings 高亮未读且模板记录 seen_keys
    const snapDone1 = core.snapshot().dailyTodo
    const doneRow = snapDone1.done.find((t) => t.templateId === tplId && t.origin === 'assistant_routine')
    assert.ok(doneRow)
    assert.equal(doneRow.metadata.hasNewFindings, true)
    assert.equal(doneRow.metadata.findingsRead, false)
    assert.equal(doneRow.needsAttention, true)
    assert.equal(snapDone1.counts.doneUnreadFindings, 1)

    const tplAfter1 = store.getDailyTodoTemplate(tplId)
    assert.deepEqual(tplAfter1.seenKeys, ['rel:alpha-204', 'rel:beta-108'])
    assert.equal(tplAfter1.lastRunDay, '2026-11-26')

    // 4) 已读消红：标为已读后 needsAttention 归零，但保留 hasNewFindings=true 与报告
    core.updateDailyTodo(doneRow.todoId, { markFindingsRead: true })
    const snapRead = core.snapshot().dailyTodo
    assert.equal(snapRead.counts.doneUnreadFindings, 0)
    const doneAfterRead = snapRead.done.find((t) => t.todoId === doneRow.todoId)
    assert.equal(doneAfterRead.needsAttention, false)
    assert.equal(doneAfterRead.metadata.findingsRead, true)
    assert.equal(doneAfterRead.metadata.hasNewFindings, true)

    // 5) 次日 09:10 到点自动触发（第 2 轮）：Prompt 注入历史摘要与 seen_keys；重复条目被服务端强去重 → 无新增 + only_on_new_findings 静默收口！
    fakeNowMs = Date.parse('2026-11-27T09:10:00+08:00')
    const schedDay2 = await core.dailyTodo.checkRoutineSchedules(fakeNowMs)
    assert.deepEqual(schedDay2.triggeredRoutines, [tplId])
    // 等待异步调度完成的第 2 轮执行收尾
    for (let i = 0; i < 40; i += 1) {
      const latestRun = store.latestDailyRoutineRun({ templateId: tplId, day: '2026-11-27' })
      if (latestRun?.status === 'completed') break
      await new Promise((r) => setTimeout(r, 15))
    }

    assert.equal(promptHistory.length, 2)
    assert.match(promptHistory[1].content[0].text, /rel:alpha-204/u, '第 2 轮 Prompt 必须注入历史 seen_keys 去重清单')
    assert.match(promptHistory[1].content[0].text, /今日新增 2 个开源项目稳定版发布/u, '第 2 轮 Prompt 必须注入历史执行摘要')

    const run2 = store.latestDailyRoutineRun({ templateId: tplId, day: '2026-11-27' })
    assert.equal(run2.status, 'completed')
    assert.equal(run2.hasNewFindings, false, '历史已见条目必须被服务端强去重判为无新增')
    assert.equal(petNotices.length, 1, 'only_on_new_findings 且无新增时必须静默收口，不得再次打扰')

    const snapDay2 = core.snapshot().dailyTodo
    const silentTodo = snapDay2.done.find((t) => t.runId === run2.runId)
    assert.ok(silentTodo)
    assert.equal(silentTodo.metadata.silentCompleted, true)
    assert.equal(silentTodo.needsAttention, false)

    // 验证工具 list_routine_runs 可读到完整双日运行台账
    const runsViaTool = await todoTool.def.execute({ action: 'list_routine_runs', templateId: tplId }, mainExecCtx)
    assert.equal(runsViaTool.runs.length, 2)
  } finally {
    disposeTools()
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
