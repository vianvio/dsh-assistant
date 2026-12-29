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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  buildCookieHeader,
  createFeishuSourceProvider,
  mergeSetCookies,
  normalizeFeishuCalendarEvents,
  normalizeFeishuChatMessages,
  resolveFeishuLoginBrowser,
} from '../src/workbench-feishu-source.js'
import {
  FEISHU_CMD,
  FEISHU_MESSAGE_TYPE,
  decodeChat,
  decodeFields,
  decodeMessage,
  decodeMessageContent,
  decodePacket,
  encodeBoolField,
  encodeBytesField,
  encodePacket,
  encodeStringField,
  encodeVarintField,
} from '../src/workbench-feishu-proto.js'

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

  // 1b) 验证 createFeishuSourceProvider.fetchChatHistory 基于本机登录态客户端协议只读拉取与过期降级
  const feishuStateDir = join(dir, 'feishu-bridge-s7')
  mkdirSync(feishuStateDir, { recursive: true })
  writeFileSync(join(feishuStateDir, 'cookies.json'), JSON.stringify([
    { name: 'session', value: 'sess_s7', domain: '.feishu.cn' },
    { name: 'sl_session', value: 'sl_s7', domain: '.feishu.cn' },
  ]))
  writeFileSync(join(feishuStateDir, 'session.json'), JSON.stringify({
    tenant: 'https://s7.feishu.cn',
    selfUserId: '90001',
    userName: 'Vian',
    brand: 'feishu',
  }))
  let feishuGwHistoryCalls = 0
  let expireS7Session = false
  const pbOk = (cmd, payload) => {
    const bytes = encodePacket({ cmd, payload, payloadType: 1 })
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [], get: () => null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    }
  }
  const realFeishuProv = createFeishuSourceProvider({
    stateDir: feishuStateDir,
    now: () => fakeNowMs,
    logger: silentLogger,
    fetchImpl: async (url, init = {}) => {
      const u = String(url)
      if (u.includes('/suite/passport/auth/is_logged_in/')) {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => [], get: () => null },
          json: async () => expireS7Session ? { is_logged: false } : { is_logged: true, user: { id: '90001', name: 'Vian' } },
        }
      }
      if (u.includes('/im/gateway/')) {
        const pkt = decodePacket(Buffer.from(init.body))
        if (pkt.cmd === FEISHU_CMD.PULL_CHATS_BY_IDS) {
          const chatBuf = Buffer.concat([
            encodeStringField(1, '7100999'),
            encodeVarintField(2, 2),
            encodeStringField(4, '发版确认群'),
            encodeVarintField(46, 50),
          ])
          const entry = Buffer.concat([encodeStringField(1, '7100999'), encodeBytesField(2, chatBuf)])
          return pbOk(pkt.cmd, encodeBytesField(1, entry))
        }
        if (pkt.cmd === FEISHU_CMD.PULL_MESSAGES_BY_POSITIONS) {
          feishuGwHistoryCalls += 1
          const m1 = Buffer.concat([
            encodeStringField(1, 'om_h1'),
            encodeVarintField(2, FEISHU_MESSAGE_TYPE.TEXT),
            encodeStringField(3, '88002'),
            encodeBytesField(5, encodeStringField(1, '灰度指标全部正常')),
            encodeStringField(10, '7100999'),
            encodeVarintField(13, 49),
            encodeVarintField(62, fakeNowMs - 20 * 60_000),
          ])
          const m2 = Buffer.concat([
            encodeStringField(1, 'om_h2'),
            encodeVarintField(2, FEISHU_MESSAGE_TYPE.TEXT),
            encodeStringField(3, '88001'),
            encodeBytesField(5, encodeStringField(1, '那就今天五点前发版')),
            encodeStringField(10, '7100999'),
            encodeVarintField(13, 50),
            encodeVarintField(62, fakeNowMs - 5 * 60_000),
          ])
          return pbOk(pkt.cmd, Buffer.concat([
            encodeBytesField(1, Buffer.concat([encodeVarintField(1, 50), encodeBytesField(2, m2)])),
            encodeBytesField(1, Buffer.concat([encodeVarintField(1, 49), encodeBytesField(2, m1)])),
          ]))
        }
        if (pkt.cmd === FEISHU_CMD.PULL_CHATTERS_BY_IDS) {
          return pbOk(pkt.cmd, Buffer.concat([
            encodeBytesField(1, Buffer.concat([encodeStringField(1, '88001'), encodeBytesField(2, Buffer.concat([encodeStringField(1, '88001'), encodeStringField(2, '王总')]))])),
            encodeBytesField(1, Buffer.concat([encodeStringField(1, '88002'), encodeBytesField(2, Buffer.concat([encodeStringField(1, '88002'), encodeStringField(2, '李工')]))])),
          ]))
        }
      }
      throw new Error(`unexpected fetch: ${u}`)
    },
  })
  const histOk = await realFeishuProv.fetchChatHistory('7100999')
  assert.equal(histOk.ok, true)
  assert.equal(histOk.status, 'ok')
  assert.equal(histOk.messages.length, 2)
  assert.equal(histOk.messages[0].messageId, 'om_h1', '历史消息应按时间从旧到新排列')
  assert.equal(histOk.messages[0].senderName, '李工')
  assert.equal(histOk.messages[1].senderName, '王总')
  assert.equal(feishuGwHistoryCalls, 1)
  expireS7Session = true
  const histExpired = await realFeishuProv.refresh({ force: true })
  assert.equal(histExpired.status, 'login_required')
  realFeishuProv.dispose()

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

test('S5: workbench-feishu-source 纯 Node 客户端协议编解码、跨平台扫码登录、Cookie 自动续期、日历/IM 拉取与按需下钻', async () => {
  // 1) 跨平台登录浏览器自动发现（macOS / Windows）
  const foundMacBrowser = resolveFeishuLoginBrowser({
    platform: 'darwin',
    env: {},
    existsImpl: (p) => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  })
  assert.equal(foundMacBrowser, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')

  const foundWinBrowser = resolveFeishuLoginBrowser({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' },
    existsImpl: (p) => p === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  })
  assert.equal(foundWinBrowser, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')

  // 2) Set-Cookie 合并（含 Expires 日期逗号不误切）与去重 Cookie 头
  const merged = mergeSetCookies(
    [{ name: 'session', value: 'old_sess', domain: '.feishu.cn' }, { name: 'sl_session', value: 'sl_v1', domain: '.feishu.cn' }],
    [
      'sl_session=sl_v2; Path=/; Domain=.feishu.cn; Expires=Wed, 21 Oct 2027 07:28:00 GMT; HttpOnly; Secure',
      'csrf_token=tok_99; Max-Age=3600; Path=/',
    ],
    { nowMs: Date.parse('2026-12-25T15:40:00+08:00') },
  )
  assert.equal(merged.updated, 2)
  assert.equal(merged.cookies.find((c) => c.name === 'sl_session')?.value, 'sl_v2')
  assert.ok(merged.cookies.find((c) => c.name === 'sl_session')?.expires > 1_800_000_000)
  assert.equal(
    buildCookieHeader([{ name: 'a', value: '1' }, { name: 'b', value: '2' }, { name: 'a', value: '3' }]),
    'a=3; b=2',
  )

  // 3) Protobuf 实体编解码与 proto2 默认值校验（is_remind 默认 true，显式 0 才为免打扰）
  const defaultChatBuf = Buffer.concat([
    encodeStringField(1, '7001'),
    encodeStringField(4, '研发群'),
    encodeVarintField(2, 2), // GROUP
  ])
  const decodedDefaultChat = decodeChat(defaultChatBuf)
  assert.equal(decodedDefaultChat.isRemind, true, '省略 is_remind 字段时必须按 proto2 默认 true 处理')
  assert.equal(decodedDefaultChat.chatMode, 'group')

  const mutedChatBuf = Buffer.concat([
    encodeStringField(1, '7002'),
    encodeStringField(4, '全员公告群'),
    encodeVarintField(2, 2),
    encodeBoolField(27, false),
  ])
  assert.equal(decodeChat(mutedChatBuf).isRemind, false)

  const textContentBuf = encodeStringField(1, '<at user_id="90001">Vian</at> 请确认一下 V3.2 发布窗口')
  const decodedTextContent = decodeMessageContent(FEISHU_MESSAGE_TYPE.TEXT, textContentBuf)
  assert.equal(decodedTextContent.text, '@Vian 请确认一下 V3.2 发布窗口')
  assert.deepEqual(decodedTextContent.mentionedUserIds, ['90001'])

  const fileContentBuf = Buffer.concat([encodeStringField(1, 'file_key'), encodeStringField(2, '交付排期.xlsx')])
  assert.equal(decodeMessageContent(FEISHU_MESSAGE_TYPE.FILE, fileContentBuf).text, '[文件] 交付排期.xlsx')

  const postContentBuf = Buffer.concat([encodeStringField(1, '周报'), encodeStringField(2, '本周已完成两轮下钻改造')])
  assert.equal(decodeMessageContent(FEISHU_MESSAGE_TYPE.POST, postContentBuf).text, '周报：本周已完成两轮下钻改造')

  // 3b) 若本机装有飞书客户端（macOS /Applications/Lark.app），交叉验证所有 FEISHU_CMD 编号与真实 pb_server.desc 完全一致
  const larkVersionsDir = '/Applications/Lark.app/Contents/Frameworks/Lark Framework.framework/Versions'
  if (process.platform === 'darwin' && existsSync(larkVersionsDir)) {
    const descPath = readdirSync(larkVersionsDir)
      .sort((a, b) => b.localeCompare(a))
      .map((v) => join(larkVersionsDir, v, 'Libraries', 'pb_server.desc'))
      .find((p) => existsSync(p))
    if (descPath) {
      const descBuf = readFileSync(descPath)
      const cmdMap = new Map()
      for (const fileEntry of decodeFields(descBuf)) {
        if (fileEntry.field !== 1 || fileEntry.wireType !== 2) continue
        let pkg = ''
        const enumBufs = []
        for (const ff of decodeFields(fileEntry.value)) {
          if (ff.field === 2 && ff.wireType === 2) pkg = ff.value.toString('utf8')
          else if (ff.field === 5 && ff.wireType === 2) enumBufs.push(ff.value)
        }
        if (pkg !== 'improto') continue
        for (const eb of enumBufs) {
          let enumName = ''
          const vals = []
          for (const ef of decodeFields(eb)) {
            if (ef.field === 1 && ef.wireType === 2) enumName = ef.value.toString('utf8')
            else if (ef.field === 2 && ef.wireType === 2) vals.push(ef.value)
          }
          if (enumName !== 'Command') continue
          for (const vb of vals) {
            let vn = ''
            let num = 0
            for (const vf of decodeFields(vb)) {
              if (vf.field === 1 && vf.wireType === 2) vn = vf.value.toString('utf8')
              else if (vf.field === 2 && vf.wireType === 0) num = Number(vf.value)
            }
            if (vn) cmdMap.set(vn, num)
          }
        }
      }
      for (const [cmdName, expectedNum] of Object.entries(FEISHU_CMD)) {
        assert.equal(cmdMap.get(cmdName), expectedNum, `FEISHU_CMD.${cmdName} 必须与本机 pb_server.desc 一致`)
      }
    }
  }

  // 4) 飞书日程与对话归一化（保持向后兼容 JSON 与协议对象）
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

  const p2pPending = normalizeFeishuChatMessages(
    { chat_id: '71001', name: '张总', chat_mode: 'p2p' },
    { messages: [{ messageId: 'm1', msgType: 'text', createTimeMs: nowMs - 20 * 60_000, fromId: '88001', senderName: '张总', text: '下午方便确认边界吗？' }] },
    { selfUserId: '90001', nowMs },
  )
  assert.equal(p2pPending.awaitingMyReply, true)
  assert.equal(p2pPending.lastSenderIsSelf, false)

  // 5) 完整独立浏览器扫码登录 + Cookie 自动续期 + 飞书客户端网关只读同步（日历 + IM + 免打扰过滤 + 下钻）
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-feishu-bridge-'))
  try {
    let browserLaunched = false
    let browserClosed = false
    let userScanned = false
    let gatewayCalls = 0
    let usePipeFallback = false
    let useCalendarInstanceFallback = false
    let sessionExpired = false

    const makeMsgBuf = ({ id, chatId, fromId, position, createTimeMs, text, atUserIds = [] }) => Buffer.concat([
      encodeStringField(1, id),
      encodeVarintField(2, FEISHU_MESSAGE_TYPE.TEXT),
      encodeStringField(3, fromId),
      encodeVarintField(4, Math.floor(createTimeMs / 1000)),
      encodeBytesField(5, encodeStringField(1, text)),
      encodeVarintField(6, 1), // NORMAL
      encodeStringField(10, chatId),
      encodeVarintField(13, position),
      encodeVarintField(62, createTimeMs),
      ...atUserIds.map((u) => encodeStringField(38, u)),
    ])
    const makeChatBuf = ({ id, type, name, isRemind, lastMsgId, lastPos, updateTimeMs }) => Buffer.concat([
      encodeStringField(1, id),
      encodeVarintField(2, type),
      encodeStringField(3, lastMsgId),
      ...(name ? [encodeStringField(4, name)] : []),
      encodeVarintField(15, lastPos),
      encodeVarintField(26, updateTimeMs),
      ...(isRemind !== undefined ? [encodeBoolField(27, isRemind)] : []),
      encodeStringField(32, lastMsgId),
      encodeVarintField(46, lastPos),
    ])
    const makeMapEntry = (k, valBuf) => Buffer.concat([encodeStringField(1, k), encodeBytesField(2, valBuf)])
    const makePosEntry = (pos, msgBuf) => Buffer.concat([encodeVarintField(1, pos), encodeBytesField(2, msgBuf)])
    const makeFeedCard = (id, rankTimeMs) => Buffer.concat([
      encodeStringField(1, id),
      encodeVarintField(2, 1), // CHAT
      encodeVarintField(10, 1), // NORMAL
      encodeVarintField(15, rankTimeMs),
    ])
    const makeChatterBuf = (id, name) => Buffer.concat([encodeStringField(1, id), encodeStringField(2, name)])

    const p2pChatBuf = makeChatBuf({
      id: '7100000001',
      type: 1, // P2P
      name: '',
      lastMsgId: '790001',
      lastPos: 42,
      updateTimeMs: nowMs - 10 * 60_000,
    })
    const mutedGroupBuf = makeChatBuf({
      id: '7100000002',
      type: 2, // GROUP
      name: '免打扰大群',
      isRemind: false,
      lastMsgId: '790002',
      lastPos: 200,
      updateTimeMs: nowMs - 5 * 60_000,
    })
    const activeGroupBuf = makeChatBuf({
      id: '7100000003',
      type: 2, // GROUP
      name: '算力网核心群',
      lastMsgId: '790003',
      lastPos: 120,
      updateTimeMs: nowMs - 15 * 60_000,
    })

    const p2pMsg1 = makeMsgBuf({
      id: '790000',
      chatId: '7100000001',
      fromId: '88001',
      position: 41,
      createTimeMs: nowMs - 40 * 60_000,
      text: '上次的私有化报价初稿发你了',
    })
    const p2pMsg2 = makeMsgBuf({
      id: '790001',
      chatId: '7100000001',
      fromId: '88001',
      position: 42,
      createTimeMs: nowMs - 10 * 60_000,
      text: '请确认一下最新接口清单',
    })
    const grpMsg = makeMsgBuf({
      id: '790003',
      chatId: '7100000003',
      fromId: '88002',
      position: 120,
      createTimeMs: nowMs - 15 * 60_000,
      text: '<at user_id="90001">Vian</at> 麻烦确认今天上线窗口',
      atUserIds: ['90001'],
    })

    const pbResponse = (cmd, payload) => {
      const bytes = encodePacket({ cmd, payload, payloadType: 1 })
      return {
        ok: true,
        status: 200,
        headers: { getSetCookie: () => [], get: () => null },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }
    }

    const provider = createFeishuSourceProvider({
      stateDir,
      browserPath: '/fake/Chrome',
      existsImpl: (p) => p === '/fake/Chrome' || existsSync(p),
      now: () => nowMs,
      cacheTtlMs: 300_000,
      loginPollIntervalMs: 60_000, // 单测中手动调用 completeLogin，不依赖后台计时器竞争
      logger: silentLogger,
      spawnBrowserImpl: async (_browser, args) => {
        assert.ok(args.some((a) => a.startsWith('--remote-debugging-port=')))
        assert.ok(args.some((a) => a.startsWith('--user-data-dir=')))
        browserLaunched = true
      },
      cdpCallImpl: async (_wsUrl, method) => {
        if (method === 'Runtime.evaluate') {
          return { result: { value: userScanned ? 'https://acme.feishu.cn/next/messenger/' : 'https://accounts.feishu.cn/accounts/page/login' } }
        }
        if (method === 'Network.getCookies') {
          return {
            cookies: [
              { name: 'session', value: 'sess_abc', domain: '.feishu.cn', path: '/', secure: true, httpOnly: true, expires: Math.floor(nowMs / 1000) + 86400 * 300 },
              { name: 'sl_session', value: 'sl_initial', domain: '.feishu.cn', path: '/', secure: true, httpOnly: true },
            ],
          }
        }
        if (method === 'Browser.close') {
          browserClosed = true
          return {}
        }
        return {}
      },
      fetchImpl: async (url, init = {}) => {
        const urlStr = String(url)
        if (urlStr.includes('/json/version')) {
          if (!browserLaunched || browserClosed) return { ok: false, status: 404, json: async () => ({}) }
          return { ok: true, status: 200, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/1' }) }
        }
        if (urlStr.includes('/json/list')) {
          if (!browserLaunched || browserClosed) return { ok: false, status: 404, json: async () => [] }
          return {
            ok: true,
            status: 200,
            json: async () => [{
              type: 'page',
              url: userScanned ? 'https://acme.feishu.cn/next/messenger/' : 'https://accounts.feishu.cn/accounts/page/login',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/1',
            }],
          }
        }
        if (urlStr.includes('/suite/passport/auth/is_logged_in/')) {
          assert.match(String(init.headers?.cookie || ''), /session=sess_abc/u)
          return {
            ok: true,
            status: 200,
            headers: {
              getSetCookie: () => sessionExpired ? [] : ['sl_session=sl_renewed; Path=/; Domain=.feishu.cn; Max-Age=31536000'],
              get: () => null,
            },
            json: async () => sessionExpired
              ? { is_logged: false }
              : { is_logged: true, user: { id: '90001', name: 'Vian' } },
          }
        }
        if (urlStr.includes('/im/gateway/')) {
          gatewayCalls += 1
          const reqPkt = decodePacket(Buffer.from(init.body))
          const cmd = reqPkt.cmd
          if (cmd === FEISHU_CMD.WEB_LIST_CALENDARS) {
            const cal = Buffer.concat([encodeStringField(1, 'cal_primary'), encodeBoolField(10, true), encodeStringField(15, '工作主日历')])
            return pbResponse(cmd, encodeBytesField(1, cal))
          }
          if (cmd === FEISHU_CMD.WEB_LIST_FIRST_SCREEN_CALENDAR_EVENTS) {
            if (useCalendarInstanceFallback) return pbResponse(cmd, Buffer.alloc(0))
            const ev = Buffer.concat([
              encodeStringField(1, 'evt_proto_1'),
              encodeStringField(4, 'cal_primary'),
              encodeVarintField(19, 2), // CONFIRMED
              encodeVarintField(24, 2), // ACCEPT
              encodeVarintField(25, Math.floor((nowMs + 15 * 60_000) / 1000)),
              encodeVarintField(27, Math.floor((nowMs + 60 * 60_000) / 1000)),
              encodeStringField(29, '飞书产品同步会'),
              encodeBytesField(32, encodeStringField(1, '飞书会议室 A')),
            ])
            const resultObj = encodeBytesField(1, ev)
            return pbResponse(cmd, encodeBytesField(1, makeMapEntry('cal_primary', resultObj)))
          }
          if (cmd === FEISHU_CMD.WEB_LIST_CALENDAR_EVENTS) {
            return pbResponse(cmd, Buffer.alloc(0))
          }
          if (cmd === FEISHU_CMD.LIST_CALENDAR_LIST) {
            const cal = Buffer.concat([encodeStringField(1, 'cal_primary'), encodeStringField(2, '工作主日历'), encodeBoolField(16, true), encodeBoolField(17, true)])
            return pbResponse(cmd, encodeBytesField(1, cal))
          }
          if (cmd === FEISHU_CMD.PULL_CALENDAR_INSTANCES) {
            const span = Buffer.concat([
              encodeVarintField(1, Math.floor((nowMs + 25 * 60_000) / 1000)),
              encodeVarintField(2, Math.floor((nowMs + 55 * 60_000) / 1000)),
            ])
            const inst = Buffer.concat([
              encodeStringField(1, 'evt_inst_fallback'),
              encodeStringField(2, '兜底实例评审会'),
              encodeVarintField(9, 2),
              encodeBytesField(22, span),
            ])
            return pbResponse(cmd, encodeBytesField(1, inst))
          }
          if (cmd === FEISHU_CMD.PULL_FEED_CARDS) {
            if (usePipeFallback) return pbResponse(cmd, Buffer.alloc(0))
            const resp = Buffer.concat([
              encodeBytesField(1, makeMapEntry('7100000001', p2pChatBuf)),
              encodeBytesField(1, makeMapEntry('7100000002', mutedGroupBuf)),
              encodeBytesField(1, makeMapEntry('7100000003', activeGroupBuf)),
              encodeBytesField(2, makeMapEntry('790001', p2pMsg2)),
              encodeBytesField(2, makeMapEntry('790003', grpMsg)),
              encodeBytesField(3, makeFeedCard('7100000002', nowMs - 5 * 60_000)),
              encodeBytesField(3, makeFeedCard('7100000001', nowMs - 10 * 60_000)),
              encodeBytesField(3, makeFeedCard('7100000003', nowMs - 15 * 60_000)),
            ])
            return pbResponse(cmd, resp)
          }
          if (cmd === FEISHU_CMD.PULL_MULTI_PIPE_PACKETS) {
            const innerPkt = encodePacket({
              cmd: FEISHU_CMD.PUSH_GROUP_MESSAGE_READ_STATE,
              payload: encodeStringField(1, '7100000001'),
            })
            const grp = Buffer.concat([
              encodeBytesField(1, encodeStringField(1, 'FEED')),
              encodeBytesField(2, innerPkt),
              encodeBoolField(3, false),
              encodeVarintField(4, 999),
            ])
            return pbResponse(cmd, encodeBytesField(1, grp))
          }
          if (cmd === FEISHU_CMD.PULL_CHATS_BY_IDS) {
            const wanted = new Set(decodeFields(reqPkt.payload).filter((f) => f.field === 1 && f.wireType === 2).map((f) => f.value.toString('utf8')))
            const chatMap = { '7100000001': p2pChatBuf, '7100000002': mutedGroupBuf, '7100000003': activeGroupBuf }
            const entries = [...wanted].filter((id) => chatMap[id]).map((id) => encodeBytesField(1, makeMapEntry(id, chatMap[id])))
            return pbResponse(cmd, Buffer.concat(entries))
          }
          if (cmd === FEISHU_CMD.PULL_MESSAGES_BY_POSITIONS) {
            const rawStr = reqPkt.payload.toString('utf8')
            if (rawStr.includes('7100000001')) {
              return pbResponse(cmd, Buffer.concat([
                encodeBytesField(1, makePosEntry(41, p2pMsg1)),
                encodeBytesField(1, makePosEntry(42, p2pMsg2)),
              ]))
            }
            return pbResponse(cmd, encodeBytesField(1, makePosEntry(120, grpMsg)))
          }
          if (cmd === FEISHU_CMD.PULL_CHATTERS_BY_IDS) {
            return pbResponse(cmd, Buffer.concat([
              encodeBytesField(1, makeMapEntry('88001', makeChatterBuf('88001', '张总'))),
              encodeBytesField(1, makeMapEntry('88002', makeChatterBuf('88002', '研发A'))),
            ]))
          }
          throw new Error(`unexpected gateway cmd: ${cmd}`)
        }
        throw new Error(`unexpected fetch url: ${urlStr}`)
      },
    })

    try {
      const s0 = await provider.refresh()
      assert.equal(s0.available, true)
      assert.equal(s0.status, 'login_required')

      const started = await provider.startLogin()
      assert.equal(started.ok, true)
      assert.equal(started.mode, 'browser_qr')
      assert.equal(browserLaunched, true)
      assert.equal(provider.peek().pendingAuth?.mode, 'browser_qr')

      // 未扫码前点击完成应提示尚未完成
      const notYet = await provider.completeLogin()
      assert.equal(notYet.ok, false)

      // 模拟手机扫码进入飞书并完成同步
      userScanned = true
      const completed = await provider.completeLogin()
      assert.equal(completed.ok, true)
      assert.equal(browserClosed, true, '扫码捕获 Cookie 后应自动关闭临时登录浏览器')
      assert.equal(completed.feishu.status, 'authorized')
      assert.equal(completed.feishu.userName, 'Vian')
      assert.equal(completed.feishu.selfUserId, '90001')
      assert.equal(completed.feishu.tenant, 'https://acme.feishu.cn')
      assert.deepEqual(completed.feishu.missingScopes, [])
      assert.equal(completed.feishu.events.length, 1)
      assert.equal(completed.feishu.events[0].title, '飞书产品同步会')
      assert.equal(completed.feishu.events[0].calendarName, '工作主日历')
      assert.equal(completed.feishu.conversations.length, 2, '免打扰大群(is_remind=false)应被自动过滤，保留单聊与未免打扰群聊')
      const dmConv = completed.feishu.conversations.find((c) => c.chatId === '7100000001')
      assert.ok(dmConv, '单聊应进入活跃对话')
      assert.equal(dmConv.name, '张总', '单聊无群名时应自动解析对方联系人姓名')
      assert.equal(dmConv.awaitingMyReply, true)
      const grpConv = completed.feishu.conversations.find((c) => c.chatId === '7100000003')
      assert.ok(grpConv?.mentionedMe, '群聊 @我 应被正确识别')
      assert.equal(grpConv?.awaitingMyReply, true)

      // TTL 缓存命中（0 额外网关调用）
      const callsAfterSync = gatewayCalls
      await provider.refresh()
      assert.equal(gatewayCalls, callsAfterSync, 'TTL 内刷新应直接命中缓存')

      // 按需下钻：单聊多条消息返回 ok，单条消息返回 exhausted，且零权限拦截
      const drillDm = await provider.fetchChatHistory('7100000001', { limit: 10, lookbackHours: 72 })
      assert.equal(drillDm.ok, true)
      assert.equal(drillDm.status, 'ok')
      assert.equal(drillDm.messages.length, 2)
      assert.equal(drillDm.messages[0].senderName, '张总')
      assert.equal(drillDm.messages[1].text, '请确认一下最新接口清单')

      const drillSingle = await provider.fetchChatHistory('7100000003', { limit: 10, lookbackHours: 72 })
      assert.equal(drillSingle.ok, true)
      assert.equal(drillSingle.status, 'exhausted', '仅 1 条消息时应返回 exhausted 供外层写负缓存')

      // 降级验证：PULL_FEED_CARDS 为空时走 FEED pipe + PULL_CHATS_BY_IDS；Web 日历为空时走 PULL_CALENDAR_INSTANCES
      usePipeFallback = true
      useCalendarInstanceFallback = true
      const fallbackRes = await provider.refresh({ force: true })
      assert.equal(fallbackRes.status, 'authorized')
      assert.equal(fallbackRes.events[0]?.title, '兜底实例评审会')
      assert.equal(fallbackRes.conversations.length, 1)
      assert.equal(fallbackRes.conversations[0].chatId, '7100000001')

      // 会话失效后应安全回落 login_required
      sessionExpired = true
      const expiredRes = await provider.refresh({ force: true })
      assert.equal(expiredRes.status, 'login_required')
    } finally {
      provider.dispose()
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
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
    authMode: 'session_cookie',
    browserPath: '/fake/Chrome',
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
