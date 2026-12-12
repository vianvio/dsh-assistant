import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createCapture } from '../src/workbench-capture.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

test('Phase 4: 专属「小助理」单会话持久复用、仅删除时自愈，且永久隔离出业务采集', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v3-dedicated-'))
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const liveSessions = new Map()
  let createCalls = 0

  const ctx = {
    sessionController: {
      async create({ cwd }) {
        createCalls += 1
        const sessionId = `sess-dedicated-${createCalls}`
        liveSessions.set(sessionId, { header: { id: sessionId, cwd, origin: 'user', createdAt: Date.now(), updatedAt: Date.now() } })
        return { sessionId }
      },
      async rename({ sessionId, title }) {
        const s = liveSessions.get(sessionId)
        if (s) s.title = title
      },
    },
    sessionQuery: {
      async listSessions() { return [...liveSessions.values()] },
    },
    get(name) { return this[name] },
  }

  const core = createWorkbenchCore({
    ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    logger: silentLogger,
  })
  const capture = createCapture({
    ctx,
    store,
    defaultAssistantWorkspace: assistantDir,
    logger: silentLogger,
  })

  try {
    // 1. 首次并发 ensure 只创建 1 个专属会话，且自动在隐藏目录维护 AGENTS.md 人格与规则文件
    const [r1, r2] = await Promise.all([core.ensureDedicatedSession(), core.ensureDedicatedSession()])
    assert.equal(createCalls, 1, '并发 ensureDedicatedSession 不应重复创建会话')
    assert.equal(r1.binding.sessionId, 'sess-dedicated-1')
    assert.equal(r2.binding.sessionId, 'sess-dedicated-1')
    assert.equal(r1.binding.title, '小助理')
    const agentsMd1 = readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8')
    assert.equal(agentsMd1.includes('私人总助'), true, 'AGENTS.md 应定义私人总助人格')
    assert.equal(agentsMd1.includes('dsh_assistant_handoff_session'), true, 'AGENTS.md 应要求代码任务走派发工具')
    assert.equal(agentsMd1.includes('绝不直接修改业务仓库代码'), true, 'AGENTS.md 应划清不碰业务代码边界')

    // 1b. 更新工作区白名单或写入全局设定后，AGENTS.md 应自动同步最新目录与规则
    await core.updateSettings({ workspacePaths: ['/tmp/biz-alpha'] })
    core.createMaterial({ operationId: 'op:global-rule', kind: 'directive', title: '汇报风格', body: '结论先行且不超过三点' })
    await new Promise((r) => setTimeout(r, 40))
    const agentsMd2 = readFileSync(join(assistantDir, 'AGENTS.md'), 'utf8')
    assert.equal(agentsMd2.includes('/tmp/biz-alpha'), true, 'AGENTS.md 应同步授权业务工作区路径')
    assert.equal(agentsMd2.includes('结论先行且不超过三点'), true, 'AGENTS.md 应同步最新全局设定')

    // 2. 再次打开/ensure 持久复用同一个会话
    const r3 = await core.ensureDedicatedSession()
    assert.equal(createCalls, 1, '再次调用必须持久复用原会话，不得新建')
    assert.equal(r3.created, false)
    assert.equal(r3.binding.sessionId, 'sess-dedicated-1')

    // 3. 采集门控必须永久拒绝该专属会话及其固定隐藏目录（防止未确认对话污染 L2）
    const header = liveSessions.get('sess-dedicated-1').header
    const gate = capture.isSessionEligibleForCapture(header, { ...store.settings(), workspacePaths: [assistantDir, dir] })
    assert.equal(gate.ok, false)
    assert.equal(gate.reason, 'bound_assistant_session')

    // 4. 仅当外部真的删除了该会话时才自动重建自愈
    liveSessions.delete('sess-dedicated-1')
    const r4 = await core.ensureDedicatedSession()
    assert.equal(createCalls, 2)
    assert.equal(r4.created, true)
    assert.equal(r4.repaired, true)
    assert.equal(r4.binding.sessionId, 'sess-dedicated-2')

    // 5. 历史非专属绑定（位于旧 profile 根目录且无 dedicated 标记）自动迁移到隐藏助理目录，确保加载 AGENTS.md
    liveSessions.set('sess-legacy-root', { header: { id: 'sess-legacy-root', cwd: dir, origin: 'user', createdAt: Date.now(), updatedAt: Date.now() } })
    store.setBinding({ sessionId: 'sess-legacy-root', title: '旧会话', cwd: dir }, r4.binding.revision)
    const r5 = await core.ensureDedicatedSession()
    assert.equal(createCalls, 3)
    assert.equal(r5.created, true)
    assert.equal(r5.binding.cwd, assistantDir)
    assert.equal(r5.binding.dedicated, true)

    // 6. 即使误标了 dedicated: true，只要 cwd 不在隐藏助理目录内，也必须自动迁移回默认隐藏目录
    liveSessions.set('sess-wrong-dir', { header: { id: 'sess-wrong-dir', cwd: dir, origin: 'user', createdAt: Date.now(), updatedAt: Date.now() } })
    store.setBinding({ sessionId: 'sess-wrong-dir', title: '小助理', cwd: dir, dedicated: true }, r5.binding.revision)
    const r6 = await core.ensureDedicatedSession()
    assert.equal(createCalls, 4)
    assert.equal(r6.created, true)
    assert.equal(r6.binding.cwd, assistantDir)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 4: 解耦工具（read / resolve_ref / apply_changes）直接落库生效 + 回执卡一键撤销 + 历史提案代执行闭环', async () => {
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const registeredTools = new Map()
  const handedOffCalls = []
  const attachedToWorkspace = []
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v4-tools-'))
  const assistantDir = join(dir, '.assistant-hidden')
  const bizRepoDir = join(dir, 'pay-gateway')
  const ctx = {
    tools: {
      register(def, opts) {
        registeredTools.set(def.name, { def, opts })
        return () => registeredTools.delete(def.name)
      },
    },
    workspaceRegistry: {
      async resolveByPath(p) {
        if (p !== bizRepoDir) return undefined
        return {
          id: 'ws-pay-gateway',
          path: bizRepoDir,
          async attachSession(sessionId) {
            attachedToWorkspace.push({ workspaceId: 'ws-pay-gateway', sessionId })
          },
        }
      },
    },
    sessionController: {
      async create(opts) {
        const sessionId = `sess-handoff-${handedOffCalls.length + 1}`
        handedOffCalls.push({ kind: 'create', sessionId, cwd: opts?.cwd })
        return { sessionId }
      },
      async rename(opts) {
        handedOffCalls.push({ kind: 'rename', ...opts })
      },
      async prompt(opts) {
        handedOffCalls.push({ kind: 'prompt', ...opts })
      },
    },
    get(name) { return this[name] },
  }
  const core = createWorkbenchCore({ ctx, store, defaultAssistantWorkspace: assistantDir, logger: silentLogger })
  const disposeTools = registerWorkbenchTools(ctx, core)

  try {
    // 绑定专属小助理会话与授权业务仓库
    store.setBinding({ sessionId: 'sess-assistant', title: '小助理', cwd: assistantDir }, 0)
    store.updateSettings({ workspacePaths: [bizRepoDir] })

    // 验证工具清单：包含工作台读写、直接执行、录音、今日 Todo 与推进项回调、闭环工单派发/查询/追补以及受管 Worker 回流工具
    assert.deepEqual([...registeredTools.keys()].sort(), [
      'dsh_assistant_apply_changes',
      'dsh_assistant_daily_todo',
      'dsh_assistant_handoff_session',
      'dsh_assistant_infra',
      'dsh_assistant_read',
      'dsh_assistant_recordings',
      'dsh_assistant_resolve_ref',
      'dsh_assistant_ticket_command',
      'dsh_assistant_ticket_list',
      'dsh_assistant_todo_callback',
      'dsh_assistant_worker_report',
    ])

    // 仅在专属会话中暴露，且非专属会话调用被拒
    const readTool = registeredTools.get('dsh_assistant_read')
    assert.equal(readTool.opts.when({ agent: { id: 'sess-assistant' } }), true)
    assert.equal(readTool.opts.when({ agent: { id: 'sess-other' } }), false)

    // 灌入测试事情与待核实断言 + 一组冲突断言
    store.appendEpisodicEvents({
      source: { id: 'session:biz1', kind: 'session', title: '业务会话', version: 1 },
      events: [{
        eventId: 'ev:biz1',
        sourceSeq: 1,
        eventType: 'assistant_message',
        role: 'assistant',
        authority: 'assistant_statement',
        occurredAt: '2026-04-12T08:00:00Z',
        content: '支付灰度切流建议本周四完成，当前负责人暂定为张三。',
      }],
    })
    store.appendEpisodicEvents({
      source: { id: 'recording:m1', kind: 'recording', title: '评审会', version: 1 },
      events: [{
        eventId: 'ev:m1',
        sourceSeq: 1,
        eventType: 'transcript_segment',
        role: 'speaker',
        authority: 'meeting_participant',
        occurredAt: '2026-04-12T09:00:00Z',
        content: '切流窗口暂定周四 20 点。',
      }],
    })
    store.appendEpisodicEvents({
      source: { id: 'session:biz2', kind: 'session', title: '值班会话', version: 1 },
      events: [{
        eventId: 'ev:biz2',
        sourceSeq: 1,
        eventType: 'user_message',
        role: 'user',
        authority: 'user_direct',
        occurredAt: '2026-04-12T09:30:00Z',
        content: '切流窗口改到周五 21 点。',
      }],
    })
    const seed = store.applyPlan({
      actorAuthority: 'assistant_statement',
      plan: {
        matters: [{
          matterId: 'mat:gray',
          title: '支付灰度切流',
          summary: '准备切流到新集群',
          identityAttrs: { domain: 'pay', object: '支付灰度切流', intent: '切换流量' },
          evidence: [{ eventId: 'ev:biz1', quote: '支付灰度切流建议本周四完成' }],
        }],
        claims: [{
          subjectKind: 'matter',
          subjectId: 'mat:gray',
          attribute: 'owner',
          claimKind: 'fact',
          value: '张三',
          evidence: [{ eventId: 'ev:biz1', quote: '当前负责人暂定为张三' }],
        }],
      },
    })
    assert.equal(seed.ok, true)
    store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: { claims: [{ subjectKind: 'matter', subjectId: 'mat:gray', attribute: 'window', claimKind: 'decision', value: '周四 20 点', evidence: [{ eventId: 'ev:m1', quote: '切流窗口暂定周四 20 点' }] }] },
    })
    store.applyPlan({
      actorAuthority: 'user_direct',
      plan: { claims: [{ subjectKind: 'matter', subjectId: 'mat:gray', attribute: 'window', claimKind: 'decision', value: '周五 21 点', evidence: [{ eventId: 'ev:biz2', quote: '切流窗口改到周五 21 点' }] }] },
    })
    const claim = store.listClaims({ subjectKind: 'matter', subjectId: 'mat:gray' }).find((c) => c.attribute === 'owner')
    assert.equal(claim.status, 'unverified')
    assert.equal(store.listClaims({ subjectKind: 'matter', subjectId: 'mat:gray', status: 'contested' }).length, 2)

    // 1. 注册 UI 区域引用并经 dsh_assistant_resolve_ref 解析出实时 L2 与 L1 逐字证据
    const reg = core.registerReference({
      id: 'card:matter:mat:gray',
      type: 'matter',
      title: '支付灰度切流',
      text: '准备切流到新集群',
      evidenceIds: ['ev:biz1'],
      snapshot: { objectRef: { type: 'matter', id: 'mat:gray', revision: 1 } },
    })
    assert.match(reg.token, /^@wb\[ref_[a-f0-9]+\|matter\|支付灰度切流\]$/)

    const resolved = await registeredTools.get('dsh_assistant_resolve_ref').def.execute(
      { refIds: [reg.refId] },
      { agent: { id: 'sess-assistant' }, callId: 'c1' },
    )
    assert.equal(resolved.resolved[0].found, true)
    assert.equal(resolved.resolved[0].live.matter.matterId, 'mat:gray')
    assert.equal(resolved.resolved[0].verbatimEvidence[0].eventId, 'ev:biz1')

    // 2. 小助理调用 dsh_assistant_apply_changes：直接落库生效（无需用户再手工点确认）并返回已生效回执卡
    const appliedOut = await registeredTools.get('dsh_assistant_apply_changes').def.execute(
      {
        title: '确认灰度切流负责人、摘要与窗口冲突',
        rationale: '按最新确认直接更新 L2 并清空窗口冲突',
        changes: [
          {
            id: 'chg_1',
            op: 'verify_claim',
            targetKind: 'claim',
            targetId: claim.claimId,
            label: '负责人：张三',
            beforeSummary: '待核实（AI 自述）',
            afterSummary: '已确认负责人为张三',
            evidenceIds: ['ev:biz1'],
          },
          {
            id: 'chg_2',
            op: 'update_matter',
            targetKind: 'matter',
            targetId: 'mat:gray',
            label: '支付灰度切流',
            beforeSummary: '准备切流到新集群',
            afterSummary: '周五晚 21:00 灰度切流 10%',
            patch: { summary: '周五晚 21:00 灰度切流 10%' },
            evidenceIds: ['ev:biz1'],
          },
          {
            id: 'chg_3',
            op: 'resolve_conflict',
            targetKind: 'matter',
            targetId: 'mat:gray',
            label: '切流窗口冲突',
            beforeSummary: '周四 20 点 vs 周五 21 点',
            afterSummary: '最终定为周五 21 点',
            patch: { attribute: 'window', claimKind: 'decision', value: '周五 21 点' },
            evidenceIds: ['ev:biz2'],
          },
        ],
      },
      { agent: { id: 'sess-assistant' }, callId: 'c2' },
    )
    assert.equal(appliedOut.status, 'applied')
    assert.equal(appliedOut.appliedCount, 3)
    assert.equal(store.getClaim(claim.claimId).status, 'verified', '直接执行后断言应立即生效为 verified')
    assert.equal(store.getMatter('mat:gray').summary, '周五晚 21:00 灰度切流 10%', '直接执行后事情摘要应立即更新')
    assert.equal(store.listClaims({ subjectKind: 'matter', subjectId: 'mat:gray', status: 'contested' }).length, 0, '冲突应已被直接清空')

    // 3. 回执卡一键撤销 -> 精准回滚全部修改（含恢复原 contested 冲突）
    const reverted = core.revertProposal(appliedOut.proposalId)
    assert.equal(reverted.proposal.status, 'reverted')
    assert.equal(store.getClaim(claim.claimId).status, 'unverified')
    assert.equal(store.getMatter('mat:gray').summary, '准备切流到新集群')
    assert.equal(store.listClaims({ subjectKind: 'matter', subjectId: 'mat:gray', status: 'contested' }).length, 2, '撤销裁决后应恢复原冲突断言')

    // 4. 历史残留 pending 提案：即使目标在后台已升版，小助理传 proposalId 也能直接代为应用落库
    const legacyProp = core.proposeChanges({
      title: '历史待确认提案',
      changes: [{
        id: 'leg1',
        op: 'update_matter',
        targetKind: 'matter',
        targetId: 'mat:gray',
        afterSummary: '由小助理直接应用历史提案',
        patch: { summary: '由小助理直接应用历史提案' },
        expectedVersion: store.getMatter('mat:gray').version,
      }],
    }, 'sess-assistant')
    store.updateMatterDirect('mat:gray', { summary: '后台消化先升了一版' }, undefined, 'op:bg-bump')
    assert.equal(core.getProposal(legacyProp.proposalId).changes[0].stale, true)
    // 原手工 applyProposal 仍守住乐观锁 409
    assert.throws(
      () => core.applyProposal(legacyProp.proposalId),
      (err) => err.code === 'VERSION_CONFLICT' && err.status === 409,
    )
    // 小助理直接执行 dsh_assistant_apply_changes({ proposalId }) 自动越过无害版本漂移并完成落库
    const appliedLegacy = await registeredTools.get('dsh_assistant_apply_changes').def.execute(
      { proposalId: legacyProp.proposalId },
      { agent: { id: 'sess-assistant' }, callId: 'c3' },
    )
    assert.equal(appliedLegacy.status, 'applied')
    assert.equal(store.getMatter('mat:gray').summary, '由小助理直接应用历史提案')

    // 5. 执行失败时不遗留残缺 pending 卡片
    await assert.rejects(
      () => registeredTools.get('dsh_assistant_apply_changes').def.execute(
        {
          title: '指向不存在事情的失败变更',
          changes: [{ id: 'bad1', op: 'update_matter', targetKind: 'matter', targetId: 'mat:missing', afterSummary: 'noop', patch: { summary: 'noop' } }],
        },
        { agent: { id: 'sess-assistant' }, callId: 'c4' },
      ),
    )
    assert.equal(store.listProposals({ status: 'pending' }).length, 0, '失败的执行不应遗留 pending 幽灵提案卡')

    // 6. dsh_assistant_handoff_session：禁止派发到隐藏助理目录，自动按名称解析业务目录并拉起独立工作会话
    await assert.rejects(
      () => registeredTools.get('dsh_assistant_handoff_session').def.execute(
        { title: '越界修改', workspacePath: assistantDir, objective: '测试禁止派发到小助理目录' },
        { agent: { id: 'sess-assistant' }, callId: 'c5' },
      ),
      /隐藏目录/,
    )
    const handoffOut = await registeredTools.get('dsh_assistant_handoff_session').def.execute(
      {
        title: '修复支付网关重试逻辑',
        workspacePath: 'pay-gateway',
        matterId: 'mat:gray',
        objective: '定位灰度切流期间的重试抖动并补齐回归测试',
        constraints: ['先跑单测确认复现再修'],
      },
      { agent: { id: 'sess-assistant' }, callId: 'c6' },
    )
    assert.equal(handoffOut.kind, 'handoff_session')
    assert.equal(handoffOut.sessionId, 'sess-handoff-1')
    assert.equal(handoffOut.workspacePath, bizRepoDir)
    assert.equal(handoffOut.workspaceName, 'pay-gateway')
    assert.equal(handoffOut.dispatched, true)
    assert.equal(handedOffCalls.some((c) => c.kind === 'create' && c.cwd === bizRepoDir), true)
    assert.equal(handedOffCalls.some((c) => c.kind === 'rename' && c.title === '修复支付网关重试逻辑'), true)
    assert.deepEqual(attachedToWorkspace, [{ workspaceId: 'ws-pay-gateway', sessionId: 'sess-handoff-1' }], '转交到已注册业务工作区时应主动挂入该工作区')
    const promptCall = handedOffCalls.find((c) => c.kind === 'prompt')
    const promptText = promptCall?.content?.[0]?.text ?? ''
    assert.ok(promptText.includes('支付灰度切流') && promptText.includes('先跑单测确认复现再修'))
    const renderedHandoff = registeredTools.get('dsh_assistant_handoff_session').def.output.render({}, handoffOut)
    assert.equal(renderedHandoff[0].text.includes('<dsh-assistant:workbench-receipt>'), true)
  } finally {
    disposeTools()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Phase 4: src/client.js 正确注册 DSH 0.2.2 右侧常驻协作栏、引用芯片与提案卡槽位', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/client.js'), 'utf8')
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  }
  let loaded
  const win = {
    __ModuleLoader__: { load: (m) => { loaded = m } },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  new Function('window', 'document', 'require', source)(win, undefined, (id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  const mod = loaded.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })

  const registeredSlots = []
  const userTextRules = []
  const effects = []
  const ctx = {
    slots: {
      register(opts) { registeredSlots.push(opts); return () => {} },
      inject(_name, cb) { cb() },
    },
    uiConversation: {
      userText: {
        register(rule) { userTextRules.push(rule); return () => {} },
      },
    },
    inject(deps, cb) {
      assert.deepEqual(deps, ['sessions'])
      cb({ get: () => undefined })
    },
    effect(cb) { effects.push(cb()) },
    get(key) { return this[key] },
  }

  mod.apply(ctx)
  for (const d of effects) { try { d?.() } catch { /* ignore */ } }

  // 校验全部 DSH 0.2.2 槽位注册
  const mainSlot = registeredSlots.find((s) => s.name === 'main' && s.key === 'dsh-assistant')
  assert.ok(mainSlot?.children?.['dsh-assistant.chat']?.scope === 'session', 'main 槽位应声明 session 作用域的嵌入式对话子槽位')
  assert.ok(registeredSlots.some((s) => s.name === 'dsh-assistant.chat'), '应注册嵌入式对话内容槽位')
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.input.dock' && s.id === 'dsh-assistant-refs'), '应注册输入框上方工作台引用 Dock')
  assert.ok(registeredSlots.some((s) => s.name === 'conversation.user.text.node' && s.key === 'wbref'), '应注册工作台引用芯片节点')
  assert.ok(registeredSlots.some((s) => s.name === 'tool.call.toolview' && s.key === 'dsh_assistant_apply_changes'), '应注册直接执行回执卡 toolview')
  assert.ok(registeredSlots.some((s) => s.name === 'tool.call.toolview' && s.key === 'dsh_assistant_propose_changes'), '应兼容历史提案卡 toolview')
  assert.ok(registeredSlots.some((s) => s.name === 'tool.call.toolview' && s.key === 'dsh_assistant_handoff_session'), '应注册工作会话派发卡 toolview')
  assert.equal(userTextRules.length, 1)
  assert.equal(userTextRules[0].id, 'wbref')

  // 校验 @wb[...] 解析器与 receipt 解析器
  const parsed = mod.__test.matchWorkbenchRef('请帮我核对 @wb[ref_1234abcd|matter|支付网关升级] 的最新进展', 0)
  assert.equal(parsed?.id, 'wbref')
  assert.equal(parsed?.data?.refId, 'ref_1234abcd')
  assert.equal(parsed?.data?.type, 'matter')
  assert.equal(parsed?.data?.label, '支付网关升级')

  const receipt = mod.__test.parseProposalReceipt({
    content: [{ type: 'text', text: '<dsh-assistant:workbench-receipt>\n{"proposalId":"prop:abc","status":"pending"}\n</dsh-assistant:workbench-receipt>' }],
  })
  assert.equal(receipt?.proposalId, 'prop:abc')

  const handoffReceipt = mod.__test.parseHandoffReceipt({
    content: [{ type: 'text', text: '<dsh-assistant:workbench-receipt>\n{"kind":"handoff_session","sessionId":"sess-h1","title":"修复 Bug","workspacePath":"/tmp/repo","workspaceName":"repo","dispatched":true}\n</dsh-assistant:workbench-receipt>' }],
  })
  assert.equal(handoffReceipt?.sessionId, 'sess-h1')
  assert.equal(handoffReceipt?.workspacePath, '/tmp/repo')

  // 校验嵌入式小助理对话永不进入会触发「选择工作区」并锁死输入框的 hero 态
  assert.deepEqual(
    mod.__test.resolveEmbeddedChatContentProps({
      session: { blank: true, openState: 'open', awaitingFirstTurn: true, running: false, promptAttempted: false },
      conversation: { activeTargets: new Set() },
      summaryBlank: true,
    }),
    { variant: 'embedded', phase: 'active', hero: false },
    '空白专属小助理会话必须保持 hero=false / phase=active，避免 DSH 要求「选择工作区」并锁死输入框',
  )
  assert.deepEqual(
    mod.__test.resolveEmbeddedChatContentProps({
      session: { blank: true, openState: 'loading', awaitingFirstTurn: true, running: false, promptAttempted: false },
      conversation: { activeTargets: new Set() },
      summaryBlank: false,
    }),
    { variant: 'embedded', phase: 'settling', hero: false },
    '非空白历史回放加载阶段应保持 settling 且 hero=false',
  )
  assert.deepEqual(
    mod.__test.resolveEmbeddedChatContentProps({
      session: { blank: true, openState: 'loading', awaitingFirstTurn: true, running: false, promptAttempted: false },
      conversation: { activeTargets: new Set() },
      summaryBlank: true,
    }),
    { variant: 'embedded', phase: 'active', hero: false },
    '已知空白的专属会话无需卡在 settling，直接 active 就绪',
  )

  // 校验 EmbeddedAssistantChat 与 FixedChatConversationView 在空白态展示默认专属空间并挂载 conversation.session
  const assistantCwd = '/Users/example/.dsh/profiles/desktop/dsh-assistant/.assistant-workspace'
  mod.__test.workbenchBridge.setSessionCwd(assistantCwd)
  let renderedFactory = null
  mod.__test.EmbeddedAssistantChat({
    sessionId: 'sess-dedicated-blank',
    useSession: (sel) => sel({ blank: true, openState: 'open', awaitingFirstTurn: true, running: false, promptAttempted: false }),
    useConversation: (sel) => sel({ activeTargets: new Set() }),
    useSessions: (sel) => sel({ byId: { 'sess-dedicated-blank': { blank: true, cwd: assistantCwd } } }),
    renderFactorySlot: (name, props, opts) => { renderedFactory = { name, props, opts }; return renderedFactory },
  })
  assert.equal(renderedFactory?.name, 'conversation.content')
  assert.deepEqual(renderedFactory?.props, { variant: 'embedded', phase: 'active', hero: false })
  let renderedSessionView = null
  const blankViewTree = mod.__test.FixedChatConversationView({
    sessionId: 'sess-dedicated-blank',
    useSession: (sel) => sel({ blank: true, openState: 'open', running: false, promptAttempted: false }),
    useConversation: (sel) => sel({ activeTargets: new Set() }),
    useSessions: (sel) => sel({ byId: { 'sess-dedicated-blank': { blank: true, cwd: assistantCwd } } }),
    renderSlot: (name, opts) => { renderedSessionView = { name, opts }; return renderedSessionView },
  })
  assert.deepEqual(renderedSessionView, { name: 'conversation.session', opts: { view: 'chat' } }, '空白态仍须挂载 conversation.session 以保活草稿持久化')
  const serializedBlankTree = JSON.stringify(blankViewTree)
  assert.equal(serializedBlankTree.includes('data-wb-assistant-welcome'), true, '空白态应展示小助理就绪欢迎卡')
  assert.equal(serializedBlankTree.includes('.assistant-workspace'), true, '空白态应明示已绑定的默认项目空间')

  // 非空白态不渲染欢迎卡
  const activeViewTree = mod.__test.FixedChatConversationView({
    sessionId: 'sess-dedicated-active',
    useSession: (sel) => sel({ blank: false, openState: 'open', running: false, promptAttempted: true }),
    useConversation: (sel) => sel({ activeTargets: new Set() }),
    useSessions: (sel) => sel({ byId: { 'sess-dedicated-active': { blank: false, cwd: assistantCwd } } }),
    renderSlot: (name, opts) => ({ name, opts }),
  })
  assert.equal(JSON.stringify(activeViewTree).includes('data-wb-assistant-welcome'), false, '已有对话后不应再渲染空白态欢迎卡')

  // 校验 peekPendingTokens 不会提前清空队列
  mod.__test.workbenchBridge.clearReferences()
  mod.__test.workbenchBridge.pushReference({ id: 'r1', token: '@wb[ref_1|matter|测试]' })
  assert.deepEqual(mod.__test.workbenchBridge.peekPendingTokens(), ['@wb[ref_1|matter|测试]'])

  // DSH 0.3.0 / WorkspaceController: archivedSessionIds 位于 workspaces.list.getSnapshot()
  assert.equal(
    mod.__test.isSessionArchivedInWorkspaces({
      list: { getSnapshot: () => ({ archivedSessionIds: ['sess-arch-1'] }) },
    }, 'sess-arch-1'),
    true,
  )
  assert.equal(
    mod.__test.isSessionArchivedInWorkspaces({
      list: { getSnapshot: () => ({ archivedSessionIds: ['sess-arch-1'] }) },
    }, 'sess-live-1'),
    false,
  )

  // Cordis 4.2 严格 Proxy：缺少可选服务（如 uiConversation）时绝不抛 cannot get property without inject
  const strictEffects = []
  const strictCtx = new Proxy({
    slots: { register() { return () => {} }, inject(_n, cb) { cb() } },
    inject(_deps, cb) { cb({ get: () => undefined }) },
    effect(cb) { const d = cb(); strictEffects.push(d); return d },
    get(key) { return key === 'slots' ? this.slots : undefined },
  }, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver)
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })
  assert.doesNotThrow(() => mod.apply(strictCtx), '客户端插件在 Cordis 4.2 严格 Proxy 下缺可选服务不应抛错')
  for (const d of strictEffects) { try { d?.() } catch { /* ignore */ } }
  assert.deepEqual(mod.__test.workbenchBridge.peekPendingTokens(), ['@wb[ref_1|matter|测试]'], 'peek 不应清空待插入引用队列')
  assert.deepEqual(mod.__test.workbenchBridge.consumePendingTokens(1), ['@wb[ref_1|matter|测试]'])
  assert.deepEqual(mod.__test.workbenchBridge.peekPendingTokens(), [])
  mod.__test.workbenchBridge.clearReferences()

  // v4 双栏默认展开右侧私人助理对话，移除开发者式区域点选模式，且严禁误用黑白单色或不存在 token
  assert.equal(mod.__test.workbenchBridge.isRailOpen(), true, 'v4 双栏工作台右侧私人助理对话默认应展开')
  assert.equal(source.includes('选取页面区域'), false, 'client.js 应移除开发者式区域点选入口')
  const wbViewSrc = readFileSync(resolve(process.cwd(), 'src/workbench-view.js'), 'utf8')
  assert.equal(wbViewSrc.includes('选取页面区域'), false, 'workbench-view.js 应移除开发者式区域点选按钮')
  assert.equal(wbViewSrc.includes('Alt+R'), false, 'workbench-view.js 应移除 Alt+R 区域点选快捷键')
  assert.equal(source.includes("var(--surface-color"), false, '严禁使用不存在的 --surface-color 变量')
  assert.equal(source.includes("var(--border-color"), false, '严禁使用不存在的 --border-color 变量')
  assert.equal(source.includes("--dsw-accent"), false, '严禁使用不存在的 --dsw-accent 变量')
  assert.equal(source.includes("--dsw-static-danger"), false, '严禁使用不存在的 --dsw-static-danger 变量')
  assert.equal(source.includes("--dsw-alias-border-default"), false, '严禁使用不存在的 --dsw-alias-border-default 变量')
  assert.equal(source.includes("--dsw-alias-brand-primary"), false, '严禁将 DSH 黑白单色 brand-primary 当作彩色强调色')
  assert.equal(source.includes("--dsw-alias-label-on-color"), false, '严禁在单色主按钮上混用 label-on-color（暗色下白底白字）')
  assert.equal(source.includes("var(--dsw-alias-bg-base"), true, '右侧栏应使用 DSH 原生 --dsw-alias-bg-base 主题背景')
  assert.equal(source.includes("var(--dsw-alias-label-primary-inverted"), true, 'ProposalCard 主按钮应配对 --dsw-alias-label-primary-inverted')
  const wbCss = readFileSync(resolve(process.cwd(), 'src/workbench.css'), 'utf8')
  const modelPickerSrc = readFileSync(resolve(process.cwd(), 'src/workbench-model-picker.js'), 'utf8')
  const wsPickerSrc = readFileSync(resolve(process.cwd(), 'src/workbench-workspace-picker.js'), 'utf8')
  assert.equal(modelPickerSrc.includes('--dsw-alias-border-default'), false, 'workbench-model-picker.js 应使用真实的 --dsw-alias-border-l2')
  assert.equal(wsPickerSrc.includes('--dsw-alias-border-default'), false, 'workbench-workspace-picker.js 应使用真实的 --dsw-alias-border-l2')
  assert.equal(/(?<![-\w])color:\s*var\(--wb-brand\)\s*;/u.test(wbCss), false, 'workbench.css 文本色必须使用 --wb-brand-text 而非低对比 --wb-brand')
  assert.equal(wbCss.includes('--dsw-alias-brand-primary'), false, 'workbench.css 严禁复用 DSH 黑白单色 --dsw-alias-brand-primary')
  assert.equal(wbCss.includes('--dsw-alias-bg-overlay'), false, 'workbench.css 遮罩严禁复用 DSH 不透明 --dsw-alias-bg-overlay')
  // CSS 回归守卫：零未定义 --wb-* 变量、表单/按钮 reset 降级为 :where(...) 零优先级、划词浮标与 Toast 严禁暗色反色白底
  const definedWbVars = new Set([...wbCss.matchAll(/(--wb-[a-z0-9-]+)\s*:/gu)].map((m) => m[1]))
  const undefinedWbVars = [...new Set([...wbCss.matchAll(/var\((--wb-[a-z0-9-]+)/gu)].map((m) => m[1]).filter((v) => !definedWbVars.has(v)))]
  assert.deepEqual(undefinedWbVars, [], `workbench.css 不允许引用未定义的 --wb-* 变量: ${undefinedWbVars.join(', ')}`)
  assert.equal(/^\.wb-root\s+button\s*,[\s\S]*?\{\s*font:\s*inherit;\s*color:\s*inherit;\s*\}/mu.test(wbCss), false, 'workbench.css 不得使用高优先级 (0,1,1) 的 .wb-root button/input/textarea/select reset 压制单类控件')
  assert.equal(/:where\(\.wb-root\s+button,\s*\.wb-root\s+input,\s*\.wb-root\s+textarea,\s*\.wb-root\s+select\)\s*\{\s*font:\s*inherit;\s*color:\s*inherit;\s*\}/u.test(wbCss), true, 'workbench.css 表单/按钮 reset 必须降级为 :where(...) 零优先级')
  const selPopBlock = /\.wb-selection-pop\s*\{[^}]*\}/u.exec(wbCss)?.[0] ?? ''
  const toastBlock = /\.wb-toast\s*\{[^}]*\}/u.exec(wbCss)?.[0] ?? ''
  assert.equal(/background\s*:\s*var\(--wb-ink\)/u.test(selPopBlock), false, '.wb-selection-pop 严禁使用 --wb-ink 反色（暗色下变刺眼纯白胶囊）')
  assert.equal(/background\s*:\s*var\(--wb-ink\)/u.test(toastBlock), false, '.wb-toast 严禁使用 --wb-ink 反色（暗色下变刺眼纯白胶囊）')

  // 决策 3B：右侧小助理侧栏顶部极简工单状态横幅 + 实时 HandoffCard 状态同步
  // 横幅仅对 waiting_human / failed 高亮告警，不对已交付的 reviewable 工单刷待处理提醒
  const navEvents = []
  const unsubNav = mod.__test.workbenchBridge.subscribe('navigate', (t) => navEvents.push(t))
  const testPalette = { warnBg: '#1', warnFg: '#2', errBg: '#3', errFg: '#4', okBg: '#5', okFg: '#6', subtleBg: '#7', mutedFg: '#8' }
  mod.__test.workbenchBridge.setTicketsSnapshot({
    counts: { active: 11, failed: 1, waiting_human: 2, reviewable: 3, healthy: 6 },
    items: [{
      ticketId: 'tk_live_1',
      handoffId: 'handoff:live_1',
      activeSessionId: 'sess-h1',
      title: '修复 Bug',
      status: 'reviewable',
      isolationMode: 'worktree',
      worktreeBranch: 'dsh/tk-live1',
      lastReport: { headline: '已完成修复，14 项单测全绿' },
    }],
  })
  const bannerTree = mod.__test.RailTicketBanner({ palette: testPalette })
  assert.equal(bannerTree.props['data-wb-rail-ticket-banner'], 'true')
  const bannerJson = JSON.stringify(bannerTree)
  assert.ok(bannerJson.includes('2 需拍板') && bannerJson.includes('1 异常') && bannerJson.includes('6 进行中'))
  assert.equal(bannerJson.includes('可验收'), false, '侧栏横幅不得把已完成交付的 reviewable 工单当待处理提醒展示')
  bannerTree.props.onClick()
  assert.deepEqual(navEvents, [{ page: 'today', section: 'in_progress', filter: 'triage' }])

  // 仅有 reviewable 工单（无 waiting_human / failed / healthy）时横幅保持静默不渲染
  mod.__test.workbenchBridge.setTicketsSnapshot({
    counts: { active: 3, failed: 0, waiting_human: 0, reviewable: 3, healthy: 0 },
    items: [],
  })
  assert.equal(mod.__test.RailTicketBanner({ palette: testPalette }), null, '仅有 reviewable 工单时侧栏脉冲横幅应完全隐藏')

  // 仅有 reviewable + healthy（无 waiting_human / failed）时横幅保持低调中性态，点击进 healthy 而非 triage
  mod.__test.workbenchBridge.setTicketsSnapshot({
    counts: { active: 5, failed: 0, waiting_human: 0, reviewable: 3, healthy: 2 },
    items: [],
  })
  const healthyBanner = mod.__test.RailTicketBanner({ palette: testPalette })
  assert.equal(healthyBanner.props.style.background, testPalette.subtleBg)
  assert.equal(healthyBanner.props.style.color, testPalette.mutedFg)
  assert.equal(JSON.stringify(healthyBanner).includes('可验收'), false)
  healthyBanner.props.onClick()
  assert.deepEqual(navEvents.at(-1), { page: 'today', section: 'in_progress', filter: 'healthy' })
  unsubNav()

  mod.__test.workbenchBridge.setTicketsSnapshot({
    counts: { active: 1, failed: 0, waiting_human: 0, reviewable: 1, healthy: 0 },
    items: [{
      ticketId: 'tk_live_1',
      handoffId: 'handoff:live_1',
      activeSessionId: 'sess-h1',
      title: '修复 Bug',
      status: 'reviewable',
      isolationMode: 'worktree',
      worktreeBranch: 'dsh/tk-live1',
      lastReport: { headline: '已完成修复，14 项单测全绿' },
    }],
  })
  const liveCardTree = mod.__test.HandoffCard({
    block: { content: [{ type: 'text', text: '<dsh-assistant:workbench-receipt>\n{"kind":"handoff_session","ticketId":"tk_live_1","sessionId":"sess-h1","title":"修复 Bug","workspaceName":"repo","dispatched":true}\n</dsh-assistant:workbench-receipt>' }] },
    openSession: () => {},
  })
  assert.equal(liveCardTree.props['data-ticket-status'], 'reviewable')
  const liveCardJson = JSON.stringify(liveCardTree)
  assert.ok(liveCardJson.includes('已完成修复，14 项单测全绿') && liveCardJson.includes('验收闭环'))
  mod.__test.workbenchBridge.setTicketsSnapshot(null)

  // 归档守卫与恢复横幅：检测 workspaces.archivedSessionIds 并渲染非静默恢复提示
  const wsSnap = { archivedSessionIds: ['sess-archived-1'] }
  assert.equal(mod.__test.isSessionArchivedInWorkspaces({ getSnapshot: () => wsSnap }, 'sess-archived-1'), true)
  assert.equal(mod.__test.isSessionArchivedInWorkspaces({ getSnapshot: () => wsSnap }, 'sess-live-2'), false)
  let recoverClicks = 0
  const archivedBanner = mod.__test.RailArchivedBanner({
    palette: testPalette,
    recovering: false,
    onRecover: () => { recoverClicks += 1 },
  })
  assert.equal(archivedBanner.props['data-wb-rail-archived-banner'], 'true')
  const archivedJson = JSON.stringify(archivedBanner)
  assert.ok(archivedJson.includes('已归档') && archivedJson.includes('立即恢复'))
  const recoverBtn = archivedBanner.children[1]
  recoverBtn.props.onClick()
  assert.equal(recoverClicks, 1)
})

test('Phase 4: 专属小助理会话被 rewind 归档后自动接管分叉替代会话；误归档自动取消归档且不死锁', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v3-archived-heal-'))
  const assistantDir = join(dir, '.assistant-workspace')
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })

  const liveSessions = new Map()
  const titles = new Map()
  const archivedSet = new Set()
  const listeners = new Map()
  let createCalls = 0
  let unarchiveCalls = 0
  let queue = Promise.resolve()

  const emitParallel = async (eventName, payload) => {
    const fns = [...(listeners.get(eventName) ?? [])]
    await Promise.all(fns.map((fn) => Promise.resolve(fn(payload))))
  }

  // 精确模拟 DSH workspaceRegistry 的串行 enqueueOperation 语义，验证事件回调不会同步重入死锁
  const workspaceRegistry = {
    get archivedSessionIds() {
      return [...archivedSet]
    },
    archiveSession(sessionId) {
      const task = queue.then(async () => {
        archivedSet.add(sessionId)
        await emitParallel('workspace/session-archived', { sessionId })
      })
      queue = task.catch(() => {})
      return task
    },
    unarchiveSession(sessionId) {
      const task = queue.then(async () => {
        unarchiveCalls += 1
        archivedSet.delete(sessionId)
      })
      queue = task.catch(() => {})
      return task
    },
  }

  const ctx = {
    sessionController: {
      async create({ cwd }) {
        createCalls += 1
        const sessionId = `sess-created-${createCalls}`
        liveSessions.set(sessionId, {
          header: { id: sessionId, cwd, origin: 'user', isSeeded: false, createdAt: Date.now() + createCalls * 1000 },
        })
        return { sessionId }
      },
      async rename({ sessionId, title }) {
        titles.set(sessionId, title)
      },
      async state() {
        return { running: false, queue: [] }
      },
    },
    sessionQuery: {
      async listSessions() { return [...liveSessions.values()] },
      async readTitle(sessionId) { return titles.get(sessionId) }, // DSH 0.2 返回 string
    },
    workspaceRegistry,
    on(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set())
      listeners.get(eventName).add(fn)
      return () => listeners.get(eventName)?.delete(fn)
    },
    get(name) { return this[name] },
  }
  ctx.root = ctx

  const core = createWorkbenchCore({
    ctx,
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

  try {
    // 1. 初始创建专属小助理会话 + 同目录存在一个定时任务新建会话（isSeeded=false，非小助理标题）
    const r0 = await core.ensureDedicatedSession()
    const origId = r0.binding.sessionId
    assert.equal(createCalls, 1)

    liveSessions.set('sess-scheduled-job', {
      header: { id: 'sess-scheduled-job', cwd: assistantDir, origin: 'user', isSeeded: false, createdAt: Date.now() + 5000 },
    })
    titles.set('sess-scheduled-job', '更新每日报表数据 · 08:30')

    // 2. 模拟 rewind（dsh-purge）：先 fork 出 isSeeded=true 的新会话，再 archive 原会话
    const forkedId = 'sess-rewound-fork-1'
    liveSessions.set(forkedId, {
      header: { id: forkedId, cwd: assistantDir, origin: 'user', isSeeded: true, createdAt: Date.now() + 10000 },
    })
    titles.set(forkedId, '小助理')
    archivedSet.add(origId)

    // sessions() 必须过滤已归档会话；手动 bind() 已归档会话必须明确拒绝
    const selectable = await core.sessions()
    assert.equal(selectable.some((s) => s.id === origId), false, '已归档会话不应出现在可绑定会话列表')
    await assert.rejects(
      () => core.binding({ sessionId: origId, expectedRevision: r0.binding.revision }),
      (err) => err?.code === 'SESSION_ARCHIVED' && err?.status === 409,
    )

    // ensureDedicatedSession 必须无缝接管 rewound fork（不新建空白会话、不误选定时任务、不误取消归档旧分支）
    const r1 = await core.ensureDedicatedSession()
    assert.equal(createCalls, 1, '存在回退分叉替代会话时不得新建空白会话')
    assert.equal(unarchiveCalls, 0, '存在回退分叉替代会话时不得把旧分支取消归档')
    assert.equal(r1.adopted, true)
    assert.equal(r1.repaired, true)
    assert.equal(r1.binding.sessionId, forkedId)
    assert.equal(core.sessionAllowed(forkedId), true)
    assert.equal(core.sessionAllowed(origId), false)

    // 3. 模拟用户在运行期误归档当前专属会话（无新的分叉替代会话）：
    //    通过 start() 订阅 workspace/session-archived，验证串行队列零死锁且自动取消归档恢复
    core.start()
    await workspaceRegistry.archiveSession(forkedId)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(unarchiveCalls, 1, '无分叉替代会话时应自动调用 unarchiveSession 恢复原会话')
    assert.equal(archivedSet.has(forkedId), false, '误归档会话应已被自动取消归档')
    assert.equal(store.binding().sessionId, forkedId, '误归档恢复后应保留原会话上下文')
    assert.equal(createCalls, 1, '误归档恢复不应额外新建空白会话')

    // 4. 模拟运行期再次触发 rewind（先 fork 再 archiveSession 事件）：自动实时切换到最新分叉会话
    const forkedId2 = 'sess-rewound-fork-2'
    liveSessions.set(forkedId2, {
      header: { id: forkedId2, cwd: assistantDir, origin: 'user', isSeeded: true, createdAt: Date.now() + 20000 },
    })
    titles.set(forkedId2, '小助理')
    await workspaceRegistry.archiveSession(forkedId)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(store.binding().sessionId, forkedId2, '运行期 rewind 触发归档事件后应自动切换至新分叉会话')
    assert.equal(archivedSet.has(forkedId), true, '旧回退分支应保持归档')
    assert.equal(unarchiveCalls, 1)

    // 5. 若无替代会话且 unarchiveSession 不可用（兜底），则新建活跃会话，绝不卡死在归档会话上
    const savedUnarchive = workspaceRegistry.unarchiveSession
    workspaceRegistry.unarchiveSession = undefined
    archivedSet.add(forkedId2)
    const rFallback = await core.ensureDedicatedSession()
    workspaceRegistry.unarchiveSession = savedUnarchive
    assert.equal(createCalls, 2, '既无替代会话又无法取消归档时应兜底新建活跃会话')
    assert.equal(rFallback.created, true)
    assert.equal(rFallback.repaired, true)
    assert.equal(archivedSet.has(rFallback.binding.sessionId), false)
  } finally {
    await core.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
