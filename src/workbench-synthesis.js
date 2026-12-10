/**
 * workbench-synthesis —— Stage 2 / L3 场景重建引擎（满血思考，永远单次调用）。
 *
 * L3 确定性切片与单轮综合核心范式：
 *  1. SQLite 毫秒级确定性切片：取紧凑活跃 Matter（≤40）+ 经 evaluateCondition() 过滤后的有效/冲突 Claim +
 *     显式排除清单 + 近期 Episode 纪要 + 有效用户 Stance + 沿 mem_evidence 拉回的高权威 L1 逐字引文。
 *  2. 一次无工具满血模型调用（沿用用户选定 reasoningEffort=high/max）：
 *     - 先判权威：assistant_statement 永远不能进「已知事实」，只能标为 AI 自述/待核实；
 *     - 不回声、可见冲突、可见时效：显式呈现 contested 多源分歧与 superseded 变更；
 *     - 必含「排除摘要」：透明交代为什么过期/冲突/低权威/纯调试条目未打扰首屏；
 *     - 一次输出：1 主关注 + 最多 2 次关注 + 其余排序 + 锐利 oneLine / whyNow / conflicts / suggestedAction + 归并建议。
 *  3. 出处白名单净化 sanitizeCitations()：拦截任何编造 ID。
 *  4. 无人值守门控：会议变动立即重建（20-30s 及时性）；会话变动仅在 UI 活跃或显式刷新时重建（凌晨 0 空转）。
 *  5. 简报默认 0-LLM 确定性渲染。
 */

import {
  CLAIM_STATUS_REASON,
  evaluateCondition,
  isDirectiveClaimKind,
  isExcluded,
  isFactEligibleAuthority,
  parseModelJson,
  sanitizeCitations,
  sha256Hex,
} from './workbench-memory-rules.js'

const ATTENTION_L3_SYSTEM_PROMPT = `你是个人助理工作台的 L3 场景重建与首席幕僚判断器。上游已经通过 SQLite 确定性切片给你准备好了全部紧凑的 L2 活事情档案、有效/冲突断言、本人看法、近期经历纪要和对应的高权威 L1 原文引文。你只写一次，不调用工具。

# 五条铁律（L3 场景综合纪律）
0. **面向本人汇报的幕僚视角（绝不用第三人称旁观）**：
   - 你的读者就是工作台主人本人。\`oneLine\`、\`whyNow\`、\`conflicts\`、\`suggestedAction\` 都必须像小助理直接向你汇报进展与建议：**严禁写「用户提出」「用户询问」「用户明确拍板」「待用户确认」等第三人称表达**；直述事情本身，确需指代本人用「你」。
   - **不要把你在编码会话中向 AI 提出的普通技术问答当成本人待办**：只有真正的多源冲突、方案拍板、外部阻塞或高风险异常才作为重点提醒。
1. **先判权威，再下结论**：
   - 权威从高到低：\`user_calibration > user_direct > meeting_participant > external_system > assistant_statement\`。
   - **\`assistant_statement\`（AI 回复）绝不能写成「已确认」「已知事实」或高优承诺**，只能标作「AI 建议/待核实」。
   - \`unverified\` 不能写成已确认；\`contested\` 必须并列冲突双方与各自出处，不要替你乱选边。
2. **不回声、聚焦真正值得现在关注的事**：
   - 按「紧迫截止 / 多源 contested 冲突待拍板 / 刚开完的重要会议决策 / 与本人看法 Stance 冲突」排序，选出 1 个主关注 + 最多 2 个次关注 + 其余排序。
   - \`oneLine\`（20–60 字自然语言）只讲最核心的当下要点，不拼分号清单、不堆技术 ID。
   - \`whyNow\` 一句话交代为什么现在值得看（如「两场会负责人说法冲突」「周五评审临近」）。
3. **透明的排除摘要（excludedSummary）**：
   - 用简短条目说明哪些被排除/冲突/过期/仅 AI 自述的条目未排进首屏，以及原因。
4. **严格引用白名单 & 全局状态校准**：
   - 文中若引用 ID，只允许使用本次材料里真实出现的 \`[ev:...]\` / \`[clm:...]\` / \`[mat:...]\`，绝不编造。
   - **主动校准过时状态（statusUpdates）**：若从最新经历纪要或断言明显看出某件事已经交付完成/验收通过/无后续未决项却仍挂着 \`active\`，请写入 \`statusUpdates\` 标为 \`resolved\`；若明显卡在等待外部回复/审核/拍板，标为 \`waiting\`。
   - **主动识别重复拆分（consolidationHints）**：若同一项目下多件事明显属于同一工作线的子步骤，请明确列出 \`mergeMatterIds\` 建议合并。

# 输出严格 JSON（不写前言）
\`\`\`json
{
  "ranked": [
    {
      "matterId": "mat:...",
      "tier": "primary | secondary | rest",
      "needsDecision": false,
      "decisionPrompt": "仅当 needsDecision=true 时填写：用一句话说清真正需要主人此刻拍板/定夺的具体问题（全局最多 0–3 件；无真正待拍板项则 needsDecision 填 false、此字段留空）",
      "oneLine": "20-60字面向本人汇报的现状与近期关键变化",
      "whyNow": "一句话说明为何现在关注或最近推进了什么",
      "conflicts": ["如有真实互斥决策分歧，简述双方差异，没有则空数组"],
      "suggestedAction": {"kind":"discuss","label":"小助理可执行动词短语（如交给助理跟进/派发代码会话）","text":"交给小助理直接办理的具体事项一句话"},
      "evidenceIds": ["本次材料中真实存在的 ev:..."]
    }
  ],
  "statusUpdates": [{"matterId":"mat:...","status":"active|waiting|resolved","reason":"状态变更依据"}],
  "excludedSummary": ["被排除/下沉的候选及原因（最多6条）"],
  "consolidationHints": [{"mergeMatterIds":["mat:a","mat:b"],"reason":"合并建议（如无重复则空数组）"}]
}
\`\`\``

const INTERPRETATION_L3_SYSTEM_PROMPT = `你在为工作台中的某一件「事情（Matter）」生成一句话要点 + 2–3 个真正不同的判断视角（不同理解），供工作台主人本人直接阅读。

# 铁律
1. **面向本人汇报的视角**：直接客观陈述判断与取舍，严禁使用「用户提出」「待用户确认」等第三人称旁观措辞，确需指代本人用「你」。
2. 只能使用给定材料的 L2 断言、真实 contested 分歧、本人看法和 L1 逐字引文；绝不编造新事实或新日期。
3. \`assistant_statement\` 只能当待核实观点，不能冒充客观事实。
4. 2–3 个「不同理解」必须是真正不同的取舍/解读角度（优先基于库中真实存在的 \`contested\` 冲突、\`unverified\` 假设或推进路径取舍），绝不能只是「赞同/反对」套话，也不能反转已校准的事实。
5. 每条理解必须引用本次材料中真实存在的 \`evidenceIds\`（\`ev:...\`）。

# 输出严格 JSON（不写前言）
\`\`\`json
{
  "oneLine": "20-60字自然语言重点",
  "interpretations": [
    {"text":"不超过120字的具体看法或取舍","rationale":"不超过200字的依据与利弊说明","evidenceIds":["ev:..."]}
  ]
}
\`\`\``

export function createSynthesis({
  store,
  telemetry,
  onSynthesized = () => {},
  logger = console,
  now = () => Date.now(),
  sessionCooldownMs = 10 * 60_000,
} = {}) {
  if (!store) throw new Error('createSynthesis 需要 store')
  if (!telemetry) throw new Error('createSynthesis 需要 telemetry')

  let uiActiveUntil = 0
  let lastAutoSynthesisAt = 0
  let lastAutoAttemptAt = 0
  let attentionDirty = false
  let running = null
  const inflightInterpretations = new Map()

  function markUiActive(ttlMs = 5 * 60_000, { allowCatchup = true } = {}) {
    uiActiveUntil = Math.max(uiActiveUntil, now() + ttlMs)
    // 离线期间若积压了 attentionDirty，打开工作台时过冷却即自动补跑 1 次 Stage 2（需已配置模型；失败后同样受冷却防刷屏）
    if (allowCatchup && attentionDirty && !running) {
      const cfg = store.settings()
      const configured = Boolean(String(cfg?.provider ?? '').trim() && String(cfg?.model ?? '').trim())
      const lastMark = Math.max(lastAutoSynthesisAt, lastAutoAttemptAt)
      const cooled = lastMark === 0 || (now() - lastMark >= sessionCooldownMs)
      if (configured && cooled) {
        void scheduleAttentionSynthesis({ triggerKind: 'ui_open_catchup', forceImmediate: false })
      }
    }
  }

  function isUiActive() {
    return now() <= uiActiveUntil
  }

  function markAttentionDirty({ immediate = false, triggerKind = 'session_settled' } = {}) {
    attentionDirty = true
    if (immediate) {
      void scheduleAttentionSynthesis({ triggerKind, forceImmediate: true })
      return
    }
    // 非会议来源（普通会话）：仅当 UI 活跃且过冷却才自动综合；夜间/无人值守延迟，0 空转！
    if (isUiActive() && now() - lastAutoSynthesisAt >= sessionCooldownMs) {
      void scheduleAttentionSynthesis({ triggerKind, forceImmediate: false })
    }
  }

  /**
   * SQLite 毫秒级确定性切片：为 L3 Attention Synthesis 准备紧凑材料 + 精确白名单。
   */
  function sliceAttentionInput({ maxMatters = 40 } = {}) {
    const nowMs = now()
    const prefsByMatterId = new Map(
      (store.listViewPreferences?.('matter') ?? []).map((p) => [p.targetId, p]),
    )
    const allOpenMatters = store.listMatters({ activeOnly: true })
    const snoozedExcluded = []
    const matters = []
    for (const m of allOpenMatters) {
      const pref = prefsByMatterId.get(m.matterId)
      const snoozeUntil = pref?.snoozeUntil ?? (m.lifecycleStatus === 'snoozed' ? m.snoozeUntil : null)
      if (snoozeUntil && Date.parse(snoozeUntil) > nowMs) {
        if (!pref?.dismissedSunk) {
          snoozedExcluded.push({
            id: `sunk:snooze:${m.matterId}`,
            matterId: m.matterId,
            claimId: null,
            title: m.title,
            reasonCode: 'snoozed',
            reasonText: `已暂缓至 ${snoozeUntil.slice(0, 16).replace('T', ' ')}`,
            text: `${m.title}（已暂缓）`,
          })
        }
        continue
      }
      matters.push({ ...m, _pinned: Boolean(pref?.pinned ?? m.userOverrides?.pinned) })
      if (matters.length >= maxMatters) break
    }
    const domainsById = new Map(store.listDomains().map((d) => [d.domainId, d]))
    const knownIds = new Set()
    const excludedCandidates = [...snoozedExcluded]
    const matterBlocks = []
    const collectedEvidence = new Map()

    // 预拉取挂在项目（domain）作用域下的有效设定（修复原 L3 消费断层）
    const domainDirectivesById = new Map()
    for (const d of domainsById.values()) {
      const dClaims = store.listClaims({ subjectKind: 'domain', subjectId: d.domainId })
        .filter((c) => !isExcluded(c.status) && isDirectiveClaimKind(c.claimKind))
        .filter((c) => !c.condition || evaluateCondition(c.condition, { nowMs, domainIds: [d.domainId], skipPredicateMatch: true }).verdict === 'satisfied')
      if (dClaims.length) domainDirectivesById.set(d.domainId, dClaims.slice(0, 6))
    }

    for (const m of matters) {
      knownIds.add(m.matterId)
      const domain = m.domainId ? domainsById.get(m.domainId) : null
      if (domain) knownIds.add(domain.domainId)
      const rawClaims = store.listClaims({ subjectKind: 'matter', subjectId: m.matterId })
      const keptClaims = []
      const contestedClaims = []
      for (const c of rawClaims) {
        const evalRes = c.condition
          ? evaluateCondition(c.condition, { nowMs, domainIds: domain ? [domain.domainId] : [], matterIds: [m.matterId], skipPredicateMatch: true })
          : { verdict: 'satisfied', reason: '' }
        const evs = store.evidenceForOwner('claim', c.claimId)
        const authorities = [...new Set(evs.map((e) => e.authority))]
        const onlyAi = authorities.length > 0 && authorities.every((a) => !isFactEligibleAuthority(a))

        if (c.status === 'contested') {
          knownIds.add(c.claimId)
          contestedClaims.push({ ...c, evidence: evs, authorities, onlyAi })
          for (const e of evs.slice(0, 2)) { knownIds.add(e.eventId); collectedEvidence.set(e.eventId, e) }
          continue
        }
        if (isExcluded(c.status) || evalRes.verdict !== 'satisfied') {
          const reason = evalRes.verdict !== 'satisfied' ? evalRes.reason : (CLAIM_STATUS_REASON[c.status] ?? c.status)
          excludedCandidates.push({
            id: `sunk:claim:${c.claimId}`,
            matterId: m.matterId,
            claimId: c.claimId,
            title: `${m.title} · ${c.attribute}`,
            label: `${m.title}.${c.attribute}`,
            reasonCode: evalRes.verdict !== 'satisfied' ? 'condition_unmet' : c.status,
            reasonText: reason,
            reason,
            text: `${m.title}.${c.attribute}（${reason}）`,
          })
          continue
        }
        knownIds.add(c.claimId)
        keptClaims.push({ ...c, evidence: evs, authorities, onlyAi })
        for (const e of evs.slice(0, 2)) { knownIds.add(e.eventId); collectedEvidence.set(e.eventId, e) }
      }
      for (const e of store.evidenceForOwner('matter', m.matterId).slice(0, 2)) {
        knownIds.add(e.eventId)
        collectedEvidence.set(e.eventId, e)
      }
      const domainDirectives = domain ? (domainDirectivesById.get(domain.domainId) ?? []) : []
      for (const dc of domainDirectives) knownIds.add(dc.claimId)
      matterBlocks.push({
        matter: m,
        domainName: domain?.name ?? null,
        domainDirectives,
        keptClaims: keptClaims.slice(0, 12),
        contestedClaims: contestedClaims.slice(0, 6),
      })
    }

    // 消费全部有效全局用户设定（含 directive / rule / background / stance，修复漏掉 background 的断层）
    const globalStances = store.listClaims({ subjectKind: 'global' })
      .filter((c) => !isExcluded(c.status) && isDirectiveClaimKind(c.claimKind))
      .filter((c) => !c.condition || evaluateCondition(c.condition, { nowMs, skipPredicateMatch: true }).verdict === 'satisfied')
      .slice(0, 16)
    for (const s of globalStances) knownIds.add(s.claimId)

    const recentEpisodes = store.listEpisodes({ status: 'digested', limit: 12 })
    for (const ep of recentEpisodes) knownIds.add(ep.episodeId)

    const fingerprint = sha256Hex(JSON.stringify({
      matters: matterBlocks.map((b) => [
        b.matter.matterId, b.matter.version, b.matter.lifecycleStatus, b.matter._pinned,
        b.domainDirectives.map((d) => [d.claimId, d.version]),
        b.keptClaims.map((c) => [c.claimId, c.status, c.version]),
        b.contestedClaims.map((c) => [c.claimId, c.status, c.version]),
      ]),
      stances: globalStances.map((s) => [s.claimId, s.version]),
      episodes: recentEpisodes.map((e) => [e.episodeId, e.updatedAt]),
      snoozed: snoozedExcluded.map((x) => x.matterId),
    })).slice(0, 24)

    return { matterBlocks, globalStances, recentEpisodes, excludedCandidates, collectedEvidence, knownIds, fingerprint }
  }

  function renderAttentionPrompt(slice) {
    const lines = [
      `# 当前时间：${new Date(now()).toISOString()}`,
      '',
      `# L2 活跃事情档案（共 ${slice.matterBlocks.length} 件）`,
    ]
    for (const b of slice.matterBlocks) {
      lines.push(`## [${b.matter.matterId}] ${b.matter.title}（状态=${b.matter.lifecycleStatus}${b.matter._pinned ? '，用户已置顶' : ''}，项目=${b.domainName ?? '-'}）`)
      if (b.matter.summary) lines.push(`摘要：${b.matter.summary}`)
      if (b.domainDirectives?.length) {
        lines.push('所属项目用户设定（user_calibration）：')
        for (const d of b.domainDirectives) {
          lines.push(`- [${d.claimId}] (${d.claimKind}) ${d.attribute}: ${JSON.stringify(d.value).slice(0, 180)}`)
        }
      }
      if (b.keptClaims.length) {
        lines.push('有效断言/承诺：')
        for (const c of b.keptClaims) {
          const authTag = c.onlyAi ? '仅AI自述(不可当事实)' : c.authorities.join(',')
          const evIds = c.evidence.map((e) => e.eventId).slice(0, 2).join(',')
          lines.push(`- [${c.claimId}] (${c.claimKind}/${c.status}｜权威:${authTag}) ${c.attribute} = ${JSON.stringify(c.value).slice(0, 180)}${evIds ? ` [依据:${evIds}]` : ''}`)
        }
      }
      if (b.contestedClaims.length) {
        lines.push('多源冲突 (contested)：')
        for (const c of b.contestedClaims) {
          const evIds = c.evidence.map((e) => e.eventId).slice(0, 2).join(',')
          lines.push(`- [${c.claimId}] (contested｜权威:${c.authorities.join(',')}) ${c.attribute} = ${JSON.stringify(c.value).slice(0, 180)}${evIds ? ` [依据:${evIds}]` : ''}`)
        }
      }
      lines.push('')
    }

    if (slice.globalStances.length) {
      lines.push('# 用户全局看法与规则（user_calibration 权威）')
      for (const s of slice.globalStances) {
        lines.push(`- [${s.claimId}] (${s.claimKind}) ${s.attribute}: ${JSON.stringify(s.value).slice(0, 200)}`)
      }
      lines.push('')
    }

    if (slice.recentEpisodes.length) {
      lines.push('# 近期经历纪要（供把握最新动态与时效）')
      for (const ep of slice.recentEpisodes.slice(0, 8)) {
        lines.push(`- [${ep.episodeId}] (${ep.episodeKind}｜${ep.endedAt ?? ep.createdAt}) ${ep.title ?? ep.sourceId}：${ep.summary ?? '-'}`)
      }
      lines.push('')
    }

    if (slice.excludedCandidates.length) {
      lines.push('# 确定性条件/状态已排除候选（请提炼进 excludedSummary）')
      for (const ex of slice.excludedCandidates.slice(0, 12)) {
        lines.push(`- ${ex.label}（${ex.reason}）`)
      }
      lines.push('')
    }

    if (slice.collectedEvidence.size) {
      lines.push('# 关键 L1 原文引文（逐字依据与权威）')
      for (const e of [...slice.collectedEvidence.values()].slice(0, 40)) {
        lines.push(`- [${e.eventId}] authority=${e.authority} time=${e.occurredAt ?? '-'}：${JSON.stringify(e.quote.slice(0, 180))}`)
      }
      lines.push('')
    }

    lines.push('请基于以上材料输出严格 JSON。')
    return lines.join('\n')
  }

  /**
   * 执行单次满血 L3 全局关注重建（输入未变时 0 调用复用已有快照）。
   */
  async function synthesizeAttention({
    triggerKind = 'synthesis_dirty',
    pool = 'background',
    force = false,
    signal,
    settingsOverride = null,
  } = {}) {
    const slice = sliceAttentionInput()
    if (!slice.matterBlocks.length) {
      attentionDirty = false
      const snap = store.saveAttentionSnapshot({
        inputFingerprint: slice.fingerprint,
        payload: { ranked: [], consolidationHints: [] },
        excludedSummary: slice.excludedCandidates.slice(0, 6).map((x) => `${x.label}（${x.reason}）`),
      })
      return { snapshot: snap, skipped: 'no_active_matters', modelCalled: false }
    }

    const latest = store.latestAttentionSnapshot()
    if (!force && latest && latest.inputFingerprint === slice.fingerprint) {
      attentionDirty = false
      return { snapshot: latest, skipped: 'fingerprint_unchanged', modelCalled: false }
    }

    const settings = settingsOverride ?? store.settings()
    const prompt = renderAttentionPrompt(slice)
    const call = await telemetry.callRole({
      role: 'attention_synthesis',
      pool,
      triggerKind,
      matterIds: slice.matterBlocks.map((b) => b.matter.matterId),
      system: ATTENTION_L3_SYSTEM_PROMPT,
      prompt,
      settings,
      signal,
    })

    const raw = parseModelJson(call.text)
    const validMatterIds = new Set(slice.matterBlocks.map((b) => b.matter.matterId))
    const ranked = []
    const seen = new Set()
    for (const row of (Array.isArray(raw?.ranked) ? raw.ranked : [])) {
      const mid = String(row?.matterId ?? '').trim()
      if (!mid || !validMatterIds.has(mid) || seen.has(mid)) continue
      seen.add(mid)
      const oneLine = sanitizeCitations(String(row.oneLine ?? '').slice(0, 120), slice.knownIds).text
      const whyNow = sanitizeCitations(String(row.whyNow ?? '').slice(0, 200), slice.knownIds).text
      const conflicts = (Array.isArray(row.conflicts) ? row.conflicts : [])
        .map((c) => sanitizeCitations(String(c ?? '').slice(0, 200), slice.knownIds).text)
        .filter(Boolean)
      const evIds = (Array.isArray(row.evidenceIds) ? row.evidenceIds : []).filter((id) => slice.knownIds.has(id))
      const action = row.suggestedAction && typeof row.suggestedAction === 'object'
        ? {
            kind: 'discuss',
            label: String(row.suggestedAction.label ?? '和助理讨论').slice(0, 40),
            text: sanitizeCitations(String(row.suggestedAction.text ?? '').slice(0, 160), slice.knownIds).text,
          }
        : { kind: 'discuss', label: '查看来龙去脉', text: '核对最新进展与依据。' }
      const decisionPrompt = sanitizeCitations(String(row.decisionPrompt ?? '').slice(0, 160), slice.knownIds).text
      const needsDecision = Boolean(row.needsDecision) && Boolean(decisionPrompt || conflicts.length)
      ranked.push({
        matterId: mid,
        tier: ['primary', 'secondary', 'rest'].includes(row.tier) ? row.tier : (ranked.length === 0 ? 'primary' : ranked.length <= 2 ? 'secondary' : 'rest'),
        needsDecision,
        decisionPrompt: needsDecision ? (decisionPrompt || conflicts[0] || whyNow) : '',
        oneLine: oneLine || `${store.getMatter(mid)?.title ?? mid}，待跟进。`,
        whyNow: whyNow || '近期有新进展。',
        conflicts,
        suggestedAction: action,
        evidenceIds: evIds,
      })
    }
    // 补全模型遗漏的活跃 Matter 到 rest
    for (const b of slice.matterBlocks) {
      if (seen.has(b.matter.matterId)) continue
      ranked.push({
        matterId: b.matter.matterId,
        tier: 'rest',
        needsDecision: b.contestedClaims.length > 0,
        decisionPrompt: b.contestedClaims.length ? `存在 ${b.contestedClaims.length} 处说法分歧待拍板` : '',
        oneLine: b.matter.summary?.slice(0, 100) || `${b.matter.title}，待跟进。`,
        whyNow: b.contestedClaims.length ? '存在多源信息分歧，待拍板。' : '当前活跃事情。',
        conflicts: b.contestedClaims.map((c) => `${c.attribute} 存在分歧`),
        suggestedAction: { kind: 'discuss', label: '和助理聊', text: '了解最新进展或交代下一步。' },
        evidenceIds: [],
      })
    }

    // 结构化「已下沉」投影：融合确定性被排除/暂缓项 + 模型下沉摘要，保留真实 matterId / claimId / reasonCode
    const structuredExcluded = []
    const seenSunkKey = new Set()
    for (const ex of slice.excludedCandidates.slice(0, 6)) {
      const k = ex.matterId ? `m:${ex.matterId}:${ex.claimId ?? ''}` : ex.id
      if (seenSunkKey.has(k)) continue
      seenSunkKey.add(k)
      structuredExcluded.push({
        id: ex.id,
        matterId: ex.matterId ?? null,
        claimId: ex.claimId ?? null,
        title: ex.title ?? ex.label ?? '',
        reasonCode: ex.reasonCode ?? 'excluded',
        reasonText: ex.reasonText ?? ex.reason ?? '',
        text: ex.text ?? `${ex.title ?? ex.label}（${ex.reasonText ?? ex.reason ?? '已下沉'}）`,
      })
    }
    const matterTitleLookup = slice.matterBlocks.map((b) => ({ id: b.matter.matterId, title: b.matter.title }))
    for (const rawItem of (Array.isArray(raw?.excludedSummary) ? raw.excludedSummary : [])) {
      const cleanText = sanitizeCitations(String(typeof rawItem === 'string' ? rawItem : (rawItem?.text ?? rawItem?.reasonText ?? '')).slice(0, 200), slice.knownIds).text
      if (!cleanText) continue
      const matchedMatter = (typeof rawItem === 'object' && rawItem?.matterId && validMatterIds.has(rawItem.matterId))
        ? { id: rawItem.matterId, title: store.getMatter(rawItem.matterId)?.title ?? rawItem.matterId }
        : matterTitleLookup.find((m) => m.title && cleanText.includes(m.title))
      const k = matchedMatter ? `m:${matchedMatter.id}:model` : `t:${cleanText}`
      if (seenSunkKey.has(k)) continue
      seenSunkKey.add(k)
      structuredExcluded.push({
        id: `sunk:${sha256Hex(k).slice(0, 12)}`,
        matterId: matchedMatter?.id ?? null,
        claimId: (typeof rawItem === 'object' && rawItem?.claimId) ? rawItem.claimId : null,
        title: matchedMatter?.title ?? cleanText.slice(0, 48),
        reasonCode: (typeof rawItem === 'object' && rawItem?.reasonCode) ? rawItem.reasonCode : 'low_priority',
        reasonText: (typeof rawItem === 'object' && rawItem?.reasonText) ? rawItem.reasonText : cleanText,
        text: cleanText,
      })
    }
    const excludedSummary = structuredExcluded.slice(0, 10)
    const consolidationHints = (Array.isArray(raw?.consolidationHints) ? raw.consolidationHints : [])
      .filter((h) => Array.isArray(h?.mergeMatterIds) && h.mergeMatterIds.every((id) => validMatterIds.has(id)) && h.mergeMatterIds.length >= 2)
      .slice(0, 5)
    const statusUpdates = (Array.isArray(raw?.statusUpdates) ? raw.statusUpdates : [])
      .filter((u) => u && validMatterIds.has(String(u.matterId ?? '').trim()) && ['active', 'waiting', 'resolved'].includes(u.status))
      .map((u) => ({
        matterId: String(u.matterId).trim(),
        status: u.status,
        reason: String(u.reason ?? '').slice(0, 200),
      }))
      .slice(0, 20)
    const appliedStatusChanges = statusUpdates.length && typeof store.applySynthesisStatusUpdates === 'function'
      ? store.applySynthesisStatusUpdates(statusUpdates)
      : []
    const newlyResolved = new Set(appliedStatusChanges.filter((u) => u.status === 'resolved').map((u) => u.matterId))
    const finalRanked = newlyResolved.size
      ? ranked.filter((r) => !newlyResolved.has(r.matterId))
      : ranked

    call.markUsefulDelta(finalRanked.length + appliedStatusChanges.length)
    attentionDirty = false
    lastAutoSynthesisAt = now()
    const snapshot = store.saveAttentionSnapshot({
      inputFingerprint: slice.fingerprint,
      payload: { ranked: finalRanked, consolidationHints, statusUpdates: appliedStatusChanges, model: call.model },
      excludedSummary,
    })
    onSynthesized({ kind: 'attention', snapshotId: snapshot.snapshotId, count: ranked.length })
    return { snapshot, modelCalled: true, usage: call.usage, callId: call.callId }
  }

  function scheduleAttentionSynthesis({ triggerKind = 'synthesis_dirty', forceImmediate = false } = {}) {
    if (running) return running
    lastAutoAttemptAt = now()
    running = (async () => {
      try {
        await synthesizeAttention({ triggerKind, pool: 'background', force: forceImmediate })
      } catch (error) {
        logger?.warn?.(`dsh-assistant: attention synthesis 失败: ${error?.message ?? error}`)
      } finally {
        running = null
      }
    })()
    return running
  }

  /**
   * 按需单事情「不同理解」（仅在用户展开时调用，指纹缓存 + 并发合并）。
   */
  async function synthesizeMatterPresentation(matterId, { force = false, signal, settingsOverride = null } = {}) {
    const dossier = store.getMatterDossier(matterId)
    if (!dossier) throw Object.assign(new Error('事情不存在'), { code: 'NOT_FOUND', status: 404 })

    const knownIds = new Set([matterId])
    for (const c of [...dossier.activeClaims, ...dossier.contestedClaims]) {
      knownIds.add(c.claimId)
      for (const e of c.evidence) knownIds.add(e.eventId)
    }
    for (const e of dossier.evidence) knownIds.add(e.eventId)

    const fingerprint = sha256Hex(JSON.stringify({
      matter: [dossier.matter.matterId, dossier.matter.version, dossier.matter.title, dossier.matter.summary],
      active: dossier.activeClaims.map((c) => [c.claimId, c.status, c.version]),
      contested: dossier.contestedClaims.map((c) => [c.claimId, c.status, c.version]),
    })).slice(0, 24)

    const cached = store.getMatterPresentation(matterId)
    if (!force && cached && cached.fingerprint === fingerprint) {
      return { presentation: cached, cached: true, modelCalled: false }
    }
    if (!force && inflightInterpretations.has(matterId)) {
      return inflightInterpretations.get(matterId)
    }

    const promise = (async () => {
      const settings = settingsOverride ?? store.settings()
      const lines = [
        `# 事情：[${dossier.matter.matterId}] ${dossier.matter.title}`,
        `项目：${dossier.domain?.name ?? '-'}｜状态：${dossier.matter.lifecycleStatus}`,
        dossier.matter.summary ? `摘要：${dossier.matter.summary}` : '',
        '',
        '## 有效断言/承诺/看法',
        ...(dossier.activeClaims.length
          ? dossier.activeClaims.map((c) => `- [${c.claimId}] (${c.claimKind}/${c.status}) ${c.attribute} = ${JSON.stringify(c.value).slice(0, 220)} [依据:${c.evidence.map((e) => e.eventId).join(',')}]`)
          : ['（无）']),
        '',
        '## 多源冲突 (contested)',
        ...(dossier.contestedClaims.length
          ? dossier.contestedClaims.map((c) => `- [${c.claimId}] ${c.attribute} = ${JSON.stringify(c.value).slice(0, 220)} [依据:${c.evidence.map((e) => e.eventId).join(',')}]`)
          : ['（无显式冲突）']),
        '',
        '## 原始依据（L1 原文与权威）',
        ...dossier.evidence.slice(0, 20).map((e) => `- [${e.eventId}] authority=${e.authority} role=${e.role ?? '-'} time=${e.occurredAt ?? '-'}：${e.content.slice(0, 280)}`),
      ].filter(Boolean).join('\n')

      const call = await telemetry.callRole({
        role: 'matter_interpretation',
        pool: 'user',
        triggerKind: 'user_demand',
        matterIds: [matterId],
        system: INTERPRETATION_L3_SYSTEM_PROMPT,
        prompt: lines,
        settings,
        signal,
      })

      const raw = parseModelJson(call.text)
      const oneLine = sanitizeCitations(String(raw?.oneLine ?? '').slice(0, 120), knownIds).text
        || dossier.matter.summary?.slice(0, 100) || `${dossier.matter.title}，待确认。`
      const interpretations = (Array.isArray(raw?.interpretations) ? raw.interpretations : [])
        .slice(0, 3)
        .map((opt) => {
          const text = sanitizeCitations(String(opt?.text ?? '').slice(0, 160), knownIds).text
          const rationale = sanitizeCitations(String(opt?.rationale ?? '').slice(0, 300), knownIds).text
          const evidenceIds = (Array.isArray(opt?.evidenceIds) ? opt.evidenceIds : []).filter((id) => knownIds.has(id))
          return text ? {
            id: `interp:${sha256Hex(matterId, text.toLowerCase()).slice(0, 16)}`,
            text,
            rationale,
            evidenceIds,
          } : null
        })
        .filter(Boolean)

      call.markUsefulDelta(interpretations.length || 1)
      const saved = store.saveMatterPresentation(matterId, {
        fingerprint,
        payload: { oneLine, interpretations, model: call.model },
      })
      onSynthesized({ kind: 'presentation', matterId })
      return { presentation: saved, cached: false, modelCalled: true, usage: call.usage }
    })().finally(() => { inflightInterpretations.delete(matterId) })

    inflightInterpretations.set(matterId, promise)
    return promise
  }

  return {
    markUiActive,
    isUiActive,
    markAttentionDirty,
    sliceAttentionInput,
    renderAttentionPrompt,
    synthesizeAttention,
    synthesizeMatterPresentation,
    status: () => ({
      running: Boolean(running),
      attentionDirty,
      uiActive: isUiActive(),
      lastAutoSynthesisAt: lastAutoSynthesisAt ? new Date(lastAutoSynthesisAt).toISOString() : null,
      latestSnapshotAt: store.latestAttentionSnapshot()?.createdAt ?? null,
    }),
  }
}
