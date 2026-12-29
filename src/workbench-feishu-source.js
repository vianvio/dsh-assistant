/**
 * workbench-feishu-source —— 基于本机 `lark-cli` 的飞书（Feishu/Lark）只读接入层（日历 + 对话）。
 *
 * 设计约束：
 *  1. 严格只读：仅调用 `auth status`、`calendar +agenda --as user`、`im +chat-list --as user`、
 *     `im +chat-messages-list --as user`，绝不发送消息、不改日程、不下载二进制资源；
 *  2. 最小权限（Split-Flow OAuth）：未登录个人身份时绝不阻塞主进程，返回 `login_required`，
 *     用户点击「飞书授权」后调用 `--no-wait --json` 获取授权链接并在确认后完成 `--device-code` 登录；
 *  3. 自动发现 `lark-cli`（兼容 Electron/GUI 进程未继承 nvm PATH 的场景），带 5 分钟内存缓存与同步 peek()；
 *  4. 零密钥落库：所有 OAuth 令牌完全托管在 `lark-cli` 本机安全存储中，本模块绝不读取或打印 token；
 *  5. 支持 execFileImpl / binPath 注入，单测零网络、跨平台可复现。
 */

import { execFile as nodeExecFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { classifyCalendarEventTiming } from './workbench-system-schedule.js'

const execFileAsync = promisify(nodeExecFile)

const DEFAULT_CACHE_TTL_MS = 5 * 60_000
const STATUS_TIMEOUT_MS = 7_000
const READ_TIMEOUT_MS = 12_000
const LOGIN_TIMEOUT_MS = 25_000
const MAX_FEISHU_EVENTS = 25
const MAX_FEISHU_CHATS = 8
const MAX_MESSAGES_PER_CHAT = 6
const IM_FETCH_CONCURRENCY = 3

export const FEISHU_CALENDAR_SCOPES = Object.freeze([
  'calendar:calendar:readonly',
  'calendar:calendar.event:read',
])
export const FEISHU_IM_SCOPES = Object.freeze([
  'im:chat:read',
  'im:message:readonly',
  'im:message.p2p_msg:get_as_user',
  'im:message.group_msg:get_as_user',
  'im:message.reactions:read',
  'contact:user.base:readonly',
])

function clip(value, maxLen) {
  const s = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function parseVersionTuple(dirName) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(String(dirName ?? ''))
  if (!m) return [0, 0, 0]
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareVersionDesc(a, b) {
  const va = parseVersionTuple(a)
  const vb = parseVersionTuple(b)
  for (let i = 0; i < 3; i += 1) {
    if (vb[i] !== va[i]) return vb[i] - va[i]
  }
  return String(b).localeCompare(String(a))
}

/**
 * 发现本机 `lark-cli` 可执行路径（兼容 GUI 应用未继承交互 shell nvm PATH）。
 */
export function resolveLarkCliPath({
  explicitPath = '',
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  existsImpl = existsSync,
  readdirImpl = readdirSync,
} = {}) {
  const candidates = []
  const push = (p) => {
    const s = String(p ?? '').trim()
    if (s && !candidates.includes(s)) candidates.push(s)
  }

  push(explicitPath)
  push(env.LARK_CLI_PATH)
  const isWin = platform === 'win32'
  const pathJoin = isWin ? win32.join : posix.join
  const binNames = isWin ? ['lark-cli.cmd', 'lark-cli.exe', 'lark-cli'] : ['lark-cli']
  const pathEnv = String(env.PATH ?? '')
  for (const seg of pathEnv.split(isWin ? ';' : ':')) {
    if (!seg) continue
    for (const name of binNames) push(pathJoin(seg, name))
  }
  if (isWin) {
    const appData = String(env.APPDATA ?? '').trim()
    if (appData) {
      for (const name of binNames) push(pathJoin(appData, 'npm', name))
    }
  } else {
    push('/opt/homebrew/bin/lark-cli')
    push('/usr/local/bin/lark-cli')
    push(pathJoin(homeDir, '.local', 'bin', 'lark-cli'))
  }

  // 扫描 nvm 目录，优先取最新版本的 lark-cli
  const nvmVersionsDir = pathJoin(homeDir, '.nvm', 'versions', 'node')
  if (existsImpl(nvmVersionsDir)) {
    try {
      const dirs = readdirImpl(nvmVersionsDir).sort(compareVersionDesc)
      for (const ver of dirs) {
        push(pathJoin(nvmVersionsDir, ver, 'bin', 'lark-cli'))
      }
    } catch {
      // 忽略无法扫描的 nvm 子目录，继续检查其他候选路径
      candidates.push()
    }
  }

  for (const candidate of candidates) {
    try {
      if (existsImpl(candidate)) return candidate
    } catch {
      // 跳过无权访问的候选路径
      continue
    }
  }
  return ''
}

function parseCliJson(rawStdout) {
  const text = String(rawStdout ?? '').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    // 兼容前后混入非 JSON 提示行的场景：提取最外层 JSON 对象
    const first = text.indexOf('{')
    const last = text.lastIndexOf('}')
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(text.slice(first, last + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

function parseFeishuTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'object') {
    if (raw.datetime !== undefined) return parseFeishuTimestamp(raw.datetime)
    if (raw.dateTime !== undefined) return parseFeishuTimestamp(raw.dateTime)
    if (raw.timestamp !== undefined) return parseFeishuTimestamp(raw.timestamp)
    if (raw.date) return parseFeishuTimestamp(`${raw.date}T00:00:00`)
    if (raw.time) return parseFeishuTimestamp(raw.time)
    return null
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000
    return new Date(ms).toISOString()
  }
  const s = String(raw).trim()
  if (!s) return null
  if (/^\d{10,13}$/u.test(s)) {
    const num = Number(s)
    const ms = s.length >= 13 ? num : num * 1000
    return new Date(ms).toISOString()
  }
  const parsed = Date.parse(s)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

function isFeishuAllDay(rawStart) {
  if (!rawStart) return false
  if (typeof rawStart === 'object' && rawStart.date && !rawStart.timestamp && !rawStart.datetime && !rawStart.dateTime) return true
  if (typeof rawStart === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(rawStart.trim())) return true
  return false
}

/** 将 `lark-cli calendar +agenda --format json` 归一化为统一日程结构。 */
export function normalizeFeishuCalendarEvents(payload, nowMs) {
  const container = payload?.data ?? payload
  const rawList = Array.isArray(container?.items) ? container.items
    : (Array.isArray(container?.events) ? container.events
      : (Array.isArray(container?.agenda) ? container.agenda
        : (Array.isArray(container) ? container : [])))
  const out = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const status = String(raw.status ?? '').toLowerCase()
    const rsvp = String(raw.rsvp_status ?? raw.self_rsvp_status ?? '').toLowerCase()
    if (status === 'cancelled' || status === 'canceled' || rsvp === 'declined') continue
    const title = clip(raw.summary ?? raw.title ?? raw.name ?? '', 120)
    if (!title) continue
    const startRaw = raw.start_time ?? raw.start ?? raw.startAt
    const endRaw = raw.end_time ?? raw.end ?? raw.endAt
    const startAt = parseFeishuTimestamp(startRaw)
    const endAt = parseFeishuTimestamp(endRaw)
    const isAllDay = Boolean(raw.is_all_day ?? raw.all_day ?? isFeishuAllDay(startRaw))
    const locObj = raw.location
    const location = clip(
      typeof locObj === 'string'
        ? locObj
        : (locObj?.name || locObj?.address || raw.meeting_room || ''),
      100,
    )
    const notes = clip(raw.description ?? raw.notes ?? '', 180)
    const evObj = {
      id: `feishu:${clip(raw.event_id ?? raw.id ?? `${title}:${startAt ?? ''}`, 140)}`,
      title,
      calendarName: clip(raw.calendar_name || '飞书日历', 60),
      source: 'feishu',
      startAt,
      endAt,
      isAllDay,
      location,
      notes,
    }
    const timing = classifyCalendarEventTiming(evObj, nowMs)
    if (timing.state === 'ended') continue
    out.push({
      ...evObj,
      timingState: timing.state,
      minutesUntil: timing.minutesUntil,
    })
  }
  out.sort((a, b) => String(a.startAt || '9999').localeCompare(String(b.startAt || '9999')))
  return out.slice(0, MAX_FEISHU_EVENTS)
}

function extractMessageText(rawContent, msgType = '') {
  if (rawContent === null || rawContent === undefined) return ''
  if (typeof rawContent === 'string') {
    const trimmed = rawContent.trim()
    if (!trimmed) return ''
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed)
        if (typeof obj?.text === 'string') return clip(obj.text, 220)
        if (typeof obj?.title === 'string') {
          const bodyText = Array.isArray(obj.content)
            ? obj.content.flat().map((n) => n?.text || '').filter(Boolean).join(' ')
            : ''
          return clip([obj.title, bodyText].filter(Boolean).join('：'), 220)
        }
        return clip(trimmed, 200)
      } catch {
        return clip(trimmed, 220)
      }
    }
    return clip(trimmed, 220)
  }
  if (typeof rawContent === 'object') {
    if (typeof rawContent.text === 'string') return clip(rawContent.text, 220)
    return clip(JSON.stringify(rawContent), 200)
  }
  return msgType ? `[${msgType}]` : ''
}

export function normalizeFeishuChatMessages(chat, payload, { selfOpenId = '', nowMs = Date.now(), maxRecent = 4 } = {}) {
  const container = payload?.data ?? payload
  const rawList = Array.isArray(container?.messages) ? container.messages
    : (Array.isArray(container?.items) ? container.items : [])
  const messages = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || raw.deleted === true) continue
    const msgType = String(raw.msg_type ?? raw.type ?? 'text').toLowerCase()
    if (msgType === 'system') continue
    const text = extractMessageText(raw.content ?? raw.body?.content ?? raw.text, msgType)
    if (!text) continue
    const senderObj = raw.sender && typeof raw.sender === 'object' ? raw.sender : {}
    const senderId = String(senderObj.id ?? senderObj.open_id ?? senderObj.sender_id ?? '').trim()
    const senderName = clip(senderObj.name ?? senderObj.display_name ?? (senderId ? senderId.slice(0, 12) : '对方'), 40)
    const createTime = parseFeishuTimestamp(raw.create_time ?? raw.created_at ?? raw.createTime)
    const mentions = Array.isArray(raw.mentions) ? raw.mentions : []
    const mentionedMe = Boolean(
      selfOpenId && mentions.some((m) => String(m?.id ?? m?.open_id ?? '') === selfOpenId),
    )
    const isSelf = Boolean(selfOpenId && senderId && senderId === selfOpenId)
    messages.push({
      messageId: String(raw.message_id ?? raw.id ?? ''),
      msgType,
      senderId,
      senderName,
      isSelf,
      mentionedMe,
      text,
      createTime,
    })
  }
  if (!messages.length) return null

  messages.sort((a, b) => String(b.createTime || '').localeCompare(String(a.createTime || '')))
  const latest = messages[0]
  const latestMs = latest.createTime ? Date.parse(latest.createTime) : NaN
  const ageMs = Number.isFinite(latestMs) ? Math.max(0, nowMs - latestMs) : Infinity
  const chatMode = String(chat.chat_mode ?? chat.chatMode ?? (chat.p2p_target_id ? 'p2p' : 'group')).toLowerCase()
  const anyMentionedMe = messages.slice(0, 4).some((m) => m.mentionedMe && !m.isSelf)
  const awaitingMyReply = Boolean(
    !latest.isSelf
    && ageMs <= 18 * 3_600_000
    && (chatMode === 'p2p' || anyMentionedMe),
  )

  return {
    chatId: String(chat.chat_id ?? chat.chatId ?? ''),
    name: clip(chat.name || (chatMode === 'p2p' ? latest.senderName : '飞书群聊'), 64),
    chatMode,
    external: Boolean(chat.external),
    lastMessageId: latest.messageId || '',
    lastMessageAt: latest.createTime,
    lastSenderName: latest.senderName,
    lastSenderIsSelf: latest.isSelf,
    lastMessageText: latest.text,
    mentionedMe: anyMentionedMe,
    awaitingMyReply,
    recentMessages: messages.slice(0, Math.max(1, Math.min(30, Number(maxRecent) || 4))).reverse(),
  }
}

function extractMissingScopes(parsedErr, stderrText = '') {
  const out = new Set()
  const violations = [
    ...(Array.isArray(parsedErr?.permission_violations) ? parsedErr.permission_violations : []),
    ...(Array.isArray(parsedErr?.error?.permission_violations) ? parsedErr.error.permission_violations : []),
    ...(Array.isArray(parsedErr?.missing_scopes) ? parsedErr.missing_scopes : []),
    ...(Array.isArray(parsedErr?.error?.missing_scopes) ? parsedErr.error.missing_scopes : []),
  ]
  for (const v of violations) {
    if (typeof v === 'string' && v.trim()) out.add(v.trim())
    else if (typeof v?.scope === 'string' && v.scope.trim()) out.add(v.scope.trim())
  }
  const combined = `${JSON.stringify(parsedErr ?? '')} ${stderrText}`
  for (const m of combined.matchAll(/\b(?:calendar|im|contact):[a-z0-9._:]+\b/giu)) {
    out.add(m[0])
  }
  return [...out]
}

export function createFeishuSourceProvider({
  binPath = '',
  execFileImpl = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  logger = console,
  now = () => Date.now(),
  env = process.env,
} = {}) {
  const runExecFile = execFileImpl || ((file, args, opts) => execFileAsync(file, args, opts))

  let cached = {
    available: false,
    binPath: '',
    status: 'idle', // 'idle' | 'not_installed' | 'login_required' | 'authorized' | 'disabled' | 'error'
    calendarStatus: 'idle',
    imStatus: 'idle',
    userName: '',
    openId: '',
    brand: 'feishu',
    missingScopes: [],
    pendingAuth: null, // { verificationUrl, deviceCode, expiresAt, scopes }
    events: [],
    conversations: [],
    lastSyncedAt: null,
    error: null,
  }
  let lastSyncedMs = 0
  let lastKey = ''
  let inFlight = null

  function getBinPath(explicitOverride = '') {
    const chosen = String(explicitOverride || binPath || '').trim()
    if (chosen) return chosen
    return resolveLarkCliPath({ env })
  }

  function buildCliEnv(resolvedBin) {
    const binDir = resolvedBin ? dirname(resolvedBin) : ''
    const curPath = String(env.PATH ?? '')
    const nextPath = binDir && !curPath.split(delimiter).includes(binDir)
      ? `${binDir}${delimiter}${curPath}`
      : curPath
    return {
      ...env,
      PATH: nextPath,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    }
  }

  async function execLark(resolvedBin, args, timeout = READ_TIMEOUT_MS) {
    const res = await runExecFile(resolvedBin, args, {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: buildCliEnv(resolvedBin),
    })
    return {
      stdout: String(res?.stdout ?? res ?? ''),
      stderr: String(res?.stderr ?? ''),
    }
  }

  function peek() {
    const curMs = now()
    // 实时刷新飞书日程相对分钟数（不触发子进程）
    const events = (cached.events ?? [])
      .map((ev) => {
        const timing = classifyCalendarEventTiming(ev, curMs)
        return timing.state === 'ended' ? null : { ...ev, timingState: timing.state, minutesUntil: timing.minutesUntil }
      })
      .filter(Boolean)
    return {
      ...cached,
      events,
      conversations: Array.isArray(cached.conversations) ? cached.conversations : [],
      missingScopes: Array.isArray(cached.missingScopes) ? cached.missingScopes : [],
      pendingAuth: cached.pendingAuth && (!cached.pendingAuth.expiresAt || Date.parse(cached.pendingAuth.expiresAt) > curMs)
        ? cached.pendingAuth
        : null,
    }
  }

  function clearCache() {
    lastSyncedMs = 0
    lastKey = ''
  }

  async function startLogin({ includeCalendar = true, includeIm = true, binPath: binOverride = '' } = {}) {
    const resolvedBin = getBinPath(binOverride)
    if (!resolvedBin) {
      cached = { ...cached, available: false, status: 'not_installed', error: '本机未检测到 lark-cli' }
      return { ok: false, error: '本机未检测到 lark-cli', feishu: peek() }
    }
    const scopeSet = new Set([
      ...(includeCalendar ? FEISHU_CALENDAR_SCOPES : []),
      ...(includeIm ? FEISHU_IM_SCOPES : []),
    ])
    for (const s of cached.missingScopes ?? []) {
      if (
        (includeCalendar && s.startsWith('calendar:'))
        || (includeIm && (s.startsWith('im:') || s.startsWith('contact:')))
      ) {
        scopeSet.add(s)
      }
    }
    const scopes = [...scopeSet]
    if (!scopes.length) {
      return { ok: false, error: '请至少开启飞书日历或飞书对话读取之一', feishu: peek() }
    }
    try {
      const { stdout } = await execLark(
        resolvedBin,
        ['auth', 'login', '--scope', scopes.join(' '), '--no-wait', '--json'],
        LOGIN_TIMEOUT_MS,
      )
      const data = parseCliJson(stdout) ?? {}
      const payload = data.data ?? data
      const verificationUrl = String(payload.verification_uri_complete || payload.verification_url || '').trim()
      const deviceCode = String(payload.device_code || '').trim()
      const expiresIn = Number(payload.expires_in) || 300
      if (!verificationUrl || !deviceCode) {
        const msg = clip(payload.message || data.message || '未获取到飞书授权链接', 200)
        logger?.warn?.(`dsh-assistant: 发起飞书 OAuth 授权失败: ${msg}`)
        return { ok: false, error: msg, feishu: peek() }
      }
      const pendingAuth = {
        verificationUrl,
        deviceCode,
        scopes,
        expiresAt: new Date(now() + expiresIn * 1000).toISOString(),
      }
      cached = {
        ...cached,
        available: true,
        binPath: resolvedBin,
        status: 'login_required',
        pendingAuth,
        error: null,
      }
      return { ok: true, verificationUrl, deviceCode, expiresIn, feishu: peek() }
    } catch (err) {
      const msg = clip(err?.stderr || err?.message || String(err), 240)
      logger?.warn?.(`dsh-assistant: 发起飞书 OAuth 授权异常: ${msg}`)
      return { ok: false, error: msg, feishu: peek() }
    }
  }

  async function completeLogin({ deviceCode = '', includeCalendar = true, includeIm = true, binPath: binOverride = '' } = {}) {
    const resolvedBin = getBinPath(binOverride)
    if (!resolvedBin) {
      return { ok: false, error: '本机未检测到 lark-cli', feishu: peek() }
    }
    const code = String(deviceCode || cached.pendingAuth?.deviceCode || '').trim()
    if (!code) {
      // 用户可能已在终端手动完成 `lark-cli auth login`，直接强制刷新状态即可
      clearCache()
      const refreshed = await refresh({ includeCalendar, includeIm, binPath: binOverride, force: true })
      return { ok: refreshed.status === 'authorized', feishu: refreshed }
    }
    try {
      await execLark(resolvedBin, ['auth', 'login', '--device-code', code, '--json'], LOGIN_TIMEOUT_MS)
      cached = { ...cached, pendingAuth: null, error: null }
      clearCache()
      const refreshed = await refresh({ includeCalendar, includeIm, binPath: binOverride, force: true })
      return { ok: refreshed.status === 'authorized', feishu: refreshed }
    } catch (err) {
      const msg = clip(err?.stderr || err?.message || String(err), 240)
      logger?.warn?.(`dsh-assistant: 完成飞书 OAuth 授权失败: ${msg}`)
      return { ok: false, error: msg, feishu: peek() }
    }
  }

  async function refresh({
    includeCalendar = true,
    includeIm = true,
    binPath: binOverride = '',
    force = false,
  } = {}) {
    const curMs = now()
    const isoNow = new Date(curMs).toISOString()

    if (!includeCalendar && !includeIm) {
      cached = {
        ...cached,
        status: 'disabled',
        calendarStatus: 'disabled',
        imStatus: 'disabled',
        events: [],
        conversations: [],
        lastSyncedAt: isoNow,
        error: null,
      }
      lastSyncedMs = curMs
      lastKey = 'off'
      return peek()
    }

    const resolvedBin = getBinPath(binOverride)
    if (!resolvedBin) {
      cached = {
        ...cached,
        available: false,
        binPath: '',
        status: 'not_installed',
        calendarStatus: 'not_installed',
        imStatus: 'not_installed',
        events: [],
        conversations: [],
        lastSyncedAt: isoNow,
        error: null,
      }
      lastSyncedMs = curMs
      lastKey = 'missing'
      return peek()
    }

    const reqKey = `${includeCalendar ? 1 : 0}:${includeIm ? 1 : 0}`
    if (!force && lastKey === reqKey && lastSyncedMs > 0 && (curMs - lastSyncedMs) < cacheTtlMs) {
      return peek()
    }
    if (inFlight && !force) return inFlight

    const work = (async () => {
      try {
        // 1) 检查 lark-cli 用户身份登录状态
        const statusRes = await execLark(resolvedBin, ['auth', 'status', '--json'], STATUS_TIMEOUT_MS)
        const authJson = parseCliJson(statusRes.stdout) ?? {}
        const userIdentity = authJson?.identities?.user ?? {}
        const userReady = userIdentity.status === 'ready' || userIdentity.available === true
        const userName = clip(userIdentity.userName ?? userIdentity.name ?? '', 60)
        const openId = String(userIdentity.openId ?? userIdentity.open_id ?? '').trim()
        const brand = String(authJson.brand ?? 'feishu')

        if (!userReady) {
          cached = {
            ...cached,
            available: true,
            binPath: resolvedBin,
            status: 'login_required',
            calendarStatus: includeCalendar ? 'login_required' : 'disabled',
            imStatus: includeIm ? 'login_required' : 'disabled',
            userName: '',
            openId: '',
            brand,
            events: [],
            conversations: [],
            lastSyncedAt: new Date(now()).toISOString(),
            error: null,
          }
          lastSyncedMs = now()
          lastKey = reqKey
          return peek()
        }

        const missingScopes = new Set()
        let calendarStatus = includeCalendar ? 'authorized' : 'disabled'
        let imStatus = includeIm ? 'authorized' : 'disabled'
        let events = []
        let conversations = []

        // 2) 并行拉取飞书日历（今天~明晚）与近期活跃未免打扰对话列表
        const startIso = new Date(curMs - 2 * 3_600_000).toISOString()
        const endIso = new Date(curMs + 42 * 3_600_000).toISOString()
        const imSinceIso = new Date(curMs - 24 * 3_600_000).toISOString()

        const fetchCalendar = async () => {
          if (!includeCalendar) return
          try {
            const calRes = await execLark(
              resolvedBin,
              ['calendar', '+agenda', '--as', 'user', '--start', startIso, '--end', endIso, '--format', 'json'],
              READ_TIMEOUT_MS,
            )
            const parsed = parseCliJson(calRes.stdout)
            if (parsed?.ok === false || parsed?.error) {
              const scopes = extractMissingScopes(parsed, calRes.stderr)
              scopes.forEach((s) => missingScopes.add(s))
              calendarStatus = scopes.length ? 'scope_required' : 'error'
              logger?.debug?.(`dsh-assistant: 飞书日历读取受限: ${clip(parsed?.error?.message || parsed?.message || calRes.stderr, 160)}`)
              return
            }
            events = normalizeFeishuCalendarEvents(parsed, now())
          } catch (err) {
            const parsedErr = parseCliJson(err?.stdout || err?.stderr)
            const scopes = extractMissingScopes(parsedErr, String(err?.stderr || err?.message || ''))
            scopes.forEach((s) => missingScopes.add(s))
            calendarStatus = scopes.length ? 'scope_required' : 'error'
            logger?.warn?.(`dsh-assistant: 读取飞书日历失败（已安全降级）: ${clip(err?.message ?? err, 200)}`)
          }
        }

        const fetchIm = async () => {
          if (!includeIm) return
          try {
            let listRes
            let parsedList
            try {
              listRes = await execLark(
                resolvedBin,
                ['im', '+chat-list', '--as', 'user', '--types', 'p2p,group', '--sort', 'active_time', '--exclude-muted', '--page-size', '12', '--format', 'json'],
                READ_TIMEOUT_MS,
              )
              parsedList = parseCliJson(listRes.stdout)
            } catch (muteErr) {
              const muteText = `${muteErr?.stdout ?? ''} ${muteErr?.stderr ?? ''} ${muteErr?.message ?? ''}`
              if (/user_setting|mute/iu.test(muteText)) {
                logger?.debug?.('dsh-assistant: 飞书免打扰过滤权限未开启，自动降级为不过滤免打扰拉取活跃对话')
                listRes = await execLark(
                  resolvedBin,
                  ['im', '+chat-list', '--as', 'user', '--types', 'p2p,group', '--sort', 'active_time', '--page-size', '12', '--format', 'json'],
                  READ_TIMEOUT_MS,
                )
                parsedList = parseCliJson(listRes.stdout)
              } else {
                throw muteErr
              }
            }
            if ((parsedList?.ok === false || parsedList?.error) && /user_setting|mute/iu.test(`${JSON.stringify(parsedList)} ${listRes?.stderr ?? ''}`)) {
              logger?.debug?.('dsh-assistant: 飞书免打扰过滤返回受限，降级拉取活跃对话列表')
              listRes = await execLark(
                resolvedBin,
                ['im', '+chat-list', '--as', 'user', '--types', 'p2p,group', '--sort', 'active_time', '--page-size', '12', '--format', 'json'],
                READ_TIMEOUT_MS,
              )
              parsedList = parseCliJson(listRes.stdout)
            }
            if (parsedList?.ok === false || parsedList?.error) {
              const scopes = extractMissingScopes(parsedList, listRes.stderr)
              scopes.forEach((s) => missingScopes.add(s))
              imStatus = scopes.length ? 'scope_required' : 'error'
              logger?.debug?.(`dsh-assistant: 飞书会话列表读取受限: ${clip(parsedList?.error?.message || parsedList?.message || listRes.stderr, 160)}`)
              return
            }
            const container = parsedList?.data ?? parsedList
            const rawChats = Array.isArray(container?.chats) ? container.chats
              : (Array.isArray(container?.items) ? container.items : [])
            const targetChats = rawChats
              .filter((c) => c && (c.chat_id || c.chatId) && c.chat_status !== 'dissolved')
              .slice(0, MAX_FEISHU_CHATS)

            // 有界并发（<=3）拉取近 24h 活跃对话最近消息
            const results = []
            let imMissingScopeHit = false
            for (let i = 0; i < targetChats.length; i += IM_FETCH_CONCURRENCY) {
              if (imMissingScopeHit) break
              const batch = targetChats.slice(i, i + IM_FETCH_CONCURRENCY)
              const settled = await Promise.all(batch.map(async (chat) => {
                const chatId = String(chat.chat_id ?? chat.chatId)
                try {
                  const msgRes = await execLark(
                    resolvedBin,
                    [
                      'im', '+chat-messages-list',
                      '--as', 'user',
                      '--chat-id', chatId,
                      '--start', imSinceIso,
                      '--order', 'desc',
                      '--page-size', String(MAX_MESSAGES_PER_CHAT),
                      '--no-reactions',
                      '--format', 'json',
                    ],
                    READ_TIMEOUT_MS,
                  )
                  const parsedMsgs = parseCliJson(msgRes.stdout)
                  if (parsedMsgs?.ok === false || parsedMsgs?.error) {
                    const scopes = extractMissingScopes(parsedMsgs, msgRes.stderr)
                    if (scopes.length) {
                      scopes.forEach((s) => missingScopes.add(s))
                      imMissingScopeHit = true
                      imStatus = 'scope_required'
                    }
                    return null
                  }
                  return normalizeFeishuChatMessages(chat, parsedMsgs, { selfOpenId: openId, nowMs: now() })
                } catch (err) {
                  const parsedErr = parseCliJson(err?.stdout || err?.stderr)
                  const scopes = extractMissingScopes(parsedErr, `${err?.stdout ?? ''} ${err?.stderr ?? ''} ${err?.message ?? ''}`)
                  if (scopes.length) {
                    scopes.forEach((s) => missingScopes.add(s))
                    imMissingScopeHit = true
                    imStatus = 'scope_required'
                    return null
                  }
                  logger?.debug?.(`dsh-assistant: 拉取飞书对话(${chatId})消息跳过: ${clip(err?.message ?? err, 140)}`)
                  return null
                }
              }))
              for (const item of settled) {
                if (item) results.push(item)
              }
            }
            if (imMissingScopeHit) {
              logger?.info?.(`dsh-assistant: 飞书对话读取缺少只读权限，待用户补充授权: ${[...missingScopes].join(', ')}`)
            }
            results.sort((a, b) => (
              Number(b.awaitingMyReply) - Number(a.awaitingMyReply)
              || String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || ''))
            ))
            conversations = results
          } catch (err) {
            const parsedErr = parseCliJson(err?.stdout || err?.stderr)
            const scopes = extractMissingScopes(parsedErr, String(err?.stderr || err?.message || ''))
            scopes.forEach((s) => missingScopes.add(s))
            imStatus = scopes.length ? 'scope_required' : 'error'
            logger?.warn?.(`dsh-assistant: 读取飞书对话失败（已安全降级）: ${clip(err?.message ?? err, 200)}`)
          }
        }

        await Promise.all([fetchCalendar(), fetchIm()])

        cached = {
          available: true,
          binPath: resolvedBin,
          status: 'authorized',
          calendarStatus,
          imStatus,
          userName,
          openId,
          brand,
          missingScopes: [...missingScopes],
          pendingAuth: null,
          events,
          conversations,
          lastSyncedAt: new Date(now()).toISOString(),
          error: null,
        }
        lastSyncedMs = now()
        lastKey = reqKey
        return peek()
      } catch (err) {
        const msg = clip(err?.stderr || err?.message || String(err), 240)
        logger?.warn?.(`dsh-assistant: 检查飞书 lark-cli 状态失败（已安全降级）: ${msg}`)
        cached = {
          ...cached,
          available: true,
          binPath: resolvedBin,
          status: 'error',
          lastSyncedAt: new Date(now()).toISOString(),
          error: msg,
        }
        lastSyncedMs = now()
        lastKey = reqKey
        return peek()
      } finally {
        if (inFlight === work) inFlight = null
      }
    })()

    if (!force) inFlight = work
    return work
  }

  /**
   * 按需下钻指定飞书会话的近期完整上下文（严格只读，最多拉取近 72h 内 20 条消息）。
   * 绝不触发 OAuth 登录弹窗；若缺少读消息权限则同步标记 `imStatus='scope_required'` 并短路返回。
   */
  async function fetchChatHistory(chatId, {
    limit = 20,
    lookbackHours = 72,
    binPath: binOverride = '',
  } = {}) {
    const cleanChatId = String(chatId ?? '').trim()
    if (!cleanChatId) return { ok: false, status: 'unavailable', reason: 'invalid_chat_id', messages: [] }
    const resolvedBin = getBinPath(binOverride)
    if (!resolvedBin) return { ok: false, status: 'unavailable', reason: 'not_installed', messages: [] }
    if (cached.status === 'login_required') {
      return { ok: false, status: 'unavailable', reason: 'login_required', messages: [] }
    }
    if (cached.imStatus === 'scope_required') {
      return {
        ok: false,
        status: 'unavailable',
        reason: 'scope_required',
        missingScopes: [...(cached.missingScopes ?? [])],
        messages: [],
      }
    }
    const safeLimit = Math.max(2, Math.min(25, Number(limit) || 20))
    const safeLookbackMs = Math.max(6, Math.min(168, Number(lookbackHours) || 72)) * 3_600_000
    const sinceIso = new Date(now() - safeLookbackMs).toISOString()
    try {
      const msgRes = await execLark(
        resolvedBin,
        [
          'im', '+chat-messages-list',
          '--as', 'user',
          '--chat-id', cleanChatId,
          '--start', sinceIso,
          '--order', 'desc',
          '--page-size', String(safeLimit),
          '--no-reactions',
          '--format', 'json',
        ],
        READ_TIMEOUT_MS,
      )
      const parsedMsgs = parseCliJson(msgRes.stdout)
      if (parsedMsgs?.ok === false || parsedMsgs?.error) {
        const scopes = extractMissingScopes(parsedMsgs, msgRes.stderr)
        if (scopes.length) {
          const mergedScopes = [...new Set([...(cached.missingScopes ?? []), ...scopes])]
          cached = { ...cached, imStatus: 'scope_required', missingScopes: mergedScopes }
          logger?.info?.(`dsh-assistant: 飞书对话下钻(${cleanChatId})缺少只读权限: ${mergedScopes.join(', ')}`)
          return { ok: false, status: 'unavailable', reason: 'scope_required', missingScopes: mergedScopes, messages: [] }
        }
        logger?.debug?.(`dsh-assistant: 飞书对话下钻(${cleanChatId})返回受限: ${clip(parsedMsgs?.error?.message || parsedMsgs?.message || msgRes.stderr, 160)}`)
        return { ok: false, status: 'unavailable', reason: 'cli_error', messages: [] }
      }
      const existingConv = (cached.conversations ?? []).find((c) => c.chatId === cleanChatId)
      const normalized = normalizeFeishuChatMessages(
        existingConv
          ? { chat_id: cleanChatId, name: existingConv.name, chat_mode: existingConv.chatMode, external: existingConv.external }
          : { chat_id: cleanChatId },
        parsedMsgs,
        { selfOpenId: cached.openId, nowMs: now(), maxRecent: safeLimit },
      )
      if (!normalized || !normalized.recentMessages.length) {
        return { ok: true, status: 'exhausted', chatId: cleanChatId, messages: [] }
      }
      return {
        ok: true,
        status: normalized.recentMessages.length <= 1 ? 'exhausted' : 'ok',
        chatId: cleanChatId,
        name: normalized.name,
        chatMode: normalized.chatMode,
        lastMessageId: normalized.lastMessageId,
        lastMessageAt: normalized.lastMessageAt,
        awaitingMyReply: normalized.awaitingMyReply,
        mentionedMe: normalized.mentionedMe,
        messages: normalized.recentMessages,
      }
    } catch (err) {
      const parsedErr = parseCliJson(err?.stdout || err?.stderr)
      const scopes = extractMissingScopes(parsedErr, `${err?.stdout ?? ''} ${err?.stderr ?? ''} ${err?.message ?? ''}`)
      if (scopes.length) {
        const mergedScopes = [...new Set([...(cached.missingScopes ?? []), ...scopes])]
        cached = { ...cached, imStatus: 'scope_required', missingScopes: mergedScopes }
        logger?.info?.(`dsh-assistant: 飞书对话下钻(${cleanChatId})缺少只读权限: ${mergedScopes.join(', ')}`)
        return { ok: false, status: 'unavailable', reason: 'scope_required', missingScopes: mergedScopes, messages: [] }
      }
      logger?.debug?.(`dsh-assistant: 飞书对话下钻(${cleanChatId})失败（已安全降级）: ${clip(err?.message ?? err, 160)}`)
      return { ok: false, status: 'unavailable', reason: 'exec_error', messages: [] }
    }
  }

  return {
    peek,
    refresh,
    fetchChatHistory,
    startLogin,
    completeLogin,
    clearCache,
  }
}
