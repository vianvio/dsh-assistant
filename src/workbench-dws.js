/**
 * workbench-dws —— 钉钉「AI 听记」只读适配层。
 *
 * 边界（都写进代码里，不靠调用方自觉）：
 *
 *  1. **只跑允许的命令**。所有参数由本模块的 builder 生成，再按命令白名单 + 旗标白名单
 *     校验后才交给 `execFile(binary, args)` —— 没有 shell 字符串拼接，没有 `sh -c`，
 *     值里出现 `--` 前缀或换行直接拒绝。`minutes update/+upload/+share` 这类写命令
 *     不存在于此表，想调也没有入口。
 *  2. **分页与完整性分开**。命令可能被 `--page-limit` 安全上限截断：截断就是
 *     `complete:false` + 续页 token，调用方必须先明白"这不是全集"再决定怎么办。
 *     逐字稿支持 shortcut（`+transcript`，自带 complete/pages/next_token）与
 *     原子命令（`get transcription --cursor`）两条路，后者用来续页。
 *  3. **认证/权限错误可见**。DWS 把失败包在 `{ok:false,outcome:'failure',error:{type,
 *     exit_code,message}}` 里，退出码也可能是 0 —— 只看 exit code 会把失败当成功。
 *     这里两者都看，并归一成 `dws_not_authenticated` / `dws_forbidden` / … 的 code。
 *  4. **签名媒体链接不落日志**。任何错误消息、日志都过 `redactSecrets()`；URL 只以
 *     `origin + path` 的形态出现。
 *  5. **音频归档必须先验格式再落盘**。预签名过期时 OSS 会回 `200 + XML 错误体`，
 *     直接存会得到一份"看起来下载成功"的垃圾。这里先嗅探魔数（MP3/ID3、Ogg/Opus、
 *     MP4/M4A、WAV、WebM、AAC），再原子替换 `.part`。
 *  6. **音频可以缺失**。无痕模式 / 临存过期 / 无读权限时服务端就是不返回地址，
 *     那是终态，记成 `unavailable` 而不是失败重试。
 *
 * 尚未核实的部分（不写死，见下）：原子命令 `get transcription` 的 JSON 外壳没有在
 * 本机联网验证过（只核对了 `--help` 与 `+transcript` 的 data/meta.pagination 契约）。
 * 解析器因此按"已知形态依次尝试，认不出来就报 `dws_invalid_output`"处理 ——
 * 宁可显式失败，也不把认不出的结构当成空列表继续推进水位。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 执行器默认超时：目录/逐字稿可能慢，但必须有上限。 */
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024
const DEFAULT_MAX_MEDIA_BYTES = 2 * 1024 * 1024 * 1024

// ---------------------------------------------------------------- 错误

/**
 * DWS 适配层错误。`code` 是稳定分类，界面与调度只认它，不解析消息文本。
 */
export class DwsError extends Error {
  /**
   * @param {string} code 稳定错误码
   * @param {string} message 已脱敏的人类可读消息
   * @param {{retryable?: boolean, status?: number, cause?: unknown, command?: string, detail?: object}} [details]
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'DwsError'
    this.code = code
    this.retryable = Boolean(details.retryable)
    this.status = details.status
    this.command = details.command
    this.detail = details.detail
    if (details.cause !== undefined) this.cause = details.cause
  }
}

export function isDwsError(value) {
  return value instanceof DwsError
}

// ---------------------------------------------------------------- 命令白名单

/**
 * 允许的命令路径 → 允许的旗标。新增命令必须同时在这里登记，
 * 否则 `runJson()` 在起进程之前就拒绝。
 */
const COMMAND_FLAGS = new Map([
  ['auth status', new Set(['timeout', 'readonly'])],
  ['minutes +list-all', new Set(['query', 'limit', 'page-limit', 'cursor', 'page-all'])],
  // 按范围分列的目录命令（无时间/关键词时用；对账必须尊重 mine/shared，不能拉 all）
  ['minutes +list-mine', new Set(['query', 'limit', 'page-limit', 'cursor', 'page-all'])],
  ['minutes +list-shared', new Set(['query', 'limit', 'page-limit', 'cursor', 'page-all'])],
  ['minutes +search', new Set(['scope', 'query', 'start', 'end', 'limit', 'page-limit', 'cursor', 'page-all'])],
  ['minutes get audio', new Set(['id'])],
  ['minutes get summary', new Set(['id'])],
  // 逐字稿只用 shortcut：help 明确「data 输出 complete/pages，meta.pagination 输出续页 token」，
  // 且支持 --cursor 续页。原子命令 get transcription 的 JSON 外壳没有核实过，不进白名单。
  ['minutes +transcript', new Set(['id', 'cursor', 'direction', 'page-limit', 'single-page'])],
])

/** 允许出现 `--format json` 的命令（auth status 也支持）。 */
const FORMAT_COMMANDS = new Set([...COMMAND_FLAGS.keys()])

/**
 * 生成一个命令描述。`flags` 是 [名字, 值] 数组；布尔旗标的值传 `true`。
 * 值不在这里校验 —— `runJson()` 统一校验。
 */
function command(path, flags = []) {
  return { path, flags }
}

/** 布尔 → `--flag`；有值 → `--flag value`。 */
function serializeFlags(flags, allowed) {
  const out = []
  for (const [name, value] of flags) {
    if (!allowed.has(name)) {
      throw new DwsError('dws_command_rejected', `DWS 旗标不在允许列表内: --${name}`)
    }
    if (value === undefined || value === null || value === false) continue
    if (value === true) {
      out.push(`--${name}`)
      continue
    }
    const text = String(value)
    // 防旗标注入：值里不能出现换行、NUL，也不能以 -- 开头（会被当成下一个旗标）。
    if (/[\n\r\0]/.test(text) || text.startsWith('--')) {
      throw new DwsError('dws_command_rejected', `DWS 参数值不合法: --${name}`)
    }
    out.push(`--${name}`, text)
  }
  return out
}

// ---------------------------------------------------------------- 输出解析

/** dws 偶尔在 JSON 前后夹日志行；按最外层括号做一次宽松提取。 */
export function parseJsonLoose(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return undefined
  const direct = tryParseJson(trimmed)
  if (direct.ok) return direct.value
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const start = trimmed.indexOf(open)
    const end = trimmed.lastIndexOf(close)
    if (start === -1 || end <= start) continue
    const sliced = tryParseJson(trimmed.slice(start, end + 1))
    if (sliced.ok) return sliced.value
  }
  return undefined
}

/** 解析一次 JSON：失败返回 `{ok:false}`（调用方继续尝试其它截取方式）。 */
function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/** 深度遍历所有 dict/list 节点（DWS 的字段位置在不同版本间并不固定）。 */
function* walk(value) {
  yield value
  if (Array.isArray(value)) {
    for (const item of value) yield* walk(item)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) yield* walk(item)
  }
}

function firstString(node, keys) {
  for (const key of keys) {
    const value = node?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function firstNumber(node, keys) {
  for (const key of keys) {
    const value = node?.[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  }
  return undefined
}

/** 从任意嵌套形态里抽出听记行；取最长的候选集合。 */
export function extractRows(payload) {
  if (!payload || typeof payload !== 'object') return []
  const candidates = []
  for (const key of ['minutes', 'itemList', 'minutesList', 'items', 'list', 'records', 'dataList']) {
    for (const node of walk(payload)) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) continue
      const value = node[key]
      if (Array.isArray(value) && value.every((item) => item && typeof item === 'object')) {
        candidates.push(value)
      }
    }
  }
  if (!candidates.length) return []
  return candidates.reduce((a, b) => (b.length > a.length ? b : a))
}

/** `startTimeISO` 优先（带时区），其次毫秒时间戳字段。 */
function pickOccurredAt(row) {
  const iso = firstString(row, ['startTimeISO', 'startTimeIso', 'createTimeISO'])
  if (iso) return iso
  const ms = firstNumber(row, ['startTime', 'createTime', 'gmtCreate', 'beginTime'])
  return ms === undefined ? undefined : ms
}

/** 列表行 → 归一记录。缺 taskUuid 的行直接丢掉（没有稳定身份就没法幂等）。 */
export function normalizeMinutesRow(row) {
  const taskUuid = firstString(row, ['taskUuid', 'taskUUID', 'task_uuid', 'uuid'])
  if (!taskUuid) return null
  const durationMs = (() => {
    const micros = firstNumber(row, ['durationMicros', 'durationMicro'])
    if (micros !== undefined) return Math.round(micros / 1000)
    return firstNumber(row, ['duration', 'durationMs'])
  })()
  return {
    taskUuid,
    title: firstString(row, ['title', 'subject', 'name', 'minutesTitle']),
    occurredAt: pickOccurredAt(row),
    durationMs,
    shareUrl: firstString(row, ['shareUrl', 'url', 'minutesUrl']),
    status: row?.status,
    raw: row,
  }
}

/** 统一信封里的完整性信息。未提供就是 `undefined` —— 不猜成 complete。 */
export function readCompleteness(payload) {
  if (!payload || typeof payload !== 'object') return { complete: undefined, nextToken: undefined, pages: undefined }
  // 统一信封（shortcut）在 data 下；原子命令可能把 MCP 原样结果放在 result 下。
  const root = payload.data && typeof payload.data === 'object' ? payload.data
    : payload.result && typeof payload.result === 'object' ? payload.result
      : payload
  const pagination = payload.meta?.pagination ?? root.pagination
  const nextToken =
    (typeof pagination?.next_token === 'string' && pagination.next_token)
    || (typeof pagination?.nextToken === 'string' && pagination.nextToken)
    || (typeof root.nextToken === 'string' && root.nextToken)
    || undefined
  const complete = typeof root.complete === 'boolean' ? root.complete
    : typeof pagination?.complete === 'boolean' ? pagination.complete
      : undefined
  const pages = typeof root.pages === 'number' ? root.pages : undefined
  return { complete, nextToken, pages }
}

/**
 * 逐字稿分段 → 归一形态（发言人 + 文本 + 毫秒区间）。
 *
 * 2026-11 真机结构（`+transcript` 单页实测，结构 only）：
 *   data.paragraphList[] = { paragraph, startTime, endTime, nickName,
 *                            speakerDisplay:{nickName},
 *                            sentenceList:[{ sentence, startTime, endTime, wordList }] }
 * 其中 startTime 是**相对录音起点的毫秒偏移**（实测 |start| < 24h，不是 epoch ms），
 * 所以证据绝对时间 = 录音 occurredAt + startMs。
 */
export function normalizeTranscriptSegment(row, index) {
  if (!row || typeof row !== 'object') return null
  const sentences = Array.isArray(row.sentenceList) ? row.sentenceList : []
  let text = firstString(row, ['paragraph', 'sentence', 'text', 'content', 'transcriptText', 'words'])
  if (!text && sentences.length) {
    text = sentences.map((sentence) => String(sentence?.sentence ?? '').trim()).filter(Boolean).join(' ')
  }
  if (!text) return null
  const speaker = firstString(row, ['speakerName', 'speaker', 'nickName', 'speakerNick', 'role'])
    || firstString(row?.speakerDisplay, ['nickName', 'speakerName', 'name'])
  const startMs = firstNumber(row, ['startMs', 'startTime', 'beginTime', 'start'])
    ?? firstNumber(sentences[0], ['startTime'])
  const endMs = firstNumber(row, ['endMs', 'endTime', 'stopTime', 'end'])
    ?? firstNumber(sentences[sentences.length - 1], ['endTime'])
  return {
    index,
    text,
    speaker: speaker || undefined,
    startMs,
    endMs,
  }
}

/** 从 `+transcript` / 原子命令输出里抽段落与完整性。 */
export function parseTranscriptPayload(payload) {
  const segments = []
  const data = payload?.data ?? payload?.result ?? payload
  const arrays = []
  // paragraphList 是真机 `+transcript` 的段落数组键；其余是历史/兼容形态。
  for (const key of ['paragraphList', 'segments', 'items', 'sentences', 'transcript', 'paragraphs', 'data']) {
    const value = data?.[key] ?? payload?.[key] ?? payload?.result?.[key]
    if (Array.isArray(value)) arrays.push(value)
  }
  const source = arrays.reduce((a, b) => (b.length > a.length ? b : a), [])
  for (let i = 0; i < source.length; i += 1) {
    const normalized = normalizeTranscriptSegment(source[i], i)
    if (normalized) segments.push(normalized)
  }
  if (!segments.length && !arrays.length) {
    throw new DwsError('dws_invalid_output', 'DWS 逐字稿输出里没有可识别的段落集合')
  }
  return {
    segments,
    ...readCompleteness(payload),
    // 真机 `+transcript` 的页内计数（便于诊断"总数 vs 本页"）；旧形态没有就是 undefined
    paragraphCount: firstNumber(data, ['paragraphCount']),
    duplicateCount: firstNumber(data, ['duplicateCount']),
  }
}

// ---------------------------------------------------------------- 脱敏

const SIGNED_PARAM = '([?&](?:Signature|OSSAccessKeyId|Expires|security-token|x-oss-[a-z-]+|X-Amz-[A-Za-z-]+)=)[^&\s"\']+'

/**
 * 去掉可能是签名的信息：整条 URL 只留 origin+path，查询串里的签名参数打码。
 * 所有出站日志/错误消息都必须过这一层。
 */
export function redactSecrets(text) {
  const input = String(text ?? '')
  return input
    // 先按 URL 粒度处理：带签名参数的 URL 只保留 origin + path
    .replace(/https?:\/\/[^\s"'<>]+/g, (url) => describeUrl(url))
    // 兜底：非 URL 上下文里的裸签名参数
    .replace(new RegExp(SIGNED_PARAM, 'gi'), '$1<redacted>')
}

/** URL → `origin/path?<redacted>`（不含查询值）。非 URL 原样返回。 */
export function describeUrl(url) {
  try {
    const parsed = new URL(String(url))
    const path = parsed.pathname.length > 160 ? `${parsed.pathname.slice(0, 160)}…` : parsed.pathname
    return parsed.search ? `${parsed.origin}${path}?<redacted>` : `${parsed.origin}${path}`
  } catch {
    return String(url)
  }
}

// ---------------------------------------------------------------- 错误分类

const AUTH_HINT = /未授权|未登录|请先登录|authenticated["'\s:]+false|not authenticated|login required|token (?:已)?过期|登录已失效/i
const FORBIDDEN_HINT = /CLI\s*数据访问权限|尚未开启\s*CLI|禁止所有成员使用\s*CLI|permission denied|forbidden|无权限|权限不足|HTTP\s*403/i
const RATE_HINT = /rate ?limit|too many requests|HTTP\s*429|请求过于频繁|稍后重试/i
const NETWORK_HINT = /ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|network|getaddrinfo|连接超时|timeout/i
const MEDIA_ABSENT_HINT = /无媒体地址|no media url|audio url (?:is )?empty/i

/**
 * 把 DWS 的自由文本错误归一成稳定 code。
 * 顺序有讲究：显式的未授权要先于"权限"判定，否则一条"未登录"会被归成 forbidden。
 */
export function classifyDwsFailure(text, { status } = {}) {
  const blob = String(text ?? '')
  if (/unknown (?:command|flag)|unrecognized|不支持的(?:命令|参数)|invalid command/i.test(blob)) return 'dws_unsupported'
  if (AUTH_HINT.test(blob)) return 'dws_not_authenticated'
  if (FORBIDDEN_HINT.test(blob)) return 'dws_forbidden'
  if (status === 401) return 'dws_not_authenticated'
  if (status === 403) return 'dws_forbidden'
  if (RATE_HINT.test(blob) || status === 429) return 'dws_rate_limited'
  if (NETWORK_HINT.test(blob)) return 'dws_network'
  if (MEDIA_ABSENT_HINT.test(blob)) return 'dws_no_media'
  return 'dws_failed'
}

function retryableCode(code) {
  return code === 'dws_rate_limited' || code === 'dws_network'
}

// ---------------------------------------------------------------- 执行器

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function validAbortSignal(signal) {
  return signal && typeof signal === 'object' ? signal : undefined
}

/** 将空值或占位符 `'default'`（大小写不敏感）归一为空字符串，交由 `dws` 当前激活默认 profile 生效。 */
export function normalizeDwsProfile(raw) {
  const clean = String(raw ?? '').trim()
  if (!clean || clean.toLowerCase() === 'default') return ''
  return clean
}

/**
 * `execFile` 包装：参数数组，无 shell。返回值统一成 `{code, stdout, stderr}`。
 * ENOENT（没装 dws）归成 127，超时归成 124 —— 与 sync_audio.py 的约定一致。
 */
export function defaultExec(binary, args, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, env, cwd } = {}) {
  const activeSignal = validAbortSignal(signal)
  const execOpts = {
    timeout: timeoutMs,
    ...(activeSignal ? { signal: activeSignal } : {}),
    env: env ?? process.env,
    cwd,
    encoding: 'utf8',
    maxBuffer: DEFAULT_MAX_BUFFER,
  }
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      execOpts,
      (error, stdout, stderr) => {
        let code = 0
        if (error) {
          if (typeof error.code === 'number') code = error.code
          else if (error.code === 'ENOENT') code = 127
          else if (error.killed || error.signal) code = 124
          else code = 1
        }
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error })
      },
    )
  })
}

// ---------------------------------------------------------------- 客户端

/**
 * 创建 DWS 客户端。所有方法都返回归一数据或抛 `DwsError`。
 *
 * @param {object} [options]
 * @param {(binary: string, args: string[], opts: object) => Promise<{code:number,stdout:string,stderr:string}>} [options.exec]
 * @param {typeof fetch} [options.fetchImpl] 媒体下载用的 fetch（测试注入）
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep] 退避等待（测试注入，避免真等）
 * @param {() => number} [options.random] 抖动来源
 * @param {object} [options.logger]
 * @param {string} [options.binary]
 * @param {string} [options.profile] 默认组织/账号 profile（settings.dwsProfile）
 */
export function createDwsClient({
  exec = defaultExec,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = defaultSleep,
  random = Math.random,
  logger = console,
  binary = 'dws',
  profile = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxMediaBytes = DEFAULT_MAX_MEDIA_BYTES,
  retry = {},
} = {}) {
  const retryConfig = { attempts: 3, baseDelayMs: 250, maxDelayMs: 4_000, ...retry }

  function warn(message) {
    // 统一出口：任何日志都脱敏
    logger?.warn?.(`dsh-assistant/workbench-dws: ${redactSecrets(message)}`)
  }

  async function run(argv, options = {}) {
    const path = argv.path
    const allowed = COMMAND_FLAGS.get(path)
    if (!allowed) {
      throw new DwsError('dws_command_rejected', `DWS 命令不在允许列表内: ${path}`)
    }
    const args = [...path.split(' '), ...serializeFlags(argv.flags ?? [], allowed)]
    if (FORMAT_COMMANDS.has(path)) args.push('--format', 'json')
    const effectiveProfile = normalizeDwsProfile(options.profile !== undefined ? options.profile : profile)
    if (effectiveProfile) args.push('--profile', effectiveProfile)
    const timeoutSeconds = options.timeoutSeconds
    if (timeoutSeconds) args.push('--timeout', String(timeoutSeconds))

    const attempts = Math.max(1, options.attempts ?? retryConfig.attempts)
    let lastError
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let result
      const activeSignal = validAbortSignal(options.signal)
      try {
        result = await exec(binary, args, {
          timeoutMs: options.timeoutMs ?? timeoutMs,
          ...(activeSignal ? { signal: activeSignal } : {}),
          env: options.env,
          cwd: options.cwd,
        })
      } catch (cause) {
        lastError = new DwsError('dws_network', `DWS 执行失败: ${redactSecrets(cause?.message ?? cause)}`, {
          retryable: true,
          cause,
          command: path,
        })
        if (attempt < attempts) {
          await backoff(attempt, lastError)
          continue
        }
        throw lastError
      }

      if (result.code === 127) {
        throw new DwsError('dws_missing', '找不到 dws 可执行文件（请检查安装与 PATH）', { command: path })
      }
      if (result.code === 124) {
        lastError = new DwsError('dws_timeout', `DWS 命令超时: ${path}`, { retryable: true, command: path })
        if (attempt < attempts) {
          await backoff(attempt, lastError)
          continue
        }
        throw lastError
      }

      const payload = parseJsonLoose(result.stdout)
      const failure = describeFailure(payload, result)
      if (!failure) return { payload, raw: result, args }

      lastError = failure
      if (failure.code === 'dws_not_authenticated' || failure.code === 'dws_forbidden') {
        // 授权类错误重试没有意义，直接暴露给调度层（界面要能看见）
        throw failure
      }
      if (!failure.retryable || attempt >= attempts) throw failure
      warn(`DWS 命令失败将重试（第 ${attempt} 次）: ${failure.code} ${failure.message}`)
      await backoff(attempt, failure)
    }
    throw lastError
  }

  async function backoff(attempt, error) {
    const base = Math.min(retryConfig.baseDelayMs * 2 ** (attempt - 1), retryConfig.maxDelayMs)
    const jitter = Math.floor(base * 0.25 * random())
    const delay = error?.retryAfterMs ?? base + jitter
    await sleep(delay)
  }

  /** 把一次执行结果判定成 DwsError 或 null。退出码与 `ok:false` 信封都要看。 */
  function describeFailure(payload, result) {
    const envelopeError = payload && payload.ok === false ? payload.error : undefined
    const message = envelopeError?.message ?? payload?.errorMsg ?? payload?.error?.message
    const failed = Boolean(envelopeError) || result.code !== 0
    if (!failed) return null
    const status = Number(envelopeError?.status ?? payload?.status ?? payload?.errorCode) || undefined
    const text = [message, result.stderr, result.stdout].filter(Boolean).join('\n').slice(0, 2_000)
    const code = classifyDwsFailure(text, { status })
    return new DwsError(code, redactSecrets(message || result.stderr || `DWS 退出码 ${result.code}`), {
      retryable: retryableCode(code),
      status,
      command: payload?.error?.type,
      detail: payload?.error,
    })
  }

  // -------------------------------------------------------------- 能力

  /**
   * 只读的授权自检。不触发登录：`auth status` 只读本地凭证状态。
   * 返回 `{authenticated, raw}`；不抛错（未授权由调用方决定怎么呈现）。
   */
  async function authStatus(options = {}) {
    try {
      // --readonly：只读本地登录态，不获取认证锁、不访问认证服务、不刷新 token
      const { payload, raw } = await run(command('auth status', [['readonly', true]]), { ...options, attempts: 1 })
      const text = `${raw.stdout}\n${raw.stderr}`
      const authenticated = payload?.authenticated === true
        || payload?.data?.authenticated === true
        || /authenticated["'\s:]+true/i.test(text)
      return { authenticated, payload }
    } catch (error) {
      if (isDwsError(error) && error.code === 'dws_missing') return { authenticated: false, missing: true, error }
      return { authenticated: false, error }
    }
  }

  /**
   * 列/搜听记。
   * 不带时间与关键词时走 `+list-all --page-all`（mine/shared 合并去重）；
   * 带时间或关键词时 `+search` 是唯一入口（`+list-*` 不接受时间参数）。
   *
   * @returns {Promise<{rows: object[], complete: boolean|undefined, nextToken: string|undefined, pages: number|undefined, command: string}>}
   */
  async function listMinutes(options = {}) {
    const { since, end, query, cursor, pageAll = true, pageLimit = 100, limit } = options
    // scope 必须真的生效：`+list-all` 是 mine+shared 的合并语义，不支持 --scope，
    // 所以只要用户选了 mine/shared 就走 `+search`（它至少需要一个时间或关键词，
    // 而这个分支只在调用方给了 scope 时走，调用方本来就会带时间窗口）。
    const scope = options.scope && options.scope !== 'all' ? options.scope : 'all'
    const hasFilter = Boolean(since || end || query)
    // 有时间/关键词 → +search；否则按范围用各自目录命令（all 才用 +list-all，绝不越范围）
    const commandPath = hasFilter
      ? 'minutes +search'
      : scope === 'mine'
        ? 'minutes +list-mine'
        : scope === 'shared'
          ? 'minutes +list-shared'
          : 'minutes +list-all'
    const flags = []
    if (hasFilter) {
      flags.push(['scope', scope])
      if (since) flags.push(['start', since])
      if (end) flags.push(['end', end])
      if (query) flags.push(['query', query])
    }
    if (cursor) flags.push(['cursor', cursor])
    if (pageAll) flags.push(['page-all', true])
    if (pageLimit) flags.push(['page-limit', pageLimit])
    if (limit) flags.push(['limit', limit])

    const { payload } = await run(command(commandPath, flags), options)
    const rows = extractRows(payload).map(normalizeMinutesRow).filter(Boolean)
    const completeness = readCompleteness(payload)
    return { rows, ...completeness, command: commandPath }
  }

  /**
   * 取媒体地址。无地址是**业务终态**（无痕/临存过期/无读权限），返回 `{available:false}`；
   * 只有真正的基础设施失败才抛错。
   *
   * 字段优先级与官方实现一致：videoUrl → audioUrl → downloadUrl → url。
   * 注意 `size` 的单位是 **KiB**，`duration` 是毫秒。
   */
  async function getAudio(taskUuid, options = {}) {
    if (!taskUuid) throw new DwsError('dws_invalid_argument', '缺少 taskUuid')
    const { payload } = await run(command('minutes get audio', [['id', taskUuid]]), options)
    const node = payload?.data ?? payload?.result ?? payload
    let url = ''
    for (const key of ['videoUrl', 'audioUrl', 'downloadUrl', 'url', 'mediaUrl', 'playUrl']) {
      for (const candidate of walk(node)) {
        if (candidate && typeof candidate === 'object' && typeof candidate[key] === 'string' && candidate[key].startsWith('http')) {
          url = candidate[key]
          break
        }
      }
      if (url) break
    }
    if (!url) {
      return {
        available: false,
        reason: 'no_media_address',
        detail: '云端未返回媒体地址（无痕模式 / 临存过期 / 无读权限 / 已删除）',
      }
    }
    const sizeKiB = firstNumber(node, ['size'])
    return {
      available: true,
      url,
      durationMs: firstNumber(node, ['duration']),
      sizeBytes: firstNumber(node, ['sizeBytes']) ?? (sizeKiB === undefined ? undefined : Math.round(sizeKiB * 1024)),
      filtered: node?.filtered === true,
    }
  }

  /** AI 摘要（Markdown 文本）。取不到就抛错，摘要缺失不该被当成空字符串。 */
  async function getSummary(taskUuid, options = {}) {
    if (!taskUuid) throw new DwsError('dws_invalid_argument', '缺少 taskUuid')
    const { payload } = await run(command('minutes get summary', [['id', taskUuid]]), options)
    const node = payload?.data ?? payload?.result ?? payload
    for (const key of ['summary', 'markdown', 'content', 'text']) {
      const value = node?.[key]
      if (typeof value === 'string' && value.trim()) return { markdown: value.trim() }
    }
    throw new DwsError('dws_invalid_output', 'DWS 摘要输出里没有可识别的正文字段')
  }

  /**
   * 读完整逐字稿（只用 `+transcript`，全部旗标都核对过当前 help）：
   *
   *  · 默认自动追完 nextToken，`data.complete` / `data.pages` 给出完整性，
   *    `meta.pagination.next_token` 给出续页 token；
   *  · 达到 `--page-limit` 安全上限时用 `--cursor` 续页（同一个 shortcut，
   *    不碰未核实外壳的原子命令）；
   *  · 分页 token 不前进直接报错，不无限循环；
   *  · 任何一页失败都抛错 —— 不把部分原文当全集。
   *
   * @returns {Promise<{segments: object[], complete: boolean, pages: number, nextToken?: string, partial?: boolean}>}
   */
  async function readTranscript(taskUuid, options = {}) {
    if (!taskUuid) throw new DwsError('dws_invalid_argument', '缺少 taskUuid')
    const maxPages = Math.max(1, options.maxPages ?? 20)
    const pageLimit = options.pageLimit ?? 100

    // 去重口径：两条记录"文本相同"且至少一条没有时间戳 → 视为翻页重叠（丢掉后者）；
    // 两条都有时间戳且时间不同 → 视为会议上真实重复的句子（保留）。
    const seenKeys = new Set()
    const timedByText = new Map()
    const untimed = new Set()
    const isDuplicate = (segment) => {
      const hasTime = Number.isFinite(segment.startMs)
      if (hasTime) {
        const key = `${Math.round(segment.startMs)}|${segment.text}`
        if (seenKeys.has(key)) return true
        if (untimed.has(segment.text)) return true
        return false
      }
      return untimed.has(segment.text) || timedByText.has(segment.text)
    }
    const remember = (segment) => {
      if (Number.isFinite(segment.startMs)) {
        const time = Math.round(segment.startMs)
        seenKeys.add(`${time}|${segment.text}`)
        if (!timedByText.has(segment.text)) timedByText.set(segment.text, new Set())
        timedByText.get(segment.text).add(time)
      } else {
        untimed.add(segment.text)
      }
    }

    const segments = []
    let cursor
    let pages = 0
    let paragraphCount
    let duplicateCount
    for (let page = 0; page < maxPages; page += 1) {
      const flags = [['id', taskUuid], ['direction', '0'], ['page-limit', pageLimit]]
      if (cursor) flags.push(['cursor', cursor])
      if (options.singlePage) flags.push(['single-page', true])
      const { payload } = await run(command('minutes +transcript', flags), options)
      const parsed = parseTranscriptPayload(payload)
      pages += parsed.pages ?? 1
      if (parsed.paragraphCount !== undefined) paragraphCount = parsed.paragraphCount
      if (parsed.duplicateCount !== undefined) duplicateCount = parsed.duplicateCount
      for (const segment of parsed.segments) {
        if (isDuplicate(segment)) continue
        remember(segment)
        segments.push({ ...segment, index: segments.length })
      }
      const counters = {
        ...(paragraphCount !== undefined ? { paragraphCount } : {}),
        ...(duplicateCount !== undefined ? { duplicateCount } : {}),
      }
      if (parsed.complete === true) return { segments, complete: true, pages, ...counters }
      const next = parsed.nextToken
      if (!next) return { segments, complete: true, pages, ...counters }
      if (options.singlePage) return { segments, complete: false, pages, nextToken: next, partial: true, ...counters }
      if (next === cursor) {
        throw new DwsError('dws_invalid_output', 'DWS 逐字稿分页 token 未前进，已停止以免死循环')
      }
      cursor = next
    }
    return {
      segments,
      complete: false,
      pages,
      nextToken: cursor,
      partial: true,
      ...(paragraphCount !== undefined ? { paragraphCount } : {}),
      ...(duplicateCount !== undefined ? { duplicateCount } : {}),
    }
  }

  /**
   * 下载签名媒体并落盘。
   *
   * - **不附加 Authorization**（会破坏预签名）；
   * - 先写 `<dest>.part`，验完格式再原子 rename；
   * - 扩展名三级回退：URL 后缀 → Content-Type → 魔数 → `.bin`；
   * - 200 + XML/JSON 错误体、text/*、无魔数都拒绝。
   *
   * @param {{url: string, dir: string, base: string, signal?: AbortSignal}} request
   */
  async function downloadMedia({ url, dir, base, signal }, options = {}) {
    if (!/^https?:\/\//i.test(String(url ?? ''))) {
      throw new DwsError('dws_invalid_argument', '媒体地址必须是 http(s) URL')
    }
    const targetDir = dir
    if (!targetDir) throw new DwsError('dws_invalid_argument', '缺少归档目录')
    await mkdir(targetDir, { recursive: true })
    const stem = sanitizeBase(base ?? 'media')
    const staging = join(targetDir, `${stem}.part`)

    let lastError
    const attempts = Math.max(1, options.attempts ?? 3)
    const activeSignal = validAbortSignal(signal) ?? validAbortSignal(options.signal)
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const response = await (options.fetchImpl ?? fetchImpl)(url, {
          ...(activeSignal ? { signal: activeSignal } : {}),
          redirect: 'follow',
        })
        if (!response.ok) {
          throw new DwsError('dws_media_http', `媒体下载返回 HTTP ${response.status}`, {
            status: response.status,
            retryable: response.status === 429 || response.status >= 500,
          })
        }
        const contentType = String(response.headers?.get?.('content-type') ?? '')
        const buffer = Buffer.from(await response.arrayBuffer())
        if (!buffer.length) throw new DwsError('dws_invalid_media', '媒体响应为空')
        if (buffer.length > maxMediaBytes) {
          throw new DwsError('dws_invalid_media', `媒体响应超过上限（${buffer.length} bytes）`)
        }
        if (looksLikeErrorBody(buffer, contentType)) {
          throw new DwsError('dws_invalid_media', `服务端返回错误体而非媒体（Content-Type=${contentType || '?'}）`)
        }
        const sniffed = sniffMedia(buffer)
        if (!sniffed) {
          throw new DwsError('dws_invalid_media', `无法识别媒体格式（Content-Type=${contentType || '?'}，头部 ${buffer.subarray(0, 8).toString('hex')}）`)
        }
        const ext = pickExtension(url, contentType, sniffed)
        const finalPath = join(targetDir, `${stem}${ext}`)
        await writeFile(staging, buffer)
        await rename(staging, finalPath)
        const sha256 = createHash('sha256').update(buffer).digest('hex')
        return {
          path: finalPath,
          bytes: buffer.length,
          ext,
          mediaType: sniffed.mediaType,
          contentType,
          sha256,
          verified: true,
        }
      } catch (error) {
        lastError = error
        await rm(staging, { force: true }).catch(() => {})
        if (!isDwsError(error)) {
          lastError = new DwsError('dws_network', `媒体下载失败: ${redactSecrets(error?.message ?? error)}`, {
            retryable: true,
            cause: error,
          })
        }
        if (!lastError.retryable || attempt >= attempts) break
        await backoff(attempt, lastError)
      }
    }
    throw lastError
  }

  /**
   * 取地址 + 归档一条录音。无地址与归档失败**不抛**，返回状态对象 ——
   * 音频缺失不应阻塞文本分析（设计 §5.1）。
   *
   * @returns {Promise<{status:'archived'|'unavailable'|'failed', [key:string]: unknown}>}
   */
  async function archiveRecording({ taskUuid, dir, base, signal }, options = {}) {
    const activeSignal = validAbortSignal(signal) ?? validAbortSignal(options.signal)
    let media
    try {
      media = await getAudio(taskUuid, activeSignal ? { ...options, signal: activeSignal } : options)
    } catch (error) {
      return { status: 'failed', code: isDwsError(error) ? error.code : 'dws_failed', message: redactSecrets(error?.message ?? error) }
    }
    if (!media.available) return { status: 'unavailable', reason: media.reason, detail: media.detail }
    try {
      const archived = await downloadMedia(
        { url: media.url, dir, base: base ?? taskUuid, ...(activeSignal ? { signal: activeSignal } : {}) },
        { ...options, fetchImpl: options.fetchImpl ?? fetchImpl },
      )
      return { status: 'archived', ...archived, durationMs: media.durationMs, sizeBytes: media.sizeBytes ?? archived.bytes }
    } catch (error) {
      return {
        status: 'failed',
        code: isDwsError(error) ? error.code : 'dws_failed',
        message: redactSecrets(error?.message ?? error),
      }
    }
  }

  return {
    binary,
    run,
    authStatus,
    listMinutes,
    getAudio,
    getSummary,
    readTranscript,
    downloadMedia,
    archiveRecording,
    redact: redactSecrets,
  }
}

// ---------------------------------------------------------------- 媒体校验

const CONTENT_TYPE_EXT = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'application/ogg': '.ogg',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'audio/webm': '.webm',
  'video/webm': '.webm',
}

/** 文件名安全化：去掉路径分隔符与控制字符，限长。 */
export function sanitizeBase(text, limit = 80) {
  const cleaned = String(text ?? '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
  return (cleaned.slice(0, limit) || 'untitled')
}

/** 预签名过期时 OSS 常见 `200 + XML 错误体`；也可能回一行 JSON 错误。 */
export function looksLikeErrorBody(buffer, contentType = '') {
  const head = buffer.subarray(0, 64).toString('latin1').trimStart().toLowerCase()
  if (head.startsWith('<?xml') || head.startsWith('<error')) return true
  if (head.startsWith('{"error') || head.startsWith('{"code"')) return true
  const type = String(contentType).split(';')[0].trim().toLowerCase()
  if (type.startsWith('text/') || type === 'application/xml' || type === 'application/json') {
    // 小体积的错误页直接拒；大体积的 text/* 也基本不可能是媒体
    return true
  }
  return false
}

/**
 * 按魔数识别媒体格式。认不出就是 `null`（由调用方报 `dws_invalid_media`）。
 * 覆盖实测会遇到的两种后端：OSS MP3 与 symLink Ogg/Opus。
 */
export function sniffMedia(buffer) {
  if (!buffer || buffer.length < 4) return null
  const ascii = buffer.subarray(0, 12).toString('latin1')
  if (ascii.startsWith('ID3')) return { ext: '.mp3', mediaType: 'audio/mpeg' }
  // MPEG 帧同步：0xFF 0xE0 掩码后成立；AAC ADTS 的 layer 位为 0
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    const layer = (buffer[1] >> 1) & 0x03
    if (layer === 0) return { ext: '.aac', mediaType: 'audio/aac' }
    return { ext: '.mp3', mediaType: 'audio/mpeg' }
  }
  if (ascii.startsWith('OggS')) return { ext: '.ogg', mediaType: 'audio/ogg' }
  if (ascii.slice(4, 8) === 'ftyp') {
    const brand = ascii.slice(8, 12)
    if (brand.startsWith('M4A') || brand.startsWith('mp42') && ascii.includes('M4A')) return { ext: '.m4a', mediaType: 'audio/mp4' }
    return { ext: '.mp4', mediaType: 'video/mp4' }
  }
  if (ascii.startsWith('RIFF')) return { ext: '.wav', mediaType: 'audio/wav' }
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return { ext: '.webm', mediaType: 'video/webm' }
  }
  return null
}

/** URL 后缀 → Content-Type → 魔数 → `.bin`。 */
export function pickExtension(url, contentType, sniffed) {
  let fromUrl = ''
  try {
    const path = new URL(String(url)).pathname
    const match = /\.([a-z0-9]{1,5})$/i.exec(path)
    fromUrl = match ? `.${match[1].toLowerCase()}` : ''
  } catch {
    fromUrl = ''
  }
  if (fromUrl && /^\.(mp3|ogg|opus|m4a|mp4|wav|aac|mov|webm|bin)$/.test(fromUrl)) return fromUrl
  const byType = CONTENT_TYPE_EXT[String(contentType ?? '').split(';')[0].trim().toLowerCase()]
  if (byType) return byType
  return sniffed?.ext ?? '.bin'
}
