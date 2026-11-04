/**
 * pet-endpoint —— 本地回环 HTTP 端点：设置面板与客户端插件能碰到的宿主口。
 *
 *   GET   <endpoint>          读配置（含 helper 是否在跑、当前主角、并行名单）
 *   PATCH <endpoint>          改配置（只允许 WRITABLE_FIELDS）
 *   POST  <endpoint>/action   触发一次互动（原生动作）或跑一次「今日干了什么」
 *   POST  <endpoint>/viewed   上报当前查看的会话（null = 离开），清理并抑制完成通知
 *   GET   <endpoint>/pending  客户端长轮询取宿主命令（如"打开这个会话"）
 *
 * 路由注册成 prefix，所以上面这些路径都进这一个 handler。
 * 门禁：只认本机回环 + 同源（设置面板与客户端插件都是同源页面）。
 */

import { WRITABLE_FIELDS, fieldMetadata } from './pet-settings.js'

/** 设置面板读写的本机端点（client.js 里是同一份字面量）。 */
export const CONFIG_ENDPOINT = '/plugins/dsh-assistant/config'

/** 「用户看了某个会话」的上报路径。 */
export const VIEWED_ENDPOINT = `${CONFIG_ENDPOINT}/viewed`

/** 客户端长轮询取命令的路径。 */
export const PENDING_ENDPOINT = `${CONFIG_ENDPOINT}/pending`

/** 长轮询最多挂多久（客户端会立刻再发起下一次）。 */
const PENDING_WAIT_MS = 20_000

/** 取 query 里的整数并夹到 [0, max]；缺省或非法就用 fallback。 */
function intParam(url, name, fallback, { max = PENDING_WAIT_MS } = {}) {
  try {
    const value = new URL(String(url ?? '/'), 'http://127.0.0.1').searchParams.get(name)
    if (value === null) return fallback
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(0, Math.trunc(number)))
  } catch {
    return fallback
  }
}

/** 允许的设置面板动作（原生端负责播放）。 */
const INTERACTION_ACTIONS = Object.freeze(['pat', 'poke', 'feed', 'praise', 'home', 'hide'])

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store, no-cache, must-revalidate',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** 配置后端的一句话描述（面板提示与排查都要用；见 GET/PATCH 的 storage 字段）。 */
function storageOf(settings) {
  return {
    source: settings?.source === 'service' ? 'service' : 'memory',
    entry: settings?.entry,
  }
}

async function readJsonBody(req, limit = 8192) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  const value = JSON.parse(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('body must be a JSON object')
  }
  return value
}

/**
 * 拒绝日志器：4xx 过去一个字都不落盘，"面板存不上""点了没反应"都无从查起。
 *
 * 但同时要防刷屏（本地端口会被扫描器/坏客户端反复打）：同一形状的拒绝在窗口内只留一行，窗口过去后
 * 那行会补上"这期间还有 N 次"。窗口内重复的**只计数**，不产生日志。
 */
const REJECT_WINDOW_MS = 10_000

function createRejectLogger(logger) {
  const seen = new Map()
  return {
    reject(req, status, detail) {
      const path = pathnameOf(req)
      const signature = `${status} ${req.method ?? '?'} ${path} ${detail}`
      const now = Date.now()
      const last = seen.get(signature)
      if (last && now - last.at < REJECT_WINDOW_MS) {
        last.count += 1
        return
      }
      seen.set(signature, { at: now, count: 0 })
      // 上一轮窗口积压的次数在这里补上（不丢信息，也不刷屏）
      const repeat = last && last.count > 0 ? `（上一个${Math.round(REJECT_WINDOW_MS / 1000)}秒内同类还有 ${last.count} 次）` : ''
      logger?.warn?.(
        `dsh-assistant: 拒绝 ${signature}${repeat}`
        + ` —— 来自 ${req.socket?.remoteAddress ?? '未知地址'}`
        + `，Host=${req.headers?.host ?? '（无）'}`
        + `，Origin=${req.headers?.origin ?? '（无）'}`,
      )
    },
  }
}

/** 本机回环 + 同源校验，两个端点共用。 */
function guardLocalRequest(req, res, reject) {
  if (!isLoopback(req.socket?.remoteAddress)) {
    reject('remote address is not loopback')
    jsonResponse(res, 403, { error: 'local access only' })
    return false
  }
  // Host 必须是地址字面量 / localhost，**不能是域名**：DNS rebinding 打进来时
  // Host 是攻击者控制的域名（解析到 127.0.0.1），这一条直接挡掉。
  const host = hostnameOf(req.headers?.host)
  if (!isAddressLikeHost(host)) {
    reject(`Host 不是本地地址（${host || '空'}）`)
    jsonResponse(res, 403, { error: 'host must be a local address' })
    return false
  }
  const origin = req.headers?.origin
  if (origin) {
    let url
    try { url = new URL(origin) } catch { url = undefined }
    // 以前这里比的是 `new URL(origin).host === req.headers.host` —— 两个值**都来自请求方**，
    // rebinding 下天然相等，等于没判（Host/Origin 都填 evil.example 时能读能写）。
    if (!url || !isAddressLikeHost(url.hostname)) {
      reject(`Origin 不是本地地址（${origin}）`)
      jsonResponse(res, 403, { error: 'origin mismatch' })
      return false
    }
    // 端口也要对得上：同一个回环地址上别的服务不该能读写这份配置
    const originPort = url.port
    const hostPort = portOf(req.headers?.host)
    if (originPort && hostPort && originPort !== hostPort) {
      reject(`Origin 端口与 Host 端口不一致（${originPort} vs ${hostPort}）`)
      jsonResponse(res, 403, { error: 'origin mismatch' })
      return false
    }
  }
  return true
}

/** `127.0.0.1:8317` → `127.0.0.1`；`[::1]:8317` → `::1`。 */
function hostnameOf(hostHeader) {
  const text = String(hostHeader ?? '').trim().toLowerCase()
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 0 ? text.slice(1, end) : text
  }
  const colon = text.lastIndexOf(':')
  return colon > 0 ? text.slice(0, colon) : text
}

/** Host 头里的端口；没有就返回空串。 */
function portOf(hostHeader) {
  const match = /:(\d+)$/u.exec(String(hostHeader ?? '').trim())
  return match ? match[1] : ''
}

/**
 * 地址字面量或 `localhost` —— **域名一律不算**。
 *
 * `127.0.0.1.nip.io` 这种"解析到回环的域名"也要拒：它是攻击者能控制的 DNS 名字。
 * 真正本机访问只会用 `127.0.0.1` / `[::1]` / `localhost` / 私有 IP 字面量。
 */
function isAddressLikeHost(host) {
  const name = String(host ?? '').toLowerCase()
  if (!name) return false
  if (name === 'localhost') return true
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(name)) return true
  // IPv6 字面量：只认冒号十六进制，不认域名
  return name.includes(':') && /^[0-9a-f:]+$/u.test(name)
}

/** 只取路径部分，丢掉 query / fragment。 */
function pathnameOf(req) {
  const raw = typeof req.url === 'string' && req.url !== '' ? req.url : CONFIG_ENDPOINT
  const cut = raw.search(/[?#]/u)
  return cut >= 0 ? raw.slice(0, cut) : raw
}

/**
 * @param settings 配置作用域（createSettingsScope 的返回值）
 * @param petHandle () => 宠物句柄（可能是 undefined：helper 没起来）
 * @param logger 组合根传进来的日志器；4xx 一律留痕（403 尤其要留）
 */
export function createConfigHandler(settings, petHandle, logger = console) {
  const rejects = createRejectLogger(logger)
  return async (req, res) => {
    if (!guardLocalRequest(req, res, (detail) => rejects.reject(req, 403, detail))) return
    const path = pathnameOf(req)

    if (req.method === 'POST' && path === `${CONFIG_ENDPOINT}/action`) {
      await handleAction(req, res, petHandle, rejects)
      return
    }

    if (req.method === 'POST' && path === VIEWED_ENDPOINT) {
      await handleViewed(req, res, petHandle, rejects)
      return
    }

    if (req.method === 'GET' && path === PENDING_ENDPOINT) {
      await handlePending(req, res, petHandle, rejects)
      return
    }

    if (req.method === 'GET') {
      const handle = petHandle?.()
      jsonResponse(res, 200, {
        ...settings.get(),
        helperRunning: handle?.isRunning === true,
        focus: handle?.focus?.(),
        roster: handle?.roster?.() ?? [],
        // 面板的字段名/边界/默认值都从这里拿（别在浏览器侧再抄一遍）
        fields: fieldMetadata(),
        // 配置存在哪儿：service = 落盘（0.2 写 profile 补丁 / 0.1 写 settings.yaml），
        // memory = 只在本进程里（重启即丢）。面板据此提示，免得"改了没反应"无从查起。
        storage: storageOf(settings),
      })
      return
    }

    if (req.method === 'PATCH') {
      try {
        const patch = await readJsonBody(req)
        const unknown = Object.keys(patch).filter((key) => !WRITABLE_FIELDS.includes(key))
        if (unknown.length > 0) throw new Error(`unknown settings: ${unknown.join(', ')}`)
        // 写入走的就是宿主自己那份 scope：settings.watch 会让宠物热更新，
        // 不需要端点额外推一次配置（内存兜底也实现了 watch）。
        await settings.update(patch)
        jsonResponse(res, 200, { ...settings.get(), fields: fieldMetadata(), storage: storageOf(settings) })
      } catch (error) {
        rejects.reject(req, 400, messageOf(error))
        jsonResponse(res, 400, { error: messageOf(error) })
      }
      return
    }

    rejects.reject(req, 405, '路径不在白名单内')
    jsonResponse(res, 405, { error: 'method not allowed' })
  }
}

async function handleAction(req, res, petHandle, rejects) {
  try {
    const body = await readJsonBody(req)
    const action = String(body.action ?? '')
    const handle = petHandle?.()

    // 「今天干了什么」不是原生动作，而是宿主后台任务：开隐藏会话 → 出 markdown
    if (action === 'summary') {
      const started = handle?.summarize?.() === true
      jsonResponse(res, started ? 202 : 409, { action, started })
      return
    }
    if (!INTERACTION_ACTIONS.includes(action)) {
      rejects?.reject(req, 400, `未知动作 ${action || '（空）'}`)
      jsonResponse(res, 400, { error: `unknown action: ${action}` })
      return
    }
    const delivered = handle?.act?.(action) === true
    jsonResponse(res, delivered ? 200 : 409, { action, delivered })
  } catch (error) {
    rejects?.reject(req, 400, messageOf(error))
    jsonResponse(res, 400, { error: messageOf(error) })
  }
}

/** 统一取错误文案（日志与响应体同一份，排查时能对上）。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 客户端长轮询取命令。
 *
 * 长轮询而不是定时轮询：空闲时每 20 秒才一个请求（客户端拿到空数组后立刻再挂上），
 * 而点通知到界面切换之间几乎无延迟 —— 做不到推送，这是最省又不牺牲手感的一档。
 * 拿不到宠物句柄（helper 没起来）就立刻回空，不让客户端白等。
 */
async function handlePending(req, res, petHandle, rejects) {
  try {
    const handle = petHandle?.()
    // helper 没在跑 → 没人会去点通知，别让客户端白挂 20 秒
    const running = handle?.isRunning === true && typeof handle.nextCommand === 'function'
    // ?wait= 可以覆盖等待时长（自检/调试用；默认长轮询）
    const wait = intParam(req.url, 'wait', PENDING_WAIT_MS)
    const command = running ? await handle.nextCommand(wait) : undefined
    jsonResponse(res, 200, { commands: command ? [command] : [] })
  } catch (error) {
    // 响应仍然是 200（长轮询失败不该让客户端报错），但**必须留痕**：
    // 这里出问题以前表现为"通知点了没反应"，而日志里什么都没有。
    rejects?.reject(req, '200/长轮询异常', messageOf(error))
    jsonResponse(res, 200, { commands: [], error: messageOf(error) })
  }
}

/**
 * 客户端上报当前查看的会话 → 清理已有通知，并抑制后续完成通知。
 * sessionId: null 表示已离开窗口或关闭会话，恢复完成提醒。
 *
 * 为什么需要这条：宿主侧只有 `session/created` 能用，而它**每个会话只发一次**
 * （DSH 的 `announce()` 带 announced 标记），刚跑完任务的会话本来就在内存里，
 * 用户点进去不会再有任何事件 —— 通知于是永远挂着。
 * 真正知道"用户在看哪个会话"的只有客户端（会话列表的 current），所以由它上报。
 */
async function handleViewed(req, res, petHandle, rejects) {
  try {
    const body = await readJsonBody(req)
    const { sessionId } = body
    if (sessionId !== null && (typeof sessionId !== 'string' || sessionId === '')) {
      throw new Error('viewed 需要非空 sessionId 或 null')
    }
    const cleared = petHandle?.()?.viewed?.(sessionId) ?? 0
    jsonResponse(res, 200, { sessionId, cleared })
  } catch (error) {
    rejects?.reject(req, 400, messageOf(error))
    jsonResponse(res, 400, { error: messageOf(error) })
  }
}
