import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { chromePath, launchBrowser } from './workbench-browser.mjs'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

const HAS_CHROME = existsSync(chromePath())

test('Phase 5 (Real Headless Chrome E2E): 全画布 Cytoscape.js 图谱、核实闭环、区域点选、运维分离与明暗/窄屏核验', {
  skip: !HAS_CHROME ? 'Chrome binary unavailable' : false,
  timeout: 45_000,
}, async (t) => {
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const core = createWorkbenchCore({
    store,
    logger: silentLogger,
    now: () => Date.parse('2026-04-12T10:00:00Z'),
  })

  // 预置完整业务数据：项目、事情、冲突/待核实断言、人物（含疑似重复）、用户设定、暂缓下沉项
  store.updateSettings({ onboardingCompleted: true, provider: 'deepseek', model: 'deepseek-reasoner', sessionEnabled: true, workspacePaths: ['/tmp/demo-repo'] })
  store.setBinding({ sessionId: 'sess-e2e', title: '小助理', cwd: '/tmp/.assistant' }, 0)
  store.appendEpisodicEvents({
    source: { id: 'recording:m1', kind: 'recording', title: '架构评审录音', version: 1 },
    events: [
      {
        eventId: 'ev:1',
        sourceSeq: 1,
        eventType: 'transcript_segment',
        role: 'speaker',
        authority: 'meeting_participant',
        occurredAt: '2026-04-11T09:00:00Z',
        content: '支付网关升级由张伟推进，老张协助验证灰度方案，依赖风控规则更新。',
      },
      {
        eventId: 'ev:ai1',
        sourceSeq: 2,
        eventType: 'assistant_message',
        role: 'assistant',
        authority: 'assistant_statement',
        occurredAt: '2026-04-11T09:30:00Z',
        content: '预计周四晚 20 点开始 10% 灰度放量。',
      },
    ],
  })
  const applied = store.applyPlan({
    actorAuthority: 'meeting_participant',
    plan: {
      domains: [{ domainId: 'dom:pay', name: '支付系统', definition: '交易核心链路', evidence: [{ eventId: 'ev:1', quote: '支付网关升级' }] }],
      matters: [
        {
          matterId: 'mat:gw',
          domainId: 'dom:pay',
          title: '支付网关升级',
          summary: '灰度切流与回滚演练',
          identityAttrs: { domain: 'pay', object: '支付网关升级', intent: '灰度切流' },
          evidence: [{ eventId: 'ev:1', quote: '支付网关升级由张伟推进' }],
        },
        {
          matterId: 'mat:risk',
          domainId: 'dom:pay',
          title: '风控规则更新',
          summary: '配套风控策略发布',
          identityAttrs: { domain: 'pay', object: '风控规则更新', intent: '配套发布' },
          evidence: [{ eventId: 'ev:1', quote: '依赖风控规则更新' }],
        },
      ],
      people: [
        { personId: 'per:zw', label: '张伟', aliases: ['老张'], evidence: [{ eventId: 'ev:1', quote: '张伟推进' }] },
        { personId: 'per:lz', label: '老张', evidence: [{ eventId: 'ev:1', quote: '老张协助验证' }] },
      ],
      relations: [
        { fromKind: 'person', fromId: 'per:zw', toKind: 'matter', toId: 'mat:gw', relationKind: 'responsible_for', evidence: [{ eventId: 'ev:1', quote: '支付网关升级由张伟推进' }] },
        { fromKind: 'matter', fromId: 'mat:gw', toKind: 'matter', toId: 'mat:risk', relationKind: 'depends_on', condition: { scope: { matterIds: ['mat:gw'] } }, evidence: [{ eventId: 'ev:1', quote: '依赖风控规则更新' }] },
      ],
    },
  })
  assert.equal(applied.ok, true)

  // 添加一条 AI 待核实断言 + 一条项目级设定 + 一条 L3 暂缓（用于验证结构化已下沉）
  store.applyPlan({
    actorAuthority: 'assistant_statement',
    plan: {
      claims: [{
        subjectKind: 'matter',
        subjectId: 'mat:gw',
        domainId: 'dom:pay',
        attribute: 'gray_window',
        claimKind: 'fact',
        value: '周四晚 20 点 10% 灰度放量',
        evidence: [{ eventId: 'ev:ai1', quote: '预计周四晚 20 点开始 10% 灰度放量' }],
      }],
    },
  })
  core.createMaterial({ operationId: 'op:e2e-dir', kind: 'directive', title: '发版禁令', body: '周五下午禁止变更网关', scope: 'dom:pay' })
  core.setViewPreference({ targetKind: 'matter', targetId: 'mat:risk', snoozeUntil: '2026-04-20T00:00:00Z' })

  const wbHandler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/e2e-workbench.html') {
      const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Workbench v3 E2E</title>
<style>html,body,#app{margin:0;padding:0;width:100%;height:100vh;overflow:hidden;font-family:-apple-system,sans-serif;}</style>
</head>
<body>
<div id="app"></div>
<script type="module">
  window.__consoleWarns = []
  const _origWarn = console.warn
  console.warn = (...a) => { window.__consoleWarns.push(a.map(String).join(' ')); _origWarn.apply(console, a) }
  import { mountWorkbench } from '/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.8.0-v4'
  const pushedRefs = []
  const listeners = { picker: new Set(), rail: new Set(), locate: new Set(), memoryChanged: new Set() }
  const bridge = {
    isRailOpen: () => true,
    toggleRail: () => true,
    setPickerActive: () => {},
    pushReference: (ref) => { pushedRefs.push(ref) },
    removeReference: () => {},
    subscribe: (k, fn) => { listeners[k]?.add(fn); return () => listeners[k]?.delete(fn) },
  }
  window.__pushedRefs = pushedRefs
  window.__bridgeEmit = (k, p) => { for (const fn of listeners[k] ?? []) fn(p) }
  mountWorkbench(document.getElementById('app'), { bridge })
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
    store.close()
  })

  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  await browser.navigate(`http://127.0.0.1:${port}/e2e-workbench.html`)
  await wait(500)

  // 1) 首屏默认进入「今日」Todo 工作台，主导航为「今日 / 简报 / 执行 / 事情」4 项；切入「简报」验证高管简报、顶栏图标与无旧版 wb-dock
  const navCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div')?.shadowRoot
    if (!sr) return { ok: false, reason: 'no shadowRoot' }
    const navLabels = [...sr.querySelectorAll('nav button')].map((b) => b.textContent.replace(/\\d+$/u, '').trim())
    const hasTodayHead = Boolean(sr.querySelector('[data-wb-today-head="true"]'))
    const briefTab = [...sr.querySelectorAll('nav button')].find((b) => b.textContent.includes('简报'))
    briefTab?.click()
    return { ok: true, navLabels, hasTodayHead }
  })()`)
  assert.equal(navCheck.ok, true)
  assert.deepEqual(navCheck.navLabels, ['今日', '简报', '执行', '事情'], 'v6 主导航应为「今日」「简报」「执行」「事情」四项')
  assert.equal(navCheck.hasTodayHead, true, '首屏应默认进入「今日 Todo」三分区工作台')
  await wait(120)

  const homeCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div')?.shadowRoot
    if (!sr) return { ok: false, reason: 'no shadowRoot' }
    const text = sr.textContent || ''
    return {
      ok: true,
      hasDock: Boolean(sr.querySelector('.wb-dock')),
      hasHero: text.includes('支付网关升级'),
      hasCalmStrip: text.includes('当下没有需要你拍板的分歧或卡点'),
      hasSunk: text.includes('已下沉'),
      hasMemoryIconBtn: Boolean(sr.querySelector('button[aria-label="记忆图谱"]')),
      hasSourcesIconBtn: Boolean(sr.querySelector('button[aria-label="来源与同步"]')),
      hasPickerBtn: Boolean(sr.querySelector('button[aria-label="选取页面区域"]')),
    }
  })()`)
  assert.equal(homeCheck.ok, true)
  assert.equal(homeCheck.hasDock, false, '底部旧版命令栏 wb-dock 必须彻底移除')
  assert.equal(homeCheck.hasHero, true)
  assert.equal(homeCheck.hasCalmStrip, true, '无分歧时简报首屏应显示平静的零拍板提示条')
  assert.equal(homeCheck.hasSunk, true)
  assert.equal(homeCheck.hasMemoryIconBtn, true, '记忆图谱应作为顶栏次级图标入口')
  assert.equal(homeCheck.hasSourcesIconBtn, true, '来源与同步应作为顶栏次级图标入口')
  assert.equal(homeCheck.hasPickerBtn, false, '开发者式区域点选按钮必须彻底移除')

  // 2) 一键联动右侧私人助理：点击卡片「和助理聊」直接向 bridge 推送带 refId/token 的引用
  const chatPushCheck = await browser.evaluate(`(async () => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btn = [...sr.querySelectorAll('button')].find((b) => b.textContent.includes('和助理聊'))
    if (btn) btn.click()
    await new Promise((r) => setTimeout(r, 150))
    return { clicked: Boolean(btn), pushedCount: window.__pushedRefs.length, token: window.__pushedRefs[0]?.token || '' }
  })()`)
  assert.equal(chatPushCheck.clicked, true, '简报卡片应提供一键「和助理聊」按钮')
  assert.equal(chatPushCheck.pushedCount, 1)
  assert.match(chatPushCheck.token, /^@wb\[ref_[a-f0-9]+\|matter\|/)

  // 3) 进入事情详情页 -> 验证「关键里程碑」与「和助理聊这件事」，且零前台核实债务（无待核实标签与逐条确认/否定按钮）
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const btn = [...sr.querySelectorAll('button')].find((b) => b.textContent.trim() === '详情')
    btn.click()
  })()`)
  await wait(350)
  const dossierCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const text = sr.textContent || ''
    return {
      hasPendingVerifyNode: Boolean(sr.querySelector('.wb-snapshot-item.is-pending-verify')),
      hasPendingVerifyText: text.includes('待核实'),
      hasKeyMilestoneHead: text.includes('关键里程碑'),
      hasChatMatterCta: text.includes('和助理聊这件事'),
    }
  })()`)
  assert.equal(dossierCheck.hasPendingVerifyNode, false, 'v4 详情页不应渲染前台待核实债务卡片')
  assert.equal(dossierCheck.hasPendingVerifyText, false, 'v4 详情页不应出现「待核实」催办标签')
  assert.equal(dossierCheck.hasKeyMilestoneHead, true, 'v4 详情页左栏应展示「关键里程碑」')
  assert.equal(dossierCheck.hasChatMatterCta, true, 'v4 详情页顶部应展示「和助理聊这件事」')

  // 4) 通过顶栏图标进入「记忆图谱」-> 真实加载 Cytoscape.js 渲染 Canvas + 悬浮岛 + 疑似重复滑动 Inspector
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('button[aria-label="记忆图谱"]').click()
  })()`)
  await wait(900)
  const graphCheck = await browser.evaluate(`(async () => {
    const sr = document.querySelector('#app > div').shadowRoot
    const canvasHost = sr.querySelector('.wb-graph-canvas')
    const canvases = canvasHost ? canvasHost.querySelectorAll('canvas') : []
    const rect = canvasHost ? canvasHost.getBoundingClientRect() : { width: 0, height: 0 }
    const dupBtn = [...sr.querySelectorAll('button')].find((b) => b.textContent.includes('疑似重复'))
    if (dupBtn) dupBtn.click()
    await new Promise((r) => setTimeout(r, 150))
    const inspector = sr.querySelector('.wb-graph-inspector')
    return {
      canvasCount: canvases.length,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      hasDupBtn: Boolean(dupBtn),
      inspectorVisible: Boolean(inspector && !inspector.hidden),
      inspectorHasPair: Boolean(inspector && inspector.textContent.includes('张伟') && inspector.textContent.includes('老张')),
    }
  })()`)
  assert.ok(graphCheck.canvasCount >= 1, `真实浏览器内应由 Cytoscape.js 渲染 Canvas（实测 ${graphCheck.canvasCount}）`)
  assert.ok(graphCheck.width > 300 && graphCheck.height > 250, `图谱画布尺寸应铺满容器（实测 ${graphCheck.width}x${graphCheck.height}）`)
  assert.equal(graphCheck.hasDupBtn, true)
  assert.equal(graphCheck.inspectorVisible, true)
  assert.equal(graphCheck.inspectorHasPair, true)

  // 5) 灌入一组真实异源冲突断言并进入事情详情页（含冲突裁决卡片「采用」主按钮、顶部「收起沟通」主按钮、状态/冲突胶囊），
  //    分别注入 DSH 0.2.2 真实暗色与亮色全量 CSS 变量并执行自动 WCAG AA 对比度审计
  store.appendEpisodicEvents({
    source: { id: 'session:biz2', kind: 'session', title: '发布值班会话', version: 1 },
    events: [{
      eventId: 'ev:biz2',
      sourceSeq: 1,
      eventType: 'user_message',
      role: 'user',
      authority: 'user_direct',
      occurredAt: '2026-04-12T08:00:00Z',
      content: '这次灰度放量由老张主导验证。',
    }],
  })
  store.applyPlan({
    actorAuthority: 'meeting_participant',
    plan: {
      claims: [{
        subjectKind: 'matter',
        subjectId: 'mat:gw',
        domainId: 'dom:pay',
        attribute: 'rollout_owner',
        claimKind: 'decision',
        value: '由张伟全权负责灰度发布',
        evidence: [{ eventId: 'ev:1', quote: '支付网关升级由张伟推进' }],
      }],
    },
  })
  store.applyPlan({
    actorAuthority: 'user_direct',
    plan: {
      claims: [{
        subjectKind: 'matter',
        subjectId: 'mat:gw',
        domainId: 'dom:pay',
        attribute: 'rollout_owner',
        claimKind: 'decision',
        value: '由老张主导灰度放量验证',
        evidence: [{ eventId: 'ev:biz2', quote: '这次灰度放量由老张主导验证。' }],
      }],
    },
  })
  const contestedCount = store.listClaims({ subjectKind: 'matter', subjectId: 'mat:gw' }).filter((c) => c.status === 'contested').length
  assert.ok(contestedCount >= 2, `应成功写入冲突断言以测试「采用」主按钮配色（实测 contested=${contestedCount}）`)
  await browser.evaluate(`(() => {
    window.__bridgeEmit('memoryChanged', { source: 'test' })
    window.__bridgeEmit('locate', { type: 'matter', id: 'mat:gw' })
  })()`)
  await wait(450)

  const auditScript = `(() => {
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
    const hostEl = document.querySelector('#app > div')
    const sr = hostEl.shadowRoot
    const rootEl = sr.querySelector('.wb-root')
    const rootBg = parseRgba(getComputedStyle(rootEl).backgroundColor)
    const firstCard = sr.querySelector('.wb-card')
    const cardBg = firstCard ? parseRgba(getComputedStyle(firstCard).backgroundColor) : null
    const overlayProbe = document.createElement('div')
    overlayProbe.style.cssText = 'position:fixed;background:var(--wb-overlay);pointer-events:none;width:1px;height:1px;'
    sr.append(overlayProbe)
    const overlayRgba = parseRgba(getComputedStyle(overlayProbe).backgroundColor)
    overlayProbe.remove()

    const inspect = (selector) => [...sr.querySelectorAll(selector)]
      .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
      .map((el) => {
        const cs = getComputedStyle(el)
        const bg = effectiveBg(el, rootBg)
        const fg = parseRgba(cs.color)
        return {
          text: (el.value || el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 32),
          bg: cs.backgroundColor,
          fg: cs.color,
          bgRgb: bg ? bg.slice(0, 3) : null,
          bgLum: bg ? Number(lum(bg).toFixed(3)) : 0,
          borderColor: cs.borderTopColor,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          contrast: bg && fg ? ratio(bg, fg) : 0,
          current: el.getAttribute('aria-current') || '',
        }
      })

    const resolveTokenColor = (varName) => {
      const probe = document.createElement('span')
      probe.style.cssText = 'color:var(' + varName + ');position:fixed;pointer-events:none;'
      rootEl.append(probe)
      const color = getComputedStyle(probe).color
      probe.remove()
      return color
    }

    const probeSelectionAndToast = async () => {
      const candidates = [...sr.querySelectorAll('[data-wb-surface], [data-wb-region]')]
      let pickedTextNode = null
      for (const container of candidates) {
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
        let node
        while ((node = walker.nextNode())) {
          const val = (node.nodeValue || '').trim()
          const parent = node.parentElement
          if (val.length >= 6 && parent && parent.getBoundingClientRect().width > 0 && parent.getBoundingClientRect().height > 0) {
            pickedTextNode = node
            break
          }
        }
        if (pickedTextNode) break
      }
      if (!pickedTextNode) return { ok: false, reason: 'no selectable text inside [data-wb-surface]/[data-wb-region]' }
      const range = document.createRange()
      const raw = pickedTextNode.nodeValue || ''
      const firstNonSpace = raw.search(/\\S/u)
      range.setStart(pickedTextNode, Math.max(0, firstNonSpace))
      range.setEnd(pickedTextNode, Math.min(raw.length, Math.max(0, firstNonSpace) + 6))
      const sel = (typeof sr.getSelection === 'function' ? sr.getSelection() : null) ?? document.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      pickedTextNode.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }))
      await new Promise((r) => setTimeout(r, 60))

      const pop = sr.querySelector('.wb-selection-pop')
      const popRect = pop ? pop.getBoundingClientRect() : { width: 0, height: 0 }
      const popInfo = pop && !pop.hidden && popRect.width > 0 ? (() => {
        const cs = getComputedStyle(pop)
        const bg = effectiveBg(pop, rootBg)
        const fg = parseRgba(cs.color)
        return {
          visible: true,
          text: pop.textContent.trim(),
          bg: cs.backgroundColor,
          fg: cs.color,
          bgRgb: bg ? bg.slice(0, 3) : null,
          bgLum: bg ? Number(lum(bg).toFixed(3)) : 0,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          contrast: bg && fg ? ratio(bg, fg) : 0,
        }
      })() : { visible: false }

      if (pop && !pop.hidden) pop.click()
      await new Promise((r) => setTimeout(r, 40))

      const toast = sr.querySelector('.wb-toast')
      const toastRect = toast ? toast.getBoundingClientRect() : { width: 0, height: 0 }
      const toastInfo = toast && !toast.hidden && toastRect.width > 0 ? (() => {
        const cs = getComputedStyle(toast)
        const bg = effectiveBg(toast, rootBg)
        const fg = parseRgba(cs.color)
        return {
          visible: true,
          text: toast.textContent.trim(),
          bg: cs.backgroundColor,
          fg: cs.color,
          bgRgb: bg ? bg.slice(0, 3) : null,
          bgLum: bg ? Number(lum(bg).toFixed(3)) : 0,
          borderColor: cs.borderTopColor,
          borderWidth: cs.borderTopWidth,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          contrast: bg && fg ? ratio(bg, fg) : 0,
        }
      })() : { visible: false }

      return { ok: true, pop: popInfo, toast: toastInfo }
    }

    return probeSelectionAndToast().then((floating) => ({
      hostTheme: hostEl.dataset.theme,
      rootBg,
      cardBg,
      overlayAlpha: overlayRgba ? overlayRgba[3] : 1,
      tokens: {
        ink: resolveTokenColor('--wb-ink'),
        ink2: resolveTokenColor('--wb-ink-2'),
        brandText: resolveTokenColor('--wb-brand-text'),
      },
      floating,
      primaryBtns: inspect('.wb-btn.is-primary'),
      plainBtns: inspect('.wb-btn:not(.is-primary):not(.is-subtle):not(.is-ghost):not(.is-danger):not(.is-warn)'),
      iconBtns: inspect('.wb-icon-btn:not(.is-active):not(.is-alert)'),
      navTabs: inspect('.wb-nav-tab'),
      inlineLinks: inspect('.wb-link-inline:not(.wb-sunk-title)'),
      chips: inspect('.wb-chip'),
      selectPills: inspect('.wb-select-pill'),
      statusSelects: inspect('.wb-status-select'),
      pinBtns: inspect('.wb-pin-btn'),
      searchInputs: inspect('.wb-search-input'),
      contestedPills: inspect('.wb-pill.is-contested'),
      brandPills: inspect('.wb-pill.is-brand'),
      milestonePoints: inspect('.wb-milestone-point-text'),
      titles: inspect('.wb-card-title'),
      hints: inspect('.wb-hint'),
    }))
  })()`

  const assertDualThemeControls = (audit, label, { isDark, checkFloating = true }) => {
    if (checkFloating) {
      assert.equal(audit.floating.ok, true, `${label} 应能触发划词选区并定位浮标: ${audit.floating.reason || ''}`)
      assert.equal(audit.floating.pop.visible, true, `${label} 划词引用浮标 .wb-selection-pop 必须弹出并可见`)
      assert.equal(audit.floating.pop.text, '+ 引用选中文字')
      assert.equal(audit.floating.pop.fontSize, '11.5px', `${label} .wb-selection-pop 字号不应被 reset 覆盖（实测 ${audit.floating.pop.fontSize}）`)
      assert.equal(audit.floating.pop.fontWeight, '600', `${label} .wb-selection-pop 字重不应被 reset 覆盖（实测 ${audit.floating.pop.fontWeight}）`)
      assert.notEqual(audit.floating.pop.fg, audit.floating.pop.bg, `${label} .wb-selection-pop 绝不能出现同色隐字`)
      assert.ok(audit.floating.pop.contrast >= 4.5, `${label} .wb-selection-pop WCAG 对比度必须 ≥ 4.5（实测 ${audit.floating.pop.contrast}, fg=${audit.floating.pop.fg}, bg=${audit.floating.pop.bg}）`)
      if (isDark) {
        assert.ok(audit.floating.pop.bgLum < 0.35, `暗色模式 .wb-selection-pop 不得出现刺眼纯白胶囊（实测 bg=${audit.floating.pop.bg}, lum=${audit.floating.pop.bgLum}）`)
      }

      assert.equal(audit.floating.toast.visible, true, `${label} 点击划词浮标后 .wb-toast 必须弹出并可见`)
      assert.equal(audit.floating.toast.text.includes('已引用'), true, `${label} Toast 应提示已引用（实测 ${audit.floating.toast.text}）`)
      assert.equal(audit.floating.toast.fontSize, '12px', `${label} .wb-toast 字号应为 12px`)
      assert.equal(audit.floating.toast.borderWidth, '1px', `${label} .wb-toast 应带 1px 轮廓边框`)
      assert.ok(audit.floating.toast.contrast >= 4.5, `${label} .wb-toast WCAG 对比度必须 ≥ 4.5（实测 ${audit.floating.toast.contrast}, fg=${audit.floating.toast.fg}, bg=${audit.floating.toast.bg}）`)
      if (isDark) {
        assert.ok(audit.floating.toast.bgLum < 0.12, `暗色模式 .wb-toast 必须使用深色高对比浮层而非刺眼白底（实测 bg=${audit.floating.toast.bg}, lum=${audit.floating.toast.bgLum}）`)
      }
    }

    // 校验 :where(...) 降级后受影响单类控件恢复预期字色与字号且无对比度回归
    assert.ok(audit.navTabs.length >= 2, `${label} 顶栏应渲染主导航标签`)
    for (const tab of audit.navTabs) {
      assert.equal(tab.fontSize, '13px', `${label} 导航标签「${tab.text}」字号应恢复为 13px（实测 ${tab.fontSize}）`)
      if (tab.current !== 'page') {
        assert.equal(tab.fg, audit.tokens.ink2, `${label} 未选中导航标签「${tab.text}」字色应恢复为 --wb-ink-2（实测 ${tab.fg} vs ${audit.tokens.ink2}）`)
      }
      assert.ok(tab.contrast >= 4.5, `${label} 导航标签「${tab.text}」WCAG 对比度必须 ≥ 4.5（实测 ${tab.contrast}）`)
    }
    assert.ok(audit.iconBtns.length >= 2, `${label} 顶栏应存在未激活图标按钮`)
    for (const btn of audit.iconBtns) {
      assert.equal(btn.fg, audit.tokens.ink2, `${label} 图标按钮「${btn.text}」字色应恢复为 --wb-ink-2（实测 ${btn.fg} vs ${audit.tokens.ink2}）`)
      assert.ok(btn.contrast >= 4.5, `${label} 图标按钮「${btn.text}」WCAG 对比度必须 ≥ 4.5（实测 ${btn.contrast}）`)
    }
    for (const btn of audit.plainBtns) {
      assert.ok(btn.fontSize === '12px' || btn.fontSize === '11.5px', `${label} 按钮「${btn.text}」字号应为 12px/11.5px（实测 ${btn.fontSize}）`)
      assert.ok(btn.contrast >= 4.5, `${label} 按钮「${btn.text}」WCAG 对比度必须 ≥ 4.5（实测 ${btn.contrast}）`)
    }
    for (const link of audit.inlineLinks) {
      assert.equal(link.fg, audit.tokens.brandText, `${label} 行内链接「${link.text}」字色应恢复为 --wb-brand-text（实测 ${link.fg} vs ${audit.tokens.brandText}）`)
      assert.equal(link.fontSize, '11.5px', `${label} 行内链接「${link.text}」字号应为 11.5px（实测 ${link.fontSize}）`)
      assert.ok(link.contrast >= 4.5, `${label} 行内链接「${link.text}」WCAG 对比度必须 ≥ 4.5（实测 ${link.contrast}）`)
    }
    for (const sel of audit.statusSelects) {
      assert.equal(sel.fontSize, '11px', `${label} 状态下拉「${sel.text}」字号应恢复为 11px（实测 ${sel.fontSize}）`)
      assert.equal(sel.fontWeight, '600', `${label} 状态下拉「${sel.text}」字重应恢复为 600（实测 ${sel.fontWeight}）`)
      assert.ok(sel.contrast >= 4.5, `${label} 状态下拉「${sel.text}」WCAG 对比度必须 ≥ 4.5（实测 ${sel.contrast}）`)
    }
    for (const item of [...audit.chips, ...audit.selectPills, ...audit.pinBtns, ...audit.searchInputs]) {
      assert.ok(item.contrast >= 4.5, `${label} 控件「${item.text}」WCAG 对比度必须 ≥ 4.5（实测 ${item.contrast}, fg=${item.fg}, bg=${item.bg}）`)
    }
  }

  // 5a) DSH 0.2.2 真实暗色模式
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
  await wait(250)
  const darkAudit = await browser.evaluate(auditScript)
  assert.equal(darkAudit.hostTheme, 'dark', '应实时跟随 DSH body[data-ds-dark-theme] 切换至暗色主题')
  assert.deepEqual(darkAudit.rootBg.slice(0, 3), [21, 21, 23], '暗色工作台底色应继承 DSH --dsw-alias-bg-base (#151517)')
  assert.deepEqual(darkAudit.cardBg.slice(0, 3), [33, 33, 35], '暗色卡片应继承 DSH --dsw-alias-card-fill (#212123)')
  assert.ok(darkAudit.overlayAlpha > 0.3 && darkAudit.overlayAlpha < 0.85, `暗色弹窗遮罩必须半透明而非不透明灰（实测 alpha=${darkAudit.overlayAlpha}）`)
  assert.ok(darkAudit.primaryBtns.length >= 2, `暗色详情页应存在含「采用」与顶部主按钮在内的多个主按钮（实测 ${darkAudit.primaryBtns.length}）`)
  for (const item of [...darkAudit.primaryBtns, ...darkAudit.contestedPills, ...darkAudit.brandPills, ...darkAudit.milestonePoints, ...darkAudit.titles, ...darkAudit.hints]) {
    assert.ok(item.contrast >= 4.5, `暗色模式「${item.text}」WCAG 对比度必须 ≥ 4.5（实测 ${item.contrast}, fg=${item.fg}, bg=${item.bg}）`)
  }
  assertDualThemeControls(darkAudit, '暗色详情页', { isDark: true })

  // 5a-2) 暗色模式下切到「事情」列表页，核验 .wb-chip / .wb-select-pill / .wb-status-select / .wb-pin-btn 等单类控件
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const mattersTab = [...sr.querySelectorAll('nav button')].find((b) => b.textContent.includes('事情'))
    if (mattersTab) mattersTab.click()
  })()`)
  await wait(250)
  const darkMattersAudit = await browser.evaluate(auditScript)
  assert.ok(darkMattersAudit.chips.length >= 1, '事情列表页应渲染筛选 .wb-chip')
  assert.ok(darkMattersAudit.statusSelects.length >= 1, '事情列表页应渲染行内 .wb-status-select')
  assertDualThemeControls(darkMattersAudit, '暗色事情列表页', { isDark: true, checkFloating: false })

  // 切回事情详情页以继续亮色对比度审计
  await browser.evaluate(`(() => { window.__bridgeEmit('locate', { type: 'matter', id: 'mat:gw' }) })()`)
  await wait(350)

  // 5b) DSH 0.2.2 真实亮色模式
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
  await wait(250)
  const lightAudit = await browser.evaluate(auditScript)
  assert.equal(lightAudit.hostTheme, 'light', '移除 data-ds-dark-theme 后应实时切回亮色主题')
  assert.notDeepEqual(lightAudit.rootBg.slice(0, 3), lightAudit.cardBg.slice(0, 3), '亮色模式画布底色与白色卡片应具备清晰层次区分')
  assert.ok(lightAudit.overlayAlpha > 0.2 && lightAudit.overlayAlpha < 0.85, `亮色弹窗遮罩必须半透明（实测 alpha=${lightAudit.overlayAlpha}）`)
  for (const item of [...lightAudit.primaryBtns, ...lightAudit.contestedPills, ...lightAudit.brandPills, ...lightAudit.milestonePoints, ...lightAudit.titles, ...lightAudit.hints]) {
    assert.ok(item.contrast >= 4.5, `亮色模式「${item.text}」WCAG 对比度必须 ≥ 4.5（实测 ${item.contrast}, fg=${item.fg}, bg=${item.bg}）`)
  }
  assertDualThemeControls(lightAudit, '亮色详情页', { isDark: false })

  // 5b-1) 亮色模式下同样切到「事情」列表页，核验单类控件恢复效果与双主题对比度
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const mattersTab = [...sr.querySelectorAll('nav button')].find((b) => b.textContent.includes('事情'))
    if (mattersTab) mattersTab.click()
  })()`)
  await wait(250)
  const lightMattersAudit = await browser.evaluate(auditScript)
  assert.ok(lightMattersAudit.chips.length >= 1, '亮色事情列表页应渲染筛选 .wb-chip')
  assert.ok(lightMattersAudit.statusSelects.length >= 1, '亮色事情列表页应渲染行内 .wb-status-select')
  assertDualThemeControls(lightMattersAudit, '亮色事情列表页', { isDark: false, checkFloating: false })

  // 5b-2) 切回记忆图谱确认明暗切换期间 Cytoscape 无无效样式属性告警（如 8 位 hex 边框或非法字重）
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('button[aria-label="记忆图谱"]').click()
  })()`)
  await wait(450)
  const invalidStyleWarns = await browser.evaluate(`(window.__consoleWarns || []).filter((w) => /style property .* is invalid/i.test(w))`)
  assert.deepEqual(invalidStyleWarns, [], `Cytoscape 图谱样式在真实 DSH 0.2.2 亮/暗 token 下不应出现无效属性告警: ${JSON.stringify(invalidStyleWarns)}`)

  // 5c) 窄屏 480px 暗色布局无横向溢出
  await browser.setDarkMode(true)
  await browser.evaluate(`document.body.setAttribute('data-ds-dark-theme', '')`)
  await browser.setViewport(480, 860)
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('button[aria-label="来源与同步"]').click()
  })()`)
  await wait(250)
  const narrowCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const rootEl = sr.querySelector('.wb-root')
    const text = sr.textContent || ''
    return {
      overflowPx: Math.round((rootEl.scrollWidth || 0) - (rootEl.clientWidth || 0)),
      hasWorkspaceSection: text.includes('工作区会话'),
      leaksTelemetry: text.includes('缓存命中'),
    }
  })()`)
  assert.ok(narrowCheck.overflowPx <= 2, `窄屏 480px 不应横向溢出（实测 ${narrowCheck.overflowPx}px）`)
  assert.equal(narrowCheck.hasWorkspaceSection, true)
  assert.equal(narrowCheck.leaksTelemetry, false)

  assert.deepEqual(browser.exceptions, [], `真实浏览器 E2E 期间不允许出现未捕获异常: ${JSON.stringify(browser.exceptions)}`)
})
