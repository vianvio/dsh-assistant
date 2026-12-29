/**
 * workbench-feishu-source —— 基于本机飞书登录态与客户端只读协议的飞书接入层（日历 + 对话 + 按需下钻）。
 *
 * 设计约束（替代原 `lark-cli` + 开放平台 OAuth 权限方案）：
 *  1. 免开放平台应用与管理员权限审批：通过独立浏览器窗口扫码获取本人飞书登录 Cookie（`session`/`sl_session`），
 *     每次会话校验自动合并响应中的 `Set-Cookie` 续期（约 1 年滚动有效）；
 *  2. 严格只读：仅调用 `is_logged_in/` 及飞书客户端协议只读查询命令（Feed / 会话 / 消息 / 成员 / 日历），
 *     不包含任何发送消息或修改日程的命令；
 *  3. 零 Python / 零 `pb_server.desc` 运行时依赖：纯 Node.js 协议编解码，原生跨 macOS / Windows 运行；
 *  4. 零密钥泄露：Cookie 与会话元信息仅以 `0o600` 权限落盘在本机隔离状态目录（`<stateDir>/cookies.json`），
 *     绝不写入 SQLite、云端同步快照或任何日志；
 *  5. 支持 `fetchImpl` / `cdpCallImpl` / `spawnBrowserImpl` / `stateDir` 完整依赖注入，单测零网络、跨平台可复现。
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { classifyCalendarEventTiming } from './workbench-system-schedule.js'
import {
  FEISHU_ATTENDEE_STATUS,
  FEISHU_CALENDAR_STATUS,
  FEISHU_CMD,
  FEISHU_MESSAGE_TYPE,
  decodeGetMainCalendarResponse,
  decodeListCalendarListResponse,
  decodePacket,
  decodePullCalendarInstancesResponse,
  decodePullChatChattersResponse,
  decodePullChatMessagesResponse,
  decodePullChatsByIdsResponse,
  decodePullChattersByIdsResponse,
  decodePullFeedCardsResponse,
  decodePullMessagesByIdsResponse,
  decodePullMessagesByPositionsResponse,
  decodePullMultiPipePacketsResponse,
  decodeWebListCalendarEventsResponse,
  decodeWebListCalendarsResponse,
  decodeWebListFirstScreenCalendarEventsResponse,
  encodePacket,
  encodePullCalendarInstancesRequest,
  encodePullChatChattersRequest,
  encodePullChatMessagesRequest,
  encodePullChatsByIdsRequest,
  encodePullChattersByIdsRequest,
  encodePullFeedCardsRequest,
  encodePullMessagesByIdsRequest,
  encodePullMessagesByPositionsRequest,
  encodePullMultiPipePacketsRequest,
  encodeWebListCalendarEventsRequest,
  encodeWebListCalendarsRequest,
  encodeWebListFirstScreenCalendarEventsRequest,
  extractChatIdFromReadStatePayload,
} from './workbench-feishu-proto.js'

const DEFAULT_CACHE_TTL_MS = 5 * 60_000
const DEFAULT_AUTH_CHECK_TTL_MS = 30 * 60_000
const AUTH_TIMEOUT_MS = 12_000
const GATEWAY_TIMEOUT_MS = 15_000
const CDP_TIMEOUT_MS = 8_000
const LOGIN_WINDOW_TIMEOUT_MS = 5 * 60_000
const LOGIN_POLL_INTERVAL_MS = 2_000
const DEFAULT_LOGIN_PORT = 9333
const DEFAULT_CMD_VERSION = '8.5.0'
const MAX_FEISHU_EVENTS = 25
const MAX_FEISHU_CHATS = 8
const MAX_MESSAGES_PER_CHAT = 6
const IM_FETCH_CONCURRENCY = 3
const MAX_PIPE_PAGES = 10

const FEISHU_LOGIN_URL = 'https://www.feishu.cn/messenger/'
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'

function clip(value, maxLen) {
  const s = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function defaultStateDir(env = process.env, homeDir = homedir()) {
  const explicit = String(env.FEISHU_BRIDGE_STATE_DIR ?? '').trim()
  if (explicit) return explicit
  return join(homeDir, '.dsh-assistant', 'feishu-bridge')
}

/**
 * 自动发现用于独立扫码登录的 Chromium 系浏览器（Chrome / Edge / Chromium / Brave）。
 * 兼容 macOS、Windows、Linux，不触碰用户日常浏览器配置。
 */
export function resolveFeishuLoginBrowser({
  explicitPath = '',
  env = process.env,
  platform = process.platform,
  existsImpl = existsSync,
} = {}) {
  const candidates = []
  const push = (p) => {
    const s = String(p ?? '').trim()
    if (s && !candidates.includes(s)) candidates.push(s)
  }

  push(explicitPath)
  push(env.FEISHU_LOGIN_BROWSER)

  if (platform === 'darwin') {
    push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    push('/Applications/Chromium.app/Contents/MacOS/Chromium')
    push('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
  } else if (platform === 'win32') {
    const pf = String(env.ProgramFiles ?? 'C:\\Program Files').trim()
    const pf86 = String(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)').trim()
    const localApp = String(env.LOCALAPPDATA ?? '').trim()
    push(win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    push(win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    if (localApp) push(win32.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    push(win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    push(win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    if (localApp) push(win32.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    if (localApp) push(win32.join(localApp, 'Chromium', 'Application', 'chrome.exe'))
  } else {
    const pathEnv = String(env.PATH ?? '')
    for (const seg of pathEnv.split(':')) {
      if (!seg) continue
      for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) {
        push(posix.join(seg, name))
      }
    }
    push('/usr/bin/google-chrome')
    push('/usr/bin/chromium')
    push('/usr/bin/chromium-browser')
    push('/usr/bin/microsoft-edge')
  }

  for (const candidate of candidates) {
    try {
      if (existsImpl(candidate)) return candidate
    } catch {
      continue
    }
  }
  return ''
}

/** 构造请求 `Cookie` 头（按 name 去重，优先保留后写入的同域新值）。 */
export function buildCookieHeader(cookies = []) {
  const byName = new Map()
  for (const c of Array.isArray(cookies) ? cookies : []) {
    const name = String(c?.name ?? '').trim()
    const value = String(c?.value ?? '')
    if (!name) continue
    byName.set(name, value)
  }
  return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

function splitCombinedSetCookieHeader(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return []
  // 仅在不是 Expires=Wed, 21 Oct ... 星期逗号的情况下切分合并后的 Set-Cookie
  return text.split(/,(?=\s*[^;=,\s]+=)/u).map((s) => s.trim()).filter(Boolean)
}

/**
 * 合并 HTTP 响应中的 `Set-Cookie`（自动续期 `sl_session` / `session`）。
 * 支持 `string[]`（`headers.getSetCookie()`）或合并后的单条字符串。
 */
export function mergeSetCookies(existingCookies = [], rawSetCookies = [], { nowMs = Date.now(), defaultDomain = '.feishu.cn' } = {}) {
  const list = (Array.isArray(existingCookies) ? existingCookies : []).map((c) => ({ ...c }))
  const byName = new Map(list.map((c) => [c.name, c]))
  const headerLines = Array.isArray(rawSetCookies)
    ? rawSetCookies.flatMap((h) => splitCombinedSetCookieHeader(h))
    : splitCombinedSetCookieHeader(rawSetCookies)

  let updated = 0
  for (const line of headerLines) {
    const parts = line.split(';').map((s) => s.trim()).filter(Boolean)
    if (!parts.length || !parts[0].includes('=')) continue
    const eqIdx = parts[0].indexOf('=')
    const name = parts[0].slice(0, eqIdx).trim()
    const value = parts[0].slice(eqIdx + 1).trim()
    if (!name) continue

    let domain = defaultDomain
    let expiresSec
    for (const attr of parts.slice(1)) {
      const aEq = attr.indexOf('=')
      const k = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase()
      const v = aEq >= 0 ? attr.slice(aEq + 1).trim() : ''
      if (k === 'domain' && v) domain = v
      else if (k === 'max-age' && /^\d+$/u.test(v)) expiresSec = Math.floor(nowMs / 1000) + Number(v)
      else if (k === 'expires' && v) {
        const parsed = Date.parse(v)
        if (Number.isFinite(parsed)) expiresSec = Math.floor(parsed / 1000)
      }
    }

    const existing = byName.get(name)
    if (existing) {
      if (existing.value !== value) {
        existing.value = value
        updated += 1
      }
      if (expiresSec !== undefined && expiresSec > 0) existing.expires = expiresSec
    } else {
      const entry = {
        name,
        value,
        domain,
        path: '/',
        secure: true,
        httpOnly: true,
        ...(expiresSec !== undefined ? { expires: expiresSec } : {}),
      }
      list.push(entry)
      byName.set(name, entry)
      updated += 1
    }
  }
  return { cookies: list, updated }
}

function readResponseSetCookies(res) {
  if (!res?.headers) return []
  if (typeof res.headers.getSetCookie === 'function') {
    const arr = res.headers.getSetCookie()
    if (Array.isArray(arr) && arr.length) return arr
  }
  const single = typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : (res.headers['set-cookie'] ?? '')
  if (Array.isArray(single)) return single
  return single ? [String(single)] : []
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
    if (raw <= 0) return null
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

/** 将飞书日程列表（兼容客户端协议解析结果与 JSON 结构）归一化为统一日程结构。 */
export function normalizeFeishuCalendarEvents(payload, nowMs) {
  const container = payload?.data ?? payload
  const rawList = Array.isArray(container?.items) ? container.items
    : (Array.isArray(container?.events) ? container.events
      : (Array.isArray(container?.agenda) ? container.agenda
        : (Array.isArray(container) ? container : [])))
  const seen = new Set()
  const out = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.isDeleted === true || raw.is_deleted === true) continue
    const status = String(raw.status ?? '').toLowerCase()
    const rsvp = String(raw.rsvp_status ?? raw.self_rsvp_status ?? '').toLowerCase()
    if (
      status === 'cancelled' || status === 'canceled' || Number(raw.status) === FEISHU_CALENDAR_STATUS.CANCELLED
      || rsvp === 'declined' || Number(raw.selfAttendeeStatus) === FEISHU_ATTENDEE_STATUS.DECLINE
      || Number(raw.selfAttendeeStatus) === FEISHU_ATTENDEE_STATUS.REMOVED
    ) {
      continue
    }
    const title = clip(raw.summary ?? raw.title ?? raw.name ?? '', 120)
    if (!title) continue
    const startRaw = raw.start_time ?? raw.start ?? raw.startAt ?? raw.startTimeSec
    const endRaw = raw.end_time ?? raw.end ?? raw.endAt ?? raw.endTimeSec
    const startAt = parseFeishuTimestamp(startRaw)
    const endAt = parseFeishuTimestamp(endRaw)
    const isAllDay = Boolean(raw.is_all_day ?? raw.all_day ?? raw.isAllDay ?? isFeishuAllDay(startRaw))
    const firstLoc = Array.isArray(raw.locations) && raw.locations.length ? raw.locations[0] : raw.location
    const location = clip(
      typeof firstLoc === 'string'
        ? firstLoc
        : (firstLoc?.name || firstLoc?.address || raw.meeting_room || ''),
      100,
    )
    const notes = clip(raw.description ?? raw.notes ?? '', 180)
    const rawId = clip(raw.event_id ?? raw.eventId ?? raw.id ?? raw.key ?? `${title}:${startAt ?? ''}`, 140)
    const dedupeKey = `${rawId}|${startAt ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const evObj = {
      id: rawId.startsWith('feishu:') ? rawId : `feishu:${rawId}`,
      title,
      calendarName: clip(raw.calendar_name || raw.calendarName || '飞书日历', 60),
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
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (typeof parsed === 'string') return clip(parsed, 200)
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.text === 'string') return clip(parsed.text, 200)
          if (typeof parsed.title === 'string') {
            const body = Array.isArray(parsed.content)
              ? parsed.content.flat().map((n) => (typeof n?.text === 'string' ? n.text : '')).filter(Boolean).join(' ')
              : ''
            return clip(`${parsed.title}${body ? `：${body}` : ''}`, 200)
          }
          if (typeof parsed.file_name === 'string') return clip(`[文件] ${parsed.file_name}`, 120)
        }
      } catch {
        return clip(trimmed, 200)
      }
    }
    return clip(trimmed, 200)
  }
  if (typeof rawContent === 'object') {
    if (typeof rawContent.text === 'string') return clip(rawContent.text, 200)
    return clip(JSON.stringify(rawContent), 200)
  }
  return msgType ? `[${msgType}]` : ''
}

/** 将单个飞书会话的消息集合归一化为统一摘要与上下文结构（兼容协议实体与 JSON 结构）。 */
export function normalizeFeishuChatMessages(
  chat,
  payload,
  { selfOpenId = '', selfUserId = '', nowMs = Date.now(), maxRecent = 4, chatterNames = null } = {},
) {
  const selfId = String(selfUserId || selfOpenId || '').trim()
  const container = payload?.data ?? payload
  const rawList = Array.isArray(container?.messages) ? container.messages
    : (Array.isArray(container?.items) ? container.items : (Array.isArray(container) ? container : []))
  const messages = []
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || raw.deleted === true) continue
    const msgType = String(raw.msg_type ?? raw.msgType ?? raw.type ?? 'text').toLowerCase()
    if (msgType === 'system' || raw.type === FEISHU_MESSAGE_TYPE.SYSTEM) continue
    const text = clip(
      typeof raw.text === 'string' && raw.text.trim()
        ? raw.text
        : extractMessageText(raw.content ?? raw.body?.content ?? '', msgType),
      200,
    )
    if (!text) continue
    const senderObj = raw.sender && typeof raw.sender === 'object' ? raw.sender : {}
    const senderId = String(raw.fromId ?? raw.senderId ?? senderObj.id ?? senderObj.open_id ?? senderObj.sender_id ?? '').trim()
    const resolvedName = (chatterNames && senderId && chatterNames.get(senderId)) || ''
    const isSelf = Boolean(selfId && senderId && senderId === selfId)
    const senderName = clip(
      raw.senderName ?? senderObj.name ?? senderObj.display_name ?? resolvedName
        ?? (isSelf ? '我' : (senderId ? senderId.slice(0, 12) : '对方')),
      40,
    )
    const createTime = parseFeishuTimestamp(raw.createTimeMs ?? raw.createTime ?? raw.create_time ?? raw.created_at)
    const mentions = Array.isArray(raw.mentions) ? raw.mentions : []
    const mentionIds = Array.isArray(raw.mentionedUserIds) ? raw.mentionedUserIds : []
    const mentionedMe = Boolean(
      selfId && (
        mentionIds.some((uid) => String(uid) === selfId)
        || mentions.some((m) => String(m?.id ?? m?.open_id ?? m?.user_id ?? '') === selfId)
      ),
    )
    messages.push({
      messageId: String(raw.messageId ?? raw.message_id ?? raw.id ?? ''),
      msgType,
      senderId,
      senderName: isSelf && (!senderName || senderName === senderId.slice(0, 12)) ? '我' : senderName,
      isSelf,
      mentionedMe,
      text,
      createTime,
      position: Number(raw.position) || 0,
    })
  }
  if (!messages.length) return null

  messages.sort((a, b) => {
    const timeCmp = String(b.createTime || '').localeCompare(String(a.createTime || ''))
    if (timeCmp !== 0) return timeCmp
    return (b.position || 0) - (a.position || 0)
  })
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

  const partnerMsg = chatMode === 'p2p' ? messages.find((m) => !m.isSelf && m.senderName && m.senderName !== '对方') : null
  const chatTitle = clip(
    chat.name || (chatMode === 'p2p' ? (partnerMsg?.senderName || latest.senderName) : '飞书群聊'),
    64,
  )

  return {
    chatId: String(chat.chat_id ?? chat.chatId ?? chat.id ?? ''),
    name: chatTitle,
    chatMode,
    external: Boolean(chat.external ?? chat.isCrossTenant),
    lastMessageId: latest.messageId || '',
    lastMessageAt: latest.createTime,
    lastSenderName: latest.senderName,
    lastSenderIsSelf: latest.isSelf,
    lastMessageText: latest.text,
    mentionedMe: anyMentionedMe,
    awaitingMyReply,
    recentMessages: messages.slice(0, Math.max(1, Math.min(30, Number(maxRecent) || 4))).reverse().map((m) => ({
      messageId: m.messageId,
      msgType: m.msgType,
      senderId: m.senderId,
      senderName: m.senderName,
      isSelf: m.isSelf,
      mentionedMe: m.mentionedMe,
      text: m.text,
      createTime: m.createTime,
    })),
  }
}

function defaultCdpCall(wsUrl, method, params = {}, timeoutMs = CDP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false
    let ws = null
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close?.()
      } catch {
        // 关闭异常时直接返回结果
        return resolve(val)
      }
      resolve(val)
    }
    const timer = setTimeout(() => finish({}), timeoutMs)
    try {
      ws = new globalThis.WebSocket(wsUrl)
    } catch {
      finish({})
      return
    }
    ws.addEventListener('open', () => {
      try {
        ws.send(JSON.stringify({ id: 1, method, params }))
      } catch {
        finish({})
      }
    })
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev?.data ?? '{}'))
        if (msg.id === 1) finish(msg.result ?? {})
      } catch {
        finish({})
      }
    })
    ws.addEventListener('error', () => finish({}))
    ws.addEventListener('close', () => finish({}))
  })
}

function extractTenantFromUrl(urlText) {
  const m = /^https:\/\/([a-z0-9-]+)\.(feishu\.cn|larksuite\.com)(?:\/|$)/iu.exec(String(urlText ?? '').trim())
  if (!m) return { tenant: '', brand: 'feishu' }
  const host = m[1].toLowerCase()
  const rootDomain = m[2].toLowerCase()
  const brand = rootDomain === 'larksuite.com' ? 'lark' : 'feishu'
  if (host === 'accounts' || host === 'login' || host === 'passport') {
    return { tenant: '', brand }
  }
  return { tenant: `https://${host}.${rootDomain}`, brand }
}

function isFeishuLoggedInUrl(urlText) {
  const u = String(urlText ?? '')
  if (!/(?:feishu\.cn|larksuite\.com)/iu.test(u)) return false
  if (/(?:\/accounts\/|\/login|passport\.|accounts\.)/iu.test(u)) return false
  return /\/(?:messenger|next|suite|calendar)(?:\/|$|\?)/iu.test(u)
}

function gatewayUrlForBrand(brand, override = '') {
  if (override) return override
  return brand === 'lark'
    ? 'https://internal-api-lark-api.larksuite.com/im/gateway/'
    : 'https://internal-api-lark-api.feishu.cn/im/gateway/'
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createFeishuSourceProvider({
  stateDir = '',
  browserPath = '',
  gatewayUrl = '',
  commandVersion = DEFAULT_CMD_VERSION,
  loginPort = 0,
  fetchImpl = null,
  cdpCallImpl = null,
  spawnBrowserImpl = null,
  existsImpl = existsSync,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  authCheckTtlMs = DEFAULT_AUTH_CHECK_TTL_MS,
  loginPollIntervalMs = LOGIN_POLL_INTERVAL_MS,
  onAuthCompleted = null,
  logger = console,
  now = () => Date.now(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis)
  const doCdp = cdpCallImpl || defaultCdpCall
  const resolvedStateDir = String(stateDir || '').trim() || defaultStateDir(env)
  const cookiesPath = join(resolvedStateDir, 'cookies.json')
  const sessionPath = join(resolvedStateDir, 'session.json')
  const profileDir = join(resolvedStateDir, 'chrome-profile')
  const preferredPort = Number(loginPort || env.FEISHU_LOGIN_PORT || DEFAULT_LOGIN_PORT) || DEFAULT_LOGIN_PORT

  let cached = {
    available: false,
    authMode: 'session_cookie',
    browserPath: '',
    status: 'idle', // 'idle' | 'not_installed' | 'login_required' | 'authorized' | 'disabled' | 'error'
    calendarStatus: 'idle',
    imStatus: 'idle',
    userName: '',
    openId: '', // 兼容下游字段：存放本机登录态的 self_user_id
    selfUserId: '',
    tenant: '',
    brand: 'feishu',
    missingScopes: [],
    pendingAuth: null, // { mode: 'browser_qr', port, loginUrl, startedAt, expiresAt }
    events: [],
    conversations: [],
    lastSyncedAt: null,
    error: null,
  }
  let lastSyncedMs = 0
  let lastKey = ''
  let lastAuthCheckedMs = 0
  let inFlight = null
  let loginPollTimer = null
  let loginCaptureBusy = false
  let activeLoginPort = 0
  const chatterNameCache = new Map() // userId -> displayName
  const chatTopPosCache = new Map() // chatId -> position

  function ensureStateDir() {
    mkdirSync(resolvedStateDir, { recursive: true })
  }

  function writeSecretJson(filePath, data) {
    ensureStateDir()
    const tmp = `${filePath}.${process.pid}.${now()}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, filePath)
    if (platform !== 'win32') {
      try {
        chmodSync(filePath, 0o600)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 设置飞书会话文件权限跳过: ${err?.message ?? err}`)
      }
    }
  }

  function loadStoredCookies() {
    if (!existsImpl(cookiesPath)) return []
    try {
      const parsed = JSON.parse(readFileSync(cookiesPath, 'utf8'))
      return Array.isArray(parsed) ? parsed.filter((c) => c && typeof c.name === 'string') : []
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 读取飞书登录态 cookies.json 失败: ${err?.message ?? err}`)
      return []
    }
  }

  function loadStoredSession() {
    if (!existsImpl(sessionPath)) return { tenant: '', selfUserId: '', userName: '', brand: 'feishu' }
    try {
      const parsed = JSON.parse(readFileSync(sessionPath, 'utf8'))
      return {
        tenant: String(parsed?.tenant ?? '').trim(),
        selfUserId: String(parsed?.selfUserId ?? '').trim(),
        userName: String(parsed?.userName ?? '').trim(),
        brand: parsed?.brand === 'lark' ? 'lark' : 'feishu',
      }
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 读取飞书 session.json 失败: ${err?.message ?? err}`)
      return { tenant: '', selfUserId: '', userName: '', brand: 'feishu' }
    }
  }

  function saveStoredSession(patch) {
    const prev = loadStoredSession()
    const next = {
      ...prev,
      ...patch,
      updatedAt: new Date(now()).toISOString(),
    }
    try {
      writeSecretJson(sessionPath, next)
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 保存飞书 session.json 失败: ${err?.message ?? err}`)
    }
    return next
  }

  function getBrowserPath(override = '') {
    return resolveFeishuLoginBrowser({
      explicitPath: override || browserPath,
      env,
      platform,
      existsImpl,
    })
  }

  function stopLoginPolling() {
    if (loginPollTimer) {
      clearInterval(loginPollTimer)
      loginPollTimer = null
    }
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = GATEWAY_TIMEOUT_MS) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await doFetch(url, { ...options, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  function persistRefreshedCookies(cookies, res, brand = 'feishu') {
    const setCookies = readResponseSetCookies(res)
    if (!setCookies.length) return cookies
    const defaultDomain = brand === 'lark' ? '.larksuite.com' : '.feishu.cn'
    const merged = mergeSetCookies(cookies, setCookies, { nowMs: now(), defaultDomain })
    if (merged.updated > 0) {
      try {
        writeSecretJson(cookiesPath, merged.cookies)
        logger?.debug?.(`dsh-assistant: 已自动续期 ${merged.updated} 项飞书登录态 Cookie`)
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 写入续期后的飞书 Cookie 失败: ${err?.message ?? err}`)
      }
    }
    return merged.cookies
  }

  /**
   * 检查飞书登录态并自动续期 `sl_session`。
   * 仅当服务端明确返回 `is_logged: false` 或 401/403 时判失效；网络波动保持 `network_error` 不删 Cookie。
   */
  async function checkSessionAuth({ force = false } = {}) {
    let cookies = loadStoredCookies()
    const session = loadStoredSession()
    if (!cookies.length) {
      return { ok: false, loggedIn: false, reason: 'no_cookies', cookies: [], session }
    }
    const curMs = now()
    if (
      !force
      && lastAuthCheckedMs > 0
      && (curMs - lastAuthCheckedMs) < authCheckTtlMs
      && session.selfUserId
      && cached.status === 'authorized'
    ) {
      return {
        ok: true,
        loggedIn: true,
        cookies,
        session,
        userName: session.userName || cached.userName,
        selfUserId: session.selfUserId,
        tenant: session.tenant || cached.tenant,
        brand: session.brand || cached.brand,
      }
    }

    const base = (session.tenant || (session.brand === 'lark' ? 'https://www.larksuite.com' : 'https://www.feishu.cn')).replace(/\/+$/u, '')
    const endpoint = `${base}/suite/passport/auth/is_logged_in/`
    const referer = session.brand === 'lark' ? 'https://www.larksuite.com/' : 'https://www.feishu.cn/'
    try {
      const res = await fetchWithTimeout(endpoint, {
        method: 'GET',
        headers: {
          cookie: buildCookieHeader(cookies),
          'user-agent': BROWSER_UA,
          referer,
        },
      }, AUTH_TIMEOUT_MS)

      if (res.status === 401 || res.status === 403) {
        return { ok: false, loggedIn: false, reason: 'expired', httpStatus: res.status, cookies, session }
      }
      if (!res.ok) {
        return { ok: false, loggedIn: false, reason: 'http_error', httpStatus: res.status, cookies, session }
      }
      const body = await res.json().catch(() => ({}))
      const loggedIn = Boolean(body?.is_logged)
      const userObj = body?.user && typeof body.user === 'object' ? body.user : {}
      const userName = String(userObj.name ?? session.userName ?? '').trim()
      const selfUserId = String(userObj.id ?? session.selfUserId ?? '').trim()
      if (!loggedIn) {
        return { ok: false, loggedIn: false, reason: 'expired', httpStatus: res.status, cookies, session }
      }
      cookies = persistRefreshedCookies(cookies, res, session.brand)
      const updatedSession = saveStoredSession({
        tenant: session.tenant,
        brand: session.brand,
        userName,
        selfUserId,
      })
      if (selfUserId && userName) chatterNameCache.set(selfUserId, userName)
      lastAuthCheckedMs = now()
      return {
        ok: true,
        loggedIn: true,
        cookies,
        session: updatedSession,
        userName,
        selfUserId,
        tenant: updatedSession.tenant,
        brand: updatedSession.brand,
      }
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 飞书登录态健康检查网络异常: ${clip(err?.message ?? err, 160)}`)
      return { ok: false, loggedIn: false, reason: 'network_error', error: clip(err?.message ?? err, 160), cookies, session }
    }
  }

  /**
   * 向飞书客户端网关发送只读 Protobuf 请求。
   */
  async function callGateway(cmd, payloadBuf, { cookies, brand = 'feishu', timeoutMs = GATEWAY_TIMEOUT_MS } = {}) {
    const url = gatewayUrlForBrand(brand, gatewayUrl)
    const body = encodePacket({ cmd, payload: payloadBuf, payloadType: 1 })
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-protobuf',
        'x-command': String(cmd),
        'x-command-version': String(commandVersion || DEFAULT_CMD_VERSION),
        'x-source': 'pc',
        locale: 'zh_CN',
        'user-agent': `Lark/${commandVersion || DEFAULT_CMD_VERSION}`,
        cookie: buildCookieHeader(cookies),
      },
      body,
    }, timeoutMs)

    if (res.status === 401 || res.status === 403) {
      return { ok: false, authExpired: true, httpStatus: res.status, status: res.status, payload: Buffer.alloc(0) }
    }
    if (!res.ok) {
      return { ok: false, authExpired: false, httpStatus: res.status, status: res.status, payload: Buffer.alloc(0) }
    }
    persistRefreshedCookies(cookies, res, brand)
    const rawBuf = Buffer.from(await res.arrayBuffer())
    if (!rawBuf.length) {
      return { ok: false, authExpired: false, httpStatus: res.status, status: 0, payload: Buffer.alloc(0) }
    }
    const pkt = decodePacket(rawBuf)
    const ok = (pkt.status === 0 || pkt.status === 200) && pkt.payload.length > 0
    return {
      ok,
      authExpired: pkt.status === 401 || pkt.status === 403,
      httpStatus: res.status,
      status: pkt.status,
      payload: pkt.payload,
      packet: pkt,
    }
  }

  async function resolveChatterNames(chatterIds, { cookies, brand }) {
    const missing = [...new Set(
      (Array.isArray(chatterIds) ? chatterIds : [])
        .map((id) => String(id ?? '').trim())
        .filter((id) => id && !chatterNameCache.has(id)),
    )].slice(0, 60)
    if (!missing.length) return
    try {
      const resp = await callGateway(
        FEISHU_CMD.PULL_CHATTERS_BY_IDS,
        encodePullChattersByIdsRequest(missing),
        { cookies, brand },
      )
      if (!resp.ok) return
      const { chatters } = decodePullChattersByIdsResponse(resp.payload)
      for (const [id, ch] of chatters.entries()) {
        if (ch?.displayName) chatterNameCache.set(id, ch.displayName)
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 批量解析飞书联系人姓名跳过: ${clip(err?.message ?? err, 120)}`)
    }
  }

  async function pullRecentMessagesForChat(chat, { cookies, brand, limit = MAX_MESSAGES_PER_CHAT, embeddedMsg = null } = {}) {
    const chatId = String(chat?.id ?? '').trim()
    if (!chatId) return []
    const topPos = Math.max(
      Number(chat?.lastVisibleMessagePosition) || 0,
      Number(chat?.lastMessagePosition) || 0,
      chatTopPosCache.get(chatId) || 0,
    )
    if (topPos > 0) chatTopPosCache.set(chatId, topPos)

    // 优先走 feishu-bridge 验证过的 PULL_MESSAGES_BY_POSITIONS (cmd 43)
    if (topPos > 0) {
      const span = Math.max(limit + 3, Math.min(35, limit + 5))
      const startPos = Math.max(1, topPos - span + 1)
      const positions = []
      for (let p = startPos; p <= topPos; p += 1) positions.push(p)
      try {
        const res = await callGateway(
          FEISHU_CMD.PULL_MESSAGES_BY_POSITIONS,
          encodePullMessagesByPositionsRequest({ chatId, positions }),
          { cookies, brand },
        )
        if (res.ok) {
          const decoded = decodePullMessagesByPositionsResponse(res.payload).messages
            .filter((m) => !m.chatId || m.chatId === chatId)
          if (decoded.length) return decoded
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 按位置拉取飞书会话(${chatId})消息降级: ${clip(err?.message ?? err, 120)}`)
      }
    }

    // 降级 1：PULL_CHAT_MESSAGES (cmd 7, LATEST)
    try {
      const res = await callGateway(
        FEISHU_CMD.PULL_CHAT_MESSAGES,
        encodePullChatMessagesRequest({ chatId, count: Math.max(4, limit), type: 3 }),
        { cookies, brand },
      )
      if (res.ok) {
        const decoded = decodePullChatMessagesResponse(res.payload).messages
          .filter((m) => !m.chatId || m.chatId === chatId)
        if (decoded.length) return decoded
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 拉取飞书最新消息(${chatId})降级: ${clip(err?.message ?? err, 120)}`)
    }

    // 降级 2：Feed 自带的最新消息实体或 PULL_MESSAGES_BY_IDS (cmd 8)
    if (embeddedMsg) return [embeddedMsg]
    const lastId = String(chat?.lastVisibleMessageId || chat?.lastMessageId || '').trim()
    if (lastId) {
      try {
        const res = await callGateway(
          FEISHU_CMD.PULL_MESSAGES_BY_IDS,
          encodePullMessagesByIdsRequest([lastId]),
          { cookies, brand },
        )
        if (res.ok) {
          const { messages } = decodePullMessagesByIdsResponse(res.payload)
          const found = messages.get(lastId) || [...messages.values()][0]
          if (found) return [found]
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 按 ID 拉取飞书消息(${lastId})失败: ${clip(err?.message ?? err, 120)}`)
      }
    }
    return []
  }

  async function discoverChatsViaPipe({ cookies, brand }) {
    const ids = new Set()
    let cursorSid = '0'
    for (let page = 0; page < MAX_PIPE_PAGES; page += 1) {
      const res = await callGateway(
        FEISHU_CMD.PULL_MULTI_PIPE_PACKETS,
        encodePullMultiPipePacketsRequest({ pipeType: 'FEED', cursorSid }),
        { cookies, brand },
      )
      if (!res.ok) break
      const decoded = decodePullMultiPipePacketsResponse(res.payload)
      const group = decoded.pipePackets[0]
      if (!group) break
      for (const pkt of group.packets) {
        if (pkt.cmd === FEISHU_CMD.PUSH_GROUP_MESSAGE_READ_STATE) {
          const cid = extractChatIdFromReadStatePayload(pkt.payload)
          if (cid) ids.add(cid)
        }
      }
      if (!group.hasMore || group.lastSid === cursorSid) break
      cursorSid = group.lastSid
    }
    if (!ids.size) return []
    const allIds = [...ids]
    const chats = []
    for (let i = 0; i < allIds.length; i += 50) {
      const batch = allIds.slice(i, i + 50)
      const res = await callGateway(
        FEISHU_CMD.PULL_CHATS_BY_IDS,
        encodePullChatsByIdsRequest(batch),
        { cookies, brand },
      )
      if (!res.ok) continue
      const decoded = decodePullChatsByIdsResponse(res.payload)
      for (const ch of decoded.chats.values()) chats.push({ chat: ch, rankTimeMs: ch.updateTimeMs, embeddedMsg: null })
    }
    return chats
  }

  async function fetchImConversations({ cookies, brand, selfUserId, curMs }) {
    let entries = []
    let feedSucceeded = false

    // 主路径：PULL_FEED_CARDS (cmd 1000)，单次请求直拿收件箱会话排序、免打扰状态与内嵌最新消息
    try {
      const feedRes = await callGateway(
        FEISHU_CMD.PULL_FEED_CARDS,
        encodePullFeedCardsRequest({ type: 1, pullType: 1, count: 40, pullFeedType: 2, businessType: 1, withMessageEntity: true }),
        { cookies, brand },
      )
      if (feedRes.authExpired) return { status: 'login_required', conversations: [], authExpired: true }
      if (feedRes.ok) {
        feedSucceeded = true
        const decoded = decodePullFeedCardsResponse(feedRes.payload)
        const seenIds = new Set()
        for (const card of decoded.cards) {
          if (card.type !== 1 || card.status === 3 || card.isHide) continue
          const ch = decoded.chats.get(card.id)
          if (!ch || seenIds.has(ch.id)) continue
          seenIds.add(ch.id)
          const lastMsgId = ch.lastVisibleMessageId || ch.lastMessageId
          entries.push({
            chat: ch,
            rankTimeMs: card.rankTimeMs || card.updateTimeMs || ch.updateTimeMs || 0,
            embeddedMsg: lastMsgId ? (decoded.messages.get(lastMsgId) ?? null) : null,
          })
        }
        // 若响应里有 chats 但 cards 未涵盖，补充进来
        if (!entries.length && decoded.chats.size) {
          for (const ch of decoded.chats.values()) {
            const lastMsgId = ch.lastVisibleMessageId || ch.lastMessageId
            entries.push({
              chat: ch,
              rankTimeMs: ch.updateTimeMs || 0,
              embeddedMsg: lastMsgId ? (decoded.messages.get(lastMsgId) ?? null) : null,
            })
          }
        }
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: PULL_FEED_CARDS 降级为 FEED pipe 发现会话: ${clip(err?.message ?? err, 140)}`)
    }

    // 兜底路径：与 feishu-bridge map_chats.py 一致的 PULL_MULTI_PIPE_PACKETS + PULL_CHATS_BY_IDS
    if (!entries.length) {
      try {
        entries = await discoverChatsViaPipe({ cookies, brand })
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 飞书 pipe 会话发现失败: ${clip(err?.message ?? err, 160)}`)
        return { status: feedSucceeded ? 'authorized' : 'error', conversations: [], authExpired: false }
      }
    }

    // 过滤：跳过已解散/隐藏/官方 AI 机器人，保留单聊与未免打扰群聊
    const eligible = entries.filter(({ chat }) => {
      if (!chat?.id || chat.isDissolved || chat.isInvisible) return false
      if (chat.isP2pAi || chat.isP2pOfficialBotAi) return false
      if (chat.chatMode === 'group' && chat.isRemind === false) return false
      return true
    })

    eligible.sort((a, b) => (b.rankTimeMs || b.chat.updateTimeMs || 0) - (a.rankTimeMs || a.chat.updateTimeMs || 0))
    const selected = eligible.slice(0, MAX_FEISHU_CHATS)
    if (!selected.length) {
      return { status: 'authorized', conversations: [], authExpired: false }
    }

    // 并发拉取各会话近期消息
    const perChat = new Array(selected.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < selected.length) {
        const idx = cursor
        cursor += 1
        const item = selected[idx]
        const rawMsgs = await pullRecentMessagesForChat(item.chat, {
          cookies,
          brand,
          limit: MAX_MESSAGES_PER_CHAT,
          embeddedMsg: item.embeddedMsg,
        })
        let p2pPartnerName = ''
        if (item.chat.chatMode === 'p2p' && !item.chat.name) {
          const otherMsg = rawMsgs.find((m) => m.fromId && m.fromId !== selfUserId)
          if (!otherMsg) {
            try {
              const chRes = await callGateway(
                FEISHU_CMD.PULL_CHAT_CHATTERS,
                encodePullChatChattersRequest({ chatId: item.chat.id, needChatters: true, limit: 5 }),
                { cookies, brand },
              )
              if (chRes.ok) {
                const { chatters } = decodePullChatChattersResponse(chRes.payload)
                for (const [uid, chatter] of chatters.entries()) {
                  if (chatter.displayName) chatterNameCache.set(uid, chatter.displayName)
                  if (uid !== selfUserId && chatter.displayName) p2pPartnerName = chatter.displayName
                }
              }
            } catch (err) {
              logger?.debug?.(`dsh-assistant: 解析飞书单聊(${item.chat.id})对象跳过: ${clip(err?.message ?? err, 100)}`)
            }
          }
        }
        perChat[idx] = { ...item, rawMsgs, p2pPartnerName }
      }
    }
    await Promise.all(Array.from({ length: Math.min(IM_FETCH_CONCURRENCY, selected.length) }, () => worker()))

    // 单次批量解析所有发送者姓名
    const allSenderIds = []
    for (const row of perChat) {
      for (const m of row?.rawMsgs ?? []) {
        if (m.fromId) allSenderIds.push(m.fromId)
      }
    }
    await resolveChatterNames(allSenderIds, { cookies, brand })

    const conversations = []
    for (const row of perChat) {
      if (!row?.rawMsgs?.length) continue
      const chatObj = {
        ...row.chat,
        name: row.chat.name || row.p2pPartnerName || '',
      }
      const norm = normalizeFeishuChatMessages(chatObj, { messages: row.rawMsgs }, {
        selfUserId,
        nowMs: curMs,
        maxRecent: 4,
        chatterNames: chatterNameCache,
      })
      if (norm) conversations.push(norm)
    }

    conversations.sort((a, b) => {
      if (a.awaitingMyReply !== b.awaitingMyReply) return a.awaitingMyReply ? -1 : 1
      if (a.mentionedMe !== b.mentionedMe) return a.mentionedMe ? -1 : 1
      return String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || ''))
    })
    return { status: 'authorized', conversations, authExpired: false }
  }

  async function fetchCalendarEvents({ cookies, brand, curMs }) {
    const startOfToday = new Date(curMs)
    startOfToday.setHours(0, 0, 0, 0)
    const timeMinSec = Math.floor((startOfToday.getTime() - 2 * 3_600_000) / 1000)
    const timeMaxSec = Math.floor((curMs + 36 * 3_600_000) / 1000)

    const calendarNames = new Map()
    let webCalendars = []
    try {
      const calRes = await callGateway(
        FEISHU_CMD.WEB_LIST_CALENDARS,
        encodeWebListCalendarsRequest({ pageSize: 50 }),
        { cookies, brand },
      )
      if (calRes.authExpired) return { status: 'login_required', events: [], authExpired: true }
      if (calRes.ok) {
        webCalendars = decodeWebListCalendarsResponse(calRes.payload).calendars
        for (const c of webCalendars) {
          if (c.id && c.summary) calendarNames.set(c.id, c.summary)
        }
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 拉取飞书日历清单(WEB_LIST_CALENDARS)跳过: ${clip(err?.message ?? err, 120)}`)
    }

    const rawEvents = []
    let calendarApiOk = false

    // 主路径：WEB_LIST_FIRST_SCREEN_CALENDAR_EVENTS (cmd 1002011)
    try {
      const evRes = await callGateway(
        FEISHU_CMD.WEB_LIST_FIRST_SCREEN_CALENDAR_EVENTS,
        encodeWebListFirstScreenCalendarEventsRequest({ timeMinSec, timeMaxSec }),
        { cookies, brand },
      )
      if (evRes.authExpired) return { status: 'login_required', events: [], authExpired: true }
      if (evRes.ok) {
        calendarApiOk = true
        const { results } = decodeWebListFirstScreenCalendarEventsResponse(evRes.payload)
        for (const [calId, list] of results.entries()) {
          const calName = calendarNames.get(calId) || '飞书日历'
          for (const ev of list) rawEvents.push({ ...ev, calendarName: calName })
        }
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: WEB_LIST_FIRST_SCREEN_CALENDAR_EVENTS 降级: ${clip(err?.message ?? err, 120)}`)
    }

    // 降级 1：WEB_LIST_CALENDAR_EVENTS (cmd 1002001)
    if (!rawEvents.length && webCalendars.length) {
      const targets = webCalendars
        .sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0))
        .slice(0, 5)
        .map((c) => ({ calendarId: c.id, timeMinSec, timeMaxSec, pageSize: 50 }))
      try {
        const evRes = await callGateway(
          FEISHU_CMD.WEB_LIST_CALENDAR_EVENTS,
          encodeWebListCalendarEventsRequest(targets),
          { cookies, brand },
        )
        if (evRes.ok) {
          calendarApiOk = true
          const { results } = decodeWebListCalendarEventsResponse(evRes.payload)
          for (const [calId, list] of results.entries()) {
            const calName = calendarNames.get(calId) || '飞书日历'
            for (const ev of list) rawEvents.push({ ...ev, calendarName: calName })
          }
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: WEB_LIST_CALENDAR_EVENTS 降级: ${clip(err?.message ?? err, 120)}`)
      }
    }

    // 降级 2：LIST_CALENDAR_LIST / GET_MAIN_CALENDAR + PULL_CALENDAR_INSTANCES (cmd 1010047)
    if (!rawEvents.length && !calendarApiOk) {
      try {
        let calList = []
        const listRes = await callGateway(FEISHU_CMD.LIST_CALENDAR_LIST, Buffer.alloc(0), { cookies, brand })
        if (listRes.ok) {
          calList = decodeListCalendarListResponse(listRes.payload).calendars
          for (const c of calList) if (c.id && c.summary) calendarNames.set(c.id, c.summary)
        }
        if (!calList.length) {
          const mainRes = await callGateway(FEISHU_CMD.GET_MAIN_CALENDAR, Buffer.alloc(0), { cookies, brand })
          if (mainRes.ok) {
            const { calendarId } = decodeGetMainCalendarResponse(mainRes.payload)
            if (calendarId) calList = [{ id: calendarId, summary: '飞书日历', isPrimary: true }]
          }
        }
        for (const cal of calList.sort((a, b) => (b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0)).slice(0, 3)) {
          const instRes = await callGateway(
            FEISHU_CMD.PULL_CALENDAR_INSTANCES,
            encodePullCalendarInstancesRequest({ calendarId: cal.id, beginTimeSec: timeMinSec, pullType: 2 }),
            { cookies, brand },
          )
          if (!instRes.ok) continue
          calendarApiOk = true
          const { instances } = decodePullCalendarInstancesResponse(instRes.payload)
          for (const inst of instances) {
            const spans = inst.spans.length
              ? inst.spans
              : (inst.startTimeSec > 0 ? [{ startSec: inst.startTimeSec, endSec: inst.startTimeSec + 1800 }] : [])
            for (const sp of spans) {
              if (sp.startSec > timeMaxSec) continue
              rawEvents.push({
                eventId: inst.eventId || inst.uid,
                summary: inst.summary,
                calendarName: calendarNames.get(cal.id) || cal.summary || '飞书日历',
                startTimeSec: sp.startSec,
                endTimeSec: sp.endSec || (sp.startSec + 1800),
                isAllDay: inst.isAllDay,
                selfAttendeeStatus: inst.selfAttendeeStatus,
                locations: inst.locations,
              })
            }
          }
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: PULL_CALENDAR_INSTANCES 拉取失败: ${clip(err?.message ?? err, 120)}`)
      }
    }

    const events = normalizeFeishuCalendarEvents(rawEvents, curMs)
    return { status: calendarApiOk || events.length ? 'authorized' : 'error', events, authExpired: false }
  }

  /* ============================================================================
   * 独立浏览器 CDP 扫码登录（不触碰日常浏览器配置）
   * ============================================================================ */

  async function cdpApiJson(port, path) {
    try {
      const res = await fetchWithTimeout(`http://127.0.0.1:${port}${path}`, { method: 'GET' }, 3_000)
      if (!res.ok) return null
      return await res.json()
    } catch {
      return null
    }
  }

  async function closeLoginBrowser(port) {
    if (!port) return
    try {
      const version = await cdpApiJson(port, '/json/version')
      const wsUrl = version?.webSocketDebuggerUrl
      if (wsUrl) await doCdp(wsUrl, 'Browser.close', {}, 2_500)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 关闭飞书登录临时浏览器跳过: ${clip(err?.message ?? err, 100)}`)
    }
    if (activeLoginPort === port) activeLoginPort = 0
  }

  async function findAvailableDebugPort() {
    for (let offset = 0; offset < 10; offset += 1) {
      const port = preferredPort + offset
      const ver = await cdpApiJson(port, '/json/version')
      if (!ver) return { port, alreadyOpen: false }
      // 若该端口已有我们的飞书登录页在运行，直接复用
      const targets = await cdpApiJson(port, '/json/list')
      if (Array.isArray(targets) && targets.some((t) => /(?:feishu\.cn|larksuite\.com)/iu.test(String(t?.url ?? '')))) {
        return { port, alreadyOpen: true }
      }
    }
    return { port: preferredPort, alreadyOpen: false }
  }

  async function tryCaptureBrowserLogin(port) {
    if (!port || loginCaptureBusy) return { captured: false }
    loginCaptureBusy = true
    try {
      const list = await cdpApiJson(port, '/json/list')
      if (!Array.isArray(list) || !list.length) return { captured: false }
      const pages = list.filter((t) => t?.type === 'page' && t.webSocketDebuggerUrl)
      let matchedPage = null
      let matchedUrl = ''
      for (const page of pages) {
        let pageUrl = String(page.url ?? '')
        if (!isFeishuLoggedInUrl(pageUrl)) {
          const evalRes = await doCdp(page.webSocketDebuggerUrl, 'Runtime.evaluate', {
            expression: 'location.href',
            returnByValue: true,
          })
          pageUrl = String(evalRes?.result?.value ?? pageUrl)
        }
        if (isFeishuLoggedInUrl(pageUrl)) {
          matchedPage = page
          matchedUrl = pageUrl
          break
        }
      }
      if (!matchedPage) return { captured: false }

      const { tenant, brand } = extractTenantFromUrl(matchedUrl)
      const cookieUrls = brand === 'lark'
        ? ['https://www.larksuite.com/', 'https://internal-api-lark-api.larksuite.com/', ...(tenant ? [`${tenant}/`] : [])]
        : ['https://www.feishu.cn/', 'https://internal-api-lark-api.feishu.cn/', ...(tenant ? [`${tenant}/`] : [])]

      const cookieRes = await doCdp(matchedPage.webSocketDebuggerUrl, 'Network.getCookies', { urls: cookieUrls })
      const rawCookies = Array.isArray(cookieRes?.cookies) ? cookieRes.cookies : []
      const normCookies = rawCookies
        .filter((c) => c && typeof c.name === 'string' && c.name)
        .map((c) => ({
          name: c.name,
          value: String(c.value ?? ''),
          domain: c.domain || (brand === 'lark' ? '.larksuite.com' : '.feishu.cn'),
          path: c.path || '/',
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          expires: Number.isFinite(Number(c.expires)) ? Number(c.expires) : undefined,
        }))

      const hasSessionKey = normCookies.some((c) => c.name === 'session' || c.name === 'sl_session')
      if (!normCookies.length || !hasSessionKey) {
        return { captured: false, reason: 'missing_session_cookie' }
      }

      writeSecretJson(cookiesPath, normCookies)
      saveStoredSession({ tenant, brand })
      lastAuthCheckedMs = 0
      logger?.info?.(`dsh-assistant: 已捕获飞书登录态（${normCookies.length} 条 Cookie，租户 ${tenant || '默认'}）`)
      return { captured: true, tenant, brand, cookieCount: normCookies.length }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 轮询捕获飞书登录态异常: ${clip(err?.message ?? err, 140)}`)
      return { captured: false }
    } finally {
      loginCaptureBusy = false
    }
  }

  function peek() {
    const curMs = now()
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
      missingScopes: [],
      pendingAuth: cached.pendingAuth && (!cached.pendingAuth.expiresAt || Date.parse(cached.pendingAuth.expiresAt) > curMs)
        ? cached.pendingAuth
        : null,
    }
  }

  function clearCache() {
    lastSyncedMs = 0
    lastKey = ''
  }

  function dispose() {
    stopLoginPolling()
  }

  async function startLogin({
    includeCalendar = true,
    includeIm = true,
    binPath: browserOverride = '',
    forceRelogin = false,
  } = {}) {
    if (!includeCalendar && !includeIm) {
      return { ok: false, error: '请至少开启飞书日历或飞书对话读取之一', feishu: peek() }
    }
    // 若本地已有有效 Cookie，直接复用并同步
    if (!forceRelogin) {
      const existingAuth = await checkSessionAuth({ force: true })
      if (existingAuth.loggedIn) {
        clearCache()
        const synced = await refresh({ includeCalendar, includeIm, force: true })
        return { ok: true, mode: 'session_cookie', alreadyLoggedIn: true, feishu: synced }
      }
    }

    const browser = getBrowserPath(browserOverride)
    if (!browser) {
      cached = {
        ...cached,
        available: false,
        browserPath: '',
        status: 'not_installed',
        error: '未检测到 Chrome / Chromium / Edge 浏览器，请安装后再发起飞书扫码登录',
      }
      return { ok: false, error: cached.error, feishu: peek() }
    }

    const { port, alreadyOpen } = await findAvailableDebugPort()
    if (!alreadyOpen) {
      try {
        ensureStateDir()
        mkdirSync(profileDir, { recursive: true })
        const args = [
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          FEISHU_LOGIN_URL,
        ]
        if (typeof spawnBrowserImpl === 'function') {
          await spawnBrowserImpl(browser, args, { port, profileDir })
        } else {
          const child = nodeSpawn(browser, args, {
            detached: true,
            stdio: 'ignore',
          })
          child.unref?.()
        }
      } catch (err) {
        const msg = clip(err?.message ?? err, 200)
        logger?.warn?.(`dsh-assistant: 启动飞书扫码登录浏览器失败: ${msg}`)
        return { ok: false, error: `启动独立浏览器失败：${msg}`, feishu: peek() }
      }

      let ready = false
      for (let i = 0; i < 35; i += 1) {
        if (await cdpApiJson(port, '/json/version')) {
          ready = true
          break
        }
        await sleep(300)
      }
      if (!ready) {
        return { ok: false, error: '独立浏览器调试端口未就绪，请重试或检查浏览器是否拦截启动', feishu: peek() }
      }
    }

    activeLoginPort = port
    const startedMs = now()
    const expiresAt = new Date(startedMs + LOGIN_WINDOW_TIMEOUT_MS).toISOString()
    cached = {
      ...cached,
      available: true,
      browserPath: browser,
      status: 'login_required',
      pendingAuth: {
        mode: 'browser_qr',
        port,
        loginUrl: FEISHU_LOGIN_URL,
        startedAt: new Date(startedMs).toISOString(),
        expiresAt,
      },
      error: null,
    }

    // 后台轮询：用户扫码进入飞书后自动落盘 Cookie、关闭临时窗口并立即同步
    stopLoginPolling()
    loginPollTimer = setInterval(() => {
      if (now() > Date.parse(expiresAt)) {
        stopLoginPolling()
        return
      }
      void (async () => {
        const cap = await tryCaptureBrowserLogin(port)
        if (!cap.captured) return
        const verified = await checkSessionAuth({ force: true })
        if (!verified.loggedIn) return
        stopLoginPolling()
        cached = { ...cached, pendingAuth: null }
        await closeLoginBrowser(port)
        clearCache()
        const synced = await refresh({ includeCalendar, includeIm, force: true })
        try {
          onAuthCompleted?.(synced)
        } catch (cbErr) {
          logger?.debug?.(`dsh-assistant: 飞书登录完成回调异常: ${clip(cbErr?.message ?? cbErr, 120)}`)
        }
      })()
    }, Math.max(200, Number(loginPollIntervalMs) || LOGIN_POLL_INTERVAL_MS))
    loginPollTimer.unref?.()

    logger?.info?.(`dsh-assistant: 已拉起独立浏览器进行飞书扫码登录（port=${port}）`)
    return {
      ok: true,
      mode: 'browser_qr',
      loginUrl: FEISHU_LOGIN_URL,
      port,
      expiresIn: Math.floor(LOGIN_WINDOW_TIMEOUT_MS / 1000),
      feishu: peek(),
    }
  }

  async function completeLogin({ includeCalendar = true, includeIm = true } = {}) {
    const port = activeLoginPort || cached.pendingAuth?.port || 0
    if (port) {
      const cap = await tryCaptureBrowserLogin(port)
      if (cap.captured) {
        stopLoginPolling()
        await closeLoginBrowser(port)
      }
    }
    const auth = await checkSessionAuth({ force: true })
    if (!auth.loggedIn) {
      const msg = auth.reason === 'network_error'
        ? `验证飞书登录态时网络异常：${auth.error || '请稍后重试'}`
        : '尚未检测到飞书扫码登录完成，请在弹出的独立浏览器窗口中扫码进入飞书后再试'
      return { ok: false, error: msg, feishu: peek() }
    }
    stopLoginPolling()
    cached = { ...cached, pendingAuth: null, error: null }
    clearCache()
    const synced = await refresh({ includeCalendar, includeIm, force: true })
    return { ok: true, feishu: synced }
  }

  async function refresh({
    includeCalendar = true,
    includeIm = true,
    force = false,
    binPath: browserOverride = '',
  } = {}) {
    const curMs = now()
    const browser = getBrowserPath(browserOverride)
    const hasCookies = existsImpl(cookiesPath)
    const isAvailable = Boolean(browser || hasCookies)

    if (!includeCalendar && !includeIm) {
      cached = {
        ...cached,
        available: isAvailable,
        browserPath: browser,
        status: 'disabled',
        calendarStatus: 'disabled',
        imStatus: 'disabled',
        events: [],
        conversations: [],
        error: null,
      }
      return peek()
    }

    if (!isAvailable) {
      cached = {
        ...cached,
        available: false,
        browserPath: '',
        status: 'not_installed',
        calendarStatus: 'not_installed',
        imStatus: 'not_installed',
        events: [],
        conversations: [],
        lastSyncedAt: new Date(curMs).toISOString(),
        error: '未检测到 Chrome / Chromium / Edge 浏览器',
      }
      return peek()
    }

    const reqKey = `${includeCalendar ? 1 : 0}:${includeIm ? 1 : 0}`
    if (!force && lastKey === reqKey && lastSyncedMs > 0 && (curMs - lastSyncedMs) < cacheTtlMs) {
      return peek()
    }
    if (inFlight && !force) return inFlight

    const work = (async () => {
      try {
        const auth = await checkSessionAuth({ force })
        if (!auth.loggedIn) {
          const isNetErr = auth.reason === 'network_error' || auth.reason === 'http_error'
          cached = {
            ...cached,
            available: true,
            browserPath: browser,
            status: isNetErr ? 'error' : 'login_required',
            calendarStatus: includeCalendar ? (isNetErr ? 'error' : 'login_required') : 'disabled',
            imStatus: includeIm ? (isNetErr ? 'error' : 'login_required') : 'disabled',
            tenant: auth.session?.tenant || cached.tenant,
            brand: auth.session?.brand || cached.brand,
            events: isNetErr ? cached.events : [],
            conversations: isNetErr ? cached.conversations : [],
            lastSyncedAt: new Date(now()).toISOString(),
            error: isNetErr ? (auth.error || `HTTP ${auth.httpStatus || ''}`) : null,
          }
          lastSyncedMs = now()
          lastKey = reqKey
          return peek()
        }

        const { cookies, brand, selfUserId, userName, tenant } = auth
        const [calRes, imRes] = await Promise.all([
          includeCalendar
            ? fetchCalendarEvents({ cookies, brand, curMs: now() })
            : Promise.resolve({ status: 'disabled', events: [], authExpired: false }),
          includeIm
            ? fetchImConversations({ cookies, brand, selfUserId, curMs: now() })
            : Promise.resolve({ status: 'disabled', conversations: [], authExpired: false }),
        ])

        if (calRes.authExpired || imRes.authExpired) {
          lastAuthCheckedMs = 0
          cached = {
            ...cached,
            available: true,
            browserPath: browser,
            status: 'login_required',
            calendarStatus: includeCalendar ? 'login_required' : 'disabled',
            imStatus: includeIm ? 'login_required' : 'disabled',
            events: [],
            conversations: [],
            lastSyncedAt: new Date(now()).toISOString(),
            error: '飞书登录态已失效，请重新扫码登录',
          }
          lastSyncedMs = now()
          lastKey = reqKey
          return peek()
        }

        cached = {
          available: true,
          authMode: 'session_cookie',
          browserPath: browser,
          status: 'authorized',
          calendarStatus: calRes.status,
          imStatus: imRes.status,
          userName,
          openId: selfUserId,
          selfUserId,
          tenant,
          brand,
          missingScopes: [],
          pendingAuth: null,
          events: calRes.events,
          conversations: imRes.conversations,
          lastSyncedAt: new Date(now()).toISOString(),
          error: null,
        }
        lastSyncedMs = now()
        lastKey = reqKey
        logger?.info?.(
          `dsh-assistant: 飞书登录态协议同步完成（${userName || '已登录'}，日程 ${calRes.events.length} 条，活跃对话 ${imRes.conversations.length} 个）`,
        )
        return peek()
      } catch (err) {
        const msg = clip(err?.message ?? err, 240)
        logger?.warn?.(`dsh-assistant: 飞书协议同步失败（已安全降级）: ${msg}`)
        cached = {
          ...cached,
          available: true,
          browserPath: browser,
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
   * 直接走飞书客户端网关协议，彻底免除开放平台 OAuth 权限限制。
   */
  async function fetchChatHistory(chatId, {
    limit = 20,
    lookbackHours = 72,
  } = {}) {
    const cleanChatId = String(chatId ?? '').trim()
    if (!cleanChatId) return { ok: false, status: 'unavailable', reason: 'invalid_chat_id', messages: [] }

    const auth = await checkSessionAuth({ force: false })
    if (!auth.loggedIn) {
      return { ok: false, status: 'unavailable', reason: 'login_required', messages: [] }
    }
    const { cookies, brand, selfUserId } = auth
    const safeLimit = Math.max(2, Math.min(25, Number(limit) || 20))
    const safeLookbackMs = Math.max(6, Math.min(168, Number(lookbackHours) || 72)) * 3_600_000
    const curMs = now()
    const cutoffMs = curMs - safeLookbackMs

    try {
      let chatMeta = {
        id: cleanChatId,
        name: '',
        chatMode: 'group',
        isCrossTenant: false,
        lastVisibleMessagePosition: chatTopPosCache.get(cleanChatId) || 0,
        lastMessagePosition: chatTopPosCache.get(cleanChatId) || 0,
      }
      const existingConv = (cached.conversations ?? []).find((c) => c.chatId === cleanChatId)
      if (existingConv) {
        chatMeta.name = existingConv.name
        chatMeta.chatMode = existingConv.chatMode
        chatMeta.isCrossTenant = Boolean(existingConv.external)
      }

      // 先查最新会话元数据拿到实时最大 position（避免漏掉最新消息）
      const chatRes = await callGateway(
        FEISHU_CMD.PULL_CHATS_BY_IDS,
        encodePullChatsByIdsRequest([cleanChatId]),
        { cookies, brand },
      )
      if (chatRes.authExpired) {
        lastAuthCheckedMs = 0
        return { ok: false, status: 'unavailable', reason: 'login_required', messages: [] }
      }
      if (chatRes.ok) {
        const fetchedChat = decodePullChatsByIdsResponse(chatRes.payload).chats.get(cleanChatId)
        if (fetchedChat) chatMeta = fetchedChat
      }

      const rawMsgs = await pullRecentMessagesForChat(chatMeta, {
        cookies,
        brand,
        limit: safeLimit,
      })
      const recentRaw = rawMsgs.filter((m) => !m.createTimeMs || m.createTimeMs >= cutoffMs)
      const senderIds = recentRaw.map((m) => m.fromId).filter(Boolean)
      await resolveChatterNames(senderIds, { cookies, brand })

      const normalized = normalizeFeishuChatMessages(chatMeta, { messages: recentRaw }, {
        selfUserId,
        nowMs: curMs,
        maxRecent: safeLimit,
        chatterNames: chatterNameCache,
      })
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
      logger?.debug?.(`dsh-assistant: 飞书对话下钻(${cleanChatId})失败（已安全降级）: ${clip(err?.message ?? err, 160)}`)
      return { ok: false, status: 'unavailable', reason: 'gateway_error', messages: [] }
    }
  }

  return {
    peek,
    refresh,
    fetchChatHistory,
    startLogin,
    completeLogin,
    clearCache,
    dispose,
  }
}
