/**
 * pet-endpoint —— 本地回环 HTTP 端点：设置面板与客户端插件能碰到的宿主口。
 *
 *   GET    <endpoint>                       读配置（含 helper 是否在跑、当前形象摘要、主角与并行名单）
 *   PATCH  <endpoint>                       改配置（只允许 WRITABLE_FIELDS）
 *   POST   <endpoint>/action                触发一次互动（原生动作）
 *   POST   <endpoint>/viewed                上报当前查看的会话（null = 离开），清理并抑制完成通知
 *   GET    <endpoint>/pending               客户端长轮询取宿主命令（如"打开这个会话"）
 *   POST   <endpoint>/preview               在宠物上试播指定形象的动画/状态/互动
 *   GET    <endpoint>/skins                 列出可用形象包与当前激活状态
 *   POST   <endpoint>/skins                 新建自定义形象包
 *   POST   <endpoint>/skins/clone           克隆内置或自定义形象包
 *   POST   <endpoint>/skins/import          从本地序列帧目录导入形象包
 *   GET    <endpoint>/skins/:id             读取单个形象包完整配置与动画列表
 *   PATCH  <endpoint>/skins/:id             更新自定义形象包元信息、动画参数与状态/互动绑定
 *   DELETE <endpoint>/skins/:id             删除自定义形象包（内置不可删）
 *   GET    <endpoint>/skins/:id/asset       安全预览形象包内的 WebP/PNG/JPG 图片帧
 *   POST   <endpoint>/skins/:id/clips       上传序列帧/静图素材（唯一放宽至 25MB body 上限）
 *   DELETE <endpoint>/skins/:id/clips/:cid  删除自定义形象包内的某段动画
 *
 * 路由注册成 prefix，所以上面这些路径都进这一个 handler。
 * 门禁：全部路由严格执行本机回环 + 同源校验，仅上传接口放宽 body 上限至 25MB。
 */

import { WRITABLE_FIELDS, fieldMetadata } from './pet-settings.js'
import {
  BUILTIN_SKIN_ID,
  MAX_UPLOAD_BYTES,
  SUPPORTED_IMAGE_EXTS,
  SkinError,
  VALID_ACTIONS,
  VALID_LOOP_MODES,
  VALID_RENDER_MODES,
  VALID_STATES,
  createSkinManager,
} from './pet-skins.js'

/** 设置面板读写的本机端点（client.js 里是同一份字面量）。 */
export const CONFIG_ENDPOINT = '/plugins/dsh-assistant/config'

/** 「用户看了某个会话」的上报路径。 */
export const VIEWED_ENDPOINT = `${CONFIG_ENDPOINT}/viewed`

/** 客户端同步星河启智跨设备运行任务状态的路径。 */
export const REMOTE_TASKS_ENDPOINT = `${CONFIG_ENDPOINT}/remote-tasks`

/** 客户端长轮询取命令的路径。 */
export const PENDING_ENDPOINT = `${CONFIG_ENDPOINT}/pending`

/** 形象包管理端点前缀。 */
export const SKINS_ENDPOINT = `${CONFIG_ENDPOINT}/skins`

/** 在宠物上试播动画的端点。 */
export const PREVIEW_ENDPOINT = `${CONFIG_ENDPOINT}/preview`

/** 仅上传序列帧接口允许的 body 字节上限（25 MB）。 */
export const UPLOAD_BODY_LIMIT = MAX_UPLOAD_BYTES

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

function queryParam(url, name) {
  try {
    return new URL(String(url ?? '/'), 'http://127.0.0.1').searchParams.get(name) ?? ''
  } catch {
    return ''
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

export async function readJsonBody(req, limit = 8192) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) {
      const error = new Error('request body is too large')
      error.status = 413
      throw error
    }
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

/** 本机回环 + 同源校验，所有端点共用。 */
export function guardLocalRequest(req, res, reject, respond = jsonResponse) {
  if (!isLoopback(req.socket?.remoteAddress)) {
    reject('remote address is not loopback')
    respond(res, 403, { error: 'local access only' })
    return false
  }
  const host = hostnameOf(req.headers?.host)
  if (!isAddressLikeHost(host)) {
    reject(`Host 不是本地地址（${host || '空'}）`)
    respond(res, 403, { error: 'host must be a local address' })
    return false
  }
  const origin = req.headers?.origin
  if (origin) {
    let url
    try { url = new URL(origin) } catch { url = undefined }
    if (!url || !isAddressLikeHost(url.hostname)) {
      reject(`Origin 不是本地地址（${origin}）`)
      respond(res, 403, { error: 'origin mismatch' })
      return false
    }
    const originPort = url.port
    const hostPort = portOf(req.headers?.host)
    if (originPort && hostPort && originPort !== hostPort) {
      reject(`Origin 端口与 Host 端口不一致（${originPort} vs ${hostPort}）`)
      respond(res, 403, { error: 'origin mismatch' })
      return false
    }
  }
  return true
}

function hostnameOf(hostHeader) {
  const text = String(hostHeader ?? '').trim().toLowerCase()
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end > 0 ? text.slice(1, end) : text
  }
  const colon = text.lastIndexOf(':')
  return colon > 0 ? text.slice(0, colon) : text
}

function portOf(hostHeader) {
  const match = /:(\d+)$/u.exec(String(hostHeader ?? '').trim())
  return match ? match[1] : ''
}

function isAddressLikeHost(host) {
  const name = String(host ?? '').toLowerCase()
  if (!name) return false
  if (name === 'localhost') return true
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(name)) return true
  return name.includes(':') && /^[0-9a-f:]+$/u.test(name)
}

function pathnameOf(req) {
  const raw = typeof req.url === 'string' && req.url !== '' ? req.url : CONFIG_ENDPOINT
  const cut = raw.search(/[?#]/u)
  return cut >= 0 ? raw.slice(0, cut) : raw
}

function safeDecodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new SkinError('invalid_path', 'URL 路径编码无效', 400)
  }
}

function activeSkinSummary(skinManager, settings) {
  const resolved = skinManager.resolveActiveSkin(settings.get())
  return {
    id: resolved.id,
    requestedId: resolved.requestedId,
    name: resolved.name,
    resolutionSource: resolved.resolutionSource,
    renderMode: resolved.effective?.renderMode ?? 'smooth',
    selfName: resolved.selfName ?? '',
    fellBack: Boolean(resolved.fellBack),
    diagnostics: resolved.diagnostics ?? [],
  }
}

function respondSkinError(req, res, error, rejects) {
  const status = error instanceof SkinError
    ? error.status
    : (Number.isInteger(error?.status) ? error.status : 400)
  const msg = messageOf(error)
  rejects?.reject(req, status, msg)
  jsonResponse(res, status, {
    error: msg,
    ...(error instanceof SkinError ? { code: error.code } : {}),
  })
}

/**
 * @param settings 配置作用域（createSettingsScope 的返回值）
 * @param petHandle () => 宠物句柄（可能是 undefined：helper 没起来）
 * @param logger 组合根传进来的日志器；4xx 一律留痕（403 尤其要留）
 * @param {{ skins?: ReturnType<typeof createSkinManager> }} [options] 测试注入点
 */
export function createConfigHandler(settings, petHandle, logger = console, options = {}) {
  const rejects = createRejectLogger(logger)
  let fallbackSkins
  const getSkinManager = () => {
    if (options.skins) return options.skins
    const fromPet = petHandle?.()?.skins
    if (fromPet) return fromPet
    fallbackSkins ??= createSkinManager({ logger })
    return fallbackSkins
  }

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

    if (req.method === 'POST' && path === REMOTE_TASKS_ENDPOINT) {
      await handleRemoteTasks(req, res, petHandle, rejects)
      return
    }

    if (req.method === 'GET' && path === PENDING_ENDPOINT) {
      await handlePending(req, res, petHandle, rejects)
      return
    }

    if (req.method === 'POST' && path === PREVIEW_ENDPOINT) {
      await handlePreview(req, res, petHandle, rejects)
      return
    }

    if (path === SKINS_ENDPOINT || path.startsWith(`${SKINS_ENDPOINT}/`)) {
      await handleSkinsRoute(req, res, path, settings, petHandle, getSkinManager(), rejects)
      return
    }

    if (req.method === 'GET') {
      const handle = petHandle?.()
      const skinManager = getSkinManager()
      jsonResponse(res, 200, {
        ...settings.get(),
        helperRunning: handle?.isRunning === true,
        focus: handle?.focus?.(),
        roster: handle?.roster?.() ?? [],
        fields: fieldMetadata(),
        storage: storageOf(settings),
        activeSkin: activeSkinSummary(skinManager, settings),
        remoteSync: handle?.remoteSyncStatus?.() ?? null,
        envOverride: Boolean(process.env.DSH_ASSISTANT_ASSET_ROOT),
      })
      return
    }

    if (req.method === 'PATCH') {
      try {
        const patch = await readJsonBody(req)
        const unknown = Object.keys(patch).filter((key) => !WRITABLE_FIELDS.includes(key))
        if (unknown.length > 0) throw new Error(`unknown settings: ${unknown.join(', ')}`)
        await settings.update(patch)
        const skinManager = getSkinManager()
        jsonResponse(res, 200, {
          ...settings.get(),
          fields: fieldMetadata(),
          storage: storageOf(settings),
          activeSkin: activeSkinSummary(skinManager, settings),
        })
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

async function handleSkinsRoute(req, res, path, settings, petHandle, skinManager, rejects) {
  const rest = path === SKINS_ENDPOINT ? '' : path.slice(SKINS_ENDPOINT.length + 1)
  const segments = rest ? rest.split('/').filter(Boolean) : []

  try {
    // GET /skins
    if (segments.length === 0 && req.method === 'GET') {
      jsonResponse(res, 200, {
        activeSkin: activeSkinSummary(skinManager, settings),
        skins: skinManager.listSkins(),
        skinsDir: skinManager.skinsDir,
        envOverride: Boolean(process.env.DSH_ASSISTANT_ASSET_ROOT),
        states: VALID_STATES,
        actions: VALID_ACTIONS,
        loopModes: VALID_LOOP_MODES,
        renderModes: VALID_RENDER_MODES,
        supportedExtensions: SUPPORTED_IMAGE_EXTS,
      })
      return
    }

    // POST /skins（新建形象）
    if (segments.length === 0 && req.method === 'POST') {
      const body = await readJsonBody(req)
      const detail = skinManager.createSkin(body)
      petHandle?.()?.reloadSkin?.({ sendSkin: false, forceReload: false })
      jsonResponse(res, 201, { skin: detail, skins: skinManager.listSkins() })
      return
    }

    // POST /skins/clone
    if (segments.length === 1 && segments[0] === 'clone' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const detail = skinManager.cloneSkin(body)
      petHandle?.()?.reloadSkin?.({ sendSkin: false, forceReload: false })
      jsonResponse(res, 201, { skin: detail, skins: skinManager.listSkins() })
      return
    }

    // POST /skins/import
    if (segments.length === 1 && segments[0] === 'import' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const detail = skinManager.importSkinDirectory(body)
      petHandle?.()?.reloadSkin?.({ sendSkin: false, forceReload: false })
      jsonResponse(res, 201, { skin: detail, skins: skinManager.listSkins() })
      return
    }

    // /skins/:id
    if (segments.length === 1) {
      const skinId = safeDecodeSegment(segments[0])
      if (req.method === 'GET') {
        const detail = skinManager.getSkinDetail(skinId)
        jsonResponse(res, 200, { skin: detail })
        return
      }
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req, 256 * 1024)
        const detail = skinManager.updateSkin(skinId, body)
        const current = activeSkinSummary(skinManager, settings)
        petHandle?.()?.reloadSkin?.({ sendSkin: current.id === skinId, forceReload: current.id === skinId })
        jsonResponse(res, 200, { skin: detail, skins: skinManager.listSkins(), activeSkin: current })
        return
      }
      if (req.method === 'DELETE') {
        const wasActive = settings.get().skin === skinId
        const result = skinManager.deleteSkin(skinId)
        if (wasActive) {
          await settings.update({ skin: BUILTIN_SKIN_ID })
        } else {
          petHandle?.()?.reloadSkin?.({ sendSkin: false, forceReload: false })
        }
        jsonResponse(res, 200, {
          ...result,
          skins: skinManager.listSkins(),
          activeSkin: activeSkinSummary(skinManager, settings),
        })
        return
      }
    }

    // GET /skins/:id/asset?file=<relPath>&source=<own|builtin>
    if (segments.length === 2 && segments[1] === 'asset' && req.method === 'GET') {
      const skinId = safeDecodeSegment(segments[0])
      const relPath = queryParam(req.url, 'file')
      const source = queryParam(req.url, 'source') === 'builtin' ? 'builtin' : 'own'
      const asset = skinManager.readAssetFile(skinId, relPath, { source })
      res.writeHead(200, {
        'content-type': asset.contentType,
        'cache-control': 'no-store, no-cache, must-revalidate',
        'content-length': asset.buffer.length,
      })
      res.end(asset.buffer)
      return
    }

    // POST /skins/:id/clips（唯一放宽至 25MB 的上传端点）
    if (segments.length === 2 && segments[1] === 'clips' && req.method === 'POST') {
      const skinId = safeDecodeSegment(segments[0])
      const body = await readJsonBody(req, UPLOAD_BODY_LIMIT)
      const uploaded = await skinManager.uploadClip(skinId, body)
      const current = activeSkinSummary(skinManager, settings)
      petHandle?.()?.reloadSkin?.({ sendSkin: current.id === skinId, forceReload: current.id === skinId })
      jsonResponse(res, 201, {
        clipId: uploaded.clipId,
        skin: uploaded.detail,
        skins: skinManager.listSkins(),
        activeSkin: current,
      })
      return
    }

    // DELETE /skins/:id/clips/:clipId
    if (segments.length === 3 && segments[1] === 'clips' && req.method === 'DELETE') {
      const skinId = safeDecodeSegment(segments[0])
      const clipId = safeDecodeSegment(segments[2])
      const detail = skinManager.deleteClip(skinId, clipId)
      const current = activeSkinSummary(skinManager, settings)
      petHandle?.()?.reloadSkin?.({ sendSkin: current.id === skinId, forceReload: current.id === skinId })
      jsonResponse(res, 200, {
        deletedClip: clipId,
        skin: detail,
        skins: skinManager.listSkins(),
        activeSkin: current,
      })
      return
    }

    rejects.reject(req, 405, '形象端点路径或方法不支持')
    jsonResponse(res, 405, { error: 'method not allowed' })
  } catch (error) {
    respondSkinError(req, res, error, rejects)
  }
}

async function handlePreview(req, res, petHandle, rejects) {
  try {
    const body = await readJsonBody(req)
    const handle = petHandle?.()
    if (!handle || typeof handle.preview !== 'function') {
      jsonResponse(res, 409, { delivered: false, reason: 'helper-not-running' })
      return
    }
    const result = handle.preview(body)
    jsonResponse(res, result?.delivered ? 200 : 409, result ?? { delivered: false })
  } catch (error) {
    respondSkinError(req, res, error, rejects)
  }
}

async function handleAction(req, res, petHandle, rejects) {
  try {
    const body = await readJsonBody(req)
    const action = String(body.action ?? '')
    const handle = petHandle?.()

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

async function handlePending(req, res, petHandle, rejects) {
  try {
    const handle = petHandle?.()
    const running = handle?.isRunning === true && typeof handle.nextCommand === 'function'
    const wait = intParam(req.url, 'wait', PENDING_WAIT_MS)
    const command = running ? await handle.nextCommand(wait) : undefined
    jsonResponse(res, 200, { commands: command ? [command] : [] })
  } catch (error) {
    rejects?.reject(req, '200/长轮询异常', messageOf(error))
    jsonResponse(res, 200, { commands: [], error: messageOf(error) })
  }
}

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

async function handleRemoteTasks(req, res, petHandle, rejects) {
  try {
    const body = await readJsonBody(req, 64 * 1024)
    const tasks = Array.isArray(body?.tasks) ? body.tasks : []
    const meta = body?.meta && typeof body.meta === 'object' ? body.meta : null
    const count = petHandle?.()?.syncRemoteTasks?.(tasks, meta) ?? 0
    jsonResponse(res, 200, { count })
  } catch (error) {
    rejects?.reject(req, 400, messageOf(error))
    jsonResponse(res, 400, { error: messageOf(error) })
  }
}
