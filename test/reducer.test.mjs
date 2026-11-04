/**
 * 事件归一化 → 状态机 → 多项目归约（宠物状态的整条链路）。
 *
 * 这一层全是纯函数，不需要 DSH、不需要 helper。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PetMessageKind, PetState } from '../src/protocol.js'
import { MAX_CHILDREN_PER_PARENT, PetReducer } from '../src/pet-reducer.js'
import { ProjectStateMachine, TRANSITIONS, Trigger } from '../src/state-machine.js'
import { machineCopy, stageCopy, statusCopy } from '../src/pet-copy.js'
import { asksUser, classifyTool, isKnownEvent, normalize, projectName, sessionId, turnEndKind } from '../src/events.js'

function session(id = 's1', origin = 'human') {
  return { header: { id, origin }, id, cwd: '/tmp/demo' }
}

function withCwd(id, dir) {
  const value = session(id, 'human')
  value.cwd = `/home/dev/projects/${dir}`
  return value
}

function statesOf(messages) {
  return messages.filter((message) => message.kind === PetMessageKind.STATE).map((message) => message.state)
}

/* ------------------------------------------------------------ 状态归约 */

test('归约：回合开始→思考，工具调用→工作，结束→庆祝停留态 + 脉冲', () => {
  const reducer = new PetReducer()
  assert.deepEqual(statesOf(reducer.handle(session(), { type: 'turn/start', seq: 1 })), [PetState.THINKING])
  assert.deepEqual(
    statesOf(reducer.handle(session(), { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'c1' } })),
    [PetState.WORKING],
  )
  const end = reducer.handle(session(), { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } })
  assert.deepEqual(statesOf(end), [PetState.SUCCESS])
  const pulse = end.find((message) => message.kind === PetMessageKind.PULSE)
  assert.equal(pulse.state, PetState.SUCCESS)
  assert.ok(pulse.ttlMs >= 2000)
})

test('归约：snapshot 强制重发当前画面（换 helper 时新进程是空的）', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  const first = reducer.snapshot()
  assert.equal(first.length, 1, '该给一条 state')
  assert.equal(first[0].kind, PetMessageKind.STATE)
  // 画面没变时普通路径什么都不发（签名去重），这正是新 helper 会饿死的地方
  assert.deepEqual(reducer.handle(session(), { type: 'something/else', seq: 2 }), [])
  const { ts: _before, ...beforeBody } = first[0]
  const { ts: _after, ...afterBody } = reducer.snapshot()[0]
  assert.deepEqual(afterBody, beforeBody, 'snapshot 必须无视签名去重，原样补一份')
})

test('归约：没有任何项目时 snapshot 也给一条待机文案', () => {
  const reducer = new PetReducer()
  const messages = reducer.snapshot()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].kind, PetMessageKind.STATE)
  assert.equal(messages[0].state, PetState.IDLE)
  assert.ok(String(messages[0].message).length > 0, '待机也要有文案，否则桌面上是个没气泡的宠物')
})

test('归约：庆祝停留态由 tick 回落（2.2s 后回到待机）', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  reducer.handle(session(), { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  assert.deepEqual(statesOf(reducer.tick(Date.now())), [], '还没到点不该回落')
  assert.deepEqual(statesOf(reducer.tick(Date.now() + 5000)), [PetState.IDLE])
})

test('归约：回合失败 → 报错停留态；被中止 → 直接回待机', () => {
  const failed = new PetReducer()
  failed.handle(session(), { type: 'turn/start', seq: 1 })
  assert.deepEqual(
    statesOf(failed.handle(session(), { type: 'turn/end', seq: 2, data: { reason: { kind: 'failed' } } })),
    [PetState.ERROR],
  )

  const aborted = new PetReducer()
  aborted.handle(session(), { type: 'turn/start', seq: 1 })
  const messages = aborted.handle(session(), { type: 'turn/end', seq: 2, data: { reason: { kind: 'aborted' } } })
  assert.deepEqual(statesOf(messages), [PetState.IDLE])
})

test('归约：回合被阻塞（blocked）→ 停在等待确认，不吃庆祝', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  assert.deepEqual(
    statesOf(reducer.handle(session(), { type: 'turn/end', seq: 2, data: { reason: { kind: 'blocked' } } })),
    [PetState.WAITING],
  )
})

test('归约：工具分类决定气泡文案所属阶段', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  const search = reducer.handle(session(), { type: 'tool/call', seq: 2, data: { name: 'web_search', callId: 'a' } })
  assert.match(search.at(-1).detail, /查找阶段/)
  const edit = reducer.handle(session(), { type: 'tool/call', seq: 3, data: { name: 'apply_patch', callId: 'b' } })
  assert.match(edit.at(-1).detail, /实现阶段/)
})

test('归约：需要人类拍板的工具 → 等待确认', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  const waiting = reducer.handle(session(), {
    type: 'tool/call', seq: 2, data: { name: 'ask_user_question', callId: 'q1' },
  })
  assert.deepEqual(statesOf(waiting), [PetState.WAITING])
})

test('归约：工具报错只闪错误脉冲，耐久状态不被污染', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  reducer.handle(session(), { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'c1' } })
  const result = reducer.handle(session(), { type: 'tool/result', seq: 3, data: { callId: 'c1', error: { code: 'E1' } } })
  assert.deepEqual(statesOf(result), [PetState.THINKING], '工具结束后回到思考')
  const pulse = result.find((message) => message.kind === PetMessageKind.PULSE)
  assert.equal(pulse?.state, PetState.ERROR)
})

test('归约：todo/write 会把任务名带进气泡细节', () => {
  const reducer = new PetReducer()
  reducer.handle(session(), { type: 'turn/start', seq: 1 })
  const messages = reducer.handle(session(), {
    type: 'todo/write', seq: 2,
    data: { todos: [{ content: '修复登录接口', status: 'in_progress' }, { content: '写测试', status: 'pending' }] },
  })
  assert.match(messages.at(-1).detail, /修复登录接口|1\/2/)
})

test('归约：未知事件与子 Agent 默认忽略', () => {
  const reducer = new PetReducer()
  assert.deepEqual(reducer.handle(session(), { type: 'something/else', seq: 1 }), [])
  const sub = session('sub', 'subagent')
  assert.deepEqual(reducer.handle(sub, { type: 'turn/start', seq: 1 }), [])
  assert.deepEqual(reducer.roster(), [], '被忽略的会话不该出现在项目名单里')
})

test('归约：可开启子 Agent，关闭后回到待机', () => {
  const reducer = new PetReducer({ includeSubagents: true })
  const sub = session('sub', 'subagent')
  assert.deepEqual(statesOf(reducer.handle(sub, { type: 'turn/start', seq: 1 })), [PetState.THINKING])
  assert.deepEqual(statesOf(reducer.setIncludeSubagents(false)), [PetState.IDLE])
})

test('归约：项目数超上限时淘汰最久没动的空闲项目', () => {
  const reducer = new PetReducer({ maxSessions: 2 })
  reducer.handle(withCwd('a', 'p1'), { type: 'turn/start', seq: 1 })
  reducer.handle(withCwd('b', 'p2'), { type: 'turn/start', seq: 1 })
  reducer.handle(withCwd('a', 'p1'), { type: 'turn/start', seq: 2 })
  reducer.handle(withCwd('c', 'p3'), { type: 'turn/start', seq: 1 })
  const ids = reducer.roster().map((entry) => entry.id).sort()
  assert.deepEqual(ids, ['a', 'c'], 'b 最久没动过，先被淘汰')
})

test('并行：两个会话同时干活时，主角不会来回翻转（画面才不会闪）', () => {
  // 用户实测的现象：点通知切到另一个会话后，宠物素材在两张图之间来回换 →
  // 两张图宽高不同，窗口宽度跟着变 → "人在原地闪"。
  const reducer = new PetReducer({ focusDwellMs: 3000, now: () => current })
  let current = 1000

  const a = withCwd('a', 'p1')
  const b = withCwd('b', 'p2')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(b, { type: 'turn/start', seq: 1 })
  const started = reducer.focus().id

  // 两个会话交替刷事件：主角必须保持不动
  for (let index = 0; index < 6; index += 1) {
    current += 100
    reducer.handle(index % 2 === 0 ? a : b, { type: 'tool/call', seq: 10 + index, data: { name: 'bash', callId: `c${index}` } })
  }
  assert.equal(reducer.focus().id, started, '停留时间内不该换主角')

  // 停留时间过了，才允许让"最近更新的"上台
  current += 5000
  reducer.handle(b, { type: 'tool/call', seq: 99, data: { name: 'bash', callId: 'c9' } })
  assert.equal(reducer.focus().id, 'b', '过了停留时间就可以换')
})

test('并行：等你确认 / 出错可以立刻抢主角（该打断的要打断）', () => {
  let current = 1000
  const reducer = new PetReducer({ focusDwellMs: 3000, now: () => current })
  const a = withCwd('a', 'p1')
  const b = withCwd('b', 'p2')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(b, { type: 'turn/start', seq: 1 })
  reducer.handle(a, { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'c1' } })
  const started = reducer.focus().id

  current += 100   // 远没到停留时间
  reducer.handle(b, { type: 'tool/call', seq: 3, data: { name: 'ask_user_question', callId: 'q1' } })
  assert.equal(reducer.focus().id, 'b', '有人在等你 → 立刻上台')
  assert.notEqual(reducer.focus().id, started)
})

test('并行：当前主角空闲时，新任务不必等停留时间', () => {
  let current = 1000
  const reducer = new PetReducer({ focusDwellMs: 3000, now: () => current })
  const a = withCwd('a', 'p1')
  const b = withCwd('b', 'p2')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(a, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  assert.equal(reducer.focus().id, 'a')

  current += 50
  reducer.handle(b, { type: 'turn/start', seq: 1 })
  assert.equal(reducer.focus().id, 'b', '原来的角儿已经收工，新任务立刻接管')
})

/* -------------------------------------------------- 多项目并行（重点） */

test('并行：两个项目在跑时，第一行只说数量，第二行逐项目列状态', () => {
  const reducer = new PetReducer()
  const a = withCwd('a', 'agent-mesh')
  const b = withCwd('b', 'assistant')

  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(a, { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'c1' } })
  const messages = reducer.handle(b, { type: 'turn/start', seq: 1 })

  const state = messages.find((message) => message.kind === PetMessageKind.STATE)
  assert.equal(state.message, '2 个在跑')
  assert.match(state.detail, /agent-mesh ●/)
  assert.match(state.detail, /assistant ◐/)
  assert.equal(state.parallel.running, 2)
})

test('并行：有人在等确认时，第一行补出「M 个等你」', () => {
  const reducer = new PetReducer()
  const a = withCwd('a', 'agent-mesh')
  const b = withCwd('b', 'assistant')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(b, { type: 'turn/start', seq: 1 })
  const messages = reducer.handle(b, { type: 'tool/call', seq: 2, data: { name: 'ask_user_question', callId: 'q' } })
  const state = messages.find((message) => message.kind === PetMessageKind.STATE)
  assert.equal(state.message, '1 个在跑，1 个等你')
  assert.match(state.detail, /assistant ⏸/, '等你确认的项目排最前')
})

test('并行：项目多于三行时用 +N 收尾，第一行仍然很短', () => {
  const reducer = new PetReducer({ rosterSize: 3 })
  for (const [id, dir] of [['a', 'p1'], ['b', 'p2'], ['c', 'p3'], ['d', 'p4']]) {
    reducer.handle(withCwd(id, dir), { type: 'turn/start', seq: 1 })
  }
  assert.equal(reducer.roster().length, 4)
  const messages = reducer.handle(withCwd('a', 'p1'), { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'x' } })
  const rendered = messages.find((message) => message.kind === PetMessageKind.STATE)
  assert.equal(rendered.message, '4 个在跑')
  assert.match(rendered.detail, /\+1$/, '第四个用 +1 表示')
  assert.ok(rendered.message.length <= 12, `第一行要短，实际 ${rendered.message.length} 字`)
})

test('并行：单项目时恢复「项目 · 阶段」细节', () => {
  const reducer = new PetReducer()
  const a = withCwd('a', 'agent-mesh')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  const messages = reducer.handle(a, { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'c1' } })
  const state = messages.find((message) => message.kind === PetMessageKind.STATE)
  assert.match(state.message, /命令|执行/)
  assert.match(state.detail, /agent-mesh · 执行阶段/)
  assert.equal(state.parallel, undefined)
})

test('并行：会话销毁后主角换成剩下的项目', () => {
  const reducer = new PetReducer()
  const a = withCwd('a', 'agent-mesh')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  const settled = reducer.disposeSession(a)
  assert.deepEqual(statesOf(settled), [PetState.IDLE])
  assert.deepEqual(reducer.roster(), [])
})

/* ------------------------------------------------- 事件枚举与状态机 */

test('事件枚举：工具分类、需要提问的工具、回合原因归一化', () => {
  assert.equal(classifyTool('web_search'), 'searching')
  assert.equal(classifyTool('apply_patch'), 'editing')
  assert.equal(classifyTool('run_tests'), 'testing')
  assert.equal(classifyTool('bash'), 'commanding')
  assert.equal(classifyTool('whatever'), 'using-tool')

  assert.equal(asksUser('ask_user_question'), true)
  assert.equal(asksUser('exit_plan_mode'), true)
  assert.equal(asksUser('code_review'), false)
  assert.equal(asksUser('permission_scan'), false)

  assert.equal(turnEndKind({ data: { reason: { kind: 'completed' } } }), 'completed')
  assert.equal(turnEndKind({ data: { reason: { kind: 'weird' } } }), 'failed', '未知原因按失败处理')
  assert.equal(isKnownEvent('turn/start'), true)
  assert.equal(isKnownEvent('unknown/event'), false)
})

test('事件枚举：不认识的事件不参与状态判断', () => {
  assert.equal(normalize({ type: 'unknown/event', seq: 1 }), undefined)
  // request/header 之类只带展示信息、机器用不上的事件不该被归一化
  assert.equal(normalize({ type: 'request/header', seq: 1, data: { header: { config: { reasoningEffort: 'high' } } } }), undefined)
  assert.deepEqual(normalize({ type: 'turn/start', seq: 3 }), { kind: 'turn/start', seq: 3 })
})

test('事件枚举：工具调用带上 callId 与「要不要人类拍板」', () => {
  const call = normalize({ type: 'tool/call', seq: 2, data: { name: 'ask_user_question', callId: 'c9' } })
  assert.equal(call.tool, 'ask_user_question')
  assert.equal(call.callId, 'c9')
  assert.equal(call.asksUser, true)
  // 没有 callId 时按 seq 兜底，保证 openTools 的键唯一
  assert.equal(normalize({ type: 'tool/call', seq: 7, data: { name: 'bash' } }).callId, 'seq-7')
})

test('事件枚举：项目名截断，过长的目录名不会撑爆气泡', () => {
  const long = { cwd: '/home/dev/projects/a-very-long-project-name-here' }
  const name = projectName(long, {})
  assert.ok(name.length <= 14, `实际 ${name.length}`)
  assert.match(name, /…$/)
  assert.equal(projectName({ cwd: '/tmp/demo' }, {}), 'demo')
  assert.equal(sessionId({ header: { id: 'x' } }), 'x')
})

test('状态机：迁移表覆盖全部状态且目标合法', () => {
  const states = Object.values(PetState)
  for (const [from, table] of Object.entries(TRANSITIONS)) {
    assert.ok(states.includes(from), `非法起始状态 ${from}`)
    for (const [trigger, to] of Object.entries(table)) {
      assert.ok(Object.values(Trigger).includes(trigger), `非法触发 ${trigger}`)
      assert.ok(states.includes(to), `${from} --${trigger}--> 非法状态 ${to}`)
    }
  }
  assert.deepEqual(Object.values(PetState).sort(), [...new Set(Object.values(PetState))].sort())
})

test('状态机：等待确认期间来的新回合会把人等状态解除', () => {
  const machine = new ProjectStateMachine({ id: 's' })
  machine.consume({ kind: 'turn/start', seq: 1 }, 0)
  machine.consume({ kind: 'tool/call', seq: 2, tool: 'ask_user_question', callId: 'q', asksUser: true }, 0)
  assert.equal(machine.state, PetState.WAITING)
  machine.consume({ kind: 'user/message', seq: 3 }, 0)
  assert.notEqual(machine.state, PetState.WAITING, '用户已回复，不该继续停在等待')
})

test('状态机：回到 THINKING 时阶段标签跟着回落', () => {
  const machine = new ProjectStateMachine({ id: 's' })
  machine.consume({ kind: 'turn/start', seq: 1 }, 0)
  machine.consume({ kind: 'tool/call', seq: 2, tool: 'bash', callId: 'c', asksUser: false }, 0)
  machine.consume({ kind: 'tool/result', seq: 3, callId: 'c' }, 0)
  assert.equal(machine.state, PetState.THINKING)
  // 领域层只产出**语义键**，中文由展示层渲染（stageCopy）—— 所以这里断言键
  assert.equal(machine.stageKey, 'wrapping')
  assert.equal(stageCopy(machine.stageKey), '整理阶段')
  machine.consume({ kind: 'assistant/chunk', seq: 4 }, 0)
  assert.equal(machine.stageKey, 'analyzing', 'THINKING 阶段不该一直挂着旧阶段名')
  assert.equal(stageCopy(machine.stageKey), '分析阶段')
})

test('领域层不产出用户可见文案（依赖方向是"文案依赖领域"）', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  for (const file of ['src/state-machine.js']) {
    const source = readFileSync(join(process.cwd(), file), 'utf8')
    assert.ok(!source.includes('pet-copy.js'), `${file} 不该 import 文案层`)
    assert.ok(!/阶段'|待机'/.test(source), `${file} 里不该再硬编码中文文案`)
  }
  // 机器给的是键，渲染器给的是句子
  assert.equal(machineCopy({ group: 'thinking' }, 0), machineCopy({ group: 'thinking' }, 0))
  assert.ok(machineCopy({ activity: 'SEARCHING' }, 0).length > 0)
  assert.equal(stageCopy('unknown-key'), '处理阶段')
})

/* ---------------------------------------------------------- 完成通知 */

test('完成通知：正在查看的会话完成时不发通知，也不进入补发账本', () => {
  const reducer = new PetReducer()
  const current = session('viewed')
  reducer.handle(current, { type: 'turn/start', seq: 1 })
  const messages = reducer.handle(current,
    { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } },
    { viewedSessionId: 'viewed' })
  assert.equal(messages.some((message) => message.kind === 'notice'), false)
  assert.deepEqual(reducer.pendingNotices(), [])
  assert.equal(reducer.snapshot().some((message) => message.kind === 'notice'), false,
    '换 helper 时也不能补出已经被查看的完成提醒')
  assert.deepEqual(statesOf(messages), [PetState.SUCCESS], '任务状态正常更新')
  assert.ok(messages.some((message) => message.kind === 'pulse' && message.state === PetState.SUCCESS))
})

test('完成通知：只抑制正在查看会话的成功提醒，后台完成、出错和等待仍然通知', () => {
  for (const { id, reason, expected } of [
    { id: 'background', reason: 'completed', expected: PetState.SUCCESS },
    { id: 'viewed', reason: 'failed', expected: PetState.ERROR },
    { id: 'viewed', reason: 'blocked', expected: PetState.WAITING },
  ]) {
    const reducer = new PetReducer()
    const current = session(id)
    reducer.handle(current, { type: 'turn/start', seq: 1 })
    const messages = reducer.handle(current,
      { type: 'turn/end', seq: 2, data: { reason: { kind: reason } } },
      { viewedSessionId: 'viewed' })
    const notices = messages.filter((message) => message.kind === 'notice')
    assert.equal(notices.length, 1, `${id} / ${reason} 仍应通知`)
    assert.equal(notices[0].state, expected)
    assert.equal(notices[0].sessionId, id)
  }
})

test('完成通知：并行时也要发，且只在被查看后清除', () => {
  const reducer = new PetReducer()
  const sessionA = { id: 'session-a', cwd: '/tmp/project-a', title: '项目A' }
  const sessionB = { id: 'session-b', cwd: '/tmp/project-b', title: '项目B' }

  // A 先跑起来，B 后跑起来 → 主角是 B（A 完成时已不是焦点）
  reducer.handle(sessionA, { type: 'turn/start', seq: 1 })
  reducer.handle(sessionA, { type: 'step/start', seq: 2 })
  reducer.handle(sessionB, { type: 'turn/start', seq: 1 })
  reducer.handle(sessionB, { type: 'step/start', seq: 2 })

  // A 跑完：不在焦点，但必须发通知（否则用户看不到）
  const messages = reducer.handle(sessionA, { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } })
  const notices = messages.filter((message) => message.kind === 'notice')
  assert.equal(notices.length, 1, '非焦点项目跑完也要发通知')
  assert.equal(notices[0].state, 'SUCCESS')
  assert.ok(notices[0].id, '通知要带 id（用于精确清除）')
  assert.ok(notices[0].project, '通知要带项目名')
  assert.equal(notices[0].sessionId, 'session-a', '通知要带会话 id（点击时据此打开对话）')

  // 状态气泡被 B 抢走，通知仍然挂着
  assert.equal(reducer.pendingNotices().length, 1, '状态被抢走时通知仍在')
  assert.ok(messages.filter((message) => message.kind === 'state').length >= 1, '状态本身照常下发')

  // 回到 A 说话 = 已查看 → 清除
  const seen = reducer.handle(sessionA, { type: 'user/message', seq: 4 })
  const clears = seen.filter((message) => message.kind === 'notice-clear')
  assert.equal(clears.length, 1, '用户回到该项目后清掉通知')
  assert.equal(clears[0].reason, 'seen')
  assert.equal(reducer.pendingNotices().length, 0, '清完之后没有挂着的通知')

  // 点击关闭：原生端上报 interaction，宿主侧也要能清
  reducer.handle(sessionA, { type: 'turn/start', seq: 5 })
  reducer.handle(sessionA, { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } })
  const pending = reducer.pendingNotices()
  assert.equal(pending.length, 1, '再次完成又挂一条')
  assert.equal(reducer.dismissNotice(pending[0].id), true, '按 id 清除成功')
  assert.equal(reducer.pendingNotices().length, 0)
  assert.equal(reducer.dismissNotice('不存在的 id'), false, '清不存在的 id 返回 false')

  // 出错也发通知
  reducer.handle(sessionA, { type: 'turn/start', seq: 7 })
  const failed = reducer.handle(sessionA, { type: 'turn/end', seq: 8, data: { reason: { kind: 'failed' } } })
  const errorNotice = failed.filter((message) => message.kind === 'notice')
  assert.equal(errorNotice.length, 1, '出错同样发通知')
  assert.equal(errorNotice[0].state, 'ERROR')

  // 用户在 DSH 里打开这个会话（宿主 resume → session/created）→ 通知算已查看
  reducer.handle(sessionA, { type: 'turn/start', seq: 20 })
  reducer.handle(sessionA, { type: 'turn/end', seq: 21, data: { reason: { kind: 'completed' } } })
  reducer.handle(sessionB, { type: 'turn/start', seq: 20 })
  reducer.handle(sessionB, { type: 'turn/end', seq: 21, data: { reason: { kind: 'completed' } } })
  const beforeOpen = reducer.pendingNotices()
  assert.ok(beforeOpen.length >= 2, '两个会话都有挂着的通知')
  const forA = beforeOpen.filter((notice) => notice.id.includes('session-a')).length
  const opened = reducer.markSessionSeen('session-a')
  assert.equal(opened.length, forA, '被打开那个会话的通知全清（A 自己可能挂了多条）')
  assert.equal(opened[0].reason, 'opened')
  assert.ok(reducer.pendingNotices().every((notice) => !notice.id.includes('session-a')), 'A 的通知已清空')
  assert.ok(reducer.pendingNotices().length >= 1, '另一个会话（B）的通知还在')
  assert.equal(reducer.markSessionSeen('session-a').length, 0, '重复打开不会重复清')

  // 会话销毁 → 它挂着的通知一起清（用还有通知的 B 验证）
  const disposed = reducer.disposeSession(sessionB)
  assert.ok(disposed.some((message) => message.kind === 'notice-clear'), '会话销毁时清掉它的通知')
})

test('完成通知：每个项目最多挂 MAX 条，不会无限长', () => {
  const reducer = new PetReducer()
  const a = session('a')
  for (let index = 0; index < 8; index += 1) {
    reducer.handle(a, { type: 'turn/start', seq: index * 2 + 1 })
    reducer.handle(a, { type: 'turn/end', seq: index * 2 + 2, data: { reason: { kind: 'completed' } } })
  }
  assert.ok(reducer.pendingNotices().length <= 4, `实际 ${reducer.pendingNotices().length}`)
})

test('等待通知：会话卡在等你确认时也冒一条（气泡被别的项目占着也看得到）', () => {
  const reducer = new PetReducer()
  const sessionA = { id: 'session-a', cwd: '/tmp/project-a', title: '项目A' }
  const sessionB = { id: 'session-b', cwd: '/tmp/project-b', title: '项目B' }

  reducer.handle(sessionA, { type: 'turn/start', seq: 1 })
  // B 在跑 → 主角是 B，A 的状态进不了气泡；这正是不发通知就看不见的场景
  reducer.handle(sessionB, { type: 'turn/start', seq: 1 })
  reducer.handle(sessionB, { type: 'step/start', seq: 2 })

  const messages = reducer.handle(sessionA, {
    type: 'tool/call', seq: 2, data: { name: 'ask_user_question', callId: 'q1' },
  })
  const notices = messages.filter((message) => message.kind === 'notice')
  assert.equal(notices.length, 1, '等确认要发通知，而不是只改状态气泡')
  assert.equal(notices[0].state, PetState.WAITING)
  assert.equal(notices[0].sessionId, 'session-a', '点击时要据此打开对应对话')
  assert.match(notices[0].title, /等你确认/)
  assert.match(notices[0].detail, /project-a/, '第二行要带项目名')
  assert.match(notices[0].detail, /等待确认/, '第二行还要说清在等什么')
  assert.ok(notices[0].id.endsWith(':wait'), 'id 带 :wait 后缀，便于只撤这一条')

  // 在 WAITING 里再来一条文案更新（APPROVAL_REQUESTED 之类不会迁移状态）→ 不重复发
  const again = reducer.handle(sessionA, { type: 'assistant/chunk', seq: 3, data: { text: '…' } })
  assert.equal(again.filter((message) => message.kind === 'notice').length, 0, '停在等待里不该反复刷通知')
  assert.equal(reducer.pendingNotices().filter((n) => n.id.endsWith(':wait')).length, 1)
})

test('等待通知：离开等待就撤，且不误伤同会话的完成通知', () => {
  const reducer = new PetReducer()
  const a = session('a')

  // 先跑完一轮 → 挂一条完成通知（用户还没看）
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(a, { type: 'tool/call', seq: 2, data: { name: 'bash', callId: 'c1' } })
  reducer.handle(a, { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } })
  assert.equal(reducer.pendingNotices().length, 1)

  // 新一轮里卡在等确认 → 两条并存
  reducer.handle(a, { type: 'turn/start', seq: 4 })
  reducer.handle(a, { type: 'tool/call', seq: 5, data: { name: 'ask_user_question', callId: 'q1' } })
  assert.equal(reducer.pendingNotices().length, 2, '完成通知与等待通知各挂一条')

  // 用户批准/继续 → 只撤 :wait
  const resolved = reducer.handle(a, { type: 'tool/call', seq: 6, data: { name: 'bash', callId: 'c2' } })
  const clears = resolved.filter((message) => message.kind === 'notice-clear')
  assert.equal(clears.length, 1, '离开等待只撤一条')
  assert.ok(clears[0].id.endsWith(':wait'), '撤的是等待那条')
  assert.equal(clears[0].reason, 'resolved')
  const left = reducer.pendingNotices()
  assert.equal(left.length, 1, '完成通知还在')
  assert.ok(!left[0].id.endsWith(':wait'))

  // 用户回复也算离开等待（同时清掉整个项目的通知 = 已查看）
  reducer.handle(a, { type: 'turn/start', seq: 7 })
  reducer.handle(a, { type: 'turn/end', seq: 8, data: { reason: { kind: 'blocked' } } })
  assert.equal(reducer.pendingNotices().filter((n) => n.id.endsWith(':wait')).length, 1, '阻塞结束也算等确认')
  const replied = reducer.handle(a, { type: 'user/message', seq: 9 })
  assert.ok(replied.some((message) => message.kind === 'notice-clear'), '回复后等待通知撤掉')
  assert.equal(reducer.pendingNotices().length, 0)
})

test('通知账本：宿主自己发的通知也进账本（能清、能补发、受上限约束）', () => {
  const reducer = new PetReducer()
  const posted = reducer.postNotice({
    id: 'summary-progress:1', project: '今日总结', state: PetState.WORKING,
    title: '正在整理今天的对话…', detail: '生成完会在这里提示',
  })
  assert.equal(posted.kind, 'notice')
  assert.equal(reducer.pendingNotices().length, 1, '宿主通知要出现在账本里')
  assert.equal(reducer.dismissNotice('summary-progress:1'), true, '宿主通知也要清得掉（以前永远 false）')

  // 进度条 → 结果：clearNotice 返回该发的清消息
  reducer.postNotice({ id: 'p1', project: '今日总结', state: PetState.WORKING, title: 'a', detail: '' })
  const cleared = reducer.clearNotice('p1', 'done')
  assert.equal(cleared.kind, 'notice-clear')
  assert.equal(cleared.reason, 'done')
  assert.equal(reducer.clearNotice('p1', 'done'), undefined, '已经没了就不该再发一条清')

  // 上限：宿主通知也不能无限堆
  for (let index = 0; index < 8; index += 1) {
    reducer.postNotice({ id: `host:${index}`, project: '今日总结', state: PetState.SUCCESS, title: 't', detail: '' })
  }
  assert.ok(reducer.pendingNotices().length <= 4, `实际 ${reducer.pendingNotices().length}`)
})

test('通知补发：换 helper 时快照必须带上还挂着的通知', () => {
  const reducer = new PetReducer()
  const a = session('a')
  reducer.handle(a, { type: 'turn/start', seq: 1 })
  reducer.handle(a, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  reducer.postNotice({ id: 'host:1', project: '今日总结', state: PetState.SUCCESS, title: 't', detail: '' })

  const snapshot = reducer.snapshot()
  const notices = snapshot.filter((message) => message.kind === 'notice')
  assert.equal(notices.length, 2, `快照里应带上两条挂着的通知，实际 ${notices.length}`)
  assert.ok(notices.every((notice) => typeof notice.id === 'string' && notice.id.length > 0))
  assert.ok(snapshot.some((message) => message.kind === 'state'), '状态照旧要补')
})

test('通知：会话被淘汰时，它挂着的通知一起清（原生端不会留着孤儿通知）', () => {
  const reducer = new PetReducer({ maxSessions: 3 })
  const messages = []
  for (let index = 0; index < 6; index += 1) {
    const s = session(`s${index}`)
    reducer.handle(s, { type: 'turn/start', seq: 1 })
    messages.push(...reducer.handle(s, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } }))
  }
  const clears = messages.filter((message) => message.kind === 'notice-clear')
  assert.ok(clears.some((clear) => clear.reason === 'evicted'), '淘汰会话要补 notice-clear')
  // 账本里不该留下"已淘汰会话"的通知
  for (const notice of reducer.pendingNotices()) {
    assert.ok(reducer.projects.has(notice.sessionId) || notice.project === '今日总结',
      `孤儿通知：${notice.id}（会话 ${notice.sessionId} 已不在账本里）`)
  }
})

/* ------------------------------------------------- 子会话 = 父会话"进行中" */

test('子会话：父会话回合结束后，子任务还在跑 → 父项目显示进行中', () => {
  const reducer = new PetReducer()
  const parent = { header: { id: 'p1', cwd: '/tmp/proj', origin: 'human' }, cwd: '/tmp/proj' }
  const child = { header: { id: 'c1', parentSession: 'p1', origin: 'subagent', delegationDepth: 1, cwd: '/tmp/proj' }, cwd: '/tmp/proj' }

  reducer.handle(parent, { type: 'turn/start', seq: 1 })
  const done = reducer.handle(parent, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  assert.equal(done.find((message) => message.kind === 'state').state, PetState.SUCCESS, '父会话自己先跑完')

  const started = reducer.handle(child, { type: 'turn/start', seq: 1 })
  const state = started.find((message) => message.kind === 'state')
  assert.ok(state, '子会话开工要让父会话重新有状态可显示')
  assert.equal(state.state, PetState.WORKING, '有子任务在跑 = 进行中')
  assert.match(state.message, /子任务/)
  assert.match(state.detail, /子任务中/)
  assert.equal(reducer.focus().state, PetState.WORKING)
  assert.deepEqual(reducer.roster().map((entry) => [entry.state, entry.subagents]), [[PetState.WORKING, 1]])

  // 子会话结束 → 父会话回到自己的状态
  const finished = reducer.handle(child, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  assert.equal(finished.find((message) => message.kind === 'state').state, PetState.SUCCESS, '子任务跑完了就回父会话自己的状态')
  assert.equal(reducer.roster()[0].subagents, 0)
})

test('子会话：多个子任务，全部结束才算收工', () => {
  const reducer = new PetReducer()
  const parent = { header: { id: 'p1', cwd: '/tmp/proj', origin: 'human' }, cwd: '/tmp/proj' }
  const childA = { header: { id: 'c1', parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  const childB = { header: { id: 'c2', parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  reducer.handle(parent, { type: 'turn/start', seq: 1 })
  reducer.handle(parent, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  reducer.handle(childA, { type: 'turn/start', seq: 1 })
  reducer.handle(childB, { type: 'turn/start', seq: 1 })
  assert.equal(reducer.roster()[0].subagents, 2)

  reducer.handle(childA, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  assert.equal(reducer.focus().state, PetState.WORKING, '还有一个在跑就还是进行中')
  assert.equal(reducer.roster()[0].subagents, 1)

  reducer.handle(childB, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  assert.equal(reducer.roster()[0].subagents, 0)
})

test('子会话：销毁 / 静默超时 / 更急的状态都不该被"有子任务"盖掉', () => {
  let now = 1_000_000
  const reducer = new PetReducer({ now: () => now })
  const parent = { header: { id: 'p1', cwd: '/tmp/proj', origin: 'human' }, cwd: '/tmp/proj' }
  const child = { header: { id: 'c1', parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  reducer.handle(parent, { type: 'turn/start', seq: 1 })
  reducer.handle(parent, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  reducer.handle(child, { type: 'turn/start', seq: 1 })
  assert.equal(reducer.focus().state, PetState.WORKING)

  // ① 父会话自己在等人（WAITING 更急）→ 不该被改写
  //    （注意先让它回到 THINKING：SUCCESS 的停留态里没有 QUESTION 这条迁移）
  reducer.handle(parent, { type: 'turn/start', seq: 3 })
  const waiting = reducer.handle(parent, { type: 'tool/call', seq: 4, data: { name: 'ask_user_question', callId: 'q1' } })
  assert.equal(waiting.find((message) => message.kind === 'state').state, PetState.WAITING, '要人处理的状态优先')

  // ② 子会话被销毁 → 收工
  now += 1000
  reducer.handle(parent, { type: 'turn/start', seq: 5 })
  reducer.handle(parent, { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } })
  assert.equal(reducer.roster()[0].subagents, 1)
  reducer.disposeSession(child)
  assert.equal(reducer.roster()[0].subagents, 0, '子会话销毁 = 不跑了')

  // ③ 子会话崩了（没有 end 事件）→ 静默超时后自愈，不会永久钉在"进行中"
  const child2 = { header: { id: 'c2', parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  reducer.handle(child2, { type: 'turn/start', seq: 1 })
  assert.equal(reducer.roster()[0].subagents, 1)
  now += 11 * 60 * 1000
  const healed = reducer.tick(now)
  assert.equal(reducer.roster()[0].subagents, 0, '静默超过窗口就不再算在跑')
  assert.ok(healed.some((message) => message.kind === 'state'), 'tick 要把画面收回来')
})

test('子会话表：过期的子会话被真正删掉（不是每次读都过滤一遍、越攒越多）', () => {
  let now = 1_000_000
  const reducer = new PetReducer({ now: () => now })
  const parent = { header: { id: 'p1', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  const child = { header: { id: 'c1', parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  reducer.handle(parent, { type: 'turn/start', seq: 1 })
  reducer.handle(parent, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  reducer.handle(child, { type: 'turn/start', seq: 1 })
  assert.equal(reducer.childSessions.get('p1')?.size, 1)

  // 子会话崩了（没有 turn/end）→ 静默窗口过去之后要**从表里删掉**。
  // 旧实现是"读的时候过滤一遍、结果不写回"：显示对了，表却一直涨 ——
  // 16000 个累积子会话时单事件 3.9ms，而且永远不会降回来。
  now += 11 * 60 * 1000
  // 整理走 tick（宿主每秒一次）与"下一个子会话事件"两条路径；
  // roster() 只读 #childCount（O(1)）—— 这正是它便宜的原因
  reducer.tick(now)
  assert.equal(reducer.childSessions.get('p1'), undefined, '过期项必须写回删除，而不是每次读再过滤一次')
  assert.equal(reducer.roster()[0].subagents, 0)
})

test('子会话表：崩溃的子会话不会把表撑爆（有上限，丢最旧的）', () => {
  const reducer = new PetReducer({ now: () => 1_000_000 })
  const parent = { header: { id: 'p1', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  const child = (id) => ({ header: { id, parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' })
  reducer.handle(parent, { type: 'turn/start', seq: 1 })
  reducer.handle(parent, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })

  // 全是"开工了但没结束"：只靠静默过期，在被刷爆时会先涨到很大
  for (let i = 1; i <= 500; i += 1) reducer.handle(child(`c${i}`), { type: 'turn/start', seq: i })

  const table = reducer.childSessions.get('p1')
  assert.ok(table.size >= MAX_CHILDREN_PER_PARENT, `表要留着上限那么多，实际 ${table.size}`)
  assert.ok(table.size <= MAX_CHILDREN_PER_PARENT + 32, `表必须有界（上限 + 一点余量），实际 ${table.size}`)
  assert.ok(!table.has('c1'), '丢的是最旧的')
  assert.ok(table.has('c500'), '留的是最新的')
  assert.equal(reducer.roster()[0].subagents, table.size, 'roster 的数字就是表的大小（O(1) 读，不重算）')

  // 到顶之后又来事件：单事件成本不该随累积量增长（旧实现每来一个就排一次序）
  const started = process.hrtime.bigint()
  for (let i = 501; i <= 3000; i += 1) reducer.handle(child(`c${i}`), { type: 'turn/start', seq: i })
  const perEvent = Number(process.hrtime.bigint() - started) / 1e6 / 2500 * 1000
  assert.ok(perEvent < 50, `到顶后单事件成本要有界（实测 ${perEvent.toFixed(1)}µs/事件）`)
})

test('子会话表：淘汰别的项目时，不该把不相干父会话的子任务追踪一起抹掉', () => {
  const reducer = new PetReducer({ now: () => 1_000_000, maxSessions: 2 })
  const parent = (id) => ({ header: { id, cwd: `/p/${id}` }, cwd: `/p/${id}` })
  const child = (id, parentId, seq = 1) => ({ header: { id, parentSession: parentId, origin: 'subagent', cwd: `/p/${parentId}` }, cwd: `/p/${parentId}` })
  const idle = (id, seq) => {
    reducer.handle(parent(id), { type: 'turn/start', seq })
    reducer.handle(parent(id), { type: 'turn/end', seq: seq + 1, data: { reason: { kind: 'completed' } } })
  }

  // 淘汰规则：优先最久没动过的。先造 p2（最老）→ 再造 p1（它因为有子任务事件，touchedAt 更新）
  idle('p2', 10)
  idle('p1', 1)
  reducer.handle(child('c1', 'p1'), { type: 'turn/start', seq: 1 })
  assert.equal(reducer.childSessions.get('p1')?.size, 1)

  idle('p3', 20) // 顶爆容量 → 淘汰的是最老的 p2
  assert.ok(!reducer.childSessions.has('p2'), '被淘汰的项目自己的子表要清掉')
  assert.equal(
    reducer.childSessions.get('p1')?.size, 1,
    '淘汰**别的**项目时，不相干父会话的子任务追踪必须留着（以前这里是整表 `new Map()`，一淘汰就全抹平）',
  )

  // 轮到 p1 自己被淘汰时，只该清它自己那一份
  reducer.handle(child('c2', 'p3'), { type: 'turn/start', seq: 1 })
  assert.equal(reducer.childSessions.get('p3')?.size, 1)
  idle('p4', 30)
  assert.ok(!reducer.childSessions.has('p1'), 'p1 被淘汰了，它自己的子表该清掉')
  assert.equal(reducer.childSessions.get('p3')?.size, 1, 'p3 还在，不该被牵连')
})

test('子会话：打开"含子 Agent"时，子会话自己占一格，父会话不再重复显示在跑', () => {
  const reducer = new PetReducer({ includeSubagents: true })
  const parent = { header: { id: 'p1', cwd: '/tmp/proj', origin: 'human' }, cwd: '/tmp/proj' }
  const child = { header: { id: 'c1', parentSession: 'p1', origin: 'subagent', cwd: '/tmp/proj' }, cwd: '/tmp/proj' }
  reducer.handle(parent, { type: 'turn/start', seq: 1 })
  reducer.handle(parent, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  reducer.handle(child, { type: 'turn/start', seq: 1 })
  const roster = reducer.roster()
  assert.equal(roster.length, 2, '子会话自己是独立一格')
  assert.equal(roster.find((entry) => entry.id === 'p1').subagents, 0, '父会话不重复计这份工作')
})

test('子会话：没有父会话的隐藏会话（比如日报自己跑的）不会凭空造出一个项目', () => {
  const reducer = new PetReducer()
  // 插件跑日报用的隐藏会话：origin=subagent，但没有 parentSession
  const hidden = { header: { id: 'assistant-review-1', cwd: '/tmp/proj', origin: 'subagent' }, cwd: '/tmp/proj' }
  assert.deepEqual(reducer.handle(hidden, { type: 'turn/start', seq: 1 }), [], '不该产出任何消息')
  assert.equal(reducer.roster().length, 0, '也不该凭空多出一个"进行中"的项目')
  assert.equal(reducer.focus(), undefined)
})
