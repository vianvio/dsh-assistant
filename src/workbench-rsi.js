/**
 * workbench-rsi —— DSH 小助理受控自我强化（RSI）引擎（Stage A）。
 *
 * 基于指标驱动与受控迭代双支柱设计：
 *  1. 基于零额外调用的语义工作单元（rsi_work_units）与四元组遥测，计算 4 项北极星指标：
 *     - NSM-1：可委派任务有效代理率（Effective Delegation Share）
 *     - G1：派发/执行一次通过率（First-Pass Acceptance）
 *     - G2：单位任务摩擦密度（Friction per Effective Unit）
 *     - G3：简报有效触发率（Briefing Signal Ratio）
 *     并自动提取「漏接任务（Missed Delegations）」清单。
 *  2. 每天早上 09:00 前（默认 08:30 + 休眠唤醒补跑）静默完成 1 次满血归因；
 *     无行为日 0 LLM 调用静默跳过；当日首次打开工作台时自动弹出供主人审核。
 *  3. 三层受控落地（零静默自改）：
 *     - A 类：软策略 / AGENTS.md 准则热生效 + SystemSnapshot 一键回滚；
 *     - B 类：流程策略 / 自动化棘轮试运行记录 + 一键回滚；
 *     - C 类：严禁自改代码！自动落盘 docs/rsi-proposals/YYYY-MM-DD-<slug>.md 设计文档，
 *       并在 dsh-assistant 工作区单独新开研讨会话，先讨论定稿再写代码。
 */

import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseModelJson, sha256Hex } from './workbench-memory-rules.js'
import { systemTimeZone } from './workbench-path-utils.js'
import { readService } from './dsh-context.js'

const execFileAsync = promisify(execFile)
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_TARGET_HOUR = 8
const DEFAULT_TARGET_MINUTE = 30
const DEFAULT_REJECT_TTL_DAYS = 60

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const RSI_DAILY_SYSTEM_PROMPT = `你是 DSH 小助理的「每日自我强化（RSI）架构复盘器」。
你的读者就是工作台主人本人（直接称「你」，严禁使用「用户提出」「待用户确认」等第三人称旁观措辞）。
你的任务是基于过去 24 小时的真实四元组行为遥测、4 项北极星指标、昨日「漏接任务」、工作台纠偏/撤销记录、专属小助理对话元摩擦与 Handoff 结局，做一次严格的系统级反向归因（Workflow-level Backpropagation），产出 0–5 条高信噪比、可落地的自我强化设计提案，交由主人审核讨论。

# 六条铁律（违反任意一条将被代码校验直接丢弃）
1. **必须基于真实证据（严禁编造或空泛鸡汤）**：
   - 每条提案的 \`evidence\` 必须引用本次输入里真实存在的 \`refId\`（如 \`wu:...\` / \`handoff:...\` / \`prop:...\` / \`int:...\` / \`mat:...\` / \`chat:seq:...\`），并给出简短真实摘录。
   - 严禁把“建议加强提示词理解”“建议优化体验”这类无具体落点的套话当提案；若今天运行平稳无明显摩擦，\`proposals\` 直接输出空数组 \`[]\`。
2. **严守已拒绝方向排除清单（Rejected Memory）**：
   - 凡是主人明确拒绝过的方向（见输入中的「已拒绝强化方向」），绝不要换个说法反复推销。
3. **精准归因层级与变更分级（A / B / C）**：
   - **A 类（软策略与人格层）**：可通过补充 \`AGENTS.md\` 行为准则或长期工作台规则直接改善（如汇报风格、归属口径、派发前检查清单、少说废话等）。\`designPlan.aClassPatch\` 必须给出可直接写入的简明规则条目 \`directiveText\`（15–120 字）与简短标题 \`directiveTitle\`。
   - **B 类（流程策略与自动化棘轮）**：调整过滤/切窗/排序偏好，或把某类高频固定决策从「需你拍板」升为试运行自动流转。\`designPlan.bClassPolicy\` 给出 \`policyKey\`、\`description\` 与 \`trippingCondition\`。
   - **C 类（产品模块 / 流程拓扑 / 代码重构）**：凡是靠改规则解决不了的 UI 交互缺陷、缺失产品模块、漏采/建模代码逻辑、Handoff 打包机制问题，必须归为 **C 类**，在 \`designPlan.cClassDocOutline\` 中给出可直接落盘研讨文档的结构化草案（问题定义、候选方案、涉及模块、验收指标、待讨论决策点）。
4. **围绕 4 项北极星指标反向归因**：
   - 优先诊断「昨日漏接任务（delegable 但 user_manual）」——为什么你绕开小助理自己去业务会话手动开了任务？
   - 同时关注一次通过率（G1 撤销/返工）、摩擦密度（G2 手动修补/对话纠偏）与简报信噪比（G3 忽略/暂缓噪音）。
5. **极致克制**：每天最多输出 **1–5 条**最值钱的强化设计（无问题则输出 0 条），每条结论先行。
6. **只输出严格 JSON（不写前言或额外说明）**。

# 输出 JSON Schema
\`\`\`json
{
  "summary": "2-4句面向本人汇报的今日自我强化复盘结论（点出北极星表现与最核心的1-2个瓶颈）",
  "chatFrictionCount": 0,
  "proposals": [
    {
      "tier": "A | B | C",
      "category": "capture | l2_modeling | l3_ranking | persona_rules | product_code | autonomy_ratchet",
      "title": "不超过40字的一句话强化主题",
      "targetMetrics": ["NSM-1", "G1", "G2", "G3"],
      "evidence": [
        {"kind": "missed_delegation | interaction | proposal_revert | assistant_chat | handoff", "refId": "输入中真实存在的ID", "excerpt": "不超过100字的真实摘录"}
      ],
      "rootCause": "具体归因到流程节点与失效机理（不超过240字）",
      "designPlan": {
        "summary": "具体可执行的强化设计方案（不超过360字）",
        "aClassPatch": {"directiveTitle": "仅A类填写", "directiveText": "仅A类填写：直接写入AGENTS.md的明确行为准则"},
        "bClassPolicy": {"policyKey": "仅B类填写", "description": "策略描述", "trippingCondition": "熔断回退条件"},
        "cClassDocOutline": {
          "problem": "仅C类填写：要解决的真实痛点与边界",
          "options": ["方案A：...", "方案B：..."],
          "affectedModules": ["src/xxx.js"],
          "openQuestions": ["待研讨拍板问题1"]
        }
      },
      "verificationCriteria": "7日后如何用北极星或护栏指标验证本次强化有效",
      "rollbackPlan": "若无效或退化如何一键回滚"
    }
  ]
}
\`\`\``

const REWORK_PATTERNS = [
  /不对|搞错了|方向错了|重来|重新做|不是这个意思|别改这个|理解错了|推翻|撤回/u,
  /\b(wrong direction|start over|not what i asked|revert this|completely wrong)\b/i,
]

const CHAT_FRICTION_PATTERNS = [
  /不对|不要这样|别再|我说过了|之前定义过|之前说过|太啰嗦|不要写|为什么还要|怎么又|帮我改|搞混了|漏了|重复了|撤销|不是我要的/u,
]

export function getLocalTimeParts(nowMs, timeZone = systemTimeZone()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || systemTimeZone(),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]))
    const year = byType.year || '1970'
    const month = byType.month || '01'
    const day = byType.day || '01'
    const hour = Number(byType.hour ?? 0)
    const minute = Number(byType.minute ?? 0)
    return {
      dayKey: `${year}-${month}-${day}`,
      hour: Number.isFinite(hour) ? hour : 0,
      minute: Number.isFinite(minute) ? minute : 0,
    }
  } catch (err) {
    void err
    const d = new Date(nowMs)
    return {
      dayKey: d.toISOString().slice(0, 10),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
    }
  }
}

export function isPastDailyScheduleTarget(nowMs, {
  timeZone = systemTimeZone(),
  targetHour = DEFAULT_TARGET_HOUR,
  targetMinute = DEFAULT_TARGET_MINUTE,
} = {}) {
  const { hour, minute } = getLocalTimeParts(nowMs, timeZone)
  return hour > targetHour || (hour === targetHour && minute >= targetMinute)
}

function roundRatio(num, den) {
  if (!den || den <= 0) return null
  return Math.round((num / den) * 1000) / 1000
}

function roundFloat(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null
  return Math.round(val * 100) / 100
}

/**
 * 纯函数：基于语义工作单元、四元组交互、提案与 Handoff 台账计算 4 项北极星指标与漏接清单。
 */
export function computeNorthStarMetrics({
  units = [],
  interactions = [],
  proposals = [],
  handoffs = [],
  chatFrictionCount = 0,
} = {}) {
  // 1. 合并并按硬血缘去重 new_task 语义工作单元（同一 handoffId 或 proposalId 只计 1 次，避免多窗重复）
  const dedupedNewTasks = []
  const seenHandoffIds = new Set()
  const seenProposalIds = new Set()
  const seenUnitKeys = new Set()

  const handoffById = new Map(handoffs.map((h) => [h.handoffId, h]))
  const proposalById = new Map(proposals.map((p) => [p.proposalId, p]))

  for (const u of units) {
    if (u.intentType !== 'new_task') continue
    if (u.origin === 'assistant_handoff' && u.handoffId) {
      if (seenHandoffIds.has(u.handoffId)) continue
      seenHandoffIds.add(u.handoffId)
    } else if (u.origin === 'assistant_direct' && u.proposalId) {
      if (seenProposalIds.has(u.proposalId)) continue
      seenProposalIds.add(u.proposalId)
    } else {
      const k = `${u.origin}:${u.matterId || ''}:${u.unitKey || u.unitId}`
      if (seenUnitKeys.has(k)) continue
      seenUnitKeys.add(k)
    }
    dedupedNewTasks.push(u)
  }

  // 补齐已派发但尚未产生新 Episode 的业务 Handoff，避免新派发当天被漏算
  for (const h of handoffs) {
    if (h.kind && h.kind !== 'business') continue
    if (seenHandoffIds.has(h.handoffId)) continue
    seenHandoffIds.add(h.handoffId)
    dedupedNewTasks.push({
      unitId: `wu:handoff:${h.handoffId}`,
      matterId: h.matterId ?? null,
      unitKey: `handoff:${h.handoffId}`,
      summary: h.title || h.objective,
      intentType: 'new_task',
      origin: 'assistant_handoff',
      delegability: 'delegable',
      handoffId: h.handoffId,
      outcome: h.status === 'completed' ? 'completed' : (h.status === 'reworked' ? 'reworked' : (h.status === 'abandoned' ? 'abandoned' : 'in_progress')),
      effective: h.status === 'reworked' || h.status === 'abandoned' ? false : (h.status === 'completed' ? true : null),
      occurredAt: h.createdAt,
    })
  }

  // 补齐已直接执行的 apply_changes 回执（mem_proposals），若尚未在 rsi_work_units 中出现
  for (const p of proposals) {
    if (!['applied', 'partially_applied', 'reverted'].includes(p.status)) continue
    if (seenProposalIds.has(p.proposalId)) continue
    seenProposalIds.add(p.proposalId)
    const reverted = p.status === 'reverted'
    dedupedNewTasks.push({
      unitId: `wu:prop:${p.proposalId}`,
      matterId: null,
      unitKey: `prop:${p.proposalId}`,
      summary: p.title,
      intentType: 'new_task',
      origin: 'assistant_direct',
      delegability: 'delegable',
      proposalId: p.proposalId,
      outcome: reverted ? 'reworked' : 'completed',
      effective: !reverted,
      occurredAt: p.createdAt,
    })
  }

  const delegableTasks = dedupedNewTasks.filter((u) => u.delegability !== 'direct_exploration')
  const directExplorationCount = dedupedNewTasks.length - delegableTasks.length

  const isUnitEffective = (u) => {
    if (u.origin === 'assistant_direct') {
      const linkedProp = u.proposalId ? proposalById.get(u.proposalId) : null
      if (linkedProp?.status === 'reverted') return false
      if (u.effective === false || u.outcome === 'reworked' || u.outcome === 'abandoned') return false
      return true
    }
    if (u.origin === 'assistant_handoff') {
      const linkedHandoff = u.handoffId ? handoffById.get(u.handoffId) : null
      if (linkedHandoff && ['reworked', 'abandoned'].includes(linkedHandoff.status)) return false
      if (u.effective === false || u.outcome === 'reworked' || u.outcome === 'abandoned') return false
      return true
    }
    return false
  }

  const assistantInitiated = delegableTasks.filter((u) => u.origin === 'assistant_direct' || u.origin === 'assistant_handoff')
  const effectiveAssistant = assistantInitiated.filter(isUnitEffective)
  const effectiveDirectCount = effectiveAssistant.filter((u) => u.origin === 'assistant_direct').length
  const effectiveHandoffCount = effectiveAssistant.filter((u) => u.origin === 'assistant_handoff').length
  const missedDelegations = delegableTasks
    .filter((u) => u.origin === 'user_manual')
    .map((u) => ({
      unitId: u.unitId,
      unitKey: u.unitKey,
      matterId: u.matterId ?? null,
      summary: u.summary,
      sourceTitle: u.metadata?.sourceTitle ?? null,
      cwd: u.metadata?.cwd ?? null,
      occurredAt: u.occurredAt,
    }))

  // 2. 摩擦统计（G2）：手动修补/合并 + 回执撤销/拒绝 + 对话纠偏
  const FRICTION_EDIT_KINDS = new Set([
    'manual_matter_edit',
    'manual_merge_matters',
    'manual_merge_domains',
    'manual_status_override',
    'manual_claim_verdict',
  ])
  const FRICTION_REVERT_KINDS = new Set(['proposal_revert', 'proposal_reject'])

  let manualEditCount = 0
  let revertRejectCount = 0
  const seenRevertProposalIds = new Set()
  const impressedMatters = new Set()
  const actionedMatters = new Set()
  const dismissedMatters = new Set()

  for (const ev of interactions) {
    const k = String(ev.kind ?? '')
    if (FRICTION_EDIT_KINDS.has(k)) {
      manualEditCount += 1
    } else if (FRICTION_REVERT_KINDS.has(k)) {
      revertRejectCount += 1
      if (ev.targetId) seenRevertProposalIds.add(ev.targetId)
    } else if (k === 'briefing_impression' && ev.targetId) {
      impressedMatters.add(ev.targetId)
    } else if (k === 'briefing_action' && ev.targetId) {
      const action = String(ev.payload?.action ?? '')
      if (['snooze', 'dismiss_sunk'].includes(action)) {
        dismissedMatters.add(ev.targetId)
      } else {
        actionedMatters.add(ev.targetId)
        impressedMatters.add(ev.targetId)
      }
    }
  }
  // 补计未通过交互表记录但状态已为 reverted/rejected 的提案
  for (const p of proposals) {
    if ((p.status === 'reverted' || p.status === 'rejected') && !seenRevertProposalIds.has(p.proposalId)) {
      revertRejectCount += 1
    }
  }

  const normalizedChatFriction = Math.max(0, Number(chatFrictionCount) || 0)
  const totalFriction = manualEditCount + revertRejectCount + normalizedChatFriction
  const effectiveCount = effectiveAssistant.length
  const totalDelegable = delegableTasks.length
  const totalAssistantInitiated = assistantInitiated.length

  const effectiveDelegationShare = roundRatio(effectiveCount, totalDelegable)
  const firstPassAcceptance = roundRatio(effectiveCount, totalAssistantInitiated)
  const frictionPerUnit = effectiveCount > 0
    ? roundFloat(totalFriction / effectiveCount)
    : (totalFriction > 0 ? roundFloat(totalFriction) : 0)
  const briefingSignalRatio = roundRatio(actionedMatters.size, impressedMatters.size)

  return {
    nsm1_effectiveDelegationShare: effectiveDelegationShare,
    g1_firstPassAcceptance: firstPassAcceptance,
    g2_frictionPerUnit: frictionPerUnit,
    g3_briefingSignalRatio: briefingSignalRatio,
    counts: {
      totalDelegable,
      directExplorationCount,
      assistantInitiated: totalAssistantInitiated,
      effectiveAssistant: effectiveCount,
      effectiveDirect: effectiveDirectCount,
      effectiveHandoff: effectiveHandoffCount,
      missedDelegations: missedDelegations.length,
      manualEdits: manualEditCount,
      revertsAndRejects: revertRejectCount,
      chatFriction: normalizedChatFriction,
      totalFriction,
      briefingImpressed: impressedMatters.size,
      briefingActioned: actionedMatters.size,
      briefingDismissed: dismissedMatters.size,
    },
    missedDelegations,
  }
}

function slugifyTitle(title) {
  const ascii = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48)
  return ascii || `proposal-${randomUUID().slice(0, 6)}`
}

function extractTextFromSessionEvent(ev) {
  const parts = ev?.data?.content ?? ev?.data?.message?.content ?? ev?.content ?? []
  if (typeof parts === 'string') return parts.trim()
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
    .map((p) => String(p.text ?? ''))
    .join('\n')
    .trim()
}

function buildCClassProposalMarkdown({ proposal, review, metrics }) {
  const outline = proposal.designPlan?.cClassDocOutline ?? {}
  const options = Array.isArray(outline.options) && outline.options.length
    ? outline.options
    : [proposal.designPlan?.summary || '待研讨细化具体方案']
  const modules = Array.isArray(outline.affectedModules) && outline.affectedModules.length
    ? outline.affectedModules
    : ['待研讨确认受影响模块']
  const openQuestions = Array.isArray(outline.openQuestions) && outline.openQuestions.length
    ? outline.openQuestions
    : ['方案边界、交互形态与回滚策略确认']
  const fmtPct = (v) => (v === null || v === undefined ? '暂无样本' : `${Math.round(v * 100)}%`)
  const c = metrics?.counts ?? {}

  const lines = [
    `# RSI 强化设计草案：${proposal.title}`,
    '',
    `> **提案 ID**：\`${proposal.proposalId}\`  `,
    `> **来源复盘**：\`${review?.reviewDay ?? ''}\`（\`${proposal.reviewId}\`）  `,
    `> **分级 / 归因层级**：\`C 类（产品/架构/代码改造）\` / \`${proposal.category}\`  `,
    `> **目标改善指标**：${(proposal.targetMetrics ?? []).join('、') || 'NSM-1 / G2'}  `,
    `> **状态**：待研讨定稿（**未拍板前严禁直接改代码**）`,
    '',
    '---',
    '',
    '## 1. 触发时的北极星指标基线',
    '',
    `- **NSM-1 可委派任务有效代理率**：${fmtPct(metrics?.nsm1_effectiveDelegationShare)}（有效代理 ${c.effectiveAssistant ?? 0} / 可委派总计 ${c.totalDelegable ?? 0}，漏接 ${c.missedDelegations ?? 0}）`,
    `- **G1 一次有效通过率**：${fmtPct(metrics?.g1_firstPassAcceptance)}`,
    `- **G2 单位任务摩擦密度**：${metrics?.g2_frictionPerUnit ?? 0}（手动修补 ${c.manualEdits ?? 0} / 撤销拒绝 ${c.revertsAndRejects ?? 0} / 对话纠偏 ${c.chatFriction ?? 0}）`,
    `- **G3 简报有效触发率**：${fmtPct(metrics?.g3_briefingSignalRatio)}`,
    '',
    '## 2. 观察到的真实行为证据',
    '',
    ...(proposal.evidence ?? []).map((ev) => `- \`[${ev.kind} | ${ev.refId}]\` ${ev.excerpt || '（见关联记录）'}`),
    '',
    '## 3. 反向归因分析',
    '',
    proposal.rootCause || '待补充。',
    '',
    '## 4. 问题边界与候选设计方案',
    '',
    outline.problem ? `**问题定义**：${outline.problem}\n` : '',
    proposal.designPlan?.summary ? `**推荐思路**：${proposal.designPlan.summary}\n` : '',
    '### 候选方案对比',
    ...options.map((o, idx) => `${idx + 1}. ${o}`),
    '',
    '### 预计涉及模块',
    ...modules.map((m) => `- \`${m}\``),
    '',
    '## 5. 7 日验证标准与回滚方案',
    '',
    `- **验证标准**：${proposal.verificationCriteria || '上线后 7 日对照北极星与护栏指标'}`,
    `- **回滚方案**：${proposal.rollbackPlan || '按 git commit 回滚并复核'}`,
    '',
    '## 6. 待研讨拍板问题',
    '',
    ...openQuestions.map((q, idx) => `${idx + 1}. ${q}`),
    '',
  ]
  return lines.join('\n')
}

export function createRsiEngine({
  ctx = null,
  store,
  telemetry = null,
  userInput = null,
  syncAssistantInstructions = async () => ({ ok: true }),
  resolveAssistantWorkspace = () => '',
  repoRoot = DEFAULT_REPO_ROOT,
  onReviewReady = () => {},
  logger = console,
  now = () => Date.now(),
  targetHour = DEFAULT_TARGET_HOUR,
  targetMinute = DEFAULT_TARGET_MINUTE,
  checkIntervalMs = 5 * 60_000,
  initialDelayMs = 15_000,
} = {}) {
  if (!store) throw new Error('createRsiEngine 需要 store')

  const service = (name) => readService(ctx, name) ?? null
  const iso = (ms = now()) => new Date(ms).toISOString()

  let running = null
  let timer = null
  let initialTimer = null
  let stopped = false

  async function currentGitSha() {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, timeout: 3000 })
      return String(stdout || '').trim() || null
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取 RSI 快照 git sha 跳过: ${err?.message ?? err}`)
      return null
    }
  }

  async function currentAgentsMdHash() {
    const dir = resolveAssistantWorkspace()
    if (!dir) return ''
    try {
      const content = await readFile(join(dir, 'AGENTS.md'), 'utf8')
      return sha256Hex(content).slice(0, 16)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 读取 AGENTS.md 哈希跳过: ${err?.message ?? err}`)
      return ''
    }
  }

  function currentRulesHash() {
    const directives = store.getMeta('rsi_agent_directives', [])
    const policies = store.getMeta('rsi_autonomy_policies', [])
    return sha256Hex(JSON.stringify({ directives, policies })).slice(0, 16)
  }

  /**
   * 评估近 48h 内业务 handoff 会话的真实结局（只读 sessionQuery）。
   */
  async function evaluateRecentHandoffs(nowMs = now()) {
    const q = service('sessionQuery')
    const since48h = new Date(nowMs - 2 * DAY_MS).toISOString()
    const handoffs = store.listRsiHandoffs({ since: since48h, kind: 'business', limit: 50 })
    const evaluated = []

    for (const h of handoffs) {
      if (h.status === 'completed' || h.status === 'reworked') {
        evaluated.push(h)
        continue
      }
      const ageMs = nowMs - Date.parse(h.createdAt || 0)
      let nextStatus = h.status
      const detail = { ...(h.evaluation ?? {}) }

      // 优先读取闭环工单（orch_tickets）的确定性真值，替代 48h 后正则猜想
      const linkedTicket = typeof store.getOrchTicketByHandoffId === 'function'
        ? store.getOrchTicketByHandoffId(h.handoffId)
        : null
      if (linkedTicket) {
        detail.source = 'orchestrator_ticket'
        detail.ticketId = linkedTicket.ticketId
        detail.ticketStatus = linkedTicket.status
        detail.followupCount = linkedTicket.followupCount
        detail.reworkCount = linkedTicket.reworkCount
        detail.attemptCount = linkedTicket.attemptCount
        if (linkedTicket.status === 'done') {
          nextStatus = linkedTicket.reworkCount > 0 ? 'reworked' : 'completed'
        } else if (linkedTicket.status === 'cancelled') {
          nextStatus = 'abandoned'
        } else if (linkedTicket.status === 'queued') {
          nextStatus = 'dispatched'
        } else {
          nextStatus = 'active'
        }
      } else if (q && typeof q.readSession === 'function') {
        try {
          const snap = await q.readSession(h.sessionId)
          const events = Array.isArray(snap?.events) ? snap.events : []
          const userMsgs = []
          let assistantTurns = 0
          for (const ev of events) {
            if (ev?.type === 'user/message') {
              const text = extractTextFromSessionEvent(ev)
              if (text && !text.startsWith('<system-reminder>') && !text.startsWith('Time sampled')) {
                userMsgs.push(text)
              }
            } else if (ev?.type === 'assistant/message' || ev?.type === 'turn/end') {
              assistantTurns += 1
            }
          }
          // 第 1 条 user 消息是系统自动注入的 handoffPrompt，后续才是主人追问
          const followups = userMsgs.slice(1)
          const earlyRework = followups.slice(0, 2).some((t) => REWORK_PATTERNS.some((re) => re.test(t)))
          detail.followupCount = followups.length
          detail.assistantTurns = assistantTurns
          detail.earlyRework = earlyRework

          const linkedMatter = h.matterId ? store.getMatter(h.matterId) : null
          const matterResolved = linkedMatter?.lifecycleStatus === 'resolved'
          if (earlyRework) {
            nextStatus = 'reworked'
          } else if (matterResolved || (assistantTurns > 0 && (followups.length > 0 || h.openedAt))) {
            nextStatus = 'completed'
          } else if (ageMs >= 36 * 60 * 60 * 1000 && !h.openedAt && followups.length === 0) {
            nextStatus = 'abandoned'
          } else if (assistantTurns > 0) {
            nextStatus = 'active'
          }
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 评估 handoff 会话 ${h.sessionId} 结局跳过: ${err?.message ?? err}`)
        }
      }

      const updated = nextStatus !== h.status
        ? store.updateRsiHandoff(h.handoffId, { status: nextStatus, evaluation: detail, evaluatedAt: iso(nowMs) })
        : h
      evaluated.push(updated ?? h)

      // 同步更新关联的 rsi_work_units 有效性
      if (nextStatus === 'completed' || nextStatus === 'reworked' || nextStatus === 'abandoned') {
        const linkedUnits = store.listRsiWorkUnits({ handoffId: h.handoffId, limit: 20 })
        const effective = nextStatus === 'completed'
        const outcome = nextStatus === 'completed' ? 'completed' : nextStatus
        for (const u of linkedUnits) {
          store.updateRsiWorkUnit(u.unitId, { outcome, effective })
        }
      }
    }
    return evaluated
  }

  /**
   * 只读扫描所有专属小助理会话在过去窗口内的新增消息（绝不写入业务 L2 mem_*）。
   */
  async function readAssistantChatDelta(windowStart, windowEnd) {
    const q = service('sessionQuery')
    const listed = store.listAssistantSessions?.() ?? []
    const sessionIds = [...new Set([
      ...(store.binding?.()?.sessionId ? [String(store.binding().sessionId)] : []),
      ...listed.map((item) => String(item?.sessionId ?? '').trim()).filter(Boolean),
    ])]
    if (!sessionIds.length || !q || typeof q.readSession !== 'function') {
      return { snippets: [], heuristicFrictionCount: 0 }
    }
    const startMs = Date.parse(windowStart)
    const endMs = Date.parse(windowEnd)
    const snippets = []
    let heuristicFrictionCount = 0
    let totalChars = 0
    for (const sid of sessionIds) {
      if (totalChars >= 5500) break
      try {
        const snap = await q.readSession(sid)
        const events = Array.isArray(snap?.events) ? snap.events : []
        for (const ev of events) {
          const ts = Number(ev?.time)
          if (Number.isFinite(ts) && (ts < startMs || ts > endMs)) continue
          if (ev?.type !== 'user/message' && ev?.type !== 'assistant/message') continue
          const text = extractTextFromSessionEvent(ev)
          if (!text || text.startsWith('<system-reminder>') || text.startsWith('Time sampled')) continue
          const role = ev.type === 'user/message' ? 'user' : 'assistant'
          const clipped = text.slice(0, 420)
          const isFriction = role === 'user' && CHAT_FRICTION_PATTERNS.some((re) => re.test(clipped))
          if (isFriction) heuristicFrictionCount += 1
          if (totalChars + clipped.length <= 5500) {
            snippets.push({
              refId: sessionIds.length > 1
                ? `chat:${sid.slice(0, 8)}:seq:${ev.seq ?? snippets.length}`
                : `chat:seq:${ev.seq ?? snippets.length}`,
              role,
              text: clipped,
              likelyFriction: isFriction,
            })
            totalChars += clipped.length
          }
        }
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 只读扫描小助理专属会话(${sid})元反馈跳过: ${err?.message ?? err}`)
      }
    }
    return { snippets, heuristicFrictionCount }
  }

  /**
   * 计算给定时间窗口的北极星指标与 7 日基线（0 LLM）。
   */
  function computeWindowSnapshot(windowStart, windowEnd, { chatFrictionCount = 0 } = {}) {
    const units = store.listRsiWorkUnits({ since: windowStart, until: windowEnd, limit: 500 })
    const interactions = store.listInteractions({ since: windowStart, until: windowEnd, limit: 1000 })
    const proposals = store.listProposals({ limit: 200 }).filter((p) => p.createdAt >= windowStart && p.createdAt < windowEnd)
    const handoffs = store.listRsiHandoffs({ since: windowStart, until: windowEnd, kind: 'business', limit: 200 })
    const metrics = computeNorthStarMetrics({
      units,
      interactions,
      proposals,
      handoffs,
      chatFrictionCount,
    })
    return { units, interactions, proposals, handoffs, metrics }
  }

  function metrics7d(nowMs = now()) {
    const endIso = iso(nowMs)
    const startIso = new Date(nowMs - 7 * DAY_MS).toISOString()
    return computeWindowSnapshot(startIso, endIso).metrics
  }

  function buildAttributionPrompt({
    reviewDay,
    windowStart,
    windowEnd,
    daySnap,
    baseline7d,
    chatDelta,
    rejectedMemory,
    usageSummary,
  }) {
    const allowedRefIds = new Set()
    const lines = [
      `# 复盘周期：${reviewDay}（${windowStart} ~ ${windowEnd}）`,
      '',
      '## 1. 今日北极星指标 vs 近 7 日基线',
      JSON.stringify({ today: daySnap.metrics, baseline7d }, null, 2),
      '',
    ]

    lines.push('## 2. 昨日漏接任务（delegable 但你绕开小助理手动发起）')
    if (!daySnap.metrics.missedDelegations.length) {
      lines.push('（无漏接任务）')
    } else {
      for (const m of daySnap.metrics.missedDelegations.slice(0, 15)) {
        allowedRefIds.add(m.unitId)
        if (m.matterId) allowedRefIds.add(m.matterId)
        lines.push(`- [${m.unitId}] matter=${m.matterId || '-'} | 来源=${m.sourceTitle || m.cwd || '-'} | ${m.summary}`)
      }
    }

    lines.push('', '## 3. 过去 24h 工作台操作与纠偏遥测')
    const frictionInteractions = daySnap.interactions.filter((i) => i.kind !== 'briefing_impression').slice(0, 40)
    if (!frictionInteractions.length) {
      lines.push('（无操作或纠偏记录）')
    } else {
      for (const i of frictionInteractions) {
        allowedRefIds.add(i.id)
        if (i.targetId) allowedRefIds.add(i.targetId)
        lines.push(`- [${i.id}] kind=${i.kind} target=${i.targetType}:${i.targetId || '-'} detail=${JSON.stringify(i.payload?.diff || i.payload?.action || i.payload?.reason || i.payload?.title || '').slice(0, 140)}`)
      }
    }

    lines.push('', '## 4. 过去 24h 小助理回执与 Handoff 结局')
    for (const p of daySnap.proposals.slice(0, 15)) {
      allowedRefIds.add(p.proposalId)
      lines.push(`- [${p.proposalId}] apply_changes status=${p.status} title=${p.title}`)
    }
    for (const h of daySnap.handoffs.slice(0, 15)) {
      allowedRefIds.add(h.handoffId)
      if (h.matterId) allowedRefIds.add(h.matterId)
      lines.push(`- [${h.handoffId}] handoff status=${h.status} ws=${h.workspacePath} title=${h.title} eval=${JSON.stringify(h.evaluation || {})}`)
    }
    if (!daySnap.proposals.length && !daySnap.handoffs.length) lines.push('（无回执与 Handoff 记录）')

    lines.push('', '## 5. 过去 24h 专属小助理对话片段（只读元反馈）')
    if (!chatDelta.snippets.length) {
      lines.push('（过去 24h 专属小助理无新增对话）')
    } else {
      for (const s of chatDelta.snippets) {
        allowedRefIds.add(s.refId)
        lines.push(`- [${s.refId}] (${s.role}${s.likelyFriction ? ', 疑似纠偏' : ''}): ${s.text.replace(/\n+/g, ' ')}`)
      }
    }

    lines.push('', '## 6. 当前已生效的 RSI 软策略规则')
    const activeDirectives = store.getMeta('rsi_agent_directives', [])
    if (!activeDirectives.length) lines.push('（暂无）')
    else for (const d of activeDirectives.slice(0, 15)) lines.push(`- ${d.title}: ${d.text}`)

    lines.push('', '## 7. 已拒绝强化方向（严禁重复推荐）')
    if (!rejectedMemory.length) lines.push('（暂无）')
    else for (const r of rejectedMemory.slice(0, 20)) lines.push(`- [${r.category}] ${r.patternSummary}（拒绝原因：${r.reason}）`)

    lines.push('', '## 8. 过去 24h 模型成本摘要', JSON.stringify(usageSummary ?? {}))
    return { prompt: lines.join('\n'), allowedRefIds }
  }

  function sanitizeRsiProposals(rawProposals, allowedRefIds) {
    const list = Array.isArray(rawProposals) ? rawProposals : []
    const valid = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const title = String(item.title ?? '').trim()
      const rootCause = String(item.rootCause ?? '').trim()
      const summary = String(item.designPlan?.summary ?? '').trim()
      if (!title || !rootCause || !summary) continue
      const rawEv = Array.isArray(item.evidence) ? item.evidence : []
      // 硬护栏 #4：仅保留引用了本窗口真实存在 refId 的证据；无真实证据的空泛提案直接丢弃
      const verifiedEv = rawEv
        .filter((e) => e && typeof e.refId === 'string' && allowedRefIds.has(e.refId.trim()))
        .map((e) => ({
          kind: String(e.kind || 'interaction'),
          refId: e.refId.trim(),
          excerpt: String(e.excerpt || '').trim().slice(0, 180),
        }))
      if (!verifiedEv.length) continue
      const tier = ['A', 'B', 'C'].includes(String(item.tier || '').toUpperCase())
        ? String(item.tier).toUpperCase()
        : 'C'
      valid.push({
        tier,
        category: String(item.category || (tier === 'A' ? 'persona_rules' : (tier === 'B' ? 'autonomy_ratchet' : 'product_code'))).trim(),
        title: title.slice(0, 120),
        targetMetrics: (Array.isArray(item.targetMetrics) ? item.targetMetrics : ['NSM-1'])
          .map((m) => String(m).trim())
          .filter((m) => ['NSM-1', 'G1', 'G2', 'G3'].includes(m))
          .slice(0, 4),
        evidence: verifiedEv.slice(0, 6),
        rootCause: rootCause.slice(0, 600),
        designPlan: {
          summary: summary.slice(0, 800),
          ...(item.designPlan?.aClassPatch ? { aClassPatch: item.designPlan.aClassPatch } : {}),
          ...(item.designPlan?.bClassPolicy ? { bClassPolicy: item.designPlan.bClassPolicy } : {}),
          ...(item.designPlan?.cClassDocOutline ? { cClassDocOutline: item.designPlan.cClassDocOutline } : {}),
        },
        verificationCriteria: String(item.verificationCriteria || '').trim().slice(0, 400),
        rollbackPlan: String(item.rollbackPlan || '').trim().slice(0, 400),
      })
      if (valid.length >= 5) break
    }
    return valid
  }

  /**
   * 执行一次每日 RSI 复盘（含 0 空转门控、单次满血归因与证据白名单校验）。
   */
  async function runDailyReview({ force = false, pool = 'background', triggerKind = 'rsi_daily', nowMs = now() } = {}) {
    if (running) return running
    running = (async () => {
      const tz = systemTimeZone()
      const { dayKey: reviewDay } = getLocalTimeParts(nowMs, tz)
      const existing = store.getRsiReviewByDay(reviewDay)
      if (!force && existing && (existing.status === 'ready' || existing.status === 'skipped_quiet')) {
        return { skipped: true, reason: 'already_reviewed_today', review: enrichReview(existing) }
      }

      const prevReviews = store.listRsiReviews(5).filter((r) => r.reviewDay < reviewDay && r.windowEnd)
      const windowEnd = iso(nowMs)
      const prevEndMs = prevReviews[0]?.windowEnd ? Date.parse(prevReviews[0].windowEnd) : NaN
      const defaultStartMs = nowMs - DAY_MS
      const windowStartMs = Number.isFinite(prevEndMs) && prevEndMs < nowMs
        ? Math.max(nowMs - 2 * DAY_MS, Math.min(prevEndMs, defaultStartMs))
        : defaultStartMs
      const windowStart = new Date(windowStartMs).toISOString()

      // 1) 先结算近期 Handoff 结局 + 只读扫描小助理专属对话增量
      await evaluateRecentHandoffs(nowMs)
      const chatDelta = await readAssistantChatDelta(windowStart, windowEnd)
      const daySnap = computeWindowSnapshot(windowStart, windowEnd, { chatFrictionCount: chatDelta.heuristicFrictionCount })
      const baseline7d = metrics7d(nowMs)

      // 2) 0 空转静默门控：过去 24h 无任何新任务/操作/提案/对话 → 0 LLM 调用直接跳过
      const hasActivity = daySnap.units.length > 0
        || daySnap.interactions.length > 0
        || daySnap.proposals.length > 0
        || daySnap.handoffs.length > 0
        || chatDelta.snippets.length > 0
      if (!hasActivity && !force) {
        const saved = store.saveRsiReview({
          reviewDay,
          windowStart,
          windowEnd,
          status: 'skipped_quiet',
          metrics: { today: daySnap.metrics, baseline7d },
          missedDelegations: [],
          summary: '过去 24 小时无新增工作台行为与对话摩擦，已静默跳过复盘。',
        })
        logger?.info?.(`dsh-assistant: 每日 RSI 复盘 (${reviewDay}) 无行为变化，已静默跳过（0 LLM）`)
        return { skipped: true, reason: 'quiet_day', review: enrichReview(saved) }
      }

      const settings = store.settings()
      const rejectedMemory = store.listRsiRejectedMemory(40)
      const usageSummary = typeof store.summarizeUsageLedger === 'function'
        ? store.summarizeUsageLedger(reviewDay)
        : {}

      let summary = ''
      let validProposals = []
      let finalMetrics = daySnap.metrics
      let attributionError = null

      const formatAttributionError = (err) => {
        const code = String(err?.code ?? 'llm_failed')
        const rawMsg = String(err?.message ?? '调用失败').trim()
        const provider = err?.detail?.provider ?? settings?.provider ?? ''
        const transport = err?.detail?.transport ?? ''
        if (code === 'bridge_stateless_unsupported') {
          return `远程代理通道（${provider || 'bridge'}）不支持无状态短路调用，请确认持久化分析会话通道已启用`
        }
        if (code === 'analysis_session_unavailable') {
          return `持久化分析会话服务未就绪（${rawMsg}）`
        }
        if (code === 'empty_model_output') {
          return `模型返回空输出（provider=${provider || 'unknown'}${transport ? `, transport=${transport}` : ''}）`
        }
        if (code === 'llm_timeout') {
          return `模型响应超时（${rawMsg}）`
        }
        if (code === 'analysis_session_blocked') {
          return `后台分析会话被外部审批/输入阻塞（${rawMsg}）`
        }
        if (code === 'external_hook_blocked') {
          return `后台分析被外部前置钩子/风控拦截（${rawMsg}）`
        }
        if (code === 'analysis_context_truncated') {
          return `固定分析会话因历史上下文截断未能送达原文（${rawMsg}）`
        }
        if (code === 'circuit_breaker_open') {
          return rawMsg
        }
        return code && !rawMsg.includes(code) && code !== 'invalid_json'
          ? `[${code}] ${rawMsg}`
          : rawMsg
      }

      const canCallLlm = Boolean(telemetry && typeof telemetry.callRole === 'function' && settings?.provider && settings?.model)
      if (canCallLlm) {
        const { prompt, allowedRefIds } = buildAttributionPrompt({
          reviewDay,
          windowStart,
          windowEnd,
          daySnap,
          baseline7d,
          chatDelta,
          rejectedMemory,
          usageSummary,
        })
        if (allowedRefIds.size > 0 || force) {
          try {
            const call = await telemetry.callRole({
              role: 'rsi_review',
              pool,
              triggerKind,
              system: RSI_DAILY_SYSTEM_PROMPT,
              prompt,
              settings,
            })
            const parsed = parseModelJson(call.text)
            summary = String(parsed?.summary ?? '').trim().slice(0, 600)
            const refinedFriction = Number.isFinite(Number(parsed?.chatFrictionCount))
              ? Math.max(chatDelta.heuristicFrictionCount, Number(parsed.chatFrictionCount))
              : chatDelta.heuristicFrictionCount
            if (refinedFriction !== chatDelta.heuristicFrictionCount) {
              finalMetrics = computeWindowSnapshot(windowStart, windowEnd, { chatFrictionCount: refinedFriction }).metrics
            }
            validProposals = sanitizeRsiProposals(parsed?.proposals, allowedRefIds)
            call.markUsefulDelta(validProposals.length > 0 ? validProposals.length : (summary ? 1 : 0))
          } catch (err) {
            const reasonText = formatAttributionError(err)
            attributionError = {
              code: String(err?.code ?? 'llm_failed'),
              message: reasonText,
              provider: err?.detail?.provider ?? settings?.provider ?? null,
              transport: err?.detail?.transport ?? null,
              at: iso(),
            }
            logger?.warn?.(`dsh-assistant: 每日 RSI 归因调用失败，降级为纯指标复盘 (${attributionError.code}): ${reasonText}`)
            summary = `指标统计已完成（模型归因暂不可用：${reasonText}）。`
          }
        }
      } else {
        summary = '已完成过去 24 小时北极星指标与漏接任务统计（配置后台模型后可生成完整强化设计提案）。'
      }

      if (!summary) {
        const c = finalMetrics.counts
        summary = c.missedDelegations > 0
          ? `过去 24 小时共识别 ${c.totalDelegable} 个可委派任务，其中 ${c.effectiveAssistant} 个经小助理有效推进，另有 ${c.missedDelegations} 个漏接任务可进一步复盘优化。`
          : `过去 24 小时小助理运行平稳，有效代理 ${c.effectiveAssistant} 项任务，记录摩擦 ${c.totalFriction} 次。`
      }

      const review = store.saveRsiReview({
        reviewDay,
        windowStart,
        windowEnd,
        status: 'ready',
        metrics: { today: finalMetrics, baseline7d, ...(attributionError ? { attributionError } : {}) },
        missedDelegations: finalMetrics.missedDelegations,
        summary,
        // 手动强刷时保留已展示标记，自动每日首次保持 null 以触发首开弹出
        ...(existing ? {} : { presentedAt: null, dismissedAt: null }),
      })
      store.deleteRsiProposalsForReview(review.reviewId)
      for (const prop of validProposals) {
        store.saveRsiProposal({ ...prop, reviewId: review.reviewId, status: 'pending' })
      }
      const enriched = enrichReview(review)
      logger?.info?.(`dsh-assistant: 每日 RSI 复盘 (${reviewDay}) 已就绪，产出 ${enriched.proposals.length} 条强化提案`)
      onReviewReady(enriched)
      return { skipped: false, review: enriched }
    })().finally(() => {
      running = null
    })
    return running
  }

  function enrichReview(review) {
    if (!review) return null
    const proposals = store.listRsiProposals({ reviewId: review.reviewId, limit: 20 })
    return { ...review, proposals }
  }

  function latestState(nowMs = now()) {
    const tz = systemTimeZone()
    const { dayKey: todayKey } = getLocalTimeParts(nowMs, tz)
    const todayReview = enrichReview(store.getRsiReviewByDay(todayKey))
    const latest = todayReview ?? enrichReview(store.latestRsiReview())
    const shouldPopup = Boolean(
      todayReview
      && todayReview.status === 'ready'
      && !todayReview.presentedAt
      && !todayReview.dismissedAt
      && (todayReview.proposals.length > 0 || (todayReview.missedDelegations?.length ?? 0) > 0),
    )
    return {
      todayKey,
      running: Boolean(running),
      latest,
      pendingPopup: shouldPopup ? todayReview : null,
      metrics7d: metrics7d(nowMs),
      recentReviews: store.listRsiReviews(7).map((r) => ({
        reviewId: r.reviewId,
        reviewDay: r.reviewDay,
        status: r.status,
        summary: r.summary,
        metrics: r.metrics?.today ?? r.metrics,
        proposalCount: store.listRsiProposals({ reviewId: r.reviewId, limit: 20 }).length,
      })),
    }
  }

  function ackReview(reviewId, action = 'presented') {
    const rev = store.getRsiReview(reviewId)
    if (!rev) throw Object.assign(new Error('复盘记录不存在'), { code: 'RSI_REVIEW_NOT_FOUND', status: 404 })
    const at = iso()
    const updated = action === 'dismissed'
      ? store.updateRsiReview(reviewId, { presentedAt: rev.presentedAt ?? at, dismissedAt: at })
      : store.updateRsiReview(reviewId, { presentedAt: rev.presentedAt ?? at })
    return { review: enrichReview(updated) }
  }

  /**
   * 批准单条 RSI 提案：A 类热生效 + 快照；B 类试运行 + 快照；C 类落盘设计文档 + 新开独立研讨会话（绝不直接改代码）。
   */
  async function approveProposal(proposalId) {
    const prop = store.getRsiProposal(proposalId)
    if (!prop) throw Object.assign(new Error('RSI 提案不存在'), { code: 'RSI_PROPOSAL_NOT_FOUND', status: 404 })
    if (['approved', 'trial', 'doc_created'].includes(prop.status)) {
      return { proposal: prop, alreadyApproved: true }
    }
    const review = store.getRsiReview(prop.reviewId)
    const beforeMetrics = metrics7d()
    const [gitSha, agentsMdHash] = await Promise.all([currentGitSha(), currentAgentsMdHash()])
    const rulesHash = currentRulesHash()

    if (prop.tier === 'A') {
      const patch = prop.designPlan?.aClassPatch ?? {}
      const directiveTitle = String(patch.directiveTitle || prop.title).trim().slice(0, 80)
      const directiveText = String(patch.directiveText || prop.designPlan?.summary || prop.title).trim().slice(0, 400)
      const prevDirectives = store.getMeta('rsi_agent_directives', [])
      const entryId = `rsi_dir:${prop.proposalId}`
      const nextDirectives = [
        ...prevDirectives.filter((d) => d.id !== entryId),
        { id: entryId, proposalId: prop.proposalId, title: directiveTitle, text: directiveText, createdAt: iso() },
      ]
      store.setMeta('rsi_agent_directives', nextDirectives)

      let createdClaimId = null
      if (userInput && typeof userInput.submitMaterial === 'function') {
        try {
          const matRes = userInput.submitMaterial({
            operationId: `rsi:approve:${prop.proposalId}`,
            kind: 'directive',
            title: directiveTitle,
            body: directiveText,
          })
          createdClaimId = matRes?.claimId ?? matRes?.id ?? null
        } catch (err) {
          logger?.warn?.(`dsh-assistant: 写入 A 类长期规则 claim 降级（已写入 AGENTS.md 规则表）: ${err?.message ?? err}`)
        }
      }
      await syncAssistantInstructions()

      const snap = store.saveRsiSystemSnapshot({
        gitSha,
        rulesHash,
        agentsMdHash,
        autonomyPolicy: store.getMeta('rsi_autonomy_policies', []),
        linkedProposalId: prop.proposalId,
        rollbackPayload: { tier: 'A', directiveEntryId: entryId, prevDirectives, createdClaimId },
        metricsBefore: beforeMetrics,
      })
      const updated = store.updateRsiProposal(prop.proposalId, {
        status: 'approved',
        appliedSnapshotId: snap.snapshotId,
        decidedAt: iso(),
      })
      logger?.info?.(`dsh-assistant: 已批准生效 A 类 RSI 提案 ${prop.proposalId}（快照 ${snap.snapshotId}）`)
      return { proposal: updated, snapshot: snap }
    }

    if (prop.tier === 'B') {
      const policy = prop.designPlan?.bClassPolicy ?? {}
      const policyKey = String(policy.policyKey || `policy_${prop.proposalId}`).trim().slice(0, 80)
      const prevPolicies = store.getMeta('rsi_autonomy_policies', [])
      const nextPolicies = [
        ...prevPolicies.filter((p) => p.policyKey !== policyKey),
        {
          policyKey,
          proposalId: prop.proposalId,
          description: String(policy.description || prop.designPlan?.summary || prop.title).slice(0, 300),
          trippingCondition: String(policy.trippingCondition || '7 日内同类动作发生撤销即熔断退回 Co-pilot').slice(0, 200),
          mode: 'trial',
          startedAt: iso(),
          trialEndsAt: new Date(now() + 7 * DAY_MS).toISOString(),
        },
      ]
      store.setMeta('rsi_autonomy_policies', nextPolicies)
      const snap = store.saveRsiSystemSnapshot({
        gitSha,
        rulesHash,
        agentsMdHash,
        autonomyPolicy: nextPolicies,
        linkedProposalId: prop.proposalId,
        rollbackPayload: { tier: 'B', policyKey, prevPolicies },
        metricsBefore: beforeMetrics,
      })
      const updated = store.updateRsiProposal(prop.proposalId, {
        status: 'trial',
        appliedSnapshotId: snap.snapshotId,
        decidedAt: iso(),
      })
      logger?.info?.(`dsh-assistant: 已开启 B 类 RSI 策略试运行 ${prop.proposalId}`)
      return { proposal: updated, snapshot: snap }
    }

    // C 类：严禁直接修改代码！先落盘 docs/rsi-proposals/YYYY-MM-DD-<slug>.md，再于 dsh-assistant 仓库新开研讨会话
    const dayPrefix = review?.reviewDay || getLocalTimeParts(now()).dayKey
    const slug = slugifyTitle(prop.title)
    const relPath = `docs/rsi-proposals/${dayPrefix}-${slug}.md`
    const absPath = join(repoRoot, relPath)
    await mkdir(join(repoRoot, 'docs', 'rsi-proposals'), { recursive: true })
    const docBody = buildCClassProposalMarkdown({
      proposal: prop,
      review,
      metrics: review?.metrics?.today ?? beforeMetrics,
    })
    await writeFile(absPath, docBody, 'utf8')

    let discussionSessionId = null
    const ctrl = service('sessionController')
    if (ctrl && typeof ctrl.create === 'function') {
      const created = await ctrl.create({ cwd: repoRoot })
      discussionSessionId = created?.sessionId ?? null
      if (discussionSessionId) {
        const wsRegistry = service('workspaceRegistry')
        if (wsRegistry && typeof wsRegistry.resolveByPath === 'function') {
          try {
            const ws = await wsRegistry.resolveByPath(repoRoot)
            if (ws && typeof ws.attachSession === 'function') await ws.attachSession(discussionSessionId)
          } catch (err) {
            logger?.debug?.(`dsh-assistant: 将 RSI 研讨会话挂入工作区跳过: ${err?.message ?? err}`)
          }
        }
        const sessionTitle = `RSI 设计研讨：${prop.title}`.slice(0, 80)
        try {
          await ctrl.rename?.({ sessionId: discussionSessionId, title: sessionTitle })
        } catch (err) {
          logger?.debug?.(`dsh-assistant: 重命名 RSI 研讨会话失败: ${err?.message ?? err}`)
        }
        if (typeof ctrl.prompt === 'function') {
          const discussionPrompt = [
            `【小助理 RSI 自我强化设计研讨】${prop.title}`,
            '',
            `我已根据小助理每日行为复盘，把强化设计草案落盘到了：\`${relPath}\`（绝对路径：\`${absPath}\`）。`,
            '',
            '## 硬性纪律（必须遵守）',
            '- **先读完这份设计草案，结合当前仓库代码给出你的审视、取舍建议与待确认问题，和我逐条讨论对齐。**',
            '- **在我明确拍板说“开始实现”之前，严禁直接修改任何业务代码！**',
          ].join('\n')
          try {
            await ctrl.prompt({
              sessionId: discussionSessionId,
              requestId: `rsi-discuss:${prop.proposalId}`,
              mode: 'queue',
              content: [{ type: 'text', text: discussionPrompt }],
              clientTimeZone: systemTimeZone(),
            }, new AbortController().signal)
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 发送 RSI 研讨会话首条指令失败: ${err?.message ?? err}`)
          }
        }
        store.saveRsiHandoff({
          handoffId: `rsi_discuss:${prop.proposalId}`,
          sessionId: discussionSessionId,
          matterId: null,
          workspacePath: repoRoot,
          title: sessionTitle,
          objective: `围绕 ${relPath} 研讨 C 类 RSI 强化设计`,
          kind: 'rsi_design_discussion',
          status: 'dispatched',
        })
      }
    }

    const updated = store.updateRsiProposal(prop.proposalId, {
      status: 'doc_created',
      artifactPath: absPath,
      discussionSessionId,
      decidedAt: iso(),
    })
    logger?.info?.(`dsh-assistant: 已生成 C 类 RSI 设计文档 ${relPath}${discussionSessionId ? ` 并新开研讨会话 ${discussionSessionId}` : ''}`)
    return { proposal: updated, artifactPath: absPath, relativePath: relPath, discussionSessionId }
  }

  async function rejectProposal(proposalId, { reason = '' } = {}) {
    const prop = store.getRsiProposal(proposalId)
    if (!prop) throw Object.assign(new Error('RSI 提案不存在'), { code: 'RSI_PROPOSAL_NOT_FOUND', status: 404 })
    const cleanReason = String(reason ?? '').trim() || '当前不需要此方向调整'
    const updated = store.updateRsiProposal(prop.proposalId, {
      status: 'rejected',
      rejectReason: cleanReason,
      decidedAt: iso(),
    })
    const expiresAt = new Date(now() + DEFAULT_REJECT_TTL_DAYS * DAY_MS).toISOString()
    const rejected = store.saveRsiRejectedMemory({
      category: prop.category,
      patternSummary: `${prop.title}：${prop.designPlan?.summary || prop.rootCause}`.slice(0, 260),
      reason: cleanReason,
      sourceProposalId: prop.proposalId,
      expiresAt,
    })
    logger?.info?.(`dsh-assistant: 已拒绝 RSI 提案 ${prop.proposalId} 并记入排除记忆`)
    return { proposal: updated, rejected }
  }

  async function revertProposal(proposalId) {
    const prop = store.getRsiProposal(proposalId)
    if (!prop) throw Object.assign(new Error('RSI 提案不存在'), { code: 'RSI_PROPOSAL_NOT_FOUND', status: 404 })
    if (!prop.appliedSnapshotId) {
      throw Object.assign(new Error('该提案没有可回滚的系统快照'), { code: 'RSI_SNAPSHOT_MISSING', status: 409 })
    }
    const snap = store.getRsiSystemSnapshot(prop.appliedSnapshotId)
    if (!snap) {
      throw Object.assign(new Error('对应系统快照不存在'), { code: 'RSI_SNAPSHOT_MISSING', status: 404 })
    }
    const payload = snap.rollbackPayload ?? {}
    if (payload.tier === 'A') {
      const curDirectives = store.getMeta('rsi_agent_directives', [])
      const restored = curDirectives.filter((d) => d.id !== payload.directiveEntryId)
      store.setMeta('rsi_agent_directives', restored)
      if (payload.createdClaimId && userInput && typeof userInput.submitClaimVerdict === 'function') {
        try {
          userInput.submitClaimVerdict({
            operationId: `rsi:revert:${prop.proposalId}`,
            claimId: payload.createdClaimId,
            verdict: 'negate',
            note: `回滚 RSI 提案 ${prop.title}`,
          })
        } catch (err) {
          logger?.warn?.(`dsh-assistant: 回滚 A 类规则 claim 跳过: ${err?.message ?? err}`)
        }
      }
      await syncAssistantInstructions()
    } else if (payload.tier === 'B') {
      const curPolicies = store.getMeta('rsi_autonomy_policies', [])
      store.setMeta('rsi_autonomy_policies', curPolicies.filter((p) => p.policyKey !== payload.policyKey))
    }

    store.updateRsiSystemSnapshot(snap.snapshotId, { evaluationStatus: 'rolled_back', evaluatedAt: iso() })
    const updated = store.updateRsiProposal(prop.proposalId, { status: 'reverted', decidedAt: iso() })
    logger?.info?.(`dsh-assistant: 已回滚 RSI 提案 ${prop.proposalId}（快照 ${snap.snapshotId}）`)
    return { proposal: updated, snapshot: store.getRsiSystemSnapshot(snap.snapshotId) }
  }

  /**
   * 定时检查：本地时间到达目标窗口（默认 08:30，早于 09:00）且今日尚未复盘时自动执行（天然兼容休眠唤醒补跑）。
   */
  async function checkDailySchedule(nowMs = now()) {
    if (stopped || running) return { ran: false, reason: stopped ? 'stopped' : 'busy' }
    const tz = systemTimeZone()
    if (!isPastDailyScheduleTarget(nowMs, { timeZone: tz, targetHour, targetMinute })) {
      return { ran: false, reason: 'before_schedule_window' }
    }
    const { dayKey } = getLocalTimeParts(nowMs, tz)
    const existing = store.getRsiReviewByDay(dayKey)
    if (existing && ['ready', 'skipped_quiet'].includes(existing.status)) {
      return { ran: false, reason: 'already_done_today' }
    }
    const res = await runDailyReview({ force: false, pool: 'background', triggerKind: 'rsi_daily', nowMs })
    return { ran: !res.skipped, ...res }
  }

  function start() {
    stopped = false
    if (initialTimer) clearTimeout(initialTimer)
    if (timer) clearInterval(timer)
    initialTimer = setTimeout(() => {
      initialTimer = null
      if (!stopped) void checkDailySchedule().catch((err) => logger?.warn?.(`dsh-assistant: 启动检查每日 RSI 复盘失败: ${err?.message ?? err}`))
    }, Math.max(0, initialDelayMs))
    initialTimer.unref?.()
    timer = setInterval(() => {
      if (!stopped) void checkDailySchedule().catch((err) => logger?.warn?.(`dsh-assistant: 定时检查每日 RSI 复盘失败: ${err?.message ?? err}`))
    }, Math.max(5000, checkIntervalMs))
    timer.unref?.()
  }

  async function stop() {
    stopped = true
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null }
    if (timer) { clearInterval(timer); timer = null }
    if (running) {
      try { await running } catch (err) { logger?.debug?.(`dsh-assistant: 等待 RSI 复盘收尾结束: ${err?.message ?? err}`) }
    }
  }

  return {
    start,
    stop,
    checkDailySchedule,
    runDailyReview,
    evaluateRecentHandoffs,
    latestState,
    listReviews: (limit = 14) => store.listRsiReviews(limit).map(enrichReview),
    ackReview,
    approveProposal,
    rejectProposal,
    revertProposal,
    metrics7d,
    status: () => ({
      running: Boolean(running),
      targetTime: `${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}`,
      latestDay: store.latestRsiReview()?.reviewDay ?? null,
    }),
  }
}
