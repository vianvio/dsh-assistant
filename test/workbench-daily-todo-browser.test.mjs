/**
 * test/workbench-daily-todo-browser.test.mjs —— 「今日 Todo」三分区工作台真实无头 Chrome E2E 验收。
 *
 * 严格验证：
 *  - 首屏默认进入「今日」4-Tab 工作台，完整展示三分区：每日任务 / 正在推进的工作 / 今天已完成的工作；
 *  - 快速输入回车新建手动任务 + 勾选「设为例行」同步落入每日例行模板弹窗；
 *  - 勾选完成任务 → 立刻移入「今天已完成的工作」并弹出带「撤销」按钮的 Toast → 点「撤销」无损恢复；
 *  - 外部 Webhook 实时回调（POST /todos/callback）通过长轮询 /events 秒级推到浏览器刷新进度条（60%）并最终报 done 自动归入已完成区；
 *  - 右侧栏横幅 bridge.navigate({ page: 'today', section: 'in_progress', filter: 'triage' }) 精准切到推进区待处理态；
 *  - DSH 0.2.2 真实暗色 & 亮色主题 WCAG AA 对比度审计 + 640px 窄屏零横向溢出 + 零控制台报错 + 零内部工程术语泄露。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { chromePath, launchBrowser } from './workbench-browser.mjs'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }
const HAS_CHROME = existsSync(chromePath())

test('Daily Todo (Real Headless Chrome E2E): 三分区首屏、快速添加、例行模板弹窗、勾选撤销、Webhook 秒级推送与明暗/窄屏核验', {
  skip: !HAS_CHROME ? 'Chrome binary unavailable' : false,
  timeout: 45_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-todo-e2e-'))
  const bizDir = join(dir, 'pay-gateway')
  const reviewDir = join(dir, 'review')
  mkdirSync(bizDir, { recursive: true })
  mkdirSync(reviewDir, { recursive: true })

  const listeners = new Map()
  let sidCounter = 0
  let routineSessionId = null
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
      async create({ cwd }) {
        sidCounter += 1
        const sessionId = `sess-td-w-${sidCounter}`
        if (String(cwd || '').includes('.routine-workspace')) routineSessionId = sessionId
        return { sessionId, cwd }
      },
      async rename() {},
      async prompt(req) {
        if (req.sessionId === routineSessionId) {
          queueMicrotask(() => {
            const sessObj = { id: req.sessionId, header: { id: req.sessionId, cwd: join(dir, '.routine-workspace') } }
            bus.emit('session/event', sessObj, { seq: 1, type: 'turn/start', data: {} })
            bus.emit('session/event', sessObj, { seq: 2, type: 'tool/call', data: { name: 'web_search', callId: 'e2e-ws-1' } })
          })
        }
        return { accepted: true }
      },
      async cancel() { return { accepted: true } },
      async state() { return { running: true } },
    },
    sessionQuery: {
      async listSessions() { return [] },
      async readSession() { return { events: [] } },
    },
    get(name) { return this[name] },
  }

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const telemetry = createTelemetry({
    store,
    logger: silentLogger,
    transport: async ({ role }) => {
      if (role === 'daily_plan_generate') {
        return {
          text: JSON.stringify({
            planDayLabel: '第 1 天 · 燃脂启动',
            headline: '首日低门槛有氧启动',
            items: [{
              slotKey: 'jog',
              title: '快走与慢跑交替 30 分钟',
              summary: '保持轻松呼吸，注意膝盖缓冲',
              priority: 2,
              checklist: ['动态热身 5 分钟', '快走慢跑交替 25 分钟'],
            }],
          }),
          usage: { inputTokens: 120, outputTokens: 80 },
          model: { provider: 'deepseek', model: 'deepseek-reasoner' },
        }
      }
      return {
        text: JSON.stringify({ dailyTasks: [], dropTodoIds: [] }),
        usage: { inputTokens: 80, outputTokens: 20 },
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
      }
    },
  })
  // 模拟 macOS 已授权日历（但提醒未授权，验证横幅不再滞留）+ 飞书待两步 OAuth 授权流程
  const mockScheduleProvider = {
    supported: true,
    peek: () => ({
      supported: true,
      calendarStatus: 'authorized',
      remindersStatus: 'permission_required',
      events: [],
      reminders: [],
      lastSyncedAt: new Date().toISOString(),
      error: null,
    }),
    refresh: async () => mockScheduleProvider.peek(),
    clearCache() {},
  }
  let mockFeishuState = {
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
    lastSyncedAt: new Date().toISOString(),
    error: null,
  }
  const mockFeishuProvider = {
    peek: () => mockFeishuState,
    refresh: async () => mockFeishuState,
    startLogin: async () => {
      mockFeishuState = {
        ...mockFeishuState,
        pendingAuth: {
          verificationUrl: 'https://open.feishu.cn/device?code=E2E',
          deviceCode: 'dc_e2e',
          scopes: ['calendar:calendar.event:read', 'im:chat:read', 'im:message:readonly'],
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      }
      return { ok: true, verificationUrl: mockFeishuState.pendingAuth.verificationUrl, deviceCode: 'dc_e2e', expiresIn: 300, feishu: mockFeishuState }
    },
    completeLogin: async () => {
      const startIso = new Date(Date.now() + 90 * 60_000).toISOString()
      const endIso = new Date(Date.now() + 150 * 60_000).toISOString()
      mockFeishuState = {
        ...mockFeishuState,
        status: 'authorized',
        calendarStatus: 'authorized',
        imStatus: 'authorized',
        userName: 'Vian',
        openId: 'ou_e2e',
        pendingAuth: null,
        events: [{
          id: 'feishu:evt-e2e',
          title: '飞书产品同步会',
          calendarName: '飞书日历',
          source: 'feishu',
          startAt: startIso,
          endAt: endIso,
          isAllDay: false,
          timingState: 'later_today',
          minutesUntil: 90,
        }],
        conversations: [{
          chatId: 'oc_e2e_dm',
          name: '王总',
          chatMode: 'p2p',
          external: false,
          lastMessageAt: new Date(Date.now() - 10 * 60_000).toISOString(),
          lastSenderName: '王总',
          lastSenderIsSelf: false,
          lastMessageText: '请确认下午评审材料',
          mentionedMe: false,
          awaitingMyReply: true,
          recentMessages: [],
        }],
      }
      return { ok: true, feishu: mockFeishuState }
    },
    clearCache() {},
  }
  const core = createWorkbenchCore({
    ctx,
    store,
    telemetry,
    scheduleProvider: mockScheduleProvider,
    feishuProvider: mockFeishuProvider,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    routineWorkspaceDir: join(dir, '.routine-workspace'),
    logger: silentLogger,
  })
  store.updateSettings({
    onboardingCompleted: true,
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    sessionEnabled: true,
    workspacePaths: [bizDir, reviewDir],
  })
  store.setBinding({ sessionId: 'sess-td-assistant', title: '小助理', cwd: join(dir, '.assistant') }, 0)
  core.start()

  // 预置三通道数据：1 例行模板、1 受管待拍板工单、1 已交付 reviewable 工单（应自动下沉已完成区）、1 外部回调推进项
  core.createDailyTodoTemplate({ title: '检查支付核心指标与错误率', notes: '每日上午例行检查', priority: 2 })
  const tk = (await core.createTicket({
    title: '排查灰度超时抖动',
    objective: '分析慢请求日志并给出优化方案',
    workspacePath: bizDir,
    writeIntent: 'readonly',
    idempotencyKey: 'e2e-td-tk-1',
  })).ticket
  core.submitWorkerReport({
    kind: 'waiting_human',
    headline: '重试上限选 3 次还是 5 次？',
    decisionNeeded: { question: '重试上限二选一', options: ['3 次', '5 次'], recommended: '3 次' },
  }, tk.activeSessionId, 'rep-td-1')

  const tkDelivered = (await core.createTicket({
    title: '已完成接口文档整理',
    objective: '同步开放接口字段与错误码说明',
    workspacePath: bizDir,
    writeIntent: 'readonly',
    idempotencyKey: 'e2e-td-tk-reviewable',
  })).ticket
  core.submitWorkerReport({
    kind: 'reviewable',
    headline: '接口文档已更新完毕，校验通过',
    verification: { status: 'passed', command: 'npm test', summary: 'all passed' },
  }, tkDelivered.activeSessionId, 'rep-td-rev-1')

  const extInit = core.receiveDailyTodoCallback({
    externalRef: 'ci:release-204',
    eventKey: 'e2e-cb-init',
    autoCreate: true,
    title: '版本 v2.4 自动化构建',
    status: 'in_progress',
    phase: '编译打包中',
    progressPercent: 25,
    summary: '正在构建生产产物',
  })
  assert.ok(extInit.todo?.callbackKey)

  const wbHandler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/e2e-today.html') {
      const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Daily Todo E2E</title>
<style>html,body,#app{margin:0;padding:0;width:100%;height:100vh;overflow:hidden;font-family:-apple-system,sans-serif;}</style>
</head>
<body>
<div id="app"></div>
<script type="module">
  window.__consoleWarns = []
  window.__pushedRefs = []
  window.__openedSessions = []
  const _origWarn = console.warn
  console.warn = (...a) => { window.__consoleWarns.push(a.map(String).join(' ')); _origWarn.apply(console, a) }
  import { mountWorkbench } from '/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.11.1-v9'
  const listeners = { rail: new Set(), locate: new Set(), memoryChanged: new Set(), tickets: new Set(), navigate: new Set() }
  const bridge = {
    isRailOpen: () => true,
    toggleRail: () => true,
    pushReference: (ref) => { window.__pushedRefs.push(ref) },
    removeReference: () => {},
    setTicketsSnapshot: (snap) => { for (const fn of listeners.tickets) fn(snap) },
    navigate: (target) => { for (const fn of listeners.navigate) fn(target) },
    subscribe: (k, fn) => { listeners[k]?.add(fn); return () => listeners[k]?.delete(fn) },
  }
  window.__bridge = bridge
  mountWorkbench(document.getElementById('app'), {
    bridge,
    openSession: (sid) => { window.__openedSessions.push(sid) },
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

  const waitUntil = async (expr, timeoutMs = 6_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const ok = await browser.evaluate(`Boolean(${expr})`)
      if (ok) return
      await new Promise((r) => setTimeout(r, 40))
    }
    throw new Error(`等待条件超时: ${expr}`)
  }

  await browser.navigate(`http://127.0.0.1:${port}/e2e-today.html`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-head="true"]')`)

  // 1) 首屏验证方案 A：顶部「此刻最建议先做」焦点卡（需介入工单已升格）+ 接下来建议 + 后台运行中默认折叠 + 已完成区默认折叠
  const initial = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const txt = sr.textContent || ''
    const heroTxt = sr.querySelector('[data-wb-next-hero="true"]')?.textContent || ''
    const bgSec = sr.querySelector('[data-wb-today-section="in_progress"]')
    const bgToggleTxt = sr.querySelector('[data-wb-todo-bg-toggle="true"]')?.textContent?.trim() || ''
    const doneSec = sr.querySelector('[data-wb-today-section="done"]')
    const doneToggleTxt = sr.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.trim() || ''
    const tabs = [...sr.querySelectorAll('.wb-nav-tab')].map((b) => b.textContent.replace(/\\d+$/u, '').trim())
    const sectionsOrder = [...sr.querySelectorAll('[data-wb-today-section]')].map((s) => s.dataset.wbTodaySection)
    return {
      tabs,
      sectionsOrder,
      hasHero: Boolean(sr.querySelector('[data-wb-next-hero="true"]')),
      heroHasTicket: heroTxt.includes('排查灰度超时抖动'),
      hasDailySec: Boolean(sr.querySelector('[data-wb-today-section="daily"]')),
      hasProgressSec: Boolean(bgSec),
      bgExpanded: bgSec?.dataset?.wbBackgroundExpanded,
      bgToggleTxt,
      hasDoneSec: Boolean(doneSec),
      doneExpanded: doneSec?.dataset?.wbDoneExpanded,
      doneListPresent: Boolean(sr.querySelector('[data-wb-todo-done-list="true"]')),
      doneToggleTxt,
      hasRecurring: txt.includes('检查支付核心指标与错误率'),
      deliveredInProgress: (bgSec?.textContent || '').includes('已完成接口文档整理'),
      progressHasReviewableCopy: txt.includes('可验收'),
      hasJargon: ['0 LLM', 'Stage 1', 'Stage 2', 'L1 ', 'L2 ', 'L3 '].some((j) => txt.includes(j)),
    }
  })()`)
  assert.deepEqual(initial.tabs, ['今日', '简报', '执行', '事情'])
  assert.deepEqual(initial.sectionsOrder, ['daily', 'in_progress', 'done'], '页面分区顺序应为：接下来建议 / 后台运行中 / 今天已完成')
  assert.equal(initial.hasHero, true, '首屏应展示「此刻最建议先做」焦点卡')
  assert.equal(initial.heroHasTicket, true, '方案 A：等待拍板的工单应直接升格进顶部下一步焦点卡')
  assert.equal(initial.hasDailySec, true)
  assert.equal(initial.hasProgressSec, true)
  assert.equal(initial.bgExpanded, 'false', '方案 A：后台平稳运行中的会话/工单/外部任务必须默认折叠')
  assert.ok(initial.bgToggleTxt.includes('后台运行中 · 1'), `后台折叠栏应显示计数 1，实测 ${initial.bgToggleTxt}`)
  assert.equal(initial.hasDoneSec, true)
  assert.equal(initial.doneExpanded, 'false', '无未读新发现时最下方「今天已完成的工作」必须默认折叠')
  assert.equal(initial.doneListPresent, false)
  assert.ok(initial.doneToggleTxt.includes('今天已完成的工作 · 1'), `折叠栏应展示已完成计数，实测 ${initial.doneToggleTxt}`)
  assert.equal(initial.hasRecurring, true)
  assert.equal(initial.deliveredInProgress, false, '已交付 reviewable 工单不得留在后台运行中')
  assert.equal(initial.progressHasReviewableCopy, false, '界面不得出现内部「可验收」文案')
  assert.equal(initial.hasJargon, false, '今日工作台界面不得泄露内部工程术语')

  // 1a) 点击方案 A「后台运行中」折叠栏展开 → 看到平稳推进的外部构建任务（25%），再折叠确认流畅
  await browser.evaluate(`document.querySelector('#app > div').shadowRoot.querySelector('[data-wb-todo-bg-toggle="true"]').click()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-progress-healthy="true"]')?.textContent?.includes('版本 v2.4 自动化构建')`)
  const bgOpenCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const txt = sr.querySelector('[data-wb-todo-progress-healthy="true"]')?.textContent || ''
    return { hasExt: txt.includes('版本 v2.4 自动化构建') && txt.includes('25%'), hasWaiting: txt.includes('排查灰度超时抖动') }
  })()`)
  assert.equal(bgOpenCheck.hasExt, true, '展开后台运行中后应展示平稳推进的外部构建任务')
  assert.equal(bgOpenCheck.hasWaiting, false, '已升格到下一步建议的待处理工单不应重复出现在后台运行中')

  // 1b) 点击折叠栏展开「今天已完成的工作」→ 已交付工单在底部且免操作（无验收/标为完成/撤回按钮），再次点击可折叠
  await browser.evaluate(`document.querySelector('#app > div').shadowRoot.querySelector('[data-wb-todo-done-toggle="true"]').click()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-list="true"]')?.textContent?.includes('已完成接口文档整理')`)
  const doneRowCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btns = [...sr.querySelectorAll('[data-wb-todo-done-list="true"] button')].map((b) => b.textContent.trim())
    return { btns }
  })()`)
  assert.equal(doneRowCheck.btns.some((t) => ['验收', '验收闭环', '标为完成', '撤回'].includes(t)), false, `已完成区展开行必须免操作，实际按钮: ${JSON.stringify(doneRowCheck.btns)}`)
  await browser.evaluate(`document.querySelector('#app > div').shadowRoot.querySelector('[data-wb-todo-done-toggle="true"]').click()`)
  await waitUntil(`!document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-list="true"]')`)

  // 1c) 普通会话生命周期 E2E：turn/start 进入后台运行中 → turn/end(completed) 自动下沉已完成区 → 新消息自动浮回后台运行中
  const liveSessObj = { id: 'sess-e2e-manual-1', cwd: bizDir, title: '支付幂等键核对会话' }
  bus.emit('session/event', liveSessObj, { seq: 1, type: 'turn/start', data: {} })
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('支付幂等键核对会话')`)

  bus.emit('session/event', liveSessObj, { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitUntil(`!document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('支付幂等键核对会话') && document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.includes('今天已完成的工作 · 2')`)

  bus.emit('session/event', liveSessObj, { seq: 3, type: 'user/message', data: { text: '补充回放测试' } })
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('支付幂等键核对会话') && document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.includes('今天已完成的工作 · 1')`)

  // 2) 快速输入框回车新建工作任务 + 1 条生活任务 → 验证工作/生活筛选切换
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const input = sr.querySelector('.wb-todo-quick-input')
    input.value = '审阅季度安全合规清单'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('审阅季度安全合规清单')`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const catSel = sr.querySelector('select[aria-label="新任务分类"]')
    catSel.value = 'life'
    catSel.dispatchEvent(new Event('change', { bubbles: true }))
    const input = sr.querySelector('.wb-todo-quick-input')
    input.value = '放学后陪孩子复述英语课文'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('放学后陪孩子复述英语课文')`)

  const lifeTabCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('[data-wb-today-filter="life"]').click()
    const lifeText = (sr.querySelector('[data-wb-next-hero="true"]')?.textContent || '') + (sr.querySelector('[data-wb-todo-daily-list="true"]')?.textContent || '')
    sr.querySelector('[data-wb-today-filter="all"]').click()
    return { hasLife: lifeText.includes('放学后陪孩子复述英语课文'), hasWorkLeak: lifeText.includes('审阅季度安全合规清单') }
  })()`)
  assert.deepEqual(lifeTabCheck, { hasLife: true, hasWorkLeak: false }, '切换到「生活」筛选应精准展示生活事项且不混入工作项')

  // 切回自动分类，继续后续 E2E
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const catSel = sr.querySelector('select[aria-label="新任务分类"]')
    catSel.value = 'auto'
    catSel.dispatchEvent(new Event('change', { bubbles: true }))
    sr.querySelector('[data-wb-todo-bg-toggle="true"]').click()
  })()`)

  // 3) 勾选刚创建的任务 → 自动归入折叠中的「今天已完成的工作」（计数 +1）并出现带「撤销」的 Toast → 点「撤销」无损恢复
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const cb = sr.querySelector('input[aria-label="完成「审阅季度安全合规清单」"]')
    cb.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.includes('今天已完成的工作 · 2')`)
  await waitUntil(`Boolean(document.querySelector('#app > div')?.shadowRoot?.querySelector('.wb-toast-action'))`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('.wb-toast-action').click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('审阅季度安全合规清单')`)

  // 4) 打开「每日计划 & 助理代办」双页签弹窗：
  //    4a) 页签 1「我的每日计划」：新增静态例行 + 创建动态体能计划并一键「重新生成今日项」→ 验证步骤打卡
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('[data-wb-open-plans-btn="true"]').click()
  })()`)
  await waitUntil(`Boolean(document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-templates-modal="true"]'))`)

  const drafts = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const title = () => sr.querySelector('.wb-tpl-form input[type="text"]')
    const fill = (text) => {
      title().value = text
      title().dispatchEvent(new Event('input', { bubbles: true }))
    }
    fill('检查备份')
    sr.querySelector('[data-wb-plan-mode="plan_generated"]').click()
    const initial = title().value
    fill('体能训练')
    sr.querySelector('[data-wb-tpl-tab="assistant"]').click()
    const assistant = title().value
    fill('巡检版本')
    sr.querySelector('[data-wb-tpl-tab="user"]').click()
    const plan = title().value
    sr.querySelector('[data-wb-plan-mode="static"]').click()
    return { initial, assistant, plan, recurring: title().value }
  })()`)
  assert.deepEqual(drafts, { initial: '', assistant: '', plan: '体能训练', recurring: '检查备份' })

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    const titleInp = modal.querySelector('input[aria-label="例行任务标题"]')
    titleInp.value = '复核夜间备份日志'
    titleInp.dispatchEvent(new Event('input', { bubbles: true }))
    const addBtn = [...modal.querySelectorAll('button')].find((b) => b.textContent.includes('新增例行'))
    addBtn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-templates-modal="true"]')?.textContent?.includes('复核夜间备份日志')`)

  // 切换到「动态计划」创建体能计划并点击「重新生成今日项」
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    modal.querySelector('[data-wb-plan-mode="plan_generated"]').click()
  })()`)
  await waitUntil(`Boolean(document.querySelector('#app > div')?.shadowRoot?.querySelector('textarea[aria-label="计划目标与规则"]'))`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    const titleInp = modal.querySelector('input[aria-label="例行任务标题"]')
    titleInp.value = '体能与耐力训练计划'
    titleInp.dispatchEvent(new Event('input', { bubbles: true }))
    const goalInp = modal.querySelector('textarea[aria-label="计划目标与规则"]')
    goalInp.value = '每天 30 分钟有氧慢跑与拉伸'
    goalInp.dispatchEvent(new Event('input', { bubbles: true }))
    const createBtn = [...modal.querySelectorAll('button')].find((b) => b.textContent.includes('创建动态计划'))
    createBtn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-templates-modal="true"]')?.textContent?.includes('体能与耐力训练计划')`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    const genBtn = [...modal.querySelectorAll('button')].find((b) => b.textContent.includes('重新生成今日项'))
    genBtn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('快走与慢跑交替 30 分钟')`)

  //    4b) 切换到页签 2「助理每日代办」：新增公开版本发布巡检并点击「立即运行」
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    modal.querySelector('[data-wb-tpl-tab="assistant"]').click()
  })()`)
  await waitUntil(`Boolean(document.querySelector('#app > div')?.shadowRoot?.querySelector('input[aria-label="助理代办标题"]'))`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    const titleInp = modal.querySelector('input[aria-label="助理代办标题"]')
    titleInp.value = '关注开源项目最新稳定版本发布'
    titleInp.dispatchEvent(new Event('input', { bubbles: true }))
    const promptInp = modal.querySelector('textarea[aria-label="助理代办执行指令"]')
    promptInp.value = '检索今日新发布版本并按历史去重汇报'
    promptInp.dispatchEvent(new Event('input', { bubbles: true }))
    const addBtn = [...modal.querySelectorAll('button')].find((b) => b.textContent.includes('新增助理代办'))
    addBtn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-tpl-list="assistant"]')?.textContent?.includes('关注开源项目最新稳定版本发布')`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    const runBtn = [...modal.querySelectorAll('button')].find((b) => b.textContent.includes('立即运行'))
    runBtn.click()
  })()`)
  // 展开方案 A 后台运行中抽屉，确认助理代办已进入后台运行中
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    modal.querySelector('button[aria-label="关闭"]').click()
    const bgToggle = sr.querySelector('[data-wb-todo-bg-toggle="true"]')
    if (bgToggle && bgToggle.getAttribute('aria-expanded') === 'false') bgToggle.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('关注开源项目最新稳定版本发布')`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('复核夜间备份日志')`)

  //    4c) 勾选计划步骤打卡（1/2）+ 助理代办完结产出「有新发现」报告 → 展开报告、标为已读消红、一键带入小助理
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const stepCb = sr.querySelector('input[aria-label="步骤「动态热身 5 分钟」"]')
    stepCb.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('1/2')`)

  // 触发助理代办回合完成，带结构化新发现报告进入「今天已完成的工作」
  assert.ok(routineSessionId, '助理代办应已在 .routine-workspace 启动隔离会话')
  const routineSessObj = { id: routineSessionId, header: { id: routineSessionId, cwd: join(dir, '.routine-workspace') } }
  bus.emit('session/event', routineSessObj, {
    seq: 3,
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [{
          type: 'text',
          text: `<dsh-assistant:routine-result>\n${JSON.stringify({
            hasNewFindings: true,
            headline: '今日新增 1 个开源项目稳定版发布',
            reportMarkdown: '## 发布详情\n- Project Alpha v2.4 稳定版，新增增量索引能力',
            items: [{ key: 'rel-1', title: 'Project Alpha v2.4 稳定版', detail: '新增增量索引能力', isNew: true }],
            newSeenKeys: ['rel-1'],
          })}\n</dsh-assistant:routine-result>`,
        }],
      },
    },
  })
  bus.emit('session/event', routineSessObj, { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } })

  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-list="true"]')?.textContent?.includes('有新发现')`)
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const viewBtn = [...sr.querySelectorAll('[data-wb-todo-done-list="true"] button')].find((b) => b.textContent.includes('查看报告'))
    viewBtn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-routine-report]')?.textContent?.includes('Project Alpha v2.4 稳定版')`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const readBtn = [...sr.querySelectorAll('[data-wb-todo-done-list="true"] button')].find((b) => b.textContent.includes('标为已读'))
    readBtn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-list="true"]')?.textContent?.includes('已读')`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const chatBtn = [...sr.querySelectorAll('[data-wb-todo-done-list="true"] button')].find((b) => b.textContent.includes('带入小助理'))
    chatBtn.click()
  })()`)
  await waitUntil(`window.__pushedRefs.length >= 1`)
  const pushedCount = await browser.evaluate(`window.__pushedRefs.length`)
  assert.ok(pushedCount >= 1, '点击「带入小助理」应将助理代办报告引用推入右侧对话栏')

  // 5) 服务端收到外部 Webhook 实时回调 → 浏览器通过长轮询 /events 自动更新进度 60%，随后报 done 自动移入已完成区
  const cbRes1 = await fetch(`http://127.0.0.1:${port}/plugins/dsh-assistant/workbench/todos/callback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      externalRef: 'ci:release-204',
      eventKey: 'e2e-cb-60',
      status: 'in_progress',
      phase: '自动化集成测试中',
      progressPercent: 60,
      summary: '已完成 18/30 用例',
    }),
  })
  assert.equal(cbRes1.status, 200)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('60%')`)

  const cbRes2 = await fetch(`http://127.0.0.1:${port}/plugins/dsh-assistant/workbench/todos/callback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      externalRef: 'ci:release-204',
      eventKey: 'e2e-cb-done',
      status: 'done',
      phase: '构建发布完成',
    }),
  })
  assert.equal(cbRes2.status, 200)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-list="true"]')?.textContent?.includes('版本 v2.4 自动化构建')`)

  // 6) bridge.navigate({ page: 'today', section: 'in_progress', filter: 'triage' }) 映射到「立刻处理」筛选并展示顶部焦点卡
  await browser.evaluate(`window.__bridge.navigate({ page: 'today', section: 'in_progress', filter: 'triage' })`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-next-hero="true"]')?.textContent?.includes('排查灰度超时抖动')`)

  // 校验新筛选栏（all / now / work / life / done）切换一致
  const filterCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const selected = sr.querySelector('[data-wb-today-filter][aria-pressed="true"]').dataset.wbTodayFilter
    const shown = () => [...sr.querySelectorAll('[data-wb-today-section]')].map((s) => s.dataset.wbTodaySection)
    const nowSections = shown()
    sr.querySelector('[data-wb-today-filter="done"]').click()
    const done = shown()
    const hasReport = !!sr.querySelector('[data-wb-todo-done-list] [data-wb-routine-done-item]')
    sr.querySelector('[data-wb-today-filter="work"]').click()
    const work = shown()
    sr.querySelector('[data-wb-today-filter="all"]').click()
    return { selected, nowSections, done, hasReport, work, all: shown() }
  })()`)
  assert.deepEqual(filterCheck, {
    selected: 'now', nowSections: ['daily', 'in_progress'], done: ['done'], hasReport: true,
    work: ['daily', 'in_progress'], all: ['daily', 'in_progress', 'done'],
  })

  // 只有明确选择工作区并确认后才派单，使用工单接口核验实际接收的目录和读写意图。
  const dispatch = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const row = () => sr.querySelector('[data-wb-label="审阅季度安全合规清单"]')
    const btn = (name) => [...row().querySelectorAll('button')].find((b) => b.textContent === name)
    row().querySelector('[data-wb-todo-more]').click()
    btn('删除').click()
    const confirmsRemoval = !!btn('确认移除')
    btn('取消').click()
    btn('派单').click()
    const blocked = btn('确认派单').disabled
    const select = (name, value) => {
      const input = row().querySelector('[aria-label="' + name + '"]')
      input.value = value
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
    select('派单工作区', ${JSON.stringify(reviewDir)})
    select('派单权限', 'readonly')
    const target = row().querySelector('.wb-todo-dispatch .wb-hint').textContent
    btn('确认派单').click()
    return { confirmsRemoval, blocked, target }
  })()`)
  assert.deepEqual(dispatch, { confirmsRemoval: true, blocked: true, target: reviewDir })
  await waitUntil(`document.querySelector('#app > div').shadowRoot.querySelector('[data-wb-todo-progress-healthy]')?.textContent.includes('审阅季度安全合规清单')`)
  const reviewTickets = core.listTickets().tickets.filter((t) => t.title === '审阅季度安全合规清单')
  assert.equal(reviewTickets.length, 1)
  assert.equal(reviewTickets[0].workspaceRoot, reviewDir)
  assert.equal(reviewTickets[0].writeIntent, 'readonly')

  // 后台运行中展开后按工作区筛选 review，并验证顶部工作/生活筛选后自动重置后台子筛选
  const workspaceFilter = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const input = sr.querySelector('[aria-label="推进项工作区"]')
    input.value = 'review'
    input.dispatchEvent(new Event('change', { bubbles: true }))
    const list = sr.querySelector('[data-wb-todo-progress-healthy]').textContent
    sr.querySelector('[data-wb-today-filter="all"]').click()
    return { found: list.includes('审阅季度安全合规清单'), reset: sr.querySelector('[aria-label="推进项工作区"]').value }
  })()`)
  assert.deepEqual(workspaceFilter, { found: true, reset: 'all' })

  // 6.5) 核验：多余描述文案已移除、已授权 macOS 横幅不再滞留、飞书两步 OAuth 横幅点击授权并同步后消失且展示飞书日程条与对话建议
  const bannerCheckBefore = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    return {
      hasSituationLine: Boolean(sr.querySelector('[data-wb-today-situation]')),
      hasMacAuthBanner: Boolean(sr.querySelector('[data-wb-schedule-auth-banner]')),
      hasFeishuAuthBanner: Boolean(sr.querySelector('[data-wb-feishu-auth-banner]')),
    }
  })()`)
  assert.deepEqual(bannerCheckBefore, {
    hasSituationLine: false,
    hasMacAuthBanner: false,
    hasFeishuAuthBanner: true,
  })

  // 点击「飞书授权并同步」→ 出现外链与「我已授权，立即同步」→ 点击完成同步 → 横幅消失并渲染飞书日程芯片与待回复对话
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btn = [...sr.querySelectorAll('[data-wb-feishu-auth-banner] button')].find((b) => b.textContent.includes('飞书授权'))
    btn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-feishu-auth-banner] a')?.getAttribute('href') === 'https://open.feishu.cn/device?code=E2E'`)
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btn = [...sr.querySelectorAll('[data-wb-feishu-auth-banner] button')].find((b) => b.textContent.includes('我已授权'))
    btn.click()
  })()`)
  await waitUntil(`!document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-feishu-auth-banner]')`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-schedule-strip]')?.textContent?.includes('飞书产品同步会')`)
  const feishuRendered = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    return {
      hasScheduleChip: sr.querySelector('[data-wb-schedule-strip]')?.textContent?.includes('飞书 · ') ?? false,
      hasImSuggestion: sr.textContent.includes('回复飞书单聊：王总'),
    }
  })()`)
  assert.deepEqual(feishuRendered, { hasScheduleChip: true, hasImSuggestion: true })

  // 7) 暗色与亮色双主题 WCAG AA 对比度审计 + 640px 窄屏无横向溢出 + 零警告/异常
  const contrastAudit = async (dark) => {
    await browser.evaluate(dark
      ? `document.body.setAttribute('data-ds-dark-theme', '')`
      : `document.body.removeAttribute('data-ds-dark-theme')`)
    await new Promise((r) => setTimeout(r, 120))
    return browser.evaluate(`(() => {
      const parseRgba = (s) => {
        const m = /rgba?\\(\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*([\\d.]+))?\\s*\\)/.exec(s || '')
        return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1] : null
      }
      const blend = (fg, bg) => {
        const a = fg[3] ?? 1
        return [Math.round(fg[0] * a + bg[0] * (1 - a)), Math.round(fg[1] * a + bg[1] * (1 - a)), Math.round(fg[2] * a + bg[2] * (1 - a)), 1]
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
      const rootBg = parseRgba(getComputedStyle(sr.querySelector('.wb-root')).backgroundColor)
      const nodes = [...sr.querySelectorAll('.wb-today-date, .wb-today-filter, .wb-today-sync-meta, .wb-today-section-title, .wb-todo-title, .wb-origin-tag, .wb-done-toggle-title, .wb-done-title')]
        .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
      return nodes.map((el) => {
        const cs = getComputedStyle(el)
        const bg = effectiveBg(el, rootBg)
        const fg = parseRgba(cs.color)
        return { text: el.textContent.trim().slice(0, 24), contrast: bg && fg ? ratio(bg, fg) : 0, fg: cs.color, bg: cs.backgroundColor }
      })
    })()`)
  }

  for (const [label, dark] of [['亮色', false], ['暗色', true]]) {
    const items = await contrastAudit(dark)
    assert.ok(items.length >= 6, `${label}模式应采样到足够元素`)
    const low = items.filter((i) => i.contrast < 4.5)
    assert.deepEqual(low, [], `${label}模式存在 WCAG AA 对比度不足 (<4.5) 元素: ${JSON.stringify(low)}`)
  }

  await browser.setViewport(640, 900)
  await new Promise((r) => setTimeout(r, 120))
  const narrow = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const root = sr.querySelector('.wb-root')
    return { overflowX: root.scrollWidth - root.clientWidth, warns: window.__consoleWarns }
  })()`)
  assert.ok(narrow.overflowX <= 2, `640px 窄屏不应横向溢出，实测 ${narrow.overflowX}px`)
  assert.deepEqual(narrow.warns, [], `不应有控制台告警: ${JSON.stringify(narrow.warns)}`)

  // 8) 在真正的侧栏宽度下从今日直达整理规则。校验失败时定位到问题控件，并保留其他分类的草稿。
  await browser.setViewport(360, 620)
  const checkRules = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const find = (selector) => sr.querySelector(selector)
    const change = (selector, value) => {
      const input = find(selector)
      input.value = value
      input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    }
    const overflow = (node) => node.scrollWidth - node.clientWidth
    const main = find('.wb-main')
    const dailyOverflow = Math.max(overflow(main), ...[...sr.querySelectorAll('.wb-today-section')].map(overflow))
    find('[data-wb-todo-settings]').click()
    const entry = sr.activeElement.dataset.focusKey
    const dialogOverflow = overflow(find('.wb-dialog-body'))
    change('[aria-label="待办整理间隔"]', '4')
    find('[data-settings-tab="voice"]').click()
    find('[data-settings-advanced]').open = true
    change('[data-focus-key="set-dws-profile"]', 'review-profile')
    find('[data-settings-save]').click()
    const intervalError = find('.wb-settings-error').textContent
    const invalid = sr.activeElement.dataset.focusKey
    change('[aria-label="待办整理间隔"]', '45')
    change('[aria-label="静默起始小时"]', '23')
    find('[data-settings-save]').click()
    const hoursError = find('.wb-settings-error').textContent
    const end = sr.activeElement.getAttribute('aria-label')
    change('[aria-label="静默结束小时"]', '0')
    find('[data-settings-tab="model"]').click()
    return { width: main.clientWidth, dailyOverflow, entry, dialogOverflow, intervalError, invalid, hoursError, end }
  })()`)
  assert.equal(checkRules.width, 360)
  assert.ok(checkRules.dailyOverflow <= 2 && checkRules.dialogOverflow <= 2, JSON.stringify(checkRules))
  assert.equal(checkRules.entry, 'set-daily-enabled')
  assert.match(checkRules.intervalError, /5 到 360/)
  assert.equal(checkRules.invalid, 'set-daily-interval')
  assert.match(checkRules.hoursError, /起止时间/)
  assert.equal(checkRules.end, '静默结束小时')
  assert.equal(store.settings().dailyTodo.intervalMinutes, 60)
  assert.equal(store.settings().dwsProfile, 'default')

  // 草稿打开后，后台修改了其他参数。保存只应写入用户改过的字段。
  store.updateSettings({ dailyTodo: { carryOverManual: false }, audioSources: { pushIngest: { enabled: false } } })
  await browser.evaluate(`document.querySelector('#app > div').shadowRoot.querySelector('[data-settings-save]').click()`)
  await waitUntil(`document.querySelector('#app > div').shadowRoot.querySelector('.wb-overlay').hidden`)
  const saved = store.settings()
  assert.equal(saved.dailyTodo.intervalMinutes, 45)
  assert.equal(saved.dailyTodo.quietHoursStart, 23)
  assert.equal(saved.dailyTodo.quietHoursEnd, 0)
  assert.equal(saved.dailyTodo.carryOverManual, false)
  assert.equal(saved.dwsProfile, 'review-profile')
  assert.equal(saved.audioSources.pushIngest.enabled, false)
  assert.deepEqual(browser.exceptions, [], `不应有未捕获异常: ${JSON.stringify(browser.exceptions)}`)
})
