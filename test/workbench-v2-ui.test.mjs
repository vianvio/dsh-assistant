/**
 * test/workbench-v2-ui.test.mjs —— 工作台 v2.0 界面辅助、双密度持久化、
 * Stage 1 默认 max + 用户可配置、离线积压打开补跑 Stage 2、多源冲突 0-LLM 拍板与 Domain 直编测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createMemoryStore, DEFAULT_SETTINGS } from '../src/workbench-memory-store.js'
import { createTelemetry, resolveRoleCallConfig } from '../src/workbench-telemetry.js'
import { createEpisodeDigester } from '../src/workbench-episode-digest.js'
import { createSynthesis } from '../src/workbench-synthesis.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT, WORKBENCH_ASSETS } from '../src/workbench-endpoint.js'
import {
  DENSITY_OPTIONS,
  STAGE1_EFFORT_OPTIONS,
  STAGE2_EFFORT_OPTIONS,
  authorityMeta,
  buildMatterSnapshotBuckets,
  claimAuthoritySummary,
  cleanEpisodeSummary,
  deriveMilestoneHeadline,
  formatDuration,
  formatPercent,
  formatTokens,
  groupContestedClaims,
  humanizeAttribute,
  humanizeClaim,
  materialDraft,
  materialPatch,
  relationKindLabel,
  resolveMatterMilestones,
  resolveRelatedMatters,
  workspaceReference,
} from '../src/workbench-workspace-view.js'
import { condenseSessionEvents, stripHarnessNoise } from '../src/workbench-memory-rules.js'

test('v2.0 UI helpers: 5-tier authority, contested grouping, density/effort options, formatters', () => {
  assert.equal(authorityMeta('user_calibration').rank, 5)
  assert.equal(authorityMeta('assistant_statement').tone, 'ai')
  assert.equal(DENSITY_OPTIONS.map((o) => o.value).join(','), 'comfortable,compact')
  assert.equal(STAGE1_EFFORT_OPTIONS[0].value, 'max')
  assert.equal(STAGE2_EFFORT_OPTIONS[0].value, 'max')

  assert.equal(formatTokens(1_081_758), '1.08M')
  assert.equal(formatTokens(45_200), '45.2k')
  assert.equal(formatPercent(0.6377), '63.8%')
  assert.equal(formatDuration(8280), '8.3s')

  const groups = groupContestedClaims([
    { claimId: 'c1', attribute: 'owner', value: '张三', evidence: [{ authority: 'meeting_participant', quote: '张三负责' }] },
    { claimId: 'c2', attribute: 'owner', value: '李四', evidence: [{ authority: 'user_direct', quote: '李四接手' }] },
    { claimId: 'c3', attribute: 'deadline', value: '周五', evidence: [{ authority: 'assistant_statement', quote: '可能周五' }] },
  ])
  assert.equal(groups.length, 2)
  assert.equal(groups[0].attribute, 'owner')
  assert.equal(groups[0].items.length, 2)

  const aiAuth = claimAuthoritySummary(groups[1].items[0])
  assert.equal(aiAuth.onlyAi, true)
  assert.equal(aiAuth.highest, 'assistant_statement')

  const domPatch = materialPatch({ targetType: 'project' }, { title: '支付重构', body: '网关二期' })
  assert.deepEqual(domPatch, { name: '支付重构', definition: '网关二期' })

  const perDraft = materialDraft({ kind: 'person', title: '张三', aliases: ['发言人1', '老张'] })
  assert.equal(perDraft.aliases, '发言人1、老张')
  const perPatch = materialPatch({ targetType: 'person' }, { title: '张三', body: '架构师', aliases: '发言人1, 老张' })
  assert.deepEqual(perPatch.aliases, ['发言人1', '老张'])

  const ref = workspaceReference('matter', { id: 'mat:1', title: '网关上线', oneLine: '本周五上线', version: 2 })
  assert.equal(ref.id, 'card:matter:mat:1')
  assert.equal(ref.snapshot.objectRef.type, 'matter')
})

test('Default max effort + user-configurable effort & uiDensity + offline catch-up Stage 2 + 0-LLM contested resolution', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  const calls = []
  let fakeNow = Date.parse('2026-11-21T01:00:00Z')
  const now = () => fakeNow

  try {
    // 1) 默认值验证：统一使用单一 reasoningEffort（默认 max，由宿主 ModelSelect 选择），布局密度默认 comfortable
    assert.equal('extractionEffort' in DEFAULT_SETTINGS, false)
    assert.equal(DEFAULT_SETTINGS.reasoningEffort, 'max')
    assert.equal(DEFAULT_SETTINGS.extractionMaxTokens, 16384)
    assert.equal(DEFAULT_SETTINGS.uiDensity, 'comfortable')

    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash' })
    const s1Default = resolveRoleCallConfig('episode_digest', store.settings())
    const s2Default = resolveRoleCallConfig('attention_synthesis', store.settings())
    assert.equal(s1Default.reasoningEffort, 'max')
    assert.equal(s2Default.reasoningEffort, 'max')

    const telemetry = createTelemetry({
      store,
      now,
      transport: async ({ role, reasoningEffort, purpose }) => {
        calls.push({ purpose, reasoningEffort })
        if (purpose === 'workbench:episode_digest') {
          return {
            text: JSON.stringify({
              nothingNew: false,
              episodeKind: 'work_session',
              episodeSummary: '推进支付网关上线并确认负责人变更。',
              domains: [{ ref: 'd1', name: '支付网关', definition: '核心支付升级', evidence: [{ eventId: 'E1', quote: '支付网关', polarity: 'support' }] }],
              matters: [{ ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '支付网关上线' }, title: '支付网关上线', summary: '推进网关灰度', lifecycleStatus: 'active', evidence: [{ eventId: 'E1', quote: '支付网关上线', polarity: 'support' }] }],
              claims: [
                { subjectKind: 'matter', subjectRef: 'm1', attribute: 'owner', claimKind: 'commitment', value: '张三', evidence: [{ eventId: 'E1', quote: '张三负责支付网关上线', polarity: 'support' }] },
              ],
            }),
            usage: { inputTokens: 300, cacheReadTokens: 100, outputTokens: 180, totalTokens: 580 },
          }
        }
        const m = store.listMatters()[0]
        return {
          text: JSON.stringify({
            ranked: [{
              matterId: m.matterId,
              tier: 'primary',
              oneLine: '支付网关上线待确认负责人。',
              whyNow: '离线会话产生新进展，打开工作台自动补跑。',
              conflicts: [],
              suggestedAction: { kind: 'discuss', label: '核对', text: '确认负责人' },
              evidenceIds: ['ev:ses:off:1'],
            }],
            excludedSummary: ['无额外排除'],
            consolidationHints: [],
          }),
          usage: { inputTokens: 400, cacheReadTokens: 0, outputTokens: 200, totalTokens: 600 },
        }
      },
    })

    const synthesis = createSynthesis({ store, telemetry, now })
    const digester = createEpisodeDigester({
      store,
      telemetry,
      onDigested: (res) => {
        if (res.usefulDeltaCount > 0) {
          synthesis.markAttentionDirty({ immediate: res.episodeKind === 'meeting', triggerKind: 'session_settled' })
        }
      },
    })
    const core = createWorkbenchCore({ store, telemetry, digester, synthesis, now })
    const handler = createWorkbenchHandler(() => core)

    const callHttp = async (method, route, bodyObj) => {
      const payload = bodyObj !== undefined ? [Buffer.from(JSON.stringify(bodyObj))] : []
      const req = Readable.from(payload)
      req.method = method
      req.url = route.startsWith('/plugins/') ? route : `${WORKBENCH_ENDPOINT}${route}`
      req.headers = { host: '127.0.0.1:3000', ...(bodyObj !== undefined ? { 'content-type': 'application/json' } : {}) }
      req.socket = { remoteAddress: '127.0.0.1' }
      let status = 0
      let raw = ''
      const res = {
        headersSent: false, destroyed: false, writableEnded: false,
        writeHead(s) { status = s; this.headersSent = true },
        end(chunk) { if (chunk) raw += String(chunk); this.writableEnded = true },
        once() {}, off() {}, destroy() { this.destroyed = true },
      }
      await handler(req, res)
      return { status, raw, json: raw && raw.startsWith('{') ? JSON.parse(raw) : null }
    }

    // 2) 离线会话结算：Stage 1 用默认 max 跑，但 UI 未打开 → Stage 2 为 0 次！
    store.appendEpisodicEvents({
      source: { id: 'session:off', kind: 'session', title: '离线推进', version: 1 },
      events: [{ eventId: 'ev:ses:off:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '明天由张三负责支付网关上线灰度，记得同步大家。' }],
    })
    store.createEpisode({
      sourceId: 'session:off', sourceVersion: 1, fromSeq: 1, toSeq: 1,
      episodeKind: 'work_session', status: 'settled', title: '离线推进', eventIds: ['ev:ses:off:1'], enqueueDigest: true,
    })
    await digester.drainQueue()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].purpose, 'workbench:episode_digest')
    assert.equal(calls[0].reasoningEffort, 'max')
    assert.equal(synthesis.status().attentionDirty, true)

    // 3) 早上打开工作台（GET /state）→ 自动补跑 1 次 Stage 2（triggerKind = ui_open_catchup）！
    const openRes = await callHttp('GET', '/state')
    assert.equal(openRes.status, 200)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(calls.length, 2)
    assert.equal(calls[1].purpose, 'workbench:attention_synthesis')
    assert.equal(calls[1].reasoningEffort, 'max')
    assert.equal(synthesis.status().attentionDirty, false)
    assert.ok(store.summarizeUsageLedger().byTrigger.ui_open_catchup)

    // 再次打开 /state（未脏）→ 0 次额外调用
    await callHttp('GET', '/state')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(calls.length, 2)

    // 4) 制造异源 contested 冲突，再用 0-LLM resolve_claim 拍板！
    const matterId = store.listMatters()[0].matterId
    store.appendEpisodicEvents({
      source: { id: 'recording:m2', kind: 'recording', title: '评审会', version: 1 },
      events: [{ eventId: 'ev:rec:m2:1', sourceSeq: 1, role: '发言人1', authority: 'meeting_participant', content: '评审会改成李四负责支付网关上线。' }],
    })
    const conflictPlan = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        claims: [{
          subjectKind: 'matter', subjectId: matterId, attribute: 'owner', claimKind: 'commitment', value: '李四',
          evidence: [{ eventId: 'ev:rec:m2:1', quote: '李四负责支付网关上线', polarity: 'support' }],
        }],
      },
    })
    assert.equal(conflictPlan.ok, true)
    assert.equal(store.getMatterDossier(matterId).contestedClaims.length, 2)

    const callsBeforeResolve = calls.length
    const resolveRes = await callHttp('POST', `/focuses/${encodeURIComponent(matterId)}/decisions`, {
      operationId: 'op:resolve-owner',
      choice: 'resolve_claim',
      attribute: 'owner',
      value: '李四',
      claimKind: 'commitment',
    })
    assert.equal(resolveRes.status, 200)
    assert.equal(resolveRes.json.claim.status, 'verified')
    assert.equal(store.getMatterDossier(matterId).contestedClaims.length, 0)
    assert.equal(calls.length, callsBeforeResolve) // 严格 0 LLM！

    // 5) 0-LLM Domain 直接编辑 + 密度与思考强度设置切换
    const dom = store.listDomains()[0]
    const domRes = await callHttp('PATCH', `/materials/${encodeURIComponent(dom.domainId)}`, {
      targetType: 'project',
      expectedVersion: dom.version,
      operationId: 'op:dom-edit',
      patch: { name: '支付网关二期', definition: '新网关灰度与切换' },
    })
    assert.equal(domRes.status, 200)
    assert.equal(domRes.json.material.name, '支付网关二期')

    const setRes = await callHttp('PATCH', '/settings', {
      uiDensity: 'compact',
      reasoningEffort: 'high',
    })
    assert.equal(setRes.status, 200)
    assert.equal(setRes.json.uiDensity, 'compact')
    assert.equal(setRes.json.reasoningEffort, 'high')
    assert.equal(resolveRoleCallConfig('episode_digest', store.settings()).reasoningEffort, 'high')
    assert.equal(resolveRoleCallConfig('attention_synthesis', store.settings()).reasoningEffort, 'high')

    // 6) 静态资源（含新版 CSS/JS）正常提供
    for (const asset of ['workbench-view.js', 'workbench-workspace-view.js', 'workbench.css']) {
      const res = await callHttp('GET', `${WORKBENCH_ASSETS}${asset}`)
      assert.equal(res.status, 200)
      assert.ok(res.raw.length > 500)
    }
  } finally {
    store.close()
  }
})

/** 轻量内存 DOM 桩：用于真正执行 workbench-view.js 的 mountWorkbench 与全部交互路径。 */
function installMiniDom() {
  class FakeNode {
    constructor(nodeType) {
      this.nodeType = nodeType
      this.parentElement = null
      this.children = []
      this.listeners = new Map()
    }
    append(...items) {
      for (const item of items) {
        if (item == null) continue
        const child = typeof item === 'string' ? new FakeText(item) : item
        child.parentElement = this
        this.children.push(child)
      }
    }
    replaceChildren(...items) {
      this.children = []
      this.append(...items)
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this)
        this.parentElement = null
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
    dispatch(type, event = {}) {
      const ev = { target: this, preventDefault() {}, stopPropagation() {}, ...event }
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
    }
    click() { this.dispatch('click') }
    contains(other) {
      if (other === this) return true
      return this.children.some((c) => c.contains?.(other))
    }
    get textContent() {
      const own = this._text ?? ''
      const kids = this.children.map((c) => c.textContent).join('')
      const sr = this.shadowRoot ? this.shadowRoot.textContent : ''
      return own + kids + sr
    }
    set textContent(v) { this._text = String(v ?? ''); this.children = [] }
  }
  class FakeText extends FakeNode {
    constructor(text) { super(3); this._text = String(text ?? '') }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super(1)
      this.tagName = String(tag).toUpperCase()
      this.attrs = new Map()
      this.dataset = {}
      this.style = { cssText: '' }
      this.hidden = false
      this.value = ''
      this.checked = false
      this.disabled = false
      this.className = ''
      this.scrollTop = 0
      this.shadowRoot = null
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('#shadow')
      this.shadowRoot.host = this
      return this.shadowRoot
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.className = String(v)
    }
    getAttribute(k) { return this.attrs.get(k) ?? null }
    getBoundingClientRect() { return { left: 20, top: 20, width: 1000, height: 700 } }
    walk(pred, out = []) {
      if (pred(this)) out.push(this)
      for (const c of this.children) if (c instanceof FakeElement) c.walk(pred, out)
      if (this.shadowRoot) this.shadowRoot.walk(pred, out)
      return out
    }
    querySelector(sel) {
      if (sel === '[data-model-slot="true"]') {
        return this.walk((n) => n.dataset?.modelSlot === 'true')[0] ?? null
      }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1)
        return this.walk((n) => String(n.className).split(/\s+/).includes(cls))[0] ?? null
      }
      return null
    }
  }
  const prev = {
    Node: globalThis.Node,
    Element: globalThis.Element,
    document: globalThis.document,
    fetch: globalThis.fetch,
  }
  globalThis.Node = FakeNode
  globalThis.Element = FakeElement
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeText(t),
    getSelection: () => null,
  }
  return {
    FakeElement,
    restore() {
      globalThis.Node = prev.Node
      globalThis.Element = prev.Element
      globalThis.document = prev.document
      globalThis.fetch = prev.fetch
    },
  }
}

test('workbench-view.js live mountWorkbench execution: all 4 tabs, density toggle, contested resolution, graph, settings, search', async () => {
  const dom = installMiniDom()
  const store = createMemoryStore({ filePath: ':memory:' })
  let server
  let disposeView
  try {
    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash' })
    store.appendEpisodicEvents({
      source: { id: 'recording:r1', kind: 'recording', title: '架构评审会', version: 1 },
      events: [{ eventId: 'ev:r1:1', sourceSeq: 1, role: '发言人1', authority: 'meeting_participant', content: '架构评审会决定由张三负责支付网关验收。' }],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:s1', kind: 'session', title: '联调会话', version: 1 },
      events: [{ eventId: 'ev:s1:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '刚才同步了，改为李四负责支付网关验收。' }],
    })
    const applied1 = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        domains: [{ ref: 'd1', name: '支付系统', definition: '核心支付升级', evidence: [{ eventId: 'ev:r1:1', quote: '支付网关验收', polarity: 'support' }] }],
        matters: [{ ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '支付网关验收' }, title: '支付网关验收', summary: '上线前最终验收', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:r1:1', quote: '支付网关验收', polarity: 'support' }] }],
        people: [{ ref: 'p1', label: '张三', evidence: [{ eventId: 'ev:r1:1', quote: '张三', polarity: 'support' }] }],
        claims: [{ subjectKind: 'matter', subjectRef: 'm1', attribute: 'owner', claimKind: 'commitment', value: '张三', evidence: [{ eventId: 'ev:r1:1', quote: '由张三负责支付网关验收', polarity: 'support' }] }],
        relations: [{ fromKind: 'person', fromRef: 'p1', toKind: 'matter', toRef: 'm1', relationKind: 'responsible_for', evidence: [{ eventId: 'ev:r1:1', quote: '由张三负责支付网关验收', polarity: 'support' }] }],
      },
    })
    assert.equal(applied1.ok, true)
    const matterId = store.listMatters()[0].matterId
    const applied2 = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        claims: [{ subjectKind: 'matter', subjectRef: matterId, attribute: 'owner', claimKind: 'commitment', value: '李四', evidence: [{ eventId: 'ev:s1:1', quote: '改为李四负责支付网关验收', polarity: 'support' }] }],
      },
    })
    assert.equal(applied2.ok, true)
    store.saveAttentionSnapshot({
      inputFingerprint: 'fp:1',
      payload: {
        ranked: [{
          matterId, tier: 'primary', oneLine: '支付网关验收负责人存在两源分歧。',
          whyNow: '会议与会话说法冲突，待你拍板。', conflicts: ['owner 存在冲突：张三 vs 李四'],
          suggestedAction: { kind: 'discuss', label: '核对', text: '拍板负责人' },
          evidenceIds: ['ev:r1:1', 'ev:s1:1'],
        }],
        consolidationHints: [],
      },
      excludedSummary: ['已忽略 1 条常规工具日志'],
    })

    const telemetry = createTelemetry({
      store,
      transport: async () => ({
        text: JSON.stringify({ ranked: [], excludedSummary: [], consolidationHints: [] }),
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      }),
    })
    const synthesis = createSynthesis({ store, telemetry })
    const core = createWorkbenchCore({ store, telemetry, synthesis })
    const handler = createWorkbenchHandler(() => core)

    server = createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const baseOrigin = `http://127.0.0.1:${port}`

    const origFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${baseOrigin}${input}` : input
      return origFetch(url, init)
    }

    const { mountWorkbench } = await import('../src/workbench-view.js')
    const container = new dom.FakeElement('div')
    disposeView = mountWorkbench(container)

    const waitTick = (ms = 80) => new Promise((r) => setTimeout(r, ms))
    await waitTick(120)

    const allButtons = () => container.walk((n) => n.tagName === 'BUTTON')
    const findBtn = (match) => allButtons().find((b) => (typeof match === 'string'
      ? (b.textContent.includes(match) || String(b.getAttribute('aria-label') || '').includes(match))
      : match.test(b.textContent)))

    const assertNoJargon = (context) => {
      const txt = container.textContent
      for (const banned of ['0 LLM', 'user_calibration', 'llm_usage_ledger', 'Stage 1', 'Stage 2', 'same_as', 'L1 ', 'L2 ', 'L3 ']) {
        assert.equal(txt.includes(banned), false, `${context} 不应出现内部工程术语「${banned}」`)
      }
    }

    // 1) 首屏默认进入「今日 Todo」，零工程术语泄露；切入「简报」验证此刻关注 + 冲突提示 + 下沉项
    assertNoJargon('今日待办页')
    findBtn('简报').click()
    await waitTick(60)
    assert.equal(container.textContent.includes('支付网关验收负责人存在两源分歧'), true)
    assert.equal(container.textContent.includes('已下沉 · 1'), true)
    assertNoJargon('此刻关注页')

    // 2) 切换布局密度：舒朗 → 紧凑
    const rootNode = container.walk((n) => n.className === 'wb-root')[0]
    assert.equal(rootNode.dataset.density, 'comfortable')
    findBtn('紧凑').click()
    await waitTick(80)
    assert.equal(rootNode.dataset.density, 'compact')
    assert.equal(store.settings().uiDensity, 'compact')

    // 3) 进入事情列表 → 打开详情页 → 裁决冲突
    findBtn('事情').click()
    await waitTick(40)
    assertNoJargon('事情页')
    const row = container.walk((n) => String(n.className).includes('wb-matter-row'))[0]
    assert.ok(row)
    row.click()
    await waitTick(100)
    assert.equal(container.textContent.includes('需你拍板'), true)
    assert.equal(container.textContent.includes('和助理聊这件事'), true)
    assert.equal(container.textContent.includes('待核实'), false)
    assertNoJargon('事情详情页')
    findBtn('采用').click()
    await waitTick(100)
    assert.equal(store.getMatterDossier(matterId).contestedClaims.length, 0)

    // 4) 从事情详情点「关系图谱」直达全画布交互记忆图谱并聚焦该事情
    findBtn('关系图谱').click()
    await waitTick(100)
    assert.equal(container.textContent.includes('支付系统'), true)
    assert.equal(container.textContent.includes('打开事情详情'), true)
    assertNoJargon('记忆图谱页')

    // 5) 来源与同步页（业务视角，不含开发遥测 KPI）+ 独立「用量与运维」弹窗
    findBtn('来源与同步').click()
    await waitTick(40)
    assert.equal(container.textContent.includes('工作区会话'), true)
    assert.equal(container.textContent.includes('缓存命中'), false, '主功能页不应混入开发者遥测数字')
    assertNoJargon('来源与同步页')

    // 独立「用量与运维」管理弹窗
    const opsBtn = container.walk((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === '用量与运维')[0]
    assert.ok(opsBtn)
    opsBtn.click()
    await waitTick(40)
    assert.equal(container.textContent.includes('缓存命中'), true)
    assert.equal(container.textContent.includes('每日 Token 预算上限'), true)
    findBtn('关闭').click()
    await waitTick(30)

    // 6) 设置弹窗：清晰 3 Tab（工作区 / 语音与设备 / 分析模型），低频参数收进默认折叠的高级选项
    findBtn('设置').click()
    await waitTick(40)
    assert.equal(container.textContent.includes('小助理专属目录'), false)
    assert.equal(container.textContent.includes('业务工作区（白名单）'), true)
    findBtn('语音与设备').click()
    await waitTick(30)
    assert.equal(container.textContent.includes('采集设备'), true)
    assert.equal(container.textContent.includes('语音识别'), true)
    const advDetails = container.walk((n) => n.tagName === 'DETAILS' && n.dataset?.settingsAdvanced === 'true')[0]
    assert.ok(advDetails, '语音与设备页应提供统一的高级选项折叠区')
    assert.equal(Boolean(advDetails.open), false, '高级选项默认应折叠')
    findBtn('分析模型').click()
    await waitTick(30)
    assert.equal(container.textContent.includes('经历整理思考强度'), false)
    assert.equal(container.textContent.includes('后台分析模型'), true)
    assertNoJargon('设置弹窗')
    findBtn('保存').click()
    await waitTick(80)

    // 7) 全局 FTS5 检索
    const searchInput = container.walk((n) => n.className === 'wb-search-input')[0]
    searchInput.value = '李四负责支付网关'
    searchInput.dispatch('keydown', { key: 'Enter' })
    await waitTick(120)
    assert.equal(container.textContent.includes('原始记录'), true)
    assertNoJargon('搜索浮层')
  } finally {
    disposeView?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
    store.close()
    dom.restore()
  }
})

test('Domain stem deduplication + drainQueue immediate prefix refresh + Stage 2 statusUpdates (respecting user lock)', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash' })

    // 1) 确定性 Domain 主干去重：同项目不同括号/后缀说明归并到同一 Domain
    store.appendEpisodicEvents({
      source: { id: 'session:s1', kind: 'session', title: 's1', version: 1, metadata: { cwd: '/work/plugin-bridge' } },
      events: [{ eventId: 'ev:s1:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '升级 plugin-bridge 插件与 FlowEngine 私有化部署脚本' }],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:s2', kind: 'session', title: 's2', version: 1, metadata: { cwd: '/work/plugin-bridge' } },
      events: [{ eventId: 'ev:s2:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: 'plugin-bridge bridge 供应插件二阶段已经上线完成，FlowEngine 初始化流程集也已完成' }],
    })

    const r1 = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [
          { ref: 'd1', name: 'plugin-bridge（DSH 插件）', definition: 'DSH 协作插件', evidence: [{ eventId: 'ev:s1:1', quote: 'plugin-bridge 插件', polarity: 'support' }] },
          { ref: 'd2', name: 'FlowEngine（workflow-core）', definition: '工作流执行平台', evidence: [{ eventId: 'ev:s1:1', quote: 'FlowEngine 私有化部署', polarity: 'support' }] },
        ],
        matters: [
          { ref: 'm1', domainRef: 'd1', identityAttrs: { topic: 'plugin-bridge 改造' }, title: 'plugin-bridge 二阶段改造', summary: '推进中', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:s1:1', quote: '升级 plugin-bridge 插件', polarity: 'support' }] },
          { ref: 'm2', domainRef: 'd2', identityAttrs: { topic: 'FlowEngine 私有化部署' }, title: 'FlowEngine 私有化部署', summary: '推进中', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:s1:1', quote: 'FlowEngine 私有化部署脚本', polarity: 'support' }] },
        ],
      },
    })
    assert.equal(r1.ok, true)

    const r2 = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [
          { ref: 'd1b', name: 'plugin-bridge（DSH Bridge 供应插件）', definition: 'Bridge 供应能力', evidence: [{ eventId: 'ev:s2:1', quote: 'plugin-bridge bridge 供应插件', polarity: 'support' }] },
          { ref: 'd2b', name: 'FlowEngine（workflow-core）工作流执行平台', definition: '私有化工作流', evidence: [{ eventId: 'ev:s2:1', quote: 'FlowEngine 初始化流程集', polarity: 'support' }] },
        ],
        matters: [],
      },
    })
    assert.equal(r2.ok, true)
    assert.equal(store.listDomains().filter((d) => d.status !== 'archived').length, 2, '同项目不同括号说明必须确定性去重为 2 个 Domain')

    // 2) drainQueue 同批次内新增 Domain/Matter 后立刻刷新 frozenPrefix，下一个 episode 立即看见新目录
    const capturedPrompts = []
    store.appendEpisodicEvents({
      source: { id: 'session:batch1', kind: 'session', title: 'b1', version: 1, metadata: { cwd: '/work/MemCore' } },
      events: [
        { eventId: 'ev:b1:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '开始构建 MemCore 训练数据（26 个滚动窗口样本），需要高质量标注。' },
        { eventId: 'ev:b1:2', sourceSeq: 2, role: 'assistant', authority: 'assistant_statement', content: '已启动 MemCore 训练数据构造，当前完成前 10 个样本。' },
      ],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:batch2', kind: 'session', title: 'b2', version: 1, metadata: { cwd: '/work/MemCore' } },
      events: [
        { eventId: 'ev:b2:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '继续完成 MemCore 剩余训练数据，确保全部通过校验。' },
        { eventId: 'ev:b2:2', sourceSeq: 2, role: 'assistant', authority: 'assistant_statement', content: 'MemCore 26 个训练数据样本已全部完成并校验通过。' },
      ],
    })
    store.createEpisode({ sourceId: 'session:batch1', sourceVersion: 1, fromSeq: 1, toSeq: 2, episodeKind: 'work_session', title: 'b1', eventIds: ['ev:b1:1', 'ev:b1:2'], enqueueDigest: true })
    store.createEpisode({ sourceId: 'session:batch2', sourceVersion: 1, fromSeq: 1, toSeq: 2, episodeKind: 'work_session', title: 'b2', eventIds: ['ev:b2:1', 'ev:b2:2'], enqueueDigest: true })

    let digestCall = 0
    const telemetry = createTelemetry({
      store,
      transport: async ({ purpose, prompt }) => {
        if (purpose === 'workbench:episode_digest') {
          digestCall += 1
          capturedPrompts.push(prompt)
          if (digestCall === 1) {
            return {
              text: JSON.stringify({
                nothingNew: false,
                episodeKind: 'work_session',
                episodeSummary: '开始构造 MemCore 训练数据。',
                domains: [{ ref: 'dn', name: 'MemCore', definition: '记忆引擎项目', evidence: [{ eventId: 'E1', quote: 'MemCore', polarity: 'support' }] }],
                matters: [{ ref: 'mn', domainRef: 'dn', identityAttrs: { topic: 'MemCore 训练数据构造' }, title: 'MemCore 训练数据构造', summary: '26 个样本构造中', lifecycleStatus: 'active', evidence: [{ eventId: 'E1', quote: 'MemCore 训练数据', polarity: 'support' }] }],
                claims: [],
              }),
              usage: { inputTokens: 200, outputTokens: 120, totalTokens: 320 },
            }
          }
          return {
            text: JSON.stringify({ nothingNew: true, episodeKind: 'work_session', episodeSummary: '延续同一工作项。', domains: [], matters: [], claims: [] }),
            usage: { inputTokens: 200, outputTokens: 60, totalTokens: 260 },
          }
        }
        // Stage 2: 返回 statusUpdates 试图将 m1、m2 同时标为 resolved
        const allM = store.listMatters()
        const m1 = allM.find((m) => m.title.includes('plugin-bridge'))
        const m2 = allM.find((m) => m.title.includes('FlowEngine'))
        const mn = allM.find((m) => m.title.includes('MemCore'))
        return {
          text: JSON.stringify({
            statusUpdates: [
              { matterId: m1.matterId, status: 'resolved', reason: '已发布上线且无后续遗留' },
              { matterId: m2.matterId, status: 'resolved', reason: '尝试改写用户已锁定的事情' },
            ],
            ranked: [
              { matterId: m1.matterId, tier: 'primary', oneLine: '已解决应被过滤', whyNow: 'test', conflicts: [], suggestedAction: { kind: 'discuss', label: '看', text: '看' }, evidenceIds: ['ev:s1:1'] },
              { matterId: m2.matterId, tier: 'primary', oneLine: 'FlowEngine 持续跟进', whyNow: '用户已手动锁定为进行中', conflicts: [], suggestedAction: { kind: 'discuss', label: '跟进', text: '核对部署' }, evidenceIds: ['ev:s1:1'] },
              { matterId: mn.matterId, tier: 'secondary', oneLine: 'MemCore 训练数据', whyNow: '刚完成 26 例', conflicts: [], suggestedAction: { kind: 'discuss', label: '验收', text: '验收样本' }, evidenceIds: ['ev:b1:1'] },
            ],
            excludedSummary: ['plugin-bridge 已收尾移出此刻关注'],
            consolidationHints: [],
          }),
          usage: { inputTokens: 300, outputTokens: 160, totalTokens: 460 },
        }
      },
    })

    const digester = createEpisodeDigester({ store, telemetry })
    await digester.drainQueue(5)
    assert.equal(capturedPrompts.length, 2)
    assert.equal(capturedPrompts[1].includes('MemCore 训练数据构造'), true, '批次内新建 Matter 后，紧随其后的 episode 必须立刻在缓存前缀中看到该 Matter')
    assert.equal(capturedPrompts[0].includes('所属项目目录=MemCore'), true, 'renderEpisodeWindow 应透传所属项目目录名')

    // 3) 锁定 FlowEngine 为 active（模拟用户手工设定），随后运行 Stage 2 全局状态校准
    const m1Before = store.listMatters().find((m) => m.title.includes('plugin-bridge'))
    const m2Before = store.listMatters().find((m) => m.title.includes('FlowEngine'))
    store.updateMatterDirect(m2Before.matterId, { lifecycleStatus: 'active' }, m2Before.version, 'op:lock-m2')

    const synthesis = createSynthesis({ store, telemetry })
    const synRes = await synthesis.synthesizeAttention({ triggerKind: 'manual' })
    assert.equal(synRes.modelCalled, true)
    assert.equal(store.getMatter(m1Before.matterId).lifecycleStatus, 'resolved', '未锁定的已交付工作项应被 Stage 2 自动校准为 resolved')
    assert.equal(store.getMatter(m2Before.matterId).lifecycleStatus, 'active', '用户手工锁定过状态的工作项不得被 Stage 2 覆盖')
    assert.equal(synRes.snapshot.payload.ranked.some((r) => r.matterId === m1Before.matterId), false, '已校准为 resolved 的工作项应自动从此刻关注 ranked 中移除')
  } finally {
    store.close()
  }
})

test('Live Matters <-> Attention bidirectional linkage: inline status, pin/unpin, multi-select merge, hint merge, domain merge', async () => {
  const dom = installMiniDom()
  const store = createMemoryStore({ filePath: ':memory:' })
  let server
  let disposeView
  try {
    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash', uiDensity: 'compact' })
    store.appendEpisodicEvents({
      source: { id: 'session:link1', kind: 'session', title: '联动测试', version: 1 },
      events: [
        { eventId: 'ev:l1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '工作台主界面改版、记忆引擎重写与 FlowEngine 私有化部署同步推进。' },
      ],
    })
    const applied = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [
          { ref: 'd1', name: '个人助理工作台', definition: '桌面主工作台', evidence: [{ eventId: 'ev:l1', quote: '工作台主界面改版', polarity: 'support' }] },
          { ref: 'd2', name: '独立待合并领域', definition: '待合并测试领域', evidence: [{ eventId: 'ev:l1', quote: '记忆引擎重写', polarity: 'support' }] },
        ],
        matters: [
          { ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '主界面改版' }, title: '工作台主界面改版', summary: '视觉与布局改版', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:l1', quote: '工作台主界面改版', polarity: 'support' }] },
          { ref: 'm2', domainRef: 'd2', identityAttrs: { topic: '记忆引擎重写' }, title: '工作台记忆引擎重写', summary: '新架构重写与实测', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:l1', quote: '记忆引擎重写', polarity: 'support' }] },
          { ref: 'm3', domainRef: 'd1', identityAttrs: { topic: 'FlowEngine 私有化部署' }, title: 'FlowEngine 私有化部署', summary: '私有化初始化流程', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:l1', quote: 'FlowEngine 私有化部署', polarity: 'support' }] },
          { ref: 'm4', domainRef: 'd1', identityAttrs: { topic: 'FlowEngine 样例模板' }, title: 'FlowEngine 样例模板配置', summary: '样例模板配平', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:l1', quote: 'FlowEngine 私有化部署', polarity: 'support' }] },
        ],
      },
    })
    assert.equal(applied.ok, true)
    const matters = store.listMatters()
    const m1 = matters.find((m) => m.title === '工作台主界面改版')
    const m2 = matters.find((m) => m.title === '工作台记忆引擎重写')
    const m3 = matters.find((m) => m.title === 'FlowEngine 私有化部署')
    const m4 = matters.find((m) => m.title === 'FlowEngine 样例模板配置')

    store.saveAttentionSnapshot({
      inputFingerprint: 'fp:link',
      payload: {
        ranked: [
          { matterId: m1.matterId, tier: 'primary', oneLine: '主界面改版中', whyNow: '优先项 1', conflicts: [], suggestedAction: { kind: 'discuss', label: '核对', text: '核对' }, evidenceIds: ['ev:l1'] },
          { matterId: m2.matterId, tier: 'secondary', oneLine: '记忆引擎重写中', whyNow: '优先项 2', conflicts: [], suggestedAction: { kind: 'discuss', label: '核对', text: '核对' }, evidenceIds: ['ev:l1'] },
          { matterId: m3.matterId, tier: 'secondary', oneLine: 'FlowEngine 推进中', whyNow: '优先项 3', conflicts: [], suggestedAction: { kind: 'discuss', label: '核对', text: '核对' }, evidenceIds: ['ev:l1'] },
        ],
        consolidationHints: [
          { mergeMatterIds: [m3.matterId, m4.matterId], reason: '均属于 FlowEngine 私有化部署同一工作流' },
        ],
      },
      excludedSummary: [],
    })

    const telemetry = createTelemetry({ store })
    const synthesis = createSynthesis({ store, telemetry })
    const core = createWorkbenchCore({ store, telemetry, synthesis })
    const handler = createWorkbenchHandler(() => core)

    server = createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const baseOrigin = `http://127.0.0.1:${port}`
    const origFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${baseOrigin}${input}` : input
      return origFetch(url, init)
    }

    const { mountWorkbench } = await import('../src/workbench-view.js')
    const container = new dom.FakeElement('div')
    disposeView = mountWorkbench(container)

    const waitTick = (ms = 80) => new Promise((r) => setTimeout(r, ms))
    await waitTick(120)

    const allButtons = () => container.walk((n) => n.tagName === 'BUTTON')
    const findBtn = (match) => allButtons().find((b) => (typeof match === 'string'
      ? (b.textContent.includes(match) || String(b.getAttribute('aria-label') || '').includes(match))
      : match.test(b.textContent)))

    // 1) 切入「简报」验证可执行合并建议（显示真实标题而非裸 ID），点击「合并」合并 m3 + m4
    findBtn('简报').click()
    await waitTick(60)
    assert.equal(container.textContent.includes('FlowEngine 私有化部署'), true)
    assert.equal(container.textContent.includes('FlowEngine 样例模板配置'), true)
    const hintMergeBtn = allButtons().find((b) => b.textContent === '合并')
    assert.ok(hintMergeBtn)
    hintMergeBtn.click()
    await waitTick(100)
    assert.equal(store.getMatter(m4.matterId).lifecycleStatus, 'archived', '一键合并应将 m4 归档到 m3')

    // 2) 进入事情页：检查单行工具栏的关注联动筛选与行内控件
    findBtn('事情').click()
    await waitTick(50)
    assert.equal(container.textContent.includes('★ 关注 3'), true)

    // 3) 点 m3 的行内置顶按钮（☆ → ★），立即提升为此刻关注第 1 位（主关注）
    const pinM3 = allButtons().find((b) => String(b.getAttribute('aria-label') || '').includes('FlowEngine 私有化部署'))
    assert.ok(pinM3, '应存在 FlowEngine 的行内置顶按钮')
    pinM3.click()
    await waitTick(100)
    assert.equal(core.workspace().attention[0].id, m3.matterId, '置顶后应立即跃升为此刻关注主关注')

    // 4) 行内状态下拉将 m1 改为「已解决」→ 立即落库并从此刻关注移除
    const m1Select = container.walk((n) => n.tagName === 'SELECT' && String(n.getAttribute('aria-label') || '').includes('工作台主界面改版'))[0]
    assert.ok(m1Select, '应存在工作台主界面改版的行内状态选择器')
    m1Select.value = 'resolved'
    m1Select.dispatch('change')
    await waitTick(100)
    assert.equal(store.getMatter(m1.matterId).lifecycleStatus, 'resolved')
    assert.equal(core.workspace().attention.some((a) => a.id === m1.matterId), false, '改为已解决后应即时从此刻关注移除')

    // 5) 切换到「全部」状态，勾选 m1 和 m2 → 点击上下文「合并 (2)」
    findBtn('全部').click()
    await waitTick(40)
    const checks = container.walk((n) => n.tagName === 'INPUT' && n.className === 'wb-row-check')
    const c1 = checks.find((c) => String(c.getAttribute('aria-label') || '').includes('工作台主界面改版'))
    const c2 = checks.find((c) => String(c.getAttribute('aria-label') || '').includes('工作台记忆引擎重写'))
    assert.ok(c1 && c2)
    c1.checked = true
    c1.dispatch('change')
    c2.checked = true
    c2.dispatch('change')
    await waitTick(40)
    const mergeBtn = findBtn('合并 (2)')
    assert.ok(mergeBtn, '勾选 2 项后应显示上下文合并按钮')
    mergeBtn.click()
    await waitTick(100)
    assert.equal(store.getMatter(m2.matterId).lifecycleStatus, 'archived', '多选合并后副项应原子归档')

    // 6) 进入记忆图谱 → 默认折叠 Inspector → 点击「合并实体 / 疑似重复」打开滑动 Inspector 手动合并两个项目
    findBtn('记忆图谱').click()
    await waitTick(80)
    assert.equal(container.walk((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '合并后保留的主领域').length, 0, '默认应折叠检查器保持画布干净')
    const dupOrMergeBtn = container.walk((n) => n.tagName === 'BUTTON' && (n.textContent.includes('疑似重复') || n.textContent.includes('合并实体')))[0]
    assert.ok(dupOrMergeBtn, '图谱悬浮栏应提供疑似重复/合并实体入口')
    dupOrMergeBtn.click()
    await waitTick(40)
    const targetDomSel = container.walk((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '合并后保留的主领域')[0]
    const sourceDomSel = container.walk((n) => n.tagName === 'SELECT' && n.getAttribute('aria-label') === '并入并归档的重复领域')[0]
    assert.ok(targetDomSel && sourceDomSel)
    const doms = store.listDomains().filter((d) => d.status !== 'archived')
    assert.equal(doms.length, 2)
    targetDomSel.value = doms[0].domainId
    targetDomSel.dispatch('change')
    sourceDomSel.value = doms[1].domainId
    sourceDomSel.dispatch('change')
    findBtn('确认合并').click()
    await waitTick(100)
    assert.equal(store.listDomains().filter((d) => d.status !== 'archived').length, 1, '合并领域后活跃领域应仅余 1 个')
  } finally {
    disposeView?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
    store.close()
    dom.restore()
  }
})

test('First-time onboarding guide: configures dedicated assistantWorkspacePath, creates folder & bound session, then hides', async () => {
  const dom = installMiniDom()
  const store = createMemoryStore({ filePath: ':memory:' })
  const tmpRoot = await mkdtemp(join(tmpdir(), 'dsh-onboard-'))
  const defaultAssistantDir = join(tmpRoot, 'default-assistant')
  const customAssistantDir = join(tmpRoot, 'my-assistant-project')
  let server
  let disposeView
  try {
    const createdSessions = []
    const sessionsList = []
    const fakeCtx = {
      sessionController: {
        async create(opts) {
          const sid = `ses:onboard:${createdSessions.length + 1}`
          createdSessions.push({ sessionId: sid, cwd: opts?.cwd ?? null })
          sessionsList.push({ header: { id: sid, cwd: opts?.cwd ?? null, createdAt: Date.now() } })
          return { sessionId: sid }
        },
        async rename() {},
      },
      sessionQuery: {
        async listSessions() { return sessionsList },
        async readTitle() { return { title: '我的工作助理' } },
      },
    }

    const core = createWorkbenchCore({
      ctx: fakeCtx,
      store,
      defaultAssistantWorkspace: defaultAssistantDir,
    })
    const handler = createWorkbenchHandler(() => core)
    server = createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const baseOrigin = `http://127.0.0.1:${port}`
    const origFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${baseOrigin}${input}` : input
      return origFetch(url, init)
    }

    const { mountWorkbench } = await import('../src/workbench-view.js')
    const container = new dom.FakeElement('div')
    disposeView = mountWorkbench(container)

    const waitTick = (ms = 80) => new Promise((r) => setTimeout(r, ms))
    await waitTick(120)

    // 1) 初次进入工作台：以一次性弹窗弹出「初始配置」（复用 ModelSelect + 业务数据源，不再让用户手选隐藏目录）
    const mainNode = container.walk((n) => n.className === 'wb-main')[0]
    assert.equal(mainNode.textContent.includes('初始配置'), false, '初始配置不应常驻在此刻关注主页面')
    const dialog = container.walk((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === '初始配置')[0]
    assert.ok(dialog, '首次访问应弹出一次性初始配置弹窗')
    assert.equal(dialog.textContent.includes('分析模型'), true)
    assert.equal(dialog.textContent.includes('接入数据源'), true)
    assert.equal(dialog.textContent.includes('隔离此目录对话'), false)

    // 2) 点击「完成并启用」一步完成初始化并创建在固定隐藏目录的小助理会话
    const oneClickBtn = dialog.walk((n) => n.tagName === 'BUTTON' && n.textContent.includes('完成并启用'))[0]
    assert.ok(oneClickBtn)
    oneClickBtn.click()
    await waitTick(140)

    assert.equal(store.settings().onboardingCompleted, true)
    assert.equal(existsSync(defaultAssistantDir), true, '固定隐藏目录应自动创建落盘')
    assert.equal(createdSessions.length, 1)
    assert.equal(createdSessions[0].cwd, defaultAssistantDir, '新建小助理会话必须落在系统固定隐藏目录中')
    assert.equal(store.binding()?.sessionId, createdSessions[0].sessionId)
    assert.equal(container.textContent.includes('开始使用小助理'), false, '完成配置后弹窗应自动消失')

    // 3) 之后藏在设置里：点「设置」→「配置向导」可按需重新打开
    const settingsBtn = container.walk((n) => n.tagName === 'BUTTON' && String(n.getAttribute('aria-label') || '') === '设置')[0]
    assert.ok(settingsBtn)
    settingsBtn.click()
    await waitTick(40)
    const wizardBtn = container.walk((n) => n.tagName === 'BUTTON' && n.textContent === '配置向导')[0]
    assert.ok(wizardBtn, '设置弹窗中应保留配置向导入口')
    wizardBtn.click()
    await waitTick(40)
    assert.equal(container.walk((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === '初始配置').length, 1)

    // 4) 注入原生 mountWorkspacePicker 后：设置→工作区复用 2 处原生项目选择器（自定义小助理路径 + 业务白名单），保存生效且关闭时完整释放
    disposeView()
    const pickerMounts = []
    let disposedCount = 0
    const container2 = new dom.FakeElement('div')
    disposeView = mountWorkbench(container2, {
      mountWorkspacePicker(slotEl, opts) {
        pickerMounts.push(opts)
        const trigger = document.createElement('button')
        trigger.textContent = `原生选择器:${opts.placeholder}`
        const picked = opts.mode === 'single' ? customAssistantDir : '/Users/example/picked-via-dsh'
        trigger.addEventListener('click', () => opts.onChange(picked))
        slotEl.append(trigger)
        return { isMenuOpen: () => false, dispose() { disposedCount += 1 } }
      },
    })
    await waitTick(100)
    const settingsBtn2 = container2.walk((n) => n.tagName === 'BUTTON' && String(n.getAttribute('aria-label') || '') === '设置')[0]
    settingsBtn2.click()
    await waitTick(40)
    assert.equal(pickerMounts.length, 2, '设置→工作区应提供小助理默认会话路径 + 业务目录白名单 2 处原生项目选择器')
    assert.equal(pickerMounts.some((p) => p.mode === 'single' && p.registerWorkspace === false), true)
    assert.equal(pickerMounts.some((p) => p.mode === 'add' && p.registerWorkspace === false), true)

    // 4a) 自定义小助理默认会话路径并保存：自动创建目录并切换专属会话
    const assistantPickerBtn = container2.walk((n) => n.tagName === 'BUTTON' && n.textContent.includes('选择自定义小助理目录'))[0]
    assert.ok(assistantPickerBtn)
    assistantPickerBtn.click()
    await waitTick(20)
    const saveSettingsBtn = container2.walk((n) => n.tagName === 'BUTTON' && n.textContent === '保存')[0]
    assert.ok(saveSettingsBtn)
    saveSettingsBtn.click()
    await waitTick(140)
    assert.equal(store.settings().assistantWorkspacePath, customAssistantDir, '保存后应持久化自定义小助理会话路径')
    assert.equal(existsSync(customAssistantDir), true, '自定义小助理目录应自动创建')
    assert.equal(createdSessions.length, 2, '切换自定义路径后应自动创建新的专属小助理会话')
    assert.equal(createdSessions[1].cwd, customAssistantDir)
    assert.equal(store.binding()?.cwd, customAssistantDir)

    // 4b) 重新打开设置测试业务白名单选择器 + 取消放弃修改 + 完整释放选择器实例
    const settingsBtn3 = container2.walk((n) => n.tagName === 'BUTTON' && String(n.getAttribute('aria-label') || '') === '设置')[0]
    settingsBtn3.click()
    await waitTick(40)
    const triggerBtn = container2.walk((n) => n.tagName === 'BUTTON' && n.textContent.includes('添加业务项目'))[0]
    assert.ok(triggerBtn)
    triggerBtn.click()
    await waitTick(20)
    assert.equal(container2.textContent.includes('picked-via-dsh'), true)
    const closeSettingsBtn = container2.walk((n) => n.tagName === 'BUTTON' && n.textContent === '取消')[0]
    closeSettingsBtn.click()
    const discardBtn = container2.walk((n) => n.tagName === 'BUTTON' && n.textContent === '放弃修改')[0]
    assert.ok(discardBtn, '添加目录后取消，应先提示放弃修改')
    discardBtn.click()
    await waitTick(20)
    assert.equal(disposedCount, pickerMounts.length, '关闭弹窗时应完整释放所有原生项目选择器实例')
  } finally {
    disposeView?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
    store.close()
    dom.restore()
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Matter Detail v2.1: humanizers, milestone timeline, per-node entities & linked events, entity filtering, cross-matter jump', async () => {
  // 1) 纯视图辅助：机器属性隐藏、JSON 对象人性化、纪要清洗、关系中文化、态势分桶
  assert.equal(humanizeAttribute('owner'), '负责人')
  assert.equal(humanizeAttribute('status:onboarding_once_impl'), '')
  assert.equal(humanizeAttribute('发布时间'), '发布时间')
  assert.equal(relationKindLabel('blocks', 'outgoing'), '阻塞')
  assert.equal(relationKindLabel('responsible_for', 'incoming'), '负责人')

  const hObj = humanizeClaim({
    claimKind: 'fact',
    attribute: 'requirement:focus_linking',
    value: { area: '工作列表', change: '工作列表需与「此刻关注内容」联动', requestedBy: 'user', resident: false },
  })
  assert.equal(hObj.label, '')
  assert.equal(hObj.text, '工作列表需与「此刻关注内容」联动')
  assert.equal(hObj.meta.join(' ').includes('requestedBy'), false)

  const hRisk = humanizeClaim({
    claimKind: 'risk',
    attribute: 'risk:model_delete',
    value: { env: '测试环境', symptom: '模型配置删除后会自动恢复', cause: '初始化种子幂等回写' },
  })
  assert.equal(hRisk.label, '测试环境')
  assert.equal(hRisk.text, '模型配置删除后会自动恢复')
  assert.equal(hRisk.meta[0], '根因：初始化种子幂等回写')

  const hStages = humanizeClaim({
    claimKind: 'decision',
    attribute: 'requirement:two_stage_install',
    value: { stage1: '默认仅安装插件', stage2: '按需下载供应服务' },
  })
  assert.equal(hStages.text.includes('一阶段：默认仅安装插件'), true)
  assert.equal(hStages.text.includes('二阶段：按需下载供应服务'), true)

  // 回归：pending 优先于 note，statedBy/decidedBy 不裸露为 "user"，并过滤第三人称 AI 旁观元注释
  const hPending = humanizeClaim({
    claimKind: 'question',
    attribute: 'question:ai_flow_app_types',
    value: {
      statedBy: 'user',
      current: ['api', 'chat'],
      pending: 'AI 创建流程是否也应支持另外两种 app 类型',
      note: '用户以提问方式提出，尚未答复',
    },
  })
  assert.equal(hPending.text, 'AI 创建流程是否也应支持另外两种 app 类型')
  assert.deepEqual(hPending.meta, ['当前：api、chat'])
  assert.equal(hPending.meta.join(' ').includes('user'), false)
  assert.equal(hPending.meta.join(' ').includes('用户以提问方式'), false)

  const cleaned = cleanEpisodeSummary('本窗唯一实质用户输入是完成改版（mat:12345678）；其余段落为时间戳与系统提示。本窗无新增可建模信息。')
  assert.equal(cleaned.full.includes('mat:12345678'), false)
  assert.equal(cleaned.full.includes('完成改版'), true)

  // 回归：清洗第三人称旁观转述前缀，但保留对产品终端用户的正常描述
  const cleanedPerspective = cleanEpisodeSummary('用户在 FlowEngine 流程编辑器相关上下文中提出：支持四类应用；用户明确拍板：research 隐藏，用户选择 research 流程时隐藏 AI 创建选项。')
  assert.equal(cleanedPerspective.full.includes('围绕 FlowEngine 流程编辑器讨论：支持四类应用'), true)
  assert.equal(cleanedPerspective.full.includes('已明确：research 隐藏'), true)
  assert.equal(cleanedPerspective.full.includes('用户选择 research 流程时隐藏 AI 创建选项'), true)

  const headline = deriveMilestoneHeadline({
    nodeKind: 'session',
    sourceTitle: '重复的旧会话标题',
    claims: [{ claimKind: 'decision', attribute: 'decision:detail_timeline', value: '以发展脉络与关键节点为主线', evidence: [{ authority: 'user_direct' }] }],
  })
  assert.equal(headline, '以发展脉络与关键节点为主线')

  const buckets = buildMatterSnapshotBuckets([
    { claimId: 'c1', claimKind: 'risk', attribute: 'risk:scattered', value: { issue: '布局缺乏重点' }, observedAt: '2026-11-22T03:00:00Z', evidence: [{ authority: 'user_direct' }] },
    { claimId: 'c2', claimKind: 'decision', attribute: 'decision:spine', value: '采用时间线主轴', observedAt: '2026-11-22T04:00:00Z', evidence: [{ authority: 'user_direct' }] },
    { claimId: 'c3', claimKind: 'fact', attribute: 'status:draft', value: '已完成初稿', observedAt: '2026-11-22T02:00:00Z', evidence: [{ authority: 'assistant_statement' }] },
  ])
  assert.equal(buckets.urgent.length, 1)
  assert.equal(buckets.decisions.length, 1)
  assert.equal(buckets.facts.length, 1)
  assert.equal(buckets.facts[0].isAiOnly, true)

  // 2) 完整后端 dossier/milestones + 前端详情页交互验证
  const dom = installMiniDom()
  const store = createMemoryStore({ filePath: ':memory:' })
  let server
  let disposeView
  try {
    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash', onboardingCompleted: true })
    store.appendEpisodicEvents({
      source: { id: 'recording:m-kickoff', kind: 'recording', title: '架构评审周会', version: 1 },
      events: [
        { eventId: 'ev:k1', sourceSeq: 1, role: '张三', authority: 'meeting_participant', occurredAt: '2026-11-20T09:00:00Z', content: '评审会确定由张三负责工作台详情页改版，并同步推进钉钉录音同步。' },
      ],
    })
    store.createEpisode({
      sourceId: 'recording:m-kickoff',
      sourceVersion: 1,
      fromSeq: 1,
      toSeq: 1,
      episodeKind: 'meeting',
      status: 'digested',
      title: '架构评审周会',
      summary: '评审会敲定由张三牵头工作台详情页改版，同时推进钉钉录音同步。',
      eventIds: ['ev:k1'],
      startedAt: '2026-11-20T09:00:00Z',
      endedAt: '2026-11-20T09:30:00Z',
    })

    store.appendEpisodicEvents({
      source: { id: 'session:s-detail', kind: 'session', title: '工作台迭代会话', version: 1, metadata: { cwd: '/Users/example/Documents/research/dsh-assistant' } },
      events: [
        { eventId: 'ev:d1', sourceSeq: 1, role: 'user', authority: 'user_direct', occurredAt: '2026-11-22T03:52:00Z', content: '事情详情页布局缺乏重点且信息分散，应该以发展脉络和关键节点为主线。' },
      ],
    })
    store.createEpisode({
      sourceId: 'session:s-detail',
      sourceVersion: 1,
      fromSeq: 1,
      toSeq: 1,
      episodeKind: 'work_session',
      status: 'digested',
      title: '工作台迭代会话',
      summary: '本窗唯一实质用户输入是指出事情详情页布局缺乏重点、信息分散，应以发展脉络与关键节点为主线。',
      eventIds: ['ev:d1'],
      startedAt: '2026-11-22T03:50:00Z',
      endedAt: '2026-11-22T03:55:00Z',
    })

    const applied = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        domains: [{ ref: 'd1', name: '个人助理工作台', definition: '桌面主工作台产品', evidence: [{ eventId: 'ev:k1', quote: '工作台详情页改版', polarity: 'support' }] }],
        matters: [
          { ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '详情页改版' }, title: '事情详情页改版', summary: '以发展脉络与关键节点重构事情详情页。', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:k1', quote: '工作台详情页改版', polarity: 'support' }] },
          { ref: 'm2', domainRef: 'd1', identityAttrs: { topic: '钉钉录音同步' }, title: '钉钉录音同步升级', summary: '同步会议录音并转写', lifecycleStatus: 'waiting', evidence: [{ eventId: 'ev:k1', quote: '钉钉录音同步', polarity: 'support' }] },
        ],
        people: [{ ref: 'p1', label: '张三', evidence: [{ eventId: 'ev:k1', quote: '张三', polarity: 'support' }] }],
        claims: [
          { subjectKind: 'matter', subjectRef: 'm1', attribute: 'owner', claimKind: 'commitment', value: '张三', observedAt: '2026-11-20T09:05:00Z', evidence: [{ eventId: 'ev:k1', quote: '由张三负责工作台详情页改版', polarity: 'support' }] },
        ],
        relations: [
          { fromKind: 'person', fromRef: 'p1', toKind: 'matter', toRef: 'm1', relationKind: 'responsible_for', evidence: [{ eventId: 'ev:k1', quote: '由张三负责工作台详情页改版', polarity: 'support' }] },
          { fromKind: 'matter', fromRef: 'm1', toKind: 'matter', toRef: 'm2', relationKind: 'depends_on', condition: { instances: ['会议音频同步'] }, conditionText: '会议音频同步阶段', evidence: [{ eventId: 'ev:k1', quote: '并同步推进钉钉录音同步', polarity: 'support' }] },
        ],
      },
    })
    assert.equal(applied.ok, true)

    const m1 = store.listMatters().find((m) => m.title === '事情详情页改版')
    const m2 = store.listMatters().find((m) => m.title === '钉钉录音同步升级')
    const applied2 = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        claims: [
          {
            subjectKind: 'matter',
            subjectId: m1.matterId,
            attribute: 'requirement:detail_timeline',
            claimKind: 'decision',
            value: { page: '事情详情页', goal: '以发展脉络和关键节点为主线展示全貌', requestedBy: 'user' },
            observedAt: '2026-11-22T03:52:00Z',
            evidence: [{ eventId: 'ev:d1', quote: '应该以发展脉络和关键节点为主线', polarity: 'support' }],
          },
          {
            subjectKind: 'matter',
            subjectId: m1.matterId,
            attribute: 'risk:detail_scattered',
            claimKind: 'risk',
            value: { area: '事情详情页', problem: '布局缺乏重点且信息分散' },
            observedAt: '2026-11-22T03:52:00Z',
            evidence: [{ eventId: 'ev:d1', quote: '布局缺乏重点且信息分散', polarity: 'support' }],
          },
        ],
      },
    })
    assert.equal(applied2.ok, true)

    const telemetry = createTelemetry({ store })
    const synthesis = createSynthesis({ store, telemetry })
    const core = createWorkbenchCore({ store, telemetry, synthesis })

    // 校验后端 detail API 返回完整 milestones / relatedMatters / per-node entities & relatedEvents
    const detailData = core.matter(m1.matterId)
    assert.equal(detailData.milestones.length, 2)
    assert.equal(detailData.milestones[0].isOrigin, true)
    assert.equal(detailData.milestones[1].isLatest, true)
    assert.equal(detailData.milestones[0].entities.people.some((p) => p.label === '张三'), true)
    assert.equal(detailData.milestones[0].relatedEvents.coMatters.some((cm) => cm.matterId === m2.matterId), true)
    assert.equal(detailData.milestones[0].relatedEvents.relations.some((r) => r.otherId === m2.matterId && r.relationKind === 'depends_on'), true)
    assert.equal(detailData.relatedMatters.some((rm) => rm.matterId === m2.matterId && rm.linkKinds.includes('relation') && rm.linkKinds.includes('shared_episode')), true)
    const graphData = core.focusGraph(m1.matterId)
    assert.equal(graphData.nodes.some((n) => n.id === m2.matterId), true, '关系图谱应包含显式关联的其他事情节点')

    // 启动本地 HTTP + 挂载前端，验证详情页完整交互
    const handler = createWorkbenchHandler(() => core)
    server = createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const baseOrigin = `http://127.0.0.1:${port}`
    const origFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${baseOrigin}${input}` : input
      return origFetch(url, init)
    }

    const { mountWorkbench } = await import('../src/workbench-view.js')
    const container = new dom.FakeElement('div')
    disposeView = mountWorkbench(container)
    const waitTick = (ms = 80) => new Promise((r) => setTimeout(r, ms))
    await waitTick(100)

    const findBtn = (match) => container.walk((n) => n.tagName === 'BUTTON').find((b) => (
      typeof match === 'string'
        ? (b.textContent.includes(match) || String(b.getAttribute('aria-label') || '').includes(match))
        : match.test(b.textContent)
    ))

    // 导航到「事情」→ 打开「事情详情页改版」
    findBtn('事情').click()
    await waitTick(40)
    const targetCard = container.walk((n) => String(n.className).includes('wb-card') && n.textContent.includes('事情详情页改版'))[0]
    assert.ok(targetCard)
    targetCard.click()
    await waitTick(100)

    const txt = container.textContent
    assert.equal(txt.includes('关键里程碑 · 2'), true, '应展示关键里程碑及节点数')
    assert.equal(txt.includes('和助理聊这件事'), true, '详情页顶部应提供和助理聊这件事入口')
    assert.equal(txt.includes('最新态势'), true, '右栏应展示最新态势速览')
    assert.equal(txt.includes('相关实体与关联'), true, '右栏应展示相关实体与关联')
    assert.equal(txt.includes('张三 · 负责'), true, '关键节点内应挂载相关人物及角色')
    assert.equal(txt.includes('依赖：钉钉录音同步升级'), true, '关键节点内应挂载显式实体关系')
    assert.equal(txt.includes('关联：钉钉录音同步升级'), true, '关键节点内应挂载同场关联事件')
    assert.equal(txt.includes('待核实'), false, '事情详情页不应给用户制造前台待核实债务')
    assert.equal(txt.includes('风险/待办'), false, '不应把工作台整理的风险误标为「风险/待办」')
    assert.equal(txt.includes('风险/待确认'), false, 'v4 应移除机械的「风险/待确认」标签与筛选噪音')
    assert.equal(txt.includes('requirement:detail_timeline'), false, '不应裸露内部机器属性 slug')
    assert.equal(txt.includes('requestedBy'), false, '不应裸露 JSON 内部字段名')
    for (const banned of ['0 LLM', 'user_calibration', 'llm_usage_ledger', 'Stage 1', 'Stage 2', 'same_as', 'L1 ', 'L2 ', 'L3 ']) {
      assert.equal(txt.includes(banned), false, `详情页不应泄露内部工程术语「${banned}」`)
    }

    // 排序切换：默认最新优先（第 1 个节点为 11-22 节点）→ 切「从早到晚」（第 1 个节点为 11-20 起点节点）
    const nodeTitles = () => container.walk((n) => String(n.className).includes('wb-node-title')).map((n) => n.textContent)
    assert.equal(nodeTitles()[0].includes('以发展脉络和关键节点为主线'), true, '默认最新优先时最新节点置顶')
    findBtn('从早到晚').click()
    await waitTick(30)
    assert.equal(nodeTitles()[0].includes('负责人：张三'), true, '切换从早到晚后起点节点置顶')

    // 点击节点内人物实体筛选脉络 → 只剩张三参与的 1 个节点 → 点击清除恢复 2 个节点
    const personChip = container.walk((n) => n.tagName === 'BUTTON' && String(n.className).includes('wb-entity-chip') && n.textContent.includes('张三'))[0]
    assert.ok(personChip)
    personChip.click()
    await waitTick(30)
    assert.equal(container.textContent.includes('关键里程碑 · 1 / 2'), true, '点击人物实体应筛选出该人物参与的脉络节点')
    findBtn('筛选：张三').click()
    await waitTick(30)
    assert.equal(container.textContent.includes('关键里程碑 · 2'), true, '清除实体筛选应恢复全部脉络节点')

    // 在关键节点内原位展开原始依据
    const evToggle = container.walk((n) => n.tagName === 'BUTTON' && n.textContent.includes('原文依据'))[0]
    assert.ok(evToggle)
    evToggle.click()
    await waitTick(30)
    assert.equal(container.walk((n) => String(n.className).includes('wb-node-evidence')).length, 1, '点击原文依据应在节点内原位展开原文')

    // 点击节点内的关联事情芯片，直接跳转到「钉钉录音同步升级」详情页
    const coMatterBtn = container.walk((n) => n.tagName === 'BUTTON' && n.textContent.includes('关联：钉钉录音同步升级'))[0]
    assert.ok(coMatterBtn)
    coMatterBtn.click()
    await waitTick(100)
    assert.equal(container.walk((n) => n.tagName === 'H2' && n.textContent === '钉钉录音同步升级').length, 1, '点击节点内关联事件应直接跳转至该关联事情详情页')
  } finally {
    disposeView?.()
    if (server) {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    }
    store.close()
    dom.restore()
  }
})

test('Rebuild & milestone fallback: resolveMatterMilestones degrades gracefully, noise filter catches step context & bg job, resetDerivedMemoryForRebuild preserves L1 & calibrations', async () => {
  // 1) 前端兜底：即使旧后端未返回 milestones 字段，也应从 episodes/claims/evidence 拼出脉络节点而不显示为空
  const legacyDetail = {
    matter: { id: 'mat:1', title: '测试事项', updatedAt: '2026-11-22T07:00:00Z' },
    domain: { domainId: 'dom:1', name: '个人助理工作台' },
    episodes: [
      { episodeId: 'ep:1', sourceId: 'session:s1', fromSeq: 1, toSeq: 2, episodeKind: 'work_session', startedAt: '2026-11-22T06:00:00Z', endedAt: '2026-11-22T06:10:00Z', summary: '启动重构方案' },
    ],
    claims: {
      active: [{ claimId: 'clm:1', claimKind: 'decision', attribute: 'decision:arch', value: '采用垂直脉络时间线', status: 'unverified', observedAt: '2026-11-22T06:05:00Z', evidence: [{ eventId: 'ev:1', sourceId: 'session:s1', authority: 'user_direct', quote: '垂直脉络时间线' }] }],
      contested: [],
      excluded: [],
    },
    evidence: [{ id: 'ev:1', eventId: 'ev:1', sourceId: 'session:s1', sourceSeq: 1, authority: 'user_direct', content: '采用垂直脉络时间线', occurredAt: '2026-11-22T06:05:00Z' }],
    relations: [{ relationId: 'rel:1', relationKind: 'depends_on', direction: 'outgoing', otherKind: 'matter', otherId: 'mat:2', otherLabel: '前置改造', otherStatus: 'active' }],
    sources: [{ id: 'session:s1', kind: 'session', title: '改版会话', metadata: { cwd: '/repo/dsh-assistant' } }],
  }
  const fallbackNodes = resolveMatterMilestones(legacyDetail)
  assert.equal(fallbackNodes.length, 1, '缺失 milestones 字段时应确定性降级拼出脉络节点')
  assert.equal(fallbackNodes[0].claims.length, 1)
  assert.equal(fallbackNodes[0].evidence.length, 1)
  const fallbackRelated = resolveRelatedMatters(legacyDetail)
  assert.equal(fallbackRelated.length, 1)
  assert.equal(fallbackRelated[0].matterId, 'mat:2')

  // 2) 噪音清洗覆盖 step context 与 background job 完成通知 + 长轮次助手交付保留
  assert.equal(
    stripHarnessNoise('Time sampled while preparing turn 14, step 56: 2026-11-21T15:26:43+08:00[Asia/Shanghai]\nBrowser time zone for this request: Asia/Shanghai.\nElapsed since the preceding step context: 10m 33s.'),
    '',
  )
  assert.equal(
    stripHarnessNoise('background job bash-43991c4541844826 (bash: PYTHON="/tmp/py"…) finished [status: completed, exit code: 0]. Read its output with job_output.'),
    '',
  )
  const longDelivery = '已完成事情详情页整体重构，新增后端里程碑与实体归并，前端接入发展脉络时间线与点击实体筛选，并补充完整自动化测试套件（全部 270 项单测与自检通过，零回归问题）。资源版本已同步升级并支持前后端兼容降级展示，后续刷新界面即可直接验证全链路效果。'
  assert.equal(condenseSessionEvents([{ authority: 'assistant_statement', content: longDelivery }], { allowAssistantOnly: false }).trivial, true)
  assert.equal(condenseSessionEvents([{ authority: 'assistant_statement', content: longDelivery }], { allowAssistantOnly: true }).trivial, false)

  // 3) Domain 后缀包含去重 + resetDerivedMemoryForRebuild 严守 L1 append-only 且保留全局校准
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    store.updateSettings({ provider: 'deepseek-official', model: 'deepseek-flash', sessionIdleMinutes: 15 })
    store.setBinding({ sessionId: 'bound-assistant-sess', title: '小助理对话' })
    store.appendEpisodicEvents({
      source: { id: 'session:bound-assistant-sess', kind: 'session', title: '小助理对话', version: 1 },
      events: [{ eventId: 'ev:bound1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '查一下录音', occurredAt: '2026-11-21T08:00:00Z' }],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:work1', kind: 'session', title: '工作台改版', version: 1, metadata: { cwd: '/repo/dsh-assistant' } },
      events: [
        { eventId: 'ev:n1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: 'Time sampled while preparing turn 1, step 2: 2026-11-21T10:00:00+08:00\nElapsed since the preceding step context: 5m.', occurredAt: '2026-11-21T02:00:00Z' },
        { eventId: 'ev:u1', sourceSeq: 2, role: 'user', authority: 'user_direct', content: '个人助理工作台与 dsh-assistant 个人助理工作台需要统一成同一个项目并完善事件脉络。', occurredAt: '2026-11-21T02:01:00Z' },
        { eventId: 'ev:a1', sourceSeq: 3, role: 'assistant', authority: 'assistant_statement', content: longDelivery, occurredAt: '2026-11-21T02:20:00Z' },
      ],
    })
    // 验证前缀/后缀包含的 Domain 归一为同一个领域
    const dRes = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [
          { ref: 'd1', name: '个人助理工作台', definition: '主工作台', evidence: [{ eventId: 'ev:u1', quote: '个人助理工作台', polarity: 'support' }] },
          { ref: 'd2', name: 'dsh-assistant 个人助理工作台', definition: '主工作台', evidence: [{ eventId: 'ev:u1', quote: 'dsh-assistant 个人助理工作台', polarity: 'support' }] },
        ],
      },
    })
    assert.equal(dRes.ok, true)
    assert.equal(store.listDomains().length, 1, '前后缀包含的同项目名应归一到同一个 Domain')

    // 写入一条全局用户校准规则，验证 rebuild 后被无损保留
    store.upsertUserClaim({
      operationId: 'op-global-rule-1',
      subjectKind: 'global',
      subjectId: 'global',
      attribute: 'rule:no_noise',
      claimKind: 'rule',
      value: '绝不把系统提醒当业务事情',
    })

    const reset = store.resetDerivedMemoryForRebuild()
    assert.equal(reset.excludedSources >= 1, true, '应排除绑定主对话与校准源')
    assert.equal(reset.queuedForDigest, 1, '应把清洗后的有效工作块重新入队')
    assert.equal(reset.preservedGlobalCalibrations, 1, '应保留全局用户校准规则')
    // L1 原始事件数量分毫不损
    assert.ok(store.getEvent('ev:n1'))
    assert.ok(store.getEvent('ev:u1'))
    assert.ok(store.getEvent('ev:a1'))
    // 全局校准规则仍在
    const globalRules = store.listClaims({ subjectKind: 'global', subjectId: 'global' })
    assert.equal(globalRules.some((c) => c.attribute === 'rule:no_noise'), true)
    // 队列里排好待消化的工作块（不含纯噪音事件）
    const eps = store.listEpisodes({ sourceId: 'session:work1' })
    assert.equal(eps.length, 1)
    const epEvs = store.getEpisodeEvents(eps[0].episodeId)
    assert.equal(epEvs.some((e) => e.eventId === 'ev:n1'), false, '重建后的工作块不应混入纯框架噪音事件')
    assert.equal(epEvs.some((e) => e.eventId === 'ev:u1'), true)
    assert.equal(epEvs.some((e) => e.eventId === 'ev:a1'), true)

    // 验证 Stage 1 对字符串 scope 的自动归一化（防止模型输出 {"scope":"..."} 触发 invalid_condition）
    const telNorm = createTelemetry({
      store,
      transport: async () => ({
        text: JSON.stringify({
          nothingNew: false,
          episodeKind: 'work_session',
          episodeSummary: '推进工作台改版并记录跨事项依赖。',
          domains: [{ ref: 'd1', name: '个人助理工作台', definition: '主工作台', evidence: [{ eventId: 'E1', quote: '个人助理工作台', polarity: 'support' }] }],
          matters: [
            { ref: 'm1', domainRef: 'd1', identityAttrs: { topic: '工作台改版' }, title: '工作台改版', summary: '改版详情页', lifecycleStatus: 'active', evidence: [{ eventId: 'E1', quote: '完善事件脉络', polarity: 'support' }] },
            { ref: 'm2', domainRef: 'd1', identityAttrs: { topic: '记忆重建' }, title: '记忆重建', summary: '统一项目与脉络', lifecycleStatus: 'active', evidence: [{ eventId: 'E1', quote: '统一成同一个项目', polarity: 'support' }] },
          ],
          relations: [
            { fromKind: 'matter', fromRef: 'm1', toKind: 'matter', toRef: 'm2', relationKind: 'depends_on', condition: { scope: '事件脉络重建阶段' }, conditionText: '事件脉络重建阶段', evidence: [{ eventId: 'E1', quote: '完善事件脉络', polarity: 'support' }] },
          ],
        }),
        usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
      }),
    })
    const digNorm = createEpisodeDigester({ store, telemetry: telNorm })
    const normRes = await digNorm.digestEpisode(eps[0].episodeId, { pool: 'user' })
    assert.equal(normRes.usefulDeltaCount >= 4, true, '字符串 scope 自动归一化后应顺利落库关系')
    assert.equal(store.listRelations({ relationKind: 'depends_on' }).length, 1)
  } finally {
    store.close()
  }
})
