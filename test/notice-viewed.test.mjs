/**
 * 「用户正在看这个会话」的通知抑制语义：真实 mountPet + 真实 VIEWED 端点 + 假 helper。
 *
 * 这里观察的是**宿主这一侧**的账本与 turn 事件处理，不读下发给 helper 的消息：
 *   · 客户端（知道当前会话）→ HTTP `/viewed` → 宿主句柄 `pet.viewed()`；
 *   · reducer 账本（既有通知要立刻清）与会话级状态（后续 SUCCESS 还发不发）；
 *   · helper 生命周期（关掉再启用会重建 reducer，记住的状态不能丢）。
 * 单测 reducer 只能证明"这一次清掉了几条"，证明不了"接下来还会不会响"。
 *
 * 行为契约（见 `pet.viewed`）：
 *   · `viewed(sessionId)`：清掉该会话既有通知，并**持续抑制**它后续的 SUCCESS 完成通知；
 *   · `viewed(null)`：用户离开 DSH / 关闭了当前会话 → 恢复完成通知；
 *   · 切到另一个会话：只抑制新会话，旧会话的完成照常提醒；
 *   · ERROR / WAITING 通知照常（用户需要被叫去处理，不能因为"在看"就吞掉）；
 *   · `session/created` 仍然只是**一次性**清通知，不等于用户正在看；
 *   · `enabled=false` 时也要记住 viewed，启用（会重建 reducer）之后生效。
 *
 * 不拉真 helper：用 fakeHelper 起一个只会 ready 的 Node 子进程（见 pet-harness），
 * 只用它让 mountPet 真正跑起来；下发给 helper 的协议消息不在本文件的观察范围内。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mountPet } from '../src/pet.js'
import { createConfigHandler, VIEWED_ENDPOINT } from '../src/pet-endpoint.js'
import { createMemoryScope, defaults } from '../src/pet-settings.js'
import { fakeRequest, fakeResponse } from './helpers/http.mjs'
import { fakeHelper, fakePetContext, helperTuning, quietLogger, waitFor } from './helpers/pet-harness.mjs'

/** 假 helper：只负责"活着 + ready"，用例自己通过真实 mountPet 走宿主这一侧。 */
const IDLE_HELPER = `
process.stdout.write(JSON.stringify({ v: 1, kind: 'ready' }) + '\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', () => {})
`

function sessionOf(id) {
  return { header: { id, origin: 'human' }, cwd: `/tmp/${id}`, id }
}

/**
 * 起一套真插件（mountPet）+ 真端点 handler + 假 helper。
 *
 * 不直接用 index.js：这里要拿到 `pet` 句柄喂会话事件、也要按需改 settings，
 * 装配层（index.js）的接线由 plugin.test.mjs 管。
 */
function createHarness(initial = {}) {
  const helper = fakeHelper(IDLE_HELPER)
  const { ctx, listeners } = fakePetContext()
  const settings = createMemoryScope({ ...defaults, ...initial })
  const pet = mountPet({
    ctx,
    settings,
    eventCtx: ctx,
    logger: quietLogger,
    tuning: helperTuning(helper.script),
  })
  const handler = createConfigHandler(settings, () => pet, quietLogger)

  /** 按会话各自递增 seq（通知 id 是 `会话:seq`，重复 seq 会造出同 id 的两条）。 */
  const seqs = new Map()
  const emit = (id, event) => {
    const seq = (seqs.get(id) ?? 0) + 1
    seqs.set(id, seq)
    for (const listener of listeners.get('session/event') ?? []) {
      listener(sessionOf(id), { seq, ...event })
    }
  }

  return {
    helper,
    settings,
    listeners,
    pet,
    handler,
    start: (id) => emit(id, { type: 'turn/start' }),
    complete: (id) => emit(id, { type: 'turn/end', data: { reason: { kind: 'completed' } } }),
    fail: (id) => emit(id, { type: 'turn/end', data: { reason: { kind: 'failed' } } }),
    ask: (id) => emit(id, { type: 'approval/asked', data: { id: `ask-${id}`, toolName: 'ask-user' } }),
    reply: (id) => emit(id, { type: 'user/message' }),
    /** `session/created` = 会话第一次载入内存（DSH 每个会话只发一次）。 */
    announce: (id) => {
      for (const listener of listeners.get('session/created') ?? []) listener(sessionOf(id))
    },
    close() {
      pet.stop()
      helper.cleanup()
    },
  }
}

/** 当前账本里属于这个会话的通知。 */
function noticesFor(pet, id) {
  return pet.notices().filter((notice) => notice.sessionId === id)
}

/** 走真实端点上报"用户正在看这个会话"（null = 离开）。 */
async function reportViewed(handler, sessionId) {
  const response = fakeResponse()
  await handler(fakeRequest({ method: 'POST', url: VIEWED_ENDPOINT, body: { sessionId } }), response)
  return { status: response.state.status, body: JSON.parse(response.state.body) }
}

test('查看会话：清掉已有通知，后续完成不再提醒；切到别的会话后旧会话照常提醒', async () => {
  const harness = createHarness()
  try {
    assert.ok(await waitFor(() => harness.pet.isRunning), '假 helper 应该起来了')

    // 基线：A 跑完一轮 → 挂一条完成通知；B 也完成一条（用来验证"只清自己的"）
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 1, '基线失败：完成本就该提醒')
    harness.start('session-b')
    harness.complete('session-b')
    assert.equal(noticesFor(harness.pet, 'session-b').length, 1)

    // 用户点进 A：A 的既有通知立刻清掉，B 的通知不动，并记住"正在看 A"
    const viewed = await reportViewed(harness.handler, 'session-a')
    assert.equal(viewed.status, 200)
    assert.equal(viewed.body.cleared, 1, '端点要把"清掉了几条"如实回报')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, '已经看过的会话不该继续挂着通知')
    assert.equal(noticesFor(harness.pet, 'session-b').length, 1, '查看 A 不该顺手清掉别的会话的通知')

    // A 再跑完一轮：不该再提醒（用户就在这个会话里）
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, '正在看的会话还在弹完成通知')

    // 另一个会话完成：照常提醒（抑制只针对当前会话，不是"全局静音"）
    harness.start('session-b')
    harness.complete('session-b')
    assert.equal(noticesFor(harness.pet, 'session-b').length, 2, '没在看的会话完成时必须提醒')

    // 用户切到 B：B 的通知清掉、后续完成被抑制；A 已经不在前台，完成照常提醒
    const switched = await reportViewed(harness.handler, 'session-b')
    assert.equal(switched.status, 200)
    assert.equal(noticesFor(harness.pet, 'session-b').length, 0)
    harness.start('session-b')
    harness.complete('session-b')
    assert.equal(noticesFor(harness.pet, 'session-b').length, 0, '切过去的会话也应当被持续抑制')
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 1, '切走之后旧会话的完成必须恢复提醒')
  } finally {
    harness.close()
  }
})

test('离开 DSH：viewed(null) 之后完成通知恢复', async () => {
  const harness = createHarness()
  try {
    assert.ok(await waitFor(() => harness.pet.isRunning))

    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 1)

    harness.pet.viewed('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, '进入会话时先清通知')

    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, '正在看时完成通知应被抑制')

    // 用户离开 DSH / 关掉当前会话：客户端会上报 sessionId=null
    const left = await reportViewed(harness.handler, null)
    assert.equal(left.status, 200, 'null 是合法的"离开"上报，不该被端点拒掉')
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 1, '离开之后完成通知必须恢复')
  } finally {
    harness.close()
  }
})

test('查看中的会话：ERROR / WAITING 通知照常提醒，只有 SUCCESS 被抑制', async () => {
  const harness = createHarness()
  try {
    assert.ok(await waitFor(() => harness.pet.isRunning))
    harness.pet.viewed('session-a')

    // 等用户确认：必须提醒（"在看"不代表用户已经处理了审批）
    harness.ask('session-a')
    assert.equal(
      noticesFor(harness.pet, 'session-a').some((notice) => notice.state === 'WAITING'),
      true,
      'WAITING 通知被"正在看"吞掉了',
    )
    harness.reply('session-a') // 答复后催办撤销
    assert.equal(noticesFor(harness.pet, 'session-a').some((notice) => notice.state === 'WAITING'), false)

    // 出错：也要提醒
    harness.start('session-a')
    harness.fail('session-a')
    assert.equal(
      noticesFor(harness.pet, 'session-a').some((notice) => notice.state === 'ERROR'),
      true,
      'ERROR 通知被"正在看"吞掉了',
    )

    // 同一会话跑完：只有 SUCCESS 被抑制，账本里不该多出完成通知
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(
      noticesFor(harness.pet, 'session-a').some((notice) => notice.state === 'SUCCESS'),
      false,
      '正在看的会话不该新增 SUCCESS 完成通知',
    )
  } finally {
    harness.close()
  }
})

test('session/created 只清一次通知，不能被当成"正在看"', async () => {
  const harness = createHarness()
  try {
    assert.ok(await waitFor(() => harness.pet.isRunning))

    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 1)

    // 会话第一次载入内存：清掉既有通知（一次性）
    harness.announce('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, 'session/created 仍要清掉既有通知')

    // 但它不是"用户还在看"：下一轮完成必须重新提醒
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(
      noticesFor(harness.pet, 'session-a').length,
      1,
      'session/created 被误当成持续查看状态了（后续完成通知被静默吞掉）',
    )
  } finally {
    harness.close()
  }
})

test('禁用时上报的"正在看"要记住：启用 / 重建 reducer 之后仍然生效', async () => {
  const harness = createHarness({ enabled: false })
  try {
    assert.equal(harness.pet.isRunning, false, 'enabled=false 时不该起 helper')

    // helper 没起来时用户就在 DSH 里看 A：端点照常收下，状态要留在宿主侧
    const viewed = await reportViewed(harness.handler, 'session-a')
    assert.equal(viewed.status, 200)
    assert.equal(viewed.body.cleared, 0, '没有账本时清不掉任何通知，但不该报错')

    await harness.settings.update({ enabled: true })
    assert.ok(await waitFor(() => harness.pet.isRunning), '启用后 helper 应该起来')

    // 新的 reducer 是空账本：A 完成时仍要记得"用户在看 A"
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, '禁用期间记住的 viewed 启用后丢了')

    // 控制组：B 完成照常提醒（证明不是整条通知链路没工作）
    harness.start('session-b')
    harness.complete('session-b')
    assert.equal(noticesFor(harness.pet, 'session-b').length, 1, '启用后通知链路必须正常')

    // 再禁用 / 启用一次（stopProcess 会重建 reducer）：viewed 状态仍然要记住
    await harness.settings.update({ enabled: false })
    assert.equal(harness.pet.isRunning, false)
    await harness.settings.update({ enabled: true })
    assert.ok(await waitFor(() => harness.pet.isRunning))

    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 0, '重建 reducer 后 viewed 状态丢了')

    // 直到用户真的离开当前会话，A 才恢复提醒
    harness.pet.viewed(null)
    harness.start('session-a')
    harness.complete('session-a')
    assert.equal(noticesFor(harness.pet, 'session-a').length, 1, 'viewed(null) 之后必须恢复提醒')
  } finally {
    harness.close()
  }
})
