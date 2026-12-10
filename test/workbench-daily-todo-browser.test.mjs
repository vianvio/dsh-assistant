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
  mkdirSync(bizDir, { recursive: true })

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
  const core = createWorkbenchCore({
    ctx,
    store,
    telemetry,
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
    workspacePaths: [bizDir],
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
<head><meta charset="utf-8"><title>Daily Todo E2E</title>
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

  // 1) 首屏验证三分区 + 预置数据 + 零内部工程术语 + 已交付工单自动下沉且已完成区默认折叠低噪免操作
  const initial = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const txt = sr.textContent || ''
    const progTxt = sr.querySelector('[data-wb-today-section="in_progress"]')?.textContent || ''
    const doneSec = sr.querySelector('[data-wb-today-section="done"]')
    const doneToggleTxt = sr.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.trim() || ''
    const tabs = [...sr.querySelectorAll('.wb-nav-tab')].map((b) => b.textContent.replace(/\\d+$/u, '').trim())
    const sectionsOrder = [...sr.querySelectorAll('[data-wb-today-section]')].map((s) => s.dataset.wbTodaySection)
    return {
      tabs,
      sectionsOrder,
      hasDailySec: Boolean(sr.querySelector('[data-wb-today-section="daily"]')),
      hasProgressSec: Boolean(sr.querySelector('[data-wb-today-section="in_progress"]')),
      hasDoneSec: Boolean(doneSec),
      doneExpanded: doneSec?.dataset?.wbDoneExpanded,
      doneListPresent: Boolean(sr.querySelector('[data-wb-todo-done-list="true"]')),
      doneToggleTxt,
      hasRecurring: txt.includes('检查支付核心指标与错误率'),
      hasTicket: progTxt.includes('排查灰度超时抖动'),
      deliveredInProgress: progTxt.includes('已完成接口文档整理'),
      progressHasReviewableCopy: progTxt.includes('可验收'),
      progressSubheadOk: progTxt.includes('拍板 · 审批 · 异常'),
      hasExt: progTxt.includes('版本 v2.4 自动化构建') && progTxt.includes('25%'),
      hasRedundantTicketsJump: Boolean([...sr.querySelectorAll('[data-wb-today-section="in_progress"] button')].find((b) => b.textContent.includes('执行台'))),
      hasJargon: ['0 LLM', 'Stage 1', 'Stage 2', 'L1 ', 'L2 ', 'L3 '].some((j) => txt.includes(j)),
    }
  })()`)
  assert.deepEqual(initial.tabs, ['今日', '简报', '执行', '事情'])
  assert.deepEqual(initial.sectionsOrder, ['daily', 'in_progress', 'done'], '「今天已完成的工作」必须始终位于页面最下方')
  assert.equal(initial.hasDailySec, true)
  assert.equal(initial.hasProgressSec, true)
  assert.equal(initial.hasDoneSec, true)
  assert.equal(initial.doneExpanded, 'false', '无未读新发现时最下方「今天已完成的工作」必须默认折叠')
  assert.equal(initial.doneListPresent, false)
  assert.ok(initial.doneToggleTxt.includes('今天已完成的工作 · 1'), `折叠栏应展示已完成计数，实测 ${initial.doneToggleTxt}`)
  assert.equal(initial.hasRecurring, true)
  assert.equal(initial.hasTicket, true)
  assert.equal(initial.deliveredInProgress, false, '已交付 reviewable 工单不得占据中间「正在推进的工作」')
  assert.equal(initial.progressHasReviewableCopy, false, '中间「正在推进的工作」必须彻底移除「可验收」文案')
  assert.equal(initial.progressSubheadOk, true, '中间「需你处理」子标题应为「拍板 · 审批 · 异常」')
  assert.equal(initial.hasExt, true)
  assert.equal(initial.hasRedundantTicketsJump, false, '今日推进区工具栏不应出现冗余「执行台 →」跳转按钮')
  assert.equal(initial.hasJargon, false, '今日工作台界面不得泄露内部工程术语')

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

  // 1c) 普通会话生命周期 E2E：turn/start 进入中间推进区 → turn/end(completed) 自动下沉已完成区（不占中间）→ 新消息自动浮回推进区
  const liveSessObj = { id: 'sess-e2e-manual-1', cwd: bizDir, title: '支付幂等键核对会话' }
  bus.emit('session/event', liveSessObj, { seq: 1, type: 'turn/start', data: {} })
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('支付幂等键核对会话')`)

  bus.emit('session/event', liveSessObj, { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await waitUntil(`!document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('支付幂等键核对会话') && document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.includes('今天已完成的工作 · 2')`)

  bus.emit('session/event', liveSessObj, { seq: 3, type: 'user/message', data: { text: '补充回放测试' } })
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('支付幂等键核对会话') && document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.includes('今天已完成的工作 · 1')`)

  // 2) 快速输入框回车新建手动任务 → 立刻出现在每日任务
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const input = sr.querySelector('.wb-todo-quick-input')
    input.value = '审阅季度安全合规清单'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-daily-list="true"]')?.textContent?.includes('审阅季度安全合规清单')`)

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
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-section="in_progress"]')?.textContent?.includes('关注开源项目最新稳定版本发布')`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const modal = sr.querySelector('[data-wb-todo-templates-modal="true"]')
    modal.querySelector('button[aria-label="关闭"]').click()
  })()`)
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

  // 6) bridge.navigate({ page: 'today', section: 'in_progress', filter: 'triage' }) 过滤到待处理推进项
  await browser.evaluate(`window.__bridge.navigate({ page: 'today', section: 'in_progress', filter: 'triage' })`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-todo-progress-triage="true"]')?.textContent?.includes('排查灰度超时抖动')`)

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
      const nodes = [...sr.querySelectorAll('.wb-today-date, .wb-today-section-title, .wb-todo-title, .wb-origin-tag, .wb-done-toggle-title, .wb-done-title')]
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
  assert.deepEqual(browser.exceptions, [], `不应有未捕获异常: ${JSON.stringify(browser.exceptions)}`)
})
