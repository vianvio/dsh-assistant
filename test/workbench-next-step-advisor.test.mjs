/**
 * test/workbench-next-step-advisor.test.mjs
 *
 * 覆盖重定义后的「今日下一步」全局工作+生活行动参谋能力：
 *  S1. 本机 macOS 日历/提醒事项只读接入层（权限状态无弹窗探测、授权同步、时间分类、缓存与跨平台降级）
 *  S2. 工作+生活分层输入配额（不被高频代码项目挤掉生活事项）+ 活跃会话语义 + 个人节奏 + 方案 A 后台折叠 + 宠物轻提醒
 *  S3. 用户反馈闭环（not_urgent / defer_evening / defer_tomorrow / pin_now / skip）+ HTTP 端点 + 小助理工具
 *  S4. 跨时段指纹重算（同早/午内 0-LLM 复用，跨午->晚自动重排）+ 历史卡在 in_progress 的已完成会话自动归位
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import {
  classifyTodoCategory,
  describeTimeContext,
} from '../src/workbench-daily-todo.js'
import {
  buildSystemScheduleJxaScript,
  createSystemScheduleProvider,
  defaultScheduleHelperAppPath,
  mapEventKitAuthCode,
  probeScheduleHelper,
} from '../src/workbench-system-schedule.js'
import {
  createFeishuSourceProvider,
  normalizeFeishuCalendarEvents,
  normalizeFeishuChatMessages,
  resolveLarkCliPath,
} from '../src/workbench-feishu-source.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

test('S1: workbench-system-schedule 无弹窗权限探测、授权同步、时间紧迫度分级、缓存与非 macOS 降级', async () => {
  assert.equal(mapEventKitAuthCode(0), 'permission_required')
  assert.equal(mapEventKitAuthCode(2), 'denied')
  assert.equal(mapEventKitAuthCode(3), 'authorized')
  assert.equal(mapEventKitAuthCode(4), 'write_only')

  // 回归守卫：EventKit JXA 绝不可把 JS null 传给 ObjC predicate（会被桥接成 NSNull 抛 -[NSNull count] 崩溃）
  const jxa = buildSystemScheduleJxaScript({
    includeCalendar: true,
    includeReminders: true,
    requestPermission: false,
    startEpochSec: 1_700_000_000,
    endEpochSec: 1_700_100_000,
  })
  assert.match(jxa, /calendarsForEntityType\(0\)/u)
  assert.match(jxa, /calendarsForEntityType\(1\)/u)
  assert.match(jxa, /predicateForIncompleteRemindersWithDueDateStartingEndingCalendars\(\$\(\), \$\(\), remCals\)/u)
  assert.doesNotMatch(jxa, /predicateForEventsWithStartDateEndDateCalendars\([^)]*null/u)
  assert.doesNotMatch(jxa, /predicateForIncompleteRemindersWithDueDateStartingEndingCalendars\([^)]*null/u)

  // 1) 非 macOS 平滑降级
  const linuxProvider = createSystemScheduleProvider({ platform: 'linux', logger: silentLogger })
  const linuxRes = await linuxProvider.refresh()
  assert.equal(linuxRes.supported, false)
  assert.equal(linuxRes.calendarStatus, 'unsupported')
  assert.deepEqual(linuxRes.events, [])

  // 2) macOS 模拟：被动探测未授权不弹窗，手动授权后返回真实日程与提醒并命中缓存
  let fakeNowMs = Date.parse('2026-12-25T15:40:00+08:00')
  let calls = 0
  let authorized = false
  const macProvider = createSystemScheduleProvider({
    platform: 'darwin',
    now: () => fakeNowMs,
    cacheTtlMs: 300_000,
    logger: silentLogger,
    execFileImpl: async (_file, args) => {
      calls += 1
      const script = String(args[3] ?? '')
      if (script.includes('"requestPermission":true')) authorized = true
      if (!authorized) {
        return { stdout: JSON.stringify({ evAuth: 0, remAuth: 0, events: [], reminders: [], errors: [] }) }
      }
      return {
        stdout: JSON.stringify({
          evAuth: 3,
          remAuth: 3,
          events: [
            {
              id: 'ev-soon',
              title: '星河平台架构评审',
              calendarName: '工作',
              startAt: new Date(fakeNowMs + 15 * 60_000).toISOString(),
              endAt: new Date(fakeNowMs + 75 * 60_000).toISOString(),
              isAllDay: false,
              location: '腾讯会议',
              notes: '重点对齐权限边界',
            },
            {
              id: 'ev-past',
              title: '上午已结束站会',
              calendarName: '工作',
              startAt: new Date(fakeNowMs - 180 * 60_000).toISOString(),
              endAt: new Date(fakeNowMs - 120 * 60_000).toISOString(),
              isAllDay: false,
            },
          ],
          reminders: [
            {
              id: 'rem-overdue',
              title: '汇丰香港卡网银自助激活',
              listName: '生活',
              dueAt: new Date(fakeNowMs - 30 * 60_000).toISOString(),
              priority: 1,
              notes: '带保安编码器操作',
            },
          ],
          errors: [],
        }),
      }
    },
  })

  const passive = await macProvider.refresh({ requestPermission: false })
  assert.equal(passive.calendarStatus, 'permission_required')
  assert.equal(passive.remindersStatus, 'permission_required')
  assert.equal(calls, 1)

  // TTL 内重复被动刷新命中缓存（0 子进程调用）
  await macProvider.refresh({ requestPermission: false })
  assert.equal(calls, 1)

  // 显式授权刷新 -> 拿到过滤掉已结束事件的临近日程 + 过期提醒
  const authed = await macProvider.refresh({ requestPermission: true })
  assert.equal(calls, 2)
  assert.equal(authed.calendarStatus, 'authorized')
  assert.equal(authed.remindersStatus, 'authorized')
  assert.equal(authed.events.length, 1, '已结束的过去日程应被自动过滤')
  assert.equal(authed.events[0].id, 'ev-soon')
  assert.equal(authed.events[0].timingState, 'starting_soon')
  assert.equal(authed.reminders.length, 1)
  assert.equal(authed.reminders[0].timingState, 'overdue')
})

test('S1b: 原生 Swift EventKit Helper（LaunchServices 独立 TCC 通道、被动直启探活、临时文件清理与错误透出）', async () => {
  if (process.platform === 'darwin') {
    const probe = await probeScheduleHelper(defaultScheduleHelperAppPath, { timeoutMs: 15_000 })
    assert.equal(probe.ok, true, `macOS 原生日程 Helper 自检应通过: ${JSON.stringify(probe)}`)
    assert.equal(probe.protocolVersion, 'schedule-v1')
  }

  let fakeNowMs = Date.parse('2026-12-28T11:30:00+08:00')
  const seenCalls = []
  let openAuthed = false
  let directEvAuth = 2 // 模拟星河启智宿主自身无 Calendar Info.plist（denied）
  let lastOutFile = ''

  const fakeAppPath = '/tmp/fake-dsh-assistant-schedule.app'
  const provider = createSystemScheduleProvider({
    platform: 'darwin',
    backend: 'native',
    helperAppPath: fakeAppPath,
    now: () => fakeNowMs,
    cacheTtlMs: 300_000,
    logger: silentLogger,
    execFileImpl: async (file, args) => {
      seenCalls.push({ file, args: [...args] })
      if (file === '/usr/bin/open') {
        const outIdx = args.indexOf('--out')
        assert.ok(outIdx > 0, 'LaunchServices 通道必须通过 --out 传递临时输出文件')
        lastOutFile = args[outIdx + 1]
        const reqIdx = args.indexOf('--request-permission')
        const reqPerm = reqIdx > 0 && args[reqIdx + 1] === '1'
        if (reqPerm) {
          assert.equal(args.includes('-g'), false, '用户显式授权时不得传 -g，避免系统权限框藏到宿主窗口后面')
          openAuthed = true
        } else {
          assert.equal(args.includes('-g'), true, '后台被动刷新必须传 -g 静默不抢焦点')
        }
        const payload = openAuthed
          ? {
            ok: true,
            evAuth: 3,
            remAuth: 3,
            calendarCount: 2,
            reminderListCount: 1,
            events: [
              {
                id: 'ev-native-1',
                title: '下午产品评审',
                calendarName: '工作',
                startAt: new Date(fakeNowMs + 30 * 60_000).toISOString(),
                endAt: new Date(fakeNowMs + 90 * 60_000).toISOString(),
                isAllDay: false,
              },
            ],
            reminders: [],
            errors: [],
          }
          : { ok: true, evAuth: 0, remAuth: 0, calendarCount: 0, reminderListCount: 0, events: [], reminders: [], errors: [] }
        writeFileSync(lastOutFile, JSON.stringify(payload), 'utf8')
        return { stdout: '' }
      }
      // 直启二进制只读探活
      return {
        stdout: JSON.stringify({
          ok: true,
          evAuth: directEvAuth,
          remAuth: directEvAuth,
          calendarCount: directEvAuth === 3 ? 1 : 0,
          reminderListCount: 0,
          events: directEvAuth === 3
            ? [{ id: 'ev-cli-1', title: '终端已有权限日程', calendarName: '个人', startAt: new Date(fakeNowMs + 20 * 60_000).toISOString(), endAt: new Date(fakeNowMs + 60 * 60_000).toISOString(), isAllDay: false }]
            : [],
          reminders: [],
          errors: [],
        }),
      }
    },
  })

  // 1) 宿主自身无权限（directEvAuth=2）且独立 .app 未授权（evAuth=0）：被动刷新应保留 permission_required，并清理临时文件
  const p1 = await provider.refresh({ requestPermission: false, force: true })
  assert.equal(p1.calendarStatus, 'permission_required')
  assert.equal(p1.remindersStatus, 'permission_required')
  assert.equal(p1.backend, 'native-app')
  assert.equal(existsSync(lastOutFile), false, '读取完临时 JSON 后必须立即清理')

  // 2) 若在终端环境且终端本身已有权限（directEvAuth=3）：被动刷新自动零弹窗合并直启结果
  directEvAuth = 3
  const p2 = await provider.refresh({ requestPermission: false, force: true })
  assert.equal(p2.calendarStatus, 'authorized')
  assert.equal(p2.backend, 'native-bin')
  assert.deepEqual(p2.events.map((e) => e.id), ['ev-cli-1'])

  // 3) 用户显式点击「授权并同步」：经 LaunchServices 前台拉起独立 .app 弹窗授权，成功后拿到真实日程
  directEvAuth = 2
  const p3 = await provider.refresh({ requestPermission: true, force: true })
  assert.equal(p3.calendarStatus, 'authorized')
  assert.equal(p3.remindersStatus, 'authorized')
  assert.equal(p3.backend, 'native-app')
  assert.equal(p3.calendarCount, 2)
  assert.deepEqual(p3.events.map((e) => e.id), ['ev-native-1'])
  assert.equal(existsSync(lastOutFile), false)

  // 4) 失败态如实上报 error（绝不再伪装成待授权读取）
  const errProvider = createSystemScheduleProvider({
    platform: 'darwin',
    backend: 'native',
    helperAppPath: fakeAppPath,
    logger: silentLogger,
    execFileImpl: async () => { throw new Error('spawn failed') },
  })
  const errRes = await errProvider.refresh({ requestPermission: false, force: true })
  assert.equal(errRes.calendarStatus, 'error')
  assert.equal(errRes.remindersStatus, 'error')
  assert.match(errRes.error || '', /spawn failed/u)
})

test('S2: 工作+生活分层输入（不被高频研发项目挤掉）+ 方案 A 后台折叠 + 高紧迫宠物轻提醒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-next-step-s2-'))
  let fakeNowMs = Date.parse('2026-12-25T16:10:00+08:00')
  const now = () => fakeNowMs
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })

  assert.equal(classifyTodoCategory({ domain: { name: '子女教育与家校沟通' }, title: '抽查作业' }), 'life')
  assert.equal(classifyTodoCategory({ domain: { name: '个人置业与资产配置' }, title: '汇丰香港卡不动账户重新激活' }), 'life')
  assert.equal(classifyTodoCategory({ domain: { name: 'dsh-assistant：个人助理工作台' }, title: '小助理 Router-Worker 闭环工单' }), 'work')
  assert.equal(classifyTodoCategory({ domain: { name: '星河平台' }, title: '医院整包项目交付与登录权限边界对齐' }), 'work')
  assert.equal(classifyTodoCategory({ title: '修复 agent-mesh 重连超时', workspacePath: '/repo/agent-mesh' }), 'work')
  assert.equal(describeTimeContext(fakeNowMs, 'Asia/Shanghai').dayPart, 'afternoon')

  const petNotices = []
  let lastPrompt = ''
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now,
    transport: async ({ prompt }) => {
      lastPrompt = prompt
      const lifeMatter = store.listMatters().find((m) => m.title.includes('孩子英语'))
      return {
        text: JSON.stringify({
          situationSummary: '1 个项目会话正等你审批，下午 4:30 有架构评审，放学后记得跟进孩子英语复述。',
          recommendations: [
            {
              sessionId: 'sess-triage-1',
              category: 'work',
              sourceChannel: 'session',
              urgency: 'now',
              title: '审批 agent-mesh 迁移脚本执行',
              whyNow: '会话正卡在写操作审批，阻塞后续测试验证',
              nextStep: '打开会话核对迁移命令后点击允许',
              actionKind: 'open_session',
              timeWindow: '立刻',
              estimatedMinutes: 3,
              priority: 3,
              needsAttention: true,
            },
            {
              matterId: lifeMatter?.matterId,
              category: 'life',
              sourceChannel: 'matter',
              urgency: 'next',
              title: '放学后抽查孩子英语疑问句复述',
              whyNow: '已接近放学时间，需落实每天选一门课复述课堂所学',
              nextStep: '让孩子用自己的话复述今天英语一般疑问句与特殊疑问句区别',
              actionKind: 'offline_do',
              timeWindow: '傍晚',
              estimatedMinutes: 15,
              priority: 2,
              needsAttention: false,
            },
          ],
          dropTodoIds: [],
        }),
        usage: { inputTokens: 480, outputTokens: 210 },
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }
    },
  })

  const mockSchedule = {
    supported: true,
    peek: () => ({
      supported: true,
      calendarStatus: 'authorized',
      remindersStatus: 'authorized',
      events: [{
        id: 'cal-1',
        title: '下午架构评审',
        calendarName: '工作',
        startAt: new Date(fakeNowMs + 15 * 60_000).toISOString(),
        endAt: new Date(fakeNowMs + 75 * 60_000).toISOString(),
        isAllDay: false,
        timingState: 'starting_soon',
        minutesUntil: 15,
      }],
      reminders: [{
        id: 'rem-1',
        title: '汇丰香港卡激活',
        listName: '个人事务',
        dueAt: new Date(fakeNowMs - 20 * 60_000).toISOString(),
        priority: 1,
        highPriority: true,
        timingState: 'overdue',
        minutesUntil: -20,
      }],
      lastSyncedAt: new Date(fakeNowMs).toISOString(),
    }),
    refresh: async () => mockSchedule.peek(),
  }

  const core = createWorkbenchCore({
    store,
    telemetry,
    scheduleProvider: mockSchedule,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    onPetNotice: (p) => { petNotices.push(p); return true },
    logger: silentLogger,
    now,
  })

  try {
    store.updateSettings({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      dailyTodo: {
        enabled: true,
        lifeContext: '工作日 9:30-18:30 专注研发项目；17:30 后重点跟进孩子放学复述与家庭安排。',
        alertUrgentViaPet: true,
      },
    })

    // 先写入 1 条较老的生活领域事项 + 22 条更新更近的研发项目事项（验证生活配额绝不被挤掉）
    store.appendEpisodicEvents({
      source: { id: 'rec:life-1', kind: 'recording', title: '家校沟通录音', version: 1 },
      events: [{ eventId: 'ev:life:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '每天放学抽查孩子英语一般疑问句复述。' }],
    })
    store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [{
          ref: 'd_life',
          name: '子女教育与家校沟通',
          definition: '孩子校内学习与习惯跟进',
          evidence: [{ eventId: 'ev:life:1', quote: '每天放学抽查孩子英语一般疑问句复述。' }],
        }],
        matters: [{
          ref: 'm_life',
          domainRef: 'd_life',
          identityAttrs: { topic: '孩子英语复述' },
          title: '三年级孩子英语学习与习惯跟进',
          summary: '每天放学抽查孩子复述课堂所学',
          lifecycleStatus: 'active',
          evidence: [{ eventId: 'ev:life:1', quote: '每天放学抽查孩子英语一般疑问句复述。' }],
        }],
      },
    })
    // 写入 22 条时间更新的研发项目
    fakeNowMs += 1000
    for (let i = 1; i <= 22; i += 1) {
      store.appendEpisodicEvents({
        source: { id: `session:code-${i}`, kind: 'session', title: `研发仓库 ${i}`, version: 1 },
        events: [{ eventId: `ev:code:${i}`, sourceSeq: 1, role: 'user', authority: 'user_direct', content: `推进研发子模块 ${i} 优化。` }],
      })
      store.applyPlan({
        actorAuthority: 'user_direct',
        plan: {
          matters: [{
            ref: `mc_${i}`,
            identityAttrs: { topic: `研发模块_${i}` },
            title: `研发模块 ${i} 迭代`,
            summary: `代码优化 ${i}`,
            lifecycleStatus: 'active',
            evidence: [{ eventId: `ev:code:${i}`, quote: `推进研发子模块 ${i} 优化。` }],
          }],
        },
      })
    }

    // 模拟 2 个实时项目会话：1 个正在等审批（需介入），1 个平稳运行中（应落入方案 A backgroundActive）
    core.dailyTodo.handleSessionEvent(
      { id: 'sess-triage-1', title: 'agent-mesh 协议迁移', cwd: '/Users/dev/agent-mesh' },
      { seq: 1, type: 'approval/asked', data: { tool: 'bash' } },
    )
    core.dailyTodo.handleSessionEvent(
      { id: 'sess-smooth-2', title: 'novaMemory 评测脚本', cwd: '/Users/dev/novaMemory' },
      { seq: 1, type: 'turn/start', data: {} },
    )

    // 会话进入审批阻塞应立即触发 1 次高紧迫宠物提醒（不重复）
    assert.ok(petNotices.some((n) => n.sessionId === 'sess-triage-1'), '阻塞等待审批的会话应立即联动桌面宠物轻提醒')

    // 触发一次全局下一步重算
    const res = await core.refreshDailyTodos({ force: true })
    assert.equal(res.ok, true)
    assert.equal(res.modelCalled, true)

    // 校验 Prompt 同时包含生活事项、个人节奏说明、日历事件、过期提醒与项目会话态势
    assert.equal(lastPrompt.includes('三年级孩子英语学习与习惯跟进'), true, '生活领域事项必须独立配额保留，不能被 22 条研发项目挤掉')
    assert.equal(lastPrompt.includes('17:30 后重点跟进孩子放学复述'), true, '个人与生活节奏说明应注入 Prompt')
    assert.equal(lastPrompt.includes('下午架构评审'), true, '本机日历日程应注入 Prompt')
    assert.equal(lastPrompt.includes('汇丰香港卡激活'), true, '本机过期提醒应注入 Prompt')
    assert.equal(lastPrompt.includes('agent-mesh 协议迁移'), true, '活跃项目会话应注入 Prompt')

    const snap = core.snapshot().dailyTodo
    const plan = snap.nextStepPlan
    assert.ok(plan)
    assert.equal(plan.situationSummary.includes('审批'), true)
    assert.equal(plan.recommendations.some((r) => r.sessionId === 'sess-triage-1' && r.urgency === 'now'), true, '需审批会话应升格进下一步建议 now')
    assert.equal(plan.recommendations.some((r) => r.category === 'life' && r.title.includes('孩子英语')), true, '生活建议应进入统一推荐列表')
    assert.equal(plan.recommendations.some((r) => r.sourceChannel === 'calendar' && r.urgency === 'now'), true, '15 分钟后开始的日历事件应进入 now')
    assert.equal(plan.recommendations.some((r) => r.sourceChannel === 'reminder' && r.urgency === 'now'), true, '过期提醒应进入 now')

    // 方案 A：平稳运行中的会话只放在 backgroundActive，不混入 recommendations 干扰注意力
    assert.equal(plan.backgroundActive.some((b) => b.sessionId === 'sess-smooth-2'), true, '平稳运行会话应归入后台运行中')
    assert.equal(plan.recommendations.some((r) => r.sessionId === 'sess-smooth-2'), false, '平稳运行会话不得打扰下一步建议区')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S7: 今日下一步有界两轮按需下钻 + SQLite 版本水印缓存防重复 + 负缓存 + 水印失效 + Schema v13→v14 迁移', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-next-step-s7-'))
  const dbPath = join(dir, 'workbench.sqlite')
  let fakeNowMs = Date.parse('2026-12-29T16:30:00+08:00')

  // 1) 验证 Schema v13 -> v14 无损原地迁移（保留旧表、建 daily_todo_drilldown_cache）
  const seedStore = createMemoryStore({ filePath: dbPath, logger: silentLogger, now: () => fakeNowMs })
  seedStore.appendEpisodicEvents({
    source: { id: 'session:v13-keep', kind: 'session', title: '保留旧会话', version: 1 },
    events: [{ eventId: 'ev:v13:keep', sourceSeq: 1, role: 'user', authority: 'user_direct', content: 'v13 历史事件完整保留。' }],
  })
  seedStore.close()
  const rawDb = new DatabaseSync(dbPath)
  rawDb.exec(`
    DROP TABLE IF EXISTS daily_todo_drilldown_cache;
    PRAGMA user_version = 13;
  `)
  rawDb.close()

  assert.equal(WORKBENCH_SCHEMA_VERSION, 14)
  const store = createMemoryStore({ filePath: dbPath, logger: silentLogger, now: () => fakeNowMs })
  assert.equal(existsSync(`${dbPath}.v13.bak`), true, 'v13→v14 迁移前应自动备份 .v13.bak')
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 14)
  assert.ok(store.getSource('session:v13-keep'), '迁移后不得丢失历史数据')

  // 1b) 验证 createFeishuSourceProvider.fetchChatHistory 真实只读拉取与缺权限短路
  let feishuCliHistoryCalls = 0
  const realFeishuProv = createFeishuSourceProvider({
    binPath: '/fake/lark-cli',
    now: () => fakeNowMs,
    logger: silentLogger,
    execFileImpl: async (_bin, args) => {
      if (args[0] === 'im' && args[1] === '+chat-messages-list') {
        feishuCliHistoryCalls += 1
        if (args.includes('oc_scope_err')) {
          const err = new Error('missing scope')
          err.stdout = JSON.stringify({
            ok: false,
            error: {
              type: 'missing_scope',
              permission_violations: [{ scope: 'im:message.group_msg:get_as_user' }],
            },
          })
          throw err
        }
        return {
          stdout: JSON.stringify({
            data: {
              messages: [
                { message_id: 'om_h2', msg_type: 'text', create_time: new Date(fakeNowMs - 5 * 60_000).toISOString(), sender: { id: 'ou_a', name: '王总' }, content: JSON.stringify({ text: '那就今天五点前发版' }) },
                { message_id: 'om_h1', msg_type: 'text', create_time: new Date(fakeNowMs - 20 * 60_000).toISOString(), sender: { id: 'ou_b', name: '李工' }, content: JSON.stringify({ text: '灰度指标全部正常' }) },
              ],
            },
          }),
        }
      }
      throw new Error(`unexpected call: ${args.join(' ')}`)
    },
  })
  const histOk = await realFeishuProv.fetchChatHistory('oc_hist_1')
  assert.equal(histOk.ok, true)
  assert.equal(histOk.status, 'ok')
  assert.equal(histOk.messages.length, 2)
  assert.equal(histOk.messages[0].messageId, 'om_h1', '历史消息应按时间从旧到新排列')
  const histScopeErr = await realFeishuProv.fetchChatHistory('oc_scope_err')
  assert.equal(histScopeErr.ok, false)
  assert.equal(histScopeErr.reason, 'scope_required')
  const callsBeforeShortCircuit = feishuCliHistoryCalls
  const histShortCircuit = await realFeishuProv.fetchChatHistory('oc_hist_2')
  assert.equal(histShortCircuit.reason, 'scope_required')
  assert.equal(feishuCliHistoryCalls, callsBeforeShortCircuit, '已标记缺权限后应直接短路不再调用 lark-cli')

  store.updateSettings({
    provider: 'mock-provider',
    model: 'mock-model',
    dailyTodo: {
      enabled: true,
      includeAppleCalendar: false,
      includeAppleReminders: false,
      includeFeishuCalendar: true,
      includeFeishuIm: true,
    },
  })

  // 2) 准备 4 类可下钻素材 + 1 条不可下钻的平稳运行后台会话
  // 2a) 卡住等待介入的会话（允许下钻）与平稳运行会话（禁止下钻）
  store.appendEpisodicEvents({
    source: { id: 'session:ses_stuck', kind: 'session', title: '网关灰度卡点排查', version: 1 },
    events: [
      { eventId: 'ev:ses:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '排查私有化网关灰度超时原因', occurredAt: '2026-12-29T07:00:00.000Z' },
      { eventId: 'ev:ses:2', sourceSeq: 2, role: 'assistant', authority: 'assistant_statement', content: '已定位到上游连接池耗尽，备选方案 A 改池上限，方案 B 启用熔断降级，等你拍板。', occurredAt: '2026-12-29T08:10:00.000Z' },
    ],
  })
  store.createDailyTodo({
    day: '2026-12-29',
    bucket: 'in_progress',
    origin: 'session',
    title: '网关灰度卡点排查',
    status: 'waiting',
    phaseText: '等待确认方案',
    needsAttention: true,
    sessionId: 'ses_stuck',
    workspacePath: dir,
  })
  store.createDailyTodo({
    day: '2026-12-29',
    bucket: 'in_progress',
    origin: 'session',
    title: '后台全量回归测试跑批',
    status: 'in_progress',
    phaseText: '运行测试中',
    needsAttention: false,
    sessionId: 'ses_smooth',
    workspacePath: dir,
  })

  // 2b) 事项档案 + 证据
  store.appendEpisodicEvents({
    source: { id: 'recording:voice-1', kind: 'recording', title: '下午项目例会录音', version: 1 },
    events: [
      { eventId: 'ev:mat:alpha:1', sourceSeq: 1, role: '王经理', authority: 'user_direct', content: '客户要求周四前定下私有化部署报价边界。', occurredAt: '2026-12-29T06:00:00.000Z' },
      { eventId: 'ev:mat:alpha:2', sourceSeq: 2, role: '李工', authority: 'user_direct', content: '如果不含双活容灾，交付周期可以压缩到两周。', occurredAt: '2026-12-29T06:05:00.000Z' },
    ],
  })
  const planRes = store.applyPlan({
    actorAuthority: 'user_direct',
    plan: {
      domains: [{
        ref: 'd_deliv',
        name: '私有化交付',
        definition: '医院与政企私有化部署项目',
        evidence: [{ eventId: 'ev:mat:alpha:1', quote: '客户要求周四前定下私有化部署报价边界。' }],
      }],
      matters: [{
        ref: 'm_alpha',
        domainRef: 'd_deliv',
        identityAttrs: { topic: '医院私有化报价方案' },
        title: '医院私有化报价方案',
        summary: '待拍板报价范围',
        lifecycleStatus: 'active',
        evidence: [{ eventId: 'ev:mat:alpha:1', quote: '客户要求周四前定下私有化部署报价边界。' }],
      }],
      claims: [
        {
          subjectKind: 'matter',
          subjectRef: 'm_alpha',
          claimKind: 'fact',
          attribute: '截止时间',
          value: '本周四前',
          evidence: [{ eventId: 'ev:mat:alpha:1', quote: '客户要求周四前定下私有化部署报价边界。' }],
        },
        {
          subjectKind: 'matter',
          subjectRef: 'm_alpha',
          claimKind: 'decision',
          attribute: '容灾范围',
          value: '去掉双活可两周交付',
          evidence: [{ eventId: 'ev:mat:alpha:2', quote: '如果不含双活容灾，交付周期可以压缩到两周。' }],
        },
      ],
    },
  })
  assert.equal(planRes.ok, true)
  const matAlphaId = store.listMatters().find((m) => m.title === '医院私有化报价方案')?.matterId
  assert.ok(matAlphaId)
  const epRes = store.createEpisode({
    sourceId: 'recording:voice-1',
    fromSeq: 1,
    toSeq: 2,
    episodeKind: 'meeting',
    title: '下午项目例会录音',
    summary: '讨论了医院私有化报价与工期边界',
    eventIds: ['ev:mat:alpha:1', 'ev:mat:alpha:2'],
    startedAt: '2026-12-29T06:00:00.000Z',
    endedAt: '2026-12-29T06:15:00.000Z',
  })
  const epVoiceId = epRes?.episode?.episodeId
  assert.ok(epVoiceId)

  // 2c) 飞书数据源：一个有多条上下文的群聊 + 一个仅 1 条消息的空洞单聊（验证负缓存）
  let groupLatestMsgId = 'om_grp_2'
  let groupLatestText = '就按刚才说的办吧，@你 确认一下'
  const historyCallsByChat = new Map()
  const feishuProvider = {
    peek: () => ({
      available: true,
      status: 'authorized',
      calendarStatus: 'authorized',
      imStatus: 'authorized',
      userName: 'Vian',
      openId: 'ou_me',
      missingScopes: [],
      events: [],
      conversations: [
        {
          chatId: 'oc_group_1',
          name: '发版协调群',
          chatMode: 'group',
          lastMessageId: groupLatestMsgId,
          lastMessageAt: new Date(fakeNowMs - 10 * 60_000).toISOString(),
          lastSenderName: '周明',
          lastSenderIsSelf: false,
          lastMessageText: groupLatestText,
          mentionedMe: true,
          awaitingMyReply: true,
          recentMessages: [],
        },
        {
          chatId: 'oc_dm_empty',
          name: '赵六',
          chatMode: 'p2p',
          lastMessageId: 'om_empty_1',
          lastMessageAt: new Date(fakeNowMs - 25 * 60_000).toISOString(),
          lastSenderName: '赵六',
          lastSenderIsSelf: false,
          lastMessageText: '在吗',
          mentionedMe: false,
          awaitingMyReply: true,
          recentMessages: [],
        },
      ],
    }),
    refresh: async () => feishuProvider.peek(),
    fetchChatHistory: async (chatId) => {
      historyCallsByChat.set(chatId, (historyCallsByChat.get(chatId) ?? 0) + 1)
      if (chatId === 'oc_group_1') {
        const msgs = [
          { messageId: 'om_grp_1', senderName: '产品A', isSelf: false, mentionedMe: false, text: '今晚 20:00 前必须冻结 v2.4 发版清单，否则延迟到下周。', createTime: new Date(fakeNowMs - 25 * 60_000).toISOString() },
          { messageId: 'om_grp_2', senderName: '周明', isSelf: false, mentionedMe: true, text: '就按刚才说的办吧，@你 确认一下', createTime: new Date(fakeNowMs - 10 * 60_000).toISOString() },
        ]
        if (groupLatestMsgId === 'om_grp_3') {
          msgs.push({ messageId: 'om_grp_3', senderName: '周明', isSelf: false, mentionedMe: true, text: '补充：测试同学反馈还要加一条回滚演练确认。', createTime: new Date(fakeNowMs - 2 * 60_000).toISOString() })
        }
        return { ok: true, status: 'ok', chatId, lastMessageId: groupLatestMsgId, messages: msgs }
      }
      if (chatId === 'oc_dm_empty') {
        return {
          ok: true,
          status: 'exhausted',
          chatId,
          lastMessageId: 'om_empty_1',
          messages: [
            { messageId: 'om_empty_1', senderName: '赵六', isSelf: false, mentionedMe: false, text: '在吗', createTime: new Date(fakeNowMs - 25 * 60_000).toISOString() },
          ],
        }
      }
      return { ok: false, status: 'unavailable', reason: 'not_found', messages: [] }
    },
    clearCache() {},
  }

  const scheduleProvider = {
    peek: () => ({ supported: false, events: [], reminders: [] }),
    refresh: async () => ({ supported: false, events: [], reminders: [] }),
    clearCache() {},
  }

  // 3) 模拟 LLM 行为脚本：按阶段验证两轮下钻、缓存复用、重复拦截、水印失效
  const llmCalls = []
  let scenarioPhase = 'run1'
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now: () => fakeNowMs,
    transport: async ({ system, prompt }) => {
      llmCalls.push({ phase: scenarioPhase, system, prompt })
      const idxInPhase = llmCalls.filter((c) => c.phase === scenarioPhase).length
      let payload = {}
      if (scenarioPhase === 'run1' && idxInPhase === 1) {
        // 首轮故意申请 5 项（含 1 项平稳运行会话 ses_smooth 不可下钻、4 项合法目标测试最多 3 项封顶）
        payload = {
          situationSummary: '需要先补查几条模糊线索',
          drilldownRequests: [
            { targetKind: 'session', targetId: 'ses_smooth', reason: '不该被允许下钻平稳后台会话' },
            { targetKind: 'feishu_chat', targetId: 'oc_group_1', reason: '看清发版群前因后果' },
            { targetKind: 'feishu_chat', targetId: 'oc_dm_empty', reason: '看清赵六找我什么事' },
            { targetKind: 'session', targetId: 'ses_stuck', reason: '查看网关灰度卡点备选方案' },
            { targetKind: 'matter', targetId: matAlphaId, reason: '超出单次3项上限，应延后' },
          ],
        }
      } else if (scenarioPhase === 'run1' && idxInPhase === 2) {
        payload = {
          situationSummary: '已补齐发版群与网关灰度上下文，建议优先拍板发版清单与灰度方案',
          recommendations: [
            {
              sessionId: 'ses_stuck',
              category: 'work',
              sourceChannel: 'session',
              urgency: 'now',
              title: '在网关灰度会话中拍板方案 A/B',
              whyNow: '已定位连接池耗尽，等待确认改池上限或熔断降级',
              nextStep: '打开会话回复确认采用方案 A 或方案 B',
              actionKind: 'open_session',
              priority: 3,
              needsAttention: true,
              evidenceIds: ['ev:ses:2'],
            },
            {
              category: 'work',
              sourceChannel: 'feishu_im',
              urgency: 'now',
              title: '回复发版协调群确认今晚 20:00 前 v2.4 发版清单',
              whyNow: '周明 @你 催确认，今晚 20:00 冻结窗口',
              nextStep: '在发版协调群回复确认 v2.4 冻结清单',
              actionKind: 'ask_assistant',
              priority: 3,
              needsAttention: true,
            },
          ],
          // 第 2 轮即使模型试图再塞 drilldownRequests，系统也绝不再跑第 3 轮
          drilldownRequests: [{ targetKind: 'matter', targetId: matAlphaId, reason: '不应触发第3轮' }],
        }
      } else if (scenarioPhase === 'run2_duplicate_blocked') {
        // Run 2：同一水印下即使模型顽固重复申请 oc_group_1 和 oc_dm_empty，代码层应直接拦下、0 外部拉取、1 轮结束
        payload = {
          situationSummary: '沿用已缓存深度明细，直接定稿',
          drilldownRequests: [
            { targetKind: 'feishu_chat', targetId: 'oc_group_1', reason: '重复请求测试' },
            { targetKind: 'feishu_chat', targetId: 'oc_dm_empty', reason: '负缓存重复请求测试' },
          ],
          recommendations: [
            {
              sessionId: 'ses_stuck',
              category: 'work',
              sourceChannel: 'session',
              urgency: 'now',
              title: '拍板网关灰度连接池方案',
              whyNow: '仍处于等待确认状态',
              nextStep: '进入会话回复方案选择',
              actionKind: 'open_session',
              priority: 3,
              needsAttention: true,
            },
          ],
        }
      } else if (scenarioPhase === 'run3_watermark_changed' && idxInPhase === 1) {
        // Run 3：oc_group_1 来了新消息（水印变化），连同 matAlphaId 与 epVoiceId 一起下钻
        payload = {
          situationSummary: '发版群有新消息，补查并查看报价事项与例会原文',
          drilldownRequests: [
            { targetKind: 'feishu_chat', targetId: 'oc_group_1', reason: '拉取新消息上下文' },
            { targetKind: 'matter', targetId: matAlphaId, reason: '查看报价分歧断言与证据' },
            { targetKind: 'episode', targetId: epVoiceId, reason: '查看例会录音逐字细节' },
          ],
        }
      } else {
        payload = {
          situationSummary: '已结合新消息与报价档案更新最终建议',
          recommendations: [
            {
              matterId: matAlphaId,
              category: 'work',
              sourceChannel: 'matter',
              urgency: 'now',
              title: '确认医院私有化报价是否去除双活以压缩至两周',
              whyNow: '周四前截止且方案存在双活范围分歧',
              nextStep: '拍板容灾范围并同步给王经理',
              actionKind: 'resolve_matter',
              priority: 3,
              needsAttention: true,
              evidenceIds: ['ev:mat:alpha:2'],
            },
          ],
        }
      }
      return {
        text: JSON.stringify(payload),
        usage: { inputTokens: 200, outputTokens: 120 },
        model: { provider: 'mock-provider', model: 'mock-model' },
      }
    },
  })

  const core = createWorkbenchCore({
    store,
    telemetry,
    scheduleProvider,
    feishuProvider,
    orchestrator: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    defaultAssistantWorkspace: dir,
    logger: silentLogger,
    now: () => fakeNowMs,
  })

  try {
    // ── Run 1：验证有界两轮（单次 ≤ 3 项、过滤平稳会话、第 2 轮封顶、写缓存含负缓存）
    const r1 = await core.refreshDailyTodos({ force: true })
    assert.equal(r1.ok, true)
    assert.equal(r1.run.summary.drilldown.passes, 2, 'Run 1 应精确执行 2 轮（绝不超过 2 轮）')
    assert.equal(r1.run.summary.drilldown.fetchedCount, 3, '单次最多下钻 3 项（mat:alpha 超上限延后）')
    assert.equal(r1.run.summary.drilldown.rejectedInvalidCount, 1, '平稳运行的 ses_smooth 应被拒绝下钻')
    assert.equal(historyCallsByChat.get('oc_group_1'), 1)
    assert.equal(historyCallsByChat.get('oc_dm_empty'), 1)
    const run1Calls = llmCalls.filter((c) => c.phase === 'run1')
    assert.equal(run1Calls.length, 2, '总模型调用严格封顶 2 轮')
    const drillSection1 = run1Calls[0].prompt.split('## 12. 可按需下钻清单')[1] || ''
    assert.doesNotMatch(drillSection1, /session:ses_smooth/u, '平稳后台会话不得出现在可下钻清单')
    assert.match(run1Calls[1].prompt, /今晚 20:00 前必须冻结 v2\.4 发版清单/u, '第 2 轮提示词必须注入飞书下钻上下文')
    assert.match(run1Calls[1].prompt, /已定位到上游连接池耗尽/u, '第 2 轮提示词必须注入卡住会话的近期交互')
    assert.match(run1Calls[1].system, /严禁再输出 `drilldownRequests`/u, '第 2 轮系统提示必须禁止继续下钻')

    // 验证 SQLite 持久化缓存（含负缓存 exhausted）
    const cachedGroup = store.getDrilldownCache('feishu_chat', 'oc_group_1', { nowMs: fakeNowMs })
    const cachedEmpty = store.getDrilldownCache('feishu_chat', 'oc_dm_empty', { nowMs: fakeNowMs })
    assert.equal(cachedGroup?.status, 'ok')
    assert.equal(cachedEmpty?.status, 'exhausted', '仅 1 条消息的对话应落盘 exhausted 负缓存')
    assert.equal(store.getDrilldownCache('matter', matAlphaId, { nowMs: fakeNowMs }), null, '超上限未拉取项不应写缓存')

    // ── Run 2：同水印强刷 -> 预注入缓存 + 拦截重复下钻（0 外部拉取、1 轮完成）
    scenarioPhase = 'run2_duplicate_blocked'
    const r2 = await core.refreshDailyTodos({ force: true })
    assert.equal(r2.ok, true)
    assert.equal(r2.run.summary.drilldown.passes, 1, '同版本已缓存且有推荐结果时应 1 轮直接完成')
    assert.equal(r2.run.summary.drilldown.fetchedCount, 0, '同水印严禁重复下钻拉取')
    assert.equal(r2.run.summary.drilldown.blockedDuplicateCount, 2, '重复申请的 ok 与 exhausted 缓存项均应被代码层拦截')
    assert.ok(r2.run.summary.drilldown.cachedInjectedCount >= 2, '已缓存的 ok 明细应直接注入首轮提示词')
    assert.equal(historyCallsByChat.get('oc_group_1'), 1, 'oc_group_1 飞书历史绝不可重复调用')
    assert.equal(historyCallsByChat.get('oc_dm_empty'), 1, 'oc_dm_empty 负缓存命中后绝不可重复调用')
    const run2Prompt = llmCalls.find((c) => c.phase === 'run2_duplicate_blocked').prompt
    assert.match(run2Prompt, /## 11\. 已缓存的深度明细/u)
    assert.match(run2Prompt, /今晚 20:00 前必须冻结 v2\.4 发版清单/u)
    const cachedGroupAfterHit = store.getDrilldownCache('feishu_chat', 'oc_group_1', { nowMs: fakeNowMs })
    assert.ok(cachedGroupAfterHit.hitCount >= 1, '缓存命中应累计 hitCount')

    // ── Run 3：oc_group_1 收到新消息（水印变化）-> 自动失效并重新下钻；同时下钻 matter 与 episode
    scenarioPhase = 'run3_watermark_changed'
    groupLatestMsgId = 'om_grp_3'
    groupLatestText = '补充：测试同学反馈还要加一条回滚演练确认。'
    const r3 = await core.refreshDailyTodos({ force: true })
    assert.equal(r3.ok, true)
    assert.equal(r3.run.summary.drilldown.passes, 2)
    assert.equal(r3.run.summary.drilldown.fetchedCount, 3)
    assert.equal(historyCallsByChat.get('oc_group_1'), 2, '水印变化后应允许重新拉取新消息')
    const run3Calls = llmCalls.filter((c) => c.phase === 'run3_watermark_changed')
    assert.match(run3Calls[1].prompt, /加一条回滚演练确认/u, '水印更新后第 2 轮应拿到最新消息')
    assert.match(run3Calls[1].prompt, /去掉双活可两周交付/u, 'matter 档案下钻应注入分歧断言')
    assert.match(run3Calls[1].prompt, /ev:mat:alpha:2/u, 'episode/matter 下钻应保留真实 evidenceId')
    const snap3 = core.dailyTodo.snapshotSummary()
    const matRec = snap3.nextStepPlan.recommendations.find((r) => r.matterId === matAlphaId)
    assert.ok(matRec, '应生成基于下钻档案的事项建议')
    assert.ok(matRec.evidenceIds.includes('ev:mat:alpha:2'), '下钻发现的 evidenceId 应通过引用白名单校验')

    // ── 4) TTL 过期自动清理（25h 后失效）
    const expiredNowMs = fakeNowMs + 25 * 3_600_000
    assert.equal(store.getDrilldownCache('feishu_chat', 'oc_group_1', { nowMs: expiredNowMs }), null)
    const pruned = store.pruneExpiredDrilldownCache({ nowMs: expiredNowMs })
    assert.ok(pruned.deleted >= 4, '超过 24h 的下钻缓存应可自动清理')
    assert.equal(store.listDrilldownCache({ nowMs: expiredNowMs }).length, 0)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S3: 用户反馈闭环（not_urgent / defer_evening / pin_now / skip）+ HTTP 端点 + 小助理工具 + 跨时段指纹', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-next-step-s3-'))
  let fakeNowMs = Date.parse('2026-12-25T10:15:00+08:00')
  const now = () => fakeNowMs
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })

  let llmCalls = 0
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now,
    transport: async () => {
      llmCalls += 1
      return {
        text: JSON.stringify({
          situationSummary: `第 ${llmCalls} 次评估完成`,
          recommendations: [],
          dropTodoIds: [],
        }),
        usage: { inputTokens: 120, outputTokens: 40 },
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }
    },
  })

  const mockSchedule = {
    supported: true,
    peek: () => ({ supported: true, calendarStatus: 'authorized', remindersStatus: 'authorized', events: [], reminders: [] }),
    refresh: async () => mockSchedule.peek(),
  }

  const core = createWorkbenchCore({
    store,
    telemetry,
    scheduleProvider: mockSchedule,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
    now,
  })
  const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer((req, res) => { void handler(req, res) })

  const tools = new Map()
  const fakeToolsCtx = {
    tools: {
      register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) },
    },
  }
  registerWorkbenchTools(fakeToolsCtx, core)

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}${WORKBENCH_ENDPOINT}`

    store.updateSettings({ provider: 'deepseek', model: 'deepseek-reasoner' })
    store.setBinding({ sessionId: 'ses-assistant-s3', title: '小助理', cwd: join(dir, '.assistant'), dedicated: true })

    // 1) 通过小助理工具分别新建工作任务和生活任务
    const todoTool = tools.get('dsh_assistant_daily_todo')
    const execCtx = { agent: { id: 'ses-assistant-s3' } }
    const workItem = await todoTool.execute({ action: 'add', title: '复核发版脚本', category: 'work', priority: 3 }, execCtx)
    const lifeItem = await todoTool.execute({ action: 'add', title: '预约下周体检', category: 'life', priority: 2 }, execCtx)
    assert.equal(workItem.todo.metadata.category, 'work')
    assert.equal(lifeItem.todo.metadata.category, 'life')

    // 2) 通过 HTTP POST /todos/:id/feedback 标为「不急」→ 立刻从 #1 降权到 later，#1 切换为生活项
    const fbRes = await fetch(`${base}/todos/${encodeURIComponent(workItem.todo.todoId)}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'not_urgent', note: '明天再看' }),
    })
    assert.equal(fbRes.status, 200)
    const fbData = await fbRes.json()
    assert.equal(fbData.ok, true)
    const recsAfter = fbData.dailyTodo.nextStepPlan.recommendations
    assert.equal(recsAfter[0].todoId, lifeItem.todo.todoId, '主建议标为不急后应立刻顺延下一条为首选')
    assert.equal(recsAfter.find((r) => r.todoId === workItem.todo.todoId)?.urgency, 'later')

    // 3) 通过工具反馈 pin_now 与 defer_evening，以及 authorize_schedule 端点
    await todoTool.execute({ action: 'feedback', todoId: workItem.todo.todoId, feedbackAction: 'pin_now' }, execCtx)
    assert.equal(core.snapshot().dailyTodo.nextStepPlan.recommendations[0].todoId, workItem.todo.todoId)

    await todoTool.execute({ action: 'feedback', todoId: workItem.todo.todoId, feedbackAction: 'defer_evening' }, execCtx)
    assert.equal(store.getDailyTodo(workItem.todo.todoId).status, 'snoozed')

    const authRes = await fetch(`${base}/todos/schedule/authorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(authRes.status, 200)
    assert.equal((await authRes.json()).ok, true)

    // 4) 跨时段指纹验证：10:15（上午）首次调用 LLM -> 11:15（仍上午，输入未变）0-LLM 复用 -> 14:15（下午，时段变化）重新评估
    const r1 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(r1.modelCalled, true)
    assert.equal(llmCalls, 1)

    fakeNowMs = Date.parse('2026-12-25T11:15:00+08:00')
    const r2 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(r2.reused, true)
    assert.equal(llmCalls, 1)

    fakeNowMs = Date.parse('2026-12-25T14:15:00+08:00')
    const r3 = await core.dailyTodo.checkHourlySchedule(fakeNowMs)
    assert.equal(r3.modelCalled, true)
    assert.equal(llmCalls, 2, '跨越上午到下午时段时应自动重新评估工作与生活优先级')
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('S5: workbench-feishu-source 自动发现 lark-cli、日历/对话归一化、免打扰降级与两步 OAuth 授权缓存', async () => {
  // 1) 自动发现优先顺序与 nvm 最新版本倒序扫描
  const foundNvm = resolveLarkCliPath({
    env: { PATH: '/usr/bin' },
    homeDir: '/Users/tester',
    platform: 'darwin',
    existsImpl: (p) => p === '/Users/tester/.nvm/versions/node' || p === '/Users/tester/.nvm/versions/node/v26.13.1/bin/lark-cli',
    readdirImpl: () => ['v20.11.0', 'v26.13.1', 'v22.9.0'],
  })
  assert.equal(foundNvm, '/Users/tester/.nvm/versions/node/v26.13.1/bin/lark-cli')

  const foundWin = resolveLarkCliPath({
    env: { PATH: 'C:\\Windows\\System32', APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
    homeDir: 'C:\\Users\\tester',
    platform: 'win32',
    existsImpl: (p) => p === 'C:\\Users\\tester\\AppData\\Roaming\\npm\\lark-cli.cmd',
    readdirImpl: () => [],
  })
  assert.equal(foundWin, 'C:\\Users\\tester\\AppData\\Roaming\\npm\\lark-cli.cmd')

  // 2) 飞书日程归一化：过滤已取消/已拒绝/已结束，保留进行中与即将开始
  const nowMs = Date.parse('2026-12-25T15:40:00+08:00')
  const feishuEvents = normalizeFeishuCalendarEvents({
    data: {
      items: [
        {
          event_id: 'evt_soon',
          summary: '飞书项目周会',
          start_time: { timestamp: String(Math.floor((nowMs + 15 * 60_000) / 1000)) },
          end_time: { timestamp: String(Math.floor((nowMs + 75 * 60_000) / 1000)) },
          location: { name: '飞书会议室' },
          description: '确认下周里程碑',
        },
        {
          event_id: 'evt_cancelled',
          summary: '已取消评审',
          status: 'cancelled',
          start_time: { timestamp: String(Math.floor((nowMs + 20 * 60_000) / 1000)) },
          end_time: { timestamp: String(Math.floor((nowMs + 50 * 60_000) / 1000)) },
        },
        {
          event_id: 'evt_declined',
          summary: '已婉拒分享会',
          rsvp_status: 'declined',
          start_time: { timestamp: String(Math.floor((nowMs + 30 * 60_000) / 1000)) },
          end_time: { timestamp: String(Math.floor((nowMs + 60 * 60_000) / 1000)) },
        },
      ],
    },
  }, nowMs)
  assert.equal(feishuEvents.length, 1)
  assert.equal(feishuEvents[0].title, '飞书项目周会')
  assert.equal(feishuEvents[0].timingState, 'starting_soon')
  assert.equal(feishuEvents[0].source, 'feishu')

  // 3) 飞书对话归一化：识别单聊待回复、群聊 @我 待回复、自己已回复
  const p2pPending = normalizeFeishuChatMessages(
    { chat_id: 'oc_p2p_1', name: '张总', chat_mode: 'p2p' },
    {
      data: {
        messages: [
          {
            message_id: 'om_1',
            msg_type: 'text',
            create_time: new Date(nowMs - 20 * 60_000).toISOString(),
            sender: { id: 'ou_zhang', name: '张总' },
            content: JSON.stringify({ text: '医院整包方案下午方便确认一下边界吗？' }),
          },
        ],
      },
    },
    { selfOpenId: 'ou_me', nowMs },
  )
  assert.equal(p2pPending.awaitingMyReply, true)
  assert.equal(p2pPending.lastSenderIsSelf, false)

  const p2pReplied = normalizeFeishuChatMessages(
    { chat_id: 'oc_p2p_2', name: '李明', chat_mode: 'p2p' },
    {
      data: {
        messages: [
          {
            message_id: 'om_2',
            msg_type: 'text',
            create_time: new Date(nowMs - 10 * 60_000).toISOString(),
            sender: { id: 'ou_me', name: '我' },
            content: JSON.stringify({ text: '好的，晚点发你' }),
          },
        ],
      },
    },
    { selfOpenId: 'ou_me', nowMs },
  )
  assert.equal(p2pReplied.awaitingMyReply, false)

  const groupMention = normalizeFeishuChatMessages(
    { chat_id: 'oc_grp_1', name: '算力网核心群', chat_mode: 'group' },
    {
      data: {
        messages: [
          {
            message_id: 'om_3',
            msg_type: 'text',
            create_time: new Date(nowMs - 30 * 60_000).toISOString(),
            sender: { id: 'ou_dev', name: '研发A' },
            mentions: [{ id: 'ou_me', name: '我' }],
            content: JSON.stringify({ text: '@我 请帮忙拍板一下 V3.2 发布窗口' }),
          },
        ],
      },
    },
    { selfOpenId: 'ou_me', nowMs },
  )
  assert.equal(groupMention.mentionedMe, true)
  assert.equal(groupMention.awaitingMyReply, true)

  // 4) Split-Flow OAuth + 免打扰缺失权限自动降级 + 缓存命中
  let loggedIn = false
  let calls = 0
  let muteFallbackHit = false
  const provider = createFeishuSourceProvider({
    binPath: '/fake/lark-cli',
    now: () => nowMs,
    cacheTtlMs: 300_000,
    logger: silentLogger,
    execFileImpl: async (_bin, args) => {
      calls += 1
      if (args[0] === 'auth' && args[1] === 'status') {
        return {
          stdout: JSON.stringify({
            brand: 'feishu',
            identities: {
              user: loggedIn
                ? { status: 'ready', available: true, userName: 'Vian', openId: 'ou_me' }
                : { status: 'missing', available: false },
            },
          }),
        }
      }
      if (args[0] === 'auth' && args[1] === 'login' && args.includes('--no-wait')) {
        return {
          stdout: JSON.stringify({
            verification_uri_complete: 'https://open.feishu.cn/device?code=ABC123',
            device_code: 'dev_code_1',
            expires_in: 300,
          }),
        }
      }
      if (args[0] === 'auth' && args[1] === 'login' && args.includes('--device-code')) {
        loggedIn = true
        return { stdout: JSON.stringify({ ok: true }) }
      }
      if (args[0] === 'calendar' && args[1] === '+agenda') {
        return {
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  event_id: 'evt_1',
                  summary: '飞书产品同步会',
                  start_time: { timestamp: String(Math.floor((nowMs + 15 * 60_000) / 1000)) },
                  end_time: { timestamp: String(Math.floor((nowMs + 60 * 60_000) / 1000)) },
                },
              ],
            },
          }),
        }
      }
      if (args[0] === 'im' && args[1] === '+chat-list') {
        if (args.includes('--exclude-muted')) {
          muteFallbackHit = true
          const err = new Error('missing scope im:chat.user_setting:read')
          err.stderr = '{"ok":false,"error":{"missing_scopes":["im:chat.user_setting:read"]}}'
          throw err
        }
        return {
          stdout: JSON.stringify({
            data: {
              chats: [{ chat_id: 'oc_p2p_1', name: '张总', chat_mode: 'p2p', chat_status: 'normal' }],
            },
          }),
        }
      }
      if (args[0] === 'im' && args[1] === '+chat-messages-list') {
        return {
          stdout: JSON.stringify({
            data: {
              messages: [
                {
                  message_id: 'om_1',
                  msg_type: 'text',
                  create_time: new Date(nowMs - 15 * 60_000).toISOString(),
                  sender: { id: 'ou_zhang', name: '张总' },
                  content: JSON.stringify({ text: '请确认一下最新接口清单' }),
                },
              ],
            },
          }),
        }
      }
      throw new Error(`unexpected lark-cli call: ${args.join(' ')}`)
    },
  })

  const s0 = await provider.refresh()
  assert.equal(s0.available, true)
  assert.equal(s0.status, 'login_required')

  const started = await provider.startLogin()
  assert.equal(started.ok, true)
  assert.equal(started.verificationUrl, 'https://open.feishu.cn/device?code=ABC123')
  assert.equal(provider.peek().pendingAuth?.deviceCode, 'dev_code_1')

  const completed = await provider.completeLogin({ deviceCode: started.deviceCode })
  assert.equal(completed.ok, true)
  assert.equal(muteFallbackHit, true, '缺少免打扰过滤权限时应自动降级并成功拉取活跃对话')
  assert.equal(completed.feishu.status, 'authorized')
  assert.equal(completed.feishu.userName, 'Vian')
  assert.equal(completed.feishu.events.length, 1)
  assert.equal(completed.feishu.conversations.length, 1)
  assert.equal(completed.feishu.conversations[0].awaitingMyReply, true)

  const callsAfterSync = calls
  await provider.refresh()
  assert.equal(calls, callsAfterSync, 'TTL 内刷新应直接命中缓存')

  // 5) 回归：兼容 lark-cli calendar +agenda 返回 start_time.datetime/end_time.datetime，并在 im +chat-messages-list
  //    非零退出报 missing_scope（含 contact:user.base:readonly）时正确提取 missingScopes 与 imStatus='scope_required'
  const dtEvents = normalizeFeishuCalendarEvents(
    {
      ok: true,
      data: [
        {
          event_id: 'evt_ended_dt',
          summary: '已结束早会',
          start_time: { datetime: new Date(nowMs - 180 * 60_000).toISOString(), timezone: 'Asia/Shanghai' },
          end_time: { datetime: new Date(nowMs - 60 * 60_000).toISOString(), timezone: 'Asia/Shanghai' },
        },
        {
          event_id: 'evt_soon_dt',
          summary: '下午评审会',
          start_time: { datetime: new Date(nowMs + 20 * 60_000).toISOString(), timezone: 'Asia/Shanghai' },
          end_time: { datetime: new Date(nowMs + 80 * 60_000).toISOString(), timezone: 'Asia/Shanghai' },
        },
      ],
    },
    nowMs,
  )
  assert.equal(dtEvents.length, 1, '已结束的 datetime 格式日程必须被过滤')
  assert.equal(dtEvents[0].id, 'feishu:evt_soon_dt')
  assert.equal(dtEvents[0].timingState, 'starting_soon')
  assert.ok(dtEvents[0].startAt && dtEvents[0].endAt)

  let msgCalls = 0
  const scopeProvider = createFeishuSourceProvider({
    binPath: '/fake/lark-cli',
    now: () => nowMs,
    logger: silentLogger,
    execFileImpl: async (_bin, args) => {
      if (args[0] === 'auth' && args[1] === 'status') {
        return { stdout: JSON.stringify({ brand: 'feishu', identities: { user: { status: 'ready', available: true, userName: 'Vian', openId: 'ou_me' } } }) }
      }
      if (args[0] === 'calendar' && args[1] === '+agenda') {
        return { stdout: JSON.stringify({ ok: true, data: [] }) }
      }
      if (args[0] === 'im' && args[1] === '+chat-list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            data: {
              chats: [
                { chat_id: 'oc_1', name: 'A', chat_mode: 'p2p', chat_status: 'normal' },
                { chat_id: 'oc_2', name: 'B', chat_mode: 'group', chat_status: 'normal' },
              ],
            },
          }),
        }
      }
      if (args[0] === 'im' && args[1] === '+chat-messages-list') {
        msgCalls += 1
        const err = new Error('missing scope')
        err.stdout = JSON.stringify({
          ok: false,
          error: {
            type: 'authorization',
            subtype: 'missing_scope',
            missing_scopes: ['im:message.group_msg:get_as_user', 'im:message.p2p_msg:get_as_user', 'im:message.reactions:read', 'contact:user.base:readonly'],
          },
        })
        throw err
      }
      if (args[0] === 'auth' && args[1] === 'login') {
        const scopeIdx = args.indexOf('--scope')
        const requested = String(args[scopeIdx + 1] || '')
        assert.match(requested, /im:message\.p2p_msg:get_as_user/u)
        assert.match(requested, /im:message\.group_msg:get_as_user/u)
        assert.match(requested, /contact:user\.base:readonly/u)
        return { stdout: JSON.stringify({ verification_uri_complete: 'https://open.feishu.cn/device?code=XYZ', device_code: 'dc_2', expires_in: 300 }) }
      }
      throw new Error(`unexpected: ${args.join(' ')}`)
    },
  })
  const scopedRes = await scopeProvider.refresh({ includeCalendar: true, includeIm: true, force: true })
  assert.equal(scopedRes.imStatus, 'scope_required')
  assert.ok(scopedRes.missingScopes.includes('im:message.p2p_msg:get_as_user'))
  assert.ok(scopedRes.missingScopes.includes('contact:user.base:readonly'))
  assert.ok(msgCalls >= 1)
  const relogin = await scopeProvider.startLogin({ includeCalendar: true, includeIm: true })
  assert.equal(relogin.ok, true)
})

test('S6: 飞书日历去重、待回复飞书对话融入下一步建议、宠物临近提醒、HTTP 路由与小助理工具闭环', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-feishu-next-'))
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  store.updateSettings({
    provider: 'mock-provider',
    model: 'mock-model',
    timezone: 'Asia/Shanghai',
  })

  const fakeNowMs = Date.parse('2026-12-25T15:40:00+08:00')
  let capturedPrompt = ''
  const petNotices = []

  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    now: () => fakeNowMs,
    transport: async ({ prompt }) => {
      capturedPrompt = prompt
      return {
        text: JSON.stringify({
          situationSummary: '下午先开飞书评审并回复张总单聊。',
          recommendations: [],
          dropTodoIds: [],
        }),
        usage: { inputTokens: 120, outputTokens: 60 },
        model: { provider: 'mock-provider', model: 'mock-model' },
      }
    },
  })

  // 本机 macOS 日历与飞书日历里有一条同名同时间的重复会议（应自动去重）+ 飞书独有一条即将开始的会议
  const dupStart = new Date(fakeNowMs + 60 * 60_000).toISOString()
  const dupEnd = new Date(fakeNowMs + 120 * 60_000).toISOString()
  const feishuImminentStart = new Date(fakeNowMs + 12 * 60_000).toISOString()
  const feishuImminentEnd = new Date(fakeNowMs + 42 * 60_000).toISOString()

  const scheduleProvider = {
    supported: true,
    peek: () => ({
      supported: true,
      calendarStatus: 'authorized',
      remindersStatus: 'authorized',
      events: [
        {
          id: 'apple-dup',
          title: '产品与研发周会',
          calendarName: '工作',
          startAt: dupStart,
          endAt: dupEnd,
          isAllDay: false,
          timingState: 'later_today',
          minutesUntil: 60,
        },
      ],
      reminders: [],
      lastSyncedAt: new Date(fakeNowMs).toISOString(),
      error: null,
    }),
    refresh: async () => scheduleProvider.peek(),
    clearCache() {},
  }

  let feishuState = {
    available: true,
    binPath: '/fake/lark-cli',
    status: 'login_required',
    calendarStatus: 'login_required',
    imStatus: 'login_required',
    userName: '',
    openId: '',
    brand: 'feishu',
    missingScopes: [],
    pendingAuth: null,
    events: [],
    conversations: [],
    lastSyncedAt: new Date(fakeNowMs).toISOString(),
    error: null,
  }

  const feishuProvider = {
    peek: () => feishuState,
    refresh: async () => feishuState,
    startLogin: async () => {
      feishuState = {
        ...feishuState,
        pendingAuth: {
          verificationUrl: 'https://open.feishu.cn/device?code=XYZ',
          deviceCode: 'dc_xyz',
          scopes: ['calendar:calendar.event:read', 'im:chat:read', 'im:message:readonly'],
          expiresAt: new Date(fakeNowMs + 300_000).toISOString(),
        },
      }
      return { ok: true, verificationUrl: feishuState.pendingAuth.verificationUrl, deviceCode: 'dc_xyz', expiresIn: 300, feishu: feishuState }
    },
    completeLogin: async () => {
      feishuState = {
        ...feishuState,
        status: 'authorized',
        calendarStatus: 'authorized',
        imStatus: 'authorized',
        userName: 'Vian',
        openId: 'ou_me',
        pendingAuth: null,
        events: [
          {
            id: 'feishu:evt_dup',
            title: '产品与研发周会',
            calendarName: '飞书日历',
            source: 'feishu',
            startAt: dupStart,
            endAt: dupEnd,
            isAllDay: false,
            timingState: 'later_today',
            minutesUntil: 60,
          },
          {
            id: 'feishu:evt_soon',
            title: '飞书客户对齐会',
            calendarName: '飞书日历',
            source: 'feishu',
            startAt: feishuImminentStart,
            endAt: feishuImminentEnd,
            isAllDay: false,
            location: '飞书视频会议',
            timingState: 'starting_soon',
            minutesUntil: 12,
          },
        ],
        conversations: [
          {
            chatId: 'oc_dm_zhang',
            name: '张总',
            chatMode: 'p2p',
            external: false,
            lastMessageAt: new Date(fakeNowMs - 10 * 60_000).toISOString(),
            lastSenderName: '张总',
            lastSenderIsSelf: false,
            lastMessageText: '请确认下周私有化交付排期',
            mentionedMe: false,
            awaitingMyReply: true,
            recentMessages: [],
          },
        ],
      }
      return { ok: true, feishu: feishuState }
    },
    clearCache() {},
  }

  const core = createWorkbenchCore({
    store,
    telemetry,
    scheduleProvider,
    feishuProvider,
    onPetNotice: (n) => { petNotices.push(n); return true },
    orchestrator: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    defaultAssistantWorkspace: dir,
    logger: silentLogger,
    now: () => fakeNowMs,
  })

  const registeredTools = new Map()
  registerWorkbenchTools({
    tools: {
      register: (def) => { registeredTools.set(def.name, def); return () => registeredTools.delete(def.name) },
    },
  }, core)

  const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}${WORKBENCH_ENDPOINT}`

  try {
    store.setBinding({ sessionId: 'ses-assistant-s6', title: '小助理', cwd: dir, dedicated: true })
    // 1) 通过 HTTP 发起飞书两步 OAuth 授权并完成同步
    const startRes = await fetch(`${baseUrl}/todos/feishu/auth/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(startRes.status, 200)
    const startJson = await startRes.json()
    assert.equal(startJson.ok, true)
    assert.equal(startJson.verificationUrl, 'https://open.feishu.cn/device?code=XYZ')

    // 2) 通过小助理工具完成飞书授权确认
    const tool = registeredTools.get('dsh_assistant_daily_todo')
    const compJson = await tool.execute({ action: 'feishu_auth_complete', deviceCode: 'dc_xyz' }, { agent: { id: 'ses-assistant-s6' } })
    assert.equal(compJson.ok, true)
    assert.equal(compJson.dailyTodo.nextStepPlan.feishuContext.status, 'authorized')

    // 3) 触发评估：验证去重（3 条输入会议去重后为 2 条）、飞书对话浮出、LLM prompt 含飞书材料、宠物收到飞书临近会议提醒
    await core.refreshDailyTodos({ force: true })
    const snap = core.dailyTodo.snapshotSummary()
    assert.equal(snap.nextStepPlan.mergedCalendarEvents.length, 2, '同名同时间的本机与飞书会议应自动去重')
    assert.equal(snap.counts.feishuEvents, 2)
    assert.equal(snap.counts.feishuChatsAwaitingReply, 1)

    const feishuCalRec = snap.nextStepPlan.recommendations.find((r) => r.sourceChannel === 'feishu_calendar' && r.title === '飞书客户对齐会')
    assert.ok(feishuCalRec, '即将开始的飞书会议应进入下一步建议')
    assert.equal(feishuCalRec.urgency, 'now')

    const feishuImRec = snap.nextStepPlan.recommendations.find((r) => r.sourceChannel === 'feishu_im' && r.feishuChatId === 'oc_dm_zhang')
    assert.ok(feishuImRec, '待回复的飞书单聊应自动浮出到下一步建议')
    assert.equal(feishuImRec.actionKind, 'ask_assistant')

    assert.match(capturedPrompt, /飞书客户对齐会/u, 'LLM 提示词应包含飞书日历日程')
    assert.match(capturedPrompt, /张总.*私有化交付排期/u, 'LLM 提示词应包含飞书近期待回复对话')
    assert.ok(petNotices.some((n) => n.title.includes('飞书客户对齐会')), '距开始 ≤20 分钟的飞书会议应触发宠物轻提醒')
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
