/**
 * pet.js —— 把三件事缝在一起：进程（pet-process）、状态（pet-reducer）、配置。
 *
 * 这是宿主插件唯一需要 mount 的入口，职责刻意保持很窄：
 *   · 订阅 session/event → reducer → 发给 helper 的 state/pulse 消息；
 *   · 订阅 session/created（会话被打开）与 session/disposed → 维护通知；
 *   · 配置变更 → config 消息（不重启进程，滑块拖动不闪断）；
 *   · helper 反向上报的互动（点分区 / 原生菜单）→ 台词与动作由宿主裁决。
 *
 * 互动台词在 pet-interactions.js，宠物端保持纯消息透传与状态展示（不承载 LLM 总结）。
 */

import { PetProcess, defaultAssetRoot, helperAvailable, resolveHelperPath } from './pet-process.js'
import { PetReducer } from './pet-reducer.js'
import { sessionId } from './events.js'
import { INTERACTIONS, MIN_INTERACTION_MS, createPatTracker, interactionMessage, zoneToAction } from './pet-interactions.js'
import { PetMessageKind, PetState, createMessage } from './protocol.js'
import { noticeMessage } from './pet-reducer.js'
import { NATIVE_FIELDS, WRITABLE_FIELDS, normalizeField } from './pet-settings.js'
import { BUILTIN_SKIN_ID, ENV_SKIN_ID, EXTERNAL_SKIN_ID, createSkinManager } from './pet-skins.js'
import { createWindowRaiser } from './pet-window.js'
import { resolveEventBus } from './dsh-context.js'

/**
 * 挂载桌面宠物。
 *
 * @param {object} options
 * @param {any} options.ctx cordis 上下文（需要 agents / sessionQuery / sessions 服务）
 * @param {object} options.settings 配置作用域（index.js 里创建的唯一来源）
 * @param {any} [options.eventCtx] 事件总线（默认解析自 ctx）
 * @param {object} [options.logger]
 * @param {{ processOptions?: object, version?: string }} [options.tuning]
 * @param {() => boolean} [options.raiseWindow] 把 DSH 窗口抬到最前（默认见 pet-window.js；测试可注入）
 * @returns {PetHandle}
 */
export function mountPet({
  ctx,
  settings,
  eventCtx,
  logger = console,
  tuning = {},
  raiseWindow,
  isIgnoredSession = null,
  assistant = null,
  onRemoteTasksSynced = null,
} = {}) {
  if (!settings) throw new TypeError('mountPet 需要 settings 作用域（见 createSettingsScope）')
  const raise = raiseWindow ?? createWindowRaiser(logger)

  let process
  let reducer
  const skinManager = tuning.skinManager ?? createSkinManager({ logger })
  let activeSkin = skinManager.resolveActiveSkin(settings.get())
  let lastSkinKey = skinSelectionKey(settings.get())
  let previewRestoreTimer
  // 客户端当前正在查看的会话；独立于 helper，关闭再开启小助理时仍然有效。
  let viewedSessionId = null
  // 最近同步到原生端的小助理会话列表快照（用于 helper 重启补发与菜单展示）
  let assistantSessions = null
  let assistantSessionsSignature = ''
  // 记录已知跨设备远端任务会话 ID，用于点击其完成通知时透传 remoteMachine 走星河启智跨端打开
  const knownRemoteTaskIds = new Set()
  let lastRemoteSyncStatus = null
  let lastRemoteSyncCount = -1
  /**
   * 这一次 ready 是不是"进程刚起来的那一次"。
   *
   * 首次 ready 时下面的 config/hello/state 已经在补发队列里了，不用重复发；
   * 之后的每一次 ready 都是**换了个新 helper**（心跳超时被杀 / 崩溃重启），
   * 它是个空进程：没有排队消息要补的时候，桌面上的气泡会一直空着。
   */
  let readyOnce = false

  const cancelPreviewRestore = () => {
    if (!previewRestoreTimer) return
    clearTimeout(previewRestoreTimer)
    previewRestoreTimer = undefined
  }

  const buildSkinsListMessage = (current) => {
    const items = skinManager.listSkins().map((s) => ({
      id: s.id,
      name: s.name,
      builtin: Boolean(s.builtin),
    }))
    if (current?.id === EXTERNAL_SKIN_ID) {
      items.push({ id: EXTERNAL_SKIN_ID, name: `外部目录：${current.name}`, builtin: false })
    } else if (current?.id === ENV_SKIN_ID) {
      items.push({ id: ENV_SKIN_ID, name: `环境变量：${current.name}`, builtin: false })
    }
    return createMessage(PetMessageKind.SKINS, {
      active: current?.id ?? BUILTIN_SKIN_ID,
      skins: items,
    })
  }

  const buildSkinMessage = (target) => createMessage(PetMessageKind.SKIN, {
    id: target.id,
    manifestPath: target.manifestPath,
    fallbackManifestPath: target.fallbackManifestPath ?? skinManager.builtinManifestPath,
    ...(target.selfName ? { selfName: target.selfName } : {}),
  })

  const syncSkins = ({ sendSkin = true, forceReload = false } = {}) => {
    cancelPreviewRestore()
    const resolved = settings.get()
    activeSkin = skinManager.resolveActiveSkin(resolved)
    lastSkinKey = skinSelectionKey(resolved)
    if (!process) return activeSkin
    process.send(buildSkinsListMessage(activeSkin))
    if (sendSkin && (forceReload || activeSkin.id !== BUILTIN_SKIN_ID)) {
      process.send(buildSkinMessage(activeSkin))
    }
    return activeSkin
  }

  const normalizeAssistantSessions = (raw) => {
    if (!raw || typeof raw !== 'object') return null
    const list = Array.isArray(raw.sessions) ? raw.sessions : []
    const sessions = list
      .filter((item) => item && typeof item.sessionId === 'string' && item.sessionId.trim())
      .map((item) => ({
        sessionId: item.sessionId.trim(),
        title: String(item.title ?? '小助理').trim().slice(0, 60) || '小助理',
        status: String(item.status ?? 'idle'),
        busy: Boolean(item.busy),
        blank: Boolean(item.blank),
        active: Boolean(item.active),
        recent: Boolean(item.recent),
        remoteMachine: Boolean(item.remoteMachine),
        ...(item.machineName ? { machineName: String(item.machineName).slice(0, 60) } : {}),
        ...(item.platformLabel ? { platformLabel: String(item.platformLabel).slice(0, 32) } : {}),
      }))
    return {
      activeSessionId: typeof raw.activeSessionId === 'string' && raw.activeSessionId.trim()
        ? raw.activeSessionId.trim()
        : (sessions[0]?.sessionId ?? null),
      recentSessionId: typeof raw.recentSessionId === 'string' && raw.recentSessionId.trim()
        ? raw.recentSessionId.trim()
        : (sessions.find((item) => item.recent)?.sessionId ?? sessions[0]?.sessionId ?? null),
      sessions,
    }
  }

  const syncAssistantSessions = (raw, { force = false } = {}) => {
    const normalized = normalizeAssistantSessions(raw)
    if (!normalized) return false
    const signature = JSON.stringify(normalized)
    assistantSessions = normalized
    if (!process) return false
    if (!force && signature === assistantSessionsSignature) return true
    assistantSessionsSignature = signature
    process.send(createMessage(PetMessageKind.SESSIONS, normalized))
    return true
  }

  const startProcess = (resolved) => {
    if (resolved.enabled === false) {
      logger.info?.('dsh-assistant: 已在设置里关闭，跳过启动')
      return
    }
    // 判"helper 在不在"要用**同一个路径**（resolveHelperPath 是唯一那份规则）：
    // 以前这里用无参默认值判一次，显式传 helperPath 的调用方（探针/测试）
    // 会被这个提前返回挡掉。注意别写成 `process.env` —— 这个作用域里的 process
    // 是 PetProcess 句柄，不是全局对象。
    const helperPath = resolveHelperPath(tuning.processOptions?.helperPath)
    if (!helperAvailable(helperPath)) {
      logger.warn?.(
        `dsh-assistant: 缺少原生 helper（${helperPath}），桌面宠物未启动；`
        + '在插件目录执行 `npm run build:helper` 后重启 DSH（插件其余部分不受影响）。',
      )
      return
    }
    process = new PetProcess({
      ...(tuning.processOptions ?? {}),
      assetRoot: defaultAssetRoot(),
      onReady: () => {
        if (!readyOnce) {
          readyOnce = true
          return
        }
        // 新 helper 上线：把"当前该显示什么"整份补一遍（快照语义，重复发无害）。
        logger.info?.('dsh-assistant: helper 重新就绪，已补发当前画面')
        process.send(configMessage(settings.get(), settings))
        process.send(createMessage(PetMessageKind.HELLO, {
          label: activeSkin?.selfName || '桌面宠物',
          version: tuning.version ?? '0.0.0',
        }))
        syncSkins({ sendSkin: true, forceReload: false })
        const latestSessions = assistantSessions ?? normalizeAssistantSessions(assistant?.getSessions?.())
        if (latestSessions) {
          assistantSessions = latestSessions
          assistantSessionsSignature = JSON.stringify(latestSessions)
          process.send(createMessage(PetMessageKind.SESSIONS, latestSessions))
        }
        // 快照自己去重，这里强制要一份：没有跑着的项目时它给的就是待机文案
        for (const message of reducer?.snapshot?.() ?? []) process.send(message)
      },
    }, logger)
    reducer = new PetReducer({ includeSubagents: resolved.includeSubagents })
    process.options.onMessage = (message) => handleHelperMessage(message)
    process.start()
    // 先把配置、形象与首帧状态发出去，helper 就绪后会按顺序补发
    activeSkin = skinManager.resolveActiveSkin(resolved)
    lastSkinKey = skinSelectionKey(resolved)
    process.send(configMessage(resolved, settings))
    process.send(createMessage(PetMessageKind.HELLO, {
      label: activeSkin?.selfName || '桌面宠物',
      version: tuning.version ?? '0.0.0',
    }))
    process.send(buildSkinsListMessage(activeSkin))
    if (activeSkin.id !== BUILTIN_SKIN_ID) {
      process.send(buildSkinMessage(activeSkin))
    }
    const initialSessions = assistantSessions ?? normalizeAssistantSessions(assistant?.getSessions?.())
    if (initialSessions) {
      assistantSessions = initialSessions
      assistantSessionsSignature = JSON.stringify(initialSessions)
      process.send(createMessage(PetMessageKind.SESSIONS, initialSessions))
    }
    process.send(createMessage(PetMessageKind.STATE, {
      state: PetState.IDLE,
      message: '待机中，随时可以开工',
      detail: 'DSH · 等待任务',
    }))
    logger.info?.('dsh-assistant: 桌面宠物已启动（原生悬浮窗，会话事件驱动）')
  }

  const stopProcess = (reason) => {
    cancelPreviewRestore()
    process?.stop(reason)
    process = undefined
    reducer = undefined
    // 下次 startProcess 会自己把首帧发一遍，别让 onReady 再补一次
    readyOnce = false
  }

  /** 发给原生端的消息（进程不在就丢掉）。 */
  const send = (message) => {
    if (process) process.send(message)
  }

  /**
   * 宿主自己发的通知：交给 reducer 记账（它同时负责补发与精确清除）。
   * reducer 还没建起来（极早期）时退回直发，至少界面上能看到。
   */
  const postNotice = (payload) => (reducer ? reducer.postNotice(payload) : noticeMessage(payload))
  const clearNotice = (id, reason) => (reducer
    ? reducer.clearNotice(id, reason)
    : createMessage(PetMessageKind.NOTICE_CLEAR, { id, reason }))

  // 连点三次摸头触发庆祝
  const registerPat = createPatTracker()

  const handleHelperMessage = (message) => {
    switch (message.kind) {
      case PetMessageKind.INTERACTION:
        handleInteraction(message)
        break
      case PetMessageKind.SETTINGS:
        handleNativeSettings(message)
        break
      default:
        break
    }
  }

  const clipOverlayLabel = (text, max = 10) => {
    const clean = String(text ?? '小助理').trim() || '小助理'
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
  }

  const handleOpenAssistantSession = async (requestedId = '', { preferRecent = false, silentUnavailable = false, forceOpenTab = false } = {}) => {
    try {
      let snap = normalizeAssistantSessions(assistant?.getSessions?.()) ?? assistantSessions
      let targetId = String(requestedId || '').trim()
      if (!targetId) {
        targetId = preferRecent
          ? (snap?.recentSessionId || snap?.activeSessionId || '')
          : (snap?.activeSessionId || snap?.recentSessionId || '')
      }
      if (!targetId && typeof assistant?.ensureSession === 'function') {
        const ensured = await assistant.ensureSession()
        if (ensured) {
          syncAssistantSessions(ensured)
          snap = normalizeAssistantSessions(ensured) ?? snap
          targetId = String(ensured.binding?.sessionId ?? ensured.activeSessionId ?? '').trim()
        }
      }
      if (!targetId) {
        if (!silentUnavailable) {
          send(createMessage(PetMessageKind.OVERLAY, {
            action: 'poke',
            message: '小助理会话暂未就绪',
            ttlMs: 2800,
          }))
        }
        return
      }
      const meta = snap?.sessions?.find((item) => item.sessionId === targetId) ?? null
      enqueueCommand({
        kind: 'open-session',
        sessionId: targetId,
        assistantSession: true,
        blank: Boolean(meta?.blank),
        ...(meta?.remoteMachine ? { remoteMachine: true } : {}),
        ...(forceOpenTab ? { forceOpenTab: true } : {}),
      })
      if (!raise()) logger.debug?.('dsh-assistant: 当前环境没有可抬起的 DSH 窗口')
    } catch (error) {
      logger.warn?.(`dsh-assistant: 宠物快捷打开小助理会话失败: ${errorText(error)}`)
      if (!silentUnavailable) {
        send(createMessage(PetMessageKind.OVERLAY, {
          action: 'poke',
          message: '打开小助理会话失败',
          ttlMs: 2800,
        }))
      }
    }
  }

  const handleNewAssistantSession = async () => {
    try {
      if (typeof assistant?.createSession !== 'function') {
        await handleOpenAssistantSession('')
        return
      }
      const created = await assistant.createSession({ select: true })
      if (created) syncAssistantSessions(created)
      const targetId = String(created?.session?.sessionId ?? created?.activeSessionId ?? created?.binding?.sessionId ?? '').trim()
      if (!targetId) return
      enqueueCommand({
        kind: 'open-session',
        sessionId: targetId,
        assistantSession: true,
        blank: true,
      })
      if (!raise()) logger.debug?.('dsh-assistant: 当前环境没有可抬起的 DSH 窗口')
    } catch (error) {
      logger.warn?.(`dsh-assistant: 宠物新建小助理会话失败: ${errorText(error)}`)
      send(createMessage(PetMessageKind.OVERLAY, {
        action: 'poke',
        message: '新建小助理对话失败',
        ttlMs: 2800,
      }))
    }
  }

  const handleQuickReply = async ({ sessionId = null, source = 'pet-double-click', openAfter = false } = {}) => {
    if (typeof assistant?.quickReply !== 'function') {
      send(createMessage(PetMessageKind.OVERLAY, {
        action: 'poke',
        message: '小助理会话暂未就绪',
        ttlMs: 2800,
      }))
      return
    }
    try {
      const res = await assistant.quickReply({ sessionId, source })
      if (!res) return
      if (openAfter && res.sessionId) {
        enqueueCommand({
          kind: 'open-session',
          sessionId: res.sessionId,
          assistantSession: true,
          blank: false,
          forceOpenTab: true,
        })
        if (!raise()) logger.debug?.('dsh-assistant: 当前环境没有可抬起的 DSH 窗口')
      }
      if (res.deduped) return
      const label = clipOverlayLabel(res.title || '小助理', 10)
      send(createMessage(PetMessageKind.OVERLAY, {
        action: 'praise',
        message: res.queued ? `已排队：${label} 回复中` : `已触发「${label}」自动回复`,
        ttlMs: 2800,
      }))
    } catch (error) {
      logger.warn?.(`dsh-assistant: 宠物触发小助理自动回复失败: ${errorText(error)}`)
      send(createMessage(PetMessageKind.OVERLAY, {
        action: 'poke',
        message: '触发自动回复失败',
        ttlMs: 3000,
      }))
    }
  }

  /**
   * 原生端只上报「用户在哪个分区做了什么」，动作语义在这里落定。
   *
   * 有几种 action 不属于互动动作，而是状态同步：
   *   · notice-dismiss / notice-seen / notice-open —— 用户看过某条通知了（原生已本地清掉），
   *     宿主侧的通知账本要跟着清，否则它会一直挂在 pendingNotices 里。
   *   · open-assistant-session / new-assistant-session —— 右键快捷打开/新建小助理对话窗口。
   *   · quick-reply / quick-reply-recent / 双击（clickCount === 2）—— 触发小助理 AI 自动回复。
   */
  const handleInteraction = (message) => {
    const action = String(message.action ?? '')
    // 原生端的通知过期/被挤掉时会上报 id 列表：宿主账本不跟着清的话，
    // 宿主以为还挂着、屏幕上早就没了（而且之后发的 notice-clear 会落空）
    if (action === 'notice-dropped') {
      for (const id of Array.isArray(message.ids) ? message.ids : []) reducer?.dismissNotice(String(id))
      return
    }
    if (action.startsWith('notice-')) {
      reducer?.dismissNotice(String(message.noticeId ?? ''))
      // 点通知 = 想看那个会话或工作台设置 → 让客户端切过去（原生端自己打不开 DSH 界面）
      if (action === 'notice-open-session') {
        const target = String(message.sessionId ?? '')
        const wbCmd = parseWorkbenchCommand(target)
        if (wbCmd) enqueueCommand(wbCmd)
        else if (target) {
          const snap = normalizeAssistantSessions(assistant?.getSessions?.()) ?? assistantSessions
          const matchedAssistant = snap?.sessions?.find((item) => item.sessionId === target) ?? null
          if (matchedAssistant) {
            enqueueCommand({
              kind: 'open-session',
              sessionId: target,
              assistantSession: true,
              blank: Boolean(matchedAssistant.blank),
              forceOpenTab: true,
              ...(matchedAssistant.remoteMachine ? { remoteMachine: true } : {}),
            })
          } else if (knownRemoteTaskIds.has(target)) {
            enqueueCommand({
              kind: 'open-session',
              sessionId: target,
              remoteMachine: true,
              forceOpenTab: true,
            })
          } else {
            openSession(target)
          }
        }
        // 光切会话不够：窗口还压在别的 app 后面等于没切。宿主就在 Electron 主进程里，
        // 顺手把窗口抬起来（网页版没有窗口可抬，那边靠客户端自己的 window.focus）。
        if (!raise()) logger.debug?.('dsh-assistant: 当前环境没有可抬起的 DSH 窗口')
      }
      return
    }
    if (action === 'open-assistant-session') {
      void handleOpenAssistantSession(String(message.sessionId ?? ''))
      return
    }
    if (action === 'new-assistant-session') {
      void handleNewAssistantSession()
      return
    }
    if (action === 'quick-reply') {
      const targetId = String(message.sessionId ?? '').trim() || null
      void handleQuickReply({ sessionId: targetId, source: 'pet-menu' })
      return
    }
    if (action === 'quick-reply-recent') {
      const fromDoubleClick = message.source === 'click'
      void handleQuickReply({
        sessionId: null,
        source: fromDoubleClick ? 'pet-double-click' : 'pet-menu',
        openAfter: fromDoubleClick,
      })
      return
    }
    if (message.source === 'click') {
      const clicks = Number(message.clickCount ?? 1)
      if (clicks === 2) {
        void handleQuickReply({ sessionId: null, source: 'pet-double-click', openAfter: true })
        return
      }
      if (clicks > 2) return
      // 单击宠物：触发「戳一下」动画，同时打开小助理最近会话窗口
      send(interactionMessage('poke', { seed: Date.now(), lines: activeSkin?.lines }))
      if (assistant) {
        void handleOpenAssistantSession('', { preferRecent: true, silentUnavailable: true, forceOpenTab: true })
      }
      return
    }
    if (message.source === 'auto') {
      const clip = typeof message.clip === 'string' && message.clip.trim() ? message.clip.trim() : undefined
      if (INTERACTIONS[action]) {
        send(interactionMessage(action, { seed: Date.now(), lines: activeSkin?.lines, clip }))
        return
      }
      if (action === 'auto' && clip) {
        // 纯状态动画自动展示：仅播放指定 clip，不传 message 以避免覆盖当前任务状态气泡文案
        send(createMessage(PetMessageKind.OVERLAY, {
          clip,
          ttlMs: MIN_INTERACTION_MS,
        }))
      }
      return
    }
    // 点击分区上报的是 zone，菜单上报的是动作名
    const resolved = INTERACTIONS[action] ? action : zoneToAction(message.zone)
    if (!INTERACTIONS[resolved]) return
    const celebrate = resolved === 'pat' ? registerPat() : false
    send(interactionMessage(resolved, { seed: Date.now(), celebrate, lines: activeSkin?.lines }))
  }

  /**
   * 用户在原生菜单里改了大小/气泡：写回设置，保证两边一致。
   *
   * 字段清单**从设置契约派生**（SETTINGS_FIELDS + WRITABLE_FIELDS），不再手写 if 链：
   * 以前这里硬编码 5 个字段、WRITABLE_FIELDS 有 10 个、OVERRIDABLE_FIELDS 有 7 个，
   * 菜单哪天多上报一个字段（比如自动互动开关）就会被这串 if 静默吞掉，连日志都没有。
   */
  const handleNativeSettings = (message) => {
    const patch = {}
    for (const field of WRITABLE_FIELDS) {
      if (!(field in message)) continue
      const normalized = normalizeField(field, message[field])
      if (normalized === undefined) continue
      patch[field] = normalized
    }
    if (Object.keys(patch).length === 0) return
    // 右键菜单切回内置或某个已注册形象时，顺手清空外部 skinPath 覆盖，避免切换无效
    if ('skin' in patch && !('skinPath' in patch) && patch.skin !== EXTERNAL_SKIN_ID && settings.get().skinPath) {
      patch.skinPath = ''
    }
    void Promise.resolve(settings.update(patch)).catch((error) => {
      logger.warn?.(`dsh-assistant: 回写设置失败: ${errorText(error)}`)
    })
  }

  /**
   * 给客户端的命令队列。
   *
   * 为什么要有它：原生端（宠物）能感知"用户点了通知"，但它打不开 DSH 界面 ——
   * 真正能切会话的只有浏览器里的 `sessions.open(id)`。两边靠这条队列对接，
   * 客户端用长轮询取（见 pet-endpoint 的 GET /pending）。
   *
   * 上限 + 过期：客户端不在线时（比如没开窗口）队列不会无限涨，
   * 超过 TTL 的命令直接丢掉 —— 十几秒前的"打开某会话"已经没有意义。
   */
  const COMMAND_TTL_MS = 30_000
  const MAX_COMMANDS = 8
  const commands = []
  let commandWaiter

  const enqueueCommand = (command) => {
    commands.push({ ...command, at: Date.now() })
    while (commands.length > MAX_COMMANDS) commands.shift()
    const waiter = commandWaiter
    commandWaiter = undefined
    waiter?.()
  }

  const openSession = (sessionId) => {
    enqueueCommand({ kind: 'open-session', sessionId })
  }

  /** 取一条命令；队列空时最多等 timeoutMs（0 = 不等待，立刻返回）。 */
  const nextCommand = (timeoutMs = 20_000) => {
    const fresh = () => {
      const cutoff = Date.now() - COMMAND_TTL_MS
      while (commands.length > 0 && commands[0].at < cutoff) commands.shift()
      return commands.shift()
    }
    const ready = fresh()
    if (ready || timeoutMs <= 0) return Promise.resolve(ready)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        commandWaiter = undefined
        resolve(undefined)
      }, timeoutMs)
      timer.unref?.()
      commandWaiter = () => {
        clearTimeout(timer)
        resolve(fresh())
      }
    })
  }

  // 事件订阅：优先使用 ctx.on(..., { global: true })，兼容 Cordis 4.1 / 4.2 且随插件生命周期释放
  const bus = resolveEventBus(ctx, eventCtx)
  const shouldIgnore = (session) => {
    try {
      return Boolean(isIgnoredSession?.(session))
    } catch (error) {
      logger.debug?.(`dsh-assistant: 判断忽略会话失败: ${errorText(error)}`)
      return false
    }
  }
  const offEvent = bus?.on?.('session/event', (session, event) => {
    if (!process || !reducer || shouldIgnore(session)) return
    try {
      let enrichedEvent = event
      if (event && !event?.data?.projectName) {
        const sid = sessionId(session)
        const snap = assistantSessions ?? normalizeAssistantSessions(assistant?.getSessions?.())
        const matched = snap?.sessions?.find((item) => item.sessionId === sid)
        if (matched?.title) {
          enrichedEvent = { ...event, data: { ...(event.data ?? {}), projectName: matched.title } }
        }
      }
      for (const message of reducer.handle(session, enrichedEvent, { viewedSessionId })) process.send(message)
    } catch (error) {
      logger.error?.(`dsh-assistant: 处理会话事件失败: ${errorText(error)}`)
    }
  }, { global: true })

  /**
   * 「这个会话被看过了」→ 清掉它挂着的完成通知。
   *
   * 触发点有两个，缺一不可：
   *   · `session/created`：会话第一次被载入内存时（历史会话点开）；
   *   · 客户端上报的 `viewed()`：**刚跑完任务的会话本来就在内存里**，
   *     点它不会再发 created（DSH 的 announce 只有一次），只有客户端知道
   *     用户此刻在看哪个会话。
   *
   * 两处都走 reducer.markSessionSeen，id 统一用 sessionId() 取值
   * （历史上这里写的是 `session.id ?? session.header.id`，与 events.js 的顺序相反）。
   */
  const markSeen = (id, source) => {
    if (!process || !reducer) return 0
    try {
      const messages = reducer.markSessionSeen(String(id))
      for (const message of messages) process.send(message)
      // 留一条 debug 痕迹：上报的 id 与项目表对不上时（两边 id 口径不一致）
      // 现象就是"点了会话气泡不消失"，有这条日志就能一眼看出来是哪种
      if (messages.length > 0) logger.debug?.(`dsh-assistant: ${id} 的通知已清除（${source}）`)
      else logger.debug?.(`dsh-assistant: ${id} 没有挂着的通知（${source}；在跟的项目 ${reducer.roster().length} 个）`)
      return messages.length
    } catch (error) {
      logger.warn?.(`dsh-assistant: 清理已查看通知失败: ${errorText(error)}`)
      return 0
    }
  }

  const offCreated = bus?.on?.('session/created', (session) => {
    if (shouldIgnore(session)) return
    markSeen(sessionId(session), 'session/created')
  }, { global: true })

  const offDisposed = bus?.on?.('session/disposed', (session) => {
    if (!process || !reducer || shouldIgnore(session)) return
    try {
      for (const message of reducer.disposeSession(session)) process.send(message)
    } catch (error) {
      logger.error?.(`dsh-assistant: 处理会话销毁失败: ${errorText(error)}`)
    }
  }, { global: true })

  const unwatch = settings.watch((next) => {
    try {
      if (next.enabled === false) {
        stopProcess('disabled')
        return
      }
      if (!process) {
        startProcess(next)
        return
      }
      // 子 Agent 开关要重建项目表；其余字段与形象变更全部热更新，不重启 helper
      if (reducer) {
        for (const message of reducer.setIncludeSubagents(next.includeSubagents === true)) process.send(message)
      }
      process.send(configMessage(next, settings))
      const nextSkinKey = skinSelectionKey(next)
      if (nextSkinKey !== lastSkinKey) {
        syncSkins({ sendSkin: true, forceReload: true })
      }
    } catch (error) {
      logger.error?.(`dsh-assistant: 应用设置失败: ${errorText(error)}`)
    }
  })

  // 所有需要显式释放的东西都登记在这里：中途出岔子也能整体收干净
  const disposers = []
  const disposeAll = () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose?.() } catch { /* 收尾失败不再抛 */ }
    }
    stopProcess('plugin-dispose')
  }

  let tickTimer
  try {
    disposers.push(offEvent, offCreated, offDisposed, unwatch)

    startProcess(settings.get())

    // 状态机 tick：SUCCESS/ERROR 是「停留 2-3 秒」的状态，靠这里回落，
    // 不依赖下一条会话事件（否则没新事件时宠物会一直停在庆祝脸）。
    tickTimer = setInterval(() => {
      const current = reducer
      if (!process || !current) return
      try {
        for (const message of current.tick()) process.send(message)
      } catch (error) {
        logger.warn?.(`dsh-assistant: 状态机 tick 失败: ${errorText(error)}`)
      }
    }, 1000)
    tickTimer.unref?.()
  } catch (error) {
    if (tickTimer) clearInterval(tickTimer)
    disposeAll()
    throw error
  }

  return {
    stop() {
      if (tickTimer) clearInterval(tickTimer)
      disposeAll()
    },
    get isRunning() { return process?.isRunning === true },
    /** 当前主角项目 */
    focus: () => reducer?.focus(),
    /** 所有项目状态（设置面板用来展示并行情况） */
    roster: () => reducer?.roster() ?? [],
    /** 挂着的完成通知（设置面板/测试查看） */
    notices: () => reducer?.pendingNotices() ?? [],
    /**
     * 客户端上报当前查看的会话：清理已有通知，并抑制后续完成通知。
     * null 表示已离开 DSH 或没有选中会话。
     * @returns 清掉了几条（0 表示本来就没有挂着的）
     */
    viewed: (sessionId) => {
      viewedSessionId = sessionId
      return sessionId === null ? 0 : markSeen(sessionId, 'client')
    },

    /**
     * 客户端取一条待执行命令（长轮询；没命令就等到超时或者下一条命令到达）。
     * 目前只有 `{ kind: 'open-session', sessionId }`。
     */
    nextCommand: (timeoutMs) => nextCommand(timeoutMs),

    /** 同步小助理多对话列表给原生悬浮窗（右键快捷打开 / 快速回复菜单）。 */
    syncAssistantSessions: (payload) => syncAssistantSessions(payload),

    /** 同步星河启智跨设备（如 Mac / 云主机）正在运行的任务状态，使本机桌面宠物实时显示进行中与完成通知。 */
    syncRemoteTasks(tasks = [], meta = null) {
      const list = Array.isArray(tasks) ? tasks : []
      for (const item of list) {
        const sid = String(item?.sessionId ?? item?.id ?? '').trim()
        if (sid) {
          knownRemoteTaskIds.add(sid)
          if (knownRemoteTaskIds.size > 200) {
            const oldest = knownRemoteTaskIds.values().next().value
            if (oldest) knownRemoteTaskIds.delete(oldest)
          }
        }
      }
      const recordStatus = (focusState) => {
        const cleanMeta = meta && typeof meta === 'object'
          ? {
            source: typeof meta.source === 'string' ? meta.source.slice(0, 32) : undefined,
            meshAvailable: typeof meta.meshAvailable === 'boolean' ? meta.meshAvailable : undefined,
            localMachineId: typeof meta.localMachineId === 'string' ? meta.localMachineId.slice(0, 40) : undefined,
            totalMeshSessions: Number.isFinite(Number(meta.totalMeshSessions)) ? Number(meta.totalMeshSessions) : undefined,
            meshActiveCount: Number.isFinite(Number(meta.meshActiveCount)) ? Number(meta.meshActiveCount) : undefined,
            domActiveCount: Number.isFinite(Number(meta.domActiveCount)) ? Number(meta.domActiveCount) : undefined,
            remoteAssistantCount: Number.isFinite(Number(meta.remoteAssistantCount)) ? Number(meta.remoteAssistantCount) : undefined,
            lastError: typeof meta.lastError === 'string' && meta.lastError ? meta.lastError.slice(0, 160) : undefined,
          }
          : null
        lastRemoteSyncStatus = {
          updatedAt: new Date().toISOString(),
          count: list.length,
          taskIds: list.map((item) => String(item?.sessionId ?? item?.id ?? '').trim()).filter(Boolean).slice(0, 12),
          focusState: focusState ?? null,
          ...(cleanMeta ? { meta: cleanMeta } : {}),
        }
        try {
          onRemoteTasksSynced?.(lastRemoteSyncStatus)
        } catch (err) {
          logger.debug?.(`dsh-assistant: 记录跨端任务同步状态失败: ${errorText(err)}`)
        }
      }
      if (!reducer) {
        recordStatus(null)
        return 0
      }
      try {
        const messages = reducer.syncRemoteTasks(list, { viewedSessionId })
        if (process) {
          for (const message of messages) process.send(message)
        }
        const focusState = reducer.focus()?.state ?? null
        if (list.length !== lastRemoteSyncCount) {
          lastRemoteSyncCount = list.length
          logger.info?.(`dsh-assistant: 跨设备任务同步 count=${list.length} focus=${focusState ?? 'IDLE'} source=${meta?.source ?? 'unknown'}`)
        }
        recordStatus(focusState)
        return list.length
      } catch (error) {
        logger.warn?.(`dsh-assistant: 同步跨端运行任务状态失败: ${errorText(error)}`)
        recordStatus(reducer?.focus?.()?.state ?? null)
        return 0
      }
    },

    /** 最近一次跨端任务同步摘要（供配置端点与诊断查看）。 */
    remoteSyncStatus: () => lastRemoteSyncStatus,

    /** 透传工作台/外部轻量通知到宠物气泡（纯展示，不做模型总结）。 */
    pushNotice(payload) {
      if (!process) return false
      send(postNotice(payload))
      return true
    },

    /** 主动清除一条工作台/宿主宠物通知（如 H20 已完成接入或切换本机 MLX 后自动收起）。 */
    clearNotice(id, reason = 'resolved') {
      if (!process || !id) return false
      const message = clearNotice(String(id), reason)
      if (!message) return false
      send(message)
      return true
    },

    /** 形象注册表实例（供设置端点与测试共用同一份）。 */
    skins: skinManager,

    /** 当前解析并生效的形象包摘要。 */
    activeSkin: () => activeSkin,

    /** 形象文件/清单变更后立刻向原生端热推（不重启 helper）。 */
    reloadSkin: ({ sendSkin = true, forceReload = true } = {}) => syncSkins({ sendSkin, forceReload }),

    /** 在桌宠上试播指定形象的某个动画 / 状态 / 动作（不影响持久化设置）。 */
    preview({ skinId, clip, state, action, message, ttlMs = 4500 } = {}) {
      if (!process) return { delivered: false, reason: 'helper-not-running' }
      const duration = Math.min(15_000, Math.max(1000, Math.round(Number(ttlMs) || 4500)))
      let targetSkin = activeSkin
      let temporarySwap = false
      if (skinId && skinId !== activeSkin?.id) {
        const detail = skinManager.getSkinDetail(skinId)
        if (!detail.valid) return { delivered: false, reason: 'skin-invalid' }
        targetSkin = {
          id: detail.id,
          manifestPath: detail.manifestPath,
          fallbackManifestPath: skinManager.builtinManifestPath,
          selfName: detail.selfName,
          effective: detail,
          lines: detail.lines,
        }
        temporarySwap = true
      }

      const eff = targetSkin?.effective ?? targetSkin
      let resolvedClip = typeof clip === 'string' && clip.trim() ? clip.trim() : undefined
      let resolvedAction = typeof action === 'string' && action.trim() ? action.trim() : undefined
      if (!resolvedClip && typeof state === 'string' && state.trim()) {
        const stateList = eff?.states?.[state.trim()] ?? []
        resolvedClip = stateList.find((cid) => eff?.clips?.[cid]?.valid !== false) ?? stateList[0]
      }
      if (!resolvedClip && !resolvedAction) {
        const idleList = eff?.states?.[PetState.IDLE] ?? []
        resolvedClip = idleList[0] ?? Object.keys(eff?.clips ?? {})[0]
      }
      if (!resolvedClip && !resolvedAction) return { delivered: false, reason: 'no-clip' }

      cancelPreviewRestore()
      if (temporarySwap) {
        process.send(buildSkinMessage(targetSkin))
        previewRestoreTimer = setTimeout(() => {
          previewRestoreTimer = undefined
          if (process && activeSkin) {
            process.send(buildSkinMessage(activeSkin))
          }
        }, duration + 300)
        previewRestoreTimer.unref?.()
      }

      process.send(createMessage(PetMessageKind.OVERLAY, {
        ...(resolvedClip ? { clip: resolvedClip } : {}),
        ...(resolvedAction ? { action: resolvedAction } : {}),
        message: String(message || (resolvedClip ? `试播：${resolvedClip}` : '试播预览')).slice(0, 48),
        ttlMs: duration,
      }))
      return {
        delivered: true,
        skinId: targetSkin.id,
        clip: resolvedClip ?? null,
        action: resolvedAction ?? null,
        temporarySwap,
      }
    },

    /** 宿主/设置面板触发一次互动。 */
    act(action) {
      if (!process) return false
      if (action === 'home' || action === 'hide') {
        process.send(createMessage(PetMessageKind.COMMAND, { action }))
        return true
      }
      const overlay = interactionMessage(action, { seed: Date.now(), lines: activeSkin?.lines })
      if (!overlay) return false
      process.send(overlay)
      return true
    },
  }
}

function skinSelectionKey(resolved = {}) {
  return `${resolved.skin ?? BUILTIN_SKIN_ID}\u0001${resolved.skinPath ?? ''}\u0001${globalThis.process?.env?.DSH_ASSISTANT_ASSET_ROOT ?? ''}`
}

/**
 * 下发给原生端的配置。
 *
 * **只下发用户显式设过的字段** —— 没设过的（settings 的用户层里没有）留给原生端
 * 自己那份 layout.json：否则只要宿主启动，就会把用户在悬浮窗菜单里调好的大小/配色
 * 推回默认值（现象就是"调整大小后重启又恢复原来的大小"）。
 */
export function configMessage(resolved, settings) {
  const message = createMessage(PetMessageKind.CONFIG, {})
  for (const field of NATIVE_FIELDS) {
    if (settings.overridden?.(field)) message[field] = resolved[field]
  }
  return message
}


export function parseWorkbenchCommand(target) {
  const raw = String(target ?? '').trim()
  if (!raw.startsWith('workbench:')) return null
  const parts = raw.slice('workbench:'.length).split(':').filter(Boolean)
  if (parts[0] === 'settings') {
    const tab = parts[1] || 'workspace'
    return {
      kind: 'open-workbench',
      page: tab === 'voice' || tab === 'audio' ? 'sources' : 'today',
      settingsTab: tab,
    }
  }
  if (parts[0] === 'page' && parts[1]) {
    return {
      kind: 'open-workbench',
      page: parts[1],
      settingsTab: null,
    }
  }
  return { kind: 'open-workbench', page: 'today', settingsTab: null }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
