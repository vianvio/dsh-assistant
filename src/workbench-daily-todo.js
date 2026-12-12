/**
 * workbench-daily-todo —— 每小时更新 + 推进项三通道实时回调的「今日 Todo」双速引擎。
 *
 * 架构不变量：
 *  1. 慢回路（每小时整点/可配周期 + 手动刷新）：
 *     - 前置确定性同步（0 LLM）：幂等实例化当日启用例行模板、滚存未完成手动任务、唤醒到期暂缓项、
 *       对账受管工单 / 今日 resolved L2 事项；
 *     - 计算确定性输入指纹，内容未变 0-LLM 复用（记录 status='reused' 运行台账）；
 *     - 经 telemetry.callRole(role='daily_todo_plan') 单次调用模型提炼当前最需关注的今日待办与排序
 *       （自动兼容直连 LLM 与 *-bridge 固定分析会话）。
 *  2. 快优先于慢（不可违反）：
 *     - 慢回路绝不覆盖 user_locked=1、手动/例行、已勾选完成、已删除或已暂缓的条目；
 *     - 慢回路绝不覆盖 in_progress 推进项，也绝不回退任何 last_callback_at 更新鲜的进度、阶段或状态。
 *  3. 快回路三通道实时回调（0 LLM，毫秒级落库 + core.notify() 秒推前端）：
 *     - 通道 1（受管工单 ticketId）：投影 orchestrator 状态跃迁与 dsh_assistant_worker_report，done 自动入已完成；
 *     - 通道 2（手开活跃 DSH 会话 sessionId）：订阅全局 session/event，与桌面宠物保持一致的「仅硬排除内部/重复会话」口径
 *       （不套用 L1/L2 记忆采集的 workspacePaths 白名单），跳过已绑工单/代办会话与 subagent/.assistant-workspace/.analysis-workspace/.routine-workspace，
 *       0-LLM 提取阶段/todo/审批阻塞/回合结束；
 *     - 通道 3（开放外部/通用回调）：HTTP Webhook + 小助理工具回调，支持 todoId / callbackKey / externalRef 路由
 *       与 eventKey 幂等去重，报 done/completed 自动归入「今天已完成的工作」。
 *  4. 严格写隔离：只写 daily_todo_* 域表，绝不旁路直写 L2 mem_* 业务表。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { readService, resolveEventBus } from './dsh-context.js'
import {
  SessionEventKind,
  TurnEndKind,
  classifyTool,
  isSubagent,
  normalize as normalizeSessionEvent,
  projectName,
  sessionId as sessionIdOf,
} from './events.js'
import {
  isExcluded,
  parseModelJson,
  sanitizeCitations,
  sha256Hex,
  stableStringify,
} from './workbench-memory-rules.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
  basenameForDisplay,
  isPathInside,
  normalizePathForCompare,
  systemTimeZone,
} from './workbench-path-utils.js'
import {
  ANALYSIS_SESSION_META_KEY,
  extractAssistantTextOnly,
  extractTurnOutputFromEvents,
} from './workbench-session-llm.js'
import { dayKeyInZone } from './workbench-telemetry.js'

const TICK_INTERVAL_MS = 60_000
const DEFAULT_SESSION_THROTTLE_MS = 1_200
const DEFAULT_ROUTINE_TIMEOUT_MS = 300_000
const DEFAULT_FAILURE_BACKOFF_MIN = 15
const MAX_FAILURE_BACKOFF_MIN = 60
const MAX_TITLE_LEN = 120
const MAX_SUMMARY_LEN = 320

const TOOL_ACTIVITY_LABELS = Object.freeze({
  searching: '检索代码中',
  editing: '修改文件中',
  testing: '运行测试验证',
  commanding: '执行命令中',
  'using-tool': '调用工具中',
})

const WORKER_PHASE_LABELS = Object.freeze({
  creating_session: '启动工作会话',
  thinking: '分析处理中',
  searching: '检索代码中',
  editing: '修改文件中',
  testing: '运行测试验证',
  commanding: '执行命令中',
  'using-tool': '调用工具中',
})

const DAILY_TODO_SYSTEM_PROMPT = `你是个人助理工作台的「今日 Todo」每小时重排引擎。你的读者就是工作台主人本人。上游已经确定性整理好了当前需要拍板的分歧事项、其他活跃背景事项、近期会议与会话纪要、今日已有的手动/例行/动态计划/助理代办项、正在推进的工单/会话与今天已完成事项。你只输出一次严格 JSON，不调用工具。

# 核心纪律（严控信噪比！）
1. **面向本人视角**：严禁写「用户提出」「用户询问」「待用户确认」等第三人称表达；直述主人今天亲自要做的具体行动，确需指代本人用「你」。
2. **「每日任务」只放今天需要主人亲自去做或亲自拍板的具体行动**：
   - **严禁把正在推进中的研发/开发项目标题原封不动抄进「每日任务」充数**（例如直接照搬「xxx 小模型 LoRA 训练与评测」「xxx 模块重构」等项目名）；开发与工程推进留在「正在推进的工作」，不要放进「每日任务」。
   - 如果某个 L2 活跃事项没有任何今天必须由主人亲自执行或亲自拍板的具体动作，**直接跳过，宁缺毋滥**（完全允许输出空数组 \`"dailyTasks": []\`！）。
   - 如果某件事项确实存在待拍板分歧、会议承诺或今日截止项需要主人本人处理，必须转写成具体的动宾结构个人动作（例如「拍板支付灰度放量比例（10% vs 30%）」，而不是原样抄写项目标题），每条标题 \`title\` ≤ 44 字、要点 \`summary\` ≤ 100 字。
   - **不要重复**已有手动待办、静态例行、动态计划生成的今日项、助理每日代办或正在推进的工作；若某件事项已被已有项或在途工单/会话覆盖，无需重复新建。
3. **只引用真实白名单 ID**：\`matterId\` 与 \`evidenceIds\` 必须来自本次输入材料中真实出现的 ID，严禁编造。
4. **可清理过时自动项**：如果已有 \`origin=auto_hourly\` 且未锁定的旧待办只是照搬研发项目名、已过时或已被新进展取代，可将其 \`todoId\` 放入 \`dropTodoIds\`。

# 输出严格 JSON（不写前言）
\`\`\`json
{
  "dailyTasks": [
    {
      "todoId": "可选：若更新已有 auto_hourly 待办则填原 todoId",
      "matterId": "可选：真实 mat:... ID",
      "title": "主人今日亲自要做的具体动作（≤44字）",
      "summary": "一句当下背景或拍板要点（≤100字）",
      "priority": 2,
      "needsAttention": true,
      "evidenceIds": ["可选：真实 ev:... ID"]
    }
  ],
  "dropTodoIds": ["可选：不再需要的未锁定 auto_hourly todoId"]
}
\`\`\`
priority 取值：3=紧急/分歧待拍板，2=重要重点，1=常规，0=低优。`

const DAILY_PLAN_SYSTEM_PROMPT = `你是工作台主人的私人长期计划执行教练与每日任务拆解器。你的读者就是主人本人。
请根据主人的长期计划目标、周期与排期规则、当前计划天数、以及最近 7 天该计划的打卡完成记录，为主人动态生成「今天具体要亲自去做的 1~N 条可执行项目」。你只输出一次严格 JSON，不调用工具。

# 核心纪律
1. **面向本人、具体可执行**：称呼用「你」或直接写动作；给出明确时长/组数/强度/产出标准，避免空泛口号（如不要只写「锻炼身体」，而应写「慢跑 30 分钟（配速 6'30"）+ 拉伸 8 分钟」）。
2. **结合近 7 天打卡记录动态调整**：
   - 若前一天已完成高强度项目，今天合理安排交替部位或中低强度恢复；
   - 若连续跳过或未完成某关键项，适度降门槛帮助重新启动，避免堆砌过高负荷。
3. **绝不重复今日已完成或主人已锁定的项目**；条数严格控制在计划设定数量（默认 1–3 条，最多 5 条）。
4. 每条项目尽量给出 2–4 个简洁可执行步骤 \`checklist\`，便于主人逐项勾选打卡。

# 输出严格 JSON（不写前言）
\`\`\`json
{
  "planDayLabel": "第 3 天 · 燃脂与核心稳定",
  "headline": "结合昨日打卡情况，今日安排中低强度有氧与核心激活（≤80字）",
  "items": [
    {
      "slotKey": "aerobic",
      "title": "快走/慢跑 35 分钟（心率 130–145）",
      "summary": "保护膝盖，跑前热身 5 分钟、跑后静态拉伸",
      "priority": 2,
      "checklist": ["关节热身 5 分钟", "匀速慢跑/快走 35 分钟", "小腿与股四头肌拉伸 8 分钟"]
    }
  ]
}
\`\`\``

const ROUTINE_WORKSPACE_AGENTS_MD = `# DSH 小助理 · 每日自动代办隔离空间（系统自动维护）

你是工作台主人的「每日自动代办执行者」。本隔离空间专门用于按主人委托每日定时执行信息关注、巡检检索、去重汇总等具体任务。

## 核心纪律
1. **真实检索、严禁编造**：充分利用宿主提供的联网检索、网页抓取、文件读取等通用工具获取真实最新信息；绝不编造不存在的条目、价格、数据或链接。
2. **实时回传进度**：执行过程中可随时调用 \`dsh_assistant_todo_callback\` 工具推送实时阶段（\`phase\`）和进度（\`progressPercent\`），让主人在「正在推进的工作」秒级看到进展。
3. **严格去重**：输入中已附带历史汇报摘要与 \`seen_keys\` 已汇报指纹清单；已汇报过且无实质变化的条目不要重复标为新发现。
4. **结构化交付**：最终回复的末尾必须附带一段严格合法 JSON，包裹在 \`<dsh-assistant:routine-result>\` 与 \`</dsh-assistant:routine-result>\` 标签之间，结构如下：
\`\`\`json
{
  "hasNewFindings": true,
  "headline": "一句话结论先行摘要（≤80字）",
  "reportMarkdown": "## 今日巡检摘要\\n- 要点 1\\n- 要点 2",
  "items": [
    {
      "key": "稳定去重键（如平台ID或小区+户型+总价）",
      "title": "条目标题",
      "detail": "关键亮点、价格、面积、位置等",
      "url": "可选真实来源链接",
      "isNew": true
    }
  ],
  "newSeenKeys": ["本次新发现条目的 key"]
}
\`\`\`
若今日无新增有效发现，请将 \`hasNewFindings\` 设为 \`false\`，\`items\` 为空数组，\`headline\` 简明说明无新增。
`

function clip(value, maxLen) {
  const s = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function normalizeTitleKey(title) {
  return String(title ?? '').toLowerCase().replace(/[\s\p{P}]+/gu, '').trim()
}

function workspaceNameOf(p) {
  const cleaned = String(p ?? '').replace(/[\\/]+$/u, '')
  return cleaned ? basename(cleaned) : ''
}

function todoError(code, message, status = 400, details) {
  return Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) })
}

export function hourOfDayInZone(nowMs, timeZone = systemTimeZone()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || systemTimeZone(),
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const h = Number(parts.find((p) => p.type === 'hour')?.value)
    return Number.isFinite(h) ? h % 24 : new Date(nowMs).getHours()
  } catch {
    return new Date(nowMs).getHours()
  }
}

export function hourSlotInZone(nowMs, timeZone = systemTimeZone()) {
  const day = dayKeyInZone(nowMs, timeZone)
  const hour = String(hourOfDayInZone(nowMs, timeZone)).padStart(2, '0')
  return `${day}T${hour}`
}

const WEEKDAY_SHORT_MAP = Object.freeze({
  sun: 'sun', mon: 'mon', tue: 'tue', wed: 'wed', thu: 'thu', fri: 'fri', sat: 'sat',
})

export function weekdayKeyInZone(nowMs, timeZone = systemTimeZone()) {
  try {
    const short = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || systemTimeZone(),
      weekday: 'short',
    }).format(new Date(nowMs)).slice(0, 3).toLowerCase()
    return WEEKDAY_SHORT_MAP[short] ?? ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(nowMs).getDay()]
  } catch {
    return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(nowMs).getDay()]
  }
}

export function minuteOfDayInZone(nowMs, timeZone = systemTimeZone()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || systemTimeZone(),
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const h = Number(parts.find((p) => p.type === 'hour')?.value)
    const m = Number(parts.find((p) => p.type === 'minute')?.value)
    if (Number.isFinite(h) && Number.isFinite(m)) return (h % 24) * 60 + (m % 60)
    const d = new Date(nowMs)
    return d.getHours() * 60 + d.getMinutes()
  } catch {
    const d = new Date(nowMs)
    return d.getHours() * 60 + d.getMinutes()
  }
}

export function parseScheduleMinutes(scheduleTime, fallbackMinutes = 9 * 60) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(scheduleTime ?? '').trim())
  if (!m) return fallbackMinutes
  const h = Number(m[1])
  const min = Number(m[2])
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes
  return h * 60 + min
}

export function matchesScheduleDay(scheduleDays, weekdayKey) {
  if (!Array.isArray(scheduleDays) || scheduleDays.length === 0) return true
  return scheduleDays.includes(weekdayKey)
}

export function shiftDayKey(dayStr, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr ?? '').trim())
  if (!m) return String(dayStr ?? '')
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  dt.setUTCDate(dt.getUTCDate() + Number(deltaDays || 0))
  return dt.toISOString().slice(0, 10)
}

export function diffDayKeys(fromDay, toDay) {
  const parse = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? '').trim())
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN
  }
  const a = parse(fromDay)
  const b = parse(toDay)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.round((b - a) / 86_400_000)
}

/**
 * 失败运行指数冷却退避计算：
 *  - 仅检查最新连续失败序列（遇到 completed/reused 即归零）；
 *  - 第 1 次失败退避 15 分钟，第 2 次 30 分钟，第 3 次及以上退避 60 分钟（或 intervalMin 较大值）；
 *  - 彻底杜绝线上异常时每 60 秒空转重试风暴。
 */
export function computeFailureBackoff(recentRuns = [], nowMs = Date.now(), {
  baseMinutes = DEFAULT_FAILURE_BACKOFF_MIN,
  maxMinutes = MAX_FAILURE_BACKOFF_MIN,
  intervalMin = 60,
} = {}) {
  const list = Array.isArray(recentRuns) ? recentRuns : []
  if (!list.length || list[0]?.status !== 'failed') {
    return { inBackoff: false, consecutiveFailures: 0, backoffMinutes: 0, retryAfterMs: 0, nextRetryAt: null }
  }
  let consecutiveFailures = 0
  for (const run of list) {
    if (run?.status === 'failed') consecutiveFailures += 1
    else break
  }
  const latestFail = list[0]
  const capMin = Math.max(maxMinutes, Number(intervalMin) || 60)
  const backoffMinutes = Math.min(capMin, Math.max(baseMinutes, baseMinutes * (2 ** Math.min(consecutiveFailures - 1, 3))))
  const lastFailMs = Date.parse(latestFail.finishedAt || latestFail.startedAt || '')
  if (!Number.isFinite(lastFailMs)) {
    return { inBackoff: false, consecutiveFailures, backoffMinutes, retryAfterMs: 0, nextRetryAt: null }
  }
  const nextRetryMs = lastFailMs + backoffMinutes * 60_000
  const retryAfterMs = Math.max(0, nextRetryMs - nowMs)
  return {
    inBackoff: retryAfterMs > 0,
    consecutiveFailures,
    backoffMinutes,
    retryAfterMs,
    nextRetryAt: new Date(nextRetryMs).toISOString(),
  }
}

export function normalizeChecklist(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const text = clip(item, 140)
      if (text) out.push({ text, done: false })
    } else if (item && typeof item === 'object') {
      const text = clip(item.text ?? item.title ?? item.label ?? '', 140)
      if (text) out.push({ text, done: Boolean(item.done) })
    }
  }
  return out.slice(0, 12)
}

function progressFromChecklist(checklist) {
  if (!Array.isArray(checklist) || !checklist.length) return null
  const completed = checklist.filter((c) => c.done).length
  const nextOpen = checklist.find((c) => !c.done)
  return {
    completed,
    total: checklist.length,
    ...(nextOpen ? { current: clip(nextOpen.text, 100) } : {}),
  }
}

function parseRoutineResultPayload(rawText) {
  const text = String(rawText ?? '').trim()
  if (!text) return null
  const tagMatch = /<dsh-assistant:routine-result>\s*([\s\S]*?)\s*<\/dsh-assistant:routine-result>/iu.exec(text)
  if (tagMatch?.[1]) {
    const parsed = parseModelJson(tagMatch[1])
    if (parsed && typeof parsed === 'object') return parsed
  }
  const direct = parseModelJson(text)
  if (direct && typeof direct === 'object') return direct
  return null
}

function normalizeRoutineItems(rawItems) {
  if (!Array.isArray(rawItems)) return []
  const out = []
  for (const entry of rawItems.slice(0, 40)) {
    if (typeof entry === 'string') {
      const title = clip(entry, 160)
      if (!title) continue
      out.push({ key: normalizeTitleKey(title).slice(0, 120) || title, title, detail: '', url: null, isNew: true })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const title = clip(entry.title ?? entry.name ?? entry.summary ?? '', 160)
    const detail = clip(entry.detail ?? entry.summary ?? entry.description ?? '', 400)
    const rawUrl = String(entry.url ?? entry.link ?? '').trim()
    const url = /^https?:\/\//i.test(rawUrl) ? rawUrl.slice(0, 500) : null
    const key = String(entry.key ?? entry.id ?? url ?? title).trim().slice(0, 240)
    if (!title && !key) continue
    out.push({
      key: key || normalizeTitleKey(title).slice(0, 120),
      title: title || key,
      detail,
      url,
      isNew: entry.isNew !== false,
    })
  }
  return out
}

function looksLikeOwnerActionTitle(title) {
  return /^(拍板|确认|决定|审批|回复|联系|提交|签署|审核|复核|安排|对齐|处理|跟进|沟通|检查|核对|约|发|写|改|看)/u.test(String(title ?? '').trim())
}

export function isInQuietHours(hour, start, end) {
  if (start === null || start === undefined || start === '' || end === null || end === undefined || end === '') return false
  const s = Number(start)
  const e = Number(end)
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || s > 23 || e < 0 || e > 23) return false
  if (s === e) return false
  if (s < e) return hour >= s && hour < e
  return hour >= s || hour < e
}

export function computeNextScheduledAt(nowMs, cfg = {}, lastRunAtMs = null, timeZone = systemTimeZone()) {
  if (cfg.enabled === false) return null
  const intervalMin = Math.max(5, Math.min(360, Number(cfg.intervalMinutes) || 60))
  const intervalMs = intervalMin * 60_000
  let candidate
  if (intervalMin === 60) {
    // 整点对齐：下一个整点时刻
    candidate = (Math.floor(nowMs / 3_600_000) + 1) * 3_600_000
  } else if (Number.isFinite(lastRunAtMs) && lastRunAtMs > 0) {
    candidate = lastRunAtMs + intervalMs
    if (candidate <= nowMs) {
      const steps = Math.floor((nowMs - lastRunAtMs) / intervalMs) + 1
      candidate = lastRunAtMs + steps * intervalMs
    }
  } else {
    candidate = nowMs + intervalMs
  }
  // 跳过静默时段（最多向前探测 24 小时）
  for (let i = 0; i < 48; i += 1) {
    const h = hourOfDayInZone(candidate, timeZone)
    if (!isInQuietHours(h, cfg.quietHoursStart, cfg.quietHoursEnd)) {
      return new Date(candidate).toISOString()
    }
    candidate += Math.min(intervalMs, 3_600_000)
  }
  return new Date(candidate).toISOString()
}

export function normalizeCallbackStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (!s) return null
  if (['in_progress', 'working', 'running', 'active', 'started', 'progress'].includes(s)) return 'in_progress'
  if (['waiting', 'waiting_human', 'needs_input', 'paused', 'pending_approval'].includes(s)) return 'waiting'
  if (['blocked', 'stalled'].includes(s)) return 'blocked'
  if (['reviewable', 'ready_for_review', 'review'].includes(s)) return 'reviewable'
  if (['failed', 'error', 'errored'].includes(s)) return 'failed'
  if (['done', 'completed', 'complete', 'success', 'succeeded', 'resolved', 'finished'].includes(s)) return 'done'
  if (['cancelled', 'canceled', 'aborted'].includes(s)) return 'cancelled'
  if (['open', 'todo', 'pending'].includes(s)) return 'open'
  if (['snoozed', 'deferred'].includes(s)) return 'snoozed'
  return null
}

function progressPercentFrom(progressPercent, todoProgress) {
  if (progressPercent !== null && progressPercent !== undefined && Number.isFinite(Number(progressPercent))) {
    return Math.max(0, Math.min(100, Math.round(Number(progressPercent))))
  }
  if (todoProgress && Number(todoProgress.total) > 0) {
    const completed = Math.max(0, Number(todoProgress.completed) || 0)
    const total = Math.max(1, Number(todoProgress.total))
    return Math.max(0, Math.min(100, Math.round((completed / total) * 100)))
  }
  return null
}

function normalizeTodoProgress(raw) {
  if (!raw || typeof raw !== 'object') return null
  const total = Number(raw.total)
  const completed = Number(raw.completed)
  if (!Number.isFinite(total) || total <= 0) return null
  return {
    completed: Math.max(0, Math.min(total, Number.isFinite(completed) ? Math.round(completed) : 0)),
    total: Math.max(1, Math.round(total)),
    ...(raw.current ? { current: clip(raw.current, 100) } : {}),
  }
}

function ticketStatusToTodo(ticket) {
  switch (ticket.status) {
    case 'queued':
      return { bucket: 'in_progress', status: 'in_progress', needsAttention: false, phase: '排队启动中' }
    case 'working':
      return {
        bucket: 'in_progress',
        status: 'in_progress',
        needsAttention: false,
        phase: WORKER_PHASE_LABELS[ticket.livePhase ?? ticket.workingPhase] ?? clip(ticket.livePhase ?? ticket.workingPhase ?? '推进中', 80),
      }
    case 'waiting_human':
      return {
        bucket: 'in_progress',
        status: 'waiting',
        needsAttention: true,
        phase: ticket.waitReason === 'approval' ? '等待审批'
          : ticket.waitReason === 'question' ? '等待你回答'
          : ticket.waitReason === 'stalled' ? '疑似卡住待确认'
          : '等待你拍板',
      }
    case 'reviewable':
      return { bucket: 'done', status: 'done', needsAttention: false, phase: '已完成' }
    case 'failed':
      return { bucket: 'in_progress', status: 'failed', needsAttention: true, phase: '执行异常' }
    case 'done':
      return { bucket: 'done', status: 'done', needsAttention: false, phase: '已验收闭环' }
    case 'cancelled':
      return { bucket: 'done', status: 'cancelled', needsAttention: false, phase: '已取消' }
    default:
      return { bucket: 'in_progress', status: 'in_progress', needsAttention: false, phase: '推进中' }
  }
}

export function createDailyTodoEngine({
  ctx = null,
  store,
  telemetry = null,
  capture = null,
  orchestrator = null,
  resolveAssistantWorkspace = () => '',
  resolveAnalysisWorkspace = () => '',
  resolveRoutineWorkspace = () => '',
  onPetNotice = null,
  onChanged = () => {},
  logger = console,
  now = () => Date.now(),
  startupCatchupDelayMs = 1_500,
  sessionFlushThrottleMs = DEFAULT_SESSION_THROTTLE_MS,
  routineTurnTimeoutMs = DEFAULT_ROUTINE_TIMEOUT_MS,
} = {}) {
  if (!store) throw new Error('createDailyTodoEngine 需要 store')

  const service = (name) => readService(ctx, name) ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()

  let started = false
  let stopped = false
  let tickTimer = null
  let startupTimer = null
  let eventDispose = null
  let runningPromise = null
  let lastSyncedDay = null
  let routineInstructionsSyncedDir = ''

  // 通道 2（手开活跃 DSH 会话）内存态与节流刷新
  const sessionLive = new Map() // sid -> { title, cwd, status, phaseText, todoProgress, progressPercent, needsAttention, waitReason, lastEventMs, lastFlushMs, timer, titleFetched }
  // 动态计划 & 助理每日代办并发保护与隔离会话追踪
  const activePlanPromises = new Map() // templateId -> Promise
  const activeRoutinePromises = new Map() // templateId -> Promise
  const activeRoutineSessions = new Map() // sessionId -> { runId, templateId, todoId, templateTitle, notifyPolicy, explicitCallbackPercent, callbackOutput, cancel }

  function settingsNow() {
    const s = store.settings()
    return {
      ...s,
      dailyTodo: {
        enabled: true,
        intervalMinutes: 60,
        quietHoursStart: null,
        quietHoursEnd: null,
        carryOverManual: true,
        trackActiveSessions: true,
        ...(s?.dailyTodo ?? {}),
      },
    }
  }

  function currentDay(ms = now()) {
    return dayKeyInZone(ms, settingsNow().timezone || systemTimeZone())
  }

  function currentHourSlot(ms = now()) {
    return hourSlotInZone(ms, settingsNow().timezone || systemTimeZone())
  }

  function dayOfIso(isoStr) {
    if (!isoStr) return null
    const parsed = Date.parse(isoStr)
    if (!Number.isFinite(parsed)) return null
    return dayKeyInZone(parsed, settingsNow().timezone || systemTimeZone())
  }

  // ------------------------------------------------------------ 通道 1：受管工单实时投影

  function projectTicketToTodo(ticket, { day = currentDay(), recordCallback = true, notify = true } = {}) {
    if (!ticket || !ticket.ticketId) return null
    const mapped = ticketStatusToTodo(ticket)
    const at = ticket.updatedAt || ticket.lastActivityAt || iso()
    const isCompletedTicket = ticket.status === 'done' || ticket.status === 'reviewable'
    const resolvedCompletedAt = ticket.status === 'done'
      ? (ticket.completedAt || ticket.lastActivityAt || ticket.updatedAt || at)
      : ticket.status === 'reviewable'
        ? (ticket.lastActivityAt || ticket.updatedAt || at)
        : null
    const completedDay = resolvedCompletedAt ? dayOfIso(resolvedCompletedAt) : dayOfIso(at)
    const existing = store.findDailyTodoByKey({ ticketId: ticket.ticketId, includeDeleted: true })

    // 取消工单：若已有投影则软删隐藏，不占「今天已完成」
    if (ticket.status === 'cancelled') {
      if (existing && (!existing.deleted || existing.status !== 'cancelled')) {
        const updated = store.updateDailyTodo(existing.todoId, {
          status: 'cancelled',
          deleted: true,
          needsAttention: false,
          waitReason: null,
          lastCallbackAt: at,
        }, { bumpRev: notify })
        if (notify) onChanged({ kind: 'ticket', todoId: updated?.todoId })
        return updated
      }
      return existing
    }

    // 已完成/已交付工单：只投影今天完成的或已有对应记录的工单
    if (isCompletedTicket && !existing && completedDay !== day) {
      return null
    }

    const todoProg = normalizeTodoProgress(ticket.todoProgress)
    const headline = clip(
      ticket.lastReport?.headline
        || ticket.errorMessage
        || (todoProg?.current ? `${todoProg.completed}/${todoProg.total} · ${todoProg.current}` : '')
        || ticket.objective
        || '',
      MAX_SUMMARY_LEN,
    )
    const phaseText = todoProg?.current && ticket.status === 'working'
      ? clip(`${todoProg.completed}/${todoProg.total} · ${todoProg.current}`, 120)
      : mapped.phase
    const progressPercent = isCompletedTicket
      ? 100
      : progressPercentFrom(null, todoProg)
    const nextDay = isCompletedTicket
      ? (completedDay || day)
      : (existing?.bucket === 'done' ? day : (existing?.day || day))
    const nextWaitReason = isCompletedTicket ? null : (ticket.waitReason ?? null)
    const nextCompletedAt = isCompletedTicket ? resolvedCompletedAt : null

    let todo
    if (!existing) {
      todo = store.createDailyTodo({
        day: nextDay,
        bucket: mapped.bucket,
        origin: 'ticket',
        title: clip(ticket.title, MAX_TITLE_LEN),
        summary: headline,
        priority: ticket.priority > 0 ? Math.min(3, ticket.priority + 1) : (mapped.needsAttention ? 3 : 2),
        status: mapped.status,
        phaseText,
        progressPercent,
        todoProgress: todoProg,
        needsAttention: mapped.needsAttention,
        waitReason: nextWaitReason,
        matterId: ticket.matterId ?? null,
        ticketId: ticket.ticketId,
        sessionId: ticket.activeSessionId ?? null,
        workspacePath: ticket.workspaceRoot ?? null,
        callbackKey: `tk:${ticket.ticketId}`,
        sourceRef: `ticket:${ticket.ticketId}`,
        metadata: {
          workspaceName: ticket.workspaceName || workspaceNameOf(ticket.workspaceRoot),
          isolationMode: ticket.isolationMode ?? 'shared',
          worktreeBranch: ticket.worktreeBranch ?? null,
          ticketStatus: ticket.status,
          ticketVersion: ticket.version ?? 1,
        },
        lastCallbackAt: at,
        completedAt: nextCompletedAt,
      }, { bumpRev: notify })
    } else {
      // 防止旧版本事件回退已更新的工单状态
      const prevTicketVer = Number(existing.metadata?.ticketVersion ?? 0)
      const incomingVer = Number(ticket.version ?? 0)
      const sameProgress = JSON.stringify(existing.todoProgress ?? null) === JSON.stringify(todoProg ?? null)
      if (incomingVer > 0 && prevTicketVer > incomingVer && sameProgress) {
        return existing
      }
      const changed = (
        existing.deleted
        || existing.bucket !== mapped.bucket
        || existing.status !== mapped.status
        || existing.title !== clip(ticket.title, MAX_TITLE_LEN)
        || existing.summary !== headline
        || existing.phaseText !== phaseText
        || existing.progressPercent !== progressPercent
        || !sameProgress
        || existing.needsAttention !== mapped.needsAttention
        || existing.waitReason !== nextWaitReason
        || existing.sessionId !== (ticket.activeSessionId ?? null)
        || existing.day !== nextDay
        || (existing.completedAt ?? null) !== nextCompletedAt
        || existing.metadata?.ticketStatus !== ticket.status
      )
      if (!changed) return existing
      todo = store.updateDailyTodo(existing.todoId, {
        day: nextDay,
        bucket: mapped.bucket,
        origin: 'ticket',
        title: clip(ticket.title, MAX_TITLE_LEN),
        summary: headline,
        status: mapped.status,
        phaseText,
        progressPercent,
        todoProgress: todoProg,
        needsAttention: mapped.needsAttention,
        waitReason: nextWaitReason,
        matterId: ticket.matterId ?? existing.matterId,
        sessionId: ticket.activeSessionId ?? existing.sessionId,
        workspacePath: ticket.workspaceRoot ?? existing.workspacePath,
        deleted: false,
        metadata: {
          workspaceName: ticket.workspaceName || workspaceNameOf(ticket.workspaceRoot),
          isolationMode: ticket.isolationMode ?? 'shared',
          worktreeBranch: ticket.worktreeBranch ?? null,
          ticketStatus: ticket.status,
          ticketVersion: incomingVer || prevTicketVer,
        },
        lastCallbackAt: at,
        completedAt: nextCompletedAt,
      }, { bumpRev: notify })
    }

    if (recordCallback && todo) {
      const eventKey = `tk:${ticket.ticketId}:v${ticket.version ?? 0}:r${ticket.lastReportSeq ?? 0}:${mapped.status}:${todoProg ? `${todoProg.completed}/${todoProg.total}` : ''}`
      try {
        store.appendDailyTodoCallback({
          eventKey,
          todoId: todo.todoId,
          channel: 'ticket',
          actor: 'orchestrator',
          status: mapped.status,
          phaseText,
          progressPercent,
          todoProgress: todoProg,
          summary: headline,
          needsAttention: mapped.needsAttention,
          waitReason: ticket.waitReason ?? null,
          payload: { ticketId: ticket.ticketId, ticketStatus: ticket.status, version: ticket.version },
          createdAt: at,
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 记录工单回调审计跳过: ${err?.message ?? err}`)
      }
    }
    if (notify) onChanged({ kind: 'ticket', todoId: todo?.todoId, ticketId: ticket.ticketId })
    return todo
  }

  function onTicketChanged(ticketOrNull = null) {
    try {
      const day = currentDay()
      if (ticketOrNull && ticketOrNull.ticketId) {
        projectTicketToTodo(ticketOrNull, { day, recordCallback: true, notify: true })
        return
      }
      const list = orchestrator?.listTickets?.({ limit: 200 })?.tickets ?? store.listOrchTickets({ limit: 200 })
      for (const tk of list) {
        projectTicketToTodo(tk, { day, recordCallback: true, notify: false })
      }
      onChanged({ kind: 'ticket_sync' })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 同步受管工单到今日推进项失败: ${err?.message ?? err}`)
    }
  }

  // ------------------------------------------------------------ 通道 2：手开活跃 DSH 会话实时追踪（0 LLM）

  function isSessionEligibleForTracking(session, cfg = settingsNow()) {
    if (cfg.dailyTodo?.trackActiveSessions === false) return { ok: false, reason: 'tracking_disabled' }
    if (!session) return { ok: false, reason: 'missing_session' }
    const header = session?.header ?? session
    const sid = sessionIdOf(session)
    if (!sid || sid === 'unknown-session') return { ok: false, reason: 'missing_id' }
    if (isSubagent(session)) return { ok: false, reason: 'subagent' }

    // 已绑定受管工单的会话由通道 1 负责，通道 2 必须跳过防重复
    if (orchestrator?.isManagedWorkerSession?.(sid) || store.getOrchTicketBySession?.(sid)) {
      return { ok: false, reason: 'managed_worker_ticket' }
    }
    // 助理每日代办隔离会话由代办引擎自身实时追踪，通道 2 必须跳过防重复
    if (activeRoutineSessions.has(sid) || store.isRoutineSessionId?.(sid)) {
      return { ok: false, reason: 'routine_session' }
    }

    // 职责分层：实时推进区（0-LLM 运行态）与 L1/L2 记忆采集白名单（workspacePaths）彻底解耦。
    // 与桌面宠物一致，仅永久硬排除内部隐藏/专属/分析/代办会话与 subagent；其余任意目录的真实活跃工作会话一律进入推进区。
    const cwd = header?.cwd ?? session?.cwd ?? session?.context?.cwd ?? ''
    if (header?.origin === 'subagent') return { ok: false, reason: 'subagent' }

    const bindId = store.binding?.()?.sessionId
    if (bindId && String(bindId) === sid) return { ok: false, reason: 'bound_assistant_session' }
    const analysisMeta = store.getMeta?.(ANALYSIS_SESSION_META_KEY, null)
    if (analysisMeta?.sessionId && String(analysisMeta.sessionId) === sid) return { ok: false, reason: 'analysis_session' }

    const pathOpts = { resolveReal: true, logger }
    const normCwd = normalizePathForCompare(cwd, pathOpts)
    const assistantDir = normalizePathForCompare(
      resolveAssistantWorkspace() || capture?.resolveAssistantWorkspace?.() || '',
      pathOpts,
    )
    if (assistantDir && isPathInside(normCwd, assistantDir, pathOpts)) return { ok: false, reason: 'assistant_workspace' }
    if (normCwd && (basenameForDisplay(normCwd) === HIDDEN_ASSISTANT_DIR_NAME || normCwd.includes(`/${HIDDEN_ASSISTANT_DIR_NAME}/`))) {
      return { ok: false, reason: 'assistant_workspace' }
    }

    const analysisDir = normalizePathForCompare(
      resolveAnalysisWorkspace() || capture?.resolveAnalysisWorkspace?.() || analysisMeta?.cwd || '',
      pathOpts,
    )
    if (analysisDir && isPathInside(normCwd, analysisDir, pathOpts)) return { ok: false, reason: 'analysis_workspace' }
    if (normCwd && (basenameForDisplay(normCwd) === HIDDEN_ANALYSIS_DIR_NAME || normCwd.includes(`/${HIDDEN_ANALYSIS_DIR_NAME}/`))) {
      return { ok: false, reason: 'analysis_workspace' }
    }

    const routineDir = normalizePathForCompare(
      resolveRoutineWorkspace() || capture?.resolveRoutineWorkspace?.() || '',
      pathOpts,
    )
    if (routineDir && isPathInside(normCwd, routineDir, pathOpts)) return { ok: false, reason: 'routine_workspace' }
    if (normCwd && (basenameForDisplay(normCwd) === HIDDEN_ROUTINE_DIR_NAME || normCwd.includes(`/${HIDDEN_ROUTINE_DIR_NAME}/`))) {
      return { ok: false, reason: 'routine_workspace' }
    }

    return { ok: true, reason: 'allowed' }
  }

  function flushSessionState(sid, { eventKey = null, eventKind = null } = {}) {
    const entry = sessionLive.get(sid)
    if (!entry) return null
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    const at = iso(entry.lastEventMs || now())
    const day = dayKeyInZone(entry.lastEventMs || now(), settingsNow().timezone || systemTimeZone())
    const existing = store.findDailyTodoByKey({ sessionId: sid, includeDeleted: true })
    const wsName = workspaceNameOf(entry.cwd)
    const fallbackTitle = clip(entry.title || (wsName ? `${wsName} 会话` : `工作会话 ${sid.slice(0, 8)}`), MAX_TITLE_LEN)
    const targetBucket = entry.bucket === 'done' || entry.status === 'done' ? 'done' : 'in_progress'
    const isDone = targetBucket === 'done'
    const targetStatus = isDone ? 'done' : entry.status
    const targetNeedsAttention = isDone ? false : Boolean(entry.needsAttention)
    const targetWaitReason = isDone ? null : (entry.waitReason ?? null)
    const progressPercent = isDone ? 100 : progressPercentFrom(entry.progressPercent, entry.todoProgress)

    let todo
    if (!existing) {
      todo = store.createDailyTodo({
        day,
        bucket: targetBucket,
        origin: 'session',
        title: fallbackTitle,
        summary: clip(entry.summary || entry.phaseText || '', MAX_SUMMARY_LEN),
        priority: targetNeedsAttention ? 3 : 1,
        status: targetStatus,
        phaseText: entry.phaseText,
        progressPercent,
        todoProgress: entry.todoProgress,
        needsAttention: targetNeedsAttention,
        waitReason: targetWaitReason,
        sessionId: sid,
        workspacePath: entry.cwd || null,
        callbackKey: `sess:${sid}`,
        sourceRef: `session:${sid}`,
        metadata: {
          workspaceName: wsName,
          lastEventKind: eventKind,
        },
        lastCallbackAt: at,
        completedAt: isDone ? at : null,
      }, { bumpRev: true })
    } else {
      // 如果已完成或删除，仅当新回合开始（turn/start / user/message）或需要审批/阻塞/异常时才重新浮起到推进区
      const reopen = eventKind === SessionEventKind.TURN_START
        || eventKind === SessionEventKind.USER_MESSAGE
        || eventKind === SessionEventKind.APPROVAL_ASKED
        || (!isDone && targetNeedsAttention)
      if ((existing.deleted || existing.bucket === 'done') && !reopen) {
        return existing
      }
      const nextTitle = existing.userLocked ? existing.title : (entry.title ? clip(entry.title, MAX_TITLE_LEN) : existing.title)
      const nextTodoProgress = entry.todoProgress ?? (existing.bucket === 'done' ? null : existing.todoProgress)
      todo = store.updateDailyTodo(existing.todoId, {
        day: (existing.bucket === 'done' || isDone) ? day : existing.day,
        bucket: targetBucket,
        deleted: false,
        title: nextTitle,
        summary: clip(entry.summary || entry.phaseText || existing.summary, MAX_SUMMARY_LEN),
        status: targetStatus,
        phaseText: entry.phaseText,
        progressPercent,
        todoProgress: nextTodoProgress,
        needsAttention: targetNeedsAttention,
        waitReason: targetWaitReason,
        workspacePath: entry.cwd || existing.workspacePath,
        completedAt: isDone ? at : null,
        metadata: {
          workspaceName: wsName || existing.metadata?.workspaceName || '',
          lastEventKind: eventKind,
        },
        lastCallbackAt: at,
      }, { bumpRev: true })
    }

    entry.lastFlushMs = now()
    if (todo) {
      const cbKey = eventKey || `sess:${sid}:${eventKind || 'upd'}:${entry.lastSeq ?? entry.lastEventMs}`
      try {
        store.appendDailyTodoCallback({
          eventKey: cbKey,
          todoId: todo.todoId,
          channel: 'session',
          actor: 'session_event',
          status: targetStatus,
          phaseText: entry.phaseText,
          progressPercent,
          todoProgress: entry.todoProgress,
          summary: entry.summary || entry.phaseText,
          needsAttention: targetNeedsAttention,
          waitReason: targetWaitReason,
          payload: { sessionId: sid, eventKind, seq: entry.lastSeq ?? null },
          createdAt: at,
        })
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 记录会话回调审计跳过: ${err?.message ?? err}`)
      }
      onChanged({ kind: 'session', todoId: todo.todoId, sessionId: sid })
    }

    // 异步懒拉一次可读会话标题（0 LLM，不覆盖 userLocked）
    if (!entry.titleFetched) {
      entry.titleFetched = true
      const q = service('sessionQuery')
      if (q && typeof q.readTitle === 'function') {
        void Promise.resolve(q.readTitle(sid)).then((res) => {
          const resolvedTitle = clip(res?.title ?? res?.value?.title ?? '', MAX_TITLE_LEN)
          if (!resolvedTitle) return
          entry.title = resolvedTitle
          const cur = store.findDailyTodoByKey({ sessionId: sid })
          if (cur && !cur.userLocked && cur.title !== resolvedTitle) {
            store.updateDailyTodo(cur.todoId, { title: resolvedTitle }, { bumpRev: true })
            onChanged({ kind: 'session_title', todoId: cur.todoId, sessionId: sid })
          }
        }).catch((err) => {
          logger?.debug?.(`dsh-assistant: 拉取活跃会话标题跳过(${sid}): ${err?.message ?? err}`)
        })
      }
    }
    return todo
  }

  function handleSessionEvent(session, rawEvent) {
    if (stopped) return
    const check = isSessionEligibleForTracking(session)
    if (!check.ok) return

    const norm = normalizeSessionEvent(rawEvent)
    if (!norm) return

    const sid = sessionIdOf(session)
    const header = session?.header ?? session
    const cwd = header?.cwd ?? session?.cwd ?? session?.context?.cwd ?? ''
    const rawTitle = session?.title ?? header?.title ?? ''
    const curMs = now()
    const entry = sessionLive.get(sid) ?? {
      title: clip(rawTitle, MAX_TITLE_LEN) || (projectName(session, rawEvent, { maxLength: 32 }) ? `${projectName(session, rawEvent, { maxLength: 32 })} 会话` : ''),
      cwd,
      bucket: 'in_progress',
      status: 'in_progress',
      phaseText: '推进中',
      summary: '',
      todoProgress: null,
      progressPercent: null,
      needsAttention: false,
      waitReason: null,
      lastEventMs: curMs,
      lastFlushMs: 0,
      lastSeq: 0,
      timer: null,
      titleFetched: Boolean(rawTitle),
    }

    if (cwd) entry.cwd = cwd
    if (rawTitle && !entry.title) entry.title = clip(rawTitle, MAX_TITLE_LEN)
    entry.lastEventMs = curMs
    if (Number.isFinite(norm.seq) && norm.seq > 0) entry.lastSeq = norm.seq

    let immediate = false
    let tracked = true

    switch (norm.kind) {
      case SessionEventKind.TURN_START:
        if (entry.bucket === 'done' || entry.status === 'done') {
          entry.progressPercent = null
          entry.todoProgress = null
        }
        entry.bucket = 'in_progress'
        entry.status = 'in_progress'
        entry.phaseText = '思考处理中'
        entry.needsAttention = false
        entry.waitReason = null
        immediate = true
        break
      case SessionEventKind.TODO_WRITE:
        if (norm.progress) {
          entry.bucket = 'in_progress'
          entry.todoProgress = normalizeTodoProgress(norm.progress)
          entry.progressPercent = progressPercentFrom(null, entry.todoProgress)
          entry.phaseText = entry.todoProgress?.current
            ? clip(`${entry.todoProgress.completed}/${entry.todoProgress.total} · ${entry.todoProgress.current}`, 120)
            : `${entry.todoProgress.completed}/${entry.todoProgress.total}`
          entry.summary = entry.phaseText
          entry.status = 'in_progress'
          immediate = true
        } else {
          tracked = false
        }
        break
      case SessionEventKind.TOOL_CALL:
        entry.bucket = 'in_progress'
        if (norm.asksUser) {
          entry.status = 'waiting'
          entry.needsAttention = true
          entry.waitReason = 'question'
          entry.phaseText = clip(`等待你回答（${norm.tool || '提问'}）`, 100)
          entry.summary = entry.phaseText
          immediate = true
        } else {
          const activity = classifyTool(norm.tool)
          entry.status = 'in_progress'
          entry.needsAttention = false
          entry.waitReason = null
          entry.phaseText = TOOL_ACTIVITY_LABELS[activity] ?? '调用工具中'
          // 首次或超过节流间隔立即刷，其余节流合批
          immediate = entry.lastFlushMs === 0 || (curMs - entry.lastFlushMs) >= sessionFlushThrottleMs
        }
        break
      case SessionEventKind.APPROVAL_ASKED:
        entry.bucket = 'in_progress'
        entry.status = 'waiting'
        entry.needsAttention = true
        entry.waitReason = 'approval'
        entry.phaseText = clip(`等待审批（${norm.tool || '工具调用'}）`, 100)
        entry.summary = entry.phaseText
        immediate = true
        break
      case SessionEventKind.APPROVAL_DECIDED:
      case SessionEventKind.USER_MESSAGE:
        if (entry.bucket === 'done' || entry.status === 'done') {
          entry.progressPercent = null
          entry.todoProgress = null
        }
        entry.bucket = 'in_progress'
        entry.status = 'in_progress'
        entry.needsAttention = false
        entry.waitReason = null
        entry.phaseText = '继续推进中'
        immediate = true
        break
      case SessionEventKind.TURN_END:
        if (norm.result === TurnEndKind.BLOCKED) {
          entry.bucket = 'in_progress'
          entry.status = 'waiting'
          entry.needsAttention = true
          entry.waitReason = 'blocked'
          entry.phaseText = '等待你的进一步指示'
        } else if (norm.result === TurnEndKind.FAILED || norm.result === TurnEndKind.MAX_TOKENS) {
          entry.bucket = 'in_progress'
          entry.status = 'failed'
          entry.needsAttention = true
          entry.waitReason = norm.result
          entry.phaseText = norm.result === TurnEndKind.MAX_TOKENS ? '达到输出上限中断' : '回合异常终止'
        } else if (norm.result === TurnEndKind.ABORTED) {
          entry.bucket = 'done'
          entry.status = 'done'
          entry.needsAttention = false
          entry.waitReason = null
          entry.progressPercent = 100
          entry.phaseText = '本轮已中止'
        } else {
          // completed：直接自动下沉至下方「今天已完成的工作」，无需用户手动确认；后续发新消息自动浮回推进区
          entry.bucket = 'done'
          entry.status = 'done'
          entry.needsAttention = false
          entry.waitReason = null
          entry.progressPercent = 100
          entry.phaseText = '本轮已完成'
        }
        entry.summary = entry.phaseText
        immediate = true
        break
      default:
        tracked = false
        break
    }

    if (!tracked) return
    sessionLive.set(sid, entry)

    const eventKey = norm.seq > 0 ? `sess:${sid}:${norm.kind}:${norm.seq}` : null
    if (immediate || sessionFlushThrottleMs <= 0) {
      flushSessionState(sid, { eventKey, eventKind: norm.kind })
    } else if (!entry.timer) {
      const waitMs = Math.max(50, sessionFlushThrottleMs - (curMs - entry.lastFlushMs))
      entry.timer = setTimeout(() => {
        entry.timer = null
        if (!stopped) flushSessionState(sid, { eventKind: norm.kind })
      }, waitMs)
      entry.timer.unref?.()
    }
  }

  // ------------------------------------------------------------ 通道 3：外部 Webhook / Agent 工具实时回调

  function receiveCallback(input = {}, { todoId = null, channel = 'webhook', actor = 'external', sessionId = null } = {}) {
    if (!input || typeof input !== 'object') throw todoError('INVALID_ARGUMENT', '回调参数必须是对象')
    const at = iso()
    const day = currentDay()
    const eventKey = input.eventKey ? String(input.eventKey).trim().slice(0, 160) : null
    const routineCtx = sessionId ? activeRoutineSessions.get(String(sessionId)) : null
    const resolvedTodoId = todoId
      ? String(todoId).trim()
      : (input.todoId ? String(input.todoId).trim() : (routineCtx?.todoId ?? null))
    const callbackKey = input.callbackKey ? String(input.callbackKey).trim().slice(0, 160) : null
    const externalRef = input.externalRef ? String(input.externalRef).trim().slice(0, 160) : null
    const runId = input.runId ? String(input.runId).trim().slice(0, 160) : null

    return store.withImmediateTx(() => {
      // 1) eventKey 幂等去重
      if (eventKey) {
        const dup = store.getDailyTodoCallbackByEventKey(eventKey)
        if (dup) {
          const curTodo = store.getDailyTodo(dup.todoId)
          return { ok: true, replayed: true, todo: curTodo, callback: dup }
        }
      }

      // 2) 路由查找目标 Todo
      let target = store.findDailyTodoByKey({
        todoId: resolvedTodoId,
        runId,
        callbackKey,
        externalRef,
        includeDeleted: false,
      })
      if (!target && sessionId) {
        target = store.findDailyTodoByKey({ sessionId: String(sessionId), origin: 'assistant_routine', includeDeleted: false })
      }

      const normStatus = normalizeCallbackStatus(input.status)
      const phaseText = input.phase !== undefined || input.phaseText !== undefined
        ? clip(input.phase ?? input.phaseText ?? '', 140) || null
        : undefined
      const todoProgress = input.todoProgress !== undefined ? normalizeTodoProgress(input.todoProgress) : undefined
      const progressPercent = (input.progressPercent !== undefined || todoProgress !== undefined)
        ? progressPercentFrom(input.progressPercent, todoProgress)
        : undefined
      const summary = input.summary !== undefined || input.headline !== undefined || input.message !== undefined
        ? clip(input.summary ?? input.headline ?? input.message ?? '', MAX_SUMMARY_LEN)
        : undefined
      const waitReason = input.waitReason !== undefined ? (clip(input.waitReason, 80) || null) : undefined

      if (!target) {
        if (!input.autoCreate) {
          throw todoError('TODO_NOT_FOUND', '未找到匹配的推进项（可传 autoCreate: true 自动创建）', 404)
        }
        const title = clip(input.title || externalRef || callbackKey || '外部推进任务', MAX_TITLE_LEN)
        const initialStatus = normStatus || 'in_progress'
        const isDone = initialStatus === 'done' || initialStatus === 'reviewable'
        const isCancelled = initialStatus === 'cancelled'
        const effectiveStatus = isDone ? 'done' : initialStatus
        const autoAttention = isDone || isCancelled
          ? false
          : (input.needsAttention !== undefined
            ? Boolean(input.needsAttention)
            : ['waiting', 'blocked', 'failed'].includes(initialStatus))
        target = store.createDailyTodo({
          day,
          bucket: isDone ? 'done' : 'in_progress',
          origin: 'external',
          title,
          summary: summary ?? (phaseText || ''),
          priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : (autoAttention ? 3 : 2),
          status: effectiveStatus,
          phaseText: phaseText ?? (isDone ? '已完成' : '推进中'),
          progressPercent: isDone ? 100 : (progressPercent ?? null),
          todoProgress: todoProgress ?? null,
          needsAttention: autoAttention,
          waitReason: isDone || isCancelled ? null : (waitReason ?? null),
          matterId: input.matterId || null,
          workspacePath: input.workspacePath || null,
          callbackKey: callbackKey || undefined,
          externalRef: externalRef || null,
          deleted: isCancelled,
          lastCallbackAt: at,
          completedAt: isDone ? at : null,
          metadata: {
            ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
            workspaceName: input.workspacePath ? workspaceNameOf(input.workspacePath) : undefined,
          },
        }, { bumpRev: false })
      } else {
        const activeCtx = routineCtx ?? (target.sessionId ? activeRoutineSessions.get(String(target.sessionId)) : null)
        if (activeCtx) {
          if (progressPercent !== undefined) activeCtx.explicitCallbackPercent = true
          if (
            input.hasNewFindings !== undefined
            || input.reportMarkdown !== undefined
            || Array.isArray(input.items)
            || Array.isArray(input.newSeenKeys)
          ) {
            activeCtx.callbackOutput = {
              ...(activeCtx.callbackOutput ?? {}),
              ...(input.hasNewFindings !== undefined ? { hasNewFindings: Boolean(input.hasNewFindings) } : {}),
              ...(input.headline !== undefined || input.summary !== undefined ? { headline: clip(input.headline ?? input.summary, MAX_SUMMARY_LEN) } : {}),
              ...(input.reportMarkdown !== undefined ? { reportMarkdown: String(input.reportMarkdown) } : {}),
              ...(Array.isArray(input.items) ? { items: input.items } : {}),
              ...(Array.isArray(input.newSeenKeys) ? { newSeenKeys: input.newSeenKeys } : {}),
            }
          }
        }

        const nextStatus = normStatus || (target.status === 'open' ? 'in_progress' : target.status)
        const wantsDone = nextStatus === 'done' || nextStatus === 'reviewable'
        const deferDoneToTurnEnd = Boolean(activeCtx && wantsDone)
        const isDone = wantsDone && !deferDoneToTurnEnd
        const isCancelled = nextStatus === 'cancelled'
        const nextBucket = isDone ? 'done' : (isCancelled ? target.bucket : 'in_progress')
        const nextAttention = isDone || isCancelled
          ? false
          : (input.needsAttention !== undefined
            ? Boolean(input.needsAttention)
            : ['waiting', 'blocked', 'failed'].includes(nextStatus))
        const nextPercent = isDone
          ? 100
          : (deferDoneToTurnEnd ? 95 : (progressPercent !== undefined ? progressPercent : target.progressPercent))
        const extraMeta = {
          ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
          ...(input.hasNewFindings !== undefined ? { hasNewFindings: Boolean(input.hasNewFindings) } : {}),
          ...(input.reportMarkdown !== undefined ? { reportMarkdown: String(input.reportMarkdown).slice(0, 50_000) } : {}),
          ...(Array.isArray(input.items) ? { items: normalizeRoutineItems(input.items) } : {}),
        }

        target = store.updateDailyTodo(target.todoId, {
          day: isDone ? day : target.day,
          bucket: nextBucket,
          status: deferDoneToTurnEnd ? 'in_progress' : (isDone ? 'done' : nextStatus),
          ...(input.title ? { title: clip(input.title, MAX_TITLE_LEN) } : {}),
          ...(phaseText !== undefined ? { phaseText } : (isDone ? { phaseText: '已完成' } : (deferDoneToTurnEnd ? { phaseText: '整理结构化报告中' } : {}))),
          ...(todoProgress !== undefined ? { todoProgress } : {}),
          progressPercent: nextPercent,
          ...(summary !== undefined ? { summary } : {}),
          needsAttention: nextAttention,
          waitReason: isDone || isCancelled ? null : (waitReason !== undefined ? waitReason : (nextAttention ? target.waitReason : null)),
          deleted: isCancelled ? true : false,
          lastCallbackAt: at,
          completedAt: isDone ? at : null,
          ...(Object.keys(extraMeta).length ? { metadata: extraMeta } : {}),
        }, { bumpRev: false })
      }

      const { callback } = store.appendDailyTodoCallback({
        eventKey,
        todoId: target.todoId,
        channel,
        actor,
        status: target.status,
        phaseText: target.phaseText,
        progressPercent: target.progressPercent,
        todoProgress: target.todoProgress,
        summary: target.summary,
        needsAttention: target.needsAttention,
        waitReason: target.waitReason,
        payload: input,
        createdAt: at,
      })

      store.bumpRevision()
      return { ok: true, replayed: false, todo: target, callback }
    })
  }

  function receiveCallbackAndNotify(input = {}, opts = {}) {
    const res = receiveCallback(input, opts)
    if (!res.replayed) onChanged({ kind: 'callback', todoId: res.todo?.todoId, channel: opts.channel ?? 'webhook' })
    return res
  }

  // ------------------------------------------------------------ 确定性前置同步（0 LLM）

  function reconcileLegacyReviewableTodos({ day = currentDay(), at = iso() } = {}) {
    let migrated = 0
    const legacyInProgress = store.listDailyTodos({
      day,
      bucket: 'in_progress',
      includeCrossDayInProgress: true,
      limit: 400,
    })
    for (const item of legacyInProgress) {
      if (item.status !== 'reviewable') continue
      const doneAt = item.completedAt || item.lastCallbackAt || item.updatedAt || at
      const doneDay = dayOfIso(doneAt) || item.day || day
      store.updateDailyTodo(item.todoId, {
        day: doneDay,
        bucket: 'done',
        status: 'done',
        needsAttention: false,
        waitReason: null,
        progressPercent: 100,
        phaseText: item.phaseText && item.phaseText !== '可验收'
          ? item.phaseText
          : (item.origin === 'session' ? '本轮已完成' : '已完成'),
        completedAt: doneAt,
      }, { bumpRev: false })
      migrated += 1
    }
    return migrated
  }

  function syncDeterministic({ day = currentDay(), reason = 'sync', seedInitialMatters = true } = {}) {
    const cfg = settingsNow()
    const nowMs = now()
    const at = iso(nowMs)
    let changed = 0

    store.withImmediateTx(() => {
      // 1) 幂等实例化当日启用的主人静态例行模板（仅 owner='user' 且 generationMode='static' 且命中星期；若当日已被用户删除则绝不复活）
      const tz = cfg.timezone || systemTimeZone()
      const todayWeekday = weekdayKeyInZone(nowMs, tz)
      const templates = store.listDailyTodoTemplates({ enabledOnly: true, owner: 'user', generationMode: 'static' })
      for (const tpl of templates) {
        if (!matchesScheduleDay(tpl.scheduleDays, todayWeekday)) continue
        const existing = store.findDailyTodoByKey({ templateId: tpl.templateId, day, origin: 'recurring', includeDeleted: true })
        if (existing) continue
        store.createDailyTodo({
          day,
          bucket: 'daily',
          origin: 'recurring',
          templateId: tpl.templateId,
          title: tpl.title,
          summary: tpl.notes,
          priority: tpl.priority,
          status: 'open',
          domainId: tpl.domainId,
          matterId: tpl.matterId,
          workspacePath: tpl.workspacePath,
          sourceRef: `tpl:${tpl.templateId}`,
          sortOrder: tpl.sortOrder,
          userLocked: false,
          metadata: { templateTitle: tpl.title },
        }, { bumpRev: false })
        changed += 1
      }

      // 2) 未完成手动任务跨日滚存
      if (cfg.dailyTodo?.carryOverManual !== false) {
        const carryItems = store.listCarryOverManualTodos(day)
        for (const prev of carryItems) {
          const snoozedStill = prev.status === 'snoozed' && prev.snoozeUntil && Date.parse(prev.snoozeUntil) > nowMs
          store.updateDailyTodo(prev.todoId, {
            day,
            status: snoozedStill ? 'snoozed' : 'open',
            snoozeUntil: snoozedStill ? prev.snoozeUntil : null,
            metadata: {
              originalDay: prev.metadata?.originalDay ?? prev.day,
              carriedOver: true,
            },
          }, { bumpRev: false })
          changed += 1
        }
      }

      // 3) 唤醒当日已到期的暂缓任务
      const todayAll = store.listDailyTodos({ day, includeDeleted: false, limit: 300 })
      for (const item of todayAll) {
        if (item.status === 'snoozed' && item.snoozeUntil && Date.parse(item.snoozeUntil) <= nowMs) {
          store.updateDailyTodo(item.todoId, { status: 'open', snoozeUntil: null }, { bumpRev: false })
          changed += 1
        }
      }

      // 4) 对账受管工单（含今日已完成/已交付工单）
      const tickets = orchestrator?.listTickets?.({ limit: 200 })?.tickets ?? store.listOrchTickets({ limit: 200 })
      for (const tk of tickets) {
        const before = store.findDailyTodoByKey({ ticketId: tk.ticketId, includeDeleted: true })
        const after = projectTicketToTodo(tk, { day, recordCallback: false, notify: false })
        if (after && (!before || before.version !== after.version)) changed += 1
      }

      // 4b) 存量平滑归位：将历史遗留在 in_progress 且 status=reviewable 的条目无损迁入下方 done
      changed += reconcileLegacyReviewableTodos({ day, at })

      // 5) 对账今日已解决（resolved）L2 事项 → 收入「今天已完成的工作」
      const allMatters = store.listMatters({ activeOnly: false })
      for (const m of allMatters) {
        if (m.lifecycleStatus !== 'resolved') continue
        if (dayOfIso(m.updatedAt) !== day) continue
        const linkedDaily = store.findDailyTodoByKey({ matterId: m.matterId, day, includeDeleted: true })
        if (linkedDaily) {
          if (!linkedDaily.deleted && !linkedDaily.userLocked && linkedDaily.bucket !== 'done') {
            store.updateDailyTodo(linkedDaily.todoId, {
              bucket: 'done',
              status: 'done',
              needsAttention: false,
              progressPercent: 100,
              completedAt: m.updatedAt || at,
            }, { bumpRev: false })
            changed += 1
          }
          continue
        }
        const resolvedRef = `matter_resolved:${m.matterId}`
        const existingDone = store.findDailyTodoByKey({ sourceRef: resolvedRef, day, includeDeleted: true })
        if (!existingDone) {
          store.createDailyTodo({
            day,
            bucket: 'done',
            origin: 'auto_hourly',
            title: clip(m.title, MAX_TITLE_LEN),
            summary: clip(m.summary || '事项已解决', MAX_SUMMARY_LEN),
            priority: 1,
            status: 'done',
            progressPercent: 100,
            matterId: m.matterId,
            domainId: m.domainId ?? null,
            sourceRef: resolvedRef,
            metadata: { resolvedMatter: true },
            completedAt: m.updatedAt || at,
            lastSynthesizedAt: at,
          }, { bumpRev: false })
          changed += 1
        }
      }

      // 6) 若今日尚无自动提炼项且无历史运行记录，仅确定性投影「确实需要主人亲自拍板/有分歧」的 L2 事项（绝不把常规研发项目标题抄进每日任务！）
      if (seedInitialMatters) {
        const hasAuto = store.listDailyTodos({ day, origin: 'auto_hourly', includeDeleted: true, limit: 10 })
          .some((t) => t.bucket === 'daily')
        const hasRun = Boolean(store.latestDailyTodoRun({ day, status: ['completed', 'reused'] }))
        if (!hasAuto && !hasRun) {
          const snapshot = store.latestAttentionSnapshot?.()
          const rankedById = new Map((snapshot?.payload?.ranked ?? []).map((r, idx) => [r.matterId, { ...r, order: idx }]))
          const prefsByMatter = new Map((store.listViewPreferences?.('matter') ?? []).map((p) => [p.targetId, p]))
          const inProgressMatterIds = new Set(
            store.listDailyTodos({ day, bucket: 'in_progress', includeCrossDayInProgress: true, limit: 200 })
              .map((t) => t.matterId)
              .filter(Boolean),
          )
          const decisionMatters = allMatters
            .filter((m) => ['active', 'waiting'].includes(m.lifecycleStatus) && !inProgressMatterIds.has(m.matterId))
            .map((m) => {
              const pref = prefsByMatter.get(m.matterId)
              const snoozeUntil = pref?.snoozeUntil ?? m.snoozeUntil ?? null
              const snoozed = Boolean(snoozeUntil && Date.parse(snoozeUntil) > nowMs)
              const claims = store.listClaims({ subjectKind: 'matter', subjectId: m.matterId })
              const contested = claims.filter((c) => c.status === 'contested').length
              const rank = rankedById.get(m.matterId)
              return {
                matter: m,
                snoozed,
                pinned: Boolean(pref?.pinned ?? m.userOverrides?.pinned),
                contested,
                needsDecision: Boolean(rank?.needsDecision) || contested > 0,
                oneLine: rank?.decisionPrompt || rank?.oneLine || m.summary || '',
                whyNow: rank?.whyNow || '',
                order: rank?.order ?? 999,
              }
            })
            .filter((x) => !x.snoozed && x.needsDecision)
            .sort((a, b) => Number(b.pinned) - Number(a.pinned)
              || b.contested - a.contested
              || a.order - b.order
              || String(b.matter.updatedAt).localeCompare(String(a.matter.updatedAt)))
            .slice(0, 3)

          decisionMatters.forEach((entry, idx) => {
            const m = entry.matter
            const existing = store.findDailyTodoByKey({ matterId: m.matterId, day, includeDeleted: true })
            if (existing) return
            const actionTitle = looksLikeOwnerActionTitle(m.title)
              ? clip(m.title, MAX_TITLE_LEN)
              : clip(`拍板：${m.title}`, MAX_TITLE_LEN)
            store.createDailyTodo({
              day,
              bucket: 'daily',
              origin: 'auto_hourly',
              title: actionTitle,
              summary: clip(entry.oneLine || entry.whyNow || `${m.title}存在待拍板分歧，需你确认`, MAX_SUMMARY_LEN),
              priority: 3,
              status: 'open',
              needsAttention: true,
              matterId: m.matterId,
              domainId: m.domainId ?? null,
              sourceRef: `matter:${m.matterId}`,
              pinned: entry.pinned,
              sortOrder: (idx + 1) * 10,
              lastSynthesizedAt: at,
            }, { bumpRev: false })
            changed += 1
          })
        }
      }

      if (changed > 0) store.bumpRevision()
    })

    lastSyncedDay = day
    return { day, changed, reason }
  }

  // ------------------------------------------------------------ 慢回路：每小时定时重排 + 0-LLM 指纹复用

  function buildSynthesisInput(day) {
    const nowMs = now()
    const cutoffIso = new Date(nowMs - 48 * 3_600_000).toISOString()
    const domainsById = new Map(store.listDomains().map((d) => [d.domainId, d]))
    const snapshot = store.latestAttentionSnapshot?.()
    const rankedById = new Map((snapshot?.payload?.ranked ?? []).map((r, idx) => [r.matterId, { ...r, order: idx }]))

    const inProgressMatterIds = new Set(
      store.listDailyTodos({ day, bucket: 'in_progress', includeCrossDayInProgress: true, limit: 200 })
        .map((t) => t.matterId)
        .filter(Boolean),
    )

    const activeMatters = store.listMatters({ activeOnly: false })
      .filter((m) => ['active', 'waiting'].includes(m.lifecycleStatus))
      .slice(0, 30)
      .map((m) => {
        const claims = store.listClaims({ subjectKind: 'matter', subjectId: m.matterId })
          .filter((c) => !isExcluded(c.status))
          .slice(0, 8)
        const contested = claims.filter((c) => c.status === 'contested')
        const rank = rankedById.get(m.matterId)
        return {
          matterId: m.matterId,
          version: m.version,
          title: m.title,
          status: m.lifecycleStatus,
          domain: m.domainId ? (domainsById.get(m.domainId)?.name ?? null) : null,
          summary: clip(rank?.oneLine || m.summary || '', 160),
          whyNow: clip(rank?.whyNow || '', 100),
          decisionPrompt: clip(rank?.decisionPrompt || '', 120),
          needsDecision: Boolean(rank?.needsDecision) || contested.length > 0,
          hasActiveWork: inProgressMatterIds.has(m.matterId),
          evidenceIds: store.evidenceForOwner('matter', m.matterId).slice(0, 4).map((e) => e.eventId),
          claims: claims.map((c) => ({
            claimId: c.claimId,
            kind: c.claimKind,
            status: c.status,
            attr: c.attribute,
            val: clip(typeof c.value === 'string' ? c.value : JSON.stringify(c.value), 120),
            evidenceIds: store.evidenceForOwner('claim', c.claimId).slice(0, 3).map((e) => e.eventId),
          })),
          updatedAt: m.updatedAt,
        }
      })

    const recentEpisodes = store.listEpisodes({ limit: 20 })
      .filter((ep) => !ep.endedAt || ep.endedAt >= cutoffIso || ep.createdAt >= cutoffIso)
      .slice(0, 12)
      .map((ep) => ({
        episodeId: ep.episodeId,
        kind: ep.episodeKind,
        title: clip(ep.title || ep.sourceId, 80),
        summary: clip(ep.summary || '', 180),
        endedAt: ep.endedAt || ep.createdAt,
      }))

    const currentTodos = store.listDailyTodos({ day, includeCrossDayInProgress: true, limit: 200 })
      .map((t) => ({
        todoId: t.todoId,
        bucket: t.bucket,
        origin: t.origin,
        title: t.title,
        summary: clip(t.summary, 100),
        status: t.status,
        priority: t.priority,
        matterId: t.matterId,
        userLocked: t.userLocked,
        version: t.version,
      }))

    const knownMatterIds = new Set(activeMatters.map((m) => m.matterId))
    const knownEventIds = new Set()
    for (const m of activeMatters) {
      for (const eid of m.evidenceIds ?? []) knownEventIds.add(eid)
      for (const c of m.claims) {
        for (const eid of c.evidenceIds) knownEventIds.add(eid)
      }
    }

    const externalTodosForFp = currentTodos
      .filter((t) => !(t.origin === 'auto_hourly' && !t.userLocked && t.bucket === 'daily' && t.status === 'open'))
      .map((t) => [t.todoId, t.bucket, t.origin, t.status, t.title, t.userLocked])

    const fingerprint = sha256Hex(stableStringify({
      day,
      matters: activeMatters.map((m) => [m.matterId, m.version, m.status, m.needsDecision, m.claims.map((c) => [c.claimId, c.status])]),
      episodes: recentEpisodes.map((e) => [e.episodeId, e.summary]),
      todos: externalTodosForFp,
    })).slice(0, 24)

    return {
      day,
      activeMatters,
      recentEpisodes,
      currentTodos,
      knownMatterIds,
      knownEventIds,
      fingerprint,
    }
  }

  function renderSynthesisPrompt(input) {
    const decisionMatters = input.activeMatters.filter((m) => m.needsDecision)
    const backgroundMatters = input.activeMatters.filter((m) => !m.needsDecision)
    const formatMatter = (m) => {
      const tag = m.needsDecision ? '[需主人拍板/分歧]' : (m.hasActiveWork ? '[开发中/已有推进]' : `[${m.status}]`)
      const claimText = m.claims.slice(0, 4).map((c) => `${c.kind}/${c.status}:${c.attr}=${c.val}${c.evidenceIds.length ? `(${c.evidenceIds.join(',')})` : ''}`).join('；')
      return `- [${m.matterId}] ${tag} ${m.title}${m.domain ? `（${m.domain}）` : ''}：${m.decisionPrompt || m.summary || '无摘要'}${claimText ? ` | 关键断言：${claimText}` : ''}`
    }
    const lines = [
      `# 今日日期：${input.day}`,
      '',
      '## 需主人亲自拍板 / 存在分歧的事项',
      ...(decisionMatters.length ? decisionMatters.map(formatMatter) : ['（暂无待拍板分歧）']),
      '',
      '## 其他活跃背景事项（仅供背景参考：严禁把研发/开发项目标题原封不动抄进每日任务；仅当存在今天需主人亲自执行的明确个人动作/承诺时再提炼）',
      ...(backgroundMatters.length ? backgroundMatters.map(formatMatter) : ['（无）']),
      '',
      '## 近 48 小时会议与会话纪要',
      ...(input.recentEpisodes.length
        ? input.recentEpisodes.map((ep) => `- (${ep.kind}) ${ep.title}：${ep.summary || '无摘要'}`)
        : ['（暂无近期纪要）']),
      '',
      '## 今日已有清单（勿重复已存在的手动/例行/动态计划/助理代办/推进项）',
      ...(input.currentTodos.length
        ? input.currentTodos.map((t) => `- [${t.todoId}] (${t.bucket}/${t.origin}/${t.status}${t.userLocked ? '/已锁定' : ''}) ${t.title}${t.matterId ? ` [${t.matterId}]` : ''}${t.summary ? `：${t.summary}` : ''}`)
        : ['（当前为空）']),
    ]
    return lines.join('\n')
  }

  async function runHourlySynthesis({
    force = false,
    triggerKind = 'hourly',
    pool = 'background',
    signal,
  } = {}) {
    if (runningPromise) return runningPromise

    const cfg = settingsNow()
    const startedMs = now()
    const tz = cfg.timezone || systemTimeZone()
    const day = dayKeyInZone(startedMs, tz)
    const hourSlot = hourSlotInZone(startedMs, tz)
    const hour = hourOfDayInZone(startedMs, tz)

    if (!force && (triggerKind === 'hourly' || triggerKind === 'startup_catchup')) {
      if (cfg.dailyTodo?.enabled === false) {
        return { skipped: true, reason: 'disabled', day, hourSlot }
      }
      if (isInQuietHours(hour, cfg.dailyTodo?.quietHoursStart, cfg.dailyTodo?.quietHoursEnd)) {
        logger?.debug?.(`dsh-assistant: 今日待办每小时重排处于静默时段（${hour}:00），跳过`)
        return { skipped: true, reason: 'quiet_hours', day, hourSlot }
      }
    }

    const work = (async () => {
      syncDeterministic({ day, reason: triggerKind, seedInitialMatters: !cfg.provider || !cfg.model })

      const slice = buildSynthesisInput(day)
      const latestRun = store.latestDailyTodoRun({ day, status: ['completed', 'reused'] })
      if (!force && latestRun && latestRun.inputFingerprint && latestRun.inputFingerprint === slice.fingerprint) {
        const reusedRun = store.insertDailyTodoRun({
          day,
          hourSlot,
          triggerKind,
          inputFingerprint: slice.fingerprint,
          status: 'reused',
          modelCalled: false,
          durationMs: Math.max(0, now() - startedMs),
          summary: { reason: 'fingerprint_unchanged' },
          startedAt: iso(startedMs),
          finishedAt: iso(),
        })
        onChanged({ kind: 'hourly_reused', runId: reusedRun.runId })
        return { ok: true, reused: true, modelCalled: false, run: reusedRun }
      }

      const runRecord = store.insertDailyTodoRun({
        day,
        hourSlot,
        triggerKind,
        inputFingerprint: slice.fingerprint,
        status: 'running',
        modelCalled: false,
        startedAt: iso(startedMs),
      })

      // 无后台模型时走纯确定性路径（仍完成模板实例化、滚存、对账与排序）
      if (!telemetry || !cfg.provider || !cfg.model) {
        syncDeterministic({ day, reason: `${triggerKind}_deterministic`, seedInitialMatters: true })
        const finished = store.updateDailyTodoRun(runRecord.runId, {
          status: 'completed',
          modelCalled: false,
          durationMs: Math.max(0, now() - startedMs),
          summary: { deterministic: true, reason: 'model_unconfigured' },
          finishedAt: iso(),
        })
        onChanged({ kind: 'hourly_done', runId: finished.runId, modelCalled: false })
        return { ok: true, reused: false, modelCalled: false, deterministic: true, run: finished }
      }

      try {
        const call = await telemetry.callRole({
          role: 'daily_todo_plan',
          pool,
          triggerKind: triggerKind === 'manual' ? 'user_demand' : (triggerKind === 'startup_catchup' ? 'startup_catchup' : 'hourly_todo'),
          matterIds: [...slice.knownMatterIds].slice(0, 20),
          system: DAILY_TODO_SYSTEM_PROMPT,
          prompt: renderSynthesisPrompt(slice),
          settings: cfg,
          signal,
        })

        const parsed = parseModelJson(call.text) ?? {}
        const proposedTasks = Array.isArray(parsed.dailyTasks) ? parsed.dailyTasks.slice(0, 16) : []
        const dropIds = Array.isArray(parsed.dropTodoIds) ? parsed.dropTodoIds.map(String) : []
        const finishedIso = iso()

        let addedCount = 0
        let updatedCount = 0
        let preservedLockedCount = 0
        let preservedFreshCallbackCount = 0

        store.withImmediateTx(() => {
          const allToday = store.listDailyTodos({ day, includeDeleted: true, includeCrossDayInProgress: true, limit: 400 })
          const byId = new Map(allToday.map((t) => [t.todoId, t]))
          const byMatterAuto = new Map()
          const byTitleAll = new Map()
          const activeMatterCovered = new Set()

          for (const t of allToday) {
            if (t.origin === 'auto_hourly' && t.matterId && !byMatterAuto.has(t.matterId)) {
              byMatterAuto.set(t.matterId, t)
            }
            const nk = normalizeTitleKey(t.title)
            if (nk && !byTitleAll.has(nk)) byTitleAll.set(nk, t)
            if (!t.deleted && t.matterId && (t.origin === 'manual' || t.origin === 'recurring' || t.origin === 'plan_generated' || t.origin === 'assistant_routine' || t.bucket === 'in_progress' || t.bucket === 'done')) {
              activeMatterCovered.add(t.matterId)
            }
          }

          const isProtectedByUser = (item) => Boolean(
            item.deleted
            || item.userLocked
            || item.origin === 'manual'
            || item.origin === 'recurring'
            || item.origin === 'plan_generated'
            || item.origin === 'assistant_routine'
            || item.bucket === 'done'
            || item.status === 'done'
            || item.status === 'snoozed',
          )
          const isProtectedByFreshCallback = (item) => {
            if (item.bucket === 'in_progress' || ['ticket', 'session', 'external', 'assistant_routine'].includes(item.origin)) return true
            if (!item.lastCallbackAt) return false
            const cbMs = Date.parse(item.lastCallbackAt)
            if (!Number.isFinite(cbMs)) return false
            if (cbMs >= startedMs) return true
            const synthMs = item.lastSynthesizedAt ? Date.parse(item.lastSynthesizedAt) : 0
            return cbMs > (Number.isFinite(synthMs) ? synthMs : 0)
          }

          proposedTasks.forEach((raw, idx) => {
            const title = clip(sanitizeCitations(String(raw?.title ?? ''), slice.knownEventIds).text, MAX_TITLE_LEN)
            if (!title) return
            const summary = clip(sanitizeCitations(String(raw?.summary ?? ''), slice.knownEventIds).text, MAX_SUMMARY_LEN)
            const matterId = raw?.matterId && slice.knownMatterIds.has(String(raw.matterId)) ? String(raw.matterId) : null
            const evidenceIds = (Array.isArray(raw?.evidenceIds) ? raw.evidenceIds : [])
              .map(String)
              .filter((eid) => slice.knownEventIds.has(eid))
              .slice(0, 6)
            const priority = Math.max(0, Math.min(3, Number.isFinite(Number(raw?.priority)) ? Number(raw.priority) : 1))
            const needsAttention = Boolean(raw?.needsAttention)
            const sortOrder = (idx + 1) * 10

            let matched = (raw?.todoId && byId.get(String(raw.todoId)))
              || (matterId && byMatterAuto.get(matterId))
              || byTitleAll.get(normalizeTitleKey(title))
              || null

            if (matched) {
              if (isProtectedByUser(matched)) {
                preservedLockedCount += 1
                return
              }
              if (isProtectedByFreshCallback(matched)) {
                preservedFreshCallbackCount += 1
                return
              }
              store.updateDailyTodo(matched.todoId, {
                title,
                summary,
                priority,
                needsAttention,
                matterId: matterId ?? matched.matterId,
                evidenceIds: evidenceIds.length ? evidenceIds : matched.evidenceIds,
                sortOrder,
                lastSynthesizedAt: finishedIso,
              }, { bumpRev: false })
              updatedCount += 1
              return
            }

            // 已被手动/例行/在途/已完成覆盖的 matter 不重复新建
            if (matterId && activeMatterCovered.has(matterId)) {
              preservedLockedCount += 1
              return
            }

            const created = store.createDailyTodo({
              day,
              bucket: 'daily',
              origin: 'auto_hourly',
              title,
              summary,
              priority,
              status: 'open',
              needsAttention,
              matterId,
              sourceRef: matterId ? `matter:${matterId}` : `hourly:${sha256Hex(day, normalizeTitleKey(title)).slice(0, 12)}`,
              evidenceIds,
              sortOrder,
              userLocked: false,
              lastSynthesizedAt: finishedIso,
            }, { bumpRev: false })
            byId.set(created.todoId, created)
            byTitleAll.set(normalizeTitleKey(created.title), created)
            if (matterId) byMatterAuto.set(matterId, created)
            addedCount += 1
          })

          // 清理明确标记过时的未锁定 auto_hourly 项（绝不碰手动/锁定/已回调项）
          for (const dropId of dropIds) {
            const target = byId.get(dropId)
            if (!target || target.deleted) continue
            if (isProtectedByUser(target)) {
              preservedLockedCount += 1
              continue
            }
            if (isProtectedByFreshCallback(target)) {
              preservedFreshCallbackCount += 1
              continue
            }
            store.updateDailyTodo(target.todoId, {
              deleted: true,
              status: 'cancelled',
              lastSynthesizedAt: finishedIso,
            }, { bumpRev: false })
            updatedCount += 1
          }

          store.bumpRevision()
        })

        call.markUsefulDelta(addedCount + updatedCount || 1)
        const finished = store.updateDailyTodoRun(runRecord.runId, {
          status: 'completed',
          modelCalled: true,
          modelInfo: call.model,
          durationMs: Math.max(0, now() - startedMs),
          addedCount,
          updatedCount,
          preservedLockedCount,
          preservedFreshCallbackCount,
          summary: { proposed: proposedTasks.length, dropped: dropIds.length },
          finishedAt: iso(),
        })
        logger?.info?.(
          `dsh-assistant: 今日待办重排完成（day=${day}, added=${addedCount}, updated=${updatedCount}, `
          + `lockedProtected=${preservedLockedCount}, callbackProtected=${preservedFreshCallbackCount}）`,
        )
        onChanged({ kind: 'hourly_done', runId: finished.runId, modelCalled: true })
        return { ok: true, reused: false, modelCalled: true, run: finished }
      } catch (err) {
        const msg = err?.message ?? String(err)
        const failedRun = store.updateDailyTodoRun(runRecord.runId, {
          status: 'failed',
          durationMs: Math.max(0, now() - startedMs),
          errorMessage: clip(msg, 300),
          finishedAt: iso(),
        })
        logger?.warn?.(`dsh-assistant: 今日待办每小时重排失败（已保留现有清单）: ${msg}`)
        onChanged({ kind: 'hourly_failed', runId: failedRun?.runId })
        if (triggerKind === 'manual') throw err
        return { ok: false, error: msg, run: failedRun }
      }
    })().finally(() => {
      runningPromise = null
    })

    runningPromise = work
    return work
  }

  // ------------------------------------------------------------ 手动 CRUD & 升级为工单

  function createTodo(input = {}) {
    if (!input || typeof input !== 'object') throw todoError('INVALID_ARGUMENT', '待办参数必须是对象')
    const title = clip(input.title, MAX_TITLE_LEN)
    if (!title) throw todoError('INVALID_ARGUMENT', '待办标题不能为空')
    const day = input.day ? String(input.day) : currentDay()

    // 若勾选「设为例行」，同时创建模板并幂等实例化今日项
    if (input.asTemplate) {
      const tpl = createTemplate({
        title,
        notes: input.summary ?? input.notes ?? '',
        priority: input.priority ?? 1,
        domainId: input.domainId ?? null,
        matterId: input.matterId ?? null,
        workspacePath: input.workspacePath ?? null,
        enabled: true,
      })
      const inst = store.findDailyTodoByKey({ templateId: tpl.templateId, day })
      return { todo: inst, template: tpl }
    }

    const rawStatus = normalizeCallbackStatus(input.status)
    const bucket = rawStatus === 'reviewable' || rawStatus === 'done'
      ? 'done'
      : (['daily', 'in_progress', 'done'].includes(input.bucket) ? input.bucket : 'daily')
    const origin = ['manual', 'recurring', 'plan_generated', 'assistant_routine', 'auto_hourly', 'ticket', 'session', 'external'].includes(input.origin)
      ? input.origin
      : (bucket === 'in_progress' ? 'external' : 'manual')
    const status = (rawStatus === 'reviewable' ? 'done' : rawStatus)
      || (bucket === 'done' ? 'done' : bucket === 'in_progress' ? 'in_progress' : 'open')
    const checklist = input.checklist !== undefined ? normalizeChecklist(input.checklist) : []
    const todoProgress = checklist.length ? progressFromChecklist(checklist) : normalizeTodoProgress(input.todoProgress)
    const metadata = {
      ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
      ...(input.workspacePath ? { workspaceName: workspaceNameOf(input.workspacePath) } : {}),
      ...(checklist.length ? { checklist } : {}),
    }

    const todo = store.createDailyTodo({
      day,
      bucket,
      origin,
      title,
      summary: clip(input.summary ?? '', MAX_SUMMARY_LEN),
      priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 1,
      status,
      phaseText: input.phaseText ? clip(input.phaseText, 120) : (bucket === 'in_progress' ? '待接收回调' : null),
      progressPercent: input.progressPercent ?? (bucket === 'done' ? 100 : progressPercentFrom(null, todoProgress)),
      todoProgress,
      needsAttention: Boolean(input.needsAttention),
      matterId: input.matterId || null,
      domainId: input.domainId || null,
      workspacePath: input.workspacePath || null,
      callbackKey: input.callbackKey || undefined,
      externalRef: input.externalRef || null,
      pinned: Boolean(input.pinned),
      userLocked: true,
      metadata,
    })
    onChanged({ kind: 'todo_created', todoId: todo.todoId })
    return { todo }
  }

  function updateTodo(todoId, patch = {}) {
    if (!todoId) throw todoError('INVALID_ID', '待办 ID 无效')
    if (!patch || typeof patch !== 'object') throw todoError('INVALID_ARGUMENT', '更新内容必须是对象')
    const existing = store.getDailyTodo(todoId)
    if (!existing || existing.deleted) throw todoError('TODO_NOT_FOUND', '待办不存在', 404)

    const at = iso()
    const day = currentDay()
    const isReadOnlyAck = Boolean(patch.markFindingsRead || patch.findingsRead === true)
      && patch.title === undefined
      && patch.summary === undefined
      && patch.status === undefined
      && patch.bucket === undefined
      && patch.checklist === undefined
    const nextPatch = isReadOnlyAck ? {} : { userLocked: true }
    const metaPatch = {}

    if (patch.title !== undefined) nextPatch.title = clip(patch.title, MAX_TITLE_LEN)
    if (patch.summary !== undefined) nextPatch.summary = clip(patch.summary, MAX_SUMMARY_LEN)
    if (patch.priority !== undefined) nextPatch.priority = Math.max(0, Math.min(3, Number(patch.priority) || 0))
    if (patch.pinned !== undefined) nextPatch.pinned = Boolean(patch.pinned)
    if (patch.matterId !== undefined) nextPatch.matterId = patch.matterId || null
    if (patch.workspacePath !== undefined) {
      nextPatch.workspacePath = patch.workspacePath || null
      metaPatch.workspaceName = patch.workspacePath ? workspaceNameOf(patch.workspacePath) : ''
    }
    if (patch.sortOrder !== undefined && Number.isFinite(Number(patch.sortOrder))) {
      nextPatch.sortOrder = Number(patch.sortOrder)
    }
    if (patch.phaseText !== undefined) nextPatch.phaseText = clip(patch.phaseText, 120) || null
    if (patch.progressPercent !== undefined) nextPatch.progressPercent = patch.progressPercent === null ? null : Math.max(0, Math.min(100, Math.round(Number(patch.progressPercent))))
    if (patch.needsAttention !== undefined) nextPatch.needsAttention = Boolean(patch.needsAttention)

    // 计划子步骤打卡更新
    const rawChecklist = patch.checklist !== undefined ? patch.checklist : patch.metadata?.checklist
    if (rawChecklist !== undefined) {
      const checklist = normalizeChecklist(rawChecklist)
      metaPatch.checklist = checklist
      const prog = progressFromChecklist(checklist)
      nextPatch.todoProgress = prog
      nextPatch.progressPercent = progressPercentFrom(null, prog)
    }

    // 助理代办「有新发现」已读消红
    if (patch.markFindingsRead || patch.findingsRead === true) {
      metaPatch.findingsRead = true
      if (patch.needsAttention === undefined) nextPatch.needsAttention = false
    } else if (patch.findingsRead === false) {
      metaPatch.findingsRead = false
    }

    if (patch.metadata && typeof patch.metadata === 'object') {
      Object.assign(metaPatch, patch.metadata)
      if (rawChecklist !== undefined) metaPatch.checklist = normalizeChecklist(rawChecklist)
    }
    if (Object.keys(metaPatch).length) nextPatch.metadata = metaPatch

    // 暂缓快捷处理
    if (patch.snoozeUntil !== undefined) {
      nextPatch.snoozeUntil = patch.snoozeUntil || null
      if (patch.snoozeUntil) {
        nextPatch.status = 'snoozed'
        nextPatch.bucket = 'daily'
      } else if (existing.status === 'snoozed') {
        nextPatch.status = 'open'
      }
    }

    // 状态与分区联动流转（勾选完成 / 撤销回流）
    const targetStatus = patch.status !== undefined ? normalizeCallbackStatus(patch.status) : null
    if (targetStatus === 'done' || targetStatus === 'reviewable' || patch.bucket === 'done') {
      nextPatch.bucket = 'done'
      nextPatch.status = 'done'
      nextPatch.needsAttention = false
      nextPatch.waitReason = null
      nextPatch.snoozeUntil = null
      nextPatch.progressPercent = 100
      nextPatch.completedAt = at
      nextPatch.day = day
    } else if (targetStatus === 'open' || patch.bucket === 'daily') {
      nextPatch.bucket = 'daily'
      nextPatch.status = targetStatus || 'open'
      nextPatch.snoozeUntil = targetStatus === 'snoozed' ? (patch.snoozeUntil ?? existing.snoozeUntil) : null
      nextPatch.completedAt = null
      nextPatch.day = day
    } else if (patch.bucket === 'in_progress' || (targetStatus && ['in_progress', 'waiting', 'blocked', 'failed'].includes(targetStatus))) {
      nextPatch.bucket = 'in_progress'
      nextPatch.status = targetStatus || 'in_progress'
      nextPatch.completedAt = null
      if (!existing.callbackKey) {
        nextPatch.callbackKey = `cbk_${sha256Hex(existing.todoId, at).slice(0, 12)}`
      }
    } else if (targetStatus) {
      nextPatch.status = targetStatus
    }

    const updated = store.updateDailyTodo(todoId, nextPatch, { expectedVersion: patch.expectedVersion ?? null })
    onChanged({ kind: 'todo_updated', todoId: updated.todoId })
    return { todo: updated }
  }

  function deleteTodo(todoId) {
    if (!todoId) throw todoError('INVALID_ID', '待办 ID 无效')
    const existing = store.getDailyTodo(todoId)
    if (!existing) throw todoError('TODO_NOT_FOUND', '待办不存在', 404)
    const deleted = store.softDeleteDailyTodo(todoId)
    onChanged({ kind: 'todo_deleted', todoId })
    return { deleted: true, todo: deleted }
  }

  async function promoteToTicket(todoId, opts = {}) {
    if (!orchestrator) throw todoError('ORCHESTRATOR_UNAVAILABLE', '工单编排引擎未就绪', 503)
    const existing = store.getDailyTodo(todoId)
    if (!existing || existing.deleted) throw todoError('TODO_NOT_FOUND', '待办不存在', 404)
    if (existing.ticketId) {
      const detail = orchestrator.getTicketDetail(existing.ticketId)
      return { todo: existing, ticket: detail.ticket, alreadyLinked: true }
    }

    const cfg = settingsNow()
    const workspacePath = String(opts.workspacePath || existing.workspacePath || cfg.workspacePaths?.[0] || '').trim()
    if (!workspacePath) {
      throw todoError('WORKSPACE_REQUIRED', '请先在设置中配置业务工作区，或指定目标工作区路径', 400)
    }

    const created = await orchestrator.createTicket({
      title: existing.title,
      objective: String(opts.objective || existing.summary || existing.title),
      workspacePath,
      matterId: opts.matterId ?? existing.matterId ?? null,
      writeIntent: opts.writeIntent === 'readonly' ? 'readonly' : 'write',
      isolationMode: ['auto', 'shared', 'worktree'].includes(opts.isolationMode) ? opts.isolationMode : 'auto',
      priority: existing.priority >= 2 ? 1 : 0,
      idempotencyKey: `todo_promote:${existing.todoId}`,
      actor: opts.actor ?? 'human',
      origin: 'explicit',
    }, { awaitDispatch: opts.awaitDispatch !== false })

    const tk = orchestrator.getTicketDetail(created.ticket.ticketId).ticket
    const at = iso()
    // 将原待办无缝升级绑定到该工单，避免同一件事在每日任务与推进区重复出现
    const dupRow = store.findDailyTodoByKey({ ticketId: tk.ticketId })
    if (dupRow && dupRow.todoId !== existing.todoId) {
      store.softDeleteDailyTodo(dupRow.todoId)
    }
    const updated = store.updateDailyTodo(existing.todoId, {
      bucket: 'in_progress',
      origin: 'ticket',
      status: ticketStatusToTodo(tk).status,
      phaseText: ticketStatusToTodo(tk).phase,
      ticketId: tk.ticketId,
      sessionId: tk.activeSessionId ?? null,
      workspacePath: tk.workspaceRoot,
      callbackKey: `tk:${tk.ticketId}`,
      sourceRef: `ticket:${tk.ticketId}`,
      lastCallbackAt: at,
      metadata: {
        workspaceName: tk.workspaceName || workspaceNameOf(tk.workspaceRoot),
        isolationMode: tk.isolationMode ?? 'shared',
        worktreeBranch: tk.worktreeBranch ?? null,
        ticketStatus: tk.status,
        ticketVersion: tk.version ?? 1,
        promotedFromTodo: true,
      },
    })
    onChanged({ kind: 'todo_promoted', todoId: updated.todoId, ticketId: tk.ticketId })
    return { todo: updated, ticket: tk, replayed: Boolean(created.replayed) }
  }

  // ------------------------------------------------------------ 双主体模板 CRUD（我的每日计划 / 助理每日代办）

  function listTemplates({ owner = null, generationMode = null, enabledOnly = false } = {}) {
    return store.listDailyTodoTemplates({ enabledOnly, owner, generationMode })
  }

  function createTemplate(input = {}) {
    const tpl = store.createDailyTodoTemplate(input)
    if (tpl.enabled && tpl.owner === 'user' && tpl.generationMode === 'static') {
      syncDeterministic({ day: currentDay(), reason: 'template_created', seedInitialMatters: false })
    }
    onChanged({ kind: 'template_created', templateId: tpl.templateId, owner: tpl.owner, generationMode: tpl.generationMode })
    return tpl
  }

  function updateTemplate(templateId, patch = {}) {
    const tpl = store.updateDailyTodoTemplate(templateId, patch)
    if (!tpl) throw todoError('TEMPLATE_NOT_FOUND', '计划或代办模板不存在', 404)
    const day = currentDay()
    if (tpl.enabled && tpl.owner === 'user' && tpl.generationMode === 'static') {
      const todayInst = store.findDailyTodoByKey({ templateId: tpl.templateId, day, origin: 'recurring', includeDeleted: true })
      if (!todayInst) {
        syncDeterministic({ day, reason: 'template_enabled', seedInitialMatters: false })
      } else if (!todayInst.deleted && !todayInst.userLocked && todayInst.bucket === 'daily') {
        store.updateDailyTodo(todayInst.todoId, {
          title: tpl.title,
          summary: tpl.notes,
          priority: tpl.priority,
          domainId: tpl.domainId,
          matterId: tpl.matterId,
          workspacePath: tpl.workspacePath,
          sortOrder: tpl.sortOrder,
          metadata: { templateTitle: tpl.title },
        })
      }
    }
    onChanged({ kind: 'template_updated', templateId: tpl.templateId })
    return tpl
  }

  function deleteTemplate(templateId) {
    const res = store.deleteDailyTodoTemplate(templateId)
    if (!res.deleted) throw todoError('TEMPLATE_NOT_FOUND', '计划或代办模板不存在', 404)
    onChanged({ kind: 'template_deleted', templateId })
    return res
  }

  // ------------------------------------------------------------ 主体 A（owner='user'）：长期计划每日动态生成

  function buildPlanGeneratePrompt({ tpl, day, weekday, dayIndex, historyByDay, preservedToday }) {
    const spec = tpl.planSpec ?? {}
    const cycleDays = Number(spec.cycleDays) > 0 ? Number(spec.cycleDays) : null
    const itemsPerDay = Math.max(1, Math.min(5, Number(spec.itemsPerDay) || 2))
    const lines = [
      `# 今日日期：${day}（${weekday}）`,
      `# 计划名称：${tpl.title}`,
      `# 计划进度：第 ${dayIndex} 天${cycleDays ? ` / 共 ${cycleDays} 天` : ''}`,
      `# 建议今日条数：${itemsPerDay} 条（最多不超过 5 条）`,
      '',
      '## 计划目标与规则（plan_spec）',
      ...(spec.goal ? [`- 总目标：${spec.goal}`] : []),
      ...(spec.phaseRules ? [`- 阶段/排期规则：${typeof spec.phaseRules === 'string' ? spec.phaseRules : JSON.stringify(spec.phaseRules)}`] : []),
      ...(spec.preferences ? [`- 个人偏好/约束：${spec.preferences}`] : []),
      ...(spec.difficulty ? [`- 强度/难度：${spec.difficulty}`] : []),
      ...(tpl.notes ? [`- 补充说明：${tpl.notes}`] : []),
      ...(!spec.goal && !tpl.notes ? [`- 按计划「${tpl.title}」生成今日可执行具体任务`] : []),
      '',
      '## 最近 7 天该计划打卡完成记录（请据此动态调整今日强度与内容）',
      ...(historyByDay.length
        ? historyByDay.map((d) => {
          const doneList = d.items.filter((i) => i.bucket === 'done' || i.status === 'done')
          const openList = d.items.filter((i) => i.bucket !== 'done' && i.status !== 'done')
          const parts = []
          if (doneList.length) parts.push(`已完成：${doneList.map((i) => i.title).join('；')}`)
          if (openList.length) parts.push(`未完成：${openList.map((i) => `${i.title}${i.todoProgress ? `(${i.todoProgress.completed}/${i.todoProgress.total})` : ''}`).join('；')}`)
          return `- ${d.day}：${parts.join(' | ') || '无记录'}`
        })
        : ['（近 7 天暂无历史打卡记录，视为起始适应期）']),
    ]
    if (preservedToday.length) {
      lines.push(
        '',
        '## 今日已保留/已完成项目（严禁重复生成）',
        ...preservedToday.map((t) => `- [${t.status}] ${t.title}${t.summary ? `：${t.summary}` : ''}`),
      )
    }
    return lines.join('\n')
  }

  async function generatePlanForToday(templateId, {
    day = currentDay(),
    force = false,
    triggerKind = 'manual',
    pool = 'user',
    signal = null,
  } = {}) {
    const tpl = store.getDailyTodoTemplate(templateId)
    if (!tpl) throw todoError('TEMPLATE_NOT_FOUND', '每日计划不存在', 404)
    if (tpl.owner !== 'user' || tpl.generationMode !== 'plan_generated') {
      throw todoError('INVALID_TEMPLATE_MODE', '该模板不是动态生成的每日计划', 400)
    }
    if (activePlanPromises.has(templateId)) return activePlanPromises.get(templateId)

    const cfg = settingsNow()
    const startedMs = now()
    const tz = cfg.timezone || systemTimeZone()
    const weekday = weekdayKeyInZone(startedMs, tz)

    if (!force) {
      if (!tpl.enabled) return { skipped: true, reason: 'template_disabled', template: tpl }
      if (!matchesScheduleDay(tpl.scheduleDays, weekday)) {
        return { skipped: true, reason: 'weekday_not_matched', template: tpl }
      }
      const existingToday = store.listDailyTodosByTemplateDay(templateId, day, { includeDeleted: false })
        .filter((t) => t.origin === 'plan_generated')
      if (existingToday.length > 0 || (tpl.lastRunDay === day && tpl.lastRunStatus === 'completed')) {
        return { skipped: true, reason: 'already_generated_today', template: tpl, todos: existingToday }
      }
      const recentRuns = store.listDailyRoutineRuns({ templateId, day, limit: 6 })
      const backoff = computeFailureBackoff(recentRuns, startedMs)
      if (backoff.inBackoff) {
        return { skipped: true, reason: 'failure_backoff', ...backoff, template: tpl }
      }
    }

    const work = (async () => {
      const run = store.insertDailyRoutineRun({
        templateId,
        owner: 'user',
        day,
        status: 'running',
        startedAt: iso(startedMs),
      })

      const startDay = String(tpl.planSpec?.startDay || tpl.createdAt.slice(0, 10)).slice(0, 10)
      const dayIndex = Math.max(1, diffDayKeys(startDay, day) + 1)
      const sinceDay = shiftDayKey(day, -7)
      const historyRaw = store.listTemplateTodosHistory(templateId, { sinceDay, limit: 80 })
        .filter((t) => t.day < day)
      const byDayMap = new Map()
      for (const item of historyRaw) {
        if (!byDayMap.has(item.day)) byDayMap.set(item.day, [])
        byDayMap.get(item.day).push(item)
      }
      const historyByDay = [...byDayMap.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, 7)
        .map(([d, items]) => ({ day: d, items }))

      const todayExistingAll = store.listDailyTodosByTemplateDay(templateId, day, { includeDeleted: true })
        .filter((t) => t.origin === 'plan_generated')
      const preservedToday = todayExistingAll.filter((t) => !t.deleted && (t.userLocked || t.bucket === 'done' || t.status === 'done'))
      const preservedTitles = new Set(preservedToday.map((t) => normalizeTitleKey(t.title)))
      const preservedSlotKeys = new Set(preservedToday.map((t) => String(t.metadata?.slotKey ?? '')).filter(Boolean))

      try {
        let planDayLabel = `第 ${dayIndex} 天`
        let headline = ''
        let rawItems = []
        let modelCalled = false

        if (telemetry && cfg.provider && cfg.model) {
          const call = await telemetry.callRole({
            role: 'daily_plan_generate',
            pool,
            triggerKind: triggerKind === 'manual' ? 'user_demand' : 'plan_generate',
            system: DAILY_PLAN_SYSTEM_PROMPT,
            prompt: buildPlanGeneratePrompt({ tpl, day, weekday, dayIndex, historyByDay, preservedToday }),
            settings: cfg,
            signal,
          })
          modelCalled = true
          const parsed = parseModelJson(call.text) ?? {}
          if (parsed.planDayLabel) planDayLabel = clip(parsed.planDayLabel, 60)
          headline = clip(parsed.headline || '', 160)
          rawItems = Array.isArray(parsed.items) ? parsed.items.slice(0, 5) : []
          call.markUsefulDelta(rawItems.length || 1)
        } else {
          // 无后台模型时的确定性降级：根据 planSpec 构造今日基础可执行项
          const goalText = clip(tpl.planSpec?.goal || tpl.notes || tpl.title, 120)
          const defaultSteps = normalizeChecklist(tpl.planSpec?.defaultSteps ?? tpl.planSpec?.steps ?? [
            '热身/准备 5 分钟',
            `执行今日「${tpl.title}」核心内容`,
            '完成复盘与打卡记录',
          ])
          headline = `第 ${dayIndex} 天：按计划推进「${tpl.title}」`
          rawItems = [{
            slotKey: `day-${dayIndex}-1`,
            title: `${tpl.title} · 第 ${dayIndex} 天任务`,
            summary: goalText,
            priority: tpl.priority,
            checklist: defaultSteps,
          }]
        }

        const finishedAt = iso()
        const createdTodos = []
        store.withImmediateTx(() => {
          // 仅替换当日未锁定且未完成的旧动态生成项，绝不覆盖已勾选/用户锁定项
          if (force) {
            for (const old of todayExistingAll) {
              if (old.deleted || old.userLocked || old.bucket === 'done' || old.status === 'done') continue
              store.updateDailyTodo(old.todoId, {
                deleted: true,
                status: 'cancelled',
                userLocked: false,
              }, { bumpRev: false })
            }
          }

          let seqIdx = 0
          for (const raw of rawItems) {
            const title = clip(raw?.title ?? '', MAX_TITLE_LEN)
            if (!title) continue
            const slotKey = String(raw?.slotKey ?? `item_${seqIdx + 1}`).trim().slice(0, 60)
            if (preservedTitles.has(normalizeTitleKey(title)) || preservedSlotKeys.has(slotKey)) continue
            const checklist = normalizeChecklist(raw?.checklist ?? raw?.steps ?? [])
            const todoProg = progressFromChecklist(checklist)
            const todo = store.createDailyTodo({
              day,
              bucket: 'daily',
              origin: 'plan_generated',
              templateId,
              runId: run.runId,
              title,
              summary: clip(raw?.summary ?? '', MAX_SUMMARY_LEN),
              priority: Number.isFinite(Number(raw?.priority)) ? Math.max(0, Math.min(3, Number(raw.priority))) : tpl.priority,
              status: 'open',
              todoProgress: todoProg,
              progressPercent: progressPercentFrom(null, todoProg),
              domainId: tpl.domainId,
              matterId: tpl.matterId,
              workspacePath: tpl.workspacePath,
              sourceRef: `plan:${templateId}:${day}:${slotKey}:${run.runId}`,
              sortOrder: tpl.sortOrder * 10 + seqIdx,
              userLocked: false,
              lastSynthesizedAt: finishedAt,
              metadata: {
                templateTitle: tpl.title,
                planDayLabel,
                dayIndex,
                slotKey,
                checklist,
                runId: run.runId,
              },
            }, { bumpRev: false })
            createdTodos.push(todo)
            seqIdx += 1
          }

          store.updateDailyRoutineRun(run.runId, {
            status: 'completed',
            todoId: createdTodos[0]?.todoId ?? preservedToday[0]?.todoId ?? null,
            hasNewFindings: createdTodos.length > 0,
            headline: headline || `${planDayLabel} · 已生成 ${createdTodos.length} 项`,
            items: createdTodos.map((t) => ({
              todoId: t.todoId,
              title: t.title,
              summary: t.summary,
              checklist: t.metadata?.checklist ?? [],
            })),
            finishedAt,
          })

          store.updateDailyTodoTemplate(templateId, {
            lastRunDay: day,
            lastRunAt: finishedAt,
            lastRunStatus: 'completed',
            lastSummary: headline || `${planDayLabel} · 已生成 ${createdTodos.length} 项`,
          }, { bumpRev: false })
          store.bumpRevision()
        })

        const finalRun = store.getDailyRoutineRun(run.runId)
        const finalTpl = store.getDailyTodoTemplate(templateId)
        onChanged({ kind: 'plan_generated', templateId, runId: run.runId, count: createdTodos.length })
        return {
          ok: true,
          modelCalled,
          planDayLabel,
          run: finalRun,
          todos: [...preservedToday, ...createdTodos],
          createdTodos,
          preservedCount: preservedToday.length,
          template: finalTpl,
        }
      } catch (err) {
        const msg = err?.message ?? String(err)
        const finishedAt = iso()
        store.updateDailyRoutineRun(run.runId, {
          status: 'failed',
          errorMessage: clip(msg, 500),
          finishedAt,
        })
        store.updateDailyTodoTemplate(templateId, {
          lastRunDay: day,
          lastRunAt: finishedAt,
          lastRunStatus: 'failed',
          lastSummary: clip(`生成失败：${msg}`, 300),
        })
        logger?.warn?.(`dsh-assistant: 动态每日计划生成失败（${tpl.title}）: ${msg}`)
        onChanged({ kind: 'plan_failed', templateId, runId: run.runId })
        if (triggerKind === 'manual') throw err
        return { ok: false, error: msg, run: store.getDailyRoutineRun(run.runId) }
      }
    })().finally(() => {
      activePlanPromises.delete(templateId)
    })

    activePlanPromises.set(templateId, work)
    return work
  }

  // ------------------------------------------------------------ 主体 B（owner='assistant'）：助理每日代办隔离自动执行

  async function syncRoutineWorkspaceInstructions(targetDir) {
    const dir = String(targetDir ?? '').trim()
    if (!dir) return
    if (routineInstructionsSyncedDir === dir) return
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'AGENTS.md'), ROUTINE_WORKSPACE_AGENTS_MD, 'utf8')
      routineInstructionsSyncedDir = dir
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 写入助理代办隔离目录 AGENTS.md 失败（${dir}）: ${err?.message ?? err}`)
    }
  }

  function buildRoutineExecutionPrompt({ tpl, day, run, todo, recentRuns }) {
    const seenList = Array.isArray(tpl.seenKeys) ? tpl.seenKeys.slice(-100) : []
    const lines = [
      `[dsh-assistant-routine:${run.runId} template=${tpl.templateId} day=${day}]`,
      `# 助理每日自动代办：${tpl.title}`,
      `- 今日日期：${day}`,
      `- 实时进度回调键（callbackKey）：\`${todo.callbackKey}\`（todoId: \`${todo.todoId}\`）`,
      `- 提醒策略：${tpl.notifyPolicy === 'only_on_new_findings' ? '仅在有新发现时提醒（无新增静默收口）' : '每次汇报'}`,
      '',
      '## 执行目标与交付口径',
      tpl.executionPrompt || tpl.notes || tpl.title,
      '',
      '## 最近历史执行摘要（供连续对比参考）',
      ...(recentRuns.length
        ? recentRuns.map((r) => `- [${r.day}] ${r.hasNewFindings ? '有新发现' : '无新增'}：${r.headline || '已完成'}`)
        : ['（首次执行，暂无历史记录）']),
      '',
      '## 历史已汇报条目去重指纹（seen_keys，严禁将以下已汇报条目重复标为新发现）',
      ...(seenList.length ? seenList.map((k) => `- ${k}`) : ['（当前为空）']),
      '',
      '## 执行与回传要求',
      `1. 开始检索或完成关键阶段时，可调用 \`dsh_assistant_todo_callback\`（传 \`callbackKey: "${todo.callbackKey}"\`、\`status: "in_progress"\`、\`phase\`、\`progressPercent\`）实时更新进度。`,
      '2. 完成后请在最终回复末尾输出严格合法 JSON，包裹在 `<dsh-assistant:routine-result>` 和 `</dsh-assistant:routine-result>` 之间：',
      '   包含 `hasNewFindings`（布尔）、`headline`（≤80字结论先行）、`reportMarkdown`（可读 Markdown 汇报）、`items`（数组：`{ key, title, detail, url, isNew }`）、`newSeenKeys`（本次新发现的去重键数组）。',
      '3. 仅汇报真实核实到的内容；如今日未发现新增条目，`hasNewFindings` 填 `false`、`items` 填 `[]`。',
    ]
    return lines.join('\n')
  }

  function isRoutineSession(sessionId) {
    if (!sessionId) return false
    const sid = String(sessionId)
    return activeRoutineSessions.has(sid) || Boolean(store.isRoutineSessionId?.(sid))
  }

  async function runAssistantRoutine(templateId, {
    day = currentDay(),
    force = false,
    triggerKind = 'manual',
    awaitCompletion = true,
    signal = null,
  } = {}) {
    const tpl = store.getDailyTodoTemplate(templateId)
    if (!tpl) throw todoError('TEMPLATE_NOT_FOUND', '助理每日代办不存在', 404)
    if (tpl.owner !== 'assistant' && tpl.generationMode !== 'assistant_routine') {
      throw todoError('INVALID_TEMPLATE_MODE', '该模板不是助理每日代办', 400)
    }

    if (activeRoutinePromises.has(templateId)) {
      const existingWork = activeRoutinePromises.get(templateId)
      if (!awaitCompletion) {
        const runningRun = store.latestDailyRoutineRun({ templateId, day, status: 'running' })
        const runningTodo = runningRun?.todoId ? store.getDailyTodo(runningRun.todoId) : null
        return { ok: true, alreadyRunning: true, started: true, run: runningRun, todo: runningTodo }
      }
      return existingWork
    }

    const cfg = settingsNow()
    const startedMs = now()
    const tz = cfg.timezone || systemTimeZone()
    const weekday = weekdayKeyInZone(startedMs, tz)

    if (!force) {
      if (!tpl.enabled) return { skipped: true, reason: 'template_disabled', template: tpl }
      if (!matchesScheduleDay(tpl.scheduleDays, weekday)) {
        return { skipped: true, reason: 'weekday_not_matched', template: tpl }
      }
      const completedToday = store.latestDailyRoutineRun({ templateId, day, status: 'completed' })
      if (completedToday || (tpl.lastRunDay === day && tpl.lastRunStatus === 'completed')) {
        return { skipped: true, reason: 'already_ran_today', template: tpl, run: completedToday }
      }
      const todayRuns = store.listDailyRoutineRuns({ templateId, day, limit: 8 })
      const failedTodayCount = todayRuns.filter((r) => r.status === 'failed').length
      if (failedTodayCount >= 3) {
        return { skipped: true, reason: 'daily_retry_limit_reached', failedTodayCount, template: tpl }
      }
      const backoff = computeFailureBackoff(todayRuns, startedMs)
      if (backoff.inBackoff) {
        return { skipped: true, reason: 'failure_backoff', ...backoff, template: tpl }
      }
    }

    // 1) 启动即同步建 run 台账与「正在推进的工作」推进项，确保前端立刻可见
    const defaultRoutineDir = String(resolveRoutineWorkspace() || '').trim()
    const useIsolatedDefaultDir = !tpl.workspacePath
    const targetCwd = String(tpl.workspacePath || defaultRoutineDir || '').trim()
    const startedAt = iso(startedMs)

    const { run, todo } = store.withImmediateTx(() => {
      const createdRun = store.insertDailyRoutineRun({
        templateId,
        owner: 'assistant',
        day,
        status: 'running',
        startedAt,
      })
      const sourceRef = `routine:${templateId}:${day}`
      const existingTodo = store.findDailyTodoByKey({ sourceRef, day, includeDeleted: true })
      const cbKey = `routine:${createdRun.runId}`
      const meta = {
        templateTitle: tpl.title,
        runId: createdRun.runId,
        notifyPolicy: tpl.notifyPolicy,
        routineWorkspace: useIsolatedDefaultDir,
        hasNewFindings: false,
        findingsRead: false,
        silentCompleted: false,
        ...(targetCwd ? { workspaceName: useIsolatedDefaultDir ? '隔离代办空间' : workspaceNameOf(targetCwd) } : {}),
      }
      const createdOrUpdatedTodo = existingTodo
        ? store.updateDailyTodo(existingTodo.todoId, {
          day,
          bucket: 'in_progress',
          origin: 'assistant_routine',
          runId: createdRun.runId,
          title: clip(tpl.title, MAX_TITLE_LEN),
          summary: '助理正在启动每日代办…',
          priority: tpl.priority,
          status: 'in_progress',
          phaseText: '启动隔离会话',
          progressPercent: 10,
          todoProgress: null,
          needsAttention: false,
          waitReason: null,
          matterId: tpl.matterId ?? existingTodo.matterId,
          domainId: tpl.domainId ?? existingTodo.domainId,
          workspacePath: targetCwd || null,
          callbackKey: cbKey,
          deleted: false,
          userLocked: false,
          lastCallbackAt: startedAt,
          completedAt: null,
          metadata: meta,
        }, { bumpRev: false })
        : store.createDailyTodo({
          day,
          bucket: 'in_progress',
          origin: 'assistant_routine',
          templateId,
          runId: createdRun.runId,
          title: clip(tpl.title, MAX_TITLE_LEN),
          summary: '助理正在启动每日代办…',
          priority: tpl.priority,
          status: 'in_progress',
          phaseText: '启动隔离会话',
          progressPercent: 10,
          needsAttention: false,
          matterId: tpl.matterId,
          domainId: tpl.domainId,
          workspacePath: targetCwd || null,
          callbackKey: cbKey,
          sourceRef,
          lastCallbackAt: startedAt,
          metadata: meta,
        }, { bumpRev: false })

      const linkedRun = store.updateDailyRoutineRun(createdRun.runId, { todoId: createdOrUpdatedTodo.todoId })
      store.bumpRevision()
      return { run: linkedRun, todo: createdOrUpdatedTodo }
    })

    onChanged({ kind: 'routine_started', templateId, runId: run.runId, todoId: todo.todoId })

    const work = (async () => {
      let sessionId = null
      let disposeBus = null
      let timer = null
      const opController = new AbortController()
      const assistantMessages = []
      let settled = false
      let resolveTurn = null
      let rejectTurn = null

      const cleanupSession = () => {
        if (timer) { clearTimeout(timer); timer = null }
        try { disposeBus?.() } catch (err) { logger?.debug?.(`dsh-assistant: 释放助理代办会话事件订阅失败: ${err?.message ?? err}`) }
        disposeBus = null
        if (sessionId) activeRoutineSessions.delete(sessionId)
      }

      try {
        const ctrl = service('sessionController')
        const q = service('sessionQuery')
        const bus = resolveEventBus(ctx)
        if (!ctrl || typeof ctrl.create !== 'function' || typeof ctrl.prompt !== 'function') {
          throw todoError('SESSION_UNAVAILABLE', '宿主会话服务未就绪，无法执行助理每日代办', 503)
        }

        if (useIsolatedDefaultDir && targetCwd) {
          await syncRoutineWorkspaceInstructions(targetCwd)
        } else if (targetCwd) {
          try {
            await mkdir(targetCwd, { recursive: true })
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 确认助理代办自定义工作目录跳过（${targetCwd}）: ${err?.message ?? err}`)
          }
        }

        const created = await ctrl.create(targetCwd ? { cwd: targetCwd } : {})
        if (!created?.sessionId) {
          throw todoError('ROUTINE_SESSION_CREATE_FAILED', '创建助理代办隔离会话失败', 500)
        }
        sessionId = String(created.sessionId)

        const routineCtx = {
          runId: run.runId,
          templateId,
          todoId: todo.todoId,
          templateTitle: tpl.title,
          notifyPolicy: tpl.notifyPolicy,
          explicitCallbackPercent: false,
          syntheticPercent: 15,
          callbackOutput: null,
          cancel: () => {
            opController.abort()
            try {
              void ctrl.cancel?.({ sessionId })
            } catch (err) {
              logger?.debug?.(`dsh-assistant: 取消助理代办会话跳过(${sessionId}): ${err?.message ?? err}`)
            }
            if (!settled) {
              settled = true
              rejectTurn?.(todoError('ROUTINE_ABORTED', '助理代办已取消', 499))
            }
          },
        }
        // 创建后第一时间落库并登记隔离会话集合，保证 capture 与工具白名单瞬时隔离
        activeRoutineSessions.set(sessionId, routineCtx)
        store.updateDailyRoutineRun(run.runId, { sessionId })
        store.updateDailyTodo(todo.todoId, {
          sessionId,
          phaseText: '准备检索指令',
          progressPercent: 15,
          lastCallbackAt: iso(),
        })
        onChanged({ kind: 'routine_session_ready', templateId, runId: run.runId, todoId: todo.todoId, sessionId })

        try {
          await ctrl.rename?.({ sessionId, title: `[每日代办] ${tpl.title} (${day})` })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 重命名助理代办会话跳过: ${err?.message ?? err}`)
        }

        // 尽量精确绑定已配置模型而不污染全局默认模型
        if (cfg.provider && cfg.model && typeof ctrl.resolveAgent === 'function') {
          try {
            const resolved = await ctrl.resolveAgent(sessionId)
            const agent = resolved?.agent
            if (agent?.model && typeof agent.model.select === 'function') {
              agent.model.select({
                provider: cfg.provider,
                model: cfg.model,
                ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
              })
            }
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 绑定助理代办会话模型跳过: ${err?.message ?? err}`)
          }
        }

        const recentRuns = store.listDailyRoutineRuns({ templateId, status: 'completed', limit: 7 })
        const requestId = `wb-routine:${run.runId}`
        const promptText = buildRoutineExecutionPrompt({ tpl, day, run, todo, recentRuns })

        const turnPromise = new Promise((resolve, reject) => {
          resolveTurn = resolve
          rejectTurn = reject
        })
        turnPromise.catch(() => {})

        const finishOk = (payload) => {
          if (settled) return
          settled = true
          resolveTurn(payload)
        }
        const finishErr = (err) => {
          if (settled) return
          settled = true
          rejectTurn(err)
        }

        if (signal) {
          if (signal.aborted) routineCtx.cancel()
          else signal.addEventListener('abort', () => routineCtx.cancel(), { once: true })
        }

        const effectiveTimeout = Math.max(1_000, Number(routineTurnTimeoutMs) || DEFAULT_ROUTINE_TIMEOUT_MS)
        timer = setTimeout(() => {
          opController.abort()
          try {
            void ctrl.cancel?.({ sessionId })
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 超时取消助理代办会话跳过(${sessionId}): ${err?.message ?? err}`)
          }
          finishErr(todoError('ROUTINE_TIMEOUT', `助理每日代办执行超时（${Math.round(effectiveTimeout / 1000)}s）`, 504))
        }, effectiveTimeout)
        timer.unref?.()

        const onRoutineEvent = (session, rawEvent) => {
          if (settled) return
          const sid = sessionIdOf(session)
          if (sid !== sessionId) return
          const type = String(rawEvent?.type ?? '')
          const norm = normalizeSessionEvent(rawEvent)
          const at = iso()

          if (type === 'assistant/message') {
            const text = extractAssistantTextOnly(rawEvent)
            assistantMessages.push({
              seq: Number.isSafeInteger(Number(rawEvent?.seq)) ? Number(rawEvent.seq) : null,
              text,
              interrupted: rawEvent?.data?.interrupted === true,
            })
            return
          }

          if (!norm) return

          if (norm.kind === SessionEventKind.TURN_START) {
            if (!routineCtx.explicitCallbackPercent) routineCtx.syntheticPercent = Math.max(routineCtx.syntheticPercent, 20)
            store.updateDailyTodo(todo.todoId, {
              status: 'in_progress',
              phaseText: '执行检索与整理中',
              ...(!routineCtx.explicitCallbackPercent ? { progressPercent: routineCtx.syntheticPercent } : {}),
              needsAttention: false,
              waitReason: null,
              lastCallbackAt: at,
            })
            onChanged({ kind: 'routine_progress', templateId, runId: run.runId, todoId: todo.todoId })
            return
          }

          if (norm.kind === SessionEventKind.TODO_WRITE && norm.progress) {
            const prog = normalizeTodoProgress(norm.progress)
            const pct = progressPercentFrom(null, prog)
            routineCtx.explicitCallbackPercent = true
            store.updateDailyTodo(todo.todoId, {
              status: 'in_progress',
              todoProgress: prog,
              progressPercent: pct,
              phaseText: prog?.current ? clip(`${prog.completed}/${prog.total} · ${prog.current}`, 120) : `${prog?.completed ?? 0}/${prog?.total ?? 0}`,
              lastCallbackAt: at,
            })
            onChanged({ kind: 'routine_progress', templateId, runId: run.runId, todoId: todo.todoId })
            return
          }

          if (norm.kind === SessionEventKind.TOOL_CALL) {
            const toolName = String(norm.tool ?? '')
            if (toolName.includes('dsh_assistant_todo_callback')) return
            if (norm.asksUser) {
              store.updateDailyTodo(todo.todoId, {
                status: 'waiting',
                needsAttention: true,
                waitReason: 'question',
                phaseText: clip(`等待你确认（${toolName || '提问'}）`, 100),
                lastCallbackAt: at,
              })
            } else {
              const phaseLabel = /web_search|search_web|search/i.test(toolName)
                ? '联网检索最新信息中'
                : /web_fetch|fetch/i.test(toolName)
                  ? '抓取网页详情中'
                  : (TOOL_ACTIVITY_LABELS[classifyTool(toolName)] ?? '调用工具中')
              if (!routineCtx.explicitCallbackPercent) {
                routineCtx.syntheticPercent = Math.min(80, routineCtx.syntheticPercent + 12)
              }
              store.updateDailyTodo(todo.todoId, {
                status: 'in_progress',
                phaseText: phaseLabel,
                ...(!routineCtx.explicitCallbackPercent ? { progressPercent: routineCtx.syntheticPercent } : {}),
                needsAttention: false,
                waitReason: null,
                lastCallbackAt: at,
              })
            }
            onChanged({ kind: 'routine_progress', templateId, runId: run.runId, todoId: todo.todoId })
            return
          }

          if (norm.kind === SessionEventKind.APPROVAL_ASKED) {
            store.updateDailyTodo(todo.todoId, {
              status: 'waiting',
              needsAttention: true,
              waitReason: 'approval',
              phaseText: clip(`等待审批（${norm.tool || '工具调用'}）`, 100),
              lastCallbackAt: at,
            })
            onChanged({ kind: 'routine_progress', templateId, runId: run.runId, todoId: todo.todoId })
            return
          }

          if (norm.kind === SessionEventKind.TURN_END) {
            const reason = rawEvent?.data?.reason ?? {}
            const kind = String(reason?.kind ?? rawEvent?.data?.kind ?? '')
            if (kind === 'completed' || norm.result === TurnEndKind.COMPLETED) {
              finishOk({ turnEndSeq: Number.isSafeInteger(Number(rawEvent?.seq)) ? Number(rawEvent.seq) : null, reason })
              return
            }
            if (kind === 'aborted' || norm.result === TurnEndKind.ABORTED) {
              finishErr(todoError('ROUTINE_ABORTED', '助理每日代办回合被中止', 499))
              return
            }
            const errMsg = reason?.error?.message ?? reason?.message ?? rawEvent?.data?.error?.message ?? `代办回合异常结束（${kind || norm.result || 'failed'}）`
            finishErr(todoError('ROUTINE_FAILED', String(errMsg), 500))
          }
        }

        if (bus && typeof bus.on === 'function') {
          try {
            const d = bus.on('session/event', onRoutineEvent, { global: true })
            disposeBus = typeof d === 'function' ? d : null
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 订阅助理代办会话事件失败: ${err?.message ?? err}`)
          }
        }

        const promptRes = await ctrl.prompt({
          sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text: promptText }],
          clientTimeZone: tz,
        }, opController.signal)
        if (promptRes && promptRes.accepted === false) {
          throw todoError('ROUTINE_PROMPT_REJECTED', '宿主未确认接收助理代办指令', 502)
        }

        let turnResult
        if (disposeBus) {
          turnResult = await turnPromise
        } else if (typeof ctrl.wait === 'function') {
          const waited = await ctrl.wait({ sessionId, afterSeq: -1, timeoutMs: effectiveTimeout }, opController.signal)
          if (waited?.reason === 'timeout') {
            throw todoError('ROUTINE_TIMEOUT', `助理每日代办等待超时（${Math.round(effectiveTimeout / 1000)}s）`, 504)
          }
          const records = Array.isArray(waited?.output?.records) ? waited.output.records : []
          for (const rec of [...records].reverse()) {
            const ev = rec?.event ?? rec
            if (ev?.type === 'assistant/message') {
              assistantMessages.push({
                seq: Number.isSafeInteger(Number(ev?.seq)) ? Number(ev.seq) : null,
                text: extractAssistantTextOnly(ev),
                interrupted: ev?.data?.interrupted === true,
              })
            }
          }
          turnResult = { turnEndSeq: waited?.state?.cursor ?? null }
        } else {
          throw todoError('ROUTINE_EVENT_UNAVAILABLE', '当前宿主不支持 session/event 或 wait 等待代办完成', 503)
        }

        let finalText = ''
        for (let i = assistantMessages.length - 1; i >= 0; i -= 1) {
          const m = assistantMessages[i]
          if (m.interrupted) continue
          const trimmed = String(m.text ?? '').trim()
          if (trimmed) {
            finalText = trimmed
            break
          }
        }
        if (!finalText && q && typeof q.readSession === 'function') {
          try {
            const snap = await q.readSession(sessionId)
            const extracted = extractTurnOutputFromEvents(snap?.events ?? [], {
              requestId,
              baselineSeq: -1,
              turnEndSeq: turnResult?.turnEndSeq ?? null,
            })
            if (extracted.found && extracted.text) finalText = extracted.text
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 回读助理代办会话输出跳过(${sessionId}): ${err?.message ?? err}`)
          }
        }

        const parsedText = parseRoutineResultPayload(finalText)
        const parsed = parsedText ?? routineCtx.callbackOutput ?? {}
        const latestTpl = store.getDailyTodoTemplate(templateId) ?? tpl
        const seenSet = new Set((latestTpl.seenKeys ?? []).map((k) => String(k).trim().toLowerCase()))

        const items = normalizeRoutineItems(parsed.items ?? routineCtx.callbackOutput?.items ?? []).map((item) => {
          const keyNorm = String(item.key ?? '').trim().toLowerCase()
          const alreadySeen = Boolean(keyNorm && seenSet.has(keyNorm))
          return { ...item, isNew: alreadySeen ? false : item.isNew }
        })
        const declaredNewKeys = Array.isArray(parsed.newSeenKeys ?? routineCtx.callbackOutput?.newSeenKeys)
          ? (parsed.newSeenKeys ?? routineCtx.callbackOutput?.newSeenKeys).map((k) => String(k ?? '').trim()).filter(Boolean)
          : []
        const derivedNewKeys = items.filter((i) => i.isNew && i.key).map((i) => i.key)
        const freshNewKeys = [...new Set([...declaredNewKeys, ...derivedNewKeys])]
          .filter((k) => !seenSet.has(k.toLowerCase()))

        const hasNewFindings = items.length > 0
          ? (items.some((i) => i.isNew) || freshNewKeys.length > 0)
          : (parsed.hasNewFindings !== undefined
            ? Boolean(parsed.hasNewFindings)
            : (routineCtx.callbackOutput?.hasNewFindings !== undefined
              ? Boolean(routineCtx.callbackOutput.hasNewFindings)
              : Boolean(freshNewKeys.length)))

        const cleanMarkdownSource = String(parsed.reportMarkdown ?? routineCtx.callbackOutput?.reportMarkdown ?? '').trim()
          || finalText.replace(/<dsh-assistant:routine-result>[\s\S]*?<\/dsh-assistant:routine-result>/iu, '').trim()
        const reportMarkdown = cleanMarkdownSource.slice(0, 50_000)
        const fallbackHeadline = hasNewFindings
          ? (items.length ? `今日新增 ${items.filter((i) => i.isNew).length || items.length} 条新发现` : '今日巡检发现新动态')
          : '今日巡检无新增发现'
        const headline = clip(
          parsed.headline
          || routineCtx.callbackOutput?.headline
          || (reportMarkdown.split('\n').find((l) => l.trim() && !l.trim().startsWith('#')) ?? '')
          || fallbackHeadline,
          MAX_SUMMARY_LEN,
        )

        const nextSeenKeys = [...(latestTpl.seenKeys ?? []), ...freshNewKeys].slice(-300)
        const silentCompleted = latestTpl.notifyPolicy === 'only_on_new_findings' && !hasNewFindings
        const finishedAt = iso()

        const { finalRun, finalTodo, finalTpl } = store.withImmediateTx(() => {
          const updatedRun = store.updateDailyRoutineRun(run.runId, {
            status: 'completed',
            sessionId,
            todoId: todo.todoId,
            hasNewFindings,
            headline,
            reportMarkdown,
            items,
            finishedAt,
          })
          const updatedTpl = store.updateDailyTodoTemplate(templateId, {
            lastRunDay: day,
            lastRunAt: finishedAt,
            lastRunStatus: 'completed',
            lastSummary: headline,
            seenKeys: nextSeenKeys,
          }, { bumpRev: false })
          const updatedTodo = store.updateDailyTodo(todo.todoId, {
            day,
            bucket: 'done',
            status: 'done',
            runId: run.runId,
            sessionId,
            summary: headline,
            phaseText: hasNewFindings ? '有新发现' : (silentCompleted ? '无新增 · 已静默完成' : '已完成 · 无新增'),
            progressPercent: 100,
            needsAttention: hasNewFindings,
            waitReason: null,
            lastCallbackAt: finishedAt,
            completedAt: finishedAt,
            metadata: {
              templateTitle: latestTpl.title,
              runId: run.runId,
              hasNewFindings,
              findingsRead: !hasNewFindings,
              silentCompleted,
              notifyPolicy: latestTpl.notifyPolicy,
              headline,
              reportMarkdown,
              items,
              newKeysCount: freshNewKeys.length,
              finishedAt,
            },
          }, { bumpRev: false })
          store.appendDailyTodoCallback({
            eventKey: `routine:${run.runId}:done`,
            todoId: todo.todoId,
            channel: 'system',
            actor: 'assistant_routine',
            status: 'done',
            phaseText: updatedTodo.phaseText,
            progressPercent: 100,
            summary: headline,
            needsAttention: hasNewFindings,
            payload: { runId: run.runId, templateId, hasNewFindings, silentCompleted, itemsCount: items.length },
            createdAt: finishedAt,
          })
          store.bumpRevision()
          return { finalRun: updatedRun, finalTodo: updatedTodo, finalTpl: updatedTpl }
        })

        if (hasNewFindings && typeof onPetNotice === 'function') {
          try {
            onPetNotice({
              id: `routine:${run.runId}`,
              title: `${latestTpl.title} · 有新发现`,
              body: headline,
              sessionId,
            })
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 推送助理代办新发现通知跳过: ${err?.message ?? err}`)
          }
        }

        cleanupSession()
        onChanged({ kind: 'routine_completed', templateId, runId: run.runId, todoId: todo.todoId, hasNewFindings, silentCompleted })
        return {
          ok: true,
          run: finalRun,
          todo: finalTodo,
          template: finalTpl,
          hasNewFindings,
          silentCompleted,
        }
      } catch (err) {
        cleanupSession()
        const msg = err?.message ?? String(err)
        const finishedAt = iso()
        store.withImmediateTx(() => {
          store.updateDailyRoutineRun(run.runId, {
            status: 'failed',
            sessionId,
            errorMessage: clip(msg, 500),
            finishedAt,
          })
          store.updateDailyTodoTemplate(templateId, {
            lastRunDay: day,
            lastRunAt: finishedAt,
            lastRunStatus: 'failed',
            lastSummary: clip(`执行失败：${msg}`, 300),
          }, { bumpRev: false })
          store.updateDailyTodo(todo.todoId, {
            bucket: 'in_progress',
            status: 'failed',
            phaseText: '执行失败',
            summary: clip(msg, MAX_SUMMARY_LEN),
            needsAttention: true,
            waitReason: 'failed',
            lastCallbackAt: finishedAt,
          }, { bumpRev: false })
          store.bumpRevision()
        })
        logger?.warn?.(`dsh-assistant: 助理每日代办执行失败（${tpl.title}）: ${msg}`)
        onChanged({ kind: 'routine_failed', templateId, runId: run.runId, todoId: todo.todoId })
        if (triggerKind === 'manual' && awaitCompletion) throw err
        return { ok: false, error: msg, run: store.getDailyRoutineRun(run.runId), todo: store.getDailyTodo(todo.todoId) }
      }
    })().finally(() => {
      activeRoutinePromises.delete(templateId)
    })

    activeRoutinePromises.set(templateId, work)
    if (!awaitCompletion) {
      // 避免未捕获 rejection
      work.catch(() => {})
      return { ok: true, started: true, run, todo, template: tpl }
    }
    return work
  }

  function listRoutineRuns({ templateId = null, owner = null, day = null, limit = 30 } = {}) {
    return store.listDailyRoutineRuns({ templateId, owner, day, limit })
  }

  function getRoutineRun(runId) {
    const run = store.getDailyRoutineRun(runId)
    if (!run) throw todoError('ROUTINE_RUN_NOT_FOUND', '运行记录不存在', 404)
    const todo = run.todoId ? store.getDailyTodo(run.todoId) : null
    const template = run.templateId ? store.getDailyTodoTemplate(run.templateId) : null
    return { run, todo, template }
  }

  async function checkRoutineSchedules(nowMs = now()) {
    const cfg = settingsNow()
    const tz = cfg.timezone || systemTimeZone()
    const day = dayKeyInZone(nowMs, tz)
    const hour = hourOfDayInZone(nowMs, tz)
    const minuteOfDay = minuteOfDayInZone(nowMs, tz)
    const weekday = weekdayKeyInZone(nowMs, tz)

    if (isInQuietHours(hour, cfg.dailyTodo?.quietHoursStart, cfg.dailyTodo?.quietHoursEnd)) {
      return { skipped: true, reason: 'quiet_hours', day, triggeredPlans: [], triggeredRoutines: [] }
    }

    const enabledTemplates = store.listDailyTodoTemplates({ enabledOnly: true })
    const triggeredPlans = []
    const triggeredRoutines = []
    const skipped = []

    for (const tpl of enabledTemplates) {
      if (!matchesScheduleDay(tpl.scheduleDays, weekday)) {
        skipped.push({ templateId: tpl.templateId, reason: 'weekday_not_matched' })
        continue
      }
      if (tpl.owner === 'user' && tpl.generationMode === 'plan_generated') {
        const dueMin = parseScheduleMinutes(tpl.scheduleTime, 0)
        if (minuteOfDay < dueMin) {
          skipped.push({ templateId: tpl.templateId, reason: 'before_schedule_time' })
          continue
        }
        const res = await generatePlanForToday(tpl.templateId, {
          day,
          force: false,
          triggerKind: 'scheduled',
          pool: 'background',
        })
        if (res?.ok) triggeredPlans.push(tpl.templateId)
        else skipped.push({ templateId: tpl.templateId, reason: res?.reason ?? 'error' })
      } else if (tpl.owner === 'assistant' || tpl.generationMode === 'assistant_routine') {
        const dueMin = parseScheduleMinutes(tpl.scheduleTime, 9 * 60)
        if (minuteOfDay < dueMin) {
          skipped.push({ templateId: tpl.templateId, reason: 'before_schedule_time' })
          continue
        }
        const res = await runAssistantRoutine(tpl.templateId, {
          day,
          force: false,
          triggerKind: 'scheduled',
          awaitCompletion: false,
        })
        if (res?.ok && res?.started) triggeredRoutines.push(tpl.templateId)
        else skipped.push({ templateId: tpl.templateId, reason: res?.reason ?? 'error' })
      }
    }

    return { skipped: false, day, triggeredPlans, triggeredRoutines, skippedDetails: skipped }
  }

  // ------------------------------------------------------------ 统一快照投影（供 UI / API / Agent 消费）

  function enrichItem(item, { mattersById, domainsById, ticketsById }) {
    const matter = item.matterId ? mattersById.get(item.matterId) : null
    const domain = (item.domainId ? domainsById.get(item.domainId) : null)
      || (matter?.domainId ? domainsById.get(matter.domainId) : null)
    const ticket = item.ticketId ? ticketsById.get(item.ticketId) : null
    const wsPath = ticket?.workspaceRoot || item.workspacePath || null
    const wsName = ticket?.workspaceName || item.metadata?.workspaceName || workspaceNameOf(wsPath) || null
    const isTriage = item.bucket === 'in_progress' && ['waiting', 'blocked', 'failed'].includes(item.status)
    return {
      ...item,
      matterTitle: matter?.title ?? ticket?.matterTitle ?? null,
      domainName: domain?.name ?? null,
      workspaceName: wsName,
      isTriage,
      ticket: ticket ?? null,
    }
  }

  function snapshotSummary({ day = currentDay() } = {}) {
    const hasAutoOrRun = Boolean(
      store.latestDailyTodoRun({ day, status: ['completed', 'reused'] })
      || store.listDailyTodos({ day, origin: 'auto_hourly', includeDeleted: true, limit: 1 }).length,
    )
    if (lastSyncedDay !== day || !hasAutoOrRun) {
      syncDeterministic({ day, reason: 'snapshot_day_sync' })
    } else {
      // 轻量确保工单、存量 reviewable 与今日已解决事项实时对齐（毫秒级 SQLite 查询）
      const tickets = orchestrator?.listTickets?.({ limit: 200 })?.tickets ?? store.listOrchTickets({ limit: 200 })
      for (const tk of tickets) {
        projectTicketToTodo(tk, { day, recordCallback: false, notify: false })
      }
      reconcileLegacyReviewableTodos({ day, at: iso() })
      const allMatters = store.listMatters({ activeOnly: false })
      for (const m of allMatters) {
        if (m.lifecycleStatus !== 'resolved' || dayOfIso(m.updatedAt) !== day) continue
        const linked = store.findDailyTodoByKey({ matterId: m.matterId, day, includeDeleted: true })
        if (linked) {
          if (!linked.deleted && !linked.userLocked && linked.bucket !== 'done') {
            store.updateDailyTodo(linked.todoId, {
              bucket: 'done',
              status: 'done',
              needsAttention: false,
              progressPercent: 100,
              completedAt: m.updatedAt || iso(),
            }, { bumpRev: false })
          }
          continue
        }
        const resolvedRef = `matter_resolved:${m.matterId}`
        if (!store.findDailyTodoByKey({ sourceRef: resolvedRef, day, includeDeleted: true })) {
          store.createDailyTodo({
            day,
            bucket: 'done',
            origin: 'auto_hourly',
            title: clip(m.title, MAX_TITLE_LEN),
            summary: clip(m.summary || '事项已解决', MAX_SUMMARY_LEN),
            priority: 1,
            status: 'done',
            progressPercent: 100,
            matterId: m.matterId,
            domainId: m.domainId ?? null,
            sourceRef: resolvedRef,
            metadata: { resolvedMatter: true },
            completedAt: m.updatedAt || iso(),
            lastSynthesizedAt: iso(),
          }, { bumpRev: false })
        }
      }
    }

    const cfg = settingsNow()
    const tz = cfg.timezone || systemTimeZone()
    const nowMs = now()
    const allRows = store.listDailyTodos({ day, includeCrossDayInProgress: true, limit: 400 })
    const mattersById = new Map(store.listMatters({ activeOnly: false }).map((m) => [m.matterId, m]))
    const domainsById = new Map(store.listDomains().map((d) => [d.domainId, d]))
    const ticketList = orchestrator?.listTickets?.({ limit: 200 })?.tickets ?? []
    const ticketsById = new Map(ticketList.map((t) => [t.ticketId, t]))

    const enriched = allRows.map((row) => enrichItem(row, { mattersById, domainsById, ticketsById }))

    const daily = enriched
      .filter((t) => t.bucket === 'daily')
      .sort((a, b) => (
        Number(a.status === 'snoozed') - Number(b.status === 'snoozed')
        || Number(b.pinned) - Number(a.pinned)
        || Number(b.needsAttention) - Number(a.needsAttention)
        || b.priority - a.priority
        || a.sortOrder - b.sortOrder
        || String(b.updatedAt).localeCompare(String(a.updatedAt))
      ))

    const progressRank = (t) => {
      if (t.status === 'waiting' || t.status === 'blocked') return 0
      if (t.status === 'failed') return 1
      if (t.needsAttention) return 2
      return 3
    }
    const inProgress = enriched
      .filter((t) => t.bucket === 'in_progress')
      .sort((a, b) => (
        progressRank(a) - progressRank(b)
        || Number(b.pinned) - Number(a.pinned)
        || b.priority - a.priority
        || String(b.lastCallbackAt || b.updatedAt).localeCompare(String(a.lastCallbackAt || a.updatedAt))
      ))

    const done = enriched
      .filter((t) => t.bucket === 'done' && (t.day === day || dayOfIso(t.completedAt) === day))
      .sort((a, b) => String(b.completedAt || b.updatedAt).localeCompare(String(a.completedAt || a.updatedAt)))

    const templates = listTemplates()
    const recentRuns = store.listDailyTodoRuns({ day, limit: 12 })
    const recentRoutineRuns = store.listDailyRoutineRuns({ limit: 20 })
    const latestRun = recentRuns.find((r) => ['completed', 'reused'].includes(r.status)) ?? recentRuns[0] ?? null
    const lastRunAtMs = latestRun?.finishedAt ? Date.parse(latestRun.finishedAt) : (latestRun?.startedAt ? Date.parse(latestRun.startedAt) : null)
    const intervalMin = Math.max(5, Math.min(360, Number(cfg.dailyTodo.intervalMinutes) || 60))
    const failureBackoff = computeFailureBackoff(recentRuns, nowMs, { intervalMin })

    const workspaceCounts = {}
    const inProgressByOrigin = { ticket: 0, session: 0, external: 0, assistant_routine: 0 }
    let inProgressWaiting = 0
    let inProgressFailed = 0
    const inProgressReviewable = 0
    let inProgressHealthy = 0

    for (const item of inProgress) {
      if (item.origin === 'ticket') inProgressByOrigin.ticket += 1
      else if (item.origin === 'session') inProgressByOrigin.session += 1
      else if (item.origin === 'assistant_routine') inProgressByOrigin.assistant_routine += 1
      else inProgressByOrigin.external += 1

      if (item.status === 'waiting' || item.status === 'blocked') inProgressWaiting += 1
      else if (item.status === 'failed') inProgressFailed += 1
      else inProgressHealthy += 1

      if (item.workspaceName) {
        workspaceCounts[item.workspaceName] = (workspaceCounts[item.workspaceName] ?? 0) + 1
      }
    }

    const inProgressTriage = inProgressWaiting + inProgressFailed
    const hour = hourOfDayInZone(nowMs, tz)
    const userTemplates = templates.filter((t) => t.owner !== 'assistant')
    const assistantTemplates = templates.filter((t) => t.owner === 'assistant')
    const doneNewFindings = done.filter((t) => Boolean(t.metadata?.hasNewFindings)).length
    const doneUnreadFindings = done.filter((t) => Boolean(t.metadata?.hasNewFindings) && !t.metadata?.findingsRead).length

    return {
      day,
      hourSlot: hourSlotInZone(nowMs, tz),
      daily,
      inProgress,
      done,
      templates,
      recentRoutineRuns,
      counts: {
        daily: daily.filter((t) => t.status !== 'snoozed').length,
        dailyTotal: daily.length,
        dailyAttention: daily.filter((t) => t.status !== 'snoozed' && t.needsAttention).length,
        dailySnoozed: daily.filter((t) => t.status === 'snoozed').length,
        dailyPlan: daily.filter((t) => t.origin === 'plan_generated').length,
        inProgress: inProgress.length,
        inProgressTriage,
        inProgressWaiting,
        inProgressFailed,
        inProgressReviewable,
        inProgressHealthy,
        inProgressByOrigin,
        done: done.length,
        doneManual: done.filter((t) => ['manual', 'recurring', 'plan_generated'].includes(t.origin)).length,
        doneTicket: done.filter((t) => t.origin === 'ticket').length,
        doneRoutine: done.filter((t) => t.origin === 'assistant_routine').length,
        doneNewFindings,
        doneUnreadFindings,
        doneMatter: done.filter((t) => Boolean(t.metadata?.resolvedMatter)).length,
        doneCallback: done.filter((t) => ['session', 'external'].includes(t.origin)).length,
        templatesEnabled: templates.filter((t) => t.enabled).length,
        templatesTotal: templates.length,
        userTemplatesEnabled: userTemplates.filter((t) => t.enabled).length,
        userTemplatesTotal: userTemplates.length,
        assistantTemplatesEnabled: assistantTemplates.filter((t) => t.enabled).length,
        assistantTemplatesTotal: assistantTemplates.length,
      },
      workspaceCounts,
      schedule: {
        enabled: cfg.dailyTodo.enabled !== false,
        intervalMinutes: intervalMin,
        quietHoursStart: cfg.dailyTodo.quietHoursStart ?? null,
        quietHoursEnd: cfg.dailyTodo.quietHoursEnd ?? null,
        carryOverManual: cfg.dailyTodo.carryOverManual !== false,
        trackActiveSessions: cfg.dailyTodo.trackActiveSessions !== false,
        inQuietHours: isInQuietHours(hour, cfg.dailyTodo.quietHoursStart, cfg.dailyTodo.quietHoursEnd),
        running: Boolean(runningPromise),
        lastRunAt: latestRun?.finishedAt ?? latestRun?.startedAt ?? null,
        lastRunStatus: recentRuns[0]?.status ?? latestRun?.status ?? null,
        lastError: recentRuns[0]?.status === 'failed' ? (recentRuns[0]?.errorMessage ?? null) : null,
        consecutiveFailures: failureBackoff.consecutiveFailures,
        backoffUntil: failureBackoff.inBackoff ? failureBackoff.nextRetryAt : null,
        lastModelCalled: Boolean(latestRun?.modelCalled),
        nextScheduledAt: failureBackoff.inBackoff
          ? failureBackoff.nextRetryAt
          : computeNextScheduledAt(nowMs, cfg.dailyTodo, lastRunAtMs, tz),
      },
      recentRuns: recentRuns.slice(0, 6),
    }
  }

  function listTodos({ day = currentDay(), bucket = null, origin = null, includeDeleted = false } = {}) {
    const snap = snapshotSummary({ day })
    let items = [...snap.daily, ...snap.inProgress, ...snap.done]
    if (includeDeleted) {
      items = store.listDailyTodos({ day, bucket, origin, includeDeleted: true, includeCrossDayInProgress: true })
    } else {
      if (bucket) items = items.filter((t) => t.bucket === bucket)
      if (origin) items = items.filter((t) => t.origin === origin)
    }
    return {
      day: snap.day,
      items,
      counts: snap.counts,
      workspaceCounts: snap.workspaceCounts,
      templates: snap.templates,
      schedule: snap.schedule,
      recentRuns: snap.recentRuns,
    }
  }

  // ------------------------------------------------------------ 定时调度与生命周期

  async function checkHourlySchedule(nowMs = now()) {
    const cfg = settingsNow()
    if (cfg.dailyTodo?.enabled === false) return { skipped: true, reason: 'disabled' }
    if (runningPromise) return { skipped: true, reason: 'already_running' }
    const tz = cfg.timezone || systemTimeZone()
    const day = dayKeyInZone(nowMs, tz)
    const hourSlot = hourSlotInZone(nowMs, tz)
    const hour = hourOfDayInZone(nowMs, tz)
    if (isInQuietHours(hour, cfg.dailyTodo.quietHoursStart, cfg.dailyTodo.quietHoursEnd)) {
      return { skipped: true, reason: 'quiet_hours' }
    }

    const intervalMin = Math.max(5, Math.min(360, Number(cfg.dailyTodo.intervalMinutes) || 60))
    // 失败冷却退避（至少 15 分钟，连续失败指数退避至 30m/60m，杜绝每分钟重试风暴）
    const recentRuns = store.listDailyTodoRuns({ day, limit: 12 })
    const backoff = computeFailureBackoff(recentRuns, nowMs, { intervalMin })
    if (backoff.inBackoff) {
      return {
        skipped: true,
        reason: 'failure_backoff',
        consecutiveFailures: backoff.consecutiveFailures,
        backoffMinutes: backoff.backoffMinutes,
        retryAfterMs: backoff.retryAfterMs,
        nextRetryAt: backoff.nextRetryAt,
      }
    }

    const latest = store.latestDailyTodoRun({ day, status: ['completed', 'reused'] })
    if (intervalMin === 60) {
      if (latest && latest.hourSlot === hourSlot) return { skipped: true, reason: 'already_ran_this_hour' }
    } else if (latest) {
      const lastAt = Date.parse(latest.finishedAt || latest.startedAt || '')
      if (Number.isFinite(lastAt) && (nowMs - lastAt) < intervalMin * 60_000) {
        return { skipped: true, reason: 'within_interval' }
      }
    }

    return runHourlySynthesis({ force: false, triggerKind: 'hourly', pool: 'background' })
  }

  function start() {
    if (started) return
    started = true
    stopped = false

    // 启动立即做一次 0-LLM 确定性同步（静态模板 / 滚存 / 工单 / 今日已解决事项）
    try {
      syncDeterministic({ day: currentDay(), reason: 'startup' })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 今日待办启动确定性同步异常: ${err?.message ?? err}`)
    }

    // 通道 2：订阅全局 session/event
    const bus = resolveEventBus(ctx)
    if (bus && typeof bus.on === 'function') {
      try {
        const dispose = bus.on('session/event', handleSessionEvent, { global: true })
        eventDispose = typeof dispose === 'function' ? dispose : null
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 今日待办订阅 session/event 失败: ${err?.message ?? err}`)
      }
    }

    // 启动补跑检查：延迟短时间静默检查每小时重排（受失败退避保护）与到点计划/助理代办
    if (startupCatchupDelayMs >= 0) {
      startupTimer = setTimeout(() => {
        startupTimer = null
        if (stopped) return
        const cfg = settingsNow()
        const nowMs = now()
        if (cfg.dailyTodo?.enabled !== false && cfg.provider && cfg.model) {
          const day = currentDay(nowMs)
          const slot = currentHourSlot(nowMs)
          const recentRuns = store.listDailyTodoRuns({ day, limit: 12 })
          const backoff = computeFailureBackoff(recentRuns, nowMs, { intervalMin: Number(cfg.dailyTodo.intervalMinutes) || 60 })
          const latest = store.latestDailyTodoRun({ day, status: ['completed', 'reused'] })
          if (!backoff.inBackoff && (!latest || latest.hourSlot !== slot)) {
            void runHourlySynthesis({ force: false, triggerKind: 'startup_catchup', pool: 'background' })
              .catch((err) => logger?.warn?.(`dsh-assistant: 今日待办启动补跑异常: ${err?.message ?? err}`))
          }
        }
        void checkRoutineSchedules(nowMs).catch((err) => {
          logger?.warn?.(`dsh-assistant: 启动检查每日计划与助理代办异常: ${err?.message ?? err}`)
        })
      }, startupCatchupDelayMs)
      startupTimer.unref?.()
    }

    tickTimer = setInterval(() => {
      if (stopped) return
      const nowMs = now()
      void checkHourlySchedule(nowMs).catch((err) => {
        logger?.warn?.(`dsh-assistant: 今日待办定时巡检异常: ${err?.message ?? err}`)
      })
      void checkRoutineSchedules(nowMs).catch((err) => {
        logger?.warn?.(`dsh-assistant: 每日计划与助理代办定时巡检异常: ${err?.message ?? err}`)
      })
    }, TICK_INTERVAL_MS)
    tickTimer.unref?.()
  }

  async function stop() {
    stopped = true
    started = false
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
    try { eventDispose?.() } catch (err) { logger?.debug?.(`dsh-assistant: 释放今日待办会话事件订阅失败: ${err?.message ?? err}`) }
    eventDispose = null
    for (const entry of sessionLive.values()) {
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
    }
    sessionLive.clear()
    for (const entry of activeRoutineSessions.values()) {
      try {
        entry.cancel?.()
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 停止时清理活跃助理代办会话异常: ${err?.message ?? err}`)
      }
    }
    if (runningPromise) {
      await runningPromise.catch((err) => logger?.debug?.(`dsh-assistant: 等待今日待办重排收尾异常: ${err?.message ?? err}`))
    }
    if (activePlanPromises.size > 0) {
      await Promise.allSettled([...activePlanPromises.values()])
    }
    if (activeRoutinePromises.size > 0) {
      await Promise.allSettled([...activeRoutinePromises.values()])
    }
  }

  return {
    start,
    stop,
    syncDeterministic,
    runHourlySynthesis,
    checkHourlySchedule,
    checkRoutineSchedules,
    generatePlanForToday,
    runAssistantRoutine,
    listRoutineRuns,
    getRoutineRun,
    isRoutineSession,
    onTicketChanged,
    projectTicketToTodo,
    handleSessionEvent,
    isSessionEligibleForTracking,
    receiveCallback: receiveCallbackAndNotify,
    listTodos,
    createTodo,
    updateTodo,
    deleteTodo,
    promoteToTicket,
    listTemplates,
    createTemplate,
    updateTemplate,
    deleteTemplate,
    snapshotSummary,
    status: () => ({
      started,
      running: Boolean(runningPromise),
      runningPlans: activePlanPromises.size,
      runningRoutines: activeRoutinePromises.size,
      trackedSessions: sessionLive.size,
      day: currentDay(),
      hourSlot: currentHourSlot(),
    }),
  }
}
