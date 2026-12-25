/**
 * test/workbench-orchestration-browser.test.mjs —— M4 20 并发真实无头 Chrome 端到端验收。
 *
 * 严格验证已拍板方案（1A / 2A / 3B / 4A / 5A）：
 *  - 注入 20 条活跃并发工单（12 进行中 / 3 需拍板[含选项/审批/卡死] / 3 可验收 / 2 异常），覆盖 5 个工作区 + worktree 标签；
 *  - 简报页：1 行调度脉冲条、12 条健康态默认静音折叠（0 干扰卡片）、仅待分诊队列上浮；
 *  - 原地一键选方案（decide）立即将 waiting_human 迁回 working；
 *  - 3 Tab 导航切入「执行」高并发控制台：工作区筛选、紧凑密度行扫读、批量勾选 → 批量验收闭环 (3)、带入小助理批量追补生成 ticket 引用芯片；
 *  - 3B 右侧小助理侧栏顶部计数横幅与实时 HandoffCard 通道（bridge.setTicketsSnapshot & navigate）验证；
 *  - 明暗双主题 + 640px 窄屏无横向溢出、零控制台报错。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { chromePath, launchBrowser } from './workbench-browser.mjs'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }
const HAS_CHROME = existsSync(chromePath())

test('M4 (Real Headless Chrome 20-Concurrency E2E): 3-Tab 高并发执行台、健康态静音折叠、原地拍板、批量验收与明暗/窄屏核验', {
  skip: !HAS_CHROME ? 'Chrome binary unavailable' : false,
  timeout: 45_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-orch-e2e-'))
  const workspaces = ['pay-gateway', 'plugin-bridge', 'dsh-assistant', 'flow-engine', 'data-core'].map((name) => {
    const p = join(dir, name)
    mkdirSync(p, { recursive: true })
    return p
  })

  let sidCounter = 0
  const openedPrompts = []
  const ctx = {
    sessionController: {
      async create({ cwd }) {
        sidCounter += 1
        return { sessionId: `sess-e2e-w-${sidCounter}`, cwd }
      },
      async rename() {},
      async prompt(opts) { openedPrompts.push(opts); return { accepted: true } },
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
  const core = createWorkbenchCore({
    ctx,
    store,
    rsi: false,
    defaultAssistantWorkspace: join(dir, '.assistant'),
    logger: silentLogger,
  })
  store.updateSettings({
    onboardingCompleted: true,
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    sessionEnabled: true,
    workspacePaths: workspaces,
  })
  store.setBinding({ sessionId: 'sess-e2e-assistant', title: '小助理', cwd: join(dir, '.assistant') }, 0)
  core.start()

  // 注入 20 条活跃并发工单：12 working / 3 waiting_human / 3 reviewable / 2 failed
  const createdIds = { waiting: [], reviewable: [], failed: [], working: [] }
  for (let i = 0; i < 20; i += 1) {
    const ws = workspaces[i % workspaces.length]
    const tk = (await core.orchestrator.createTicket({
      title: `并发工作线 #${i + 1}`,
      objective: `验证高并发场景任务 ${i + 1}`,
      workspacePath: ws,
      writeIntent: 'readonly',
      idempotencyKey: `e2e-tk-${i + 1}`,
    })).ticket

    if (i === 0) {
      // 模拟同仓 worktree 标牌展示
      store.updateOrchTicket(tk.ticketId, { isolationMode: 'worktree', worktreeBranch: 'dsh/tk-demo', worktreeStatus: 'active' })
      core.submitWorkerReport({
        kind: 'waiting_human',
        headline: '超时策略选「指数退避+熔断」还是「固定3次」？',
        decisionNeeded: {
          question: '超时策略二选一',
          options: ['指数退避+熔断', '固定3次'],
          recommended: '指数退避+熔断',
        },
      }, tk.activeSessionId, `rep-e2e-${i}`)
      createdIds.waiting.push(tk.ticketId)
    } else if (i === 1) {
      core.orchestrator.applyCommand({
        type: 'SESSION_SIGNAL',
        ticketId: tk.ticketId,
        signalKind: 'approval_asked',
        toolName: 'bash',
        seq: 20,
      })
      createdIds.waiting.push(tk.ticketId)
    } else if (i === 2) {
      core.orchestrator.applyCommand({
        type: 'WATCHDOG_STALL',
        ticketId: tk.ticketId,
        silentMs: 16 * 60_000,
        lastTool: 'pytest',
        bucket: 1,
      })
      createdIds.waiting.push(tk.ticketId)
    } else if (i >= 3 && i <= 5) {
      core.submitWorkerReport({
        kind: 'reviewable',
        headline: `交付完成 #${i + 1} · 14 项单测全绿`,
        deliverables: [{ kind: 'file', ref: `src/mod-${i}.js`, summary: '核心修复' }],
        verification: { status: 'passed', command: 'npm test', summary: '14 passed' },
      }, tk.activeSessionId, `rep-e2e-${i}`)
      createdIds.reviewable.push(tk.ticketId)
    } else if (i >= 6 && i <= 7) {
      core.orchestrator.applyCommand({
        type: 'MARK_FAILED',
        ticketId: tk.ticketId,
        errorCode: 'max_tokens',
        errorMessage: `max-tokens 中断 #${i + 1}`,
      })
      createdIds.failed.push(tk.ticketId)
    } else {
      createdIds.working.push(tk.ticketId)
    }
  }

  const wbHandler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/e2e-orch.html') {
      const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Orchestration 20-Concurrency E2E</title>
<style>html,body,#app{margin:0;padding:0;width:100%;height:100vh;overflow:hidden;font-family:-apple-system,sans-serif;}</style>
</head>
<body>
<div id="app"></div>
<script type="module">
  window.__consoleWarns = []
  window.__pushedRefs = []
  window.__openedSessions = []
  window.__bridgeTickets = null
  const _origWarn = console.warn
  console.warn = (...a) => { window.__consoleWarns.push(a.map(String).join(' ')); _origWarn.apply(console, a) }
  import { mountWorkbench } from '/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.11.1-v9'
  const listeners = { picker: new Set(), rail: new Set(), locate: new Set(), memoryChanged: new Set(), tickets: new Set(), navigate: new Set() }
  const bridge = {
    isRailOpen: () => true,
    toggleRail: () => true,
    setPickerActive: () => {},
    pushReference: (ref) => { window.__pushedRefs.push(ref) },
    removeReference: () => {},
    setTicketsSnapshot: (snap) => { window.__bridgeTickets = snap; for (const fn of listeners.tickets) fn(snap) },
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

  await browser.navigate(`http://127.0.0.1:${port}/e2e-orch.html`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-today-head="true"]')`)

  // 0. 验证「今日」方案 A：3 需拍板 + 2 异常 = 5 条升格至顶部下一步建议（Hero 1 + 列表 4），12 条健康进行中折叠在「后台运行中」，3 条已交付下沉至最下方折叠「今天已完成的工作」
  const todayCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const progSec = sr.querySelector('[data-wb-today-section="in_progress"]')
    const bgToggleText = sr.querySelector('[data-wb-todo-bg-toggle="true"]')?.textContent?.trim() || ''
    const doneSec = sr.querySelector('[data-wb-today-section="done"]')
    const doneToggleText = sr.querySelector('[data-wb-todo-done-toggle="true"]')?.textContent?.trim() || ''
    const heroIsUrgent = sr.querySelector('[data-wb-next-hero="true"]')?.dataset?.wbTodoUrgency === 'now'
    const restTriageTickets = sr.querySelectorAll('[data-wb-todo-daily-list="true"] [data-wb-ticket-id]').length
    return {
      progressText: progSec?.textContent || '',
      bgExpanded: progSec?.dataset?.wbBackgroundExpanded,
      bgToggleText,
      triageCardCount: (heroIsUrgent ? 1 : 0) + restTriageTickets,
      doneExpanded: doneSec?.dataset?.wbDoneExpanded,
      doneListPresent: Boolean(sr.querySelector('[data-wb-todo-done-list="true"]')),
      doneToggleText,
    }
  })()`)
  assert.equal(todayCheck.triageCardCount, 5, '方案 A：顶部下一步建议应升格 3 需拍板 + 2 异常 = 5 条，不得混入 3 条已交付 reviewable')
  assert.equal(todayCheck.bgExpanded, 'false', '方案 A：12 条健康运行中的工单在今日页应默认折叠')
  assert.ok(todayCheck.bgToggleText.includes('后台运行中 · 12'), `后台折叠栏应显示 12 条，实测: ${todayCheck.bgToggleText}`)
  assert.equal(todayCheck.progressText.includes('可验收'), false, '今日推进区不得出现「可验收」文案')
  assert.equal(todayCheck.doneExpanded, 'false', '无未读新发现时下方「今天已完成的工作」默认必须折叠收拢')
  assert.equal(todayCheck.doneListPresent, false)
  assert.ok(todayCheck.doneToggleText.includes('今天已完成的工作 · 3'), `3 条已交付工单应自动归入今日已完成折叠栏，实测: ${todayCheck.doneToggleText}`)

  // 1. 验证 4-Tab 导航（今日 | 简报 | 执行 | 事情），随后切入「简报」验证 1 行脉冲条与 12 条健康态静音折叠
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const briefTab = [...sr.querySelectorAll('.wb-nav-tab')].find((el) => el.textContent.includes('简报'))
    briefTab?.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-dispatch-pulse="true"]')`)

  const initialState = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const tabs = [...sr.querySelectorAll('.wb-nav-tab')].map((el) => el.textContent.trim())
    const pulseText = sr.querySelector('[data-wb-dispatch-pulse="true"]')?.textContent?.trim() || ''
    const triageCards = sr.querySelectorAll('[data-wb-briefing-triage="true"] [data-wb-ticket-id]').length
    const healthyShown = Boolean(sr.querySelector('[data-wb-briefing-healthy="true"]'))
    const hasWorktreePill = Boolean(sr.querySelector('.wb-pill.is-worktree'))
    return { tabs, pulseText, triageCards, healthyShown, hasWorktreePill, bridgeCounts: window.__bridgeTickets?.counts }
  })()`)

  assert.equal(initialState.tabs.length, 4, '主导航应为 4 项（今日 | 简报 | 执行 | 事情）')
  assert.ok(initialState.tabs[0].startsWith('今日'), `第 1 Tab 应为今日，实际 ${initialState.tabs[0]}`)
  assert.ok(initialState.tabs[2].startsWith('执行'), `第 3 Tab 应为执行，实际 ${initialState.tabs[2]}`)
  assert.ok(initialState.pulseText.includes('3 需拍板') && initialState.pulseText.includes('2 异常') && initialState.pulseText.includes('3 可验收') && initialState.pulseText.includes('12 进行中'))
  assert.equal(initialState.triageCards, 6, '简报页待分诊默认最多上浮前 6 条，防止 20 并发淹没高管简报')
  assert.equal(initialState.healthyShown, false, '12 条健康进行中工单默认必须静音折叠')
  assert.equal(initialState.hasWorktreePill, true, 'worktree 隔离工单应展示 ⎇ 标签')
  assert.equal(initialState.bridgeCounts?.working, 12, 'bridge 必须实时同步 20 并发快照供右侧 3B 横幅与实时卡片消费')
  assert.equal(initialState.bridgeCounts?.triage, 8)

  // 2. 原地点击推荐方案按钮 → waiting_human 立即迁回 working
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const optBtn = [...sr.querySelectorAll('.wb-ticket-opt-btn')].find((b) => b.textContent.includes('指数退避+熔断'))
    optBtn.click()
  })()`)
  await waitUntil(`window.__bridgeTickets?.counts?.waiting_human === 2 && window.__bridgeTickets?.counts?.working === 13`)

  // 3. 模拟 3B 右侧栏横幅点击通过 bridge.navigate 切入「执行」Tab
  await browser.evaluate(`window.__bridge.navigate({ page: 'tickets', filter: 'triage' })`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelector('[data-wb-tickets-board="true"]')`)

  // 4. 在「执行」页逐条勾选 3 条 reviewable 工单 → 浮现批量分诊条 → 点击「批量验收 (3)」
  const batchBefore = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const total = sr.querySelectorAll('[data-wb-ticket-status="reviewable"]').length
    for (let i = 0; i < total; i += 1) {
      const card = sr.querySelectorAll('[data-wb-ticket-status="reviewable"]')[i]
      card?.querySelector('.wb-row-check')?.click()
    }
    const barText = sr.querySelector('[data-wb-ticket-batch-bar="true"]')?.textContent?.trim() || ''
    return { count: total, barText }
  })()`)
  assert.equal(batchBefore.count, 3)
  assert.ok(batchBefore.barText.includes('批量验收 (3)'))

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btn = [...sr.querySelectorAll('[data-wb-ticket-batch-bar="true"] button')].find((b) => b.textContent.includes('批量验收'))
    btn.click()
  })()`)
  await waitUntil(`window.__bridgeTickets?.counts?.done === 3 && window.__bridgeTickets?.counts?.reviewable === 0`)

  // 5. 切到「进行中」13 条紧凑行视图，逐条勾选 2 条点击「带入小助理追补」→ 生成 2 条 type='ticket' 引用芯片
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btn = [...sr.querySelectorAll('.wb-segmented button')].find((b) => b.textContent.includes('进行中'))
    btn.click()
  })()`)
  await waitUntil(`document.querySelector('#app > div')?.shadowRoot?.querySelectorAll('[data-wb-tickets-board="true"] .wb-ticket-row').length === 13`)

  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    for (let i = 0; i < 2; i += 1) {
      const cb = sr.querySelectorAll('[data-wb-tickets-board="true"] .wb-row-check')[i]
      cb?.click()
    }
    const btn = [...sr.querySelectorAll('[data-wb-ticket-batch-bar="true"] button')].find((b) => b.textContent.includes('带入小助理'))
    btn.click()
  })()`)
  await waitUntil(`window.__pushedRefs.length === 2`)
  const refTypes = await browser.evaluate(`window.__pushedRefs.map((r) => r.type)`)
  assert.deepEqual(refTypes, ['ticket', 'ticket'])

  // 6. 暗色主题 + 640px 窄屏无横向溢出检查 + 零 console.warn
  await browser.evaluate(`document.body.setAttribute('data-ds-dark-theme', '')`)
  await browser.setViewport(640, 900)
  await new Promise((r) => setTimeout(r, 100))
  const layoutCheck = await browser.evaluate(`(() => {
    const host = document.querySelector('#app > div')
    const sr = host.shadowRoot
    const root = sr.querySelector('.wb-root')
    return {
      theme: host.dataset.theme,
      overflowX: root.scrollWidth - root.clientWidth,
      warns: window.__consoleWarns,
    }
  })()`)
  assert.equal(layoutCheck.theme, 'dark')
  assert.ok(layoutCheck.overflowX <= 2, `640px 窄屏不应横向溢出，实际 ${layoutCheck.overflowX}px`)
  assert.deepEqual(layoutCheck.warns, [])
})
