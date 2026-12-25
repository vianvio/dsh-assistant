/**
 * workbench-dstn-mcp —— 标准 MCP Streamable HTTP (2025-03-26) 客户端 + DSTN v2 共享网络 MCP 客户端 + 本机 MCP HTTP 网关。
 *
 * 职责：
 *  1. `createMcpStreamableHttpTransport`：标准 JSON-RPC 2.0 over HTTP (`POST <url>`)，支持 `Mcp-Session-Id` 会话保持、
 *     JSON 与 `text/event-stream` 双响应解析、过期会话自动重初始化，用于直连任何标准 Streamable HTTP MCP 服务或网关。
 *  2. `createDstnMcpTransport`：严格遵循 `@dstn/protocol` v2（`wss://<dstn-host>/deepshare/v2/ws` +
 *     `mcp-services-v2`），支持邮箱验证码登录、私有 MCP 配对码兑换（`mcp.pair.redeem`）、目录发现（`mcp.directory.list`）、
 *     服务详情（`mcp.service.get`）以及持久化 `mcp.request` v2 (`connect`/`request`/`disconnect`) 工具调用。
 *  3. `handleLocalMcpHttpRequest`：在 `dsh-assistant` 本机端点（`/audio/mcp`）暴露标准 MCP Streamable HTTP 网关，
 *     使本机小助理及其他本机 HTTP MCP 客户端均可通过标准 HTTP MCP 协议调用远端 H20 的全部模型能力。
 *
 * 安全红线：
 *  - DSTN 令牌、会话令牌与 Bearer Token 仅经回调写入本机 `0600` 密钥文件，绝不写入 SQLite 或打印到日志。
 */

import { createHash, randomUUID } from 'node:crypto'
import { readService } from './dsh-context.js'

export const DEFAULT_DSTN_PLATFORM_URL = ''
export const DEFAULT_DSTN_SERVICE_ID = 'h20-ear-asr'
export const DSTN_PROTOCOL_VERSION = 2
export const DSTN_PROTOCOL_VERSION_HEADER = 'x-dstn-protocol-version'
export const DSTN_MCP_SERVICES_FEATURE = 'mcp-services-v2'
export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_AUDIO_CHUNK_RAW_BYTES = 180 * 1024 // 180 KiB raw (~240 KiB base64), safely under DSTN 1.6 MB frame cap

function combineSignals(timeoutMs, externalSignal = null) {
  const parts = []
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
    parts.push(AbortSignal.timeout(Math.max(100, Math.round(timeoutMs))))
  }
  if (externalSignal) parts.push(externalSignal)
  if (!parts.length) return undefined
  if (parts.length === 1) return parts[0]
  if (typeof AbortSignal?.any === 'function') return AbortSignal.any(parts)
  return parts[0]
}

function getHeader(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '')
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v ?? '')
  }
  return ''
}

function parseSseJsonRpc(text) {
  const events = String(text ?? '').split(/\r?\n\r?\n/u)
  let lastParsed = null
  for (const chunk of events) {
    const dataLines = []
    for (const line of chunk.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (!dataLines.length) continue
    const payload = dataLines.join('\n').trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload)
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        lastParsed = parsed
      }
    } catch {
      continue
    }
  }
  return lastParsed
}

/** 从标准 MCP `tools/call` 响应中解包结构化 JSON 结果。 */
export function parseMcpToolCallResult(result) {
  if (!result || typeof result !== 'object') {
    return {}
  }
  if (result.isError === true) {
    let errText = ''
    if (Array.isArray(result.content)) {
      errText = result.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n').trim()
    }
    if (errText) {
      try {
        const parsedErr = JSON.parse(errText)
        if (parsedErr && typeof parsedErr.error === 'string' && parsedErr.error) {
          errText = parsedErr.error
        }
      } catch {
        errText = errText.trim()
      }
    }
    const err = new Error(errText || 'MCP 工具调用返回错误')
    err.code = 'REMOTE_ASR_MCP_TOOL_ERROR'
    throw err
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent
  }
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        try {
          return JSON.parse(item.text)
        } catch {
          return { text: item.text }
        }
      }
    }
  }
  return result
}

/** 将 DSTN 平台 `wss://.../v2/ws` 地址派生为对应 HTTP API 端点。 */
export function resolveDstnHttpEndpoint(platformUrl, v2Path) {
  const raw = String(platformUrl || DEFAULT_DSTN_PLATFORM_URL).trim()
  if (!raw) {
    throw new Error('请先配置 DSTN 平台地址（wss://<host>/deepshare/v2/ws，或设置环境变量 EAR_DSTN_PLATFORM_URL）')
  }
  const url = new URL(raw)
  if (!/\/v[12]\/ws\/?$/i.test(url.pathname)) {
    throw new Error(`无效的 DSTN 平台地址（须以 /v2/ws 结尾）: ${raw}`)
  }
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = url.pathname.replace(/\/v[12]\/ws\/?$/i, v2Path)
  url.search = ''
  url.hash = ''
  return url.toString()
}

/**
 * 标准 MCP Streamable HTTP (`2025-03-26`) 传输客户端。
 * 支持直接通过 HTTP POST 调用任意兼容 MCP Streamable HTTP 的服务端或本地网关。
 */
export function createMcpStreamableHttpTransport({
  getUrl,
  getHeaders = () => ({}),
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  let sessionId = null
  let initializedUrl = null
  let initPromise = null
  let rpcSeq = 1
  let cachedTools = null

  function resetSession() {
    sessionId = null
    initializedUrl = null
    initPromise = null
    cachedTools = null
  }

  async function sendRpcRaw(url, method, params, { isNotification = false, timeoutMs = 30_000, signal = null } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('当前运行时不支持 fetch')
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(getHeaders() ?? {}),
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId
    }
    const reqId = isNotification ? undefined : (rpcSeq += 1)
    const body = isNotification
      ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: '2.0', id: reqId, method, ...(params !== undefined ? { params } : {}) }

    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combineSignals(timeoutMs, signal),
    })

    const nextSid = getHeader(res.headers, 'mcp-session-id').trim()
    if (nextSid) sessionId = nextSid

    if (res.status === 202 || res.status === 204) {
      return null
    }
    const ctype = getHeader(res.headers, 'content-type').toLowerCase()
    const rawText = await res.text()

    if (!res.ok) {
      const err = new Error(`MCP HTTP 请求失败 (${res.status}): ${rawText.slice(0, 200) || res.statusText}`)
      err.status = res.status
      err.code = res.status === 401 ? 'REMOTE_ASR_UNAUTHORIZED' : 'REMOTE_ASR_MCP_HTTP_ERROR'
      throw err
    }

    const parsed = ctype.includes('text/event-stream')
      ? parseSseJsonRpc(rawText)
      : (rawText.trim() ? JSON.parse(rawText) : null)

    if (!parsed || typeof parsed !== 'object') {
      if (isNotification) return null
      throw new Error('MCP HTTP 响应未包含合法 JSON-RPC 对象')
    }
    if (parsed.error) {
      const err = new Error(String(parsed.error.message || 'MCP JSON-RPC 错误'))
      err.code = 'REMOTE_ASR_MCP_RPC_ERROR'
      err.rpcCode = parsed.error.code
      throw err
    }
    return parsed.result
  }

  async function ensureInitialized({ timeoutMs = 5000, signal = null } = {}) {
    const url = String(getUrl?.() ?? '').trim()
    if (!url) {
      const err = new Error('未配置 MCP HTTP 端点地址')
      err.code = 'REMOTE_ASR_DISABLED'
      throw err
    }
    if (initializedUrl === url && sessionId) return url
    if (initializedUrl && initializedUrl !== url) resetSession()
    if (initPromise) return initPromise

    initPromise = (async () => {
      try {
        await sendRpcRaw(
          url,
          'initialize',
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'dsh-assistant', version: '2.0.0' },
          },
          { timeoutMs, signal },
        )
        await sendRpcRaw(url, 'notifications/initialized', {}, { isNotification: true, timeoutMs: Math.min(timeoutMs, 5000), signal })
        initializedUrl = url
        return url
      } catch (err) {
        resetSession()
        throw err
      } finally {
        initPromise = null
      }
    })()
    return initPromise
  }

  async function requestWithRetry(method, params, { timeoutMs = 30_000, signal = null } = {}) {
    const url = await ensureInitialized({ timeoutMs: Math.min(timeoutMs, 10_000), signal })
    try {
      return await sendRpcRaw(url, method, params, { timeoutMs, signal })
    } catch (err) {
      if (err?.status === 404 || err?.status === 400) {
        logger?.debug?.(`dsh-assistant: MCP HTTP 会话失效（HTTP ${err.status}），自动重新初始化后重试`)
        resetSession()
        const retryUrl = await ensureInitialized({ timeoutMs: Math.min(timeoutMs, 10_000), signal })
        return sendRpcRaw(retryUrl, method, params, { timeoutMs, signal })
      }
      throw err
    }
  }

  async function listTools({ force = false, timeoutMs = 10_000, signal = null } = {}) {
    if (!force && Array.isArray(cachedTools)) return cachedTools
    const res = await requestWithRetry('tools/list', {}, { timeoutMs, signal })
    const tools = Array.isArray(res?.tools) ? res.tools : []
    cachedTools = tools
    return tools
  }

  async function callTool(name, args = {}, { timeoutMs = 60_000, signal = null } = {}) {
    const raw = await requestWithRetry('tools/call', { name, arguments: args ?? {} }, { timeoutMs, signal })
    return parseMcpToolCallResult(raw)
  }

  async function readResource(uri, { timeoutMs = 15_000, signal = null } = {}) {
    return requestWithRetry('resources/read', { uri }, { timeoutMs, signal })
  }

  async function close() {
    const url = initializedUrl
    const sid = sessionId
    resetSession()
    if (url && sid && typeof fetchImpl === 'function') {
      try {
        await fetchImpl(url, {
          method: 'DELETE',
          headers: { ...(getHeaders() ?? {}), 'Mcp-Session-Id': sid },
          signal: combineSignals(2000),
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 关闭 MCP HTTP 会话失败（已忽略）: ${err?.message ?? err}`)
      }
    }
  }

  return {
    kind: 'mcp_http',
    listTools,
    callTool,
    readResource,
    resetSession,
    close,
  }
}

/**
 * DSTN 共享网络 v2 MCP 消费端传输（`wss://<dstn-host>/deepshare/v2/ws`）。
 * 支持邮箱验证码登录、私有 MCP 配对码兑换、目录发现以及持久化 `mcp.request` v2 路由调用。
 */
export function createDstnMcpTransport({
  getConfig,
  getSecrets,
  writeSecrets = null,
  fetchImpl = globalThis.fetch,
  webSocketImpl = globalThis.WebSocket,
  logger = console,
} = {}) {
  const instanceId = `dsh-assistant-${randomUUID().slice(0, 12)}`
  const sessionId = `ear-mcp-${randomUUID().replace(/-/g, '').slice(0, 16)}`
  let ws = null
  let wsUrl = null
  let wsToken = null
  let connectPromise = null
  let authenticated = false
  let features = []
  let endpointId = null
  let liveConnection = null // { supplyId, serviceId, revision, integrationId, connectionId, tools }
  let openUpstreamPromise = null
  const pendingRpc = new Map() // frame.id -> { resolve, reject, timer }
  const pendingMcp = new Map() // requestId -> { resolve, reject, timer }

  function rejectAllPending(err) {
    for (const [, p] of pendingRpc) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    pendingRpc.clear()
    for (const [, p] of pendingMcp) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    pendingMcp.clear()
  }

  function resetSocketState(reason = 'DSTN 连接已关闭') {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    authenticated = false
    liveConnection = null
    openUpstreamPromise = null
    connectPromise = null
    if (ws) {
      const sock = ws
      ws = null
      try {
        sock.close()
      } catch (closeErr) {
        logger?.debug?.(`dsh-assistant: 关闭 DSTN WebSocket 异常: ${closeErr?.message ?? closeErr}`)
      }
    }
    rejectAllPending(err)
  }

  async function authHttpJson(v2Path, { method = 'POST', body = undefined, sessionToken = '' } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch 不可用')
    const cfg = getConfig?.() ?? {}
    const endpoint = resolveDstnHttpEndpoint(cfg.dstnPlatformUrl || DEFAULT_DSTN_PLATFORM_URL, v2Path)
    const headers = {
      'Content-Type': 'application/json',
      [DSTN_PROTOCOL_VERSION_HEADER]: String(DSTN_PROTOCOL_VERSION),
    }
    if (sessionToken) {
      headers.Authorization = `Bearer ${sessionToken}`
    }
    const res = await fetchImpl(endpoint, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combineSignals(15_000),
    })
    const text = await res.text()
    let parsed = {}
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = { message: text.slice(0, 200) }
    }
    if (!res.ok) {
      const err = new Error(String(parsed?.message || parsed?.error || `DSTN 请求失败 (HTTP ${res.status})`))
      err.status = res.status
      err.code = String(parsed?.code || (res.status === 401 ? 'REMOTE_ASR_UNAUTHORIZED' : 'DSTN_HTTP_ERROR'))
      throw err
    }
    return parsed
  }

  async function sendEmailCode(email) {
    const normalized = String(email ?? '').trim().toLowerCase()
    if (!normalized || !normalized.includes('@')) {
      throw new Error('请输入有效的 DSTN 邮箱地址')
    }
    return authHttpJson('/v2/auth/email/send-code', {
      method: 'POST',
      body: { email: normalized, clientKind: 'dsh' },
    })
  }

  async function verifyEmailCode({ email, code, deviceName = 'dsh-assistant' } = {}) {
    const normalized = String(email ?? '').trim().toLowerCase()
    const cleanCode = String(code ?? '').trim()
    if (!normalized || !/^\d{6}$/.test(cleanCode)) {
      throw new Error('请输入邮箱与 6 位数字验证码')
    }
    const res = await authHttpJson('/v2/auth/email/verify', {
      method: 'POST',
      body: {
        email: normalized,
        code: cleanCode,
        role: 'consumer',
        clientKind: 'dsh',
        ...(deviceName ? { deviceName: String(deviceName).trim() } : {}),
      },
    })
    const token = String(res?.token ?? res?.enrollment?.token ?? '').trim()
    const sessionToken = String(res?.sessionToken ?? res?.session?.token ?? '').trim()
    const consumerId = String(res?.endpoint?.id ?? res?.consumerId ?? res?.enrollment?.endpoint?.id ?? '').trim()
    if (!token) {
      throw new Error('DSTN 邮箱验证响应未返回有效消费端令牌')
    }
    writeSecrets?.({
      dstnToken: token,
      ...(sessionToken ? { dstnSessionToken: sessionToken } : {}),
      ...(consumerId ? { dstnConsumerId: consumerId } : {}),
      dstnEmail: normalized,
    })
    resetSocketState('DSTN 身份已更新，重建连接')
    return {
      ok: true,
      email: normalized,
      consumerId: consumerId || null,
      hasDstnToken: true,
    }
  }

  async function ensureWsConnected({ timeoutMs = 8000, signal = null } = {}) {
    const cfg = getConfig?.() ?? {}
    const secrets = getSecrets?.() ?? {}
    const targetUrl = String(cfg.dstnPlatformUrl || DEFAULT_DSTN_PLATFORM_URL).trim()
    if (!targetUrl) {
      const err = new Error('未配置 DSTN 平台地址（请在设置中填写 wss://<host>/deepshare/v2/ws 或设置环境变量 EAR_DSTN_PLATFORM_URL）')
      err.code = 'REMOTE_ASR_CONFIG_MISSING'
      throw err
    }
    const token = String(secrets.dstnToken ?? '').trim()
    if (!token) {
      const err = new Error('未配置 DSTN 消费端令牌（请先通过邮箱验证码登录 DSTN 或填入 dstnToken）')
      err.code = 'REMOTE_ASR_UNAUTHORIZED'
      throw err
    }
    if (typeof webSocketImpl !== 'function') {
      const err = new Error('当前运行时不支持 WebSocket')
      err.code = 'REMOTE_ASR_WS_UNAVAILABLE'
      throw err
    }
    if (ws && authenticated && wsUrl === targetUrl && wsToken === token) {
      return ws
    }
    if (ws && (wsUrl !== targetUrl || wsToken !== token)) {
      resetSocketState('DSTN 平台配置已变更')
    }
    if (connectPromise) return connectPromise

    connectPromise = new Promise((resolve, reject) => {
      let settled = false
      const sock = new webSocketImpl(targetUrl)
      ws = sock
      wsUrl = targetUrl
      wsToken = token

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const err = new Error(`连接 DSTN 平台超时 (${timeoutMs}ms)`)
        err.code = 'REMOTE_ASR_TIMEOUT'
        resetSocketState(err)
        reject(err)
      }, Math.max(500, timeoutMs))
      timer.unref?.()

      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const err = signal?.reason instanceof Error ? signal.reason : new Error('DSTN 连接已取消')
        resetSocketState(err)
        reject(err)
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })

      const finishReject = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        resetSocketState(err)
        reject(err)
      }

      sock.addEventListener('open', () => {
        try {
          sock.send(JSON.stringify({
            version: DSTN_PROTOCOL_VERSION,
            protocolVersion: DSTN_PROTOCOL_VERSION,
            minProtocolVersion: DSTN_PROTOCOL_VERSION,
            clientKind: 'dsh-plugin',
            kind: 'auth',
            token,
            instanceId,
          }))
        } catch (sendErr) {
          finishReject(sendErr)
        }
      })

      sock.addEventListener('message', (evt) => {
        const text = typeof evt?.data === 'string'
          ? evt.data
          : (evt?.data instanceof ArrayBuffer ? Buffer.from(evt.data).toString('utf8') : String(evt?.data ?? ''))
        let frame
        try {
          frame = JSON.parse(text)
        } catch (parseErr) {
          logger?.debug?.(`dsh-assistant: 忽略无法解析的 DSTN 帧: ${parseErr?.message ?? parseErr}`)
          return
        }
        if (!frame || typeof frame !== 'object') return

        if (!authenticated) {
          if (frame.kind === 'auth.ok') {
            authenticated = true
            features = Array.isArray(frame.features) ? frame.features : []
            endpointId = frame.endpoint?.id ?? null
            if (!settled) {
              settled = true
              clearTimeout(timer)
              signal?.removeEventListener?.('abort', onAbort)
              connectPromise = null
              resolve(sock)
            }
            return
          }
          if (frame.kind === 'error') {
            const err = new Error(String(frame.message || frame.code || 'DSTN 平台鉴权失败'))
            err.code = frame.code === 'FORBIDDEN' || frame.code === 'UNAUTHORIZED' ? 'REMOTE_ASR_UNAUTHORIZED' : String(frame.code || 'DSTN_AUTH_FAILED')
            finishReject(err)
            return
          }
        }

        if (frame.kind === 'mcp.response' && typeof frame.requestId === 'string') {
          const waiter = pendingMcp.get(frame.requestId)
          if (waiter) {
            pendingMcp.delete(frame.requestId)
            clearTimeout(waiter.timer)
            if (typeof frame.error === 'string' && frame.error) {
              const err = new Error(frame.error)
              err.code = String(frame.code || 'REMOTE_ASR_MCP_ERROR')
              waiter.reject(err)
            } else {
              waiter.resolve(frame.data)
            }
          }
          return
        }

        if (frame.kind === 'mcp.directory.changed') {
          liveConnection = null
          return
        }

        const replyId = frame.replyTo ?? frame.inReplyTo ?? frame.id
        if (typeof replyId === 'string' && pendingRpc.has(replyId)) {
          const waiter = pendingRpc.get(replyId)
          pendingRpc.delete(replyId)
          clearTimeout(waiter.timer)
          if (frame.kind === 'error' || frame.ok === false) {
            const err = new Error(String(frame.message || frame.error || frame.code || 'DSTN 请求失败'))
            err.code = String(frame.code || 'DSTN_RPC_ERROR')
            waiter.reject(err)
          } else {
            waiter.resolve(frame.data !== undefined && !('services' in frame) && !('service' in frame) && !('supplyId' in frame) ? frame.data : frame)
          }
        }
      })

      sock.addEventListener('error', (evt) => {
        const err = new Error(String(evt?.message || evt?.error?.message || 'DSTN WebSocket 传输异常'))
        err.code = 'REMOTE_ASR_UNREACHABLE'
        if (!settled) finishReject(err)
        else resetSocketState(err)
      })

      sock.addEventListener('close', (evt) => {
        const err = new Error(`DSTN WebSocket 连接关闭 (code=${evt?.code ?? 1006})`)
        err.code = 'REMOTE_ASR_UNREACHABLE'
        if (!settled) finishReject(err)
        else if (ws === sock) resetSocketState(err)
      })
    })
    return connectPromise
  }

  async function wsRequest(kind, body = {}, { timeoutMs = 15_000, signal = null } = {}) {
    const sock = await ensureWsConnected({ timeoutMs: Math.min(timeoutMs, 10_000), signal })
    const id = randomUUID()
    const frame = { version: DSTN_PROTOCOL_VERSION, kind, id, ...body }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id)
        const err = new Error(`DSTN 请求 ${kind} 超时 (${timeoutMs}ms)`)
        err.code = 'REMOTE_ASR_TIMEOUT'
        reject(err)
      }, Math.max(500, timeoutMs))
      timer.unref?.()
      pendingRpc.set(id, { resolve, reject, timer })
      try {
        sock.send(JSON.stringify(frame))
      } catch (sendErr) {
        pendingRpc.delete(id)
        clearTimeout(timer)
        reject(sendErr)
      }
    })
  }

  async function mcpExchange(body, { timeoutMs = 60_000, signal = null } = {}) {
    const sock = await ensureWsConnected({ timeoutMs: Math.min(timeoutMs, 10_000), signal })
    const requestId = randomUUID()
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingMcp.delete(requestId)
        const err = new Error(`DSTN MCP 请求超时 (${timeoutMs}ms)`)
        err.code = 'REMOTE_ASR_TIMEOUT'
        reject(err)
      }, Math.max(500, timeoutMs))
      timer.unref?.()
      pendingMcp.set(requestId, { resolve, reject, timer })
    })
    const ackPromise = wsRequest('mcp.request', { ...body, requestId }, { timeoutMs: Math.min(timeoutMs, 15_000), signal })
    await ackPromise
    return responsePromise
  }

  async function listDirectory({ timeoutMs = 15_000, signal = null } = {}) {
    const services = []
    let cursor
    const seen = new Set()
    for (let page = 0; page < 10; page += 1) {
      const resp = await wsRequest('mcp.directory.list', { limit: 50, ...(cursor ? { cursor } : {}) }, { timeoutMs, signal })
      const batch = Array.isArray(resp?.services) ? resp.services : []
      services.push(...batch)
      const nextCursor = typeof resp?.nextCursor === 'string' && resp.nextCursor ? resp.nextCursor : null
      if (!nextCursor || seen.has(nextCursor)) break
      seen.add(nextCursor)
      cursor = nextCursor
    }
    return services
  }

  async function getServiceDetail(supplyId, serviceId, { timeoutMs = 15_000, signal = null } = {}) {
    const resp = await wsRequest('mcp.service.get', { supplyId, serviceId }, { timeoutMs, signal })
    const svc = resp?.service ?? resp
    if (!svc || typeof svc !== 'object' || !svc.id) {
      throw new Error(`DSTN 未找到 MCP 服务 ${supplyId}/${serviceId}`)
    }
    return svc
  }

  async function redeemPairCode(code, { timeoutMs = 15_000, signal = null } = {}) {
    const clean = String(code ?? '').trim()
    if (!clean) throw new Error('请填写 DSTN MCP 配对码')
    const resp = await wsRequest('mcp.pair.redeem', { code: clean }, { timeoutMs, signal })
    const supplyId = String(resp?.supplyId ?? '').trim()
    const serviceId = String(resp?.serviceId ?? '').trim()
    if (!supplyId || !serviceId) {
      throw new Error('DSTN MCP 配对响应缺少 supplyId 或 serviceId')
    }
    liveConnection = null
    return { ok: true, supplyId, serviceId }
  }

  async function resolveTargetService({ timeoutMs = 15_000, signal = null } = {}) {
    const cfg = getConfig?.() ?? {}
    let supplyId = String(cfg.dstnSupplyId ?? '').trim()
    let serviceId = String(cfg.dstnServiceId ?? DEFAULT_DSTN_SERVICE_ID).trim() || DEFAULT_DSTN_SERVICE_ID
    if (!supplyId) {
      const dir = await listDirectory({ timeoutMs, signal })
      const match = dir.find((s) => s.id === serviceId && s.online !== false)
        ?? dir.find((s) => s.id === serviceId)
        ?? dir.find((s) => String(s.id || '').includes('ear-asr') && s.online !== false)
      if (!match) {
        throw new Error(`DSTN 目录中未发现服务 ${serviceId}（若为私有 MCP 请先兑换配对码）`)
      }
      supplyId = String(match.supplyId)
      serviceId = String(match.id)
    }
    return { supplyId, serviceId }
  }

  async function ensureLiveUpstream({ timeoutMs = 20_000, signal = null } = {}) {
    const { supplyId, serviceId } = await resolveTargetService({ timeoutMs, signal })
    if (liveConnection && liveConnection.supplyId === supplyId && liveConnection.serviceId === serviceId && ws && authenticated) {
      return liveConnection
    }
    if (openUpstreamPromise) return openUpstreamPromise

    openUpstreamPromise = (async () => {
      try {
        const detail = await getServiceDetail(supplyId, serviceId, { timeoutMs, signal })
        const secrets = getSecrets?.() ?? {}
        const integrationId = String(secrets.dstnIntegrationId || randomUUID())
        if (!secrets.dstnIntegrationId) {
          writeSecrets?.({ dstnIntegrationId: integrationId })
        }
        const reply = await mcpExchange({
          mcpVersion: 2,
          supplyId,
          serviceId,
          sessionId,
          integrationId,
          serviceRevision: detail.revision,
          operation: 'connect',
          values: {},
        }, { timeoutMs: Math.max(timeoutMs, 20_000), signal })
        const connectionId = String(reply?.connectionId ?? '').trim()
        if (!connectionId) {
          throw new Error('DSTN MCP connect 未返回有效 connectionId')
        }
        liveConnection = {
          supplyId,
          serviceId,
          revision: detail.revision,
          integrationId,
          connectionId,
          tools: Array.isArray(detail.tools) ? detail.tools : [],
          online: detail.online !== false,
        }
        return liveConnection
      } finally {
        openUpstreamPromise = null
      }
    })()
    return openUpstreamPromise
  }

  async function listTools({ force = false, timeoutMs = 15_000, signal = null } = {}) {
    if (!force && liveConnection && Array.isArray(liveConnection.tools) && liveConnection.tools.length) {
      return liveConnection.tools
    }
    const { supplyId, serviceId } = await resolveTargetService({ timeoutMs, signal })
    const detail = await getServiceDetail(supplyId, serviceId, { timeoutMs, signal })
    return Array.isArray(detail.tools) ? detail.tools : []
  }

  async function invokeMcpMethod(method, params, { timeoutMs = 60_000, signal = null } = {}) {
    const live = await ensureLiveUpstream({ timeoutMs: Math.min(timeoutMs, 20_000), signal })
    try {
      return await mcpExchange({
        mcpVersion: 2,
        supplyId: live.supplyId,
        serviceId: live.serviceId,
        sessionId,
        integrationId: live.integrationId,
        serviceRevision: live.revision,
        operation: 'request',
        connectionId: live.connectionId,
        method,
        params,
      }, { timeoutMs, signal })
    } catch (err) {
      if (['MCP_CONNECTION_CLOSED', 'MCP_REVISION_MISMATCH', 'MCP_NOT_CONNECTED'].includes(err?.code)) {
        logger?.debug?.(`dsh-assistant: DSTN MCP 上游连接状态变更 (${err.code})，重建连接后重试一次`)
        liveConnection = null
        const fresh = await ensureLiveUpstream({ timeoutMs: Math.min(timeoutMs, 20_000), signal })
        return mcpExchange({
          mcpVersion: 2,
          supplyId: fresh.supplyId,
          serviceId: fresh.serviceId,
          sessionId,
          integrationId: fresh.integrationId,
          serviceRevision: fresh.revision,
          operation: 'request',
          connectionId: fresh.connectionId,
          method,
          params,
        }, { timeoutMs, signal })
      }
      throw err
    }
  }

  async function callTool(name, args = {}, { timeoutMs = 60_000, signal = null } = {}) {
    const raw = await invokeMcpMethod('tools/call', { name, arguments: args ?? {} }, { timeoutMs, signal })
    return parseMcpToolCallResult(raw)
  }

  async function readResource(uri, { timeoutMs = 15_000, signal = null } = {}) {
    return invokeMcpMethod('resources/read', { uri }, { timeoutMs, signal })
  }

  async function close() {
    if (liveConnection && ws && authenticated) {
      const live = liveConnection
      liveConnection = null
      try {
        await mcpExchange({
          mcpVersion: 2,
          supplyId: live.supplyId,
          serviceId: live.serviceId,
          sessionId,
          integrationId: live.integrationId,
          serviceRevision: live.revision,
          operation: 'disconnect',
          connectionId: live.connectionId,
        }, { timeoutMs: 3000 })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 断开 DSTN MCP 会话异常（已忽略）: ${err?.message ?? err}`)
      }
    }
    resetSocketState('DSTN 客户端已停止')
  }

  function status() {
    return {
      connected: Boolean(ws && authenticated),
      endpointId,
      features: [...features],
      mcpServicesSupported: features.includes(DSTN_MCP_SERVICES_FEATURE),
      liveSupplyId: liveConnection?.supplyId ?? null,
      liveServiceId: liveConnection?.serviceId ?? null,
      liveToolCount: liveConnection?.tools?.length ?? 0,
    }
  }

  return {
    kind: 'dstn_mcp',
    sendEmailCode,
    verifyEmailCode,
    redeemPairCode,
    listDirectory,
    getServiceDetail,
    listTools,
    callTool,
    readResource,
    status,
    close,
  }
}

/**
 * 本机标准 MCP Streamable HTTP (`2025-03-26`) 网关请求处理器。
 * 供 `workbench-endpoint.js` 在 `/audio/mcp` 挂载，将任何本机 HTTP MCP 客户端的 JSON-RPC 请求
 * 透明转发至当前配置的远端 H20 MCP（DSTN 共享网络或远端 Streamable HTTP）。
 */
export async function handleLocalMcpHttpRequest({
  method = 'POST',
  headers = {},
  bodyText = '',
  listTools,
  callTool,
  readResource,
  logger = console,
} = {}) {
  const upper = String(method || 'POST').toUpperCase()
  if (upper === 'GET') {
    return { status: 405, headers: { Allow: 'POST, DELETE' }, body: '' }
  }
  if (upper === 'DELETE') {
    return { status: 200, headers: {}, body: '' }
  }
  if (upper !== 'POST') {
    return { status: 405, headers: { Allow: 'POST, DELETE' }, body: '' }
  }

  let payload
  try {
    payload = bodyText ? JSON.parse(bodyText) : null
  } catch (err) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } }),
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } }),
    }
  }

  const rpcMethod = String(payload.method ?? '')
  const params = payload.params && typeof payload.params === 'object' ? payload.params : {}
  const hasId = 'id' in payload && payload.id !== undefined && payload.id !== null
  const reqId = payload.id
  const sid = getHeader(headers, 'mcp-session-id').trim() || `local-mcp-${randomUUID().slice(0, 12)}`

  if (!hasId || rpcMethod.startsWith('notifications/')) {
    return { status: 202, headers: { 'Mcp-Session-Id': sid }, body: '' }
  }

  const ok = (result) => ({
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: reqId, result }),
  })
  const errResp = (code, message) => ({
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { code, message } }),
  })

  try {
    if (rpcMethod === 'initialize') {
      const clientProto = String(params.protocolVersion || MCP_PROTOCOL_VERSION)
      const proto = ['2025-03-26', '2024-11-05', '2025-06-18'].includes(clientProto) ? clientProto : MCP_PROTOCOL_VERSION
      return ok({
        protocolVersion: proto,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: 'dsh-assistant-ear-mcp-gateway', version: '2.0.0' },
      })
    }
    if (rpcMethod === 'ping') return ok({})
    if (rpcMethod === 'prompts/list') return ok({ prompts: [] })
    if (rpcMethod === 'resources/templates/list') return ok({ resourceTemplates: [] })
    if (rpcMethod === 'resources/list') {
      return ok({
        resources: [
          { uri: 'ear://health', name: 'H20 Ear ASR Health', mimeType: 'application/json' },
          { uri: 'ear://models', name: 'H20 Deployed Models Catalog', mimeType: 'application/json' },
        ],
      })
    }
    if (rpcMethod === 'tools/list') {
      const tools = await listTools()
      return ok({ tools: Array.isArray(tools) ? tools : [] })
    }
    if (rpcMethod === 'resources/read') {
      const uri = String(params.uri ?? '').trim()
      if (!uri) return errResp(-32602, 'uri is required')
      const res = await readResource(uri)
      return ok(res)
    }
    if (rpcMethod === 'tools/call') {
      const name = String(params.name ?? '').trim()
      if (!name) return errResp(-32602, 'tool name is required')
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      try {
        const result = await callTool(name, args)
        return ok({
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        })
      } catch (toolErr) {
        logger?.warn?.(`dsh-assistant: 本机 MCP HTTP 网关调用工具 ${name} 失败: ${toolErr?.message ?? toolErr}`)
        return ok({
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(toolErr?.message ?? toolErr) }) }],
          isError: true,
        })
      }
    }
    return errResp(-32601, `Method not found: ${rpcMethod}`)
  } catch (err) {
    logger?.warn?.(`dsh-assistant: 本机 MCP HTTP 网关处理 ${rpcMethod} 异常: ${err?.message ?? err}`)
    return errResp(-32000, String(err?.message ?? err))
  }
}

const KNOWN_EAR_MCP_TOOLS = [
  'ear_health',
  'ear_models',
  'ear_fast_transcribe',
  'ear_stream_open',
  'ear_stream_push',
  'ear_stream_flush',
  'ear_stream_close',
  'ear_upload_begin',
  'ear_upload_chunk',
  'ear_refine_submit',
  'ear_refine_poll',
  'ear_voiceprint_embed',
  'ear_slow_asr',
  'ear_refine_text',
  'ear_enhance_audio',
  'ear_diarize',
  'ear_align',
]

function normalizeServiceHint(serviceId) {
  return String(serviceId ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function matchEarToolDefinition(definitions, targetToolName, serviceId = DEFAULT_DSTN_SERVICE_ID) {
  const list = Array.isArray(definitions) ? definitions : []
  const want = String(targetToolName ?? '').trim()
  if (!want) return null
  const wantLower = want.toLowerCase()
  const wantSlug = wantLower.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'tool'
  const wantHash = createHash('sha256').update(want).digest('hex').slice(0, 8)
  const hint = normalizeServiceHint(serviceId)
  const candidates = []
  for (const def of list) {
    const rawName = String(def?.name ?? '').trim()
    if (!rawName) continue
    if (rawName === want) {
      candidates.push({ def, score: 100 })
      continue
    }
    const lower = rawName.toLowerCase()
    const desc = String(def?.description ?? '')
    const legacyPenalty = desc.includes('旧名') ? -5 : 0

    // 1. 精确匹配 dsh-plugin-deepshare 注册格式：mcp__mesh_<ns>__<slug>_<sha256(tool).slice(0, 8)>
    if (lower.startsWith('mcp__mesh_') && lower.includes('__') && lower.endsWith(`_${wantHash}`)) {
      const afterNs = lower.slice(lower.indexOf('__') + 2)
      const secondSep = afterNs.indexOf('__')
      const toolPart = secondSep >= 0 ? afterNs.slice(secondSep + 2) : afterNs
      const slugPart = toolPart.slice(0, -(wantHash.length + 1))
      if (slugPart === wantSlug) {
        candidates.push({ def, score: 98 + legacyPenalty })
        continue
      }
      if (slugPart.length >= 6 && wantSlug.startsWith(slugPart)) {
        candidates.push({ def, score: 94 + legacyPenalty })
        continue
      }
    }

    // 2. 兼容其他 MCP 前缀/命名空间格式（例如 h20-ear-asr__ear_health / mcp_ear_health）
    const strippedHash = lower.replace(/_[a-f0-9]{6,12}$/u, '')
    const isSuffix = (
      lower.endsWith(`__${wantLower}`)
      || lower.endsWith(`_${wantLower}`)
      || lower.endsWith(`:${wantLower}`)
      || lower.endsWith(`/${wantLower}`)
      || lower.endsWith(`.${wantLower}`)
      || strippedHash.endsWith(`__${wantSlug}`)
      || strippedHash.endsWith(`_${wantSlug}`)
    )
    if (!isSuffix) continue
    const norm = lower.replace(/[^a-z0-9]+/g, '')
    const hintBoost = hint && norm.includes(hint) ? 30 : 0
    const earBoost = norm.includes('ear') ? 10 : 0
    candidates.push({ def, score: 50 + hintBoost + earBoost + legacyPenalty })
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0].def
}

function unwrapHostToolOutput(raw) {
  if (raw == null) return {}
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return { text: raw } }
  }
  if (typeof raw !== 'object') return { value: raw }

  // DSH ToolBatchResult: { results: [ToolCallResult] }
  if (Array.isArray(raw.results) && raw.results.length > 0) {
    return unwrapHostToolOutput(raw.results[0])
  }
  // DSH ToolCallResult 包装层: { call, result: ToolExecutionResult }
  if (raw.result && typeof raw.result === 'object' && ('isError' in raw.result || 'value' in raw.result || 'content' in raw.result || raw.call || raw.callId)) {
    return unwrapHostToolOutput(raw.result)
  }
  if (raw.isError === true) {
    const errText = String(
      raw.error?.message
      ?? (Array.isArray(raw.content)
        ? raw.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
        : '')
      ?? raw.text
      ?? 'DSH 托管 MCP 工具调用失败',
    ).trim()
    const err = new Error(errText || 'DSH 托管 MCP 工具调用失败')
    err.code = 'REMOTE_ASR_MCP_TOOL_ERROR'
    throw err
  }
  if (raw.structuredContent && typeof raw.structuredContent === 'object') {
    return raw.structuredContent
  }
  if (raw.value && typeof raw.value === 'object') {
    return unwrapHostToolOutput(raw.value)
  }
  if (Array.isArray(raw.content)) {
    for (const block of raw.content) {
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        try { return JSON.parse(block.text) } catch { return { text: block.text } }
      }
    }
  }
  if (typeof raw.text === 'string' && raw.text.trim()) {
    try { return JSON.parse(raw.text) } catch { return { text: raw.text } }
  }
  return raw
}

const DEEPSHARE_TARGET_CACHE_TTL_MS = 30_000
const DEEPSHARE_STATUS_POLL_TTL_MS = 5_000
const DEEPSHARE_HEADLESS_CLIENT_ID = 'dsh-assistant'
const DEEPSHARE_STALE_INTEGRATION_RE = /找不到.*接入|未找到.*接入|接入.*不存在|接入.*无效|integration.*not found|unknown integration|不属于|配置已更新|重新连接|供给方.*没有在线连接|供给方.*离线|supplier.*offline|not\s+online/iu

function normalizeDeepshareServiceItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const serviceId = String(raw.serviceId ?? raw.id ?? '').trim()
  const supplyId = String(raw.supplyId ?? '').trim()
  const rawIntegrationId = raw.integrationId
    ?? (raw.serviceId && raw.id && String(raw.id).trim() !== String(raw.serviceId).trim() ? raw.id : '')
  const integrationId = String(rawIntegrationId ?? '').trim()
  if (!serviceId && !integrationId) return null
  return {
    serviceId,
    id: serviceId,
    supplyId,
    integrationId,
    name: String(raw.name ?? raw.serviceName ?? serviceId).trim() || serviceId,
    supplierName: String(raw.supplierName ?? '').trim(),
    online: raw.online !== false && raw.unavailable !== true,
    unavailable: raw.unavailable === true,
    configured: Boolean(integrationId) || raw.configured === true,
    defaultEnabled: raw.defaultEnabled === true,
    tools: Array.isArray(raw.tools) ? raw.tools : [],
    error: typeof raw.error === 'string' ? raw.error : '',
  }
}

function pickBestDeepshareCandidate(candidates) {
  if (!candidates.length) return null
  const sorted = [...candidates].sort((a, b) => {
    const aScore = (a.online && !a.unavailable ? 2 : 0) + (a.integrationId ? 1 : 0)
    const bScore = (b.online && !b.unavailable ? 2 : 0) + (b.integrationId ? 1 : 0)
    return bScore - aScore
  })
  return sorted[0] ?? null
}

function matchDeepshareService(rawList, {
  integrationId = '',
  supplyId = '',
  serviceId = DEFAULT_DSTN_SERVICE_ID,
} = {}) {
  const list = (Array.isArray(rawList) ? rawList : [])
    .map(normalizeDeepshareServiceItem)
    .filter(Boolean)
  const wantIntegrationId = String(integrationId ?? '').trim()
  const wantSupplyId = String(supplyId ?? '').trim()
  const wantServiceId = String(serviceId ?? DEFAULT_DSTN_SERVICE_ID).trim() || DEFAULT_DSTN_SERVICE_ID

  const isOnlineCandidate = (s) => Boolean(s && s.online && !s.unavailable)
  const matchIn = (pool) => {
    if (!pool.length) return null
    const onlinePool = pool.filter(isOnlineCandidate)
    if (wantIntegrationId) {
      const exactInt = pool.find((s) => s.integrationId === wantIntegrationId)
      if (exactInt) {
        if (isOnlineCandidate(exactInt)) return exactInt
        if (wantServiceId) {
          const onlineSameService = pickBestDeepshareCandidate(onlinePool.filter((s) => s.serviceId === wantServiceId))
          if (onlineSameService) return onlineSameService
        }
        return exactInt
      }
    }
    if (wantSupplyId && wantServiceId) {
      const exactPair = pickBestDeepshareCandidate(pool.filter((s) => s.supplyId === wantSupplyId && s.serviceId === wantServiceId))
      if (exactPair) {
        if (isOnlineCandidate(exactPair)) return exactPair
        const onlineSameService = pickBestDeepshareCandidate(onlinePool.filter((s) => s.serviceId === wantServiceId))
        if (onlineSameService) return onlineSameService
        return exactPair
      }
    }
    if (wantServiceId) {
      const byService = pickBestDeepshareCandidate(pool.filter((s) => s.serviceId === wantServiceId))
      if (byService) return byService
    }
    if (wantSupplyId) {
      const bySupply = pickBestDeepshareCandidate(pool.filter((s) => s.supplyId === wantSupplyId && (s.serviceId === DEFAULT_DSTN_SERVICE_ID || /ear[-_]?asr/i.test(s.serviceId))))
      if (bySupply) return bySupply
    }
    if (wantServiceId === DEFAULT_DSTN_SERVICE_ID) {
      const heuristic = pickBestDeepshareCandidate(pool.filter((s) => /ear[-_]?asr/i.test(s.serviceId) || /h20.*语音|ear[-_]?asr/i.test(s.name)))
      if (heuristic) return heuristic
    }
    return null
  }

  const configuredPool = list.filter((s) => Boolean(s.integrationId))
  const configured = matchIn(configuredPool)
  const unconfigured = configured ? null : matchIn(list.filter((s) => !s.integrationId))
  return { configured, unconfigured, total: list.length }
}

/**
 * 复用 DSH 宿主已登录 DSTN 会话的零重新登录 MCP 传输。
 *
 * 通道优先级：
 *  1. 首选 `ctx.get('deepshareMcp')`（`plugin-deepshare` 暴露的内部无头直调服务，version 1）：
 *     按 `(dstnIntegrationId / dstnSupplyId / dstnServiceId)` 静默解析已接入的 integration 并直调
 *     `listTools` / `callTool` / `readResource`，完全不依赖聊天面板 `defaultEnabled` 全局开关或活跃聊天会话。
 *  2. 兼容降级：若宿主尚未升级 `plugin-deepshare`（无 `deepshareMcp` 服务），平滑回退到旧 `ctx.tools`
 *     + `ctx.sessionController.resolveAgent` 扫描，并在不可用时明确提示升级 DeepShare 或切换传输方式。
 */
export function createDshHostMcpTransport({
  ctx = null,
  store = null,
  getConfig = () => ({}),
  logger = console,
} = {}) {
  let lastMatchedSessionId = null
  let lastMatchedTools = []
  let cachedDeepshareTarget = null
  let lastResolvedIntegration = null
  let lastChannel = null
  let lastAsyncStatus = null
  let lastAsyncStatusAt = 0
  let asyncStatusPending = false
  let lastAsyncStatusSvc = null

  const getService = (name) => {
    if (!ctx) return undefined
    try {
      return readService(ctx, name)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取宿主服务 ${name} 跳过: ${err?.message ?? err}`)
      return undefined
    }
  }

  function listToolDefinitions(toolsSvc, agent) {
    if (!toolsSvc) return []
    if (typeof toolsSvc.getAll === 'function') return toolsSvc.getAll(agent) ?? []
    if (typeof toolsSvc.definitions === 'function') return toolsSvc.definitions(agent) ?? []
    return []
  }

  function supportsToolListing(toolsSvc) {
    return Boolean(toolsSvc && (typeof toolsSvc.getAll === 'function' || typeof toolsSvc.definitions === 'function'))
  }

  function getDeepshareMcp() {
    const svc = getService('deepshareMcp')
    if (!svc || typeof svc !== 'object') return null
    if (typeof svc.callTool !== 'function') return null
    return svc
  }

  function evaluateDeepshareStatusSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return { ready: true, statusSnapshot: null }
    if (snap.ready === false || snap.available === false || snap.signedIn === false || snap.loggedIn === false) {
      return { ready: false, statusSnapshot: snap }
    }
    const syncList = Array.isArray(snap.integrations)
      ? snap.integrations
      : (Array.isArray(snap.services) ? snap.services : null)
    if (syncList) {
      const cfg = getConfig?.() ?? {}
      const matched = matchDeepshareService(syncList, {
        integrationId: cfg.dstnIntegrationId,
        supplyId: cfg.dstnSupplyId,
        serviceId: cfg.dstnServiceId || DEFAULT_DSTN_SERVICE_ID,
      })
      return {
        ready: Boolean(matched.configured || lastResolvedIntegration),
        statusSnapshot: snap,
      }
    }
    return { ready: true, statusSnapshot: snap }
  }

  function inspectDeepshareMcpSync(dsMcp) {
    if (!dsMcp) return { available: false, ready: false, statusSnapshot: null }
    if (lastAsyncStatusSvc && lastAsyncStatusSvc !== dsMcp) {
      lastAsyncStatus = null
      lastAsyncStatusAt = 0
      asyncStatusPending = false
      lastAsyncStatusSvc = dsMcp
    }
    if (typeof dsMcp.status === 'function') {
      const nowMs = Date.now()
      const useCachedAsync = lastAsyncStatus && (nowMs - lastAsyncStatusAt) < DEEPSHARE_STATUS_POLL_TTL_MS
      if (useCachedAsync) {
        return { available: true, ...evaluateDeepshareStatusSnapshot(lastAsyncStatus) }
      }
      if (!asyncStatusPending) {
        try {
          const raw = dsMcp.status()
          if (raw && typeof raw === 'object' && typeof raw.then === 'function') {
            asyncStatusPending = true
            lastAsyncStatusSvc = dsMcp
            raw.then(
              (resolved) => {
                if (resolved && typeof resolved === 'object') {
                  lastAsyncStatus = resolved
                  lastAsyncStatusAt = Date.now()
                }
              },
              (err) => {
                logger?.debug?.(`dsh-assistant: 异步读取 deepshareMcp.status() 跳过: ${err?.message ?? err}`)
              },
            ).finally(() => {
              asyncStatusPending = false
            })
            if (lastAsyncStatus) {
              return { available: true, ...evaluateDeepshareStatusSnapshot(lastAsyncStatus) }
            }
            return { available: true, ready: true, statusSnapshot: null }
          }
          if (raw && typeof raw === 'object') {
            return { available: true, ...evaluateDeepshareStatusSnapshot(raw) }
          }
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 读取 deepshareMcp.status() 跳过: ${err?.message ?? err}`)
          return { available: true, ready: false, statusSnapshot: null }
        }
      } else if (lastAsyncStatus) {
        return { available: true, ...evaluateDeepshareStatusSnapshot(lastAsyncStatus) }
      }
    }
    return { available: true, ready: true, statusSnapshot: null }
  }

  async function resolveDeepshareTarget(dsMcp, { force = false, timeoutMs = 15_000, signal = null } = {}) {
    const cfg = getConfig?.() ?? {}
    const wantIntegrationId = String(cfg.dstnIntegrationId ?? '').trim()
    const wantSupplyId = String(cfg.dstnSupplyId ?? '').trim()
    const wantServiceId = String(cfg.dstnServiceId ?? DEFAULT_DSTN_SERVICE_ID).trim() || DEFAULT_DSTN_SERVICE_ID
    const cacheKey = JSON.stringify([wantIntegrationId, wantSupplyId, wantServiceId])
    const nowMs = Date.now()

    if (!force && cachedDeepshareTarget && cachedDeepshareTarget.key === cacheKey && (nowMs - cachedDeepshareTarget.resolvedAt) < DEEPSHARE_TARGET_CACHE_TTL_MS) {
      return { target: cachedDeepshareTarget.target, fresh: false }
    }

    // 若配置已完整提供 integrationId + supplyId，热路径（流式帧/分片上传）直接复用，避免每次 tool 调用都拉目录
    if (!force && wantIntegrationId && wantSupplyId) {
      const directTarget = {
        integrationId: wantIntegrationId,
        supplyId: wantSupplyId,
        serviceId: wantServiceId,
        name: wantServiceId,
        online: true,
        defaultEnabled: false,
        tools: [],
      }
      cachedDeepshareTarget = { key: cacheKey, target: directTarget, resolvedAt: nowMs }
      lastResolvedIntegration = directTarget
      return { target: directTarget, fresh: false }
    }

    if (typeof dsMcp.listServices === 'function') {
      const listSignal = combineSignals(timeoutMs, signal)
      const listPromise = dsMcp.listServices(force ? { force: true } : {})
      const listed = listSignal
        ? await new Promise((resolve, reject) => {
          if (listSignal.aborted) {
            reject(listSignal.reason ?? new Error('读取 DSTN MCP 服务列表已超时或取消'))
            return
          }
          const onAbort = () => reject(listSignal.reason ?? new Error('读取 DSTN MCP 服务列表已超时或取消'))
          listSignal.addEventListener('abort', onAbort, { once: true })
          Promise.resolve(listPromise).then(
            (val) => {
              listSignal.removeEventListener('abort', onAbort)
              resolve(val)
            },
            (err) => {
              listSignal.removeEventListener('abort', onAbort)
              reject(err)
            },
          )
        })
        : await listPromise
      const rawServices = Array.isArray(listed) ? listed : (Array.isArray(listed?.services) ? listed.services : [])
      const { configured, unconfigured } = matchDeepshareService(rawServices, {
        integrationId: wantIntegrationId,
        supplyId: wantSupplyId,
        serviceId: wantServiceId,
      })
      if (configured) {
        cachedDeepshareTarget = { key: cacheKey, target: configured, resolvedAt: nowMs }
        lastResolvedIntegration = configured
        return { target: configured, fresh: true }
      }
      if (unconfigured) {
        const err = new Error(`DSH 宿主已发现 H20 服务「${unconfigured.name}」但尚未建立接入：请在小助理「听觉设置」中点击「一键接入」（后台专用通道，无需开启聊天全局开关）`)
        err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
        throw err
      }
      const err = new Error(`DSH 宿主尚未接入 H20 MCP 服务 (${wantServiceId})：请在小助理「听觉设置」中点击「一键接入」或粘贴 H20 私有配对码（无需开启聊天全局开关）`)
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }

    // 极简服务实现未暴露 listServices 时，直接使用配置提示直调
    if (wantIntegrationId || wantSupplyId || wantServiceId) {
      const fallbackTarget = {
        integrationId: wantIntegrationId,
        supplyId: wantSupplyId,
        serviceId: wantServiceId,
        name: wantServiceId,
        online: true,
        defaultEnabled: false,
        tools: [],
      }
      cachedDeepshareTarget = { key: cacheKey, target: fallbackTarget, resolvedAt: nowMs }
      lastResolvedIntegration = fallbackTarget
      return { target: fallbackTarget, fresh: true }
    }
    const err = new Error(`DSH 宿主尚未接入 H20 MCP 服务 (${wantServiceId})：请先在设置中建立 H20 接入`)
    err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
    throw err
  }

  async function withDeepshareTargetRetry(dsMcp, { force = false, timeoutMs = 15_000, signal = null } = {}, invoke) {
    let { target, fresh } = await resolveDeepshareTarget(dsMcp, { force, timeoutMs, signal })
    try {
      return await invoke(target)
    } catch (err) {
      if (err?.code === 'REMOTE_ASR_MCP_TOOL_ERROR' || err?.name === 'AbortError' || signal?.aborted) {
        throw err
      }
      const msg = String(err?.message ?? err)
      if (!DEEPSHARE_STALE_INTEGRATION_RE.test(msg)) {
        throw err
      }
      cachedDeepshareTarget = null
      if (fresh || typeof dsMcp.listServices !== 'function') {
        throw err
      }
      logger?.debug?.(`dsh-assistant: deepshareMcp 缓存接入失效，重新解析 integration: ${msg}`)
      const refreshed = await resolveDeepshareTarget(dsMcp, { force: true, timeoutMs: Math.min(timeoutMs, 15_000), signal })
      if (
        refreshed.target.integrationId === target.integrationId
        && refreshed.target.supplyId === target.supplyId
        && refreshed.target.serviceId === target.serviceId
      ) {
        throw err
      }
      return invoke(refreshed.target)
    }
  }

  function collectLiveAgents() {
    const out = []
    const seen = new Set()
    const pushAgent = (ag) => {
      if (!ag || typeof ag !== 'object') return
      const key = String(ag.id ?? ag.sessionId ?? '')
      if (key && seen.has(key)) return
      if (key) seen.add(key)
      out.push(ag)
    }
    const agentsSvc = getService('agents')
    if (agentsSvc) {
      if (typeof agentsSvc.list === 'function') {
        for (const ag of agentsSvc.list() ?? []) pushAgent(ag)
      } else if (typeof agentsSvc.values === 'function') {
        for (const ag of agentsSvc.values() ?? []) pushAgent(ag)
      }
    }
    return out
  }

  async function resolveCandidateScopes({ ensureAgent = true } = {}) {
    const toolsSvc = getService('tools')
    if (!supportsToolListing(toolsSvc)) {
      return []
    }
    const scopes = []
    const seenIds = new Set()
    const addAgentScope = (agent) => {
      if (!agent || typeof agent !== 'object') return
      const sid = String(agent.id ?? agent.sessionId ?? '')
      if (sid && seenIds.has(sid)) return
      if (sid) seenIds.add(sid)
      const scopedTools = readService(agent.ctx, 'tools') ?? toolsSvc
      scopes.push({ agent, sessionId: sid || null, toolsSvc: scopedTools })
    }

    // 1. 优先复用小助理绑定专属会话（含其余多对话）的 live agent，其次已活跃的任意宿主 agent
    const boundSid = String(store?.binding?.()?.sessionId ?? '').trim()
    const assistantSids = [
      ...(boundSid ? [boundSid] : []),
      ...(store?.listAssistantSessions?.() ?? [])
        .map((item) => String(item?.sessionId ?? '').trim())
        .filter((id) => id && id !== boundSid),
    ]
    const liveAgents = collectLiveAgents()
    for (const sid of assistantSids) {
      const boundLive = liveAgents.find((a) => String(a.id ?? '') === sid)
      if (boundLive) addAgentScope(boundLive)
    }
    for (const ag of liveAgents) addAgentScope(ag)

    // 2. 若需要且尚未有匹配的 live agent，通过官方 sessionController.resolveAgent 恢复绑定会话
    if (ensureAgent && boundSid && !seenIds.has(boundSid)) {
      const ctrl = getService('sessionController')
      if (typeof ctrl?.resolveAgent === 'function') {
        try {
          const resolved = await ctrl.resolveAgent(boundSid)
          const ag = resolved?.agent ?? (resolved?.id ? resolved : null)
          if (ag) addAgentScope(ag)
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 解析绑定会话 agent 失败（跳过）: ${err?.message ?? err}`)
        }
      }
    }

    // 3. 最后检查全局作用域（兼容通过 mcpManager 直接挂载的全局 MCP 工具）
    scopes.push({ agent: undefined, sessionId: null, toolsSvc })
    return scopes
  }

  async function findEarTool(toolName, { ensureAgent = true } = {}) {
    const cfg = getConfig?.() ?? {}
    const serviceId = cfg.dstnServiceId || DEFAULT_DSTN_SERVICE_ID
    const scopes = await resolveCandidateScopes({ ensureAgent })
    for (const sc of scopes) {
      let defs = []
      try {
        defs = listToolDefinitions(sc.toolsSvc, sc.agent)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 读取作用域工具清单跳过: ${err?.message ?? err}`)
        continue
      }
      const matched = matchEarToolDefinition(defs, toolName, serviceId)
      if (matched) {
        lastMatchedSessionId = sc.sessionId
        return { ...sc, def: matched }
      }
    }
    return null
  }

  async function listTools({ force = false, timeoutMs = 15_000, signal = null } = {}) {
    const dsMcp = getDeepshareMcp()
    if (dsMcp) {
      return withDeepshareTargetRetry(dsMcp, { force, timeoutMs, signal }, async (target) => {
        const callSignal = combineSignals(timeoutMs, signal)
        let rawTools = []
        if (typeof dsMcp.listTools === 'function') {
          const res = await dsMcp.listTools({
            ...(target.integrationId ? { integrationId: target.integrationId } : {}),
            ...(target.supplyId ? { supplyId: target.supplyId } : {}),
            serviceId: target.serviceId,
            force: Boolean(force),
            ...(callSignal ? { signal: callSignal } : {}),
          })
          rawTools = Array.isArray(res) ? res : (Array.isArray(res?.tools) ? res.tools : [])
        } else if (Array.isArray(target.tools) && target.tools.length) {
          rawTools = target.tools
        }
        const normalized = rawTools
          .filter((t) => t && typeof t === 'object' && String(t.name ?? '').trim())
          .map((t) => ({
            name: String(t.name).trim(),
            description: String(t.description ?? ''),
            inputSchema: t.inputSchema ?? t.parameters ?? { type: 'object', properties: {} },
          }))
        lastChannel = 'deepshare_mcp'
        lastMatchedTools = normalized
        return normalized
      })
    }

    // 兼容旧版 plugin-deepshare（无 deepshareMcp）：降级扫描 ctx.tools
    const cfg = getConfig?.() ?? {}
    const serviceId = cfg.dstnServiceId || DEFAULT_DSTN_SERVICE_ID
    const scopes = await resolveCandidateScopes({ ensureAgent: true })
    const found = new Map()
    for (const sc of scopes) {
      let defs = []
      try {
        defs = listToolDefinitions(sc.toolsSvc, sc.agent)
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 枚举 DSH MCP 工具跳过: ${err?.message ?? err}`)
        continue
      }
      for (const canonical of KNOWN_EAR_MCP_TOOLS) {
        if (found.has(canonical)) continue
        const matched = matchEarToolDefinition(defs, canonical, serviceId)
        if (matched) {
          lastMatchedSessionId = sc.sessionId
          found.set(canonical, {
            name: canonical,
            registeredName: matched.name,
            description: matched.description ?? '',
            inputSchema: matched.parameters ?? matched.inputSchema ?? { type: 'object', properties: {} },
          })
        }
      }
      if (found.size > 0) break
    }
    if (found.size > 0) lastChannel = 'legacy_ctx_tools'
    lastMatchedTools = [...found.values()]
    return lastMatchedTools
  }

  async function callTool(name, args = {}, { timeoutMs = 60_000, signal = null } = {}) {
    const toolName = String(name ?? '').trim()
    const payloadArgs = args && typeof args === 'object' ? args : {}
    const dsMcp = getDeepshareMcp()
    if (dsMcp) {
      return withDeepshareTargetRetry(dsMcp, { timeoutMs: Math.min(timeoutMs, 15_000), signal }, async (target) => {
        const callSignal = combineSignals(timeoutMs, signal)
        const raw = await dsMcp.callTool({
          ...(target.integrationId ? { integrationId: target.integrationId } : {}),
          ...(target.supplyId ? { supplyId: target.supplyId } : {}),
          serviceId: target.serviceId,
          name: toolName,
          arguments: payloadArgs,
          clientId: DEEPSHARE_HEADLESS_CLIENT_ID,
          ...(callSignal ? { signal: callSignal } : {}),
        })
        lastChannel = 'deepshare_mcp'
        return parseMcpToolCallResult(raw)
      })
    }

    // 兼容旧版 plugin-deepshare（无 deepshareMcp）：降级扫描 ctx.tools
    let hit = await findEarTool(toolName, { ensureAgent: true })
    if (!hit) {
      // 等待极短时间以兼容 DeepShare 刚触发 prepare(agent) 异步挂载工具的瞬间
      await new Promise((r) => setTimeout(r, 250))
      hit = await findEarTool(toolName, { ensureAgent: true })
    }
    if (!hit) {
      const err = new Error(`当前宿主 DeepShare 插件尚未提供内部直调通道（deepshareMcp），且聊天会话未挂载 H20 MCP 工具 (${toolName})：请升级 DSH DeepShare 插件（推荐，免聊天全局开启），或在设置中切换为「标准 MCP HTTP / 直连隧道」`)
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    const callSignal = combineSignals(timeoutMs, signal) ?? new AbortController().signal
    const callId = `ear-mcp-${randomUUID().slice(0, 12)}`
    lastChannel = 'legacy_ctx_tools'

    if (typeof hit.toolsSvc?.execute === 'function') {
      const batch = await hit.toolsSvc.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: hit.def.name,
          arguments: JSON.stringify(payloadArgs),
        }],
        ...(hit.agent ? { agent: hit.agent } : {}),
        signal: callSignal,
      })
      return unwrapHostToolOutput(batch)
    }
    if (typeof hit.def?.execute === 'function') {
      const raw = await hit.def.execute(payloadArgs, {
        callId,
        name: hit.def.name,
        arguments: payloadArgs,
        ...(hit.agent ? { agent: hit.agent } : {}),
        signal: callSignal,
      })
      return unwrapHostToolOutput(raw)
    }
    throw new Error(`工具 ${hit.def.name} 缺少可执行入口`)
  }

  async function readResource(uri, { timeoutMs = 15_000, signal = null } = {}) {
    const cleanUri = String(uri ?? '').trim()
    if (!cleanUri) throw new Error('MCP 资源 URI 不能为空')
    const dsMcp = getDeepshareMcp()
    if (dsMcp && typeof dsMcp.readResource === 'function') {
      return withDeepshareTargetRetry(dsMcp, { timeoutMs, signal }, async (target) => {
        const callSignal = combineSignals(timeoutMs, signal)
        const res = await dsMcp.readResource({
          ...(target.integrationId ? { integrationId: target.integrationId } : {}),
          ...(target.supplyId ? { supplyId: target.supplyId } : {}),
          serviceId: target.serviceId,
          uri: cleanUri,
          clientId: DEEPSHARE_HEADLESS_CLIENT_ID,
          ...(callSignal ? { signal: callSignal } : {}),
        })
        lastChannel = 'deepshare_mcp'
        if (res && typeof res === 'object' && Array.isArray(res.contents)) {
          return res
        }
        return {
          contents: [{
            uri: cleanUri,
            mimeType: 'application/json',
            text: typeof res === 'string' ? res : JSON.stringify(res ?? {}),
          }],
        }
      })
    }
    if (cleanUri === 'ear://health') {
      const data = await callTool('ear_health', {}, { timeoutMs, signal })
      return { contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(data) }] }
    }
    if (cleanUri === 'ear://models') {
      const data = await callTool('ear_models', {}, { timeoutMs, signal })
      return { contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(data) }] }
    }
    throw new Error(`不支持的 MCP 资源 URI: ${cleanUri}`)
  }

  function hasHostToolsSync() {
    const dsMcp = getDeepshareMcp()
    if (dsMcp) {
      return inspectDeepshareMcpSync(dsMcp).ready
    }
    // 兼容旧版 plugin-deepshare（无 deepshareMcp）：降级扫描 ctx.tools
    const toolsSvc = getService('tools')
    if (!supportsToolListing(toolsSvc)) return false
    const cfg = getConfig?.() ?? {}
    const serviceId = cfg.dstnServiceId || DEFAULT_DSTN_SERVICE_ID
    for (const ag of collectLiveAgents()) {
      try {
        const defs = listToolDefinitions(readService(ag.ctx, 'tools') ?? toolsSvc, ag)
        if (matchEarToolDefinition(defs, 'ear_health', serviceId)) return true
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 检查 live agent 工具跳过: ${err?.message ?? err}`)
      }
    }
    try {
      const globalDefs = listToolDefinitions(toolsSvc)
      if (matchEarToolDefinition(globalDefs, 'ear_health', serviceId)) return true
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 检查全局工具跳过: ${err?.message ?? err}`)
    }
    return false
  }

  function status() {
    const dsMcp = getDeepshareMcp()
    const dsCheck = inspectDeepshareMcpSync(dsMcp)
    const legacyToolsAvailable = Boolean(getService('tools'))
    const hostAvailable = Boolean(dsMcp || legacyToolsAvailable)
    const mode = dsMcp ? 'deepshare_mcp' : (legacyToolsAvailable ? 'legacy_ctx_tools' : 'unavailable')
    return {
      hostAvailable,
      mode,
      channel: lastChannel || mode,
      deepshareMcpAvailable: Boolean(dsMcp),
      deepshareMcpVersion: dsMcp?.version ?? dsCheck.statusSnapshot?.version ?? null,
      deepshareMcpReady: dsCheck.ready,
      resolvedIntegrationId: lastResolvedIntegration?.integrationId || null,
      resolvedSupplyId: lastResolvedIntegration?.supplyId || null,
      resolvedServiceId: lastResolvedIntegration?.serviceId || null,
      matchedSessionId: lastMatchedSessionId,
      matchedToolCount: lastMatchedTools.length,
      toolsReady: hasHostToolsSync() || lastMatchedTools.length > 0,
    }
  }

  async function listDeepshareServices({ force = false, timeoutMs = 15_000, signal = null } = {}) {
    const dsMcp = getDeepshareMcp()
    if (!dsMcp || typeof dsMcp.listServices !== 'function') {
      const err = new Error('当前宿主尚未提供 DeepShare MCP 服务目录接口')
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    const listSignal = combineSignals(timeoutMs, signal)
    const listPromise = dsMcp.listServices(force ? { force: true } : {})
    const listed = listSignal
      ? await new Promise((resolve, reject) => {
        if (listSignal.aborted) {
          reject(listSignal.reason ?? new Error('读取宿主 DeepShare MCP 服务列表超时'))
          return
        }
        const onAbort = () => reject(listSignal.reason ?? new Error('读取宿主 DeepShare MCP 服务列表超时'))
        listSignal.addEventListener('abort', onAbort, { once: true })
        Promise.resolve(listPromise).then(
          (val) => { listSignal.removeEventListener('abort', onAbort); resolve(val) },
          (err) => { listSignal.removeEventListener('abort', onAbort); reject(err) },
        )
      })
      : await listPromise
    const services = Array.isArray(listed) ? listed : (Array.isArray(listed?.services) ? listed.services : [])
    return { ok: true, services }
  }

  async function connectDeepshareService({ supplyId, serviceId, values = {}, label } = {}) {
    const dsMcp = getDeepshareMcp()
    if (!dsMcp || typeof dsMcp.connectService !== 'function') {
      const err = new Error('当前宿主 DeepShare 插件不支持后台专用通道直连接入，请升级 DeepShare 插件')
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    const cleanSupplyId = String(supplyId ?? '').trim()
    const cleanServiceId = String(serviceId ?? '').trim() || DEFAULT_DSTN_SERVICE_ID
    if (!cleanSupplyId) {
      const err = new Error('缺少 H20 服务供给方标识 (supplyId)')
      err.code = 'REMOTE_ASR_INVALID_ARGS'
      throw err
    }
    const payload = {
      supplyId: cleanSupplyId,
      serviceId: cleanServiceId,
      values: values && typeof values === 'object' ? values : {},
      ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}),
    }
    let res
    try {
      res = await dsMcp.connectService(payload)
    } catch (rawErr) {
      const msg = String(rawErr?.message ?? rawErr ?? '')
      if (/not\s*found|404|未找到|不存在/iu.test(msg)) {
        const err = new Error(`当前 DeepShare 账号尚未配对私有服务「${cleanServiceId}」（目录未找到供给 ${cleanSupplyId}）：请先粘贴 H20 私有配对码（mcp_pair_...）并点击「匹配并接入」`)
        err.code = 'REMOTE_ASR_MCP_NOT_PAIRED'
        throw err
      }
      throw rawErr
    }
    cachedDeepshareTarget = null
    lastResolvedIntegration = null
    return {
      ok: true,
      integrationId: String(res?.integrationId ?? '').trim(),
      supplyId: String(res?.supplyId ?? cleanSupplyId).trim(),
      serviceId: String(res?.serviceId ?? cleanServiceId).trim(),
    }
  }

  async function pairDeepshareService(code) {
    const dsMcp = getDeepshareMcp()
    if (!dsMcp || typeof dsMcp.redeemPair !== 'function') {
      const err = new Error('当前宿主 DeepShare 插件不支持通过后端通道兑换配对码，请升级 DeepShare 插件')
      err.code = 'REMOTE_ASR_MCP_UNAVAILABLE'
      throw err
    }
    const cleanCode = String(code ?? '').trim()
    if (!cleanCode) {
      const err = new Error('请先粘贴 H20 私有配对码')
      err.code = 'REMOTE_ASR_INVALID_ARGS'
      throw err
    }
    const res = await dsMcp.redeemPair(cleanCode)
    cachedDeepshareTarget = null
    lastResolvedIntegration = null
    return {
      ok: true,
      ...(res && typeof res === 'object' ? res : {}),
    }
  }

  return {
    kind: 'dsh_host_mcp',
    listTools,
    callTool,
    readResource,
    listDeepshareServices,
    connectDeepshareService,
    pairDeepshareService,
    hasHostToolsSync,
    status,
    close: async () => {
      cachedDeepshareTarget = null
      lastResolvedIntegration = null
      lastChannel = null
      lastAsyncStatus = null
      lastAsyncStatusAt = 0
      lastAsyncStatusSvc = null
    },
  }
}
