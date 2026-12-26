/**
 * pet-reducer.js —— 多项目视图：把 N 个会话的状态机汇总成宠物要说的话。
 *
 * 分工很清楚：
 *   · events.js          一条 DSH 事件是什么
 *   · state-machine.js   单个项目因此变成什么状态
 *   · 本文件             此刻宠物该以谁为主角、气泡两行分别说什么
 *
 * 双行气泡：
 *   第一行 headline —— 单项目时说当前动作；多项目时只说「几个在跑、几个等你」
 *   第二行 detail   —— 单项目说 项目·进度·阶段；多项目说 每个项目 名字+图标
 * 两行都很短，因为桌面气泡只有 ~448px 宽。
 */

import { PetMessageKind, PetState, createMessage } from './protocol.js'
import { SessionEventKind, isSubagent, normalize, parentSessionId, projectName, sessionId } from './events.js'
import { HOLD_MS, ProjectStateMachine } from './state-machine.js'
import { machineCopy, noticeCopy, parallelHeadline, rosterLine, singleDetail, stageCopy, statusCopy } from './pet-copy.js'

/** 选主角的优先级：等你的最优先，其次出错，再是在干活的（键必须覆盖全部状态）。 */
export const PRIORITY = Object.freeze({
  [PetState.WAITING]: 60,
  [PetState.ERROR]: 50,
  [PetState.WORKING]: 30,
  [PetState.THINKING]: 20,
  [PetState.SUCCESS]: 15,
  [PetState.IDLE]: 0,
})

/** 「在跑」的判定（用于并行计数）：正在思考/干活/等人都算有事在做。 */
const ACTIVE_STATES = new Set([PetState.THINKING, PetState.WORKING, PetState.WAITING])

/**
 * 「必须立刻让位」的优先级线：等人类拍板 / 出错。
 * 比它低的（思考/干活/完成）都走"主角停留时间"，避免来回抖。
 */
const URGENT_PRIORITY = 50

/**
 * 子会话的哪些事件算"在干活"。
 *
 * 只挑"确实推进了工作"的几类：回合开始、步骤推进、工具调用/结束、待办更新、审批。
 * `turn/end` 单独处理 —— 它是"跑完了"，任何结束原因（含 blocked）都该让父会话收工。
 */
const CHILD_WORK_KINDS = new Set([
  SessionEventKind.TURN_START,
  SessionEventKind.STEP_START,
  SessionEventKind.ASSISTANT_CHUNK,
  SessionEventKind.ASSISTANT_MESSAGE,
  SessionEventKind.TOOL_CALL,
  SessionEventKind.TOOL_RESULT,
  SessionEventKind.TODO_WRITE,
  SessionEventKind.APPROVAL_ASKED,
  SessionEventKind.APPROVAL_DECIDED,
])

/**
 * 子会话多久没动静就不再算"在跑"。
 *
 * 子会话正常结束时会有 `turn/end`（我们据此摘掉它）；但它也可能崩了/被杀 ——
 * 那就永远等不到 end，父会话会被永久钉在"进行中"。所以给一个静默窗口兜底。
 */
const CHILD_STALE_MS = 10 * 60 * 1000
/** 跨设备远端任务心跳静默多久自动回落（防止客户端关闭后宠物永久卡在 WORKING）。 */
const REMOTE_TASK_STALE_MS = 120 * 1000

/**
 * 每个父会话最多记多少个子会话（超出丢最旧的）。
 * 子会话崩溃时不会有 turn/end，光靠静默过期在被刷爆时依然会先涨到很大。
 */
export const MAX_CHILDREN_PER_PARENT = 256

/**
 * 超出上限后**多攒一点再裁**（裁到上限）。
 *
 * 为什么留余量：到顶之后每来一个新子会话就排一次序（257 个键），单事件成本从
 * 6.3µs 涨到 7.8µs；留 32 个余量之后，裁剪是每 33 次才发生一次（摊还 O(1)），
 * 而且一次丢掉的是"最旧的 1 个"变成"最旧的 33 个"—— 反正它们都早过期了。
 */
const CHILD_CAP_SLACK = 32

/**
 * 同一父会话的子表最多多久整理一次（毫秒）。
 *
 * 为什么不是"每次事件都整理"：整理是 O(子表大小)，而 assistant/chunk 这种流式事件
 * 每秒能来上千条 —— 每条都整理就是 O(n²)（实测 16000 个累积子会话时单事件 3.9ms）。
 * 摊到每秒一次之后，单事件成本与该父会话的历史累积量无关。
 */
const CHILD_PRUNE_INTERVAL_MS = 1000

/**
 * 主角最短停留时间（毫秒）。
 *
 * 为什么需要：两个会话**同时**在干活时，每个事件都会重算主角 ——
 * 谁最后更新谁赢，于是两边的 `tool/call`、`assistant/chunk` 交替进来，
 * 主角就**每条事件翻转一次**。宠物表现为：素材在两张图之间来回换，
 * 而每张图宽高不同 → 窗口宽度跟着变 → 看起来就是"人在原地闪"。
 *
 * 所以：同为"活跃但不等你"的项目之间，主角至少停这么久才换；
 * 但「等你确认 / 出错」可以立刻抢，因为那是要人处理的事。
 */
const FOCUS_DWELL_MS = 3000

/**
 * 每个项目最多挂几条通知（钉在宠物上方直到被查看）。
 *
 * **容量与过期是两侧各管一段，靠"谁丢谁上报"对齐**（不是两边各有一份私有规则）：
 *   · 这里的 4 是**宿主账本**的每会话上限：挤掉最旧的一条时立刻补 `notice-clear`（capacity）；
 *   · 原生侧 `PetAnimation.maxNotices = 3` 是**全局显示**上限、`noticeTtlMs = 20min` 是兜底过期，
 *     它丢任何一条都会回报 `interaction{action:'notice-dropped', ids}`，宿主据此清账本；
 *   · 会话被淘汰（#evictOthers）时，它挂着的通知一起补 `notice-clear`（evicted）。
 * 对账口径见 test/notice-reconcile.test.mjs：同一段通知流跑完，两侧"还挂着几条"必须相等。
 */
const MAX_NOTICES = 4

/**
 * 「等你确认」通知的 id 后缀。
 *
 * 一个会话最多挂一条（重复进入 WAITING 会覆盖同 id），离开 WAITING 就撤。
 * 之所以按会话而不是按次数发：用户需要知道的是"**哪个**会话在等我"，
 * 而不是"它问了第几次" —— 后者会刷满通知层。
 */
const WAITING_NOTICE_SUFFIX = ':wait'

/**
 * 通知的**唯一构造器**：生产端、探针、自检都用它。
 *
 * 以前探针与自检各手抄一份字面量，生产端加 `sessionId` 时它们没跟上 ——
 * 于是"点通知切到该会话"这条真实路径在探针里永远走不到（原生端没有 sessionId
 * 只能当成"已查看"）。字段只有一处定义就不会再漂。
 */
/** 状态机的语义键 → 气泡文案（领域不产出用户可见字符串，渲染在这里发生）。 */
function machineMessage(machine) {
  return machineCopy(machine.copy, machine.seq)
}

function machineStage(machine) {
  return stageCopy(machine.stageKey)
}

export function noticeMessage({ id, project, state, title, detail, action, sessionId, createdAt } = {}) {
  const payload = { id, project, state, title, detail }
  if (action !== undefined) payload.action = action
  if (sessionId !== undefined) payload.sessionId = sessionId
  if (createdAt !== undefined) payload.createdAt = createdAt
  return createMessage(PetMessageKind.NOTICE, payload)
}

export class PetReducer {
  /**
   * @param {{ includeSubagents?: boolean, maxSessions?: number, rosterSize?: number }} [options]
   *   rosterSize：第二行最多列几个项目（超出显示 +N）
   */
  constructor({ includeSubagents = false, maxSessions = 64, rosterSize = 3, focusDwellMs = FOCUS_DWELL_MS, now = Date.now } = {}) {
    this.includeSubagents = includeSubagents === true
    this.maxSessions = maxSessions
    this.rosterSize = rosterSize
    /** 主角最短停留时间（测试可注入 0 恢复"每次都重选"） */
    this.focusDwellMs = focusDwellMs
    this.now = now
    /** 当前主角的 id 与它上台的时刻（见 FOCUS_DWELL_MS 的说明） */
    this.focusId = undefined
    this.focusSinceAt = 0
    /** @type {Map<string, { machine: ProjectStateMachine, subagent: boolean, project?: string, touchedAt: number, notices: object[] }>} */
    this.projects = new Map()
    /**
     * 宿主自己产生的通知（日报进度/结果/失败）也进同一份账本。
     *
     * 以前这三条走 `send()` 直发、不进任何账本：于是它们不受条数上限约束、
     * `dismissNotice()` 永远返回 false、换 helper 也不会补发 ——
     * "通知由谁持有、谁清得掉"被拆成了两半。
     */
    this.hostNotices = []
    /** 淘汰项目时欠下的一批清通知（由 #entry 触发，handle 开头补发） */
    this.evictionQueue = []
    /**
     * 每个父会话的子会话：`parentSession` → Map<childId, 最近一次活动时刻>。
     *
     * 为什么要它：子会话默认不占宠物一格，但它的活动必须让父会话"看起来在跑" ——
     * 否则父会话的回合结束后气泡就回到待机，而桌面上其实还有子任务在干活。
     * 用 Map 而不是计数：同一条子会话重复事件不会重复计，`turn/end` 也只减一次；
     * 记时刻是为了**静默过期**（子会话没有 end 事件就崩了时，不能把父会话永久钉在"进行中"）。
     */
    this.childSessions = new Map()
    /** 每个父会话上次整理子表（剔静默过期项）的时刻 */
    this.childPrunedAt = new Map()
    /** 由星河启智客户端上报的跨设备远端运行中任务 ID 集合（绝不覆盖本机实时 session/event 持有的会话）。 */
    this.remoteTaskIds = new Set()
    this.clock = 0
    this.lastSignature = undefined
  }

  setIncludeSubagents(value) {
    const next = value === true
    if (next === this.includeSubagents) return []
    this.includeSubagents = next
    // 子会话自己占一格时，就不该再让父会话替它"显示在跑"（否则同一份工作被数两次）
    this.childSessions = new Map()
    /** 每个父会话上次整理子表（剔静默过期项）的时刻 */
    this.childPrunedAt = new Map()
    if (!next) {
      for (const [id, entry] of this.projects) {
        if (entry.subagent) this.projects.delete(id)
      }
    }
    return this.#render({ force: true })
  }

  /** 消费一条 DSH 会话事件，返回要下发给原生端的消息。 */
  handle(session, event, { viewedSessionId } = {}) {
    const normalized = normalize(event)
    if (!normalized) return []
    const sid = sessionId(session)
    if (sid && this.remoteTaskIds.has(sid)) {
      // 本机事件总线开始产出该会话的真实事件时，立即将所有权交还本机状态机
      this.remoteTaskIds.delete(sid)
    }
    const subagent = isSubagent(session)
    // 子会话默认不占一格，但要把"我还在跑"记到父会话头上
    if (subagent && !this.includeSubagents) return this.#trackChild(session, normalized)

    const evicted = this.#drainEvictions()
    const entry = this.#entry(session, subagent)
    entry.remote = false
    entry.touchedAt = ++this.clock
    entry.project = projectName(session, event) ?? entry.project

    const outcome = entry.machine.consume(normalized, this.now())
    if (!outcome.changed) return [...evicted]

    const messages = [...evicted, ...this.#render()]
    const isFocus = this.#focus() === entry

    // 工具报错：不改耐久状态，只闪一下「出问题了」，让主人立刻注意到
    if (normalized.kind === SessionEventKind.TOOL_RESULT && normalized.error && isFocus) {
      messages.push(createMessage(PetMessageKind.PULSE, {
        state: PetState.ERROR,
        ttlMs: 1800,
        message: statusCopy('toolError', normalized.seq ?? 0),
        resumeState: entry.machine.state,
      }))
    }

    // 庆祝/报错用脉冲表达：原生端按 ttl 自动回落，宿主不必再追一条。
    // 注意：脉冲**只在它是主角时**发 —— 否则会跟别人的状态打架。
    if (outcome.pulse && isFocus) {
      messages.push(createMessage(PetMessageKind.PULSE, {
        state: outcome.pulse.state,
        ttlMs: outcome.pulse.holdMs ?? HOLD_MS[outcome.pulse.state] ?? 2000,
        message: machineMessage(entry.machine),
        resumeState: PetState.IDLE,
      }))
    }

    // 完成通知独立于宠物主角；用户正在前台查看的会话无需额外提醒。
    // 其他会话完成以及出错时仍然通知，宠物状态与庆祝动画照常更新。
    if (outcome.pulse
      && !(outcome.pulse.state === PetState.SUCCESS && entry.machine.id === viewedSessionId)) {
      const state = outcome.pulse.state
      // 通知第二行：项目 + 当时的任务/阶段（状态机有就带上，没有就只报项目）
      const copy = noticeCopy(state, {
        project: entry.project,
        detail: entry.machine.task ?? machineStage(entry.machine),
      })
      const notice = {
        id: `${entry.machine.id}:${normalized.seq ?? this.clock}`,
        // 会话 id 单独带一份：原生端点击通知时要拿它去打开对应会话
        // （id 里虽然也含它会话 id，但那是 `会话:seq` 的复合串，不该让原生端去拆）
        sessionId: entry.machine.id,
        project: entry.project ?? '会话',
        state,
        title: copy.title,
        detail: copy.detail,
        createdAt: Date.now(),
      }
      messages.push(...this.#rememberNotice(entry, notice))
    }

    // 「等你确认」：也走通知层，且不看焦点。
    //
    // 和完成通知的区别在于**它还没结束**：那个会话卡在 WAITING 不动，
    // 用户在别的窗口里干活时，光看状态气泡是发现不了的（气泡可能正被别的项目占着），
    // 所以这里也要冒一条，并且点一下能跳到那个对话。
    // 只在**真的迁移进** WAITING 时发（`from` 只在真迁移上出现）——
    // 否则在 WAITING 里每来一条文案更新都会重发一条。
    if (outcome.changed && outcome.from !== undefined && outcome.from !== PetState.WAITING
      && outcome.state === PetState.WAITING) {
      const copy = noticeCopy(PetState.WAITING, {
        project: entry.project,
        detail: machineStage(entry.machine),
      })
      const notice = {
        id: `${entry.machine.id}${WAITING_NOTICE_SUFFIX}`,
        sessionId: entry.machine.id,
        project: entry.project ?? '会话',
        state: PetState.WAITING,
        title: copy.title,
        detail: copy.detail,
        createdAt: Date.now(),
      }
      messages.push(...this.#rememberNotice(entry, notice))
    }

    // 离开 WAITING = 用户回复/批准了，或者它自己接着跑了 → 这条催办没意义了。
    // 只撤 `:wait` 那条，同会话可能同时挂着完成通知，别误伤。
    if (outcome.changed && outcome.from === PetState.WAITING && outcome.state !== PetState.WAITING) {
      messages.push(...this.#clearWaitingNotice(entry, 'resolved'))
    }

    // 用户又在这个项目里说话了 → 说明他看过这个项目了，清掉它的通知
    if (normalized.kind === SessionEventKind.USER_MESSAGE && entry.notices.length) {
      messages.push(...this.#clearNotices(entry, 'seen'))
    }

    return messages
  }

  /** 会话销毁：移除项目，重新选主角，并清掉它的通知。 */
  disposeSession(session) {
    const id = sessionId(session)
    const entry = this.projects.get(id)
    const messages = []
    if (entry) messages.push(...this.#clearNotices(entry, 'disposed'))
    if (this.projects.delete(id)) messages.push(...this.#render({ force: true }))

    // 子会话被销毁 = 它不再跑了：父会话的"进行中"要跟着收
    const parentId = parentSessionId(session)
    const children = parentId ? this.childSessions.get(parentId) : undefined
    if (children?.delete(id)) {
      if (children.size === 0) this.childSessions.delete(parentId)
      messages.push(...this.#render({ force: true }))
    }
    return messages
  }

  /**
   * 用户在 DSH 里**打开了这个会话** = 已查看 → 清掉它挂着的通知。
   *
   * 这是唯一判据：客户端打开会话 → 宿主把会话 resume 进内存 → `session/created`
   * 带着这个 id 发出。
   */
  markSessionSeen(sessionId) {
    const entry = this.projects.get(sessionId)
    if (!entry?.notices.length) return []
    return this.#clearNotices(entry, 'opened')
  }

  /**
   * 宿主自己发一条通知（日报进度、结果、失败提示）：进同一份账本，
   * 于是它同样受上限约束、同样能被 dismissNotice 清掉、换 helper 时同样会补发。
   */
  postNotice(payload) {
    const message = noticeMessage({ createdAt: Date.now(), ...payload })
    this.hostNotices = this.hostNotices.filter((notice) => notice.id !== message.id)
    this.hostNotices.push(message)
    if (this.hostNotices.length > MAX_NOTICES) this.hostNotices.shift()
    return message
  }

  /** 清掉宿主自己发的一条（返回该发的 clear 消息；没这条就返回 undefined）。 */
  clearNotice(id, reason = 'cleared') {
    const before = this.hostNotices.length
    this.hostNotices = this.hostNotices.filter((notice) => notice.id !== id)
    if (this.hostNotices.length === before) return undefined
    return createMessage(PetMessageKind.NOTICE_CLEAR, { id, reason })
  }

  /** 用户点击了宠物上的某条通知（原生端上报）→ 清掉它。 */
  dismissNotice(id) {
    for (const entry of this.projects.values()) {
      const index = entry.notices.findIndex((notice) => notice.id === id)
      if (index >= 0) {
        entry.notices.splice(index, 1)
        return true
      }
    }
    const before = this.hostNotices.length
    this.hostNotices = this.hostNotices.filter((notice) => notice.id !== id)
    return this.hostNotices.length !== before
  }

  /** 当前挂着的通知（含宿主自己发的那些）。 */
  pendingNotices() {
    const all = [...this.hostNotices]
    for (const entry of this.projects.values()) all.push(...entry.notices)
    return all
  }

  /** 挂着的通知对应的**协议消息**（补发用：新 helper 起来时要把它们重放一遍）。 */
  pendingNoticeMessages() {
    return this.pendingNotices().map((notice) => noticeMessage({
      id: notice.id,
      project: notice.project,
      state: notice.state,
      title: notice.title,
      detail: notice.detail,
      action: notice.action,
      sessionId: notice.sessionId,
      createdAt: notice.createdAt,
    }))
  }

  /**
   * 同步星河启智跨设备（如 Mac / 云主机）正在执行的任务快照，
   * 让当前端（如 Windows）的桌面宠物实时反映所有在跑任务数量、状态并在结束时弹出可点击的完成通知。
   * 绝不干扰或覆盖本机已通过 session/event 跟踪的本地会话。
   */
  syncRemoteTasks(tasks = [], { viewedSessionId } = {}) {
    const now = this.now()
    const list = Array.isArray(tasks) ? tasks.slice(0, 32) : []
    const nextIds = new Set()
    const messages = []

    const driveRemoteEvent = (session, rawEvent) => {
      const normalized = normalize(rawEvent)
      if (!normalized) return
      const evicted = this.#drainEvictions()
      const entry = this.#entry(session, false)
      entry.touchedAt = ++this.clock
      entry.project = rawEvent?.data?.projectName || entry.project
      entry.remote = true
      entry.remoteLastSeenAt = now

      const outcome = entry.machine.consume(normalized, now)
      if (!outcome.changed) {
        messages.push(...evicted)
        return
      }

      messages.push(...evicted, ...this.#render())
      const isFocus = this.#focus() === entry

      if (outcome.pulse && isFocus) {
        messages.push(createMessage(PetMessageKind.PULSE, {
          state: outcome.pulse.state,
          ttlMs: outcome.pulse.holdMs ?? HOLD_MS[outcome.pulse.state] ?? 2000,
          message: machineMessage(entry.machine),
          resumeState: PetState.IDLE,
        }))
      }

      if (outcome.pulse
        && !(outcome.pulse.state === PetState.SUCCESS && entry.machine.id === viewedSessionId)) {
        const state = outcome.pulse.state
        const copy = noticeCopy(state, {
          project: entry.project,
          detail: entry.machine.task ?? machineStage(entry.machine),
        })
        const notice = {
          id: `${entry.machine.id}:${this.clock}`,
          sessionId: entry.machine.id,
          project: entry.project ?? '会话',
          state,
          title: copy.title,
          detail: copy.detail,
          createdAt: now,
        }
        messages.push(...this.#rememberNotice(entry, notice))
      }

      if (outcome.changed && outcome.from !== undefined && outcome.from !== PetState.WAITING
        && outcome.state === PetState.WAITING) {
        const copy = noticeCopy(PetState.WAITING, {
          project: entry.project,
          detail: machineStage(entry.machine),
        })
        const notice = {
          id: `${entry.machine.id}${WAITING_NOTICE_SUFFIX}`,
          sessionId: entry.machine.id,
          project: entry.project ?? '会话',
          state: PetState.WAITING,
          title: copy.title,
          detail: copy.detail,
          createdAt: now,
        }
        messages.push(...this.#rememberNotice(entry, notice))
      }

      if (outcome.changed && outcome.from === PetState.WAITING && outcome.state !== PetState.WAITING) {
        messages.push(...this.#clearWaitingNotice(entry, 'resolved'))
      }
    }

    for (const raw of list) {
      const sid = String(raw?.sessionId ?? raw?.id ?? '').trim()
      if (!sid) continue
      // 本机实时事件流正在跟踪该会话时，绝不越权覆盖；已由远端托管过的会话可跨多轮继续更新
      const existing = this.projects.get(sid)
      if (existing && !existing.remote && !this.remoteTaskIds.has(sid)) continue

      nextIds.add(sid)
      this.remoteTaskIds.add(sid)
      const label = String(raw?.project || raw?.title || '跨端任务').trim().slice(0, 48) || '跨端任务'
      const taskState = String(raw?.state ?? 'RUNNING').toUpperCase()
      const syntheticSession = { header: { id: sid }, id: sid }
      const entry = this.#entry(syntheticSession, false)
      entry.project = label
      entry.remote = true
      entry.remoteLastSeenAt = now

      if (taskState === 'WAITING') {
        if (entry.machine.state !== PetState.WAITING) {
          driveRemoteEvent(syntheticSession, { type: 'approval/asked', data: { projectName: label } })
        }
      } else {
        if (entry.machine.state === PetState.WAITING) {
          driveRemoteEvent(syntheticSession, { type: 'approval/decided', data: { projectName: label } })
        }
        if (!ACTIVE_STATES.has(entry.machine.state)) {
          driveRemoteEvent(syntheticSession, { type: 'turn/start', data: { projectName: label } })
          driveRemoteEvent(syntheticSession, { type: 'tool/call', data: { name: 'remote_task', projectName: label } })
        } else if (entry.machine.state === PetState.THINKING) {
          driveRemoteEvent(syntheticSession, { type: 'tool/call', data: { name: 'remote_task', projectName: label } })
        } else {
          entry.machine.updatedAt = now
        }
      }
    }

    for (const prevSid of [...this.remoteTaskIds]) {
      if (nextIds.has(prevSid)) continue
      this.remoteTaskIds.delete(prevSid)
      const entry = this.projects.get(prevSid)
      if (!entry || !ACTIVE_STATES.has(entry.machine.state)) continue
      driveRemoteEvent(
        { header: { id: prevSid }, id: prevSid },
        { type: 'turn/end', data: { reason: { kind: 'completed' }, projectName: entry.project } },
      )
    }

    messages.push(...this.#render())
    return messages
  }

  /** 计时器驱动：让 SUCCESS/ERROR 这类停留态到点回落（宿主每秒调一次即可）。 */
  tick(now = this.now()) {
    let changed = false
    const extraMessages = []
    for (const entry of this.projects.values()) {
      if (entry.machine.tick(now)) changed = true
    }
    // 远端任务上报失联兜底（超过 120s 无心跳静默回落，绝不发误报完成通知）
    for (const sid of [...this.remoteTaskIds]) {
      const entry = this.projects.get(sid)
      if (!entry) {
        this.remoteTaskIds.delete(sid)
        continue
      }
      if (now - (entry.remoteLastSeenAt ?? 0) >= REMOTE_TASK_STALE_MS) {
        this.remoteTaskIds.delete(sid)
        if (entry.machine.state === PetState.WAITING) {
          extraMessages.push(...this.#clearWaitingNotice(entry, 'stale'))
        }
        if (ACTIVE_STATES.has(entry.machine.state)) {
          const aborted = normalize({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
          if (aborted && entry.machine.consume(aborted, now).changed) changed = true
        }
      }
    }
    // 顺带让"子会话静默过期"能自愈：不重算的话，父会话会一直显示进行中，
    // 直到下一条事件到来。#render 自己按签名去重，重复调用不会刷屏。
    this.#pruneChildSessions()
    const messages = [...extraMessages, ...this.#render()]
    if (!changed && messages.length === 0) return []
    return messages
  }

  /**
   * 强制重渲染一份"当前画面"（忽略签名去重）。
   *
   * 给"换了个新 helper"用：新进程没有历史文案，而签名去重会让本该重发的那条
   * `state` 被吞掉（`#render` 认为"没变化"）—— 桌面上的表现就是气泡一直空着。
   */
  snapshot() {
    // 通知属于"当前该显示什么"：新 helper 是空进程，不补发就永远看不到
    //（宿主账本里还挂着，屏幕上一条都没有）
    return [...this.#render({ force: true }), ...this.pendingNoticeMessages()]
  }

  /** 当前主角项目（供宿主 / 设置面板查询）。 */
  focus() {
    const entry = this.#focus()
    if (!entry) return undefined
    return {
      id: entry.machine.id,
      project: entry.project,
      state: this.#effectiveState(entry),
      message: this.#displayMessage(entry),
    }
  }

  /** 所有项目的当前状态（供设置面板展示并行情况）。 */
  roster() {
    return this.#sorted().map((entry) => ({
      id: entry.machine.id,
      project: entry.project ?? '未命名',
      state: this.#effectiveState(entry),
      message: this.#displayMessage(entry),
      active: ACTIVE_STATES.has(this.#effectiveState(entry)),
      subagents: this.#childCount(entry.machine.id),
    }))
  }

  // MARK: - 内部

  #entry(session, subagent) {
    const id = sessionId(session)
    const existing = this.projects.get(id)
    if (existing) return existing

    const project = projectName(session, {})
    const entry = {
      machine: new ProjectStateMachine({ id }),
      subagent,
      project,
      touchedAt: ++this.clock,
      /** 该项目挂着的完成通知（用户查看前一直留着） */
      notices: [],
    }
    this.projects.set(id, entry)
    if (this.projects.size > this.maxSessions) this.#evictOthers(entry)
    return entry
  }

  /** 超过上限：先淘汰最久没动过的空闲项目，没有空闲的才淘汰最旧的。 */
  #evictOthers(keep) {
    const others = [...this.projects.entries()].filter(([, entry]) => entry !== keep)
    const idle = others
      .filter(([, entry]) => entry.machine.state === PetState.IDLE)
      .sort(([, left], [, right]) => left.touchedAt - right.touchedAt)
    const victim = idle[0] ?? others.sort(([, left], [, right]) => left.touchedAt - right.touchedAt)[0]
    if (!victim) return
    // 淘汰一个会话时，它挂着的通知**必须一起清**：宿主这边账本已经没了，
    // 原生端却还在显示，之后连清都清不掉（发 notice-clear 的名单也找不到了）
    this.evictionQueue.push(...this.#clearNotices(victim[1], 'evicted'))
    // 只清**这个**项目的子表（以前这里被误写成整表替换，淘汰任何一个项目都会
    // 把别的父会话的子任务追踪一起抹掉）
    this.childSessions.delete(victim[0])
    this.childPrunedAt.delete(victim[0])
    this.projects.delete(victim[0])
  }

  /** 取走淘汰时欠下的清通知（在 handle 开头补进消息流）。 */
  #drainEvictions() {
    if (this.evictionQueue.length === 0) return []
    const queued = this.evictionQueue
    this.evictionQueue = []
    return queued
  }

  /**
   * 记一条通知到账本并发出去。
   *
   * 关键：**超出上限被挤掉的那条要补一条 notice-clear**。
   * 以前这里是 `push` 之后 `shift()` —— 宿主账本悄悄少一条，原生端却还挂着它
   * （而且以后再也没有任何一条清得掉它，因为宿主已经不记得这个 id 了）。
   * 两侧的"还挂着几条"要能对上，就必须"谁丢谁负责通知"。
   */
  #rememberNotice(entry, notice) {
    entry.notices.push(notice)
    const messages = [createMessage(PetMessageKind.NOTICE, notice)]
    while (entry.notices.length > MAX_NOTICES) {
      const dropped = entry.notices.shift()
      messages.push(createMessage(PetMessageKind.NOTICE_CLEAR, { id: dropped.id, reason: 'capacity' }))
    }
    return messages
  }

  /**
   * 子会话的活动登记：让父会话显示成"进行中"。
   *
   * 开工的事件把它加进父会话的活跃集合，`turn/end` 把它移出去（任何结束原因都算 ——
   * blocked 的子会话是在等人，不该让父会话一直显示"在跑"）。
   */
  #trackChild(session, event) {
    const parentId = parentSessionId(session)
    const childId = sessionId(session)
    if (!parentId || parentId === childId) return []

    const active = CHILD_WORK_KINDS.has(event.kind)
    const finished = event.kind === SessionEventKind.TURN_END
    if (!active && !finished) return []

    const children = this.childSessions.get(parentId) ?? new Map()
    const before = children.size
    if (finished) {
      children.delete(childId)
    } else {
      children.set(childId, this.now())
      // 上限：别让崩溃的子会话把表撑爆（丢最旧的）。留一点余量 → 裁剪摊还 O(1)
      if (children.size > MAX_CHILDREN_PER_PARENT + CHILD_CAP_SLACK) {
        const oldest = [...children].sort((left, right) => left[1] - right[1])
          .slice(0, children.size - MAX_CHILDREN_PER_PARENT)
        for (const [id] of oldest) children.delete(id)
      }
    }
    if (children.size === 0) {
      this.childSessions.delete(parentId)
      this.childPrunedAt.delete(parentId)
    } else {
      this.childSessions.set(parentId, children)
      this.#activeChildren(parentId) // 顺手整理（有节流，摊还 O(1)）
    }
    if (children.size === before) return []

    // 父会话可能还没进过账本（插件是中途启动的）：补一个，好让它有气泡可显示
    const entry = this.#parentEntry(parentId, session)
    entry.touchedAt = ++this.clock
    return this.#render({ force: true })
  }

  /** 取（必要时建）父会话的账本条目。 */
  #parentEntry(parentId, childSession) {
    const existing = this.projects.get(parentId)
    if (existing) return existing
    const cwd = childSession?.header?.cwd ?? childSession?.cwd
    const synthetic = { header: { id: parentId, cwd }, cwd }
    const entry = this.#entry(synthetic, false)
    entry.project = projectName(synthetic, {}) ?? entry.project
    return entry
  }

  /**
   * 取某父会话的子表，**顺手**把静默过期的剔掉。
   *
   * 关键：整理是有节流的（每个父会话每秒最多一次），所以调用成本整体是
   * O(1) 摊还，而不是"每次事件复制+过滤整张表"。以前这里是
   * `new Map([...children].filter(...))` 且**结果不写回** —— 过期项永远留在表里，
   * 单事件成本随累积量线性上涨（实测 11µs → 3.9ms）。
   */
  #activeChildren(parentId) {
    const key = String(parentId)
    const children = this.childSessions.get(key)
    if (!children) return undefined
    const now = this.now()
    if (now - (this.childPrunedAt.get(key) ?? 0) >= CHILD_PRUNE_INTERVAL_MS) {
      for (const [childId, at] of children) {
        if (now - at >= CHILD_STALE_MS) children.delete(childId)
      }
      this.childPrunedAt.set(key, now)
      if (children.size === 0) {
        this.childSessions.delete(key)
        this.childPrunedAt.delete(key)
        return undefined
      }
    }
    return children
  }

  /** 该父会话当前记着几个子会话（O(1)；整理由 #activeChildren/tick 负责）。 */
  #childCount(id) {
    return this.childSessions.get(String(id))?.size ?? 0
  }

  /** 所有父会话都整理一遍（tick 每秒调一次，保证没有新事件时也能自愈）。 */
  #pruneChildSessions() {
    for (const parentId of [...this.childSessions.keys()]) this.#activeChildren(parentId)
  }

  /**
   * 这个项目对外的**台词**。
   *
   * 与 `#effectiveState` 配对：状态被"子任务在跑"改写时，台词也要跟着改 ——
   * 否则会出现"状态是 WORKING、嘴上却说'搞定！给自己鼓个掌'"。三处消费
   * （focus / roster / render）都走这里，不许各判各的。
   */
  #displayMessage(entry) {
    const delegated = this.#effectiveState(entry) === PetState.WORKING && entry.machine.state !== PetState.WORKING
    return delegated ? statusCopy('delegating') : machineMessage(entry.machine)
  }

  /**
   * 这个项目**对外**该显示成什么状态。
   *
   * 自己的状态机空闲/刚完成，但还有子会话在跑 → 显示成 WORKING（进行中）；
   * 其余情况照旧用自己的状态（WAITING/ERROR 这类要人处理的不该被"有子任务"盖掉）。
   */
  #effectiveState(entry) {
    const own = entry.machine.state
    if (this.#childCount(entry.machine.id) === 0) return own
    return own === PetState.IDLE || own === PetState.SUCCESS
      ? PetState.WORKING
      : own
  }

  #clearNotices(entry, reason) {
    const messages = entry.notices.map((notice) =>
      createMessage(PetMessageKind.NOTICE_CLEAR, { id: notice.id, reason }))
    entry.notices.length = 0
    return messages
  }

  /** 只撤「等你确认」那条（`:wait`），同会话挂着的完成通知不动。 */
  #clearWaitingNotice(entry, reason) {
    const messages = []
    const keep = []
    for (const notice of entry.notices) {
      if (notice.id.endsWith(WAITING_NOTICE_SUFFIX)) {
        messages.push(createMessage(PetMessageKind.NOTICE_CLEAR, { id: notice.id, reason }))
      } else {
        keep.push(notice)
      }
    }
    entry.notices = keep
    return messages
  }

  /** 按"优先级 → 最近更新 → id"排序，第一个就是主角。 */
  #sorted() {
    return [...this.projects.values()].sort((left, right) => {
      const byPriority = (PRIORITY[this.#effectiveState(right)] ?? 0) - (PRIORITY[this.#effectiveState(left)] ?? 0)
      return byPriority
        || right.machine.updatedAt - left.machine.updatedAt
        || left.machine.id.localeCompare(right.machine.id)
    })
  }

  /**
   * 当前主角：按优先级排序后的第一个，但**加了停留时间** ——
   * 免得两个同时在跑的项目来回抢（每次都换 = 画面一直闪）。
   */
  #focus() {
    const best = this.#sorted()[0]
    if (!best) return undefined

    const current = this.focusId === undefined ? undefined : this.projects.get(this.focusId)
    if (!current || current === best) {
      this.#setFocus(best)
      return best
    }

    const bestPriority = PRIORITY[best.machine.state] ?? 0
    const mustYield = bestPriority >= URGENT_PRIORITY
    // 现在的角儿没事干（空闲/刚完成/出错）时，新人上场不必等
    const idleHandover = !ACTIVE_STATES.has(current.machine.state) && ACTIVE_STATES.has(best.machine.state)
    if (mustYield || idleHandover || this.now() - this.focusSinceAt >= this.focusDwellMs) {
      this.#setFocus(best)
      return best
    }
    return current
  }

  #setFocus(entry) {
    if (this.focusId === entry.machine.id) return
    this.focusId = entry.machine.id
    this.focusSinceAt = this.now()
  }

  #counts() {
    let running = 0
    let waiting = 0
    for (const entry of this.projects.values()) {
      // 用生效状态：父会话自己空闲、但子任务还在跑时也算"在跑"
      const state = this.#effectiveState(entry)
      if (state === PetState.WAITING) waiting += 1
      else if (ACTIVE_STATES.has(state)) running += 1
    }
    return { running, waiting }
  }

  /** 第二行用的项目条目：优先列「有事在做」的，全空闲时才列空闲项目。 */
  #rosterEntries() {
    const sorted = this.#sorted()
    const active = sorted.filter((entry) => ACTIVE_STATES.has(this.#effectiveState(entry)))
    return (active.length > 0 ? active : sorted)
      .map((entry) => ({ name: entry.project ?? '未命名', state: this.#effectiveState(entry) }))
  }

  #render({ force = false } = {}) {
    const entry = this.#focus()
    if (!entry) {
      const message = statusCopy('idle')
      const signature = `none|${message}`
      if (!force && signature === this.lastSignature) return []
      this.lastSignature = signature
      return [createMessage(PetMessageKind.STATE, { state: PetState.IDLE, message, detail: 'DSH' })]
    }

    const machine = entry.machine
    const counts = this.#counts()
    const state = this.#effectiveState(entry)
    const parallel = counts.running + counts.waiting >= 2

    const headline = parallel ? parallelHeadline(counts) : this.#displayMessage(entry)
    const detail = parallel
      ? rosterLine(this.#rosterEntries(), { max: this.rosterSize })
      : singleDetail({
        project: entry.project,
        // 阶段也跟状态一致：被"子任务在跑"接管时不说自己原来的阶段
        stage: state !== machine.state ? '子任务中' : machineStage(machine),
        progress: machine.progress,
        task: machine.task,
      })

    const signature = [
      machine.id,
      state,
      headline,
      detail,
      counts.running,
      counts.waiting,
      machine.revision,
    ].join('|')
    if (!force && signature === this.lastSignature) return []
    this.lastSignature = signature

    return [createMessage(PetMessageKind.STATE, {
      state,
      message: headline,
      detail: detail || entry.project || 'DSH',
      parallel: parallel ? { running: counts.running, waiting: counts.waiting, projects: this.projects.size } : undefined,
    })]
  }
}
