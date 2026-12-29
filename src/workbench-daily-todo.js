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
import { basename, dirname, join } from 'node:path'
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
  isCrossPlatformPathInside,
  isHiddenWorktreePath,
  isPathInside,
  normalizeAssistantAliasPaths,
  normalizePathForCompare,
  systemTimeZone,
} from './workbench-path-utils.js'
import {
  ANALYSIS_SESSION_META_KEY,
  extractAssistantTextOnly,
  extractTurnOutputFromEvents,
} from './workbench-session-llm.js'
import { dayKeyInZone } from './workbench-telemetry.js'
import { createSystemScheduleProvider } from './workbench-system-schedule.js'
import { createFeishuSourceProvider } from './workbench-feishu-source.js'

const TICK_INTERVAL_MS = 60_000
const DEFAULT_SESSION_THROTTLE_MS = 1_200
const DEFAULT_ROUTINE_TIMEOUT_MS = 300_000
const DEFAULT_EVENT_REFRESH_DEBOUNCE_MS = 20_000
const DEFAULT_FAILURE_BACKOFF_MIN = 15
const MAX_FAILURE_BACKOFF_MIN = 60
const MAX_TITLE_LEN = 120
const MAX_SUMMARY_LEN = 320
const URGENT_ALERT_COOLDOWN_MS = 4 * 3_600_000
const DRILLDOWN_MAX_REQUESTS = 3
const DRILLDOWN_CACHE_TTL_MS = 24 * 3_600_000
const DRILLDOWN_ALLOWED_KINDS = new Set(['feishu_chat', 'session', 'ticket', 'matter', 'episode'])
const DRILLDOWN_DISMISS_FEEDBACK = new Set(['not_urgent', 'skip', 'defer_evening'])

export const NEXT_STEP_PLAN_META_KEY = 'daily_todo_next_step_plan_v1'
export const NEXT_STEP_FEEDBACK_META_KEY = 'daily_todo_feedback_v1'
const URGENT_ALERT_LEDGER_META_KEY = 'daily_todo_urgent_alerts_v1'

const STRONG_WORK_PATTERN = /工作台|插件|算力|模型|训练|评测|部署|私有化|内网|开源|接口|契约|架构|代码|仓库|重构|脚本|客户端|平台建设|科研|专利|实验室|医院整包|白屏|网关|协议|工单|编排|听觉中枢|声纹|灰度|压测|发版|流水线|token|dsh|agent-mesh|motactic|novamemory|medicine-rss|remotedesk|gsai|lora|mcp|asr/iu
const STRONG_LIFE_PATTERN = /子女教育|家校沟通|孩子学习|孩子|辅导作业|放学|家长会|父母|家人|家庭|配偶|老婆|老公|宝宝|个人置业|买房|购房|租房|房产|露台|小高层|资产配置|家庭理财|银行卡|汇丰|香港卡|不动账户|信用卡|社保|公积金|个人体检|体检|看病|就医|运动计划|体能|健身|跑步|慢跑|减脂|休假|旅游|机票|酒店|护照|签证|驾照|车险|房贷|房租|物业费|水电煤|快递|买菜|生日|纪念日|亲友|聚餐|宠物|日常生活/u

const URGENCY_RANK = Object.freeze({ now: 0, next: 1, today: 2, later: 3 })
const VALID_CATEGORIES = new Set(['work', 'life'])
const VALID_ACTION_KINDS = new Set(['open_session', 'ask_assistant', 'promote_ticket', 'resolve_matter', 'offline_do'])
const VALID_SOURCE_CHANNELS = new Set([
  'session',
  'ticket',
  'matter',
  'recording',
  'calendar',
  'reminder',
  'feishu_calendar',
  'feishu_im',
  'manual',
  'plan',
  'routine',
])

/**
 * 合并本机 macOS 日历与飞书日历日程，若同一日程已同步到两边（标题相同且开始时间相差 ≤ 5 分钟）则自动去重。
 */
function dedupeCalendarEvents(appleEvents = [], feishuEvents = []) {
  const merged = []
  const pushWithSource = (ev, source) => {
    if (!ev?.title) return
    const key = normalizeTitleKey(ev.title)
    const startMs = ev.startAt ? Date.parse(ev.startAt) : NaN
    const dup = merged.find((ex) => {
      if (normalizeTitleKey(ex.title) !== key) return false
      const exMs = ex.startAt ? Date.parse(ex.startAt) : NaN
      if (Number.isFinite(startMs) && Number.isFinite(exMs)) {
        return Math.abs(startMs - exMs) <= 5 * 60_000
      }
      return Boolean(ex.isAllDay) === Boolean(ev.isAllDay)
    })
    if (dup) {
      if (!dup.location && ev.location) dup.location = ev.location
      if (!dup.notes && ev.notes) dup.notes = ev.notes
      return
    }
    merged.push({ ...ev, source: ev.source || source })
  }
  for (const ev of Array.isArray(feishuEvents) ? feishuEvents : []) pushWithSource(ev, 'feishu')
  for (const ev of Array.isArray(appleEvents) ? appleEvents : []) pushWithSource(ev, 'apple')
  merged.sort((a, b) => String(a.startAt || '9999').localeCompare(String(b.startAt || '9999')))
  return merged
}

export function normalizeUrgencyLevel(raw, fallback = 'today') {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'now' || s === 'urgent' || s === 'immediate' || s === 'p0') return 'now'
  if (s === 'next' || s === 'high' || s === 'p1') return 'next'
  if (s === 'today' || s === 'normal' || s === 'p2') return 'today'
  if (s === 'later' || s === 'low' || s === 'p3') return 'later'
  return fallback
}

export function urgencyFromPriority(priority, needsAttention = false) {
  if (needsAttention || Number(priority) >= 3) return 'now'
  if (Number(priority) === 2) return 'next'
  if (Number(priority) <= 0) return 'later'
  return 'today'
}

export function classifyTodoCategory({
  explicitCategory = null,
  domain = null,
  matter = null,
  title = '',
  summary = '',
  workspacePath = '',
  sessionId = '',
  ticketId = '',
  calendarName = '',
  listName = '',
} = {}) {
  const explicit = String(
    explicitCategory
    ?? matter?.userOverrides?.category
    ?? domain?.userOverrides?.category
    ?? '',
  ).trim().toLowerCase()
  if (VALID_CATEGORIES.has(explicit)) return explicit

  const domainName = String(domain?.name ?? '').trim()
  const domainText = `${domainName} ${domain?.definition ?? ''}`.trim()
  const scheduleMeta = `${calendarName ?? ''} ${listName ?? ''}`.trim()
  const contentText = `${matter?.title ?? ''} ${matter?.summary ?? ''} ${title ?? ''} ${summary ?? ''}`.trim()

  if (domainName && STRONG_LIFE_PATTERN.test(domainName) && !STRONG_WORK_PATTERN.test(domainName)) return 'life'
  if (domainName && STRONG_WORK_PATTERN.test(domainName)) return 'work'
  if (domainText && STRONG_LIFE_PATTERN.test(domainText) && !STRONG_WORK_PATTERN.test(domainText)) return 'life'
  if (domainText && STRONG_WORK_PATTERN.test(domainText)) return 'work'

  if (scheduleMeta && /生活|家庭|个人|健康|家校/u.test(scheduleMeta)) return 'life'

  if (sessionId || ticketId || workspacePath) {
    if (STRONG_LIFE_PATTERN.test(contentText) && !STRONG_WORK_PATTERN.test(contentText)) return 'life'
    return 'work'
  }
  if (STRONG_LIFE_PATTERN.test(contentText) && !STRONG_WORK_PATTERN.test(contentText)) return 'life'
  return 'work'
}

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

const DAILY_TODO_SYSTEM_PROMPT = `你是个人助理工作台的「今日下一步」全局参谋引擎。你的读者就是工作台主人本人。
你的唯一目标：**综合主人此刻的全部工作情况（各项目活跃会话、工单、项目关键决策与阻塞、飞书日历与飞书近期重要对话）以及日常生活情况（家庭与子女教育、置业资产、个人事务、听记录音中的口头承诺、本机日历与提醒事项、个人长期计划与手动待办），结合当前时间点与紧急程度，给出清晰排序的「下一步行动建议」。** 你只输出一次严格 JSON，不调用工具。

# 核心纪律（严控信噪比，工作 + 生活全盘兼顾！）
1. **面向本人视角**：严禁写「用户提出」「用户询问」「待用户确认」等第三人称表达；直接告诉主人下一步做什么，确需指代本人用「你」。
2. **以「此刻下一步最该干什么」为核心排序（urgency）**：
   - \`now\`（立刻处理）：正在卡住的审批/提问会话、刚跑完关键阶段等你验收的会话、临近开始的本机或飞书日程（≤45分钟）、已过期或紧急截止的提醒/工作/生活事、飞书里紧急 @你 或高优待回复单聊、阻塞他人的高优拍板；
   - \`next\`（接下来做）：今天最值得推进的 2–4 件重点工作下一步、飞书近期单聊/群聊待你回复的重要消息，或顺应当前时段的生活关键事（例如工作日工作时间内办理银行/行政事、放学傍晚跟进孩子学习复述与家校事）；
   - \`today\`（今日内）：今天适合找空档处理的工作与生活事项；
   - \`later\`（可稍后/委托）：低紧迫事项、或主人已反馈「不急」的事项、或适合先交小助理代办的事。
3. **工作与生活同等重要，绝不让高频编码挤掉生活事**：
   - 同时审视「活跃/近期项目会话」「工作领域事项」「日常生活与个人领域」「听记录音/口头待办」「本机与飞书日历/提醒事项」「飞书近期重要对话」与「主人个人生活节奏说明」；
   - 正常在后台顺利运行、目前无需主人介入的会话/工单**不要**塞进 \`now\` 打扰主人；只有等待审批/回复、报错阻塞、或刚完成实质改动待验收/推进的会话才作为具体下一步建议提出。
4. **每条建议必须具体、可立刻执行**：
   - 严禁原封不动照搬宽泛项目标题（如「xxx LoRA 训练与评测」）；必须落到具体下一步动作（如「复核 agent-mesh V3.2 四项重构方案并拍板」「趁工作日下午办理汇丰香港卡网银自助激活」「放学后抽查孩子英语疑问句复述」）；
   - 每条提供简锐的 \`whyNow\`（为什么现在做：紧迫度/截止/阻塞/时段依据，≤90字）和 \`nextStep\`（着手后第一步怎么做，≤100字），并标注 \`category\`（\`work\` 或 \`life\`）与 \`actionKind\`（\`open_session | ask_assistant | promote_ticket | resolve_matter | offline_do\`）。
5. **尊重主人已有清单、锁定与反馈**：
   - 如果某条建议对应已存在的手动待办、例行任务、动态计划、活跃会话或工单，务必填上其真实 \`todoId\` / \`sessionId\` / \`ticketId\`（用于排序和补充 \`whyNow\`/\`nextStep\`，绝不重复新建）；
   - 尊重主人的近期反馈（标过「不急/跳过/暂缓」的不要再强推回 \`now\`）；
   - 若已有未锁定的 \`origin=auto_hourly\` 旧待办已过时、重复或只是照搬项目名，可将 \`todoId\` 放入 \`dropTodoIds\`。
6. **只引用真实白名单 ID**：\`todoId\`、\`sessionId\`、\`ticketId\`、\`matterId\`、\`evidenceIds\` 必须来自本次输入材料中真实出现的 ID，严禁编造。
7. **按需有界下钻（绝不盲目全量下钻）**：
   - **默认 1 轮直接出结果**：如果现有摘要（以及「已缓存的深度明细」）已经足以判断紧迫度并给出清晰下一步，**直接输出完整 \`recommendations\`，不要填 \`drilldownRequests\`**；
   - **仅在存在关键信息盲区时申请下钻**：只有当输入末尾「可按需下钻清单」中有 1–3 个对象仅凭一句话摘要无法判断紧迫度、是否已被他人处理或具体下一步动作时，才在 \`drilldownRequests\` 中点名申请（**最多 3 项**），此时可省略 \`recommendations\`，等待系统补齐细节后进入第 2 轮定稿；
   - 严禁申请未在「可按需下钻清单」中的对象，也严禁对已缓存/未变化的对象重复申请下钻。

# 输出严格 JSON（不写前言）
\`\`\`json
{
  "situationSummary": "一句话全局态势总结（工作+生活+当下节奏，≤90字）",
  "recommendations": [
    {
      "todoId": "可选：关联已有 todoId（手动/例行/计划/会话/工单/旧自动项）",
      "sessionId": "可选：真实项目会话 ID",
      "ticketId": "可选：真实工单 ID",
      "matterId": "可选：真实 mat:... ID",
      "category": "work | life",
      "sourceChannel": "session | ticket | matter | recording | calendar | reminder | feishu_calendar | feishu_im | manual | plan | routine",
      "urgency": "now | next | today | later",
      "title": "主人下一步具体要做的动作（≤44字）",
      "whyNow": "为什么现在做：紧迫度/截止/阻塞/时段依据（≤90字）",
      "nextStep": "着手后具体怎么推进的一句话指引（≤100字）",
      "actionKind": "open_session | ask_assistant | promote_ticket | resolve_matter | offline_do",
      "timeWindow": "立刻 | 上午 | 下午 | 傍晚 | 今晚 | 今日内",
      "estimatedMinutes": 15,
      "dueAt": "可选 ISO 截止时间",
      "priority": 3,
      "needsAttention": true,
      "evidenceIds": ["可选：真实 ev:... ID"]
    }
  ],
  "dropTodoIds": ["可选：不再需要的未锁定 auto_hourly todoId"],
  "drilldownRequests": [
    {
      "targetKind": "feishu_chat | session | ticket | matter | episode",
      "targetId": "仅限输入末尾可按需下钻清单中的真实 ID",
      "reason": "为什么要补查该对象（≤50字）"
    }
  ]
}
\`\`\`
priority 取值：3=紧急/立刻处理，2=重要重点，1=常规，0=低优。`

const DAILY_TODO_FINALIZE_SYSTEM_PROMPT = DAILY_TODO_SYSTEM_PROMPT.replace(
  /7\. \*\*按需有界下钻[\s\S]*?(?=\n# 输出严格 JSON)/u,
  '7. **本轮为下钻补查后的最终定稿轮**：输入已附带全部补齐的深度明细。**必须直接输出完整最终的 `recommendations`，严禁再输出 `drilldownRequests`**（即使某些对象仍无更多细节，也要基于现有信息给出最合理的排序与下一步动作）。\n',
)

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

const WEEKDAY_CN_MAP = Object.freeze({
  sun: '周日', mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五', sat: '周六',
})

export function describeTimeContext(nowMs, timeZone = systemTimeZone()) {
  const tz = timeZone || systemTimeZone()
  const day = dayKeyInZone(nowMs, tz)
  const mins = minuteOfDayInZone(nowMs, tz)
  const hour = Math.floor(mins / 60) % 24
  const minute = mins % 60
  const clock = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  const weekdayKey = weekdayKeyInZone(nowMs, tz)
  const weekdayLabel = WEEKDAY_CN_MAP[weekdayKey] ?? weekdayKey
  const isWeekend = weekdayKey === 'sat' || weekdayKey === 'sun'
  let dayPart = 'afternoon'
  let dayPartLabel = '下午'
  if (hour < 6) { dayPart = 'late_night'; dayPartLabel = '深夜' }
  else if (hour < 9) { dayPart = 'early_morning'; dayPartLabel = '清晨' }
  else if (hour < 12) { dayPart = 'morning'; dayPartLabel = '上午' }
  else if (hour < 14) { dayPart = 'midday'; dayPartLabel = '中午' }
  else if (hour < 17) { dayPart = 'afternoon'; dayPartLabel = '下午' }
  else if (hour < 20) { dayPart = 'evening'; dayPartLabel = '傍晚' }
  else { dayPart = 'night'; dayPartLabel = '晚间' }
  return {
    nowIso: new Date(nowMs).toISOString(),
    day,
    hour,
    minute,
    clock,
    weekdayKey,
    weekdayLabel,
    isWeekend,
    dayPart,
    dayPartLabel,
    timeZone: tz,
  }
}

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
  scheduleProvider = null,
  enableSystemSchedule = false,
  feishuProvider = null,
  enableFeishuSource = false,
  resolveAssistantWorkspace = () => '',
  resolveAnalysisWorkspace = () => '',
  resolveRoutineWorkspace = () => '',
  onPetNotice = null,
  onPetNoticeClear = null,
  onChanged = () => {},
  logger = console,
  now = () => Date.now(),
  startupCatchupDelayMs = 1_500,
  sessionFlushThrottleMs = DEFAULT_SESSION_THROTTLE_MS,
  routineTurnTimeoutMs = DEFAULT_ROUTINE_TIMEOUT_MS,
  eventRefreshDebounceMs = DEFAULT_EVENT_REFRESH_DEBOUNCE_MS,
} = {}) {
  if (!store) throw new Error('createDailyTodoEngine 需要 store')

  const service = (name) => readService(ctx, name) ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()
  const systemSchedule = scheduleProvider || (enableSystemSchedule ? createSystemScheduleProvider({ logger, now }) : null)
  const feishuStateDir = store.filePath && store.filePath !== ':memory:'
    ? join(dirname(store.filePath), 'feishu-bridge')
    : ''
  const feishuSource = feishuProvider || (enableFeishuSource
    ? createFeishuSourceProvider({
      stateDir: feishuStateDir,
      onAuthCompleted: (synced) => {
        if (stopped) return
        onChanged({ kind: 'feishu_synced', status: synced?.status ?? 'authorized' })
        if (synced?.status === 'authorized') scheduleEventRefresh('feishu_authorized')
      },
      logger,
      now,
    })
    : null)

  let started = false
  let stopped = false
  let tickTimer = null
  let startupTimer = null
  let eventRefreshTimer = null
  let eventDispose = null
  let runningPromise = null
  let lastSyncedDay = null
  let routineInstructionsSyncedDir = ''

  // 通道 2（手开活跃 DSH 会话）内存态与节流刷新
  const sessionLive = new Map() // sid -> { title, cwd, status, phaseText, todoProgress, progressPercent, needsAttention, waitReason, lastSnippet, lastEventMs, lastFlushMs, timer, titleFetched }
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
        lifeContext: '',
        includeAppleCalendar: true,
        includeAppleReminders: true,
        includeFeishuCalendar: true,
        includeFeishuIm: true,
        feishuCliPath: '',
        alertUrgentViaPet: true,
        autoRefreshOnEvents: true,
        ...(s?.dailyTodo ?? {}),
      },
    }
  }

  function readAlertLedger() {
    const raw = store.getMeta?.(URGENT_ALERT_LEDGER_META_KEY, null)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  }

  function writeAlertLedger(ledger) {
    try {
      const entries = Object.entries(ledger)
        .filter(([, ts]) => Number.isFinite(Number(ts)))
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 80)
      store.setMeta?.(URGENT_ALERT_LEDGER_META_KEY, Object.fromEntries(entries))
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 写入高紧迫提醒去重台账跳过: ${err?.message ?? err}`)
    }
  }

  function maybePushUrgentPetNotice({ alertKey, title, body, sessionId = null }) {
    if (typeof onPetNotice !== 'function' || !alertKey || !title) return false
    const cfg = settingsNow()
    if (cfg.dailyTodo?.alertUrgentViaPet === false) return false
    const curMs = now()
    const tz = cfg.timezone || systemTimeZone()
    const hour = hourOfDayInZone(curMs, tz)
    if (isInQuietHours(hour, cfg.dailyTodo?.quietHoursStart, cfg.dailyTodo?.quietHoursEnd)) return false

    const ledger = readAlertLedger()
    const prevAt = Number(ledger[alertKey] ?? 0)
    if (prevAt > 0 && (curMs - prevAt) < URGENT_ALERT_COOLDOWN_MS) return false

    try {
      const pushed = onPetNotice({
        id: `next-step:${alertKey}`,
        title: clip(title, 64),
        body: clip(body || title, 120),
        ...(sessionId ? { sessionId } : {}),
      })
      if (pushed !== false) {
        ledger[alertKey] = curMs
        writeAlertLedger(ledger)
        return true
      }
      return false
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 推送高紧迫下一步宠物提醒跳过: ${err?.message ?? err}`)
      return false
    }
  }

  function scheduleEventRefresh(reason = 'signal') {
    if (stopped || !started) return
    const cfg = settingsNow()
    if (cfg.dailyTodo?.enabled === false || cfg.dailyTodo?.autoRefreshOnEvents === false) return
    if (!telemetry || !cfg.provider || !cfg.model) return
    const curMs = now()
    const tz = cfg.timezone || systemTimeZone()
    if (isInQuietHours(hourOfDayInZone(curMs, tz), cfg.dailyTodo?.quietHoursStart, cfg.dailyTodo?.quietHoursEnd)) return
    const day = currentDay(curMs)
    const recentRuns = store.listDailyTodoRuns({ day, limit: 12 })
    const backoff = computeFailureBackoff(recentRuns, curMs, { intervalMin: Number(cfg.dailyTodo?.intervalMinutes) || 60 })
    if (backoff.inBackoff) return

    if (eventRefreshTimer) clearTimeout(eventRefreshTimer)
    const delay = Math.max(50, Number(eventRefreshDebounceMs) || DEFAULT_EVENT_REFRESH_DEBOUNCE_MS)
    eventRefreshTimer = setTimeout(() => {
      eventRefreshTimer = null
      if (stopped || runningPromise) return
      void runHourlySynthesis({ force: false, triggerKind: `event_${reason}`, pool: 'background' })
        .catch((err) => logger?.debug?.(`dsh-assistant: 事件触发下一步重算跳过(${reason}): ${err?.message ?? err}`))
    }, delay)
    eventRefreshTimer.unref?.()
  }

  function readRecentFeedback(day = currentDay()) {
    const raw = store.getMeta?.(NEXT_STEP_FEEDBACK_META_KEY, [])
    if (!Array.isArray(raw)) return []
    const cutoffMs = now() - 48 * 3_600_000
    return raw.filter((f) => {
      if (!f || typeof f !== 'object') return false
      if (f.day === day) return true
      const ts = f.at ? Date.parse(f.at) : NaN
      return Number.isFinite(ts) && ts >= cutoffMs
    })
  }

  function appendFeedbackRecord(record) {
    const raw = store.getMeta?.(NEXT_STEP_FEEDBACK_META_KEY, [])
    const list = Array.isArray(raw) ? raw.slice(-39) : []
    list.push(record)
    store.setMeta?.(NEXT_STEP_FEEDBACK_META_KEY, list)
    return record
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
    if (store.assistantSessionIds?.().has(sid)) return { ok: false, reason: 'bound_assistant_session' }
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
    const aliasPaths = normalizeAssistantAliasPaths(settingsNow()?.assistantSessionAliasPaths)
    if (cwd && aliasPaths.some((alias) => isCrossPlatformPathInside(cwd, alias))) {
      return { ok: false, reason: 'assistant_workspace' }
    }
    if (cwd && isHiddenWorktreePath(cwd)) {
      return { ok: false, reason: 'ticket_worktree' }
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
          ...(entry.lastSnippet ? { lastSnippet: entry.lastSnippet } : {}),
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
      if (!isDone && targetNeedsAttention && ['waiting', 'blocked', 'failed'].includes(targetStatus)) {
        maybePushUrgentPetNotice({
          alertKey: `session:${sid}:${targetWaitReason || targetStatus}`,
          title: `${wsName ? `${wsName} · ` : ''}${todo.title}`,
          body: `${entry.phaseText || '需要你处理'}（点击直达会话）`,
          sessionId: sid,
        })
      } else if (isDone || targetStatus === 'in_progress') {
        try {
          onPetNoticeClear?.(`next-step:session:${sid}:approval`, 'resolved')
          onPetNoticeClear?.(`next-step:session:${sid}:question`, 'resolved')
          onPetNoticeClear?.(`next-step:session:${sid}:blocked`, 'resolved')
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 清理会话宠物提醒跳过: ${err?.message ?? err}`)
        }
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
      lastSnippet: '',
      lastEventMs: curMs,
      lastFlushMs: 0,
      lastSeq: 0,
      timer: null,
      titleFetched: Boolean(rawTitle),
    }

    // 轻量捕捉本轮最新对话/回复片段（供「下一步建议」理解各项目会话当下语义，0 LLM）
    if (rawEvent?.type === 'assistant/message') {
      const txt = extractAssistantTextOnly(rawEvent)
      if (txt) entry.lastSnippet = clip(txt, 160)
    } else if (rawEvent?.type === 'user/message') {
      const parts = Array.isArray(rawEvent?.data?.content) ? rawEvent.data.content : []
      const txt = parts.filter((p) => p?.type === 'text' && p.text).map((p) => p.text).join(' ')
      if (txt) entry.lastSnippet = clip(`你：${txt}`, 160)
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
        entry.summary = entry.phaseText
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
        entry.summary = entry.phaseText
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
    if (
      norm.kind === SessionEventKind.TURN_END
      || norm.kind === SessionEventKind.APPROVAL_ASKED
      || (norm.kind === SessionEventKind.TOOL_CALL && norm.asksUser)
    ) {
      scheduleEventRefresh(norm.kind === SessionEventKind.TURN_END ? 'session_turn_end' : 'session_waiting')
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
    const curMs = now()
    const legacyInProgress = store.listDailyTodos({
      day,
      bucket: 'in_progress',
      includeCrossDayInProgress: true,
      limit: 400,
    })
    for (const item of legacyInProgress) {
      const lastAtStr = item.completedAt || item.lastCallbackAt || item.updatedAt || at
      const lastAtMs = Date.parse(lastAtStr)
      const idleMs = Number.isFinite(lastAtMs) ? Math.max(0, curMs - lastAtMs) : 0
      const isStaleFinishedSession = item.origin === 'session'
        && item.status === 'in_progress'
        && !item.needsAttention
        && item.phaseText === '本轮已完成'
      // 超过 12h 无活动的非锁定普通会话 / 超过 24h 无活动的旧异常手动会话自动归位至其原始日期，避免几天前的僵尸会话长期霸占今日焦点
      const isGhostSession = item.origin === 'session'
        && !item.userLocked
        && !item.pinned
        && (
          (item.status === 'in_progress' && idleMs > 12 * 3_600_000)
          || (['waiting', 'blocked', 'failed'].includes(item.status) && idleMs > 24 * 3_600_000)
        )
      if (item.status !== 'reviewable' && !isStaleFinishedSession && !isGhostSession) continue
      const doneAt = lastAtStr
      const doneDay = dayOfIso(doneAt) || item.day || day
      store.updateDailyTodo(item.todoId, {
        day: doneDay,
        bucket: 'done',
        status: 'done',
        needsAttention: false,
        waitReason: null,
        progressPercent: 100,
        phaseText: isGhostSession
          ? '历史会话已归档'
          : (item.phaseText && item.phaseText !== '可验收'
            ? item.phaseText
            : (item.origin === 'session' ? '本轮已完成' : '已完成')),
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

  // ------------------------------------------------------------ 慢回路：全局工作+生活下一步建议引擎 + 0-LLM 指纹复用

  function readSessionLastSnippet(sid, fallbackSnippet = '') {
    const live = sessionLive.get(sid)
    if (live?.lastSnippet) return live.lastSnippet
    if (fallbackSnippet) return fallbackSnippet
    try {
      const evs = store.listSourceEvents?.(`session:${sid}`) ?? []
      if (!evs.length) return ''
      for (let i = evs.length - 1; i >= Math.max(0, evs.length - 4); i -= 1) {
        const text = clip(evs[i]?.content ?? '', 160)
        if (text) return `${evs[i]?.role === 'user' ? '你：' : ''}${text}`
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取会话末尾摘要跳过(${sid}): ${err?.message ?? err}`)
    }
    return ''
  }

  function buildSynthesisInput(day, { schedule = null, feishu = null } = {}) {
    const nowMs = now()
    const cfg = settingsNow()
    const tz = cfg.timezone || systemTimeZone()
    const timeCtx = describeTimeContext(nowMs, tz)
    try {
      store.pruneExpiredDrilldownCache?.({ nowMs })
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 清理过期下钻缓存跳过: ${err?.message ?? err}`)
    }
    const workCutoffIso = new Date(nowMs - 48 * 3_600_000).toISOString()
    const lifeCutoffIso = new Date(nowMs - 72 * 3_600_000).toISOString()
    const freshAudioCutoffIso = new Date(nowMs - 12 * 3_600_000).toISOString()
    const domainsById = new Map(store.listDomains().map((d) => [d.domainId, d]))
    const snapshot = store.latestAttentionSnapshot?.()
    const rankedById = new Map((snapshot?.payload?.ranked ?? []).map((r, idx) => [r.matterId, { ...r, order: idx }]))

    const inProgressRows = store.listDailyTodos({ day, bucket: 'in_progress', includeCrossDayInProgress: true, limit: 200 })
    const inProgressMatterIds = new Set(inProgressRows.map((t) => t.matterId).filter(Boolean))

    // 1) 分层抽样 L2 活跃事项：工作域（≤18）与生活/个人域（≤12）各自独立配额，防止高频代码项目挤掉生活事项
    const allOpenMatters = store.listMatters({ activeOnly: false })
      .filter((m) => ['active', 'waiting'].includes(m.lifecycleStatus))
      .map((m) => {
        const domain = m.domainId ? (domainsById.get(m.domainId) ?? null) : null
        const claims = store.listClaims({ subjectKind: 'matter', subjectId: m.matterId })
          .filter((c) => !isExcluded(c.status))
          .slice(0, 8)
        const contested = claims.filter((c) => c.status === 'contested')
        const rank = rankedById.get(m.matterId)
        const category = classifyTodoCategory({ domain, matter: m })
        return {
          matterId: m.matterId,
          version: m.version,
          title: m.title,
          status: m.lifecycleStatus,
          category,
          domain: domain?.name ?? null,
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

    const sortMatters = (a, b) => (
      Number(b.needsDecision) - Number(a.needsDecision)
      || Number(a.status === 'active') - Number(b.status === 'active') * -1
      || String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    )
    const workMatters = allOpenMatters.filter((m) => m.category !== 'life').sort(sortMatters).slice(0, 18)
    const lifeMatters = allOpenMatters.filter((m) => m.category === 'life').sort(sortMatters).slice(0, 12)
    const activeMatters = [...workMatters, ...lifeMatters]

    // 2) 分层近期经历：生活/会议录音（72h，独立配额 ≤10）与项目会话纪要（48h，≤8）
    const allEpisodes = store.listEpisodes({ limit: 80 })
    const recordingEpisodes = allEpisodes
      .filter((ep) => ['meeting', 'voice_memo', 'routine_chat'].includes(ep.episodeKind))
      .filter((ep) => !ep.endedAt || ep.endedAt >= lifeCutoffIso || ep.createdAt >= lifeCutoffIso)
      .filter((ep) => Boolean(clip(ep.summary, 10)))
      .slice(0, 10)
      .map((ep) => ({
        episodeId: ep.episodeId,
        kind: ep.episodeKind,
        title: clip(ep.title || ep.sourceId, 80),
        summary: clip(ep.summary || '', 180),
        endedAt: ep.endedAt || ep.createdAt,
      }))

    const workEpisodes = allEpisodes
      .filter((ep) => ep.episodeKind === 'work_session')
      .filter((ep) => !ep.endedAt || ep.endedAt >= workCutoffIso || ep.createdAt >= workCutoffIso)
      .filter((ep) => Boolean(clip(ep.summary, 10)))
      .slice(0, 8)
      .map((ep) => ({
        episodeId: ep.episodeId,
        kind: ep.episodeKind,
        title: clip(ep.title || ep.sourceId, 80),
        summary: clip(ep.summary || '', 180),
        endedAt: ep.endedAt || ep.createdAt,
      }))

    // 近 12 小时刚转写、尚未完成 Stage 1 消化的最新录音对话片段（及时捕获刚说过的生活/工作安排）
    let freshAudioSnippets = []
    try {
      const recentRec = store.listRecentRecordingEvents?.({ limit: 24, since: freshAudioCutoffIso }) ?? []
      const seenSources = new Set()
      for (const ev of recentRec) {
        const text = clip(ev.content, 160)
        if (!text || text.length < 8) continue
        const key = `${ev.sourceId}:${ev.eventId}`
        if (seenSources.has(key)) continue
        seenSources.add(key)
        freshAudioSnippets.push({
          eventId: ev.eventId,
          sourceTitle: clip(ev.sourceTitle || ev.sourceId, 60),
          speaker: clip(ev.role || '', 24),
          text,
          occurredAt: ev.occurredAt || ev.createdAt,
        })
        if (freshAudioSnippets.length >= 6) break
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取近期原始录音片段跳过: ${err?.message ?? err}`)
    }

    const recentEpisodes = [...recordingEpisodes, ...workEpisodes]

    // 3) 当前全部待办、活跃/近期项目会话与受管工单态势
    const currentTodos = store.listDailyTodos({ day, includeCrossDayInProgress: true, limit: 200 })
      .map((t) => ({
        todoId: t.todoId,
        bucket: t.bucket,
        origin: t.origin,
        title: t.title,
        summary: clip(t.summary, 120),
        phaseText: clip(t.phaseText || '', 80),
        status: t.status,
        priority: t.priority,
        needsAttention: t.needsAttention,
        waitReason: t.waitReason,
        matterId: t.matterId,
        sessionId: t.sessionId,
        ticketId: t.ticketId,
        workspaceName: t.metadata?.workspaceName || workspaceNameOf(t.workspacePath),
        category: classifyTodoCategory({
          explicitCategory: t.metadata?.category,
          domain: t.domainId ? domainsById.get(t.domainId) : null,
          title: t.title,
          summary: t.summary,
          workspacePath: t.workspacePath,
          sessionId: t.sessionId,
          ticketId: t.ticketId,
        }),
        userLocked: t.userLocked,
        pinned: t.pinned,
        version: t.version,
        lastCallbackAt: t.lastCallbackAt,
        completedAt: t.completedAt,
        lastSnippet: t.sessionId ? readSessionLastSnippet(t.sessionId, t.metadata?.lastSnippet || '') : '',
      }))

    const activeSessionsAndTickets = currentTodos
      .filter((t) => ['session', 'ticket'].includes(t.origin) && (t.bucket === 'in_progress' || (t.bucket === 'done' && t.completedAt && dayOfIso(t.completedAt) === day)))
      .slice(0, 14)

    // 4) 本机日历/提醒事项 + 飞书日历与近期重要对话
    const effectiveSchedule = schedule || systemSchedule?.peek?.() || { supported: false, events: [], reminders: [] }
    const effectiveFeishu = feishu || feishuSource?.peek?.() || { available: false, status: 'idle', events: [], conversations: [] }
    const scheduleEvents = dedupeCalendarEvents(effectiveSchedule.events ?? [], effectiveFeishu.events ?? []).slice(0, 16)
    const scheduleReminders = Array.isArray(effectiveSchedule.reminders) ? effectiveSchedule.reminders.slice(0, 12) : []
    const feishuConversations = Array.isArray(effectiveFeishu.conversations) ? effectiveFeishu.conversations.slice(0, 8) : []

    // 5) 近期用户反馈与个人生活节奏说明
    const recentFeedback = readRecentFeedback(day).slice(-12)
    const lifeContext = clip(cfg.dailyTodo?.lifeContext || '', 600)

    const knownTodoIds = new Set(currentTodos.map((t) => t.todoId))
    const knownSessionIds = new Set(currentTodos.map((t) => t.sessionId).filter(Boolean))
    const knownTicketIds = new Set(currentTodos.map((t) => t.ticketId).filter(Boolean))
    const knownMatterIds = new Set(activeMatters.map((m) => m.matterId))
    const knownEventIds = new Set()
    for (const m of activeMatters) {
      for (const eid of m.evidenceIds ?? []) knownEventIds.add(eid)
      for (const c of m.claims) {
        for (const eid of c.evidenceIds) knownEventIds.add(eid)
      }
    }
    for (const snip of freshAudioSnippets) {
      if (snip.eventId) knownEventIds.add(snip.eventId)
    }

    // 6) 构建「可按需下钻目标表」与版本水印，并预检 SQLite 持久化下钻缓存（同版本直接复用，防重复触发）
    const dismissedTodoIds = new Set(
      recentFeedback
        .filter((f) => DRILLDOWN_DISMISS_FEEDBACK.has(String(f.action ?? '')))
        .map((f) => String(f.todoId ?? ''))
        .filter(Boolean),
    )
    const dismissedTitleKeys = new Set(
      recentFeedback
        .filter((f) => DRILLDOWN_DISMISS_FEEDBACK.has(String(f.action ?? '')))
        .map((f) => normalizeTitleKey(f.title))
        .filter(Boolean),
    )
    const dismissedMatterIds = new Set(
      currentTodos
        .filter((t) => t.matterId && (
          t.userLocked
          || t.status === 'snoozed'
          || t.status === 'done'
          || dismissedTodoIds.has(t.todoId)
          || dismissedTitleKeys.has(normalizeTitleKey(t.title))
        ))
        .map((t) => t.matterId),
    )

    const drilldownTargets = new Map()
    const cachedDrilldowns = []
    const registerDrilldownTarget = (entry) => {
      const key = `${entry.targetKind}:${entry.targetId}`
      if (!entry.targetId || drilldownTargets.has(key)) return
      let cachedEntry = null
      try {
        cachedEntry = store.getDrilldownCache?.(entry.targetKind, entry.targetId, {
          watermark: entry.watermark,
          nowMs,
          touchHit: false,
        }) ?? null
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 读取下钻缓存跳过(${key}): ${err?.message ?? err}`)
      }
      const record = { ...entry, key, cachedEntry }
      drilldownTargets.set(key, record)
      if (cachedEntry) {
        cachedDrilldowns.push({ ...record, cachedEntry })
        if (Array.isArray(cachedEntry.detail?.evidenceIds)) {
          for (const eid of cachedEntry.detail.evidenceIds) {
            if (eid) knownEventIds.add(String(eid))
          }
        }
      }
    }

    // 6a) 飞书活跃对话（仅在飞书对话未处于缺权限态时开放下钻）
    for (const c of feishuConversations) {
      if (!c?.chatId) continue
      const watermark = c.lastMessageId
        ? `id:${c.lastMessageId}`
        : `ts:${c.lastMessageAt || ''}:${sha256Hex(c.lastMessageText || '').slice(0, 10)}`
      registerDrilldownTarget({
        targetKind: 'feishu_chat',
        targetId: c.chatId,
        label: `${c.chatMode === 'p2p' ? '飞书单聊' : '飞书群聊'} · ${c.name}`,
        watermark,
        conversation: c,
      })
    }

    // 6b) 项目会话与受管工单：仅对「需介入（卡住/等待/失败）」或「今日刚完成」开放；平稳后台推进与已屏蔽项不下钻
    for (const t of activeSessionsAndTickets) {
      const isSmoothRunning = t.bucket === 'in_progress'
        && !t.needsAttention
        && !['waiting', 'blocked', 'failed'].includes(t.status)
      if (isSmoothRunning) continue
      if (t.userLocked || t.status === 'snoozed' || dismissedTodoIds.has(t.todoId) || dismissedTitleKeys.has(normalizeTitleKey(t.title))) {
        continue
      }
      if (t.ticketId) {
        let ticketUpdatedAt = ''
        let latestEvtKey = ''
        try {
          const tk = store.getOrchTicket?.(t.ticketId)
          ticketUpdatedAt = tk?.updatedAt ?? ''
          const latestEvts = store.listOrchTicketEvents?.(t.ticketId, 1) ?? []
          latestEvtKey = latestEvts[0]?.eventId ?? latestEvts[0]?.eventKey ?? ''
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 计算工单下钻水印跳过(${t.ticketId}): ${err?.message ?? err}`)
        }
        const watermark = sha256Hex(
          'ticket',
          t.ticketId,
          ticketUpdatedAt,
          latestEvtKey,
          t.status || '',
          t.phaseText || '',
          t.lastCallbackAt || '',
        ).slice(0, 20)
        registerDrilldownTarget({
          targetKind: 'ticket',
          targetId: t.ticketId,
          label: `工单 · ${t.title}`,
          watermark,
          todo: t,
        })
      }
      if (t.sessionId) {
        let lastEvKey = ''
        try {
          const evs = store.listSourceEvents?.(`session:${t.sessionId}`) ?? []
          if (evs.length) {
            const tail = evs[evs.length - 1]
            lastEvKey = `${evs.length}:${tail.sourceSeq ?? tail.eventId ?? ''}`
          }
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 计算会话下钻水印跳过(${t.sessionId}): ${err?.message ?? err}`)
        }
        const watermark = sha256Hex(
          'session',
          t.sessionId,
          lastEvKey,
          t.status || '',
          t.phaseText || '',
          t.lastCallbackAt || '',
          t.lastSnippet || '',
        ).slice(0, 20)
        registerDrilldownTarget({
          targetKind: 'session',
          targetId: t.sessionId,
          label: `会话 · ${t.title}`,
          watermark,
          todo: t,
        })
      }
    }

    // 6c) 事项档案（跳过已被用户锁定/推迟/忽略的事项）
    for (const m of activeMatters) {
      if (!m?.matterId) continue
      if (dismissedMatterIds.has(m.matterId) || dismissedTitleKeys.has(normalizeTitleKey(m.title))) continue
      const watermark = `v${m.version}:c${m.claims.length}:${sha256Hex(
        m.updatedAt || '',
        m.claims.map((c) => `${c.claimId}:${c.status}`).join(','),
      ).slice(0, 12)}`
      registerDrilldownTarget({
        targetKind: 'matter',
        targetId: m.matterId,
        label: `事项 · ${m.title}`,
        watermark,
        matter: m,
      })
    }

    // 6d) 近期录音/会话纪要
    for (const ep of recentEpisodes) {
      if (!ep?.episodeId) continue
      let evCount = 0
      try {
        evCount = (store.getEpisodeEvents?.(ep.episodeId) ?? []).length
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 计算纪要下钻水印跳过(${ep.episodeId}): ${err?.message ?? err}`)
      }
      const watermark = `ep:${ep.endedAt || ''}:n${evCount}:${sha256Hex(ep.summary || '').slice(0, 10)}`
      registerDrilldownTarget({
        targetKind: 'episode',
        targetId: ep.episodeId,
        label: `纪要(${ep.kind}) · ${ep.title}`,
        watermark,
        episode: ep,
      })
    }

    const externalTodosForFp = currentTodos
      .filter((t) => !(t.origin === 'auto_hourly' && !t.userLocked && t.bucket === 'daily' && t.status === 'open'))
      .map((t) => [t.todoId, t.bucket, t.origin, t.status, t.title, t.userLocked, t.pinned, t.needsAttention, t.phaseText])

    const fingerprint = sha256Hex(stableStringify({
      day,
      dayPart: timeCtx.dayPart,
      lifeContext,
      matters: activeMatters.map((m) => [m.matterId, m.version, m.status, m.needsDecision, m.category, m.claims.map((c) => [c.claimId, c.status])]),
      episodes: recentEpisodes.map((e) => [e.episodeId, e.summary]),
      freshAudio: freshAudioSnippets.map((s) => s.eventId),
      todos: externalTodosForFp,
      scheduleEvents: scheduleEvents.map((e) => [e.id, e.source || 'apple', e.startAt, e.timingState]),
      scheduleReminders: scheduleReminders.map((r) => [r.id, r.dueAt, r.timingState]),
      feishuConversations: feishuConversations.map((c) => [c.chatId, c.lastMessageId || '', c.lastMessageAt, c.awaitingMyReply]),
      feedback: recentFeedback.map((f) => [f.todoId || f.title, f.action]),
    })).slice(0, 24)

    return {
      day,
      nowMs,
      timeCtx,
      lifeContext,
      workMatters,
      lifeMatters,
      activeMatters,
      recordingEpisodes,
      workEpisodes,
      freshAudioSnippets,
      recentEpisodes,
      activeSessionsAndTickets,
      scheduleEvents,
      scheduleReminders,
      feishuConversations,
      currentTodos,
      recentFeedback,
      knownTodoIds,
      knownSessionIds,
      knownTicketIds,
      knownMatterIds,
      knownEventIds,
      drilldownTargets,
      cachedDrilldowns,
      fingerprint,
    }
  }

  function formatLocalClock(isoStr, timeZone) {
    if (!isoStr) return ''
    const ms = Date.parse(isoStr)
    if (!Number.isFinite(ms)) return String(isoStr)
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: timeZone || 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(ms))
    } catch {
      return String(isoStr)
    }
  }

  function renderSynthesisPrompt(input, { allowDrilldown = true, extraDrilldowns = [] } = {}) {
    const cacheTagFor = (kind, id) => {
      const rec = input.drilldownTargets?.get?.(`${kind}:${id}`)
      if (!rec?.cachedEntry) return ''
      if (rec.cachedEntry.status === 'ok') return ' [已下钻·同版本已缓存]'
      if (rec.cachedEntry.status === 'exhausted') return ' [已查无更多细节]'
      return ' [暂不可下钻]'
    }
    const formatMatter = (m) => {
      const tag = m.needsDecision ? '[需拍板/分歧]' : (m.hasActiveWork ? '[已有在途推进]' : `[${m.status}]`)
      const claimText = m.claims.slice(0, 4).map((c) => `${c.kind}/${c.status}:${c.attr}=${c.val}${c.evidenceIds.length ? `(${c.evidenceIds.join(',')})` : ''}`).join('；')
      return `- [${m.matterId}] ${tag} ${m.title}${m.domain ? `（${m.domain}）` : ''}：${m.decisionPrompt || m.summary || '无摘要'}${claimText ? ` | 关键断言：${claimText}` : ''}${cacheTagFor('matter', m.matterId)}`
    }

    const triageWork = input.activeSessionsAndTickets.filter((t) => t.bucket === 'in_progress' && (t.needsAttention || ['waiting', 'blocked', 'failed'].includes(t.status)))
    const smoothWork = input.activeSessionsAndTickets.filter((t) => t.bucket === 'in_progress' && !t.needsAttention && !['waiting', 'blocked', 'failed'].includes(t.status))
    const recentFinishedSessions = input.activeSessionsAndTickets.filter((t) => t.bucket === 'done').slice(0, 6)
    const formatSess = (t) => {
      const tag = (t.ticketId ? cacheTagFor('ticket', t.ticketId) : '') || (t.sessionId ? cacheTagFor('session', t.sessionId) : '')
      return `- [${t.todoId}]${t.sessionId ? ` (session:${t.sessionId})` : ''}${t.ticketId ? ` (ticket:${t.ticketId})` : ''} [${t.workspaceName || '通用'}] ${t.title} | 状态:${t.status}/${t.phaseText || '-'} ${t.lastSnippet ? `| 最新上下文:${t.lastSnippet}` : ''}${tag}`
    }

    const lines = [
      `# 当前时间：${input.timeCtx.day} ${input.timeCtx.weekdayLabel} ${input.timeCtx.clock}（${input.timeCtx.dayPartLabel}${input.timeCtx.isWeekend ? ' · 周末' : ' · 工作日'}，时区 ${input.timeCtx.timeZone}）`,
      ...(input.lifeContext ? ['', '## 主人个人与生活节奏说明（必须结合当下时刻遵守）', input.lifeContext] : []),
      '',
      '## 1. 需要你立刻介入的项目会话 / 工单（等审批、等回答、卡住或异常）',
      ...(triageWork.length ? triageWork.map(formatSess) : ['（当前无卡住等待介入的会话）']),
      '',
      '## 2. 正在后台平稳推进的项目会话 / 工单（无需打扰，仅作背景参考）',
      ...(smoothWork.length ? smoothWork.map(formatSess) : ['（无）']),
      '',
      '## 3. 今日刚结束一轮的项目会话（如有实质产出需要你验收或推进下一步，可提炼建议）',
      ...(recentFinishedSessions.length ? recentFinishedSessions.map(formatSess) : ['（无）']),
      '',
      '## 4. 工作领域活跃与待拍板事项（Work Matters）',
      ...(input.workMatters.length ? input.workMatters.map(formatMatter) : ['（无）']),
      '',
      '## 5. 日常生活与个人领域事项（Life Matters · 必须按紧急度和当下时段与工作统筹排序）',
      ...(input.lifeMatters.length ? input.lifeMatters.map(formatMatter) : ['（暂无归档生活事项）']),
      '',
      '## 6. 日历日程与提醒事项（本机 macOS + 飞书日历）',
      ...(input.scheduleEvents.length
        ? input.scheduleEvents.map((e) => {
          const fmtLocal = (isoStr) => formatLocalClock(isoStr, input.timeCtx.timeZone)
          const timeSpan = e.startAt
            ? (e.endAt ? `${fmtLocal(e.startAt)}–${fmtLocal(e.endAt)}` : fmtLocal(e.startAt))
            : ''
          return `- [${e.source === 'feishu' ? '飞书日历' : '本机日历'}/${e.timingState}]${timeSpan ? ` ${timeSpan}` : ''} ${e.title}${e.calendarName ? `（${e.calendarName}）` : ''}${e.location ? ` @${e.location}` : ''}${e.minutesUntil != null ? `（距开始 ${e.minutesUntil} 分钟）` : ''}`
        })
        : ['（无今日/明日日历日程或未授权）']),
      ...(input.scheduleReminders.length
        ? input.scheduleReminders.map((r) => `- [提醒/${r.timingState}] ${r.title}${r.listName ? `（${r.listName}）` : ''}${r.dueAt ? ` 截止:${r.dueAt}` : ''}${r.highPriority ? ' [高优]' : ''}`)
        : []),
      '',
      '## 6.5 飞书近期重要对话（单聊与活跃未免打扰群聊）',
      ...(input.feishuConversations?.length
        ? input.feishuConversations.map((c) => {
          const tags = [
            c.chatMode === 'p2p' ? '单聊' : '群聊',
            c.awaitingMyReply ? '待你回复' : '',
            c.mentionedMe ? '@你' : '',
          ].filter(Boolean).join('/')
          const latest = `${c.lastSenderName || '对方'}：${c.lastMessageText || ''}`
          return `- [${tags}] (chatId:${c.chatId}) ${c.name}（${c.lastMessageAt || ''}）| 最新消息：${latest}${cacheTagFor('feishu_chat', c.chatId)}`
        })
        : ['（暂无近期活跃飞书对话或尚未授权飞书个人身份）']),
      '',
      '## 7. 近期会议与生活录音纪要（近 72h）及最新口头片段',
      ...(input.recordingEpisodes.length
        ? input.recordingEpisodes.map((ep) => `- [${ep.episodeId}] (${ep.kind}) ${ep.title}：${ep.summary}${cacheTagFor('episode', ep.episodeId)}`)
        : ['（暂无近期录音纪要）']),
      ...(input.freshAudioSnippets.length
        ? input.freshAudioSnippets.map((s) => `- [最新原声 ${s.eventId}] ${s.sourceTitle}${s.speaker ? `(${s.speaker})` : ''}：${s.text}`)
        : []),
      '',
      '## 8. 近期项目会话纪要（近 48h）',
      ...(input.workEpisodes.length
        ? input.workEpisodes.map((ep) => `- [${ep.episodeId}] (work_session) ${ep.title}：${ep.summary}${cacheTagFor('episode', ep.episodeId)}`)
        : ['（暂无近期会话纪要）']),
      '',
      '## 9. 今日已有清单（手动/例行/计划/助理代办/已完成；引用已有 todoId 排序与补充下一步指引，勿重复新建）',
      ...(input.currentTodos.filter((t) => !['session', 'ticket'].includes(t.origin)).length
        ? input.currentTodos.filter((t) => !['session', 'ticket'].includes(t.origin)).map((t) => `- [${t.todoId}] (${t.category}/${t.bucket}/${t.origin}/${t.status}${t.pinned ? '/置顶' : ''}${t.userLocked ? '/已锁定' : ''}) ${t.title}${t.matterId ? ` [${t.matterId}]` : ''}${t.summary ? `：${t.summary}` : ''}`)
        : ['（当前为空）']),
      ...(input.recentFeedback.length
        ? ['', '## 10. 主人近期反馈（务必尊重：不急/跳过/已推迟项不要强推到 now）',
          ...input.recentFeedback.map((f) => `- [${f.action}] ${f.title || f.todoId}${f.note ? `（${f.note}）` : ''}`)]
        : []),
    ]

    // 11) 复用已缓存的同版本深度明细（0 额外拉取，防止模型重复请求）
    const reusableDetails = (input.cachedDrilldowns ?? []).filter((d) => d.cachedEntry?.status === 'ok' && d.cachedEntry.summaryText)
    if (reusableDetails.length) {
      lines.push('', '## 11. 已缓存的深度明细（同版本已就绪，直接依据分析，严禁再次申请下钻）')
      for (const item of reusableDetails.slice(0, 8)) {
        lines.push(`### [${item.targetKind}:${item.targetId}] ${item.label}`)
        lines.push(item.cachedEntry.summaryText)
      }
    }

    // 12) 本轮下钻新补齐的明细（仅第 2 轮出现）或可按需下钻白名单（仅第 1 轮出现）
    if (extraDrilldowns.length) {
      lines.push('', '## 12. 本次按需下钻补齐的新增明细（请综合以下细节直接输出最终 JSON，本轮禁止再发起下钻）')
      for (const item of extraDrilldowns) {
        const statusHint = item.status === 'ok' ? '' : ` [${item.status === 'exhausted' ? '无更多细节' : '暂不可用'}]`
        lines.push(`### [${item.targetKind}:${item.targetId}] ${item.label}${statusHint}`)
        lines.push(item.summaryText || '（无更多细节）')
      }
    } else if (allowDrilldown && input.drilldownTargets?.size) {
      const uncachedCandidates = [...input.drilldownTargets.values()].filter((t) => !t.cachedEntry)
      if (uncachedCandidates.length) {
        lines.push('', `## 12. 可按需下钻清单（仅在摘要不足以判断紧迫度或下一步时才申请，单次最多 ${DRILLDOWN_MAX_REQUESTS} 项；已足够判断则直接输出最终建议）`)
        for (const cand of uncachedCandidates.slice(0, 24)) {
          lines.push(`- ${cand.targetKind}:${cand.targetId} | ${cand.label}`)
        }
      }
    }

    return lines.join('\n')
  }

  /**
   * 受控只读下钻执行器：按白名单类型读取精细上下文，并写入 SQLite 版本水印缓存。
   */
  async function executeDrilldownTarget(candidate, { slice, cfg, nowMs = now() } = {}) {
    const { targetKind, targetId, watermark, label } = candidate
    const tz = slice?.timeCtx?.timeZone || cfg?.timezone || systemTimeZone()
    let status = 'exhausted'
    let summaryText = ''
    let detail = {}
    const discoveredEventIds = []

    try {
      if (targetKind === 'feishu_chat') {
        let res = null
        if (typeof feishuSource?.fetchChatHistory === 'function') {
          res = await feishuSource.fetchChatHistory(targetId, {
            limit: 20,
            lookbackHours: 72,
            binPath: cfg?.dailyTodo?.feishuCliPath || '',
          })
        } else if (Array.isArray(candidate.conversation?.recentMessages) && candidate.conversation.recentMessages.length > 1) {
          res = { ok: true, status: 'ok', messages: candidate.conversation.recentMessages }
        } else {
          res = { ok: true, status: 'exhausted', messages: candidate.conversation?.recentMessages ?? [] }
        }
        if (!res?.ok) {
          status = 'unavailable'
          summaryText = res?.reason === 'scope_required'
            ? '飞书对话缺少读消息只读权限，暂无法拉取历史上下文。'
            : '飞书对话历史拉取暂不可用，请依据摘要判断。'
          detail = { reason: res?.reason || 'unavailable' }
        } else if (!Array.isArray(res.messages) || res.messages.length <= 1) {
          status = 'exhausted'
          summaryText = '该飞书对话近 72h 仅此 1 条消息，无更多历史上下文。'
          detail = { messageCount: res.messages?.length ?? 0 }
        } else {
          const lines = res.messages.slice(-16).map((m) => {
            const clock = formatLocalClock(m.createTime, tz)
            const who = m.isSelf ? '我' : (m.senderName || '对方')
            const mention = m.mentionedMe ? '[@我]' : ''
            return `- [${clock}] ${who}${mention}：${clip(m.text, 140)}`
          })
          status = 'ok'
          summaryText = clip(lines.join('\n'), 1800)
          detail = {
            messageCount: res.messages.length,
            awaitingMyReply: Boolean(res.awaitingMyReply),
            mentionedMe: Boolean(res.mentionedMe),
          }
        }
      } else if (targetKind === 'session') {
        const evs = (store.listSourceEvents?.(`session:${targetId}`) ?? [])
          .filter((e) => clip(e?.content ?? '', 6).length > 0)
        const callbacks = candidate.todo?.todoId
          ? (store.listDailyTodoCallbacks?.(candidate.todo.todoId, 6) ?? [])
          : []
        const recentTurns = evs.slice(-10)
        if (recentTurns.length <= 1 && callbacks.length === 0) {
          status = 'exhausted'
          summaryText = '该会话本地仅记录到当前末尾片段，无更多历史轮次可下钻。'
          detail = { turnCount: recentTurns.length }
        } else {
          const lines = []
          for (const ev of recentTurns) {
            if (ev.eventId) discoveredEventIds.push(ev.eventId)
            const role = ev.role === 'user' ? '主人' : (ev.role === 'assistant' ? '助手' : (ev.role || '事件'))
            const clock = formatLocalClock(ev.occurredAt || ev.recordedAt, tz)
            lines.push(`- [${clock}] ${role}${ev.eventId ? ` (${ev.eventId})` : ''}：${clip(ev.content, 170)}`)
          }
          if (callbacks.length) {
            lines.push('近期状态回调：')
            for (const cb of callbacks.slice(-4)) {
              lines.push(`- [${formatLocalClock(cb.createdAt, tz)}] ${cb.status}${cb.phaseText ? ` / ${clip(cb.phaseText, 80)}` : ''}${cb.summary ? `：${clip(cb.summary, 120)}` : ''}`)
            }
          }
          status = 'ok'
          summaryText = clip(lines.join('\n'), 1800)
          detail = { turnCount: recentTurns.length, callbackCount: callbacks.length, evidenceIds: discoveredEventIds }
        }
      } else if (targetKind === 'ticket') {
        const ticket = store.getOrchTicket?.(targetId) ?? null
        const events = store.listOrchTicketEvents?.(targetId, 10) ?? []
        const linkedEvs = ticket?.sessionId
          ? (store.listSourceEvents?.(`session:${ticket.sessionId}`) ?? []).slice(-4)
          : []
        if (!ticket && events.length === 0) {
          status = 'exhausted'
          summaryText = '该工单暂无额外事件流或会话明细。'
        } else {
          const lines = []
          if (ticket) {
            lines.push(`工单状态：${ticket.status}${ticket.summary ? ` | 摘要：${clip(ticket.summary, 180)}` : ''}${ticket.errorMessage ? ` | 错误：${clip(ticket.errorMessage, 160)}` : ''}`)
          }
          for (const ev of events.slice(-8)) {
            const msg = clip(ev.message || ev.summary || (typeof ev.payload === 'string' ? ev.payload : JSON.stringify(ev.payload ?? '')), 150)
            lines.push(`- [${formatLocalClock(ev.createdAt, tz)}] ${ev.eventType || ev.kind || 'event'}：${msg}`)
          }
          for (const sev of linkedEvs) {
            if (sev.eventId) discoveredEventIds.push(sev.eventId)
            lines.push(`- [关联会话 ${sev.role || ''}] ${clip(sev.content, 140)}`)
          }
          status = lines.length ? 'ok' : 'exhausted'
          summaryText = lines.length ? clip(lines.join('\n'), 1800) : '该工单暂无额外事件流或会话明细。'
          detail = { eventCount: events.length, evidenceIds: discoveredEventIds }
        }
      } else if (targetKind === 'matter') {
        const dossier = store.getMatterDossier?.(targetId, { nowMs }) ?? null
        const claims = (dossier?.claims ?? []).filter((c) => !isExcluded(c.status))
        const relations = dossier?.relations ?? []
        const evEvents = dossier?.evidenceEvents ?? []
        const hasExtra = claims.length > 4 || relations.length > 0 || evEvents.length > 0
        if (!dossier || !hasExtra) {
          status = 'exhausted'
          summaryText = '该事项除摘要与前 4 条断言外，暂无更多分歧、关系或原文证据。'
        } else {
          const lines = []
          if (dossier.matter?.summary) {
            lines.push(`事项完整摘要：${clip(dossier.matter.summary, 240)}`)
          }
          if (claims.length) {
            lines.push('全部关键断言：')
            for (const c of claims.slice(0, 10)) {
              const evIds = (c.evidence ?? []).map((e) => e.eventId).filter(Boolean)
              evIds.forEach((id) => discoveredEventIds.push(id))
              const val = typeof c.value === 'string' ? c.value : JSON.stringify(c.value)
              lines.push(`- [${c.claimKind}/${c.status}] ${c.attribute}=${clip(val, 140)}${evIds.length ? ` (${evIds.slice(0, 3).join(',')})` : ''}`)
            }
          }
          if (relations.length) {
            lines.push(`关联关系：${relations.slice(0, 6).map((r) => `${r.from?.label || r.fromId} --${r.relationKind}--> ${r.to?.label || r.toId}`).join('；')}`)
          }
          if (evEvents.length) {
            lines.push('关键原始证据：')
            for (const ev of evEvents.slice(-6)) {
              if (ev.eventId) discoveredEventIds.push(ev.eventId)
              lines.push(`- [${ev.eventId}] (${formatLocalClock(ev.occurredAt || ev.recordedAt, tz)}) ${clip(ev.content, 160)}`)
            }
          }
          status = 'ok'
          summaryText = clip(lines.join('\n'), 1900)
          detail = { claimCount: claims.length, relationCount: relations.length, evidenceIds: [...new Set(discoveredEventIds)] }
        }
      } else if (targetKind === 'episode') {
        const ep = store.getEpisode?.(targetId) ?? null
        const events = (store.getEpisodeEvents?.(targetId) ?? []).filter((e) => clip(e?.content ?? '', 6).length > 0)
        if (!events.length) {
          status = 'exhausted'
          summaryText = '该纪要暂无可读取的逐字原始转写片段。'
        } else {
          const chosen = events.length <= 12
            ? events
            : [...events.slice(0, 4), ...events.slice(-8)]
          const lines = []
          if (ep?.summary) lines.push(`纪要摘要：${clip(ep.summary, 220)}`)
          for (const ev of chosen) {
            if (ev.eventId) discoveredEventIds.push(ev.eventId)
            const speaker = ev.speaker || ev.role || ''
            lines.push(`- [${ev.eventId || formatLocalClock(ev.occurredAt, tz)}]${speaker ? ` ${speaker}：` : ' '}${clip(ev.content, 150)}`)
          }
          status = 'ok'
          summaryText = clip(lines.join('\n'), 1900)
          detail = { eventCount: events.length, evidenceIds: [...new Set(discoveredEventIds)] }
        }
      }
    } catch (err) {
      status = 'unavailable'
      summaryText = `下钻读取失败（已安全跳过）：${clip(err?.message ?? err, 120)}`
      logger?.debug?.(`dsh-assistant: 执行按需下钻(${targetKind}:${targetId})失败: ${err?.message ?? err}`)
    }

    const uniqueEvIds = [...new Set(discoveredEventIds)]
    for (const eid of uniqueEvIds) slice?.knownEventIds?.add?.(eid)
    if (uniqueEvIds.length) detail = { ...detail, evidenceIds: uniqueEvIds }

    try {
      store.upsertDrilldownCache?.({
        targetKind,
        targetId,
        sourceWatermark: watermark,
        status,
        summaryText,
        detail,
        ttlMs: DRILLDOWN_CACHE_TTL_MS,
        nowMs,
      })
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 写入下钻缓存跳过(${targetKind}:${targetId}): ${err?.message ?? err}`)
    }

    return {
      targetKind,
      targetId,
      label,
      watermark,
      status,
      summaryText,
      detail,
    }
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

    if (!force && (triggerKind === 'hourly' || triggerKind === 'startup_catchup' || triggerKind.startsWith('event_'))) {
      if (cfg.dailyTodo?.enabled === false) {
        return { skipped: true, reason: 'disabled', day, hourSlot }
      }
      if (isInQuietHours(hour, cfg.dailyTodo?.quietHoursStart, cfg.dailyTodo?.quietHoursEnd)) {
        logger?.debug?.(`dsh-assistant: 今日下一步重算处于静默时段（${hour}:00），跳过`)
        return { skipped: true, reason: 'quiet_hours', day, hourSlot }
      }
    }

    const work = (async () => {
      syncDeterministic({ day, reason: triggerKind, seedInitialMatters: !cfg.provider || !cfg.model })

      // 被动刷新本机日历/提醒事项与飞书日历/对话缓存（绝不弹系统或 OAuth 授权框）
      let latestSchedule = systemSchedule?.peek?.() ?? null
      let latestFeishu = feishuSource?.peek?.() ?? null
      await Promise.all([
        systemSchedule
          ? systemSchedule.refresh({
            includeCalendar: cfg.dailyTodo?.includeAppleCalendar !== false,
            includeReminders: cfg.dailyTodo?.includeAppleReminders !== false,
            requestPermission: false,
            force: Boolean(force),
          }).then((res) => { latestSchedule = res }).catch((err) => {
            logger?.debug?.(`dsh-assistant: 被动刷新本机日历缓存跳过: ${err?.message ?? err}`)
          })
          : Promise.resolve(),
        feishuSource
          ? feishuSource.refresh({
            includeCalendar: cfg.dailyTodo?.includeFeishuCalendar !== false,
            includeIm: cfg.dailyTodo?.includeFeishuIm !== false,
            binPath: cfg.dailyTodo?.feishuCliPath || '',
            force: Boolean(force),
          }).then((res) => { latestFeishu = res }).catch((err) => {
            logger?.debug?.(`dsh-assistant: 被动刷新飞书日程与对话缓存跳过: ${err?.message ?? err}`)
          })
          : Promise.resolve(),
      ])

      const slice = buildSynthesisInput(day, { schedule: latestSchedule, feishu: latestFeishu })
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
        maybeNotifyUrgentNextSteps(snapshotSummary({ day }))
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

      // 无后台模型时走纯确定性路径（仍完成模板实例化、滚存、对账、日历融合与排序）
      if (!telemetry || !cfg.provider || !cfg.model) {
        syncDeterministic({ day, reason: `${triggerKind}_deterministic`, seedInitialMatters: true })
        const finished = store.updateDailyTodoRun(runRecord.runId, {
          status: 'completed',
          modelCalled: false,
          durationMs: Math.max(0, now() - startedMs),
          summary: { deterministic: true, reason: 'model_unconfigured' },
          finishedAt: iso(),
        })
        maybeNotifyUrgentNextSteps(snapshotSummary({ day }))
        onChanged({ kind: 'hourly_done', runId: finished.runId, modelCalled: false })
        return { ok: true, reused: false, modelCalled: false, deterministic: true, run: finished }
      }

      try {
        // 统计本轮前已命中缓存并注入首轮的深度明细
        const preInjectedCached = (slice.cachedDrilldowns ?? []).filter((d) => d.cachedEntry?.status === 'ok' && d.cachedEntry.summaryText)
        for (const item of preInjectedCached) {
          try {
            store.getDrilldownCache?.(item.targetKind, item.targetId, {
              watermark: item.watermark,
              nowMs: slice.nowMs,
              touchHit: true,
            })
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 更新下钻缓存命中计数跳过(${item.key}): ${err?.message ?? err}`)
          }
        }

        const pass1Call = await telemetry.callRole({
          role: 'daily_todo_plan',
          pool,
          triggerKind: triggerKind === 'manual' ? 'user_demand' : (triggerKind === 'startup_catchup' ? 'startup_catchup' : 'hourly_todo'),
          matterIds: [...slice.knownMatterIds].slice(0, 20),
          system: DAILY_TODO_SYSTEM_PROMPT,
          prompt: renderSynthesisPrompt(slice, { allowDrilldown: true }),
          settings: cfg,
          signal,
        })

        let finalCall = pass1Call
        let parsed = parseModelJson(pass1Call.text) ?? {}
        let passCount = 1
        const rawDrilldowns = Array.isArray(parsed.drilldownRequests) ? parsed.drilldownRequests : []
        const seenReqKeys = new Set()
        const toFetch = []
        const blockedCacheHits = []
        let rejectedInvalidCount = 0

        for (const req of rawDrilldowns) {
          const targetKind = String(req?.targetKind ?? '').trim()
          const targetId = String(req?.targetId ?? '').trim()
          if (!DRILLDOWN_ALLOWED_KINDS.has(targetKind) || !targetId) {
            rejectedInvalidCount += 1
            continue
          }
          const key = `${targetKind}:${targetId}`
          if (seenReqKeys.has(key)) continue
          seenReqKeys.add(key)
          const candidate = slice.drilldownTargets?.get?.(key)
          if (!candidate) {
            rejectedInvalidCount += 1
            continue
          }
          if (candidate.cachedEntry) {
            // 同版本已下钻过（含 ok / exhausted / unavailable 负缓存），坚决拦下绝不重复触发！
            blockedCacheHits.push(candidate)
            try {
              store.getDrilldownCache?.(targetKind, targetId, {
                watermark: candidate.watermark,
                nowMs: slice.nowMs,
                touchHit: true,
              })
            } catch (err) {
              logger?.debug?.(`dsh-assistant: 记录拦截缓存命中跳过(${key}): ${err?.message ?? err}`)
            }
            continue
          }
          if (toFetch.length < DRILLDOWN_MAX_REQUESTS) {
            toFetch.push({ ...candidate, reason: clip(req?.reason ?? '', 60) })
          }
        }

        let fetchedResults = []
        const pass1Recs = Array.isArray(parsed.recommendations)
          ? parsed.recommendations
          : (Array.isArray(parsed.dailyTasks) ? parsed.dailyTasks : [])

        if (toFetch.length > 0) {
          logger?.info?.(
            `dsh-assistant: 今日下一步触发有界按需下钻（count=${toFetch.length}, blockedDuplicates=${blockedCacheHits.length}, targets=${toFetch.map((t) => t.key).join(', ')}）`,
          )
          fetchedResults = await Promise.all(
            toFetch.map((cand) => executeDrilldownTarget(cand, { slice, cfg, nowMs: now() })),
          )
          pass1Call.markUsefulDelta(fetchedResults.length)
          passCount = 2
          const pass2Call = await telemetry.callRole({
            role: 'daily_todo_plan',
            pool,
            triggerKind: triggerKind === 'manual' ? 'user_demand' : (triggerKind === 'startup_catchup' ? 'startup_catchup' : 'hourly_todo'),
            matterIds: [...slice.knownMatterIds].slice(0, 20),
            system: DAILY_TODO_FINALIZE_SYSTEM_PROMPT,
            prompt: renderSynthesisPrompt(slice, { allowDrilldown: false, extraDrilldowns: fetchedResults }),
            settings: cfg,
            signal,
          })
          finalCall = pass2Call
          parsed = parseModelJson(pass2Call.text) ?? {}
        } else if (pass1Recs.length === 0 && (blockedCacheHits.length > 0 || rejectedInvalidCount > 0)) {
          // 兜底：若模型误对已缓存或不可下钻项发起申请且漏填 recommendations，直接用缓存/拒答说明补跑一次定稿轮（0 外部拉取）
          const recycledDetails = blockedCacheHits.map((cand) => ({
            targetKind: cand.targetKind,
            targetId: cand.targetId,
            label: cand.label,
            watermark: cand.watermark,
            status: cand.cachedEntry.status,
            summaryText: cand.cachedEntry.summaryText || '（同版本缓存已确认无更多细节）',
            detail: cand.cachedEntry.detail ?? {},
          }))
          if (recycledDetails.length === 0) {
            recycledDetails.push({
              targetKind: 'notice',
              targetId: 'policy',
              label: '下钻策略提示',
              watermark: '',
              status: 'unavailable',
              summaryText: '你申请的下钻对象不在允许清单内（如平稳运行后台会话、已屏蔽项或无效 ID），请直接依据现有摘要输出最终建议。',
              detail: {},
            })
          }
          pass1Call.markUsefulDelta(1)
          passCount = 2
          const pass2Call = await telemetry.callRole({
            role: 'daily_todo_plan',
            pool,
            triggerKind: triggerKind === 'manual' ? 'user_demand' : (triggerKind === 'startup_catchup' ? 'startup_catchup' : 'hourly_todo'),
            matterIds: [...slice.knownMatterIds].slice(0, 20),
            system: DAILY_TODO_FINALIZE_SYSTEM_PROMPT,
            prompt: renderSynthesisPrompt(slice, { allowDrilldown: false, extraDrilldowns: recycledDetails }),
            settings: cfg,
            signal,
          })
          finalCall = pass2Call
          parsed = parseModelJson(pass2Call.text) ?? {}
        }

        const rawRecs = Array.isArray(parsed.recommendations)
          ? parsed.recommendations.slice(0, 16)
          : (Array.isArray(parsed.dailyTasks) ? parsed.dailyTasks.slice(0, 16) : [])
        const dropIds = Array.isArray(parsed.dropTodoIds) ? parsed.dropTodoIds.map(String) : []
        const situationSummary = clip(
          sanitizeCitations(String(parsed.situationSummary ?? ''), slice.knownEventIds).text,
          140,
        )
        const finishedIso = iso()

        let addedCount = 0
        let updatedCount = 0
        let preservedLockedCount = 0
        let preservedFreshCallbackCount = 0
        const planItems = []

        store.withImmediateTx(() => {
          const allToday = store.listDailyTodos({ day, includeDeleted: true, includeCrossDayInProgress: true, limit: 400 })
          const byId = new Map(allToday.map((t) => [t.todoId, t]))
          const bySessionId = new Map()
          const byTicketId = new Map()
          const byMatterAuto = new Map()
          const byTitleAll = new Map()
          const activeMatterCovered = new Set()

          for (const t of allToday) {
            if (!t.deleted && t.sessionId && !bySessionId.has(t.sessionId)) bySessionId.set(t.sessionId, t)
            if (!t.deleted && t.ticketId && !byTicketId.has(t.ticketId)) byTicketId.set(t.ticketId, t)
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

          rawRecs.forEach((raw, idx) => {
            const title = clip(sanitizeCitations(String(raw?.title ?? ''), slice.knownEventIds).text, MAX_TITLE_LEN)
            if (!title) return
            const whyNow = clip(sanitizeCitations(String(raw?.whyNow ?? raw?.summary ?? ''), slice.knownEventIds).text, 160)
            const nextStep = clip(sanitizeCitations(String(raw?.nextStep ?? ''), slice.knownEventIds).text, 180)
            const summary = clip(sanitizeCitations(String(raw?.summary ?? whyNow ?? nextStep ?? ''), slice.knownEventIds).text, MAX_SUMMARY_LEN)
            const matterId = raw?.matterId && slice.knownMatterIds.has(String(raw.matterId)) ? String(raw.matterId) : null
            const sessionId = raw?.sessionId && slice.knownSessionIds.has(String(raw.sessionId)) ? String(raw.sessionId) : null
            const ticketId = raw?.ticketId && slice.knownTicketIds.has(String(raw.ticketId)) ? String(raw.ticketId) : null
            const evidenceIds = (Array.isArray(raw?.evidenceIds) ? raw.evidenceIds : [])
              .map(String)
              .filter((eid) => slice.knownEventIds.has(eid))
              .slice(0, 6)
            const priority = Math.max(0, Math.min(3, Number.isFinite(Number(raw?.priority)) ? Number(raw.priority) : 1))
            const urgency = normalizeUrgencyLevel(raw?.urgency, urgencyFromPriority(priority, Boolean(raw?.needsAttention)))
            const needsAttention = Boolean(raw?.needsAttention) || urgency === 'now'
            const category = classifyTodoCategory({
              explicitCategory: raw?.category,
              title,
              summary: `${whyNow} ${nextStep}`,
              sessionId,
              ticketId,
            })
            const sourceChannel = VALID_SOURCE_CHANNELS.has(String(raw?.sourceChannel ?? '').trim())
              ? String(raw.sourceChannel).trim()
              : (ticketId ? 'ticket' : sessionId ? 'session' : matterId ? 'matter' : 'matter')
            const actionKind = VALID_ACTION_KINDS.has(String(raw?.actionKind ?? '').trim())
              ? String(raw.actionKind).trim()
              : (sessionId ? 'open_session' : matterId ? 'resolve_matter' : category === 'life' ? 'offline_do' : 'ask_assistant')
            const timeWindow = clip(raw?.timeWindow ?? '', 24) || null
            const estimatedMinutes = Number.isFinite(Number(raw?.estimatedMinutes)) && Number(raw.estimatedMinutes) > 0
              ? Math.min(480, Math.round(Number(raw.estimatedMinutes)))
              : null
            const dueAt = raw?.dueAt && Number.isFinite(Date.parse(String(raw.dueAt))) ? String(raw.dueAt) : null
            const sortOrder = (idx + 1) * 10
            const adviceMeta = {
              category,
              urgency,
              whyNow,
              nextStep,
              actionKind,
              sourceChannel,
              ...(timeWindow ? { timeWindow } : {}),
              ...(estimatedMinutes ? { estimatedMinutes } : {}),
              ...(dueAt ? { dueAt } : {}),
              ...(sessionId ? { linkedSessionId: sessionId } : {}),
              recommendedRank: idx,
            }

            let matched = (raw?.todoId && byId.get(String(raw.todoId)))
              || (ticketId && byTicketId.get(ticketId))
              || (sessionId && bySessionId.get(sessionId))
              || (matterId && byMatterAuto.get(matterId))
              || byTitleAll.get(normalizeTitleKey(title))
              || null

            if (matched) {
              if (isProtectedByUser(matched)) {
                preservedLockedCount += 1
                // 不改写锁定/手动/例行/计划行本身，仅记录在 nextStepPlan 排名与建议中
                if (!matched.deleted && matched.bucket !== 'done' && matched.status !== 'done' && matched.status !== 'snoozed') {
                  planItems.push({
                    recId: `rec:${matched.todoId}`,
                    todoId: matched.todoId,
                    sessionId: matched.sessionId || sessionId,
                    ticketId: matched.ticketId || ticketId,
                    matterId: matched.matterId || matterId,
                    title: matched.title,
                    ...adviceMeta,
                    priority: matched.priority,
                    needsAttention: matched.needsAttention || urgency === 'now',
                    evidenceIds: evidenceIds.length ? evidenceIds : (matched.evidenceIds ?? []),
                  })
                }
                return
              }
              if (isProtectedByFreshCallback(matched)) {
                preservedFreshCallbackCount += 1
                if (!matched.deleted && matched.bucket !== 'done') {
                  planItems.push({
                    recId: `rec:${matched.todoId}`,
                    todoId: matched.todoId,
                    sessionId: matched.sessionId || sessionId,
                    ticketId: matched.ticketId || ticketId,
                    matterId: matched.matterId || matterId,
                    title: matched.title,
                    ...adviceMeta,
                    priority: Math.max(matched.priority, priority),
                    needsAttention: matched.needsAttention || urgency === 'now',
                    evidenceIds: evidenceIds.length ? evidenceIds : (matched.evidenceIds ?? []),
                  })
                }
                return
              }
              const updated = store.updateDailyTodo(matched.todoId, {
                title,
                summary,
                priority,
                needsAttention,
                matterId: matterId ?? matched.matterId,
                evidenceIds: evidenceIds.length ? evidenceIds : matched.evidenceIds,
                metadata: adviceMeta,
                sortOrder,
                lastSynthesizedAt: finishedIso,
              }, { bumpRev: false })
              updatedCount += 1
              planItems.push({
                recId: `rec:${updated.todoId}`,
                todoId: updated.todoId,
                sessionId: updated.sessionId || sessionId,
                ticketId: updated.ticketId || ticketId,
                matterId: updated.matterId,
                title: updated.title,
                ...adviceMeta,
                priority,
                needsAttention,
                evidenceIds: updated.evidenceIds ?? [],
              })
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
              sessionId: sessionId || null,
              sourceRef: matterId ? `matter:${matterId}` : `hourly:${sha256Hex(day, normalizeTitleKey(title)).slice(0, 12)}`,
              evidenceIds,
              metadata: adviceMeta,
              sortOrder,
              userLocked: false,
              lastSynthesizedAt: finishedIso,
            }, { bumpRev: false })
            byId.set(created.todoId, created)
            byTitleAll.set(normalizeTitleKey(created.title), created)
            if (matterId) byMatterAuto.set(matterId, created)
            addedCount += 1
            planItems.push({
              recId: `rec:${created.todoId}`,
              todoId: created.todoId,
              sessionId: created.sessionId || sessionId,
              ticketId: created.ticketId || ticketId,
              matterId: created.matterId,
              title: created.title,
              ...adviceMeta,
              priority,
              needsAttention,
              evidenceIds: created.evidenceIds ?? [],
            })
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

          store.setMeta?.(NEXT_STEP_PLAN_META_KEY, {
            day,
            generatedAt: finishedIso,
            dayPart: slice.timeCtx.dayPart,
            situationSummary,
            items: planItems,
          })

          store.bumpRevision()
        })

        finalCall.markUsefulDelta(addedCount + updatedCount || (planItems.length ? 1 : 0))
        const drilldownStats = {
          passes: passCount,
          cachedInjectedCount: preInjectedCached.length,
          requestedCount: rawDrilldowns.length,
          fetchedCount: fetchedResults.length,
          blockedDuplicateCount: blockedCacheHits.length,
          rejectedInvalidCount,
          targets: fetchedResults.map((r) => ({
            targetKind: r.targetKind,
            targetId: r.targetId,
            status: r.status,
          })),
        }
        const finished = store.updateDailyTodoRun(runRecord.runId, {
          status: 'completed',
          modelCalled: true,
          modelInfo: finalCall.model,
          durationMs: Math.max(0, now() - startedMs),
          addedCount,
          updatedCount,
          preservedLockedCount,
          preservedFreshCallbackCount,
          summary: {
            proposed: rawRecs.length,
            dropped: dropIds.length,
            situationSummary,
            workCount: planItems.filter((x) => x.category !== 'life').length,
            lifeCount: planItems.filter((x) => x.category === 'life').length,
            drilldown: drilldownStats,
          },
          finishedAt: iso(),
        })
        logger?.info?.(
          `dsh-assistant: 今日下一步重算完成（day=${day}, recs=${planItems.length}, added=${addedCount}, updated=${updatedCount}, `
          + `passes=${passCount}, drilldownFetched=${fetchedResults.length}, drilldownCached=${preInjectedCached.length}, `
          + `drilldownBlocked=${blockedCacheHits.length}, lockedProtected=${preservedLockedCount}, callbackProtected=${preservedFreshCallbackCount}）`,
        )
        maybeNotifyUrgentNextSteps(snapshotSummary({ day }))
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
        logger?.warn?.(`dsh-assistant: 今日下一步重算失败（已保留现有清单）: ${msg}`)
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
    const explicitCategory = VALID_CATEGORIES.has(String(input.category ?? input.metadata?.category ?? '').trim().toLowerCase())
      ? String(input.category ?? input.metadata?.category).trim().toLowerCase()
      : null
    const domainObj = input.domainId ? store.getDomain?.(input.domainId) : null
    const matterObj = input.matterId ? store.getMatter?.(input.matterId) : null
    const resolvedCategory = classifyTodoCategory({
      explicitCategory,
      domain: domainObj,
      matter: matterObj,
      title,
      summary: input.summary ?? '',
      workspacePath: input.workspacePath ?? '',
      sessionId: input.sessionId ?? '',
    })
    const resolvedPriority = Number.isFinite(Number(input.priority)) ? Number(input.priority) : 1
    const resolvedUrgency = input.urgency
      ? normalizeUrgencyLevel(input.urgency, urgencyFromPriority(resolvedPriority, Boolean(input.needsAttention)))
      : urgencyFromPriority(resolvedPriority, Boolean(input.needsAttention))
    const metadata = {
      ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
      category: resolvedCategory,
      urgency: resolvedUrgency,
      ...(input.whyNow ? { whyNow: clip(input.whyNow, 160) } : {}),
      ...(input.nextStep ? { nextStep: clip(input.nextStep, 180) } : {}),
      ...(input.timeWindow ? { timeWindow: clip(input.timeWindow, 24) } : {}),
      ...(input.dueAt ? { dueAt: String(input.dueAt) } : {}),
      ...(input.workspacePath ? { workspaceName: workspaceNameOf(input.workspacePath) } : {}),
      ...(checklist.length ? { checklist } : {}),
    }

    const todo = store.createDailyTodo({
      day,
      bucket,
      origin,
      title,
      summary: clip(input.summary ?? '', MAX_SUMMARY_LEN),
      priority: resolvedPriority,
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

    if (patch.category !== undefined) {
      const cat = String(patch.category ?? '').trim().toLowerCase()
      if (VALID_CATEGORIES.has(cat)) metaPatch.category = cat
    }
    if (patch.urgency !== undefined) {
      metaPatch.urgency = normalizeUrgencyLevel(patch.urgency, 'today')
    }
    if (patch.whyNow !== undefined) metaPatch.whyNow = clip(patch.whyNow, 160)
    if (patch.nextStep !== undefined) metaPatch.nextStep = clip(patch.nextStep, 180)
    if (patch.timeWindow !== undefined) metaPatch.timeWindow = clip(patch.timeWindow, 24) || null
    if (patch.dueAt !== undefined) metaPatch.dueAt = patch.dueAt ? String(patch.dueAt) : null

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
    if (nextPatch.bucket === 'done' && existing.bucket !== 'done') {
      scheduleEventRefresh('todo_completed')
    }
    onChanged({ kind: 'todo_updated', todoId: updated.todoId })
    return { todo: updated }
  }

  function computeDeferTargetIso(mode, curMs = now()) {
    const cfg = settingsNow()
    const tz = cfg.timezone || systemTimeZone()
    const hour = hourOfDayInZone(curMs, tz)
    if (mode === 'defer_evening' && hour < 18) {
      // 推迟到今天 18:30 左右
      const deltaHours = Math.max(1, 18 - hour)
      return new Date(curMs + deltaHours * 3_600_000).toISOString()
    }
    // 推迟到次日 09:00 左右
    const hoursToNextMorning = hour < 9 ? (9 - hour) : (24 - hour + 9)
    return new Date(curMs + Math.max(2, hoursToNextMorning) * 3_600_000).toISOString()
  }

  function submitFeedback(targetId, input = {}) {
    if (!targetId) throw todoError('INVALID_ID', '建议或待办 ID 无效')
    const action = String(input?.action ?? '').trim().toLowerCase()
    const allowed = new Set(['not_urgent', 'defer_evening', 'defer_tomorrow', 'pin_now', 'skip'])
    if (!allowed.has(action)) {
      throw todoError('INVALID_ARGUMENT', `不支持的反馈动作：${action}`)
    }
    const at = iso()
    const day = currentDay()
    const note = clip(input?.note ?? '', 160)
    const existing = store.getDailyTodo(targetId)
    let updatedTodo = null

    if (existing && !existing.deleted) {
      if (action === 'not_urgent') {
        updatedTodo = store.updateDailyTodo(existing.todoId, {
          priority: 0,
          pinned: false,
          needsAttention: false,
          userLocked: true,
          metadata: {
            urgency: 'later',
            userFeedback: { action, note, at },
          },
        })
      } else if (action === 'pin_now') {
        updatedTodo = store.updateDailyTodo(existing.todoId, {
          priority: 3,
          pinned: true,
          needsAttention: true,
          status: existing.status === 'snoozed' ? 'open' : existing.status,
          snoozeUntil: null,
          userLocked: true,
          metadata: {
            urgency: 'now',
            userFeedback: { action, note, at },
          },
        })
      } else if (action === 'defer_evening' || action === 'defer_tomorrow') {
        const untilIso = computeDeferTargetIso(action)
        updatedTodo = store.updateDailyTodo(existing.todoId, {
          bucket: existing.bucket === 'in_progress' ? 'in_progress' : 'daily',
          status: existing.bucket === 'in_progress' ? existing.status : 'snoozed',
          snoozeUntil: untilIso,
          needsAttention: false,
          pinned: false,
          userLocked: true,
          metadata: {
            urgency: 'later',
            userFeedback: { action, note, at, snoozeUntil: untilIso },
          },
        })
      } else if (action === 'skip') {
        if (existing.origin === 'auto_hourly' && !existing.userLocked) {
          updatedTodo = store.softDeleteDailyTodo(existing.todoId)
        } else {
          const untilIso = computeDeferTargetIso('defer_tomorrow')
          updatedTodo = store.updateDailyTodo(existing.todoId, {
            status: existing.bucket === 'in_progress' ? existing.status : 'snoozed',
            snoozeUntil: untilIso,
            needsAttention: false,
            pinned: false,
            metadata: {
              urgency: 'later',
              userFeedback: { action, note, at, snoozeUntil: untilIso },
            },
          })
        }
      }
    }

    const record = appendFeedbackRecord({
      targetId: String(targetId),
      todoId: existing?.todoId ?? null,
      title: clip(input?.title || existing?.title || String(targetId), 120),
      action,
      note,
      day,
      at,
    })

    onChanged({ kind: 'todo_feedback', targetId: String(targetId), action })
    scheduleEventRefresh(`feedback_${action}`)
    return { ok: true, action, feedback: record, todo: updatedTodo }
  }

  async function authorizeSystemSchedule(opts = {}) {
    const cfg = settingsNow()
    const includeCalendar = opts.includeCalendar !== undefined ? Boolean(opts.includeCalendar) : (cfg.dailyTodo?.includeAppleCalendar !== false)
    const includeReminders = opts.includeReminders !== undefined ? Boolean(opts.includeReminders) : (cfg.dailyTodo?.includeAppleReminders !== false)
    if (!systemSchedule) {
      return {
        ok: false,
        schedule: { supported: false, calendarStatus: 'unsupported', remindersStatus: 'unsupported', events: [], reminders: [] },
      }
    }
    const schedule = await systemSchedule.refresh({
      includeCalendar,
      includeReminders,
      requestPermission: true,
      force: true,
    })
    onChanged({ kind: 'system_schedule_synced', calendarStatus: schedule.calendarStatus, remindersStatus: schedule.remindersStatus })
    if (schedule.calendarStatus === 'authorized' || schedule.remindersStatus === 'authorized') {
      scheduleEventRefresh('system_schedule_authorized')
    }
    return { ok: true, schedule }
  }

  async function startFeishuLogin(opts = {}) {
    const cfg = settingsNow()
    const includeCalendar = opts.includeCalendar !== undefined ? Boolean(opts.includeCalendar) : (cfg.dailyTodo?.includeFeishuCalendar !== false)
    const includeIm = opts.includeIm !== undefined ? Boolean(opts.includeIm) : (cfg.dailyTodo?.includeFeishuIm !== false)
    if (!feishuSource) {
      return {
        ok: false,
        error: '飞书接入未启用',
        feishu: { available: false, status: 'not_installed', calendarStatus: 'not_installed', imStatus: 'not_installed', events: [], conversations: [] },
      }
    }
    const res = await feishuSource.startLogin({
      includeCalendar,
      includeIm,
      binPath: cfg.dailyTodo?.feishuCliPath || '',
      forceRelogin: Boolean(opts.forceRelogin),
    })
    onChanged({ kind: 'feishu_auth_started', ok: Boolean(res?.ok) })
    if (res?.ok && res?.alreadyLoggedIn) {
      scheduleEventRefresh('feishu_authorized')
    }
    return res
  }

  async function completeFeishuLogin(opts = {}) {
    const cfg = settingsNow()
    const includeCalendar = opts.includeCalendar !== undefined ? Boolean(opts.includeCalendar) : (cfg.dailyTodo?.includeFeishuCalendar !== false)
    const includeIm = opts.includeIm !== undefined ? Boolean(opts.includeIm) : (cfg.dailyTodo?.includeFeishuIm !== false)
    if (!feishuSource) {
      return {
        ok: false,
        error: '飞书接入未启用',
        feishu: { available: false, status: 'not_installed', calendarStatus: 'not_installed', imStatus: 'not_installed', events: [], conversations: [] },
      }
    }
    const res = await feishuSource.completeLogin({
      deviceCode: opts.deviceCode || '',
      includeCalendar,
      includeIm,
      binPath: cfg.dailyTodo?.feishuCliPath || '',
    })
    onChanged({ kind: 'feishu_synced', status: res?.feishu?.status ?? 'error' })
    if (res?.ok) {
      scheduleEventRefresh('feishu_authorized')
    }
    return res
  }

  function notifySignal(reason = 'external') {
    scheduleEventRefresh(reason)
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
    const category = classifyTodoCategory({
      explicitCategory: item.metadata?.category,
      domain,
      matter,
      title: item.title,
      summary: item.summary,
      workspacePath: wsPath,
      sessionId: item.sessionId,
      ticketId: item.ticketId,
    })
    const urgency = isTriage
      ? 'now'
      : normalizeUrgencyLevel(item.metadata?.urgency, urgencyFromPriority(item.priority, item.needsAttention))
    const sourceChannel = VALID_SOURCE_CHANNELS.has(item.metadata?.sourceChannel)
      ? item.metadata.sourceChannel
      : (item.origin === 'ticket' ? 'ticket'
        : item.origin === 'session' ? 'session'
        : item.origin === 'plan_generated' ? 'plan'
        : item.origin === 'assistant_routine' ? 'routine'
        : item.metadata?.capturedFrom === 'oral_command' ? 'recording'
        : item.origin === 'manual' || item.origin === 'recurring' ? 'manual'
        : 'matter')
    const actionKind = VALID_ACTION_KINDS.has(item.metadata?.actionKind)
      ? item.metadata.actionKind
      : ((item.sessionId || item.metadata?.linkedSessionId) ? 'open_session'
        : item.matterId ? 'resolve_matter'
        : category === 'life' ? 'offline_do'
        : 'ask_assistant')
    return {
      ...item,
      matterTitle: matter?.title ?? ticket?.matterTitle ?? null,
      domainName: domain?.name ?? null,
      workspaceName: wsName,
      isTriage,
      category,
      urgency,
      whyNow: item.metadata?.whyNow || '',
      nextStep: item.metadata?.nextStep || '',
      actionKind,
      sourceChannel,
      timeWindow: item.metadata?.timeWindow || null,
      estimatedMinutes: item.metadata?.estimatedMinutes ?? null,
      dueAt: item.metadata?.dueAt || null,
      ticket: ticket ?? null,
    }
  }

  function buildNextStepPlan({ day, nowMs, tz, cfg, daily, inProgress, done, mattersById, domainsById }) {
    const timeContext = describeTimeContext(nowMs, tz)
    const scheduleContext = systemSchedule?.peek?.() ?? {
      supported: false,
      calendarStatus: 'unsupported',
      remindersStatus: 'unsupported',
      events: [],
      reminders: [],
      lastSyncedAt: null,
    }
    const feishuContext = feishuSource?.peek?.() ?? {
      available: false,
      authMode: 'session_cookie',
      browserPath: '',
      status: 'not_installed',
      calendarStatus: 'not_installed',
      imStatus: 'not_installed',
      userName: '',
      openId: '',
      selfUserId: '',
      tenant: '',
      brand: 'feishu',
      missingScopes: [],
      pendingAuth: null,
      events: [],
      conversations: [],
      lastSyncedAt: null,
      error: null,
    }
    const mergedCalendarEvents = dedupeCalendarEvents(scheduleContext.events ?? [], feishuContext.events ?? [])
    const recentFeedback = readRecentFeedback(day)
    const skippedTargets = new Set(
      recentFeedback
        .filter((f) => f.day === day && ['skip', 'defer_evening', 'defer_tomorrow'].includes(f.action))
        .map((f) => String(f.targetId || f.todoId || '')),
    )
    const notUrgentTargets = new Set(
      recentFeedback
        .filter((f) => f.action === 'not_urgent')
        .map((f) => String(f.targetId || f.todoId || '')),
    )

    const persistedRaw = store.getMeta?.(NEXT_STEP_PLAN_META_KEY, null)
    const persistedPlan = persistedRaw && persistedRaw.day === day ? persistedRaw : null
    const llmByTodoId = new Map()
    const llmBySessionId = new Map()
    const llmByTicketId = new Map()
    const llmItems = Array.isArray(persistedPlan?.items) ? persistedPlan.items : []
    llmItems.forEach((it, idx) => {
      const decorated = { ...it, _llmRank: idx }
      if (it.todoId) llmByTodoId.set(it.todoId, decorated)
      if (it.sessionId && !llmBySessionId.has(it.sessionId)) llmBySessionId.set(it.sessionId, decorated)
      if (it.ticketId && !llmByTicketId.has(it.ticketId)) llmByTicketId.set(it.ticketId, decorated)
    })

    const recommendations = []
    const seenTodoIds = new Set()
    const seenSessionIds = new Set()
    const seenTitleKeys = new Set()

    const pushRec = (rec) => {
      if (!rec?.title) return
      if (rec.todoId && seenTodoIds.has(rec.todoId)) return
      if (rec.sessionId && !rec.todoId && seenSessionIds.has(rec.sessionId)) return
      const tk = normalizeTitleKey(rec.title)
      if (tk && seenTitleKeys.has(tk) && !rec.todoId) return
      if (rec.todoId) seenTodoIds.add(rec.todoId)
      if (rec.sessionId) seenSessionIds.add(rec.sessionId)
      if (tk) seenTitleKeys.add(tk)

      const demoted = notUrgentTargets.has(rec.recId) || (rec.todoId && notUrgentTargets.has(rec.todoId))
      const finalUrgency = demoted && !rec.isTriage ? 'later' : normalizeUrgencyLevel(rec.urgency, 'today')
      const baseScore = finalUrgency === 'now' ? 90 : finalUrgency === 'next' ? 68 : finalUrgency === 'today' ? 45 : 20
      const rankPenalty = Number.isFinite(rec._llmRank) ? Math.min(14, rec._llmRank * 0.8) : 6
      const urgencyScore = Math.max(
        1,
        Math.min(
          100,
          Math.round(
            baseScore
            + (rec.pinned ? 12 : 0)
            + (rec.isTriage ? 8 : 0)
            + (rec.imminentSchedule ? 7 : 0)
            + (Math.max(0, Math.min(3, Number(rec.priority) || 0)) * 3)
            - rankPenalty,
          ),
        ),
      )
      recommendations.push({
        ...rec,
        urgency: finalUrgency,
        urgencyScore,
      })
    }

    // 1) 实时需介入的项目会话 / 工单（0-LLM 即时置顶进下一步建议）
    const triageItems = inProgress.filter((t) => t.isTriage)
    const backgroundActive = inProgress.filter((t) => !t.isTriage)

    for (const item of triageItems) {
      const llm = llmByTodoId.get(item.todoId)
        || (item.ticketId ? llmByTicketId.get(item.ticketId) : null)
        || (item.sessionId ? llmBySessionId.get(item.sessionId) : null)
      const waitLabel = item.waitReason === 'approval' ? '等待你审批工具调用'
        : item.waitReason === 'question' ? '会话正在等你回答问题'
        : item.status === 'failed' ? '执行遇到异常，需你查看处理'
        : '会话已暂停，等待你的下一步指令'
      const itemTs = Date.parse(item.lastCallbackAt || item.updatedAt || '')
      const staleManualSession = item.origin === 'session'
        && Number.isFinite(itemTs)
        && (nowMs - itemTs) > 6 * 3_600_000
      pushRec({
        recId: `todo:${item.todoId}`,
        todoId: item.todoId,
        sessionId: item.sessionId || item.ticket?.activeSessionId || null,
        ticketId: item.ticketId || null,
        matterId: item.matterId || null,
        domainId: item.domainId || null,
        domainName: item.domainName || null,
        workspaceName: item.workspaceName || null,
        origin: item.origin,
        bucket: item.bucket,
        status: item.status,
        waitReason: item.waitReason || null,
        phaseText: item.phaseText || null,
        isTriage: !staleManualSession,
        category: llm?.category || item.category || 'work',
        sourceChannel: item.origin === 'ticket' ? 'ticket' : 'session',
        urgency: staleManualSession ? 'later' : 'now',
        priority: staleManualSession ? 1 : Math.max(3, item.priority || 3),
        pinned: Boolean(item.pinned),
        userLocked: Boolean(item.userLocked),
        needsAttention: !staleManualSession,
        title: item.title,
        whyNow: llm?.whyNow || item.whyNow || `${waitLabel}${item.phaseText ? `（${item.phaseText}）` : ''}`,
        nextStep: llm?.nextStep || item.nextStep || (item.sessionId ? '点击进入会话给出审批或回复，解除当前阻塞' : '查看详情并决定继续或调整方案'),
        actionKind: (item.sessionId || item.ticket?.activeSessionId) ? 'open_session' : 'ask_assistant',
        timeWindow: staleManualSession ? '可稍后' : '立刻',
        estimatedMinutes: llm?.estimatedMinutes ?? 5,
        dueAt: null,
        evidenceIds: item.evidenceIds ?? [],
        todo: item,
        ticket: item.ticket ?? null,
        _llmRank: staleManualSession ? 30 : (llm?._llmRank ?? 0),
      })
    }

    // 2) 本机日历 + 飞书日历与提醒事项（临近日程/进行中事件 & 过期/今日提醒即时浮出，自动去重）
    for (const ev of mergedCalendarEvents) {
      const isFeishu = ev.source === 'feishu'
      const recId = isFeishu ? `fcal:${ev.id}` : `cal:${ev.id}`
      if (skippedTargets.has(recId)) continue
      const isNow = ev.timingState === 'ongoing' || ev.timingState === 'starting_soon'
      const isToday = ev.timingState === 'later_today' || ev.timingState === 'all_day_today'
      if (!isNow && !isToday) continue
      const cat = classifyTodoCategory({ calendarName: ev.calendarName, title: ev.title, summary: ev.notes })
      const startClock = ev.startAt && !ev.isAllDay ? (() => {
        const mins = minuteOfDayInZone(Date.parse(ev.startAt), tz)
        return `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`
      })() : '全天'
      pushRec({
        recId,
        todoId: null,
        calendarEventId: ev.id,
        sessionId: null,
        ticketId: null,
        matterId: null,
        domainName: ev.calendarName || (isFeishu ? '飞书日历' : '日历'),
        workspaceName: null,
        origin: isFeishu ? 'feishu_calendar' : 'calendar',
        bucket: 'schedule',
        status: 'open',
        category: cat,
        sourceChannel: isFeishu ? 'feishu_calendar' : 'calendar',
        urgency: isNow ? 'now' : 'today',
        imminentSchedule: isNow,
        priority: isNow ? 3 : 2,
        pinned: false,
        userLocked: false,
        needsAttention: isNow,
        title: ev.title,
        whyNow: ev.timingState === 'ongoing'
          ? `${isFeishu ? '飞书日程' : '日程'}正在进行中（${startClock}${ev.location ? ` · ${ev.location}` : ''}）`
          : ev.timingState === 'starting_soon'
            ? `${isFeishu ? '飞书日程' : '日程'}距开始还有 ${Math.max(0, ev.minutesUntil ?? 0)} 分钟（${startClock}${ev.location ? ` · ${ev.location}` : ''}）`
            : `${isFeishu ? '今日飞书日程' : '今日日程安排'} ${startClock}${ev.location ? ` · ${ev.location}` : ''}`,
        nextStep: ev.notes || (ev.location ? `提前准备并前往/接入：${ev.location}` : '提前做好准备并准时参加'),
        actionKind: 'offline_do',
        timeWindow: isNow ? '立刻' : startClock,
        estimatedMinutes: null,
        dueAt: ev.startAt,
        evidenceIds: [],
        _llmRank: isNow ? 1 : 10,
      })
    }

    // 2.5) 飞书近期待回复对话（单聊或群聊 @你 且最后一条非本人发出）
    for (const conv of feishuContext.conversations ?? []) {
      if (!conv?.awaitingMyReply || !conv.chatId) continue
      const recId = `feishu-im:${conv.chatId}`
      if (skippedTargets.has(recId)) continue
      const msgMs = conv.lastMessageAt ? Date.parse(conv.lastMessageAt) : NaN
      const ageMin = Number.isFinite(msgMs) ? Math.max(0, Math.round((nowMs - msgMs) / 60_000)) : 999
      const isRecent = ageMin <= 180
      const isP2p = conv.chatMode === 'p2p'
      const cat = classifyTodoCategory({ title: conv.name, summary: conv.lastMessageText })
      const senderLabel = conv.lastSenderName || conv.name || '对方'
      const snippet = clip(conv.lastMessageText || '发来一条新消息', 68)
      pushRec({
        recId,
        todoId: null,
        feishuChatId: conv.chatId,
        sessionId: null,
        ticketId: null,
        matterId: null,
        domainName: isP2p ? '飞书单聊' : '飞书群聊',
        workspaceName: null,
        origin: 'feishu_im',
        bucket: 'schedule',
        status: 'open',
        category: cat,
        sourceChannel: 'feishu_im',
        urgency: (conv.mentionedMe || isRecent) ? 'next' : 'today',
        imminentSchedule: false,
        priority: conv.mentionedMe ? 3 : 2,
        pinned: false,
        userLocked: false,
        needsAttention: Boolean(conv.mentionedMe || isRecent),
        title: isP2p ? `回复飞书单聊：${conv.name}` : `回复飞书提及：${conv.name}`,
        whyNow: `${isP2p ? '飞书单聊' : '飞书群 @你'}待回复（${senderLabel}：${snippet}）`,
        nextStep: `在飞书回复「${conv.name}」，或带入小助理整理上下文与回复要点`,
        actionKind: 'ask_assistant',
        timeWindow: isRecent ? '近期消息' : '今日内',
        estimatedMinutes: 5,
        dueAt: null,
        evidenceIds: [],
        _llmRank: conv.mentionedMe ? 4 : 6,
      })
    }

    for (const rem of scheduleContext.reminders ?? []) {
      const recId = `rem:${rem.id}`
      if (skippedTargets.has(recId)) continue
      const isNow = rem.timingState === 'overdue' || rem.timingState === 'due_soon'
      const isNext = rem.timingState === 'due_today' || rem.timingState === 'high_no_due'
      if (!isNow && !isNext) continue
      const cat = classifyTodoCategory({ listName: rem.listName, title: rem.title, summary: rem.notes })
      pushRec({
        recId,
        todoId: null,
        reminderId: rem.id,
        sessionId: null,
        ticketId: null,
        matterId: null,
        domainName: rem.listName || '提醒事项',
        workspaceName: null,
        origin: 'reminder',
        bucket: 'schedule',
        status: 'open',
        category: cat,
        sourceChannel: 'reminder',
        urgency: isNow ? 'now' : 'next',
        imminentSchedule: isNow,
        priority: isNow ? 3 : 2,
        pinned: false,
        userLocked: false,
        needsAttention: isNow,
        title: rem.title,
        whyNow: rem.timingState === 'overdue'
          ? '本机提醒事项已过期，建议尽快收口'
          : rem.timingState === 'due_soon'
            ? `本机提醒将在 ${Math.max(0, rem.minutesUntil ?? 0)} 分钟内到期`
            : '本机提醒事项今日到期',
        nextStep: rem.notes || '核对并完成这项提醒事项',
        actionKind: 'offline_do',
        timeWindow: isNow ? '立刻' : '今日内',
        estimatedMinutes: null,
        dueAt: rem.dueAt,
        evidenceIds: [],
        _llmRank: isNow ? 2 : 7,
      })
    }

    // 3) 所有未暂缓的每日待办 / 自动提炼下一步 / 长期计划项 / 手动与口头任务
    for (const item of daily) {
      if (item.status === 'snoozed') continue
      const llm = llmByTodoId.get(item.todoId)
      const isUserDemoted = item.metadata?.userFeedback?.action === 'not_urgent'
      const urgency = isUserDemoted
        ? 'later'
        : (item.pinned ? 'now' : normalizeUrgencyLevel(llm?.urgency ?? item.urgency, urgencyFromPriority(item.priority, item.needsAttention)))
      const category = item.userLocked && item.metadata?.category
        ? item.metadata.category
        : (llm?.category || item.category || 'work')
      pushRec({
        recId: `todo:${item.todoId}`,
        todoId: item.todoId,
        sessionId: item.sessionId || item.metadata?.linkedSessionId || llm?.sessionId || null,
        ticketId: item.ticketId || null,
        matterId: item.matterId || null,
        domainId: item.domainId || null,
        domainName: item.domainName || null,
        workspaceName: item.workspaceName || null,
        origin: item.origin,
        bucket: item.bucket,
        status: item.status,
        isTriage: false,
        category,
        sourceChannel: llm?.sourceChannel || item.sourceChannel || 'manual',
        urgency,
        priority: item.priority,
        pinned: Boolean(item.pinned),
        userLocked: Boolean(item.userLocked),
        needsAttention: Boolean(item.needsAttention) || urgency === 'now',
        title: item.title,
        whyNow: llm?.whyNow || item.whyNow || item.summary || (item.origin === 'plan_generated' ? '今日个人计划安排' : item.origin === 'recurring' ? '每日固定节奏' : ''),
        nextStep: llm?.nextStep || item.nextStep || (item.metadata?.checklist?.length ? `按步骤推进（共 ${item.metadata.checklist.length} 步）` : ''),
        actionKind: llm?.actionKind || item.actionKind || (item.matterId ? 'resolve_matter' : category === 'life' ? 'offline_do' : 'ask_assistant'),
        timeWindow: llm?.timeWindow || item.timeWindow || (urgency === 'now' ? '立刻' : null),
        estimatedMinutes: llm?.estimatedMinutes ?? item.estimatedMinutes ?? null,
        dueAt: llm?.dueAt || item.dueAt || null,
        evidenceIds: item.evidenceIds ?? [],
        todo: item,
        _llmRank: llm?._llmRank ?? (item.metadata?.recommendedRank ?? 20),
      })
    }

    // 4) 助理每日巡检产生的未读新发现
    for (const item of done) {
      if (item.origin !== 'assistant_routine' || !item.metadata?.hasNewFindings || item.metadata?.findingsRead) continue
      pushRec({
        recId: `finding:${item.todoId}`,
        todoId: item.todoId,
        sessionId: item.sessionId || null,
        ticketId: null,
        matterId: item.matterId || null,
        domainName: item.domainName || '助理代办',
        workspaceName: null,
        origin: item.origin,
        bucket: 'done',
        status: item.status,
        category: item.category || 'life',
        sourceChannel: 'routine',
        urgency: 'next',
        priority: 2,
        pinned: false,
        userLocked: false,
        needsAttention: true,
        title: `查看新发现：${item.title}`,
        whyNow: item.summary || '助理每日代办巡检到新变化，尚未查阅',
        nextStep: '展开巡检报告核对新发现，或直接带入小助理继续跟进',
        actionKind: 'ask_assistant',
        timeWindow: '今日内',
        estimatedMinutes: 5,
        dueAt: null,
        evidenceIds: item.evidenceIds ?? [],
        todo: item,
        _llmRank: 8,
      })
    }

    // 5) 保留 LLM 针对今日刚完成会话提出的验收/推进下一步（未与已有项重复且未被跳过）
    for (const llm of llmItems) {
      if (!llm.sessionId || seenSessionIds.has(llm.sessionId)) continue
      if (llm.todoId && seenTodoIds.has(llm.todoId)) continue
      if (skippedTargets.has(llm.recId)) continue
      const doneSess = done.find((d) => d.sessionId === llm.sessionId)
      if (!doneSess) continue
      pushRec({
        recId: llm.recId || `sessnext:${llm.sessionId}`,
        todoId: null,
        sessionId: llm.sessionId,
        ticketId: null,
        matterId: llm.matterId || doneSess.matterId || null,
        domainName: doneSess.domainName || null,
        workspaceName: doneSess.workspaceName || null,
        origin: 'session',
        bucket: 'daily',
        status: 'open',
        category: llm.category || doneSess.category || 'work',
        sourceChannel: 'session',
        urgency: normalizeUrgencyLevel(llm.urgency, 'next'),
        priority: llm.priority ?? 2,
        pinned: false,
        userLocked: false,
        needsAttention: llm.urgency === 'now',
        title: llm.title,
        whyNow: llm.whyNow || '项目会话刚完成一轮输出，建议尽快复核并决定下一步',
        nextStep: llm.nextStep || '进入对应会话验收改动并给出后续指令',
        actionKind: 'open_session',
        timeWindow: llm.timeWindow || '今日内',
        estimatedMinutes: llm.estimatedMinutes ?? 10,
        dueAt: llm.dueAt || null,
        evidenceIds: llm.evidenceIds ?? [],
        _llmRank: llm._llmRank,
      })
    }

    recommendations.sort((a, b) => (
      Number(b.pinned) - Number(a.pinned)
      || (URGENCY_RANK[a.urgency] ?? 2) - (URGENCY_RANK[b.urgency] ?? 2)
      || b.urgencyScore - a.urgencyScore
      || (a._llmRank ?? 99) - (b._llmRank ?? 99)
      || (b.priority ?? 0) - (a.priority ?? 0)
    ))

    const nowCount = recommendations.filter((r) => r.urgency === 'now').length
    const workCount = recommendations.filter((r) => r.category !== 'life').length
    const lifeCount = recommendations.filter((r) => r.category === 'life').length

    const fallbackSummary = (() => {
      const parts = []
      if (nowCount > 0) parts.push(`${nowCount} 项需立刻处理`)
      if (workCount > 0) parts.push(`工作 ${workCount} 项`)
      if (lifeCount > 0) parts.push(`生活 ${lifeCount} 项`)
      if (backgroundActive.length > 0) parts.push(`${backgroundActive.length} 项后台平稳推进中`)
      return parts.length
        ? `${timeContext.weekdayLabel}${timeContext.dayPartLabel}：${parts.join(' · ')}`
        : `${timeContext.weekdayLabel}${timeContext.dayPartLabel}：当前暂无紧急阻塞，可自由安排重点工作或生活节奏`
    })()

    const situationSummary = (persistedPlan?.situationSummary && persistedPlan.dayPart === timeContext.dayPart)
      ? persistedPlan.situationSummary
      : fallbackSummary

    return {
      day,
      generatedAt: persistedPlan?.generatedAt ?? iso(nowMs),
      modelGenerated: Boolean(persistedPlan),
      timeContext,
      situationSummary,
      recommendations: recommendations.map(({ _llmRank, ...rest }) => rest),
      backgroundActive,
      scheduleContext,
      feishuContext,
      mergedCalendarEvents,
      lifeContextConfigured: Boolean(clip(cfg.dailyTodo?.lifeContext || '', 10)),
      feedbackCount: recentFeedback.length,
    }
  }

  function maybeNotifyUrgentNextSteps(snap) {
    const recs = snap?.nextStepPlan?.recommendations ?? []
    for (const rec of recs.slice(0, 3)) {
      if (rec.urgency !== 'now') continue
      // 工单已有 orchestrator 专属提醒，避免重复弹窗
      if (rec.origin === 'ticket') continue
      // 本机或飞书日历日程仅在距开始 ≤ 20 分钟或正在进行时轻提醒
      if ((rec.sourceChannel === 'calendar' || rec.sourceChannel === 'feishu_calendar') && rec.imminentSchedule) {
        const allEvents = snap?.nextStepPlan?.mergedCalendarEvents ?? snap?.nextStepPlan?.scheduleContext?.events ?? []
        const ev = allEvents.find((e) => e.id === rec.calendarEventId)
        if (ev && ev.timingState === 'starting_soon' && Number(ev.minutesUntil) > 20) continue
      }
      // 仅对高紧迫（日程即将开始 / 过期提醒 / 阻塞会话 / 模型新提炼的紧急下一步）触发宠物提醒
      const isTriggerable = Boolean(
        rec.isTriage
        || rec.imminentSchedule
        || (rec.origin === 'auto_hourly' && rec.urgency === 'now'),
      )
      if (!isTriggerable) continue
      const label = rec.category === 'life' ? '生活急事' : '下一步建议'
      maybePushUrgentPetNotice({
        alertKey: `${rec.day || snap.day}:${rec.recId}`,
        title: `${label} · ${rec.title}`,
        body: rec.whyNow || rec.nextStep || rec.title,
        sessionId: rec.sessionId || null,
      })
      break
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
    const nextStepPlan = buildNextStepPlan({ day, nowMs, tz, cfg, daily, inProgress, done, mattersById, domainsById })
    const recs = nextStepPlan.recommendations

    return {
      day,
      hourSlot: hourSlotInZone(nowMs, tz),
      daily,
      inProgress,
      done,
      nextStepPlan,
      templates,
      recentRoutineRuns,
      counts: {
        daily: daily.filter((t) => t.status !== 'snoozed').length,
        dailyTotal: daily.length,
        dailyAttention: daily.filter((t) => t.status !== 'snoozed' && t.needsAttention).length,
        dailySnoozed: daily.filter((t) => t.status === 'snoozed').length,
        dailyPlan: daily.filter((t) => t.origin === 'plan_generated').length,
        nextTotal: recs.length,
        nextNow: recs.filter((r) => r.urgency === 'now').length,
        nextWork: recs.filter((r) => r.category !== 'life').length,
        nextLife: recs.filter((r) => r.category === 'life').length,
        backgroundActive: nextStepPlan.backgroundActive.length,
        calendarEvents: nextStepPlan.mergedCalendarEvents?.length ?? (nextStepPlan.scheduleContext.events?.length ?? 0),
        remindersOpen: nextStepPlan.scheduleContext.reminders?.length ?? 0,
        feishuEvents: nextStepPlan.feishuContext?.events?.length ?? 0,
        feishuChatsAwaitingReply: (nextStepPlan.feishuContext?.conversations ?? []).filter((c) => c.awaitingMyReply).length,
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
        includeAppleCalendar: cfg.dailyTodo.includeAppleCalendar !== false,
        includeAppleReminders: cfg.dailyTodo.includeAppleReminders !== false,
        includeFeishuCalendar: cfg.dailyTodo.includeFeishuCalendar !== false,
        includeFeishuIm: cfg.dailyTodo.includeFeishuIm !== false,
        feishuCliPath: cfg.dailyTodo.feishuCliPath ?? '',
        alertUrgentViaPet: cfg.dailyTodo.alertUrgentViaPet !== false,
        autoRefreshOnEvents: cfg.dailyTodo.autoRefreshOnEvents !== false,
        lifeContext: cfg.dailyTodo.lifeContext ?? '',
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
      nextStepPlan: snap.nextStepPlan,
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

    // 定时巡检顺带被动刷新本机日历与飞书缓存（5分钟TTL命中零开销），并检查临近日程/过期提醒轻提醒
    if (systemSchedule || feishuSource) {
      await Promise.all([
        systemSchedule
          ? systemSchedule.refresh({
            includeCalendar: cfg.dailyTodo.includeAppleCalendar !== false,
            includeReminders: cfg.dailyTodo.includeAppleReminders !== false,
            requestPermission: false,
          }).catch((err) => {
            logger?.debug?.(`dsh-assistant: 巡检刷新本机日历跳过: ${err?.message ?? err}`)
          })
          : Promise.resolve(),
        feishuSource
          ? feishuSource.refresh({
            includeCalendar: cfg.dailyTodo.includeFeishuCalendar !== false,
            includeIm: cfg.dailyTodo.includeFeishuIm !== false,
            binPath: cfg.dailyTodo.feishuCliPath || '',
          }).catch((err) => {
            logger?.debug?.(`dsh-assistant: 巡检刷新飞书日程与对话跳过: ${err?.message ?? err}`)
          })
          : Promise.resolve(),
      ])
      maybeNotifyUrgentNextSteps(snapshotSummary({ day }))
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

    // 启动静默探一次本机日历/提醒权限与今日缓存（绝不弹系统权限框）
    if (systemSchedule) {
      const cfg0 = settingsNow()
      void systemSchedule.refresh({
        includeCalendar: cfg0.dailyTodo?.includeAppleCalendar !== false,
        includeReminders: cfg0.dailyTodo?.includeAppleReminders !== false,
        requestPermission: false,
      }).then(() => {
        if (!stopped) onChanged({ kind: 'system_schedule_ready' })
      }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 启动探查本机日历跳过: ${err?.message ?? err}`)
      })
    }

    // 启动静默探一次飞书本机登录态与日程/对话缓存（绝不自动弹出登录）
    if (feishuSource) {
      const cfg0 = settingsNow()
      void feishuSource.refresh({
        includeCalendar: cfg0.dailyTodo?.includeFeishuCalendar !== false,
        includeIm: cfg0.dailyTodo?.includeFeishuIm !== false,
        binPath: cfg0.dailyTodo?.feishuCliPath || '',
      }).then(() => {
        if (!stopped) onChanged({ kind: 'feishu_ready' })
      }).catch((err) => {
        logger?.debug?.(`dsh-assistant: 启动探查飞书日历与对话跳过: ${err?.message ?? err}`)
      })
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
    if (eventRefreshTimer) { clearTimeout(eventRefreshTimer); eventRefreshTimer = null }
    try { feishuSource?.dispose?.() } catch (err) { logger?.debug?.(`dsh-assistant: 释放飞书登录轮询器失败: ${err?.message ?? err}`) }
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
    submitFeedback,
    authorizeSystemSchedule,
    startFeishuLogin,
    completeFeishuLogin,
    notifySignal,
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
