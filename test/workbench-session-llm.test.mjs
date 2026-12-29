/**
 * test/workbench-session-llm.test.mjs —— 持久化固定后台分析会话通道、双路路由、硬隔离与积压恢复单测。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createMemoryStore, WORKBENCH_SCHEMA_VERSION } from '../src/workbench-memory-store.js'
import {
  ANALYSIS_SESSION_META_KEY,
  DEFAULT_ANALYSIS_SESSION_TITLE,
  DEFAULT_MAX_SESSION_CURSOR,
  DEFAULT_MAX_SESSION_TURNS,
  createAnalysisSessionChannel,
  detectChannelOutputIssue,
  extractAssistantSource,
  extractAssistantTextOnly,
  extractTurnOutputFromEvents,
  isStatefulSessionProvider,
  isUnrecoverableSessionError,
} from '../src/workbench-session-llm.js'
import { createTelemetry, formatCircuitBreakerReason } from '../src/workbench-telemetry.js'
import { createCapture } from '../src/workbench-capture.js'
import { createEpisodeDigester } from '../src/workbench-episode-digest.js'
import { createSynthesis } from '../src/workbench-synthesis.js'
import { createRsiEngine } from '../src/workbench-rsi.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import { createServer } from 'node:http'
import { mountPet } from '../src/pet.js'
import { HIDDEN_ANALYSIS_DIR_NAME, basenameForDisplay } from '../src/workbench-path-utils.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function makeTmpDir(prefix = 'dsh-analysis-llm-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * 贴合真实 DSH 宿主契约的模拟环境（sessionController / sessionQuery / llm / root event bus）。
 */
function createMockDshHost({
  onPrompt = null,
  supportResolveAgent = true,
  llmReplies = [],
} = {}) {
  const listeners = new Map()
  const sessions = new Map()
  const modelSelections = []
  const selectModelCalls = []
  const globalDefaultUpdates = []
  const cancelledSessions = []
  const promptCalls = []
  const llmStreamCalls = []
  let createCounter = 0

  function emit(name, ...args) {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(...args)
  }

  function appendEvent(sessionId, type, data) {
    const sess = sessions.get(sessionId)
    if (!sess) throw new Error(`session "${sessionId}" not found`)
    const seq = sess.events.length
    const ev = { type, seq, time: Date.now(), data }
    sess.events.push(ev)
    emit('session/event', { id: sessionId, header: sess.header }, ev)
    return ev
  }

  const sessionQuery = {
    async listSessions() {
      return [...sessions.values()].map((s) => ({ header: s.header, live: true, persisted: true }))
    },
    async readSession(sessionId) {
      const s = sessions.get(sessionId)
      if (!s) {
        const err = new Error(`session "${sessionId}" not found`)
        err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw err
      }
      return { header: s.header, events: [...s.events], inheritedEventCount: 0 }
    },
  }

  const sessionController = {
    async create({ cwd } = {}) {
      createCounter += 1
      const sessionId = `session-analysis-${createCounter}`
      const header = { id: sessionId, cwd, createdAt: Date.now(), isSeeded: false }
      const entry = {
        id: sessionId,
        header,
        title: '',
        events: [],
        running: false,
        model: null,
      }
      sessions.set(sessionId, entry)
      return { sessionId }
    },
    async rename({ sessionId, title }) {
      const s = sessions.get(sessionId)
      if (s) s.title = title
      return { title, seq: s?.events.length ?? 0 }
    },
    ...(supportResolveAgent
      ? {
          async resolveAgent(sessionId) {
            const s = sessions.get(sessionId)
            if (!s) return { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } }
            return {
              agent: {
                id: sessionId,
                model: {
                  current: () => (s.model ? { ...s.model } : undefined),
                  select: (sel) => {
                    s.model = { ...sel }
                    modelSelections.push({ sessionId, ...sel, via: 'agent.model.select' })
                  },
                },
              },
            }
          },
        }
      : {}),
    async selectModel({ sessionId, provider, model, reasoningEffort }) {
      const s = sessions.get(sessionId)
      if (!s) {
        const err = new Error(`session "${sessionId}" not found`)
        err.code = 'session/not-found'
        throw err
      }
      const sel = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
      s.model = sel
      selectModelCalls.push({ sessionId, ...sel })
      globalDefaultUpdates.push(sel)
      return { selected: sel }
    },
    async state({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s) {
        const err = new Error(`session "${sessionId}" not found`)
        err.code = 'session/not-found'
        throw err
      }
      return {
        cursor: s.events.length - 1,
        active: true,
        running: s.running,
        queue: [],
        pendingInput: [],
      }
    },
    cancel({ sessionId }) {
      cancelledSessions.push(sessionId)
      const s = sessions.get(sessionId)
      if (s) s.running = false
      return { accepted: true }
    },
    async prompt(req, signal) {
      if (signal?.aborted) throw new Error('aborted')
      const s = sessions.get(req.sessionId)
      if (!s) {
        const err = new Error(`session "${req.sessionId}" not found`)
        err.code = 'session/not-found'
        throw err
      }
      promptCalls.push({ ...req, boundModel: s.model ? { ...s.model } : null })
      const text = req.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
      // 遵循真实 DSH 契约：prompt 写入 source.kind === 'user' + rpcId === requestId
      appendEvent(req.sessionId, 'user/message', {
        role: 'user',
        source: { kind: 'user', rpcId: req.requestId, ...(req.clientTimeZone ? { clientTimeZone: req.clientTimeZone } : {}) },
        content: [{ type: 'text', text }],
      })
      if (onPrompt) {
        queueMicrotask(() => {
          void Promise.resolve(onPrompt({
            req,
            session: s,
            appendEvent: (type, data) => appendEvent(req.sessionId, type, data),
            text,
          }))
        })
      }
      return { accepted: true }
    },
  }

  const llmQueue = [...llmReplies]
  const llm = {
    listProviders() {
      return [
        { provider: 'deepseek-official', name: 'DeepSeek' },
        { provider: 'antigravity-bridge', name: 'Antigravity' },
        { provider: 'codex-bridge', name: 'Codex' },
      ]
    },
    stream(options) {
      llmStreamCalls.push(options)
      const next = llmQueue.length > 1 ? llmQueue.shift() : llmQueue[0]
      const resolved = typeof next === 'function' ? next(options) : next
      const payload = typeof resolved === 'string' ? { text: resolved } : (resolved ?? { text: '{"ok":true}' })
      return (async function* () {
        if (payload.error) throw payload.error
        if (payload.text) yield { type: 'text-delta', index: 0, text: payload.text }
        yield { type: 'usage', usage: payload.usage ?? { inputTokens: 20, outputTokens: 10, totalTokens: 30 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }

  const bus = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => { listeners.get(name)?.delete(fn) }
    },
    emit,
  }

  const services = { sessionController, sessionQuery, llm }
  const ctx = {
    ...services,
    root: bus,
    on: bus.on,
    get(name) { return services[name] },
  }

  return {
    ctx,
    sessions,
    modelSelections,
    selectModelCalls,
    globalDefaultUpdates,
    cancelledSessions,
    promptCalls,
    llmStreamCalls,
    appendEvent,
    deleteSession(id) { sessions.delete(id) },
    get createCount() { return createCounter },
  }
}

test('固定分析会话：首次自动创建持久化并初始化 .analysis-workspace/AGENTS.md，后续严格复用且不污染全局默认模型', async () => {
  const dir = makeTmpDir()
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let turnCounter = 0
  const host = createMockDshHost({
    onPrompt: ({ session, appendEvent }) => {
      turnCounter += 1
      session.running = true
      appendEvent('turn/start', { turn: turnCounter })
      // 故意混入 reasoning 块 + 多步文本，验证仅提取本轮最终 text 块
      appendEvent('assistant/message', {
        turn: turnCounter,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '这是内部思考过程，不能当作 JSON 输出！' },
            { type: 'tool-call', id: 'tc-1', name: 'noop', arguments: '{}' },
          ],
        },
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      })
      appendEvent('assistant/message', {
        turn: turnCounter,
        step: 2,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '思考结束，输出严格 JSON' },
            { type: 'text', text: JSON.stringify({ turn: turnCounter, ok: true }) },
          ],
        },
        usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
      })
      session.running = false
      appendEvent('turn/end', { turn: turnCounter, reason: { kind: 'completed' } })
    },
  })

  try {
    const channel = createAnalysisSessionChannel({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
    })

    const r1 = await channel.generate({
      role: 'rsi_review',
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_123456~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
      system: '输出 JSON',
      prompt: '第一轮材料',
    })
    assert.deepEqual(JSON.parse(r1.text), { turn: 1, ok: true })
    assert.equal(r1.usage.totalTokens, 300)
    assert.equal(host.createCount, 1)
    assert.equal(host.globalDefaultUpdates.length, 0, '通过 resolveAgent().agent.model.select 绑定，绝不改写宿主全局默认模型')
    assert.equal(host.modelSelections.length, 1)
    assert.equal(host.modelSelections[0].reasoningEffort, 'xhigh')

    const agentsMdPath = join(analysisDir, 'AGENTS.md')
    assert.equal(existsSync(agentsMdPath), true)
    assert.match(readFileSync(agentsMdPath, 'utf8'), /只输出严格合法 JSON/u)
    assert.match(readFileSync(agentsMdPath, 'utf8'), /严禁调用任何工具/u)

    const meta1 = store.getMeta(ANALYSIS_SESSION_META_KEY)
    assert.equal(meta1.sessionId, r1.sessionId)
    assert.equal(meta1.title, DEFAULT_ANALYSIS_SESSION_TITLE)
    assert.equal(meta1.cwd, analysisDir)
    assert.equal(meta1.provider, 'antigravity-bridge')

    // 第二轮调用必须严格复用同一个固定会话，不再新建！
    const r2 = await channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_123456~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
      system: '输出 JSON',
      prompt: '第二轮材料',
    })
    assert.deepEqual(JSON.parse(r2.text), { turn: 2, ok: true })
    assert.equal(r2.sessionId, r1.sessionId)
    assert.equal(host.createCount, 1, '绝不新建临时会话')
    assert.equal(host.modelSelections.length, 1, '相同模型不重复追加 model/selection')

    // 切换模型时只更新固定会话模型绑定，仍然复用同一会话
    const r3 = await channel.generate({
      role: 'attention_synthesis',
      provider: 'codex-bridge',
      model: 'codex@s-2:agent_abcdef~v1:gpt-5.4',
      reasoningEffort: 'high',
      system: '输出 JSON',
      prompt: '第三轮换模型',
    })
    assert.deepEqual(JSON.parse(r3.text), { turn: 3, ok: true })
    assert.equal(r3.sessionId, r1.sessionId)
    assert.equal(host.createCount, 1)
    assert.equal(host.modelSelections.length, 2)
    assert.equal(host.promptCalls[2].boundModel.provider, 'codex-bridge')
    assert.equal(host.promptCalls[2].boundModel.reasoningEffort, 'high')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('固定分析会话：被外部删除与遇到 MESH_SESSION_RESET_REQUIRED 时自动自愈重建并有限次重试', async () => {
  const dir = makeTmpDir()
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let failResetOnce = false
  let alwaysReset = false
  const host = createMockDshHost({
    supportResolveAgent: false, // 同时验证 selectModel 降级路径
    onPrompt: ({ session, appendEvent }) => {
      appendEvent('turn/start', { turn: 1 })
      if (alwaysReset || failResetOnce) {
        failResetOnce = false
        appendEvent('turn/end', {
          turn: 1,
          reason: {
            kind: 'error',
            error: { code: 'MESH_SESSION_RESET_REQUIRED', message: '上一轮续接状态需要修复，请重新发送输入以继续。' },
          },
        })
        return
      }
      appendEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: `{"sid":"${session.id}"}` }] },
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      })
      appendEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })

  try {
    const channel = createAnalysisSessionChannel({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
      maxRecreateRetries: 1,
    })

    // 1) 首次创建
    const first = await channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_123456~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
      prompt: '第一次',
    })
    assert.equal(first.sessionId, 'session-analysis-1')
    assert.equal(host.selectModelCalls.length, 1, '无 resolveAgent 时降级调用 sessionController.selectModel')

    // 2) 外部删除固定会话 -> 下次调用自动自愈重建
    host.deleteSession('session-analysis-1')
    const afterDelete = await channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_123456~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
      prompt: '被删后调用',
    })
    assert.equal(afterDelete.sessionId, 'session-analysis-2')
    assert.equal(JSON.parse(afterDelete.text).sid, 'session-analysis-2')
    assert.equal(store.getMeta(ANALYSIS_SESSION_META_KEY).sessionId, 'session-analysis-2')

    // 3) 远程返回 MESH_SESSION_RESET_REQUIRED -> 自动重建固定会话并重试成功
    failResetOnce = true
    const afterReset = await channel.generate({
      role: 'rsi_review',
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_123456~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
      prompt: '触发 reset_required',
    })
    assert.equal(afterReset.sessionId, 'session-analysis-3')
    assert.equal(JSON.parse(afterReset.text).sid, 'session-analysis-3')
    assert.equal(store.getMeta(ANALYSIS_SESSION_META_KEY).recreatedCount, 2)

    // 4) 持续 reset_required 达到有限重试上限后必须停止并透出原错（绝不死循环）
    alwaysReset = true
    await assert.rejects(
      () => channel.generate({
        role: 'rsi_review',
        provider: 'antigravity-bridge',
        model: 'antigravity@s-1:agent_123456~v1:antigravity%2Fgemini-4-neon',
        reasoningEffort: 'xhigh',
        prompt: '持续失败',
      }),
      (err) => err.code === 'MESH_SESSION_RESET_REQUIRED',
    )
    assert.equal(host.createCount, 4, '仅允许 1 次重建重试（3 -> 4），绝不无限重建')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('固定分析会话：并发请求严格 FIFO 串行互斥不串台，且正确处理超时、取消与审批阻塞', async () => {
  const dir = makeTmpDir()
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  const trace = []
  let activeInFlight = 0
  let maxConcurrent = 0
  let mode = 'normal'

  const host = createMockDshHost({
    onPrompt: async ({ session, appendEvent, text }) => {
      const tagMatch = /TAG=([A-Z0-9_-]+)/.exec(text)
      const tag = tagMatch?.[1] ?? 'UNKNOWN'
      activeInFlight += 1
      maxConcurrent = Math.max(maxConcurrent, activeInFlight)
      trace.push(`start:${tag}`)
      session.running = true
      appendEvent('turn/start', { turn: trace.length })

      if (mode === 'hang') return
      if (mode === 'approval') {
        appendEvent('approval/asked', { id: 'apr-1', toolName: 'bash' })
        activeInFlight -= 1
        return
      }

      await new Promise((resolve) => setTimeout(resolve, tag === 'FIRST' ? 40 : 10))
      appendEvent('assistant/message', {
        turn: trace.length,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ tag }) }] },
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      })
      session.running = false
      activeInFlight -= 1
      trace.push(`end:${tag}`)
      appendEvent('turn/end', { turn: trace.length, reason: { kind: 'completed' } })
    },
  })

  try {
    const channel = createAnalysisSessionChannel({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
      turnTimeoutMs: 120,
    })

    // 并发发起 3 个不同角色请求，验证严格 FIFO 不串台
    const [a, b, c] = await Promise.all([
      channel.generate({ role: 'episode_digest', provider: 'antigravity-bridge', model: 'antigravity@s:agent_123456', prompt: 'TAG=FIRST' }),
      channel.generate({ role: 'rsi_review', provider: 'antigravity-bridge', model: 'antigravity@s:agent_123456', prompt: 'TAG=SECOND' }),
      channel.generate({ role: 'matter_interpretation', provider: 'antigravity-bridge', model: 'antigravity@s:agent_123456', prompt: 'TAG=THIRD' }),
    ])
    assert.equal(maxConcurrent, 1, '同会话并发度必须严格为 1')
    assert.deepEqual(trace, ['start:FIRST', 'end:FIRST', 'start:SECOND', 'end:SECOND', 'start:THIRD', 'end:THIRD'])
    assert.equal(JSON.parse(a.text).tag, 'FIRST')
    assert.equal(JSON.parse(b.text).tag, 'SECOND')
    assert.equal(JSON.parse(c.text).tag, 'THIRD')

    // 超时自动 cancel 并抛出 llm_timeout
    mode = 'hang'
    await assert.rejects(
      () => channel.generate({ role: 'episode_digest', provider: 'antigravity-bridge', model: 'antigravity@s:agent_123456', prompt: 'TAG=SLOW', timeoutMs: 100 }),
      (err) => err.code === 'llm_timeout',
    )
    assert.equal(host.cancelledSessions.includes(a.sessionId), true)

    // 外部 AbortSignal 取消传播
    const ac = new AbortController()
    const aborting = channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'antigravity@s:agent_123456',
      prompt: 'TAG=ABORT',
      timeoutMs: 5000,
      signal: ac.signal,
    })
    setTimeout(() => ac.abort(), 20)
    await assert.rejects(() => aborting, (err) => err.code === 'llm_aborted')

    // 审批请求快速失败（不死等超时）
    mode = 'approval'
    await assert.rejects(
      () => channel.generate({ role: 'episode_digest', provider: 'antigravity-bridge', model: 'antigravity@s:agent_123456', prompt: 'TAG=BLOCKED', timeoutMs: 5000 }),
      (err) => err.code === 'analysis_session_blocked',
    )
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('双路自动路由：直连模型保持无状态 ctx.llm.stream，*-bridge 全角色自动走固定分析会话，且拒绝把空输出/占位文本记为 ok', async () => {
  const dir = makeTmpDir()
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  const host = createMockDshHost({
    llmReplies: [
      { text: '{"via":"direct"}', usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } },
      // 模拟直连通道误吐出 bridge 短路占位提示，验证遥测拦截而不记 ok
      { text: 'Antigravity 模式的对话上下文由供给端维护；后续只转发新的用户输入。', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    ],
    onPrompt: ({ appendEvent, text }) => {
      const roleMatch = /role=([a-z_]+)/.exec(text)
      const role = roleMatch?.[1] ?? 'unknown'
      appendEvent('turn/start', { turn: 1 })
      appendEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ via: 'session', role }) }] },
        usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
      })
      appendEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })

  try {
    assert.equal(isStatefulSessionProvider('deepseek-official', { ctx: host.ctx }), false)
    assert.equal(isStatefulSessionProvider('antigravity-bridge', { ctx: host.ctx }), true)
    assert.equal(isStatefulSessionProvider('codex-bridge', { ctx: host.ctx }), true)
    assert.equal(isStatefulSessionProvider('claude-bridge', { ctx: host.ctx }), true)
    assert.equal(isStatefulSessionProvider('pi-bridge', { ctx: host.ctx }), true)

    const telemetry = createTelemetry({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
    })

    // 1) 直连模型走 ctx.llm.stream，不创建任何分析会话
    const directRes = await telemetry.callRole({
      role: 'episode_digest',
      pool: 'background',
      triggerKind: 'session_settled',
      system: 'sys',
      prompt: 'direct prompt',
      settings: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    })
    assert.equal(directRes.transport, 'stateless_llm')
    assert.deepEqual(JSON.parse(directRes.text), { via: 'direct' })
    assert.equal(host.llmStreamCalls.length, 1)
    assert.equal(host.createCount, 0, '直连模型不应创建固定分析会话')

    // 2) 若无状态通道吐出占位短路文本，绝不记 ok 而是抛出 bridge_stateless_unsupported
    await assert.rejects(
      () => telemetry.callRole({
        role: 'rsi_review',
        pool: 'user',
        triggerKind: 'user_demand',
        system: 'sys',
        prompt: 'placeholder check',
        settings: { provider: 'deepseek-official', model: 'deepseek-flash' },
      }),
      (err) => err.code === 'bridge_stateless_unsupported',
    )
    const latestLedger = store.listUsageLedger(1)[0]
    assert.equal(latestLedger.status, 'error')
    assert.equal(latestLedger.error_code, 'bridge_stateless_unsupported')

    // 3) antigravity-bridge 覆盖全部 4 个角色走固定分析会话通道
    const bridgeSettings = {
      provider: 'antigravity-bridge',
      model: 'antigravity@s-5f57:agent_58339e2871da~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
    }
    for (const role of ['rsi_review', 'episode_digest', 'attention_synthesis', 'matter_interpretation']) {
      const res = await telemetry.callRole({
        role,
        pool: 'user',
        triggerKind: 'test',
        system: 'sys',
        prompt: `test ${role}`,
        settings: bridgeSettings,
      })
      assert.equal(res.transport, 'analysis_session')
      assert.deepEqual(JSON.parse(res.text), { via: 'session', role })
    }
    assert.equal(host.createCount, 1, '4 个角色共用同一个固定分析会话')
    assert.equal(host.llmStreamCalls.length, 2, 'bridge 角色绝不调用无状态 ctx.llm.stream')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('硬隔离不回流：capture 永久排除固定分析会话与 .analysis-workspace；workbench-tools 拒绝向其暴露与执行写入工具', async () => {
  const dir = makeTmpDir()
  const assistantDir = join(dir, '.assistant-workspace')
  const analysisDir = join(dir, '.analysis-workspace')
  const bizDir = join(dir, 'biz-repo')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  try {
    store.updateSettings({
      sessionEnabled: true,
      // 即使错误把父目录整个加进白名单，硬隔离也必须拦截 .assistant-workspace 与 .analysis-workspace
      workspacePaths: [dir, bizDir],
    })
    store.setBinding({ sessionId: 'sess-chat-main', title: '小助理', cwd: assistantDir, dedicated: true }, 0)
    store.setMeta(ANALYSIS_SESSION_META_KEY, {
      sessionId: 'sess-analysis-fixed',
      title: DEFAULT_ANALYSIS_SESSION_TITLE,
      cwd: analysisDir,
      provider: 'antigravity-bridge',
      model: 'antigravity@s:agent_123456',
    })

    const capture = createCapture({
      ctx: {},
      store,
      defaultAssistantWorkspace: assistantDir,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
    })

    // ownedSessionIds 同时包含日常小助理会话与固定分析会话
    const owned = capture.ownedSessionIds()
    assert.equal(owned.has('sess-chat-main'), true)
    assert.equal(owned.has('sess-analysis-fixed'), true)

    // 即使 cwd 伪装成业务目录，按 sessionId 仍硬拒绝
    assert.deepEqual(
      capture.isSessionEligibleForCapture({ id: 'sess-analysis-fixed', cwd: bizDir }),
      { ok: false, reason: 'analysis_session' },
    )
    // 即使换了 sessionId，只要落在 .analysis-workspace 目录或子目录，仍硬拒绝
    assert.deepEqual(
      capture.isSessionEligibleForCapture({ id: 'sess-other', cwd: analysisDir }),
      { ok: false, reason: 'analysis_workspace' },
    )
    assert.deepEqual(
      capture.isSessionEligibleForCapture({ id: 'sess-other-sub', cwd: join(analysisDir, 'sub') }),
      { ok: false, reason: 'analysis_workspace' },
    )
    // 正常业务会话照常允许
    assert.deepEqual(
      capture.isSessionEligibleForCapture({ id: 'sess-biz', cwd: bizDir }),
      { ok: true, reason: 'allowed' },
    )

    // workbench-tools 与 core.sessionAllowed 硬隔离验证
    const registered = []
    const host = createMockDshHost()
    host.sessions.set('sess-analysis-fixed', {
      id: 'sess-analysis-fixed',
      header: { id: 'sess-analysis-fixed', cwd: analysisDir, createdAt: Date.now() },
      events: [],
    })
    host.sessions.set('sess-biz', {
      id: 'sess-biz',
      header: { id: 'sess-biz', cwd: bizDir, createdAt: Date.now() },
      events: [],
    })
    const toolRegistry = {
      register(def, opts) {
        registered.push({ def, opts })
        return () => {}
      },
    }
    const core = createWorkbenchCore({
      ctx: { ...host.ctx, tools: toolRegistry, get: (n) => (n === 'tools' ? toolRegistry : host.ctx.get(n)) },
      store,
      defaultAssistantWorkspace: assistantDir,
      analysisWorkspaceDir: analysisDir,
      rsi: false,
      orchestrator: false,
      logger: silentLogger,
    })
    const disposeTools = registerWorkbenchTools(
      { tools: toolRegistry, get: (n) => (n === 'tools' ? toolRegistry : null) },
      core,
    )
    try {
      assert.equal(core.isAnalysisSession('sess-analysis-fixed'), true)
      assert.equal(core.sessionAllowed('sess-analysis-fixed'), false)
      assert.equal(core.sessionAllowed('sess-chat-main'), true)

      for (const entry of registered) {
        assert.equal(
          entry.opts.when({ agent: { id: 'sess-analysis-fixed' } }),
          false,
          `工具 ${entry.def.name} 不得向固定分析会话开放`,
        )
        await assert.rejects(
          () => entry.def.execute({}, { agent: { id: 'sess-analysis-fixed' } }),
          (err) => err.code === 'SESSION_SCOPE' || err.code === 'WORKER_SCOPE',
        )
      }

      // sessions() 列表隐藏固定分析会话，且 bind() 禁止把固定分析会话绑定成日常聊天
      const listed = await core.sessions()
      assert.equal(listed.some((s) => s.id === 'sess-analysis-fixed'), false)
      assert.equal(listed.some((s) => s.id === 'sess-biz'), true)
      await assert.rejects(
        () => core.binding({ sessionId: 'sess-analysis-fixed' }),
        (err) => err.code === 'SESSION_SCOPE',
      )
    } finally {
      disposeTools()
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('诊断增强、熔断水位重置与 0-token 短路积压任务无损恢复（含 updateSettings 与 RSI 错误透出）', async () => {
  const dir = makeTmpDir()
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let fakeNow = new Date('2026-11-25T16:00:00+08:00').getTime()
  const host = createMockDshHost({
    onPrompt: ({ appendEvent, text }) => {
      appendEvent('turn/start', { turn: 1 })
      const isRsi = text.includes('role=rsi_review')
      const reply = isRsi
        ? JSON.stringify({ summary: '今日复盘已通过固定分析会话完成归因。', chatFrictionCount: 0, proposals: [] })
        : JSON.stringify({ episodeSummary: '恢复消化成功', nothingNew: true, workUnits: [] })
      appendEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
        usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
      })
      appendEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })

  try {
    const bridgeCfg = {
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_58339e2871da~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
    }
    store.updateSettings(bridgeCfg)

    // 模拟生产库现场：2 个已结算经历，1 个因 0-token 短路永久 failed，1 个因熔断挂起 queued，外加 1 个真实业务永久失败不应误回收
    store.appendEpisodicEvents({
      source: { id: 'session:s-prod-1', kind: 'session', title: '生产会话1', version: 1, occurredAt: '2026-11-24T01:00:00Z' },
      events: [{
        eventId: 'ev:prod:1',
        sourceSeq: 1,
        eventType: 'user/message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-11-24T01:00:00Z',
        content: '我们需要把工作台每日复盘接入固定分析会话通道并完成积压任务恢复验证。',
      }],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:s-prod-2', kind: 'session', title: '生产会话2', version: 1, occurredAt: '2026-11-24T02:00:00Z' },
      events: [{
        eventId: 'ev:prod:2',
        sourceSeq: 1,
        eventType: 'user/message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-11-24T02:00:00Z',
        content: '排查后台记忆消化停摆与熔断器重置后立即重触的问题，确认不丢数据。',
      }],
    })
    const ep1 = store.createEpisode({
      sourceId: 'session:s-prod-1', fromSeq: 1, toSeq: 1, episodeKind: 'work_session',
      eventIds: ['ev:prod:1'], enqueueDigest: true,
    }).episode
    const ep2 = store.createEpisode({
      sourceId: 'session:s-prod-2', fromSeq: 1, toSeq: 1, episodeKind: 'work_session',
      eventIds: ['ev:prod:2'], enqueueDigest: true,
    }).episode

    // 写入历史上 3 条 0-token bridge 空转账本（足以在 consecutiveZeroDeltaLimit=2 时触发熔断）
    for (let i = 0; i < 3; i += 1) {
      store.recordUsageLedger({
        id: `call:ghost-${i}`,
        ts: fakeNow - 60_000 + i * 1000,
        day: '2026-11-25',
        pool: 'background',
        triggerKind: 'session_settled',
        role: 'episode_digest',
        sourceId: 'session:s-prod-1',
        episodeId: ep1.episodeId,
        provider: 'antigravity-bridge',
        model: bridgeCfg.model,
        reasoningEffort: 'xhigh',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 3,
        status: 'ok',
        usefulDeltaCount: 0,
      })
    }

    // 把 ep1 任务标成历史永久 failed (plan_validation_failed)，把 ep2 标成熔断挂起 queued
    const t1 = store.claimNextTask('old-worker', { types: ['episode_digest'] })
    store.failTask(t1.task_id, {
      code: 'plan_validation_failed',
      message: 'BatchPlan 修复后仍解析失败: 模型输出不是合法 JSON',
      permanent: true,
      maxAttempts: 3,
    })
    const t2 = store.claimNextTask('old-worker', { types: ['episode_digest'] })
    store.failTask(t2.task_id, {
      code: 'circuit_breaker_open',
      message: '后台异常熔断已触发: 后台连续 25 次调用零有效产出，疑似空转',
      permanent: false,
      maxAttempts: 99,
      backoffMs: 600_000,
    })
    // 额外放一条真实永久损坏任务（episode_missing），确保精准回收不动它
    const tBad = store.enqueueTask({ type: 'episode_digest', episodeId: 'ep:nonexistent' })
    const claimedBad = store.db.prepare('SELECT task_id FROM mem_tasks WHERE task_id = ?').get(tBad.task_id)
    store.failTask(claimedBad.task_id, { code: 'episode_missing', message: 'Episode 不存在', permanent: true })

    const telemetry = createTelemetry({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
      now: () => fakeNow,
      circuitBreaker: { consecutiveZeroDeltaLimit: 2, rollingWindowMs: 30 * 60_000 },
    })
    const digester = createEpisodeDigester({ store, telemetry, logger: silentLogger })
    const synthesis = createSynthesis({ store, telemetry, logger: silentLogger })
    const rsi = createRsiEngine({ ctx: host.ctx, store, telemetry, logger: silentLogger, now: () => fakeNow })
    const core = createWorkbenchCore({
      ctx: host.ctx,
      store,
      telemetry,
      digester,
      synthesis,
      rsi,
      analysisWorkspaceDir: analysisDir,
      orchestrator: false,
      logger: silentLogger,
      now: () => fakeNow,
    })

    // 未重置前，老的 3 条零产出账本会立刻触发后台熔断
    await assert.rejects(
      () => telemetry.callRole({ role: 'episode_digest', pool: 'background', system: 's', prompt: 'p', settings: bridgeCfg }),
      (err) => err.code === 'circuit_breaker_open',
    )

    // 即使在完全冻结时钟（fakeNow 不推进）下重置熔断并恢复积压，也不应被旧账本立刻重触！
    const recovered = await core.recoverBackgroundAnalysis({ rerunTodayRsi: false })
    assert.equal(recovered.breaker.tripped, false)
    assert.equal(recovered.recovery.requeuedFailed, 1, '精准回收 0-token 短路失败的 ep1')
    assert.equal(recovered.recovery.unpausedQueued, 1, '立即解除熔断退避挂起的 ep2')
    assert.equal(store.db.prepare('SELECT status FROM mem_tasks WHERE task_id = ?').get(tBad.task_id).status, 'failed', '真实 episode_missing 永久失败不受误伤')

    await digester.whenIdle()
    assert.equal(store.getEpisode(ep1.episodeId).status, 'digested')
    assert.equal(store.getEpisode(ep2.episodeId).status, 'digested')

    // updateSettings 切换模型时自动同步固定分析会话模型并重置熔断
    await core.updateSettings({ reasoningEffort: 'high' })
    assert.equal(host.modelSelections.at(-1).reasoningEffort, 'high')

    // RSI 复盘走固定分析会话通道正常产出，不再报「模型输出不是合法 JSON」
    store.appendInteraction({ kind: 'brief_shown', targetType: 'matter', targetId: 'mat:demo' })
    const rsiRes = await core.rsiRunDaily({ force: true })
    assert.equal(rsiRes.skipped, false)
    assert.match(rsiRes.review.summary, /固定分析会话完成归因/u)

    // 单独验证：当发生通道不可用错误时，RSI 透出真实错误码与原因而非模糊「模型输出不是合法 JSON」
    const brokenTelemetry = createTelemetry({
      ctx: { get: () => null },
      store,
      logger: silentLogger,
      now: () => fakeNow,
    })
    const brokenRsi = createRsiEngine({ ctx: { get: () => null }, store, telemetry: brokenTelemetry, logger: silentLogger, now: () => fakeNow })
    const brokenRes = await brokenRsi.runDailyReview({ force: true, pool: 'user', triggerKind: 'test_diag' })
    assert.match(brokenRes.review.summary, /持久化分析会话服务未就绪/u)
    assert.equal(brokenRes.review.summary.includes('模型输出不是合法 JSON'), false)
    assert.equal(brokenRes.review.metrics.attributionError.code, 'analysis_session_unavailable')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('纯函数边界：extractAssistantTextOnly 严格剥离 reasoning，extractTurnOutputFromEvents 绝不串取旧轮输出', () => {
  const mixed = {
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'internal thought {"fake":true}' },
          { type: 'text', text: '{"real":true}' },
        ],
      },
    },
  }
  assert.equal(extractAssistantTextOnly(mixed), '{"real":true}')

  const events = [
    { seq: 0, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: 'old' }] } },
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '{"old":true}' }] } } },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { seq: 3, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-2' }, content: [{ type: 'text', text: 'new' }] } },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'only thinking' }] } } },
    { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]
  // 第 2 轮只有 reasoning 没有 text -> 必须返回空（绝不能回退取到第 1 轮的 {"old":true}！）
  const out = extractTurnOutputFromEvents(events, { requestId: 'req-2', baselineSeq: 2, turnEndSeq: 5 })
  assert.equal(out.found, false)
  assert.equal(out.text, '')

  assert.equal(
    detectChannelOutputIssue('Antigravity 模式的对话上下文由供给端维护；后续只转发新的用户输入。', { provider: 'antigravity-bridge' })?.code,
    'bridge_stateless_unsupported',
  )
  assert.equal(detectChannelOutputIssue('   ', { provider: 'antigravity-bridge' })?.code, 'empty_model_output')
})

test('端到端自愈与 HTTP 恢复端点：core.start() 自动恢复 0-token 积压，POST /telemetry/recover 支持一键恢复并补跑今日复盘，且桌面宠物忽略分析会话', async (t) => {
  const dir = makeTmpDir()
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  const host = createMockDshHost({
    onPrompt: ({ appendEvent, text }) => {
      appendEvent('turn/start', { turn: 1 })
      const isRsi = text.includes('role=rsi_review')
      const reply = isRsi
        ? JSON.stringify({ summary: '一键恢复后今日复盘正常产出。', chatFrictionCount: 0, proposals: [] })
        : JSON.stringify({ episodeSummary: '启动自愈消化完成', nothingNew: true, workUnits: [] })
      appendEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: reply }] },
        usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
      })
      appendEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })

  try {
    const bridgeCfg = {
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_58339e2871da~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
    }
    store.updateSettings(bridgeCfg)
    store.appendEpisodicEvents({
      source: { id: 'session:s-auto-1', kind: 'session', title: '自愈会话', version: 1, occurredAt: '2026-11-24T08:00:00Z' },
      events: [{
        eventId: 'ev:auto:1',
        sourceSeq: 1,
        eventType: 'user/message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-11-24T08:00:00Z',
        content: '重启工作台后自动把历史 0-token 短路失败的经历重新入队并完成消化。',
      }],
    })
    const ep = store.createEpisode({
      sourceId: 'session:s-auto-1', fromSeq: 1, toSeq: 1, episodeKind: 'work_session',
      eventIds: ['ev:auto:1'], enqueueDigest: true,
    }).episode
    store.recordUsageLedger({
      id: 'call:auto-ghost',
      ts: Date.now() - 10_000,
      day: '2026-11-25',
      pool: 'background',
      triggerKind: 'session_settled',
      role: 'episode_digest',
      sourceId: 'session:s-auto-1',
      episodeId: ep.episodeId,
      provider: 'antigravity-bridge',
      model: bridgeCfg.model,
      reasoningEffort: 'xhigh',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      latencyMs: 2,
      status: 'ok',
      usefulDeltaCount: 0,
    })
    const failedTask = store.claimNextTask('old', { types: ['episode_digest'] })
    store.failTask(failedTask.task_id, {
      code: 'plan_validation_failed',
      message: 'BatchPlan 修复后仍解析失败: 模型输出不是合法 JSON',
      permanent: true,
    })

    const telemetry = createTelemetry({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
      circuitBreaker: { consecutiveZeroDeltaLimit: 1 },
    })
    const digester = createEpisodeDigester({ store, telemetry, logger: silentLogger })
    const rsi = createRsiEngine({ ctx: host.ctx, store, telemetry, logger: silentLogger })
    const core = createWorkbenchCore({
      ctx: host.ctx,
      store,
      telemetry,
      digester,
      rsi,
      analysisWorkspaceDir: analysisDir,
      orchestrator: false,
      logger: silentLogger,
    })
    t.after(async () => { await core.stop() })

    // 1) core.start() 自动识别并无损恢复 0-token 短路失败任务、清熔断、拉起消化
    core.start()
    await digester.whenIdle()
    assert.equal(store.getEpisode(ep.episodeId).status, 'digested')

    // 2) HTTP POST /telemetry/recover 端到端验证（含 rerunTodayRsi）
    store.appendInteraction({ kind: 'brief_shown', targetType: 'matter', targetId: 'mat:http-1' })
    const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
    const server = createServer(handler)
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    t.after(async () => { await new Promise((done) => server.close(done)) })
    const base = `http://127.0.0.1:${server.address().port}${WORKBENCH_ENDPOINT}`

    const recResp = await fetch(`${base}/telemetry/recover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rerunTodayRsi: true }),
    })
    assert.equal(recResp.status, 200)
    const recJson = await recResp.json()
    assert.equal(recJson.breaker.tripped, false)
    assert.match(recJson.rsi.review.summary, /一键恢复后今日复盘正常产出/u)

    const telResp = await fetch(`${base}/telemetry`)
    assert.equal(telResp.status, 200)
    const telJson = await telResp.json()
    assert.equal(telJson.transportMode, 'analysis_session')
    assert.ok(telJson.analysisSession?.sessionId)

    // 3) 桌面宠物忽略分析会话事件（不干扰用户气泡）
    const pet = mountPet({
      ctx: host.ctx,
      eventCtx: host.ctx.root,
      settings: { get: () => ({ enabled: false }), watch: () => () => {} },
      logger: silentLogger,
      isIgnoredSession: (session) => {
        const sid = session?.header?.id ?? session?.id
        if (sid && core.isAnalysisSession(String(sid))) return true
        const cwd = String(session?.header?.cwd ?? session?.cwd ?? '')
        return basenameForDisplay(cwd) === HIDDEN_ANALYSIS_DIR_NAME
      },
    })
    t.after(() => { pet.stop() })
    assert.deepEqual(pet.roster(), [])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('固定分析会话自愈：遇到「已匹配座席当前离线或停用 / seat offline」自动重建会话并重新绑定当前在线模型', async () => {
  assert.equal(isUnrecoverableSessionError(new Error('已匹配座席当前离线或停用')), true)
  assert.equal(isUnrecoverableSessionError(new Error('路由失败：座席离线，请重新分配')), true)
  assert.equal(isUnrecoverableSessionError(new Error('mesh error: matched seat is offline')), true)
  assert.equal(isUnrecoverableSessionError({ code: 'SEAT_OFFLINE', message: 'offline' }), true)
  assert.equal(isUnrecoverableSessionError({ code: 'MESH_SEAT_DISABLED', message: 'disabled' }), true)
  assert.equal(isUnrecoverableSessionError(new Error('ordinary transient network timeout')), false)

  const dir = makeTmpDir('dsh-seat-heal-')
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let attempts = 0
  const host = createMockDshHost({
    onPrompt: ({ req, session, appendEvent }) => {
      attempts += 1
      session.running = true
      appendEvent('turn/start', { turn: attempts })
      if (attempts === 1) {
        session.running = false
        // 模拟真实线上故障：旧固定会话绑到离线座席
        appendEvent('turn/end', {
          turn: attempts,
          reason: {
            kind: 'error',
            error: { code: 'MESH_SEAT_OFFLINE', message: '已匹配座席当前离线或停用' },
          },
        })
        return
      }
      appendEvent('assistant/message', {
        turn: attempts,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: JSON.stringify({ healed: true, sessionId: req.sessionId }) }],
        },
        usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
      })
      session.running = false
      appendEvent('turn/end', { turn: attempts, reason: { kind: 'completed' } })
    },
  })

  const channel = createAnalysisSessionChannel({
    ctx: host.ctx,
    store,
    analysisWorkspaceDir: analysisDir,
    logger: silentLogger,
    turnTimeoutMs: 5_000,
    maxRecreateRetries: 1,
  })

  try {
    const res = await channel.generate({
      role: 'daily_todo_plan',
      provider: 'antigravity-bridge',
      model: 'gemini-3-flash',
      reasoningEffort: 'medium',
      system: '输出 JSON',
      prompt: '测试座席离线自愈',
    })
    const parsed = JSON.parse(res.text)
    assert.equal(parsed.healed, true)
    assert.equal(host.createCount, 2, '遇到座席离线应自动重建固定分析会话')
    assert.equal(attempts, 2)
    assert.equal(parsed.sessionId, 'session-analysis-2')
    assert.equal(channel.status().recreatedCount, 1)
    assert.equal(channel.status().sessionId, 'session-analysis-2')
    // 验证重建后的新会话已重新绑定当前在线模型
    assert.equal(
      host.modelSelections.some((m) => m.sessionId === 'session-analysis-2' && m.provider === 'antigravity-bridge' && m.model === 'gemini-3-flash'),
      true,
      '重建后的分析会话必须重新绑定当前在线模型',
    )
  } finally {
    channel.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('固定分析会话损坏自愈：遇到 SessionQueryError / SessionFormatError / stored log is corrupt / step/start does not match 自动清理并轮换新建会话', async () => {
  // 1. 精确模式与错误名/嵌套 cause 识别
  assert.equal(
    isUnrecoverableSessionError(new Error('SessionQueryError: stored log is corrupt: SessionFormatError: step/start does not match the open step')),
    true,
  )
  assert.equal(isUnrecoverableSessionError(Object.assign(new Error('bad log'), { name: 'SessionQueryError' })), true)
  assert.equal(isUnrecoverableSessionError(Object.assign(new Error('format fail'), { name: 'SessionFormatError' })), true)
  assert.equal(isUnrecoverableSessionError(new Error('stored log is corrupt')), true)
  assert.equal(isUnrecoverableSessionError(new Error('step/start does not match the open turn')), true)
  assert.equal(isUnrecoverableSessionError({ code: 'SESSION_FORMAT_ERROR', message: 'broken' }), true)
  assert.equal(isUnrecoverableSessionError({ message: 'wrapper', cause: { message: 'stored log is corrupt' } }), true)
  assert.equal(isUnrecoverableSessionError(new Error('temporary rate limit 429')), false)

  const dir = makeTmpDir('dsh-corrupt-heal-')
  const analysisDir = join(dir, '.analysis-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  // 预置一个模拟线上损坏的持久化分析会话
  const corruptId = 'session-040b5231-4a8f-4564-864b-0016337f84ba'
  const host = createMockDshHost({
    onPrompt: ({ req, session, appendEvent }) => {
      session.running = true
      appendEvent('turn/start', { turn: 1 })
      appendEvent('assistant/message', {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: JSON.stringify({ rotated: true, sessionId: req.sessionId }) }],
        },
        usage: { inputTokens: 42, outputTokens: 18, totalTokens: 60 },
      })
      session.running = false
      appendEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })

  // 注入损坏会话：listSessions 仍可见，但 resolveAgent / state / prompt 均抛出真实线上报错
  const corruptErr = Object.assign(
    new Error('SessionQueryError: stored log is corrupt: SessionFormatError: step/start does not match the open step'),
    { name: 'SessionQueryError' },
  )
  host.sessions.set(corruptId, {
    id: corruptId,
    header: { id: corruptId, cwd: analysisDir, createdAt: Date.now() - 3600_000, isSeeded: false },
    title: DEFAULT_ANALYSIS_SESSION_TITLE,
    events: [],
    running: false,
    model: null,
  })
  const origResolveAgent = host.ctx.sessionController.resolveAgent
  const origState = host.ctx.sessionController.state
  const origPrompt = host.ctx.sessionController.prompt
  host.ctx.sessionController.resolveAgent = async (sid) => {
    if (sid === corruptId) throw corruptErr
    return origResolveAgent(sid)
  }
  host.ctx.sessionController.state = async (req, signal) => {
    if (req?.sessionId === corruptId) throw corruptErr
    return origState(req, signal)
  }
  host.ctx.sessionController.prompt = async (req, signal) => {
    if (req?.sessionId === corruptId) throw corruptErr
    return origPrompt(req, signal)
  }

  store.setMeta(ANALYSIS_SESSION_META_KEY, {
    sessionId: corruptId,
    title: DEFAULT_ANALYSIS_SESSION_TITLE,
    cwd: analysisDir,
    provider: 'antigravity-bridge',
    model: 'gemini-3-flash',
    recreatedCount: 0,
  })

  const channel = createAnalysisSessionChannel({
    ctx: host.ctx,
    store,
    analysisWorkspaceDir: analysisDir,
    logger: silentLogger,
    turnTimeoutMs: 5_000,
    maxRecreateRetries: 1,
  })

  try {
    // 场景 A：generate() 命中损坏会话 -> 自动清理旧会话并轮换新建会话后重试成功
    const res = await channel.generate({
      role: 'daily_todo_refresh',
      provider: 'antigravity-bridge',
      model: 'gemini-3-flash',
      reasoningEffort: 'max',
      system: '输出 JSON',
      prompt: '每小时 Todo 汇总',
    })
    const parsed = JSON.parse(res.text)
    assert.equal(parsed.rotated, true)
    assert.notEqual(parsed.sessionId, corruptId)
    assert.equal(parsed.sessionId, 'session-analysis-1')
    assert.equal(channel.status().sessionId, 'session-analysis-1')
    assert.equal(channel.status().recreatedCount, 1)
    assert.equal(store.getMeta(ANALYSIS_SESSION_META_KEY).retiredSessionId, corruptId)

    // 场景 B：syncModelSelection() 遇到损坏会话时优雅清理而不是抛错阻断设置保存
    store.setMeta(ANALYSIS_SESSION_META_KEY, {
      sessionId: corruptId,
      title: DEFAULT_ANALYSIS_SESSION_TITLE,
      cwd: analysisDir,
      provider: 'antigravity-bridge',
      model: 'gemini-3-flash',
      recreatedCount: 1,
    })
    const syncRes = await channel.syncModelSelection({
      provider: 'antigravity-bridge',
      model: 'gemini-3-pro',
      reasoningEffort: 'max',
    })
    assert.equal(syncRes.synced, false)
    assert.equal(syncRes.skipped, 'session_corrupt_cleared')
    assert.equal(store.getMeta(ANALYSIS_SESSION_META_KEY).sessionId, null)
  } finally {
    channel.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('外部前置钩子拦截识别：提取真实 source.provider/model，记为 status=error(external_hook_blocked) 且跳过无效 retryOf，不误杀合法 JSON', async () => {
  // 1) 纯函数：source 提取与各种拦截/合法边界
  const hookEvent = {
    seq: 14,
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        content: [{ type: 'text', text: '不行，这是严令禁止的' }],
      },
    },
  }
  assert.deepEqual(extractAssistantSource(hookEvent), {
    provider: 'deepseek',
    model: 'deepseek-chat',
    kind: 'model',
  })

  const extracted = extractTurnOutputFromEvents([
    { seq: 10, type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-hook' }, content: [{ type: 'text', text: 'p' }] } },
    hookEvent,
    { seq: 15, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ], { requestId: 'req-hook', baselineSeq: 9, turnEndSeq: 15 })
  assert.equal(extracted.found, true)
  assert.equal(extracted.actualProvider, 'deepseek')
  assert.equal(extracted.actualModel, 'deepseek-chat')

  // 显式已知拒答短句（即使未透出 actualProvider）
  const issueDirect = detectChannelOutputIssue('不行，这是严令禁止的', { provider: 'antigravity-bridge' })
  assert.equal(issueDirect?.code, 'external_hook_blocked')

  // provider 不一致 + 非 JSON 0-token/短拒答（即便文案变化也能捕获）
  const issueMismatch = detectChannelOutputIssue('请求已被安全策略拦截，不允许继续。', {
    provider: 'antigravity-bridge',
    model: 'gemini-4-neon',
    actualProvider: 'deepseek',
    actualModel: 'deepseek-chat',
    usage: null,
  })
  assert.equal(issueMismatch?.code, 'external_hook_blocked')
  assert.equal(issueMismatch?.actualProvider, 'deepseek')

  // 合法 JSON 讨论「严令禁止」或「切席截断」时绝不能误杀！
  const validJsonAboutHook = JSON.stringify({
    nothingNew: false,
    episodeSummary: '排查了外部钩子返回「不行，这是严令禁止的」及切席上下文截断的问题。',
    domains: [],
    matters: [],
    claims: [],
  })
  assert.equal(
    detectChannelOutputIssue(validJsonAboutHook, {
      provider: 'antigravity-bridge',
      actualProvider: 'deepseek',
      usage: null,
    }),
    null,
    '合法 JSON 分析输出绝不可被误判为外部拦截或截断',
  )

  // 2) 端到端：channel -> telemetry -> episode_digest，拦截记为 status='error' 且跳过 retryOf
  const dir = makeTmpDir('dsh-ext-hook-')
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let promptCount = 0
  const host = createMockDshHost({
    onPrompt: ({ session, appendEvent }) => {
      promptCount += 1
      session.running = true
      appendEvent('turn/start', { turn: promptCount })
      // 模拟 dsh-purge/net-scope 在 pre-step 伪造 provider=deepseek/model=deepseek-chat 1ms 短拒答并正常 completed
      appendEvent('assistant/message', {
        turn: promptCount,
        step: 1,
        message: {
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: '不行，这是严令禁止的' }],
        },
      })
      session.running = false
      appendEvent('turn/end', { turn: promptCount, reason: { kind: 'completed' } })
    },
  })

  try {
    const bridgeCfg = {
      provider: 'antigravity-bridge',
      model: 'antigravity@s-1:agent_58339e2871da~v1:antigravity%2Fgemini-4-neon',
      reasoningEffort: 'xhigh',
    }
    store.updateSettings(bridgeCfg)
    store.appendEpisodicEvents({
      source: { id: 'session:s-hook-1', kind: 'session', title: '风控拦截测试', version: 1, occurredAt: '2026-12-09T01:00:00Z' },
      events: [{
        eventId: 'ev:hook:1',
        sourceSeq: 1,
        eventType: 'user/message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-12-09T01:00:00Z',
        content: '检查线上安全策略与后台记忆消化稳定性验证任务。',
      }],
    })
    const ep = store.createEpisode({
      sourceId: 'session:s-hook-1',
      fromSeq: 1,
      toSeq: 1,
      episodeKind: 'work_session',
      eventIds: ['ev:hook:1'],
      enqueueDigest: true,
    }).episode

    const telemetry = createTelemetry({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
      circuitBreaker: { consecutiveZeroDeltaLimit: 10 },
    })
    const digester = createEpisodeDigester({ store, telemetry, logger: silentLogger })

    const drainRes = await digester.drainQueue({ maxTasks: 1, pool: 'background' })
    assert.equal(drainRes.processed, 1)
    assert.equal(drainRes.results[0].ok, false)
    assert.equal(drainRes.results[0].code, 'external_hook_blocked')
    assert.equal(promptCount, 1, '命中 external_hook_blocked 必须跳过 retryOf，单任务只发 1 次调用')

    const rows = store.listUsageLedger(10)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'error', '外部拦截绝不可记为 ok')
    assert.equal(rows[0].error_code, 'external_hook_blocked')
    assert.equal(rows[0].retry_of, null)
    assert.equal(ep.episodeId, rows[0].episode_id)
    // 失败轮次也计入固定会话 turnCount，防止长期拦截静默滚大单会话
    assert.equal(store.getMeta(ANALYSIS_SESSION_META_KEY).turnCount, 1)
    telemetry.dispose()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('桥接切席历史上下文截断识别与自愈轮换：命中 analysis_context_truncated 自动新建干净会话重试 1 次，持续失败受上限约束', async () => {
  const realTruncSamples = [
    '无法完成本次分析：切席交接上下文过长导致输入尾部被截断（`<truncated 212635 bytes>`），当前轮次的实际指令与 `<analysis_input>` 经历原文完全缺失。',
    '输入在座席切换附带的历史交接上下文中被截断（末尾缺失 213029 字节），当前轮次的实际任务指令与 `<analysis_input>` 原文未能送达。',
    '本轮输入因附带座席切换历史上下文而被截断（末尾被截断 200901 字节），当前待分析轮次的 `<analysis_input>` 正文完全不可见。',
  ]
  for (const sample of realTruncSamples) {
    const issue = detectChannelOutputIssue(sample, {
      provider: 'antigravity-bridge',
      actualProvider: 'antigravity-bridge',
    })
    assert.equal(issue?.code, 'analysis_context_truncated', `应识别切席截断样本: ${sample.slice(0, 32)}`)
    assert.equal(issue?.recreateSession, true)
  }
  assert.equal(isUnrecoverableSessionError({ code: 'analysis_context_truncated' }), true)

  const dir = makeTmpDir('dsh-trunc-heal-')
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let mode = 'heal_once'
  let attempts = 0
  const host = createMockDshHost({
    onPrompt: ({ req, session, appendEvent }) => {
      attempts += 1
      session.running = true
      appendEvent('turn/start', { turn: attempts })
      const shouldTruncate = (mode === 'heal_once' && attempts === 1) || mode === 'always_truncate'
      const text = shouldTruncate
        ? '本轮输入因附带座席切换历史上下文而被截断（末尾被截断 200901 字节），当前待分析轮次的 `<analysis_input>` 正文完全不可见。'
        : JSON.stringify({ healed: true, sessionId: req.sessionId })
      appendEvent('assistant/message', {
        turn: attempts,
        step: 1,
        message: {
          role: 'assistant',
          source: { kind: 'model', provider: 'antigravity-bridge', model: 'antigravity@s-1' },
          content: [{ type: 'text', text }],
        },
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      })
      session.running = false
      appendEvent('turn/end', { turn: attempts, reason: { kind: 'completed' } })
    },
  })

  const channel = createAnalysisSessionChannel({
    ctx: host.ctx,
    store,
    analysisWorkspaceDir: analysisDir,
    logger: silentLogger,
    maxRecreateRetries: 1,
  })

  try {
    // 1) 首轮命中切席截断 -> 自动清理旧会话、新建干净会话并重试 1 次成功
    const r1 = await channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      system: '输出 JSON',
      prompt: '需要自愈的经历',
    })
    assert.equal(JSON.parse(r1.text).healed, true)
    assert.equal(r1.sessionId, 'session-analysis-2')
    assert.equal(attempts, 2)
    assert.equal(host.createCount, 2)
    assert.equal(channel.status().recreatedCount, 1)
    assert.equal(channel.status().turnCount, 1)
    assert.equal(channel.status().lastRotationReason, 'analysis_context_truncated')
    assert.equal(store.getMeta(ANALYSIS_SESSION_META_KEY).retiredSessionId, 'session-analysis-1')

    // 2) 若重建后依然截断，最多重试 1 次即停并透出 analysis_context_truncated（绝不死循环）
    mode = 'always_truncate'
    await assert.rejects(
      () => channel.generate({
        role: 'episode_digest',
        provider: 'antigravity-bridge',
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
        system: '输出 JSON',
        prompt: '持续截断',
      }),
      (err) => err.code === 'analysis_context_truncated',
    )
    assert.equal(host.createCount, 3, '仅允许 1 次轮换重试（session-analysis-2 -> session-analysis-3）')
  } finally {
    channel.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('固定分析会话防膨胀自动轮换：达到 turnCount 或 cursor 阈值自动新建干净会话并重置计数', async () => {
  assert.equal(DEFAULT_MAX_SESSION_TURNS, 24)
  assert.equal(DEFAULT_MAX_SESSION_CURSOR, 200)

  const dir = makeTmpDir('dsh-rotate-')
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let turnSeq = 0
  const host = createMockDshHost({
    onPrompt: ({ req, session, appendEvent }) => {
      turnSeq += 1
      session.running = true
      appendEvent('turn/start', { turn: turnSeq })
      appendEvent('assistant/message', {
        turn: turnSeq,
        step: 1,
        message: {
          role: 'assistant',
          source: { kind: 'model', provider: 'antigravity-bridge', model: 'antigravity@s-1' },
          content: [{ type: 'text', text: JSON.stringify({ turn: turnSeq, sid: req.sessionId }) }],
        },
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      })
      session.running = false
      appendEvent('turn/end', { turn: turnSeq, reason: { kind: 'completed' } })
    },
  })

  const channel = createAnalysisSessionChannel({
    ctx: host.ctx,
    store,
    analysisWorkspaceDir: analysisDir,
    logger: silentLogger,
    maxTurnsPerSession: 3,
    maxCursorPerSession: 50,
  })

  try {
    // 1) 轮次阈值触发轮换：第 1~3 轮复用 session-analysis-1，第 4 轮自动轮换到 session-analysis-2
    const ids = []
    for (let i = 0; i < 4; i += 1) {
      const res = await channel.generate({
        role: 'episode_digest',
        provider: 'antigravity-bridge',
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
        system: '输出 JSON',
        prompt: `turn-${i + 1}`,
      })
      ids.push(res.sessionId)
    }
    assert.deepEqual(ids, ['session-analysis-1', 'session-analysis-1', 'session-analysis-1', 'session-analysis-2'])
    assert.equal(channel.status().turnCount, 1)
    assert.equal(channel.status().recreatedCount, 1)
    assert.equal(channel.status().lastRotationReason, 'turn_limit')
    assert.equal(host.globalDefaultUpdates.length, 0, '轮换重绑模型仍走 agent.model.select，绝不污染全局默认模型')

    // 2) cursor 阈值触发轮换：模拟升级前已膨胀到 120+ 事件但 meta 尚无 turnCount 的老会话
    const bloatedSession = host.sessions.get('session-analysis-2')
    for (let k = 0; k < 60; k += 1) {
      bloatedSession.events.push({ type: 'noop', seq: bloatedSession.events.length, time: Date.now(), data: {} })
    }
    // 模拟旧版 meta：没有 turnCount 与 lastCursor，强制通过 live baseline.cursor 探测触发轮换
    store.setMeta(ANALYSIS_SESSION_META_KEY, {
      sessionId: 'session-analysis-2',
      title: DEFAULT_ANALYSIS_SESSION_TITLE,
      cwd: analysisDir,
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      recreatedCount: 1,
    })
    const afterCursorRotate = await channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      system: '输出 JSON',
      prompt: 'cursor-overflow-turn',
    })
    assert.equal(afterCursorRotate.sessionId, 'session-analysis-3', '实测 cursor >= maxCursorPerSession 时应在投递前主动轮换新建干净会话')
    assert.equal(channel.status().turnCount, 1)
    assert.equal(channel.status().recreatedCount, 2)
    assert.equal(channel.status().lastRotationReason, 'cursor_limit')
  } finally {
    channel.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('熔断口径修正：连续 30 次合法 nothingNew: true 免误熔断且不虚增 usefulDeltas；连续外部拦截/校验失败精准熔断并透出真实错误码', async () => {
  const dir = makeTmpDir('dsh-breaker-accuracy-')
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  let fakeNow = new Date('2026-12-09T10:00:00+08:00').getTime()
  let replyMode = 'nothing_new'
  const host = createMockDshHost({
    onPrompt: ({ session, appendEvent }) => {
      session.running = true
      appendEvent('turn/start', { turn: 1 })
      if (replyMode === 'nothing_new') {
        appendEvent('assistant/message', {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            source: { kind: 'model', provider: 'antigravity-bridge', model: 'antigravity@s-1' },
            content: [{ type: 'text', text: JSON.stringify({ nothingNew: true, episodeKind: 'routine_chat', episodeSummary: '日常安静片段，无新增事项。', workUnits: [] }) }],
          },
          usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
        })
      } else if (replyMode === 'external_hook') {
        appendEvent('assistant/message', {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [{ type: 'text', text: '不行，这是严令禁止的' }],
          },
        })
      } else if (replyMode === 'bad_json') {
        appendEvent('assistant/message', {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            source: { kind: 'model', provider: 'antigravity-bridge', model: 'antigravity@s-1' },
            content: [{ type: 'text', text: '这是一段既非 JSON 也非拦截的普通乱码文本。' }],
          },
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        })
      }
      session.running = false
      appendEvent('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })

  try {
    const bridgeCfg = {
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    }
    store.updateSettings(bridgeCfg)

    const telemetry = createTelemetry({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
      now: () => fakeNow,
      circuitBreaker: { consecutiveZeroDeltaLimit: 3, rollingWindowMs: 30 * 60_000, rollingBackgroundTokenGuard: 3_000_000 },
    })
    const digester = createEpisodeDigester({ store, telemetry, logger: silentLogger })

    // 1) 连续 30 段普通日常录音合法返回 nothingNew: true -> 绝不误触发熔断，且 usefulDeltas 保持 0 不虚增
    for (let i = 1; i <= 30; i += 1) {
      fakeNow += 1000
      const sid = `recording:quiet-${i}`
      store.appendEpisodicEvents({
        source: { id: sid, kind: 'recording', title: `安静段-${i}`, version: 1, occurredAt: new Date(fakeNow).toISOString() },
        events: [{
          eventId: `ev:quiet:${i}`,
          sourceSeq: 1,
          eventType: 'transcript',
          role: 'participant',
          authority: 'meeting_participant',
          occurredAt: new Date(fakeNow).toISOString(),
          content: `这是一段第 ${i} 次日常环境音与零散寒暄，没有新的工作事项决策或进展变更。`,
        }],
      })
      store.createEpisode({
        sourceId: sid,
        fromSeq: 1,
        toSeq: 1,
        episodeKind: 'meeting',
        eventIds: [`ev:quiet:${i}`],
        enqueueDigest: true,
      })
    }

    const quietDrain = await digester.drainQueue({ maxTasks: 35, pool: 'background' })
    assert.equal(quietDrain.processed, 30)
    assert.equal(quietDrain.results.every((r) => r.ok === true), true, '连续 30 次合法 nothingNew 应全部正常消化，绝不触发熔断')

    const daySummary = store.summarizeUsageLedger('2026-12-09')
    assert.equal(daySummary.calls, 30)
    assert.equal(daySummary.okCalls, 30)
    assert.equal(daySummary.usefulDeltas, 0, '合法 nothingNew 绝不能虚增 usefulDeltas 报表口径')
    assert.equal(daySummary.validNoopCalls, 30)
    assert.equal(telemetry.status(bridgeCfg).circuitBreaker.tripped, false)
    assert.equal(store.recentBackgroundUsage(fakeNow - 600_000, 25).consecutiveZeroDelta, 0)

    // 2) 连续 3 次命中 external_hook_blocked -> 第 4 次准确熔断并透出真实错误码与原因（而非笼统“疑似空转”）
    replyMode = 'external_hook'
    for (let i = 1; i <= 4; i += 1) {
      fakeNow += 1000
      const sid = `session:blocked-${i}`
      store.appendEpisodicEvents({
        source: { id: sid, kind: 'session', title: `被拦截会话-${i}`, version: 1, occurredAt: new Date(fakeNow).toISOString() },
        events: [{
          eventId: `ev:blocked:${i}`,
          sourceSeq: 1,
          eventType: 'user/message',
          role: 'user',
          authority: 'user_direct',
          occurredAt: new Date(fakeNow).toISOString(),
          content: `第 ${i} 条触发外部前置钩子拦截测试的工作会话正文。`,
        }],
      })
      store.createEpisode({
        sourceId: sid,
        fromSeq: 1,
        toSeq: 1,
        episodeKind: 'work_session',
        eventIds: [`ev:blocked:${i}`],
        enqueueDigest: true,
      })
    }

    const blockedDrain = await digester.drainQueue({ maxTasks: 10, pool: 'background' })
    assert.equal(blockedDrain.results.slice(0, 3).every((r) => r.code === 'external_hook_blocked'), true)
    assert.equal(blockedDrain.results[3].code, 'circuit_breaker_open')
    assert.equal(blockedDrain.results[3].paused, true)

    const breaker = telemetry.status(bridgeCfg).circuitBreaker
    assert.equal(breaker.tripped, true)
    assert.equal(breaker.errorCode, 'external_hook_blocked')
    assert.match(breaker.reason, /external_hook_blocked/u)
    assert.match(breaker.reason, /外部前置钩子/u)
    assert.equal(breaker.reason.includes('疑似空转'), false, '明确错误导致的熔断不得笼统提示疑似空转')

    // 用户主动池仍不受后台熔断影响
    replyMode = 'nothing_new'
    const userCall = await telemetry.callRole({
      role: 'matter_interpretation',
      pool: 'user',
      triggerKind: 'user_demand',
      system: 's',
      prompt: 'p',
      settings: bridgeCfg,
    })
    assert.ok(userCall.callId)

    // 3) 连续解析/校验失败同样正确触发熔断并透出真实错误码
    telemetry.resetCircuitBreaker({ reason: 'test_next_case' })
    replyMode = 'bad_json'
    for (let i = 1; i <= 3; i += 1) {
      fakeNow += 1000
      const sid = `session:badjson-${i}`
      store.appendEpisodicEvents({
        source: { id: sid, kind: 'session', title: `乱码会话-${i}`, version: 1, occurredAt: new Date(fakeNow).toISOString() },
        events: [{
          eventId: `ev:badjson:${i}`,
          sourceSeq: 1,
          eventType: 'user/message',
          role: 'user',
          authority: 'user_direct',
          occurredAt: new Date(fakeNow).toISOString(),
          content: `第 ${i} 条模型输出非 JSON 乱码校验失败测试正文。`,
        }],
      })
      store.createEpisode({
        sourceId: sid,
        fromSeq: 1,
        toSeq: 1,
        episodeKind: 'work_session',
        eventIds: [`ev:badjson:${i}`],
        enqueueDigest: true,
      })
    }
    const badJsonDrain = await digester.drainQueue({ maxTasks: 5, pool: 'background' })
    assert.equal(badJsonDrain.results.some((r) => r.code === 'circuit_breaker_open'), true)
    const badBreaker = telemetry.status(bridgeCfg).circuitBreaker
    assert.equal(badBreaker.tripped, true)
    assert.ok(['invalid_json', 'plan_validation_failed'].includes(badBreaker.errorCode))
    assert.match(formatCircuitBreakerReason({ consecutiveZeroDelta: 25, dominantErrorCode: null }), /疑似空转/u)
    telemetry.dispose()
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Schema v12 -> v13 无损迁移：平滑补齐 llm_usage_ledger.outcome 列且兼容旧账本行', () => {
  const dir = makeTmpDir('dsh-migrate-v13-')
  const dbPath = join(dir, 'workbench.sqlite')
  try {
    // 1) 构造真实 Schema v12 数据库（llm_usage_ledger 不含 outcome 列，且已有历史账本行）
    const init = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    init.putSource({ id: 'session:v12-keep', kind: 'session', title: '旧库会话', status: 'ready' })
    init.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE llm_usage_ledger;
      CREATE TABLE llm_usage_ledger (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        day TEXT NOT NULL,
        pool TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        role TEXT NOT NULL,
        source_id TEXT,
        episode_id TEXT,
        matter_ids_json TEXT NOT NULL DEFAULT '[]',
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cache_observed INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error_code TEXT,
        retry_of TEXT,
        useful_delta_count INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO llm_usage_ledger(
        id, ts, day, pool, trigger_kind, role, provider, model, status, useful_delta_count
      ) VALUES (
        'call:v12-legacy', 1796724000000, '2026-12-08', 'background', 'session_settled', 'episode_digest',
        'antigravity-bridge', 'gemini-4-neon', 'ok', 0
      );
      PRAGMA user_version = 12;
    `)
    raw.close()

    // 2) 以 v13 打开并验证无损备份、加列与兼容查询
    assert.equal(WORKBENCH_SCHEMA_VERSION, 14)
    const store = createMemoryStore({ filePath: dbPath, logger: silentLogger })
    try {
      assert.equal(existsSync(`${dbPath}.v12.bak`), true, '升级前应自动备份 v12 数据库')
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 14)
      const cols = new Set(store.db.prepare('PRAGMA table_info(llm_usage_ledger)').all().map((c) => c.name))
      assert.equal(cols.has('outcome'), true)
      assert.ok(store.getSource('session:v12-keep'), '历史业务数据不得丢失')

      const legacyRows = store.listUsageLedger(10)
      assert.equal(legacyRows.length, 1)
      assert.equal(legacyRows[0].id, 'call:v12-legacy')
      assert.equal(legacyRows[0].outcome, '')
      // 未标记的旧库 ok+0 行仍被视为异常零产出（向后兼容）
      assert.equal(store.recentBackgroundUsage(1796723000000, 10).consecutiveZeroDelta, 1)

      // 新增合法 nothingNew: true 行 -> 打断连续异常累计，且不虚增 usefulDeltas
      store.recordUsageLedger({
        id: 'call:v13-noop',
        ts: 1796724100000,
        day: '2026-12-08',
        pool: 'background',
        triggerKind: 'session_settled',
        role: 'episode_digest',
        provider: 'antigravity-bridge',
        model: 'gemini-4-neon',
        status: 'ok',
        usefulDeltaCount: 0,
        outcome: 'noop_valid',
      })
      assert.equal(store.recentBackgroundUsage(1796723000000, 10).consecutiveZeroDelta, 0)
      const summary = store.summarizeUsageLedger('2026-12-08')
      assert.equal(summary.calls, 2)
      assert.equal(summary.usefulDeltas, 0)
      assert.equal(summary.validNoopCalls, 1)
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('星河启智兼容：PROJECT_NOT_FOUND 判定为不可恢复错误，分析会话自动无损自愈 detached .agent/project.json 并重建重试', async () => {
  assert.equal(isUnrecoverableSessionError({ code: 'PROJECT_NOT_FOUND', message: '项目已不存在或已解除绑定，请刷新列表。' }), true)
  assert.equal(isUnrecoverableSessionError(new Error('项目已不存在或已解除绑定，请刷新列表。')), true)

  const dir = makeTmpDir('dsh-analysis-sciverse-')
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  try {
    // 预置失效的 detached project.json 在 .analysis-workspace 下
    const metaDir = join(analysisDir, '.agent')
    mkdirSync(metaDir, { recursive: true })
    const metaFile = join(metaDir, 'project.json')
    writeFileSync(metaFile, JSON.stringify({ version: 1, type: 'LOCAL', name: HIDDEN_ANALYSIS_DIR_NAME, detached: true }), 'utf8')

    let promptAttempts = 0
    let turnCounter = 0
    const host = createMockDshHost({
      onPrompt: ({ session, appendEvent }) => {
        turnCounter += 1
        session.running = true
        appendEvent('turn/start', { turn: turnCounter })
        appendEvent('assistant/message', {
          turn: turnCounter,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '{"ok":true}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        })
        session.running = false
        appendEvent('turn/end', { turn: turnCounter, reason: { kind: 'completed' } })
      },
    })
    // 拦截第一次 prompt，模拟星河启智在运行中途重新写入 detached 并抛出 PROJECT_NOT_FOUND
    const rawPrompt = host.ctx.sessionController.prompt.bind(host.ctx.sessionController)
    host.ctx.sessionController.prompt = async (req, signal) => {
      promptAttempts += 1
      if (promptAttempts === 1) {
        mkdirSync(metaDir, { recursive: true })
        writeFileSync(metaFile, JSON.stringify({ version: 1, type: 'LOCAL', name: HIDDEN_ANALYSIS_DIR_NAME, detached: true }), 'utf8')
        const err = new Error('项目已不存在或已解除绑定，请刷新列表。')
        err.code = 'PROJECT_NOT_FOUND'
        throw err
      }
      return rawPrompt(req, signal)
    }

    const channel = createAnalysisSessionChannel({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
    })

    const res = await channel.generate({
      role: 'episode_digest',
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      system: '输出 JSON',
      prompt: 'hello',
    })
    assert.equal(res.text, '{"ok":true}')
    assert.equal(promptAttempts, 2, '遇到 PROJECT_NOT_FOUND 应自愈并重建会话重试一次')
    assert.equal(existsSync(metaFile), false, 'detached project.json 应已无损备份移走')
    assert.equal(host.createCount, 2, '应在自愈后重建新分析会话')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('固定分析会话抗取消竞态：等待旧回合真正停稳、严格忽略旧回合延迟 turn/end(aborted)，并在失效队列积压时自动轮换', async () => {
  const dir = makeTmpDir('dsh-analysis-cancel-race-')
  const analysisDir = join(dir, HIDDEN_ANALYSIS_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  try {
    const host = createMockDshHost()
    const created = await host.ctx.sessionController.create({ cwd: analysisDir })
    const sid1 = created.sessionId
    store.setMeta(ANALYSIS_SESSION_META_KEY, {
      sessionId: sid1,
      title: DEFAULT_ANALYSIS_SESSION_TITLE,
      cwd: analysisDir,
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      modelBound: true,
      turnCount: 5,
      lastCursor: 56,
    })

    // 1) 复现真实 DSH 时序：上一轮（turn 6）仍在运行，cancel 异步耗时 40ms 才发出 turn/end(aborted) 并把 running 置 false；
    //    同时模拟 prompt 入队后仍有旧 turn 6 的延迟 interrupted/aborted 事件落到总线上，紧接着真实 DSH 按
    //    turn/start(turn=7) → user/message(rpcId) → assistant/message(turn=7) → turn/end(turn=7) 顺序完成。
    const sess1 = host.sessions.get(sid1)
    sess1.running = true
    let cancelCompletedAt = 0
    let promptSubmittedAt = 0

    host.ctx.sessionController.cancel = ({ sessionId }) => {
      host.cancelledSessions.push(sessionId)
      setTimeout(() => {
        const s = host.sessions.get(sessionId)
        if (s) {
          s.running = false
          cancelCompletedAt = Date.now()
          const seq = s.events.length
          const ev = { type: 'turn/end', seq, time: Date.now(), data: { turn: 6, reason: { kind: 'aborted', reason: { kind: 'user' } } } }
          s.events.push(ev)
          host.ctx.root.emit('session/event', { id: sessionId, header: s.header }, ev)
        }
      }, 40)
      return { accepted: true }
    }

    host.ctx.sessionController.prompt = async (req) => {
      promptSubmittedAt = Date.now()
      const s = host.sessions.get(req.sessionId)
      const text = req.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
      const emitEv = (type, data) => {
        const seq = s.events.length
        const ev = { type, seq, time: Date.now(), data }
        s.events.push(ev)
        host.ctx.root.emit('session/event', { id: req.sessionId, header: s.header }, ev)
      }
      queueMicrotask(() => {
        // 即使在 prompt 提交后仍有一条来自旧 turn 6 的延迟 aborted 事件，也绝不可误杀本轮！
        emitEv('assistant/message', {
          turn: 6,
          step: 1,
          interrupted: true,
          message: { role: 'assistant', content: [{ type: 'reasoning', text: 'stale turn 6' }] },
        })
        emitEv('turn/end', { turn: 6, reason: { kind: 'aborted', reason: { kind: 'user' } } })
        // 真实 DSH 顺序：先 turn/start(turn=7)，再 user/message(rpcId=req.requestId)，再回复与 turn/end(turn=7)
        emitEv('turn/start', { turn: 7 })
        emitEv('user/message', {
          role: 'user',
          source: { kind: 'user', rpcId: req.requestId },
          content: [{ type: 'text', text }],
        })
        emitEv('assistant/message', {
          turn: 7,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '{"situationSummary":"ok","recommendations":[]}' }] },
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        })
        emitEv('turn/end', { turn: 7, reason: { kind: 'completed' } })
      })
      return { accepted: true }
    }

    const channel = createAnalysisSessionChannel({
      ctx: host.ctx,
      store,
      analysisWorkspaceDir: analysisDir,
      logger: silentLogger,
    })

    const res1 = await channel.generate({
      role: 'daily_todo_plan',
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      system: '输出 JSON',
      prompt: '评估今日下一步',
    })
    assert.equal(res1.text, '{"situationSummary":"ok","recommendations":[]}')
    assert.ok(cancelCompletedAt > 0 && promptSubmittedAt >= cancelCompletedAt, '必须在旧回合取消真正空闲后再提交新 prompt')

    // 2) 若固定分析会话存在失效排队指令（state.queue 非空），应自动轮换新建干净会话并成功完成
    const rawState = host.ctx.sessionController.state.bind(host.ctx.sessionController)
    host.ctx.sessionController.state = async ({ sessionId }) => {
      const base = await rawState({ sessionId })
      if (sessionId === sid1) {
        return { ...base, queue: [{ id: 'orphan-queued-1' }] }
      }
      return base
    }
    const res2 = await channel.generate({
      role: 'daily_todo_plan',
      provider: 'antigravity-bridge',
      model: 'gemini-4-neon',
      system: '输出 JSON',
      prompt: '再次评估',
    })
    assert.equal(res2.text, '{"situationSummary":"ok","recommendations":[]}')
    assert.notEqual(res2.sessionId, sid1, '存在失效排队指令时应自动轮换新建干净分析会话')
    assert.equal(host.createCount, 2)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
