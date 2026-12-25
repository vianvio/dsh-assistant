/**
 * 小助理多对话并行沟通 + 宠物右键多会话快捷打开 + 双击触发最近会话 AI 自动回复端到端测试。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore, DEFAULT_QUICK_REPLY_PROMPT } from '../src/workbench-core.js'
import { createCapture } from '../src/workbench-capture.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { mountPet } from '../src/pet.js'
import { createMemoryScope, defaults } from '../src/pet-settings.js'
import { fakeHelper, helperTuning, quietLogger, waitFor } from './helpers/pet-harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function createFakeHostEnv() {
  const listeners = new Map()
  const liveSessions = new Map()
  const prompts = []
  const renames = []
  const archived = new Set()
  const registeredTools = new Map()
  let seq = 0

  const ctx = {
    sessionController: {
      async create({ cwd } = {}) {
        seq += 1
        const sessionId = `sess-assist-${seq}`
        const stamp = Date.now()
        liveSessions.set(sessionId, {
          header: { id: sessionId, cwd, origin: 'user', createdAt: stamp, updatedAt: stamp, blank: true },
          title: '',
          blank: true,
        })
        return { sessionId }
      },
      async rename({ sessionId, title }) {
        renames.push({ sessionId, title })
        const rec = liveSessions.get(sessionId)
        if (rec) rec.title = title
      },
      async prompt(req) {
        prompts.push(req)
        const rec = liveSessions.get(req.sessionId)
        if (rec) {
          rec.blank = false
          rec.header.blank = false
          rec.header.updatedAt = Date.now()
        }
        return { accepted: true }
      },
      async state({ sessionId }) {
        return { sessionId, running: false, queue: [] }
      },
    },
    sessionQuery: {
      async listSessions() {
        return [...liveSessions.values()]
      },
      async readSession(sessionId) {
        const rec = liveSessions.get(sessionId)
        return rec ? { header: rec.header, events: rec.events ?? [] } : null
      },
    },
    workspaceRegistry: {
      get archivedSessionIds() {
        return [...archived]
      },
      async archiveSession(sessionId) {
        archived.add(sessionId)
        for (const fn of listeners.get('workspace/session-archived') ?? []) {
          fn({ sessionId })
        }
      },
      async unarchiveSession(sessionId) {
        archived.delete(sessionId)
      },
    },
    tools: {
      register(def, opts) {
        registeredTools.set(def.name, { def, opts })
        return () => registeredTools.delete(def.name)
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    get(name) {
      return this[name]
    },
    emitSessionEvent(sessionId, event) {
      const rec = liveSessions.get(sessionId)
      const session = rec
        ? { header: rec.header, id: sessionId, cwd: rec.header.cwd, title: rec.title }
        : { header: { id: sessionId, origin: 'user' }, id: sessionId }
      for (const fn of listeners.get('session/event') ?? []) {
        fn(session, event)
      }
    },
  }

  return { ctx, listeners, liveSessions, prompts, renames, archived, registeredTools }
}

test('小助理多对话：支持忙碌时新建并行对话、并发调用工作台工具、统一排除采集及切换/重命名/移除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-assist-'))
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const env = createFakeHostEnv()
  const syncedPayloads = []

  const core = createWorkbenchCore({
    ctx: env.ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    digester: false,
    synthesis: false,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    onAssistantSessionsChanged: (payload) => syncedPayloads.push(payload),
    logger: silentLogger,
  })
  const capture = createCapture({
    ctx: env.ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    logger: silentLogger,
  })
  const disposeTools = registerWorkbenchTools(env.ctx, core)

  try {
    core.start()

    // 1. 首次 ensure 自动建立第一个小助理会话
    const ensured = await core.ensureDedicatedSession()
    const s1 = ensured.binding.sessionId
    assert.equal(ensured.sessions.length, 1)
    assert.equal(ensured.sessions[0].title, '小助理')
    assert.equal(ensured.activeSessionId, s1)

    // 2. 会话 1 进入忙碌态（思考/调工具），用户新建会话 2 并行沟通
    env.ctx.emitSessionEvent(s1, { type: 'turn/start', seq: 1, time: 1_700_000_001_000 })
    env.ctx.emitSessionEvent(s1, { type: 'tool/call', seq: 2, time: 1_700_000_002_000, data: { name: 'dsh_assistant_read', callId: 'c1' } })

    const created2 = await core.createAssistantSession()
    const s2 = created2.session.sessionId
    assert.notEqual(s2, s1)
    assert.equal(created2.session.title, '小助理 2')
    assert.equal(created2.activeSessionId, s2)
    assert.equal(created2.sessions.length, 2)

    const s1Info = created2.sessions.find((s) => s.sessionId === s1)
    const s2Info = created2.sessions.find((s) => s.sessionId === s2)
    assert.equal(s1Info.busy, true, '会话 1 应保持忙碌态')
    assert.equal(s1Info.status, 'working')
    assert.equal(s2Info.busy, false, '新建的会话 2 应处于空闲态，可立即沟通')
    assert.equal(s2Info.active, true)

    // 3. 两个小助理会话同时拥有工作台工具权限，且均永久排除出 L2 采集
    assert.equal(core.sessionAllowed(s1), true, '后台忙碌中的会话 1 必须仍可调用工作台工具')
    assert.equal(core.sessionAllowed(s2), true, '当前活跃的会话 2 必须可调用工作台工具')
    const readTool = env.registeredTools.get('dsh_assistant_read')
    assert.equal(readTool.opts.when({ agent: { id: s1 } }), true)
    assert.equal(readTool.opts.when({ agent: { id: s2 } }), true)
    assert.equal(readTool.opts.when({ agent: { id: 'sess-unrelated' } }), false)

    for (const sid of [s1, s2]) {
      const gate = capture.isSessionEligibleForCapture(
        env.liveSessions.get(sid).header,
        { ...store.settings(), workspacePaths: [assistantDir, dir] },
      )
      assert.equal(gate.ok, false, `专属会话 ${sid} 必须永久排除出业务采集`)
      assert.equal(gate.reason, 'bound_assistant_session')
    }

    // 4. 重命名与切换活跃会话
    const renamed = await core.renameAssistantSession(s2, '架构方案讨论')
    assert.equal(renamed.session.title, '架构方案讨论')
    assert.equal(env.renames.at(-1)?.title, '架构方案讨论')

    const selected = await core.selectAssistantSession(s1)
    assert.equal(selected.activeSessionId, s1)
    assert.equal(store.binding().sessionId, s1)

    // 5. 移除非唯一会话：不影响存活会话；移除最后一个时自动补建
    const removed2 = await core.removeAssistantSession(s2)
    assert.equal(removed2.sessions.length, 1)
    assert.equal(removed2.activeSessionId, s1)
    assert.equal(core.sessionAllowed(s2), false)

    const removed1 = await core.removeAssistantSession(s1)
    assert.equal(removed1.sessions.length, 1, '删空最后一个小助理会话后应自动补建')
    assert.notEqual(removed1.activeSessionId, s1)
    assert.ok(syncedPayloads.length >= 4, '小助理会话变更应实时推送给宠物回调')
  } finally {
    disposeTools()
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('最近发送消息的会话定位与 AI 自动回复：默认发送「你怎么看」、忽略框架注入消息、防双击重复触发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-quick-reply-'))
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const env = createFakeHostEnv()
  let fakeNow = 1_700_000_010_000

  const core = createWorkbenchCore({
    ctx: env.ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    digester: false,
    synthesis: false,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    now: () => fakeNow,
    logger: silentLogger,
  })

  try {
    core.start()
    const r1 = await core.ensureDedicatedSession()
    const s1 = r1.binding.sessionId
    const r2 = await core.createAssistantSession({ title: '产品对齐' })
    const s2 = r2.session.sessionId
    const r3 = await core.createAssistantSession({ title: '空白新对话' })
    const s3 = r3.session.sessionId

    // s1 较早有用户消息，s2 更晚收到助理回复，s3 仅有框架 time-context 注入（必须被忽略）
    env.ctx.emitSessionEvent(s1, {
      type: 'user/message',
      seq: 1,
      time: 1_700_000_001_000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我查一下上线时间' }] },
    })
    env.ctx.emitSessionEvent(s2, {
      type: 'assistant/message',
      seq: 2,
      time: 1_700_000_005_000,
      data: { content: [{ type: 'text', text: '已确认周四发版，需要我继续跟进吗？' }] },
    })
    env.ctx.emitSessionEvent(s3, {
      type: 'user/message',
      seq: 1,
      time: 1_700_000_009_000,
      data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Current time: ...' }] },
    })

    const snap = core.assistantSessionsSnapshot()
    assert.equal(snap.recentSessionId, s2, '应精准锁定最近真实发消息的小助理会话（而非活跃的空白会话或框架注入）')

    // 双击触发自动回复（不传 sessionId）：应命中 s2 并发送无引导「你怎么看」
    const qr1 = await core.quickReplyAssistantSession({ source: 'pet-double-click' })
    assert.equal(qr1.ok, true)
    assert.equal(qr1.deduped, false)
    assert.equal(qr1.sessionId, s2)
    assert.equal(qr1.title, '产品对齐')
    assert.equal(qr1.message, DEFAULT_QUICK_REPLY_PROMPT)
    assert.equal(DEFAULT_QUICK_REPLY_PROMPT, '你怎么看')
    assert.equal(env.prompts.length, 1)
    assert.equal(env.prompts[0].sessionId, s2)
    assert.equal(env.prompts[0].mode, 'queue')
    assert.deepEqual(env.prompts[0].content, [{ type: 'text', text: '你怎么看' }])

    // 1.5s 内的连续双击自动去重
    fakeNow += 500
    const qrDup = await core.quickReplyAssistantSession({ source: 'pet-double-click' })
    assert.equal(qrDup.deduped, true)
    assert.equal(env.prompts.length, 1)

    // 指定 sessionId（来自右键二级菜单）应精准发给对应会话
    fakeNow += 2000
    const qrExplicit = await core.quickReplyAssistantSession({ sessionId: s1, source: 'pet-menu' })
    assert.equal(qrExplicit.sessionId, s1)
    assert.equal(env.prompts.length, 2)
    assert.equal(env.prompts[1].sessionId, s1)
    assert.deepEqual(env.prompts[1].content, [{ type: 'text', text: '你怎么看' }])
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP 端点：多对话增查切改删与 quick-reply 全链路通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-multi-http-'))
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const env = createFakeHostEnv()

  const core = createWorkbenchCore({
    ctx: env.ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    digester: false,
    synthesis: false,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    logger: silentLogger,
  })
  const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = http.createServer(handler)
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}${WORKBENCH_ENDPOINT}`
  const reqJson = async (method, path, payload) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: payload !== undefined ? { 'content-type': 'application/json' } : {},
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    })
    return { status: res.status, data: await res.json() }
  }

  try {
    core.start()
    const rEnsure = await reqJson('POST', '/assistant-session/ensure', {})
    assert.equal(rEnsure.status, 200)
    const s1 = rEnsure.data.binding.sessionId

    const rCreate = await reqJson('POST', '/assistant-sessions', { title: '并发任务' })
    assert.equal(rCreate.status, 201)
    const s2 = rCreate.data.session.sessionId
    assert.equal(rCreate.data.sessions.length, 2)

    const rList = await reqJson('GET', '/assistant-sessions')
    assert.equal(rList.status, 200)
    assert.equal(rList.data.sessions.length, 2)
    assert.equal(rList.data.activeSessionId, s2)

    const rSelect = await reqJson('POST', '/assistant-session/select', { sessionId: s1 })
    assert.equal(rSelect.status, 200)
    assert.equal(rSelect.data.activeSessionId, s1)

    const rRename = await reqJson('PATCH', `/assistant-sessions/${encodeURIComponent(s2)}`, { title: '测试跟进' })
    assert.equal(rRename.status, 200)
    assert.equal(rRename.data.session.title, '测试跟进')

    const rQuick = await reqJson('POST', '/assistant-session/quick-reply', { sessionId: s2 })
    assert.equal(rQuick.status, 200)
    assert.equal(rQuick.data.sessionId, s2)
    assert.equal(rQuick.data.message, '你怎么看')

    const rDel = await reqJson('DELETE', `/assistant-sessions/${encodeURIComponent(s2)}`)
    assert.equal(rDel.status, 200)
    assert.equal(rDel.data.sessions.length, 1)
  } finally {
    await new Promise((done) => server.close(done))
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 假 helper：记录收到的 sessions/overlay/notice 消息，并依次模拟单击宠物、双击宠物与右键新建会话。 */
const PET_MULTI_HELPER = `
const out = (p) => process.stdout.write(JSON.stringify({ v: 1, ...p }) + '\\n')
process.stdout.write(JSON.stringify({ v: 1, kind: 'ready' }) + '\\n')
process.stdin.setEncoding('utf8')
let buf = ''
let singleClicked = false
let gotPokeOverlay = false
let doubleClicked = false
let createdNew = false
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    try {
      const msg = JSON.parse(line)
      if (msg.kind === 'sessions' && Array.isArray(msg.sessions) && msg.sessions.length >= 2) {
        if (!singleClicked && msg.recentSessionId === msg.sessions[1].sessionId) {
          singleClicked = true
          // 1. 模拟单击宠物：应触发 poke 动画并打开小助理最近会话窗口（s2）
          out({ kind: 'interaction', source: 'click', action: 'poke', zone: 'head', clickCount: 1 })
        }
      }
      if (msg.kind === 'overlay' && msg.action === 'poke' && singleClicked && !gotPokeOverlay) {
        gotPokeOverlay = true
        // 2. 收到戳一下动画后，模拟双击宠物触发最近消息会话的 AI 自动回复并跳转
        if (!doubleClicked) {
          doubleClicked = true
          out({ kind: 'interaction', source: 'click', action: 'quick-reply-recent', zone: 'head', clickCount: 2 })
        }
      }
      if (msg.kind === 'overlay' && String(msg.message || '').includes('自动回复') && !createdNew) {
        createdNew = true
        // 3. 模拟右键菜单点击「新建会话」
        out({ kind: 'interaction', source: 'menu', action: 'new-assistant-session' })
      }
    } catch { /* ignore */ }
  }
})
`

test('宠物跨进程真链路：单击戳一下并打开最近小助理会话 → 双击自动回复并跳转 → 右键新建会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-multi-'))
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const env = createFakeHostEnv()
  const helper = fakeHelper(PET_MULTI_HELPER)
  const raised = []
  let pet

  const core = createWorkbenchCore({
    ctx: env.ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    digester: false,
    synthesis: false,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    onAssistantSessionsChanged: (payload) => pet?.syncAssistantSessions?.(payload),
    logger: silentLogger,
  })

  pet = mountPet({
    ctx: env.ctx,
    settings: createMemoryScope(defaults),
    eventCtx: env.ctx,
    logger: quietLogger,
    tuning: helperTuning(helper.script),
    raiseWindow: () => { raised.push(Date.now()); return true },
    assistant: {
      getSessions: () => core.assistantSessionsSnapshot(),
      ensureSession: () => core.ensureDedicatedSession(),
      createSession: (opts) => core.createAssistantSession(opts),
      quickReply: (opts) => core.quickReplyAssistantSession(opts),
    },
  })

  try {
    assert.ok(await waitFor(() => pet.isRunning), '假 helper 应就绪')
    core.start()

    const r1 = await core.ensureDedicatedSession()
    const s1 = r1.binding.sessionId
    const r2 = await core.createAssistantSession({ title: '调研助手' })
    const s2 = r2.session.sessionId
    // 把活跃会话切回 s1，而最新消息落在 s2：验证单击与双击都精准打开/回复最近发消息的 s2
    await core.selectAssistantSession(s1)

    env.ctx.emitSessionEvent(s1, {
      type: 'user/message',
      seq: 1,
      time: 1_700_000_001_000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧消息' }] },
    })
    env.ctx.emitSessionEvent(s2, {
      type: 'assistant/message',
      seq: 2,
      time: 1_700_000_009_000,
      data: { content: [{ type: 'text', text: '调研报告已整理完毕。' }] },
    })

    // 1. 单击宠物：触发 poke 动画（helper 收到后才会触发下一步），同时抬窗并打开最近会话 s2
    const clickCmd = await pet.nextCommand(3000)
    assert.equal(clickCmd?.kind, 'open-session')
    assert.equal(clickCmd?.sessionId, s2, '单击宠物应打开最近发送消息的小助理会话 s2')
    assert.equal(clickCmd?.assistantSession, true)
    assert.equal(clickCmd?.blank, false)

    // 2. 双击宠物：向 s2 发「你怎么看」，同时抬窗并强制跳转 s2 会话界面
    assert.ok(await waitFor(() => env.prompts.length > 0, { timeoutMs: 3000 }), '双击宠物应触发 AI 自动回复')
    assert.equal(env.prompts[0].sessionId, s2, '双击宠物应精准命中最近发送消息的小助理会话 s2')
    assert.deepEqual(env.prompts[0].content, [{ type: 'text', text: '你怎么看' }])

    const dblCmd = await pet.nextCommand(3000)
    assert.equal(dblCmd?.kind, 'open-session')
    assert.equal(dblCmd?.sessionId, s2, '双击后应跳转到对应的会话界面')
    assert.equal(dblCmd?.assistantSession, true)
    assert.equal(dblCmd?.blank, false)
    assert.equal(dblCmd?.forceOpenTab, true)

    // 3. 右键「新建会话」：新建第 3 个小助理会话并打开
    const newCmd = await pet.nextCommand(3000)
    assert.equal(newCmd?.kind, 'open-session')
    assert.notEqual(newCmd?.sessionId, s1)
    assert.notEqual(newCmd?.sessionId, s2)
    assert.equal(newCmd?.assistantSession, true)
    assert.equal(newCmd?.blank, true)
    assert.equal(core.assistantSessionsSnapshot().sessions.length, 3, '右键新建会话应新增第 3 个小助理对话')
    assert.ok(raised.length >= 3, '单击打开、双击跳转、右键新建均应抬起 DSH 窗口')

    // 4. s2 回合完成时，宠物挂出的完成通知项目名应为「调研助手」（而非 .assistant-workspace）
    env.ctx.emitSessionEvent(s2, { type: 'turn/start', seq: 3 })
    env.ctx.emitSessionEvent(s2, { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } })
    const notices = pet.notices()
    assert.ok(notices.some((n) => n.sessionId === s2 && n.project === '调研助手'), '小助理完成通知应显示清晰会话标题')
  } finally {
    pet.stop()
    await core.stop()
    store.close()
    helper.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('客户端：AssistantSessionTabs 多对话切换组件 + 宠物快捷打开直跳会话标签页（空白态优雅回落工作台栏）', async () => {
  const source = readFileSync(resolve(root, 'src/client.js'), 'utf8')
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  }
  let loaded
  const windowObj = {
    __ModuleLoader__: { load: (mod) => { loaded = mod } },
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
  }
  new Function('window', 'document', 'require', source)(windowObj, undefined, (id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  const mod = loaded.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })

  // 1. AssistantSessionTabs 渲染多个对话、忙碌标识与关闭按钮
  const selected = []
  const removed = []
  const palette = {
    brandBg: '#eef', brandBorder: '#99f', brandFg: '#22c',
    warnBg: '#ffe', warnFg: '#b60', okFg: '#196', errFg: '#c22', subtleBg: '#eee',
  }
  const tree = mod.__test.AssistantSessionTabs({
    sessions: [
      { sessionId: 's1', title: '小助理', status: 'working', busy: true },
      { sessionId: 's2', title: '小助理 2', status: 'idle', busy: false },
    ],
    activeId: 's2',
    palette,
    onSelect: (id) => selected.push(id),
    onRemove: (id) => removed.push(id),
  })
  const tabs = tree.children[0]
  assert.equal(tabs.length, 2)
  assert.equal(tabs[0].props['data-busy'], 'true')
  assert.equal(tabs[1].props['data-active'], 'true')
  tabs[0].props.onClick()
  assert.deepEqual(selected, ['s1'])

  // 1b. 独立会话顶部切换器 & 侧边栏全局切换入口 + 弹窗列表切换/新建/移出
  mod.__test.workbenchBridge.setAssistantSessions([
    { sessionId: 's1', title: '小助理', status: 'working', busy: true, blank: false, active: false, recent: false },
    { sessionId: 's2', title: '调研助手', status: 'idle', busy: false, blank: false, active: true, recent: true },
  ])
  const headerForNormal = mod.__test.AssistantConversationHeaderSwitcher({
    ctx: { get: () => null },
    sessionId: 'sess-normal-biz',
    useSessions: (sel) => sel({ byId: { 'sess-normal-biz': { id: 'sess-normal-biz', cwd: '/tmp/repo' } } }),
  })
  assert.equal(headerForNormal, null, '普通业务会话顶部不应渲染小助理会话切换器')

  const headerForAssistant = mod.__test.AssistantConversationHeaderSwitcher({
    ctx: { get: () => null },
    sessionId: 's2',
    useSessions: (sel) => sel({ byId: { s2: { id: 's2', cwd: '/tmp/.assistant-workspace' } } }),
  })
  assert.ok(headerForAssistant, '小助理独立会话顶部应渲染小助理会话切换按钮')
  assert.equal(headerForAssistant.children[0].props['data-wb-header-switcher'], 'true')

  const sidebarWide = mod.__test.AssistantSidebarSessionsTrigger({
    ctx: { get: () => null },
    wide: true,
    useSessions: (sel) => sel({ byId: {} }),
  })
  assert.equal(sidebarWide.children[0].props['data-wb-sidebar-switcher'], 'true')

  const popSelected = []
  let popCreated = 0
  let popWorkbench = 0
  const pop = mod.__test.AssistantSessionsPopover({
    anchorRect: { left: 20, top: 40, bottom: 72 },
    placement: 'bottom',
    sessions: [
      { sessionId: 's1', title: '小助理', status: 'working', busy: true, blank: false },
      { sessionId: 's2', title: '调研助手', status: 'idle', busy: false, blank: false, recent: true },
    ],
    currentSessionId: 's2',
    activeSessionId: 's2',
    palette,
    onSelect: (item) => popSelected.push(item.sessionId),
    onCreate: () => { popCreated += 1 },
    onRemove: (id) => removed.push(id),
    onOpenWorkbench: () => { popWorkbench += 1 },
    onClose: () => {},
  })
  assert.equal(pop.props['data-wb-assistant-popover'], 'true')
  const popRows = pop.children[1].children[0]
  assert.equal(popRows.length, 2)
  assert.equal(popRows[0].props['data-wb-switcher-item'], 's1')
  assert.equal(popRows[0].props['data-busy'], 'true')
  assert.equal(popRows[1].props['data-current'], 'true')
  popRows[0].props.onClick()
  assert.deepEqual(popSelected, ['s1'])
  pop.children[2].children[0].props.onClick()
  assert.equal(popCreated, 1)
  pop.children[0].children[1].props.onClick()
  assert.equal(popWorkbench, 1)

  // 2. 宠物下发 open-session（assistantSession=true）：
  //    · 非空白会话直接调用 openSession（效果同右侧栏 ↗ 跳转独立标签页）
  //    · 空白会话平滑切回工作台并定位到该小助理对话栏
  const opened = []
  const selectedPanels = []
  const registeredSlots = []
  const effects = []
  const sessionListSnap = {
    byId: {
      s1: { id: 's1', blank: false },
      sBlank: { id: 'sBlank', blank: true },
    },
  }
  const services = {
    uiWorkspace: { openSession: (id) => opened.push(id) },
    layout: { selectPanel: (id) => selectedPanels.push(id) },
    sessions: { list: { getSnapshot: () => sessionListSnap, subscribe: () => () => {} } },
  }
  const ctx = {
    slots: { register: (opts) => { registeredSlots.push(opts); return () => {} }, inject: (_n, cb) => cb() },
    inject: () => {},
    effect: (cb) => { effects.push(cb()) },
    get: (name) => services[name],
  }

  let pollCount = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/pending')) {
      pollCount += 1
      if (pollCount === 1) {
        return {
          ok: true,
          json: async () => ({
            commands: [
              { kind: 'open-session', sessionId: 's1', assistantSession: true, blank: false },
              { kind: 'open-session', sessionId: 'sBlank', assistantSession: true, blank: true },
              { kind: 'open-session', sessionId: 'sBlank', assistantSession: true, blank: false, forceOpenTab: true },
            ],
          }),
        }
      }
      return { ok: true, json: async () => ({ commands: [] }) }
    }
    return { ok: true, json: async () => ({}) }
  }

  try {
    mod.apply(ctx)
    assert.ok(registeredSlots.some((s) => s.name === 'conversation.session.header.actions' && s.id === 'dsh-assistant-sessions'),
      '应注册独立小助理会话顶部切换器槽位')
    assert.ok(registeredSlots.some((s) => s.name === 'sidebar.footer.action' && s.id === 'dsh-assistant-sessions'),
      '应注册左侧边栏底部全局小助理会话切换入口')
    assert.ok(await waitFor(() => opened.length === 2 && selectedPanels.length === 1, { timeoutMs: 2000 }))
    assert.deepEqual(opened, ['s1', 'sBlank'], '有消息的小助理会话及 forceOpenTab（双击刚发消息）应直接跳转到独立会话标签页')
    assert.deepEqual(selectedPanels, ['dsh-assistant'], '空白小助理会话（右键打开）应切到小助理工作台并展开对应对话栏')
    assert.equal(mod.__test.workbenchBridge.getSessionId(), 'sBlank')
    assert.equal(mod.__test.workbenchBridge.isRailOpen(), true)
  } finally {
    for (const dispose of effects) { try { dispose?.() } catch { /* ignore */ } }
    globalThis.fetch = originalFetch
  }
})
