/**
 * workbench-episode-digest —— Stage 1：L2 增量领域建模器（单轮大窗口 + 冻结前缀 + 原子批提交）。
 *
 * 围绕三层统一记忆建模并面向成本极致优化：
 *  1. 32KB 按事件边界切窗（planWindows），95%+ 的会议与会话工作块 1 次读完。
 *  2. 严格三段式前缀稳定 Prompt：[固定 DDD System] + [批次内冻结的 L2 紧凑快照 & 统一 excluded 清单] + [动态 Episode 窗口原文]。
 *     批次内不边跑边改快照，最大化 DeepSeek Provider Prefix Cache 命中率。
 *  3. 单次同时产出 Episode 纪要 + 精确 MatterOps（优先挂载已有 matter_id，严控新开）+ 版本化 Claims +
 *     会议人物/关系（彻底消灭独立 people 全源重扫；普通编码会话默认不抽人）。
 *  4. 事务外调用模型 + 事务外机械自检；仅当引文不逐字/格式/条件报错时最多定向修复 1 次；
 *     通过后在 BEGIN IMMEDIATE 事务内整批 applyPlan() 落库并记录 mem_batches。
 *  5. 角色思考强度：默认 low（或用户设置的 extractionEffort），输出上限 maxTokens=4096。
 */

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_WINDOW_BUDGET_BYTES,
  condenseSessionEvents,
  parseModelJson,
  planWindows,
  sha256Hex,
} from './workbench-memory-rules.js'

const PERMANENT_ERROR_CODES = new Set([
  'range_conflict',
  'source_corrupt',
  'episode_missing',
  'needs_configuration',
  'invalid_argument',
])

const NON_REPAIRABLE_CHANNEL_ERRORS = new Set([
  'bridge_stateless_unsupported',
  'empty_model_output',
  'analysis_session_unavailable',
  'analysis_session_blocked',
  'external_hook_blocked',
  'analysis_context_truncated',
])

const PAUSABLE_QUEUE_ERRORS = new Set([
  'llm_aborted',
  'budget_exhausted',
  'circuit_breaker_open',
  'bridge_stateless_unsupported',
  'analysis_session_unavailable',
])

const EPISODE_DIGEST_SYSTEM_PROMPT = `你是个人助理工作台的 L2 领域记忆建模器。职责：把一段已结算的经历（会议录音或工作会话）增量抽象进现有的领域模型（Domain/项目、Matter/活事情、Person/真实人物、Claim/断言承诺、Relation/关系），同时保持模型极度紧凑、克制与可核对。

# 核心领域建模纪律（必须严格遵守）
0. **汇报视角铁律（面向工作台主人本人，绝不用第三人称旁观）**：
   - 你产出的 \`episodeSummary\`、\`matter.summary\`、\`claim.value\` 都是**小助理整理后呈报给本人（即工作会话中的 \`user\`）阅读的**，不是写给第三方看的审计日志！
   - **严禁使用「用户」「该用户」「用户在…中提出」「用户以提问方式提出」「用户明确拍板」「待用户确认」等 AI 旁观者第三人称措辞**！
   - 请直接以客观事务视角简明陈述事情本身的进展、结论、风险或待拍板项（例：「已拍板默认开启灰度开关」「确认回调地址仍指向旧环境」）；确需指代本人时称**「你」**（绝不称「用户」），指代产品使用方时写「终端用户/使用方」，指代工作会话中的编程助手时写「编码助手/AI」。
1. **严格分清观测、工作线粒度、问题归属与状态（防拆太细与误标待办）**：
   - L1 原文里的一句话只是「观测（证据）」，绝不要把每个子脚本、每个小 PR、每次局部改造或每个调试步骤建成独立的 Matter！
   - **Matter 粒度 = 「跨多轮持续推进的完整工作线/核心目标」**（同一个项目/仓库通常只保留 **1–2 件**宏观 Matter，例如「Alpha 平台私有化部署初始化」「Beta 数据集构建」「DSH 工作台重构」）。同一工作线下的子功能、配置修改、脚手架修复、阶段验收全部写成挂在该 Matter 上的 **Claim**，绝不要新开平行 Matter！
   - **Domain 必须复用已有项目/领域**：同一仓库/产品绝不要换括号副标题重复建 Domain（例如已有 \`Alpha\` 或 \`Beta\` 时必须直接填已有 \`domainId\`）。
   - **identityAttrs 不能含状态/阶段/时间/批次字段**（只能写定义「这是哪一条工作线」的稳定主题键，例如 {"topic":"私有化部署初始化","project":"Alpha"}）。
   - **优先挂载到快照里已有的 matter_id**；只有出现真正独立、跨多天持续跟踪的新工作线才新开 Matter（单次经历尽量 0–1 个，严禁超过 4 个）。
   - **保持事件脉络完整连贯**：只要本窗对已有 Matter 有实质进展、新决定、风险发现、方向调整或阶段完成，务必在 \`matters\` 中引用已有 \`matterId\` 并附 1 条本窗逐字 \`evidence\`（同时更新 \`summary\` / \`lifecycleStatus\` 与关键 \`claims\`），让该事情的发展脉络时间线不错漏关键节点！
   - **严控 \`question\` / \`risk\`（绝不把向 AI 的普通提问写成待办/待确认）**：
     - 你在编码/工作会话中向 AI 提问或让 AI 调研（如「另外两种 app 类型也能支持吗？」）属于**委托 AI 排查/解答的过程**，不是你自己的待办事项！
     - \`claimKind: "question"\` **仅用于**真正卡住推进、需要你拍板定夺的方案分歧（如「方案 1 vs 方案 2 待抉择」）或等待外部合作方回复的未决阻塞；
     - **禁止**把以下内容抽成 \`question\`：① 刚发给 AI 且本窗尚未看到回复的半截提问（绝不写「以提问方式提出，尚未答复」）；② AI 在回复末尾顺口反问的客套确认（如「要不要顺便帮你改 X？」）；③ 本窗或前文已经得到答复/拍板的旧问题（若已有定论，直接写 \`decision\`/\`fact\` 并对已有旧 \`question\` 发 \`negate\` 或覆写）。
   - **自治闭环旧问题 & 过滤过程流水账**：
     - 如果快照中某件事的「关键槽位」里挂着未决 \`question:*\` 或 \`risk:*\`，而本段经历已经得出结论、拍板或解决，务必在 \`claims\` 中对同一 \`attribute\` 发一条 \`polarity: "negate"\`（以本段结论原文为 quote）将其自动闭环，并按需写入新的 \`decision\`/\`fact\`，绝不让过时问题越积越多！
     - 单轮本地测试/lint/构建条数快照（如“跑过 13/78 条用例”）、常规代码排查步骤**不要抽成独立 claim**，仅当出现重大里程碑交付、架构拍板或真实生产风险时才提炼进 \`claims\`。
   - **标注本段经历的里程碑级别（\`significance\`）**：
     - \`"milestone"\`：真正改变事情走向的关键节点（立项定调、关键方案拍板、重大风险/事故、阶段交付/上线验收、重要会议决策）；
     - \`"routine"\`：常规开发推进、细节调试、小修小补、普通问答。
   - **主动捕捉跨事情关联（relations）**：当本窗明确体现两条工作线或实体之间存在依赖（\`depends_on\`）、阻塞（\`blocks\`）、因果引发（\`causal_outcome\`）或归属（\`part_of\`）时，主动写入 \`relations\`（非结构关系必须附非空 \`condition\`，例如 \`{"instances":["私有化部署初始化"]}\` 或 \`{"scope":{"domainIds":["已有dom:..."]}}\`）。
   - **精准判断 \`lifecycleStatus\`（禁止无脑默认 active）**：
     - \`resolved\`：本段明确完成交付、全部测试通过并收尾、已合并/发布、问题已修完且无未决后续（即使完成汇报在 \`assistant_statement\` 中、且未再提出修改要求，也应判断本阶段已完结并标 \`resolved\`！）；
     - \`waiting\`：明确卡在等别人回复、待审核/待部署确认、待你拍板方案或等待外部依赖；
     - \`active\`：当前确实仍在持续推进，存在明确未完成步骤或未决阻塞。
   - 纯代码调试、语法排错、文档查询、工具操作、单句无回复的临时提问等过程性会话：只写 1–2 句 episodeSummary、\`episodeKind: "routine_chat"\`，**matters 与 claims 留空**，绝不污染活事情列表！
2. **严格遵守五级证据权威**：
   - 每条原文都标注了 \`authority\`：\`user_calibration > user_direct > meeting_participant > external_system > assistant_statement\`。
   - **\`assistant_statement\` 是编码/工作会话中 AI 助手的回复，不是本人承诺，也不是客观事实**！不要把 AI 的冗长计划、猜测或实现细节抽成高优先级任务或事实，除非同段里 \`user_direct\` 明确拍板或采用。
3. **严格逐字引文底线（会被代码逐字节校验）**：
   - 每条新增/修改的 domain、matter、person、claim、relation 都必须带 \`evidence: [{"eventId":"E1","quote":"...","polarity":"support|negate"}]\`。
   - **\`eventId\` 填原文方括号里的短编号（如 \`E1\`、\`E12\`）**，系统会自动映射回 L1 完整事件 ID。
   - **\`quote\` 必须是对应 \`E#\` 原文中的连续子串，一字不改（不改标点、不删空格、不跨条拼接）**！取 10–35 字最关键短语即可，紧凑精准，绝不整段抄写。
   - **克制输出规模**：单个窗口最多提炼 3–6 条最核心的 Claim，忽略流水账细节，保持 JSON 紧凑精炼。
   - 发现明确反例或推翻旧说法时，使用 \`polarity: "negate"\`。
   - 对已在「已排除清单（excluded）」里的被否/已取代说法，不要重复提出！
4. **人物与关系克制原则**：
   - 仅当本段允许抽人物（会议录音，或原文明确提及真实合作人/负责人）时才输出真实人类，不把虚构角色、产品、软件、代码符号、模型名当人。
   - \`same_as\` / \`not_same_as\` 只能由人工校准产生，模型严禁输出。
   - 非结构关系（如 \`depends_on\` / \`blocks\` / \`causal_outcome\`）必须附带非恒真的 \`condition\`（至少包含 \`scope\`、\`validFrom/validTo\`、\`instances\`、\`ranges\` 或 \`predicates\` 之一）。
5. **不写前言，只输出严格 JSON**。没有值得入 L2 的新信息时输出：
   \`{"nothingNew":true,"episodeKind":"routine_chat","episodeSummary":"一句话概述发生了什么"}\`

# 输出 JSON Schema（严格遵守字段名）
\`\`\`json
{
  "nothingNew": false,
  "episodeKind": "meeting | work_session | routine_chat",
  "significance": "milestone | routine",
  "episodeSummary": "2-4句面向本人汇报的精炼事实纪要（直述讨论要点、结论或进展，禁止写「用户提出/用户询问」）",
  "domains": [
    {"ref":"d1","domainId":"已有id或省略","name":"规范项目/领域名","definition":"一句话定义","aliases":[],"evidence":[{"eventId":"ev:...","quote":"逐字子串","polarity":"support"}]}
  ],
  "matters": [
    {"ref":"m1","matterId":"优先填已有mat:...或省略","domainRef":"已有domain_id或d1","identityAttrs":{"topic":"稳定主题标识"},"title":"简洁事情名","summary":"面向本人汇报的当前核心脉络1-2句","lifecycleStatus":"active|waiting|resolved","evidence":[{"eventId":"ev:...","quote":"逐字子串","polarity":"support"}]}
  ],
  "people": [
    {"ref":"p1","personId":"已有per:...或省略","label":"真实姓名或原文称呼","aliases":[],"evidence":[{"eventId":"ev:...","quote":"逐字子串","polarity":"support"}]}
  ],
  "claims": [
    {"subjectKind":"matter|person|domain|global","subjectRef":"已有id或m1/p1/d1","domainRef":"可选","attribute":"简洁属性名如 status/deadline/owner/decision/commitment:xxx/risk:xxx/question:xxx/role/org","claimKind":"fact|commitment|decision|risk|question|rule|background","value":"15-60字面向本人汇报的一句简洁中文陈述（直接说清事实/结论/风险/待拍板项；优先纯字符串，不套 statedBy/reportedBy/note 等元信息对象，不写「用户提出」）","scopeLevel":"subject|condition|domain|global","condition":null,"conditionText":null,"evidence":[{"eventId":"ev:...","quote":"逐字子串","polarity":"support"}]}
  ],
  "relations": [
    {"fromKind":"person|matter","fromRef":"id或ref","toKind":"matter|person|domain","toRef":"id或ref","relationKind":"participates|responsible_for|part_of|depends_on|blocks|causal_outcome","condition":null,"conditionText":null,"outcome":"可选结果说明","evidence":[{"eventId":"ev:...","quote":"逐字子串","polarity":"support"}]}
  ],
  "workUnits": [
    {"unitKey":"稳定短键如 proj:action","matterRef":"关联mat:...或m1（可选）","summary":"10-40字独立任务意图概述（仅记录实质新发起或推进的任务，纯寒暄/报错重试省略）","intentType":"new_task|continuation","delegability":"delegable|direct_exploration","outcome":"completed|in_progress|reworked|abandoned"}
  ]
}
\`\`\`
（\`workUnits\` 补充说明：\`delegable\` = 目标明确的修 Bug/改代码/查证/整理/状态跟进等适合先交小助理承接或打包派发的任务；\`direct_exploration\` = 开放式头脑风暴/理论研讨/实时会议旁听等天然适合本人亲自探索的对话；无实质任务时输出空数组 \`[]\`。）`

/** 构造批次内字节冻结的前缀段（最大化 Provider Prefix Cache）。 */
export function renderFrozenDirectoryPrefix(snapshot) {
  const lines = ['# 现有 L2 领域模型快照（批次内冻结参考：优先沿用已有 ID，不推翻历史）']
  if (!snapshot.domains.length && !snapshot.matters.length && !snapshot.people.length) {
    lines.push('（当前模型为空，请按需建立少量稳定的项目领域与活事情。）')
  } else {
    if (snapshot.domains.length) {
      lines.push('## 项目/领域 (domains)')
      for (const d of snapshot.domains) {
        lines.push(`- ${d.id} | ${d.name}${d.aliases?.length ? `（别名:${d.aliases.join('/')}）` : ''}：${d.definition || '-'}`)
      }
    }
    if (snapshot.matters.length) {
      lines.push('## 活跃事情 (matters)')
      for (const m of snapshot.matters) {
        const claimsText = m.claims?.length
          ? ' ｜关键槽位: ' + m.claims.map((c) => `${c.attr}=${typeof c.val === 'string' ? c.val.slice(0, 60) : JSON.stringify(c.val).slice(0, 60)}[${c.status}]`).join('；')
          : ''
        lines.push(`- ${m.id} | domain=${m.domainId ?? '-'} | [${m.status}] ${m.title}：${m.summary || '-'}${claimsText}`)
      }
    }
    if (snapshot.people.length) {
      lines.push('## 已有人物 (people)')
      for (const p of snapshot.people) {
        lines.push(`- ${p.id} | ${p.label}${p.aliases?.length ? `（别名:${p.aliases.join('/')}）` : ''} [${p.status}]`)
      }
    }
    if (snapshot.globalRules.length) {
      lines.push('## 有效全局规则与背景')
      for (const g of snapshot.globalRules) {
        lines.push(`- [${g.kind}] ${g.attr}: ${typeof g.val === 'string' ? g.val.slice(0, 160) : JSON.stringify(g.val).slice(0, 160)}`)
      }
    }
  }
  if (snapshot.excluded?.length) {
    lines.push('## 已被否定/取代/冲突的条目（不要重复提出同值）')
    for (const ex of snapshot.excluded) {
      lines.push(`- [${ex.status}] ${ex.subjectKind}:${ex.subjectId}.${ex.attribute} = ${typeof ex.value === 'string' ? ex.value.slice(0, 80) : JSON.stringify(ex.value).slice(0, 80)}`)
    }
  }
  return lines.join('\n')
}

function renderEpisodeWindow({ source, episode, events, windowIndex, windowTotal, extractPeople, isMeeting, isVoiceMemo = false }) {
  const aliasToEventId = new Map()
  const eventIdToAlias = new Map()
  const cwdBase = source?.metadata?.cwd ? String(source.metadata.cwd).replace(/\/+$/u, '').split('/').pop() : ''

  // 汇总音频/会议中的已识别发言人身份、与主人关系与权威差异
  const speakerNotes = []
  if (isMeeting || isVoiceMemo) {
    const seenSpeakers = new Map()
    for (const ev of events) {
      const isOwner = Boolean(ev.speakerIsOwner || ev.locator?.isOwner || ev.authority === 'user_direct')
      const name = isOwner ? '我' : (ev.role || '发言人')
      const rel = isOwner ? '主人本人' : (ev.speakerRelationToOwner || ev.locator?.relationToOwner || '')
      const key = `${name}|${ev.authority}|${rel}`
      if (!seenSpeakers.has(key)) {
        seenSpeakers.set(key, { name, authority: ev.authority, rel, isOwner })
      }
    }
    for (const info of seenSpeakers.values()) {
      if (info.isOwner) {
        speakerNotes.push(`${info.name}（主人本人，user_direct 最高权威，本人拍板与承诺可直接作确定事实）`)
      } else if (info.rel) {
        speakerNotes.push(`${info.name}（与我的关系：${info.rel}，meeting_participant）`)
      } else {
        speakerNotes.push(`${info.name}（${info.authority || 'meeting_participant'}）`)
      }
    }
  }

  const lines = [
    '',
    '# 本次待整理的经历原文',
    `来源: ${source?.title ?? episode.sourceId}（类型=${episode.episodeKind || source?.kind}${cwdBase ? `，所属项目目录=${cwdBase}` : ''}，时间=${episode.startedAt ?? episode.endedAt ?? '-'}）`,
    windowTotal > 1 ? `分段窗口: ${windowIndex + 1}/${windowTotal}（只就本窗下结论）` : '',
    (isMeeting || isVoiceMemo)
      ? `权威与说话人说明: ${isVoiceMemo ? '本段为本人语音备忘/口头交代（高权威）；' : ''}${speakerNotes.length ? speakerNotes.join('；') : '会议发言（meeting_participant）'}`
      : '权威说明: user=user_direct（本人原话，高权威），ai=assistant_statement（编码助手回复，低权威不可作客观事实或本人承诺）',
    extractPeople
      ? '人物抽取: 开启（仅抽取原文明确出现的真实人物与明确关系；虚拟角色/软件/产品不算人）'
      : '人物抽取: 关闭（people 请返回 []，专注识别是否有真实持续事情变化）',
    '',
  ].filter((x) => x !== null && x !== undefined && x !== '')

  events.forEach((ev, idx) => {
    const alias = `E${idx + 1}`
    aliasToEventId.set(alias, ev.eventId)
    eventIdToAlias.set(ev.eventId, alias)
    const body = ev.rendered ?? ev.content
    let tag
    if (isMeeting || isVoiceMemo) {
      const isOwner = Boolean(ev.speakerIsOwner || ev.locator?.isOwner || ev.authority === 'user_direct')
      const rel = ev.speakerRelationToOwner || ev.locator?.relationToOwner || ''
      if (isOwner) tag = `${alias}|我(本人·user_direct)`
      else if (ev.role && rel) tag = `${alias}|${ev.role}(${rel}·meeting_participant)`
      else if (ev.role) tag = `${alias}|${ev.role}`
      else tag = alias
    } else {
      tag = ev.authority === 'user_direct' ? `${alias}|user` : (ev.authority === 'assistant_statement' ? `${alias}|ai` : `${alias}|${ev.role ?? ev.authority}`)
    }
    lines.push(`[${tag}] ${body}`)
  })
  lines.push('')
  lines.push('请严格按 Schema 输出 JSON（evidence.eventId 填上面的短编号如 E1，quote 必须逐字取自该行正文；无实质事情变化输出 nothingNew:true）。')
  return { text: lines.join('\n'), aliasToEventId, eventIdToAlias }
}

function normalizeModelPlan(raw, { sourceScope, allowPeople, aliasToEventId }) {
  const arr = (v) => (Array.isArray(v) ? v : [])
  const resolveEventId = (rawId) => {
    const key = String(rawId ?? '').trim().replace(/^\[|\]$/g, '').split('|')[0].trim()
    return aliasToEventId?.get(key) ?? key
  }
  const normEv = (list) => arr(list)
    .filter((e) => e && (e.eventId || e.event_id) && typeof e.quote === 'string' && e.quote.length > 0)
    .map((e) => ({
      eventId: resolveEventId(e.eventId ?? e.event_id),
      quote: e.quote,
      polarity: e.polarity === 'negate' ? 'negate' : 'support',
    }))
  const normCondition = (cond) => {
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) return null
    const out = { ...cond }
    if (typeof out.scope === 'string') {
      const s = out.scope.trim()
      delete out.scope
      if (s) out.instances = [...new Set([...(Array.isArray(out.instances) ? out.instances : []), s])]
    }
    return Object.keys(out).length ? out : null
  }

  const plan = {
    domains: arr(raw?.domains).filter((d) => d && d.name).map((d) => ({
      ref: d.ref ? String(d.ref) : undefined,
      domainId: d.domainId ? String(d.domainId).trim() : undefined,
      name: String(d.name).trim(),
      definition: String(d.definition ?? '').trim(),
      aliases: arr(d.aliases).map((a) => String(a).trim()).filter(Boolean),
      evidence: normEv(d.evidence),
    })),
    matters: arr(raw?.matters).filter((m) => m && (m.matterId || m.title)).map((m) => ({
      ref: m.ref ? String(m.ref) : undefined,
      matterId: m.matterId ? String(m.matterId).trim() : undefined,
      domainRef: m.domainRef ?? m.domainId ?? undefined,
      identityAttrs: m.identityAttrs ?? m.identity_attrs ?? (m.title ? { topic: String(m.title).trim() } : undefined),
      title: String(m.title ?? '').trim(),
      summary: String(m.summary ?? '').trim(),
      lifecycleStatus: m.lifecycleStatus ? String(m.lifecycleStatus).trim() : 'active',
      evidence: normEv(m.evidence),
    })),
    people: allowPeople
      ? arr(raw?.people).filter((p) => p && p.label).map((p) => ({
          ref: p.ref ? String(p.ref) : undefined,
          personId: p.personId ? String(p.personId).trim() : undefined,
          sourceScope: sourceScope ?? '',
          label: String(p.label).trim(),
          aliases: arr(p.aliases).map((a) => String(a).trim()).filter(Boolean),
          evidence: normEv(p.evidence),
        }))
      : [],
    claims: arr(raw?.claims).filter((c) => c && c.attribute && c.value !== undefined).map((c) => ({
      subjectKind: String(c.subjectKind ?? 'matter').trim(),
      subjectRef: String(c.subjectRef ?? c.subjectId ?? '').trim(),
      domainRef: c.domainRef ?? c.domainId ?? undefined,
      attribute: String(c.attribute).trim(),
      claimKind: String(c.claimKind ?? 'fact').trim(),
      value: c.value,
      scopeLevel: String(c.scopeLevel ?? (c.condition ? 'condition' : 'subject')).trim(),
      condition: normCondition(c.condition),
      conditionText: c.conditionText ? String(c.conditionText).trim() : null,
      evidence: normEv(c.evidence),
    })),
    relations: arr(raw?.relations).filter((r) => r && r.relationKind).map((r) => ({
      fromKind: String(r.fromKind ?? '').trim(),
      fromRef: String(r.fromRef ?? r.fromId ?? '').trim(),
      toKind: String(r.toKind ?? '').trim(),
      toRef: String(r.toRef ?? r.toId ?? '').trim(),
      relationKind: String(r.relationKind).trim(),
      condition: normCondition(r.condition),
      conditionText: r.conditionText ? String(r.conditionText).trim() : null,
      outcome: r.outcome ? String(r.outcome).trim() : null,
      evidence: normEv(r.evidence),
    })),
  }

  const workUnits = arr(raw?.workUnits)
    .filter((u) => u && (u.summary || u.unitKey))
    .slice(0, 8)
    .map((u, idx) => ({
      unitKey: String(u.unitKey ?? '').trim().slice(0, 120) || `wu_${idx + 1}`,
      matterRef: u.matterRef ? String(u.matterRef).trim() : (u.matterId ? String(u.matterId).trim() : null),
      summary: String(u.summary ?? u.unitKey ?? '').trim().slice(0, 300),
      intentType: u.intentType === 'continuation' ? 'continuation' : 'new_task',
      delegability: u.delegability === 'direct_exploration' ? 'direct_exploration' : 'delegable',
      outcome: ['completed', 'in_progress', 'reworked', 'abandoned'].includes(u.outcome) ? u.outcome : 'in_progress',
    }))

  return {
    nothingNew: raw?.nothingNew === true,
    episodeKind: ['meeting', 'voice_memo', 'work_session', 'routine_chat'].includes(raw?.episodeKind) ? raw.episodeKind : null,
    significance: raw?.significance === 'milestone' ? 'milestone' : (raw?.significance === 'routine' ? 'routine' : null),
    episodeSummary: String(raw?.episodeSummary ?? '').trim(),
    plan,
    workUnits,
  }
}

export function createEpisodeDigester({
  store,
  telemetry,
  onDigested = () => {},
  logger = console,
  windowBudgetBytes = DEFAULT_WINDOW_BUDGET_BYTES,
} = {}) {
  if (!store) throw new Error('createEpisodeDigester 需要 store')
  if (!telemetry) throw new Error('createEpisodeDigester 需要 telemetry')

  const workerId = `digester:${process.pid}:${randomUUID().slice(0, 8)}`
  let running = null
  let pendingTrigger = false
  let stopped = false
  let controller = null

  /**
   * 消化单个 Episode（事务外调模型 → 事务外预检 + 最多 1 次定向纠错 → BEGIN IMMEDIATE 整批落库）。
   * 接收可选 frozenPrefix，允许同批连续多个 Episode 复用同一字节前缀以打满 Provider Prefix Cache！
   */
  async function digestEpisode(episodeId, {
    taskId = null,
    pool = 'background',
    triggerKind = null,
    frozenPrefix = null,
    signal,
    settingsOverride = null,
  } = {}) {
    const episode = store.getEpisode(episodeId)
    if (!episode) {
      throw Object.assign(new Error(`Episode 不存在: ${episodeId}`), { code: 'episode_missing', permanent: true })
    }
    const source = store.getSource(episode.sourceId)
    const settings = settingsOverride ?? store.settings()
    const rawEvents = store.getEpisodeEvents(episodeId)
    const isVoiceMemo = episode.episodeKind === 'voice_memo'
    const isMeeting = episode.episodeKind === 'meeting' || isVoiceMemo || source?.kind === 'recording'
    const extractPeople = isMeeting || Boolean(settings.extractPeopleFromSessions)
    const resolvedTrigger = triggerKind ?? (isMeeting ? 'recording_ready' : 'session_settled')

    // 音频片段跳过已标记忽略声纹的背景声源；会话工作块走确定性预压缩
    let preparedEvents
    if (isMeeting) {
      preparedEvents = rawEvents.filter((e) => !e.excludeFromModel && e.role !== '背景声源' && e.locator?.voiceprintIgnored !== true && String(e.content ?? '').trim())
    } else {
      const hasPriorDigested = store.listEpisodes({ sourceId: episode.sourceId, status: 'digested', limit: 1 }).length > 0
      const condensed = condenseSessionEvents(rawEvents, { allowAssistantOnly: hasPriorDigested })
      if (condensed.trivial) {
        store.updateEpisodeDigestResult(episodeId, {
          status: 'skipped_trivial',
          summary: '常规简短交互或纯工具过程，无新增事情变更',
        })
        return { episodeId, skipped: true, usefulDeltaCount: 0, touchedMatterIds: [], windows: 0 }
      }
      preparedEvents = condensed.events
    }

    if (!preparedEvents.length) {
      store.updateEpisodeDigestResult(episodeId, { status: 'skipped_trivial', summary: '无有效可入模正文' })
      return { episodeId, skipped: true, usefulDeltaCount: 0, touchedMatterIds: [], windows: 0 }
    }

    const windows = planWindows(preparedEvents, windowBudgetBytes)
    const directoryPrefix = frozenPrefix ?? renderFrozenDirectoryPrefix(store.compactL2Snapshot())
    const summaries = []
    let totalUsefulDelta = 0
    const allTouchedMatters = new Set()
    let resolvedEpisodeKind = episode.episodeKind
    let resolvedSignificance = isMeeting ? 'milestone' : null

    for (const [wIdx, win] of windows.entries()) {
      const renderedWin = renderEpisodeWindow({
        source,
        episode,
        events: win.events,
        windowIndex: wIdx,
        windowTotal: windows.length,
        extractPeople,
        isMeeting,
        isVoiceMemo,
      })
      const prompt = `${directoryPrefix}\n${renderedWin.text}`
      const inputHash = sha256Hex(prompt).slice(0, 24)

      const firstCall = await telemetry.callRole({
        role: 'episode_digest',
        pool,
        triggerKind: resolvedTrigger,
        sourceId: episode.sourceId,
        episodeId,
        system: EPISODE_DIGEST_SYSTEM_PROMPT,
        prompt,
        settings,
        signal,
      })

      let parsed
      let parseErr = null
      try {
        parsed = normalizeModelPlan(parseModelJson(firstCall.text), {
          sourceScope: isMeeting ? episode.sourceId : '',
          allowPeople: extractPeople,
          aliasToEventId: renderedWin.aliasToEventId,
        })
      } catch (err) {
        if (NON_REPAIRABLE_CHANNEL_ERRORS.has(err?.code)) {
          firstCall.markUsefulDelta(0, { outcome: 'channel_error', errorCode: err.code })
          throw err
        }
        parseErr = err
      }

      const allDirect = isVoiceMemo || (win.events.length > 0 && win.events.every((e) => e.authority === 'user_direct' || e.authority === 'user_calibration'))
      const actorAuthority = allDirect ? 'user_direct' : (isMeeting ? 'meeting_participant' : 'user_direct')
      let violations = parseErr
        ? [{ code: parseErr.code ?? 'invalid_json', where: 'json', message: parseErr.message }]
        : (parsed.nothingNew ? [] : store.validatePlan(parsed.plan, { actorAuthority }))

      let activeCall = firstCall
      // 最多定向修复 1 次（把精确违规码与逐字引文 hint 给回模型，不重扫也不死循环）
      if (violations.length > 0) {
        firstCall.markUsefulDelta(0, {
          outcome: parseErr ? 'parse_failed' : 'validation_failed',
          errorCode: violations[0]?.code ?? 'plan_validation_failed',
        })
        const formatMsg = (s) => {
          let out = String(s ?? '')
          for (const [evId, alias] of renderedWin.eventIdToAlias.entries()) {
            if (out.includes(evId)) out = out.replaceAll(evId, alias)
          }
          return out
        }
        const repairPrompt = [
          prompt,
          '',
          '# 上一次输出未通过机械校验，请修复后只输出合法 JSON（仅 1 次修复机会）',
          ...violations.slice(0, 8).map((v) => `- [${v.code}] ${v.where}: ${formatMsg(v.message)}${v.hint ? `（提示: ${formatMsg(v.hint)}）` : ''}`),
          '',
          '你上一次的输出：',
          firstCall.text.slice(0, 4000),
        ].join('\n')
        const repairCall = await telemetry.callRole({
          role: 'episode_digest',
          pool,
          triggerKind: resolvedTrigger,
          sourceId: episode.sourceId,
          episodeId,
          retryOf: firstCall.callId,
          system: EPISODE_DIGEST_SYSTEM_PROMPT,
          prompt: repairPrompt,
          settings,
          signal,
        })
        activeCall = repairCall
        try {
          parsed = normalizeModelPlan(parseModelJson(repairCall.text), {
            sourceScope: isMeeting ? episode.sourceId : '',
            allowPeople: extractPeople,
            aliasToEventId: renderedWin.aliasToEventId,
          })
          violations = parsed.nothingNew ? [] : store.validatePlan(parsed.plan, { actorAuthority })
        } catch (err) {
          activeCall.markUsefulDelta(0, {
            outcome: NON_REPAIRABLE_CHANNEL_ERRORS.has(err?.code) ? 'channel_error' : 'parse_failed',
            errorCode: err?.code ?? 'plan_validation_failed',
          })
          if (NON_REPAIRABLE_CHANNEL_ERRORS.has(err?.code)) throw err
          const wrap = new Error(`BatchPlan 修复后仍解析失败: ${err?.message ?? err}`)
          wrap.code = 'plan_validation_failed'
          throw wrap
        }
      }

      if (parsed.episodeSummary) summaries.push(parsed.episodeSummary)
      if (parsed.episodeKind) resolvedEpisodeKind = parsed.episodeKind
      if (parsed.significance === 'milestone') resolvedSignificance = 'milestone'
      else if (parsed.significance === 'routine' && !resolvedSignificance) resolvedSignificance = 'routine'

      const persistWorkUnits = (matterIdMap = {}) => {
        if (!Array.isArray(parsed.workUnits) || !parsed.workUnits.length || typeof store.upsertRsiWorkUnit !== 'function') return
        const sourceSessionId = source?.metadata?.sessionId ?? null
        const matchedHandoff = sourceSessionId && typeof store.getRsiHandoffBySession === 'function'
          ? store.getRsiHandoffBySession(sourceSessionId)
          : null
        const occurredAt = episode.endedAt ?? episode.startedAt ?? new Date().toISOString()
        const day = String(occurredAt).slice(0, 10)
        for (let idx = 0; idx < parsed.workUnits.length; idx += 1) {
          const wu = parsed.workUnits[idx]
          const resolvedMatterId = wu.matterRef
            ? (matterIdMap[wu.matterRef] ?? (wu.matterRef.startsWith('mat:') ? wu.matterRef : null))
            : (matchedHandoff?.matterId ?? null)
          const unitId = `wu:ep:${sha256Hex(`${episodeId}:${wIdx}:${wu.unitKey}:${idx}`).slice(0, 16)}`
          const origin = matchedHandoff ? 'assistant_handoff' : 'user_manual'
          const delegability = isMeeting ? 'direct_exploration' : wu.delegability
          store.upsertRsiWorkUnit({
            unitId,
            day,
            sourceId: episode.sourceId,
            episodeId,
            matterId: resolvedMatterId,
            unitKey: wu.unitKey,
            summary: wu.summary,
            intentType: wu.intentType,
            origin,
            delegability,
            handoffId: matchedHandoff?.handoffId ?? null,
            outcome: wu.outcome,
            effective: origin === 'assistant_handoff'
              ? (wu.outcome === 'reworked' || wu.outcome === 'abandoned' ? false : (wu.outcome === 'completed' ? true : null))
              : null,
            metadata: { sourceTitle: source?.title ?? null, cwd: source?.metadata?.cwd ?? null, windowIndex: wIdx },
            occurredAt,
          })
        }
      }

      if (parsed.nothingNew) {
        persistWorkUnits({})
        if (typeof activeCall.markValidNoop === 'function') activeCall.markValidNoop()
        else activeCall.markUsefulDelta(0, { outcome: 'noop_valid' })
        continue
      }

      // 若修复后仍有单条引文偏差，做一次“严格剔除未过条目 vs 整批拒绝”的边界：
      // 事务原子性不变量：任一硬违规整批拒绝并记入 mem_batches(rolled_back)！
      const applied = store.applyPlan({
        taskId,
        inputHash,
        plan: parsed.plan,
        actorAuthority,
      })
      if (!applied.ok) {
        activeCall.markUsefulDelta(0, {
          outcome: 'validation_failed',
          errorCode: 'plan_validation_failed',
        })
        const err = new Error(`BatchPlan 自检未通过 (${applied.violations.map((v) => v.code).join(',')})`)
        err.code = 'plan_validation_failed'
        err.violations = applied.violations
        throw err
      }
      persistWorkUnits(applied.matterIdMap ?? {})
      activeCall.markUsefulDelta(applied.usefulDeltaCount)
      totalUsefulDelta += applied.usefulDeltaCount
      for (const mid of applied.touchedMatterIds) allTouchedMatters.add(mid)
    }

    const finalSummary = summaries.join('；').slice(0, 1000) || (totalUsefulDelta === 0 ? '无新增事情变更' : '已增量更新相关事情档案')
    store.updateEpisodeDigestResult(episodeId, {
      status: 'digested',
      summary: finalSummary,
      metadata: {
        resolvedEpisodeKind,
        significance: resolvedSignificance ?? (totalUsefulDelta > 0 ? 'milestone' : 'routine'),
        usefulDeltaCount: totalUsefulDelta,
        touchedMatterIds: [...allTouchedMatters],
        windows: windows.length,
      },
    })

    const result = {
      episodeId,
      sourceId: episode.sourceId,
      episodeKind: isVoiceMemo ? 'voice_memo' : (isMeeting ? 'meeting' : resolvedEpisodeKind),
      usefulDeltaCount: totalUsefulDelta,
      touchedMatterIds: [...allTouchedMatters],
      windows: windows.length,
      summary: finalSummary,
    }
    onDigested(result)
    return result
  }

  /**
   * 串行消费持久化队列 mem_tasks。
   * 关键优化：一轮批次内最多连续复用同一冻结 L2 目录前缀（例如每 8 个 Episode 或前缀未变更时刷新），
   * 让 Provider Prefix Cache 真正吃满连续命中！
   */
  async function drainQueue({ maxTasks = 50, pool = 'background', settingsOverride = null, freezePrefixBatchSize = 8 } = {}) {
    let processed = 0
    let frozenPrefix = null
    let prefixUses = 0
    let domainCountAtFreeze = 0
    let matterCountAtFreeze = 0
    const results = []

    while (!stopped && processed < maxTasks) {
      const task = store.claimNextTask(workerId, { types: ['episode_digest'] })
      if (!task) break
      if (!frozenPrefix || prefixUses >= freezePrefixBatchSize) {
        frozenPrefix = renderFrozenDirectoryPrefix(store.compactL2Snapshot())
        domainCountAtFreeze = store.listDomains().length
        matterCountAtFreeze = store.listMatters().length
        prefixUses = 0
      }
      try {
        if (task.type === 'episode_digest' && task.episode_id) {
          const res = await digestEpisode(task.episode_id, {
            taskId: task.task_id,
            pool,
            frozenPrefix,
            signal: controller?.signal,
            settingsOverride,
          })
          store.completeTask(task.task_id)
          results.push({ ok: true, taskId: task.task_id, ...res })
          prefixUses += 1
          // 只要新建了任意 Domain 或 Matter 立即刷新冻结快照，防止同批下一条看不到新实体而重复分裂；
          // 常规更新已有 Matter 或 nothingNew 时保持冻结，吃满 Provider Prefix Cache！
          if (store.listDomains().length > domainCountAtFreeze || store.listMatters().length > matterCountAtFreeze) {
            frozenPrefix = null
            prefixUses = 0
          }
        } else {
          store.completeTask(task.task_id)
        }
      } catch (error) {
        const code = error?.code ?? 'digest_failed'
        if (PAUSABLE_QUEUE_ERRORS.has(code)) {
          // 预算/熔断/取消/通道未就绪不消耗永久重试次数：重置回 queued 退避等待恢复
          store.failTask(task.task_id, { code, message: error.message, permanent: false, maxAttempts: 99, backoffMs: 120_000 })
          results.push({ ok: false, taskId: task.task_id, code, message: error?.message ?? String(error), paused: true })
          break
        }
        const permanent = Boolean(error?.permanent) || PERMANENT_ERROR_CODES.has(code)
        store.failTask(task.task_id, { code, message: error?.message ?? String(error), permanent, maxAttempts: 3 })
        results.push({ ok: false, taskId: task.task_id, code, message: error?.message ?? String(error), permanent })
        logger?.warn?.(`dsh-assistant: episode-digest 任务失败 (${task.task_id}, ${code}): ${error?.message ?? error}`)
      }
      processed += 1
    }
    return { processed, results }
  }

  function kick() {
    if (stopped) return
    if (running) {
      pendingTrigger = true
      return
    }
    running = (async () => {
      try {
        do {
          pendingTrigger = false
          await drainQueue()
        } while (!stopped && pendingTrigger)
      } finally {
        running = null
      }
    })()
  }

  function start() {
    stopped = false
    controller = new AbortController()
    store.recoverCrashedTasks()
    kick()
  }

  async function stop() {
    stopped = true
    controller?.abort()
    if (running) await running.catch(() => {})
    controller = null
  }

  async function whenIdle() {
    while (running) await running.catch(() => {})
  }

  return {
    start,
    stop,
    kick,
    whenIdle,
    digestEpisode,
    drainQueue,
    status: () => ({ running: Boolean(running), queue: store.taskQueueStats() }),
  }
}
