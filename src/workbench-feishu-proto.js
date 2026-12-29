/**
 * workbench-feishu-proto —— 零依赖纯 Node.js 飞书客户端只读协议编解码器。
 *
 * 原理与 `feishu-bridge` 完全一致：
 *   POST https://internal-api-lark-api.feishu.cn/im/gateway/
 *   body = improto.Packet{ payload_type: 1 (PB2), cmd, payload }
 *
 * 字段编号与 proto2 默认值均核对自飞书桌面客户端 `pb_server.desc`：
 *  - 零外部依赖（不需要 Python、protobuf 库或运行时读取本地 `.desc` 文件），跨 macOS / Windows 原生一致；
 *  - 严格只读：仅实现查询类命令（Feed / 会话 / 消息 / 成员 / 日历），不包含任何发消息或写入命令；
 *  - 64 位整数全程用 BigInt 编解码，避免 19 位内部 ID 或微秒/毫秒游标精度丢失。
 */

export const FEISHU_CMD = Object.freeze({
  PULL_CHAT_MESSAGES: 7,
  PULL_MESSAGES_BY_IDS: 8,
  PULL_MESSAGES_BY_POSITIONS: 43,
  PULL_CHAT_CHATTERS: 44,
  PULL_CHATTERS_BY_IDS: 46,
  PULL_CHATS_BY_IDS: 64,
  PUSH_GROUP_MESSAGE_READ_STATE: 74,
  PULL_FEED_CARDS: 1000,
  PULL_MULTI_PIPE_PACKETS: 70006,
  GET_MAIN_CALENDAR: 89367,
  LIST_CALENDAR_LIST: 1000050,
  WEB_LIST_CALENDARS: 1001001,
  WEB_LIST_CALENDAR_EVENTS: 1002001,
  WEB_LIST_FIRST_SCREEN_CALENDAR_EVENTS: 1002011,
  PULL_CALENDAR_INSTANCES: 1010047,
})

export const FEISHU_CHAT_TYPE = Object.freeze({
  UNKNOWN: 0,
  P2P: 1,
  GROUP: 2,
  TOPIC_GROUP: 3,
})

export const FEISHU_MESSAGE_TYPE = Object.freeze({
  UNKNOWN: 0,
  POST: 2,
  FILE: 3,
  TEXT: 4,
  IMAGE: 5,
  SYSTEM: 6,
  AUDIO: 7,
  EMAIL: 8,
  SHARE_GROUP_CHAT: 9,
  STICKER: 10,
  MERGE_FORWARD: 11,
  CALENDAR: 12,
  CLOUD_FILE: 13,
  CARD: 14,
  MEDIA: 15,
  SHARE_CALENDAR_EVENT: 16,
  HONGBAO: 17,
  GENERAL_CALENDAR: 18,
  VIDEO_CHAT: 19,
  LOCATION: 20,
  SHARE_USER_CARD: 23,
  TODO: 24,
  FOLDER: 25,
  VOTE: 27,
  LINK: 28,
})

export const FEISHU_CALENDAR_STATUS = Object.freeze({
  TENTATIVE: 1,
  CONFIRMED: 2,
  CANCELLED: 3,
})

export const FEISHU_ATTENDEE_STATUS = Object.freeze({
  NEEDS_ACTION: 1,
  ACCEPT: 2,
  TENTATIVE: 3,
  DECLINE: 4,
  REMOVED: 5,
})

const MASK_64 = (1n << 64n) - 1n

/* ============================================================================
 * 基础 Protobuf Wire 编解码原语（varint / bytes / string / submessage）
 * ============================================================================ */

function toUnsigned64(value) {
  let v
  if (typeof value === 'bigint') {
    v = value
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    v = /^-?\d+$/u.test(trimmed) ? BigInt(trimmed) : 0n
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    v = BigInt(Math.trunc(value))
  } else {
    v = 0n
  }
  return v < 0n ? (v & MASK_64) : v
}

export function encodeVarint(value) {
  let v = toUnsigned64(value)
  const out = []
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

export function readVarint(buf, offset) {
  let result = 0n
  let shift = 0n
  let i = offset
  while (i < buf.length) {
    const byte = buf[i]
    i += 1
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return [result, i]
    }
    shift += 7n
    if (shift > 70n) throw new Error('protobuf varint overflow')
  }
  throw new Error('protobuf truncated varint')
}

function asSigned64(u64) {
  return u64 >= (1n << 63n) ? u64 - (1n << 64n) : u64
}

export function encodeVarintField(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)])
}

export function encodeBoolField(fieldNum, value) {
  return encodeVarintField(fieldNum, value ? 1 : 0)
}

export function encodeBytesField(fieldNum, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf])
}

export function encodeStringField(fieldNum, text) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  return encodeBytesField(fieldNum, buf)
}

/**
 * 解析一条 Protobuf 消息的全部顶层字段。
 * 返回 `Array<{ field: number, wireType: number, value: bigint | Buffer }>`。
 */
export function decodeFields(input, start = 0, end = input?.length ?? 0) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? [])
  const limit = Math.min(buf.length, end)
  const fields = []
  let i = start
  while (i < limit) {
    let tagBig
    try {
      ;[tagBig, i] = readVarint(buf, i)
    } catch {
      break
    }
    const tag = Number(tagBig)
    const field = tag >>> 3
    const wireType = tag & 7
    if (field <= 0) break
    if (wireType === 0) {
      try {
        const [val, next] = readVarint(buf, i)
        i = next
        fields.push({ field, wireType, value: val })
      } catch {
        break
      }
    } else if (wireType === 1) {
      if (i + 8 > limit) break
      fields.push({ field, wireType, value: buf.subarray(i, i + 8) })
      i += 8
    } else if (wireType === 2) {
      let lenBig
      try {
        ;[lenBig, i] = readVarint(buf, i)
      } catch {
        break
      }
      const len = Number(lenBig)
      if (!Number.isFinite(len) || len < 0 || i + len > limit) break
      fields.push({ field, wireType, value: buf.subarray(i, i + len) })
      i += len
    } else if (wireType === 5) {
      if (i + 4 > limit) break
      fields.push({ field, wireType, value: buf.subarray(i, i + 4) })
      i += 4
    } else {
      break
    }
  }
  return fields
}

function decodePackedVarints(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    try {
      const [v, next] = readVarint(buf, i)
      i = next
      out.push(v)
    } catch {
      break
    }
  }
  return out
}

function utf8(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('utf8') : Buffer.from(buf ?? []).toString('utf8')
}

function toSafeNum(u64) {
  return Number(asSigned64(u64))
}

/* ============================================================================
 * 外层网关包 improto.Packet
 * ============================================================================ */

export function encodePacket({ cmd, payload = Buffer.alloc(0), payloadType = 1, sid = '', cid = '' }) {
  const parts = []
  if (sid) parts.push(encodeStringField(1, sid))
  parts.push(encodeVarintField(2, payloadType))
  parts.push(encodeVarintField(3, cmd))
  if (payload && payload.length > 0) parts.push(encodeBytesField(5, payload))
  if (cid) parts.push(encodeStringField(6, cid))
  return Buffer.concat(parts)
}

export function decodePacket(buf) {
  const pkt = {
    sid: '',
    payloadType: 0,
    cmd: 0,
    status: 0,
    payload: Buffer.alloc(0),
    cid: '',
  }
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) pkt.sid = utf8(value)
    else if (field === 2 && wireType === 0) pkt.payloadType = Number(value)
    else if (field === 3 && wireType === 0) pkt.cmd = Number(value)
    else if (field === 4 && wireType === 0) pkt.status = Number(value)
    else if (field === 5 && wireType === 2) pkt.payload = Buffer.from(value)
    else if (field === 6 && wireType === 2) pkt.cid = utf8(value)
  }
  return pkt
}

/* ============================================================================
 * 实体解析：Chat / Message / Chatter / FeedCard
 * ============================================================================ */

function decodeChatSetting(buf) {
  const setting = { isRemind: undefined, isMuteAtAll: false }
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 0) setting.isRemind = value !== 0n
    else if (field === 8 && wireType === 0) setting.isMuteAtAll = value !== 0n
  }
  return setting
}

export function decodeChat(buf) {
  // proto2 默认值：type = P2P(1), is_remind = true, is_dissolved = false, is_invisible = false
  let hasTopIsRemind = false
  let topIsRemind = true
  let userSettingRemind
  const chat = {
    id: '',
    type: FEISHU_CHAT_TYPE.P2P,
    chatMode: 'p2p',
    lastMessageId: '',
    lastVisibleMessageId: '',
    name: '',
    ownerId: '',
    newMessageCount: 0,
    updateTimeSec: 0,
    updateTimeMs: 0,
    memberCount: 0,
    lastMessagePosition: 0,
    lastVisibleMessagePosition: 0,
    readPosition: 0,
    isRemind: true,
    isDissolved: false,
    isCrossTenant: false,
    isP2pAi: false,
    isP2pOfficialBotAi: false,
    isInvisible: false,
    openChatId: '',
  }
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) chat.id = utf8(value)
    else if (field === 2 && wireType === 0) chat.type = Number(value)
    else if (field === 3 && wireType === 2) chat.lastMessageId = utf8(value)
    else if (field === 4 && wireType === 2) chat.name = utf8(value)
    else if (field === 6 && wireType === 2) chat.ownerId = utf8(value)
    else if (field === 7 && wireType === 0) chat.newMessageCount = toSafeNum(value)
    else if (field === 9 && wireType === 0) chat.updateTimeSec = toSafeNum(value)
    else if (field === 12 && wireType === 0) chat.memberCount = toSafeNum(value)
    else if (field === 15 && wireType === 0) chat.lastMessagePosition = toSafeNum(value)
    else if (field === 26 && wireType === 0) chat.updateTimeMs = toSafeNum(value)
    else if (field === 27 && wireType === 0) {
      hasTopIsRemind = true
      topIsRemind = value !== 0n
    } else if (field === 29 && wireType === 2) {
      const setting = decodeChatSetting(value)
      if (setting.isRemind !== undefined) userSettingRemind = setting.isRemind
    } else if (field === 30 && wireType === 0) chat.isDissolved = value !== 0n
    else if (field === 32 && wireType === 2) chat.lastVisibleMessageId = utf8(value)
    else if (field === 41 && wireType === 0) chat.isCrossTenant = value !== 0n
    else if (field === 46 && wireType === 0) chat.lastVisibleMessagePosition = toSafeNum(value)
    else if (field === 48 && wireType === 0) chat.readPosition = toSafeNum(value)
    else if (field === 134 && wireType === 2) chat.openChatId = utf8(value)
    else if (field === 144 && wireType === 0) chat.isP2pAi = value !== 0n
    else if (field === 147 && wireType === 0) chat.isP2pOfficialBotAi = value !== 0n
    else if (field === 148 && wireType === 0) chat.isInvisible = value !== 0n
  }
  chat.isRemind = hasTopIsRemind
    ? topIsRemind
    : (userSettingRemind !== undefined ? userSettingRemind : true)
  chat.chatMode = chat.type === FEISHU_CHAT_TYPE.P2P ? 'p2p' : 'group'
  if (!chat.updateTimeMs && chat.updateTimeSec > 0) {
    chat.updateTimeMs = chat.updateTimeSec * 1000
  }
  return chat
}

export function decodeChatter(buf) {
  const chatter = {
    id: '',
    name: '',
    enUsName: '',
    alias: '',
    anotherName: '',
    type: 1,
  }
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) chatter.id = utf8(value)
    else if (field === 2 && wireType === 2) chatter.name = utf8(value)
    else if (field === 9 && wireType === 0) chatter.type = Number(value)
    else if (field === 14 && wireType === 2) chatter.enUsName = utf8(value)
    else if (field === 19 && wireType === 2) chatter.alias = utf8(value)
    else if (field === 38 && wireType === 2) chatter.anotherName = utf8(value)
  }
  chatter.displayName = chatter.alias || chatter.name || chatter.anotherName || chatter.enUsName || ''
  return chatter
}

function cleanMarkupText(raw) {
  let t = String(raw ?? '')
  t = t.replace(/<at\b[^>]*>/giu, '@').replace(/<\/at>/giu, '')
  t = t.replace(/<[^>]{0,80}>/gu, '')
  return t.replace(/\s+/gu, ' ').trim()
}

function extractAtUserIdsFromMarkup(raw) {
  const ids = []
  const text = String(raw ?? '')
  for (const m of text.matchAll(/<at\b[^>]*\b(?:user_id|id)\s*=\s*["']?(\d+)["']?[^>]*>/giu)) {
    if (m[1]) ids.push(m[1])
  }
  return ids
}

function decodeRichText(buf) {
  let innerText = ''
  const mentionedUserIds = []
  const elementTexts = new Map()
  const elementOrder = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) {
      elementOrder.push(utf8(value))
    } else if (field === 2 && wireType === 2) {
      innerText = utf8(value)
    } else if (field === 3 && wireType === 2) {
      // entities.RichTextElements -> field 1: DictionaryEntry { 1: key, 2: RichTextElement }
      for (const entry of decodeFields(value)) {
        if (entry.field !== 1 || entry.wireType !== 2) continue
        let key = ''
        let elemBuf = null
        for (const kv of decodeFields(entry.value)) {
          if (kv.field === 1 && kv.wireType === 2) key = utf8(kv.value)
          else if (kv.field === 2 && kv.wireType === 2) elemBuf = kv.value
        }
        if (!elemBuf) continue
        let tag = 0
        let propBuf = null
        for (const ef of decodeFields(elemBuf)) {
          if (ef.field === 1 && ef.wireType === 0) tag = Number(ef.value)
          else if (ef.field === 3 && ef.wireType === 2) propBuf = ef.value
        }
        if (!propBuf) continue
        if (tag === 5) {
          // AT: AtProperty { 1: user_id, 2: content }
          let uid = ''
          let content = ''
          for (const pf of decodeFields(propBuf)) {
            if (pf.field === 1 && pf.wireType === 2) uid = utf8(pf.value)
            else if (pf.field === 2 && pf.wireType === 2) content = utf8(pf.value)
          }
          if (uid) mentionedUserIds.push(uid)
          if (key && content) elementTexts.set(key, content.startsWith('@') ? content : `@${content}`)
        } else if (tag === 1 || tag === 6 || tag === 17 || tag === 22 || tag === 49) {
          // TEXT / A / LINK / DOCS / MARKDOWN — field 1 is content/text/title
          for (const pf of decodeFields(propBuf)) {
            if (pf.field === 1 && pf.wireType === 2) {
              const s = utf8(pf.value)
              if (key && s) elementTexts.set(key, s)
              break
            }
          }
        }
      }
    }
  }
  let text = innerText
  if (!text && elementTexts.size > 0) {
    const ordered = elementOrder.length
      ? elementOrder.map((id) => elementTexts.get(id)).filter(Boolean)
      : [...elementTexts.values()]
    text = ordered.join(' ')
  }
  return { text: cleanMarkupText(text), mentionedUserIds }
}

function decodeCardHeader(buf) {
  let title = ''
  let subtitle = ''
  let mainTitle = ''
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) title = utf8(value)
    else if (field === 7 && wireType === 2) subtitle = utf8(value)
    else if (field === 10 && wireType === 2) mainTitle = utf8(value)
  }
  return [mainTitle || title, subtitle].filter(Boolean).join(' · ')
}

function extractTextFromJsonCard(rawJson) {
  try {
    const obj = JSON.parse(rawJson)
    const parts = []
    const headerTitle = obj?.header?.title?.content || obj?.header?.title?.text || ''
    if (headerTitle) parts.push(String(headerTitle))
    const elements = Array.isArray(obj?.elements)
      ? obj.elements
      : (Array.isArray(obj?.body?.elements) ? obj.body.elements : [])
    for (const el of elements) {
      if (!el || typeof el !== 'object') continue
      const candidate = el.content || el.text?.content || el.text?.text || ''
      if (candidate) parts.push(String(candidate))
      if (parts.length >= 3) break
    }
    return cleanMarkupText(parts.join(' '))
  } catch {
    return ''
  }
}

/**
 * 解析 `entities.Message.content` 字节串，提取可读纯文本与富文本内 @ 提及的 user_id。
 */
export function decodeMessageContent(msgType, contentBytes) {
  const buf = Buffer.isBuffer(contentBytes) ? contentBytes : Buffer.from(contentBytes ?? [])
  const mentionedUserIds = []
  if (!buf.length) {
    return { text: '', mentionedUserIds }
  }

  if (msgType === FEISHU_MESSAGE_TYPE.TEXT) {
    let rawText = ''
    let richTextRes = null
    for (const { field, wireType, value } of decodeFields(buf)) {
      if (field === 1 && wireType === 2) rawText = utf8(value)
      else if (field === 3 && wireType === 2) richTextRes = decodeRichText(value)
    }
    if (rawText) mentionedUserIds.push(...extractAtUserIdsFromMarkup(rawText))
    if (richTextRes?.mentionedUserIds?.length) mentionedUserIds.push(...richTextRes.mentionedUserIds)
    const cleaned = cleanMarkupText(rawText) || richTextRes?.text || cleanMarkupText(utf8(buf))
    return { text: cleaned, mentionedUserIds }
  }

  if (msgType === FEISHU_MESSAGE_TYPE.POST) {
    let title = ''
    let body = ''
    let richTextRes = null
    for (const { field, wireType, value } of decodeFields(buf)) {
      if (field === 1 && wireType === 2) title = utf8(value)
      else if (field === 2 && wireType === 2) body = utf8(value)
      else if (field === 6 && wireType === 2) richTextRes = decodeRichText(value)
    }
    if (body) mentionedUserIds.push(...extractAtUserIdsFromMarkup(body))
    if (richTextRes?.mentionedUserIds?.length) mentionedUserIds.push(...richTextRes.mentionedUserIds)
    const main = cleanMarkupText(body) || richTextRes?.text || ''
    const merged = [cleanMarkupText(title), main].filter(Boolean).join('：')
    return { text: merged || '[富文本]', mentionedUserIds }
  }

  if (msgType === FEISHU_MESSAGE_TYPE.CARD) {
    let headerText = ''
    let cardDesc = ''
    let richTextRes = null
    let jsonCard = ''
    for (const { field, wireType, value } of decodeFields(buf)) {
      if (field === 2 && wireType === 2) richTextRes = decodeRichText(value)
      else if (field === 6 && wireType === 2) cardDesc = utf8(value)
      else if (field === 8 && wireType === 2) headerText = decodeCardHeader(value)
      else if (field === 20 && wireType === 2) jsonCard = utf8(value)
    }
    if (richTextRes?.mentionedUserIds?.length) mentionedUserIds.push(...richTextRes.mentionedUserIds)
    const jsonSummary = jsonCard ? extractTextFromJsonCard(jsonCard) : ''
    const parts = [cleanMarkupText(headerText), cleanMarkupText(cardDesc), richTextRes?.text, jsonSummary].filter(Boolean)
    return { text: parts[0] ? `[卡片] ${parts.slice(0, 2).join(' - ')}` : '[卡片消息]', mentionedUserIds }
  }

  if (msgType === FEISHU_MESSAGE_TYPE.FILE || msgType === FEISHU_MESSAGE_TYPE.CLOUD_FILE) {
    let name = ''
    for (const { field, wireType, value } of decodeFields(buf)) {
      if (field === 2 && wireType === 2) {
        name = cleanMarkupText(utf8(value))
        break
      }
    }
    return { text: name ? `[文件] ${name}` : '[文件]', mentionedUserIds }
  }

  if (msgType === FEISHU_MESSAGE_TYPE.MEDIA) {
    let name = ''
    for (const { field, wireType, value } of decodeFields(buf)) {
      if (field === 2 && wireType === 2) {
        name = cleanMarkupText(utf8(value))
        break
      }
    }
    return { text: name ? `[视频] ${name}` : '[视频]', mentionedUserIds }
  }

  if (msgType === FEISHU_MESSAGE_TYPE.IMAGE) return { text: '[图片]', mentionedUserIds }
  if (msgType === FEISHU_MESSAGE_TYPE.AUDIO) return { text: '[语音]', mentionedUserIds }
  if (msgType === FEISHU_MESSAGE_TYPE.STICKER) return { text: '[表情]', mentionedUserIds }
  if (msgType === FEISHU_MESSAGE_TYPE.SHARE_GROUP_CHAT) return { text: '[群名片]', mentionedUserIds }
  if (msgType === FEISHU_MESSAGE_TYPE.MERGE_FORWARD) {
    let title = ''
    for (const { field, wireType, value } of decodeFields(buf)) {
      if (field === 3 && wireType === 2) {
        title = cleanMarkupText(utf8(value))
        break
      }
    }
    return { text: title ? `[合并转发] ${title}` : '[合并转发]', mentionedUserIds }
  }
  if (
    msgType === FEISHU_MESSAGE_TYPE.CALENDAR
    || msgType === FEISHU_MESSAGE_TYPE.SHARE_CALENDAR_EVENT
    || msgType === FEISHU_MESSAGE_TYPE.GENERAL_CALENDAR
  ) {
    return { text: '[日程通知]', mentionedUserIds }
  }
  if (msgType === FEISHU_MESSAGE_TYPE.VIDEO_CHAT) return { text: '[视频会议]', mentionedUserIds }
  if (msgType === FEISHU_MESSAGE_TYPE.TODO) return { text: '[任务消息]', mentionedUserIds }
  if (msgType === FEISHU_MESSAGE_TYPE.SYSTEM) return { text: '', mentionedUserIds }

  const fallback = cleanMarkupText(utf8(buf))
  return { text: fallback || '[消息]', mentionedUserIds }
}

export function msgTypeToName(typeNum) {
  switch (typeNum) {
    case FEISHU_MESSAGE_TYPE.TEXT: return 'text'
    case FEISHU_MESSAGE_TYPE.POST: return 'post'
    case FEISHU_MESSAGE_TYPE.FILE: return 'file'
    case FEISHU_MESSAGE_TYPE.CLOUD_FILE: return 'cloud_file'
    case FEISHU_MESSAGE_TYPE.IMAGE: return 'image'
    case FEISHU_MESSAGE_TYPE.SYSTEM: return 'system'
    case FEISHU_MESSAGE_TYPE.AUDIO: return 'audio'
    case FEISHU_MESSAGE_TYPE.CARD: return 'interactive'
    case FEISHU_MESSAGE_TYPE.MEDIA: return 'media'
    case FEISHU_MESSAGE_TYPE.STICKER: return 'sticker'
    case FEISHU_MESSAGE_TYPE.MERGE_FORWARD: return 'merge_forward'
    case FEISHU_MESSAGE_TYPE.SHARE_GROUP_CHAT: return 'share_chat'
    case FEISHU_MESSAGE_TYPE.CALENDAR:
    case FEISHU_MESSAGE_TYPE.SHARE_CALENDAR_EVENT:
    case FEISHU_MESSAGE_TYPE.GENERAL_CALENDAR: return 'calendar'
    case FEISHU_MESSAGE_TYPE.VIDEO_CHAT: return 'video_chat'
    case FEISHU_MESSAGE_TYPE.TODO: return 'todo'
    default: return 'unknown'
  }
}

export function decodeMessage(buf) {
  const msg = {
    id: '',
    type: FEISHU_MESSAGE_TYPE.UNKNOWN,
    msgType: 'unknown',
    fromId: '',
    fromType: 1,
    createTimeSec: 0,
    createTimeMs: 0,
    content: Buffer.alloc(0),
    text: '',
    status: 1,
    chatId: '',
    position: 0,
    isRemoved: false,
    isVisible: true,
    isNoTraceRemoved: false,
    mentionedUserIds: [],
  }
  const mentionSet = new Set()
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) msg.id = utf8(value)
    else if (field === 2 && wireType === 0) msg.type = Number(value)
    else if (field === 3 && wireType === 2) msg.fromId = utf8(value)
    else if (field === 4 && wireType === 0) msg.createTimeSec = toSafeNum(value)
    else if (field === 5 && wireType === 2) msg.content = Buffer.from(value)
    else if (field === 6 && wireType === 0) msg.status = Number(value)
    else if (field === 7 && wireType === 0) msg.fromType = Number(value)
    else if (field === 10 && wireType === 2) msg.chatId = utf8(value)
    else if (field === 13 && wireType === 0) msg.position = toSafeNum(value)
    else if (field === 23 && wireType === 0) msg.isRemoved = value !== 0n
    else if (field === 26 && wireType === 0) msg.isVisible = value !== 0n
    else if (field === 38 && wireType === 2) {
      const uid = utf8(value).trim()
      if (uid) mentionSet.add(uid)
    } else if (field === 41 && wireType === 0) {
      msg.isNoTraceRemoved = value !== 0n
    } else if (field === 62 && wireType === 0) {
      msg.createTimeMs = toSafeNum(value)
    } else if (field === 64) {
      if (wireType === 0) mentionSet.add(asSigned64(value).toString())
      else if (wireType === 2) {
        for (const v of decodePackedVarints(value)) mentionSet.add(asSigned64(v).toString())
      }
    }
  }
  if (!msg.createTimeMs && msg.createTimeSec > 0) {
    msg.createTimeMs = msg.createTimeSec * 1000
  }
  msg.msgType = msgTypeToName(msg.type)
  const decodedContent = decodeMessageContent(msg.type, msg.content)
  msg.text = decodedContent.text
  for (const uid of decodedContent.mentionedUserIds) mentionSet.add(uid)
  msg.mentionedUserIds = [...mentionSet]
  msg.deleted = msg.status === 2 || msg.isRemoved || msg.isNoTraceRemoved || !msg.isVisible
  return msg
}

function decodeFeedCard(buf) {
  const card = {
    id: '',
    type: 0,
    updateTimeSec: 0,
    updateTimeMs: 0,
    rankTimeSec: 0,
    rankTimeMs: 0,
    feedType: 0,
    status: 1,
    isHide: false,
  }
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) card.id = utf8(value)
    else if (field === 2 && wireType === 0) card.type = Number(value)
    else if (field === 3 && wireType === 0) card.updateTimeSec = toSafeNum(value)
    else if (field === 6 && wireType === 0) card.rankTimeSec = toSafeNum(value)
    else if (field === 7 && wireType === 0) card.feedType = Number(value)
    else if (field === 9 && wireType === 0) card.updateTimeMs = toSafeNum(value)
    else if (field === 10 && wireType === 0) card.status = Number(value)
    else if (field === 11 && wireType === 0) card.isHide = value !== 0n
    else if (field === 15 && wireType === 0) card.rankTimeMs = toSafeNum(value)
  }
  if (!card.updateTimeMs && card.updateTimeSec > 0) card.updateTimeMs = card.updateTimeSec * 1000
  if (!card.rankTimeMs && card.rankTimeSec > 0) card.rankTimeMs = card.rankTimeSec * 1000
  return card
}

function decodeStringMapEntry(buf, decodeVal) {
  let key = ''
  let val = null
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) key = utf8(value)
    else if (field === 2 && wireType === 2) val = decodeVal(value)
  }
  return key && val ? [key, val] : null
}

/* ============================================================================
 * IM 请求 / 响应编解码
 * ============================================================================ */

/** CMD 1000: feed.PullFeedCardsRequest */
export function encodePullFeedCardsRequest({
  type = 1, // INBOX
  pullType = 1, // REFRESH
  cursor = 0,
  count = 40,
  pullFeedType = 2, // INBOX
  businessType = 1, // LARK
  withMessageEntity = true,
} = {}) {
  const parts = [
    encodeVarintField(1, type),
    encodeVarintField(2, pullType),
  ]
  if (cursor) parts.push(encodeVarintField(3, cursor))
  if (count > 0) parts.push(encodeVarintField(4, count))
  if (pullFeedType) parts.push(encodeVarintField(8, pullFeedType))
  if (businessType) parts.push(encodeVarintField(9, businessType))
  if (withMessageEntity) parts.push(encodeBoolField(10, true))
  return Buffer.concat(parts)
}

/** CMD 1000: feed.PullFeedCardsResponse */
export function decodePullFeedCardsResponse(buf) {
  const chats = new Map()
  const messages = new Map()
  const cards = []
  let nextCursor = '0'
  let userId = ''
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) {
      const pair = decodeStringMapEntry(value, decodeChat)
      if (pair) chats.set(pair[0], pair[1])
    } else if (field === 2 && wireType === 2) {
      const pair = decodeStringMapEntry(value, decodeMessage)
      if (pair) messages.set(pair[0], pair[1])
    } else if (field === 3 && wireType === 2) {
      cards.push(decodeFeedCard(value))
    } else if (field === 4 && wireType === 0) {
      nextCursor = asSigned64(value).toString()
    } else if (field === 20 && wireType === 2) {
      userId = utf8(value)
    }
  }
  return { cards, chats, messages, nextCursor, userId }
}

/** CMD 70006: multipipe.PullMultiPipePacketsRequest */
export function encodePullMultiPipePacketsRequest({ pipeType = 'FEED', cursorSid = 0 } = {}) {
  const pipeEntity = encodeStringField(1, pipeType)
  const info = Buffer.concat([
    encodeBytesField(1, pipeEntity),
    encodeVarintField(2, cursorSid),
  ])
  return encodeBytesField(1, info)
}

/** CMD 70006: multipipe.PullMultiPipePacketsResponse */
export function decodePullMultiPipePacketsResponse(buf) {
  const groups = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const group = { pipeType: '', packets: [], hasMore: false, lastSid: '0' }
    for (const pf of decodeFields(value)) {
      if (pf.field === 1 && pf.wireType === 2) {
        for (const pe of decodeFields(pf.value)) {
          if (pe.field === 1 && pe.wireType === 2) group.pipeType = utf8(pe.value)
        }
      } else if (pf.field === 2 && pf.wireType === 2) {
        group.packets.push(decodePacket(pf.value))
      } else if (pf.field === 3 && pf.wireType === 0) {
        group.hasMore = pf.value !== 0n
      } else if (pf.field === 4 && pf.wireType === 0) {
        group.lastSid = asSigned64(pf.value).toString()
      }
    }
    groups.push(group)
  }
  return { pipePackets: groups }
}

/** 从 CMD 74 (PUSH_GROUP_MESSAGE_READ_STATE) 载荷提取数字 chat_id（与 feishu-bridge map_chats.py 一致） */
export function extractChatIdFromReadStatePayload(payloadBuf) {
  const buf = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf ?? [])
  if (buf.length < 4) return ''
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) {
      const candidate = utf8(value).trim()
      if (/^\d{8,}$/u.test(candidate)) return candidate
    }
  }
  // 兼容原始字节位布局兜底
  const ln = buf[1]
  if (ln > 0 && 2 + ln <= buf.length) {
    const s = buf.subarray(2, 2 + ln).toString('utf8')
    if (/^\d{8,}$/u.test(s)) return s
  }
  return ''
}

/** CMD 64: chats.PullChatsByIdsRequest */
export function encodePullChatsByIdsRequest(chatIds = []) {
  const parts = []
  for (const id of chatIds) {
    const s = String(id ?? '').trim()
    if (s) parts.push(encodeStringField(1, s))
  }
  return Buffer.concat(parts)
}

/** CMD 64: chats.PullChatsByIdsResponse */
export function decodePullChatsByIdsResponse(buf) {
  const chats = new Map()
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const pair = decodeStringMapEntry(value, decodeChat)
    if (pair) chats.set(pair[0], pair[1])
  }
  return { chats }
}

/** CMD 43: messages.PullMessagesByPositionsRequest */
export function encodePullMessagesByPositionsRequest({ chatId, positions = [] }) {
  const parts = [encodeStringField(1, String(chatId ?? ''))]
  for (const pos of positions) {
    const n = Math.trunc(Number(pos))
    if (Number.isFinite(n) && n >= 0) parts.push(encodeVarintField(2, n))
  }
  return Buffer.concat(parts)
}

/** CMD 43: messages.PullMessagesByPositionsResponse */
export function decodePullMessagesByPositionsResponse(buf) {
  const messages = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    let posKey = 0
    let msg = null
    for (const ef of decodeFields(value)) {
      if (ef.field === 1 && ef.wireType === 0) posKey = toSafeNum(ef.value)
      else if (ef.field === 2 && ef.wireType === 2) msg = decodeMessage(ef.value)
    }
    if (msg) {
      if (!msg.position && posKey > 0) msg.position = posKey
      messages.push(msg)
    }
  }
  return { messages }
}

/** CMD 7: messages.PullChatMessagesRequest (type: 1=BEFORE, 2=AFTER, 3=LATEST) */
export function encodePullChatMessagesRequest({ chatId, position = 0, count = 20, type = 3 }) {
  const parts = [encodeStringField(1, String(chatId ?? ''))]
  if (position > 0) parts.push(encodeVarintField(2, Math.trunc(position)))
  if (count > 0) parts.push(encodeVarintField(3, Math.trunc(count)))
  parts.push(encodeVarintField(4, type))
  return Buffer.concat(parts)
}

/** CMD 7: messages.PullChatMessagesResponse */
export function decodePullChatMessagesResponse(buf) {
  const messages = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const pair = decodeStringMapEntry(value, decodeMessage)
    if (pair) messages.push(pair[1])
  }
  return { messages }
}

/** CMD 8: messages.PullMessagesByIdsRequest */
export function encodePullMessagesByIdsRequest(messageIds = []) {
  const parts = []
  for (const id of messageIds) {
    const s = String(id ?? '').trim()
    if (s) parts.push(encodeStringField(1, s))
  }
  return Buffer.concat(parts)
}

/** CMD 8: messages.PullMessagesByIdsResponse */
export function decodePullMessagesByIdsResponse(buf) {
  const messages = new Map()
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const pair = decodeStringMapEntry(value, decodeMessage)
    if (pair) messages.set(pair[0], pair[1])
  }
  return { messages }
}

/** CMD 44: chats.PullChatChattersRequest */
export function encodePullChatChattersRequest({ chatId, needChatters = true, limit = 10 }) {
  const parts = [
    encodeStringField(1, String(chatId ?? '')),
    encodeBoolField(2, needChatters),
  ]
  if (limit > 0) parts.push(encodeVarintField(5, Math.trunc(limit)))
  return Buffer.concat(parts)
}

/** CMD 44: chats.PullChatChattersResponse */
export function decodePullChatChattersResponse(buf) {
  const chatters = new Map()
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const pair = decodeStringMapEntry(value, decodeChatter)
    if (pair) chatters.set(pair[0], pair[1])
  }
  return { chatters }
}

/** CMD 46: chatters.PullChattersByIdsRequest */
export function encodePullChattersByIdsRequest(chatterIds = []) {
  const parts = []
  for (const id of chatterIds) {
    const s = String(id ?? '').trim()
    if (s) parts.push(encodeStringField(1, s))
  }
  parts.push(encodeBoolField(3, true)) // not_subscribe_chatters = true（严格只读）
  return Buffer.concat(parts)
}

/** CMD 46: chatters.PullChattersByIdsResponse */
export function decodePullChattersByIdsResponse(buf) {
  const chatters = new Map()
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const pair = decodeStringMapEntry(value, decodeChatter)
    if (pair) chatters.set(pair[0], pair[1])
  }
  return { chatters }
}

/* ============================================================================
 * 日历请求 / 响应编解码（走同一网关与登录 Cookie）
 * ============================================================================ */

function decodeCalendarLocation(buf) {
  let name = ''
  let address = ''
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) name = utf8(value)
    else if (field === 2 && wireType === 2) address = utf8(value)
  }
  return { name, address }
}

function decodeWebCalendarEvent(buf) {
  const ev = {
    id: '',
    key: '',
    calendarId: '',
    isAllDay: false,
    isDeleted: false,
    status: FEISHU_CALENDAR_STATUS.TENTATIVE,
    selfAttendeeStatus: FEISHU_ATTENDEE_STATUS.NEEDS_ACTION,
    startTimeSec: 0,
    endTimeSec: 0,
    summary: '',
    description: '',
    locations: [],
  }
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) ev.id = utf8(value)
    else if (field === 2 && wireType === 2) ev.key = utf8(value)
    else if (field === 4 && wireType === 2) ev.calendarId = utf8(value)
    else if (field === 11 && wireType === 0) ev.isAllDay = value !== 0n
    else if (field === 13 && wireType === 0) ev.isDeleted = value !== 0n
    else if (field === 19 && wireType === 0) ev.status = Number(value)
    else if (field === 24 && wireType === 0) ev.selfAttendeeStatus = Number(value)
    else if (field === 25 && wireType === 0) ev.startTimeSec = toSafeNum(value)
    else if (field === 27 && wireType === 0) ev.endTimeSec = toSafeNum(value)
    else if (field === 29 && wireType === 2) ev.summary = utf8(value)
    else if (field === 30 && wireType === 2) ev.description = utf8(value)
    else if (field === 32 && wireType === 2) ev.locations.push(decodeCalendarLocation(value))
  }
  return ev
}

/** CMD 1001001: calendarweb.ListCalendarsRequest */
export function encodeWebListCalendarsRequest({ pageSize = 50 } = {}) {
  return encodeVarintField(2, Math.max(1, Math.trunc(pageSize)))
}

/** CMD 1001001: calendarweb.ListCalendarsResponse */
export function decodeWebListCalendarsResponse(buf) {
  const calendars = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const cal = { id: '', isPrimary: false, isDeleted: false, summary: '' }
    for (const cf of decodeFields(value)) {
      if (cf.field === 1 && cf.wireType === 2) cal.id = utf8(cf.value)
      else if (cf.field === 10 && cf.wireType === 0) cal.isPrimary = cf.value !== 0n
      else if (cf.field === 11 && cf.wireType === 0) cal.isDeleted = cf.value !== 0n
      else if (cf.field === 15 && cf.wireType === 2) cal.summary = utf8(cf.value)
    }
    if (cal.id && !cal.isDeleted) calendars.push(cal)
  }
  return { calendars }
}

/** CMD 1002011: calendarweb.ListFirstScreenCalendarEventsRequest */
export function encodeWebListFirstScreenCalendarEventsRequest({ timeMinSec, timeMaxSec }) {
  return Buffer.concat([
    encodeVarintField(2, Math.trunc(timeMinSec)),
    encodeVarintField(3, Math.trunc(timeMaxSec)),
  ])
}

function decodeWebCalendarEventsResultsMap(buf) {
  const byCalendar = new Map()
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    let calId = ''
    let resultBuf = null
    for (const entry of decodeFields(value)) {
      if (entry.field === 1 && entry.wireType === 2) calId = utf8(entry.value)
      else if (entry.field === 2 && entry.wireType === 2) resultBuf = entry.value
    }
    if (!resultBuf) continue
    const events = []
    for (const rf of decodeFields(resultBuf)) {
      if (rf.field === 1 && rf.wireType === 2) {
        const ev = decodeWebCalendarEvent(rf.value)
        if (!ev.calendarId && calId) ev.calendarId = calId
        events.push(ev)
      }
    }
    byCalendar.set(calId || 'primary', events)
  }
  return { results: byCalendar }
}

/** CMD 1002011: calendarweb.ListFirstScreenCalendarEventsResponse */
export function decodeWebListFirstScreenCalendarEventsResponse(buf) {
  return decodeWebCalendarEventsResultsMap(buf)
}

/** CMD 1002001: calendarweb.ListCalendarEventsRequest */
export function encodeWebListCalendarEventsRequest(paramsList = []) {
  const parts = []
  for (const p of paramsList) {
    if (!p?.calendarId) continue
    const paramBuf = Buffer.concat([
      encodeStringField(1, p.calendarId),
      encodeVarintField(2, Math.trunc(p.timeMinSec)),
      encodeVarintField(3, Math.trunc(p.timeMaxSec)),
      encodeVarintField(5, Math.trunc(p.pageSize || 50)),
    ])
    parts.push(encodeBytesField(1, paramBuf))
  }
  return Buffer.concat(parts)
}

/** CMD 1002001: calendarweb.ListCalendarEventsResponse */
export function decodeWebListCalendarEventsResponse(buf) {
  return decodeWebCalendarEventsResultsMap(buf)
}

/** CMD 1000050: calendars.ListCalendarListResponse */
export function decodeListCalendarListResponse(buf) {
  const calendars = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const cal = { id: '', summary: '', isVisible: true, isPrimary: false, isDeleted: false }
    for (const cf of decodeFields(value)) {
      if (cf.field === 1 && cf.wireType === 2) cal.id = utf8(cf.value)
      else if (cf.field === 2 && cf.wireType === 2) cal.summary = utf8(cf.value)
      else if (cf.field === 16 && cf.wireType === 0) cal.isVisible = cf.value !== 0n
      else if (cf.field === 17 && cf.wireType === 0) cal.isPrimary = cf.value !== 0n
      else if (cf.field === 18 && cf.wireType === 0) cal.isDeleted = cf.value !== 0n
    }
    if (cal.id && !cal.isDeleted && cal.isVisible) calendars.push(cal)
  }
  return { calendars }
}

/** CMD 89367: videochat_calendar.GetMainCalendarResponse */
export function decodeGetMainCalendarResponse(buf) {
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field === 1 && wireType === 2) return { calendarId: utf8(value) }
  }
  return { calendarId: '' }
}

/** CMD 1010047: calendarevents.PullCalendarInstancesRequest (pullType: 1=PastTime, 2=FutureTime) */
export function encodePullCalendarInstancesRequest({ calendarId, beginTimeSec, pullType = 2 }) {
  return Buffer.concat([
    encodeStringField(1, String(calendarId ?? '')),
    encodeVarintField(2, Math.trunc(beginTimeSec)),
    encodeVarintField(3, pullType),
  ])
}

/** CMD 1010047: calendarevents.PullCalendarInstancesResponse */
export function decodePullCalendarInstancesResponse(buf) {
  const instances = []
  for (const { field, wireType, value } of decodeFields(buf)) {
    if (field !== 1 || wireType !== 2) continue
    const item = {
      eventId: '',
      summary: '',
      uid: '',
      startTimeSec: 0,
      isAllDay: false,
      selfAttendeeStatus: FEISHU_ATTENDEE_STATUS.NEEDS_ACTION,
      locations: [],
      spans: [],
    }
    for (const ef of decodeFields(value)) {
      if (ef.field === 1 && ef.wireType === 2) item.eventId = utf8(ef.value)
      else if (ef.field === 2 && ef.wireType === 2) item.summary = utf8(ef.value)
      else if (ef.field === 3 && ef.wireType === 2) item.uid = utf8(ef.value)
      else if (ef.field === 5 && ef.wireType === 0) item.startTimeSec = toSafeNum(ef.value)
      else if (ef.field === 7 && ef.wireType === 0) item.isAllDay = ef.value !== 0n
      else if (ef.field === 9 && ef.wireType === 0) item.selfAttendeeStatus = Number(ef.value)
      else if (ef.field === 21 && ef.wireType === 2) item.locations.push(decodeCalendarLocation(ef.value))
      else if (ef.field === 22 && ef.wireType === 2) {
        let startSec = 0
        let endSec = 0
        for (const sf of decodeFields(ef.value)) {
          if (sf.field === 1 && sf.wireType === 0) startSec = toSafeNum(sf.value)
          else if (sf.field === 2 && sf.wireType === 0) endSec = toSafeNum(sf.value)
        }
        if (startSec > 0) item.spans.push({ startSec, endSec })
      }
    }
    instances.push(item)
  }
  return { instances }
}
