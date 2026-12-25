/**
 * workbench-audio-intelligence —— 听觉子系统确定性智能层（0 LLM，纯确定性算法）。
 *
 * 职责严格收敛为四块（可脱离硬件与网络独立单测）：
 *  1. 动态语义对话段切分（evaluateLiveEpisodeBoundary / splitTranscriptEventsIntoEpisodes）：
 *     解耦「物理音频源」与「语义对话段」，除 stream_stop 与长静音间隙外，支持连续全天挂机收音时的
 *     滚动时长上限（rollingMaxMinutes）与停顿后说话人组合切换（speakerShiftSplitSeconds）。
 *  2. 听觉场景分诊（classifyAudioScene）：
 *     - meeting：多人讨论或较长正式发言 → 入 L2 消化并保留完整说话人身份与权威差异；
 *     - voice_memo：单人独白 / 主人本人声纹口述备忘或面向小助理交代 → 高权威处理；
 *     - ambient_noise：全部命中忽略声纹或极短无实质碎片 → 0-LLM 标为 skipped_ambient，不污染记忆与简报。
 *  3. 实时滚动现场上下文（buildLiveWorkingContext）：
 *     维护最近 5-10 分钟活跃听觉源、参与说话人及与主人关系、经轻量实体/关键词匹配关联的 L2 活跃事情与冲突、
 *     待确认声纹摘要与近期口头待办，供小助理对话与会议副驾驶 UI 实时使用。
 *  4. 口头待办指令与承诺识别（extractOralTodoCandidates）：
 *     确定性识别面向小助理的明确口头交代（「小助理记一下 / 帮我加个待办 / 提醒我…」）及主人亲口承诺，
 *     支持自动落库「今日 Todo」或生成一键采纳建议（幂等去重、带原文证据溯源）。
 */

const FILLER_ONLY_RE = /^(?:[喂嗯啊哦呃唉哈嘿哟呀吧嘛呢哇哼好的是对行okOK\s，。！？,.!?、…~—-]+)$/u

const EXPLICIT_MUSIC_MARKER_RE = /[♪♫♬]|\[(?:music|singing|bgm|lyrics|song|instrumental|applause|choir)\]|\((?:music|singing|bgm|lyrics|song)\)|[【（](?:音乐|歌声|伴奏|前奏|间奏|尾奏|合唱|背景音乐|纯音乐|歌曲)[】）]/iu
const REPEATED_VOCALIZATION_RE = /\b(?:la|na|da|oh|ooh|woo|yeah|hey|baby|ah)\b(?:[\s,，]+(?:la|na|da|oh|ooh|woo|yeah|hey|baby|ah)\b){2,}/iu
const WORK_MEETING_TERM_RE = /(?:需求|接口|方案|预算|排期|项目|评审|上线|部署|测试|代码|会议|同步|对齐|客户|交付|架构|数据库|模型|工单|合同|发票|汇报|进展|结论|待办|风险|指标|延迟|声纹|转写|精修|\b(?:api|deploy|meeting|review|budget|schedule|deadline|ticket|sprint|server|latency|database|architecture|release|issue|commit|branch|config)\b)/iu
const EN_LYRIC_WORDS = new Set([
  'baby', 'tonight', 'heart', 'love', 'forever', 'dream', 'dreams', 'tears', 'broken',
  'dance', 'dancing', 'shine', 'kiss', 'soul', 'lonely', 'midnight', 'falling', 'holding',
  'darling', 'angel', 'melody', 'rhythm', 'whisper', 'shadow', 'memories', 'goodbye',
  'heartbeat', 'moonlight', 'sunshine', 'starlight', 'heaven', 'fire', 'desire', 'cry',
  'crying', 'screaming', 'breathe', 'alive', 'kissing', 'lover', 'sweetheart', 'chorus',
])
const ZH_LYRIC_HINT_RE = /(?:温柔的告白|谁来替我爱|眼泪|心碎|回忆里|晚风|星光|拥抱|唱着|旋律|思念|心跳|月光|黎明|再见了|爱过|伤悲|寂寞|放手|流星)/gu

/**
 * 确定性（0 LLM）检测媒体歌声/歌词内容，保护待确认声纹池与 L2 业务事项弱匹配不被音乐歌词污染。
 * 保守校准：凡含明确工作/技术/会议术语且无显式音符标记的一律放行，避免误伤正常中英文技术/业务会议。
 */
export function detectMediaLyricsContent(textOrSegments, { isSystemAudio = false } = {}) {
  const lines = Array.isArray(textOrSegments)
    ? textOrSegments.map((item) => String(typeof item === 'string' ? item : (item?.content ?? item?.text ?? '')).trim()).filter(Boolean)
    : [String(textOrSegments ?? '').trim()].filter(Boolean)
  if (!lines.length) return { isLyrics: false, score: 0, reason: null }

  const joined = lines.join('\n')
  if (EXPLICIT_MUSIC_MARKER_RE.test(joined)) {
    return { isLyrics: true, score: 1.0, reason: 'explicit_music_marker' }
  }
  if (REPEATED_VOCALIZATION_RE.test(joined)) {
    return { isLyrics: true, score: 0.9, reason: 'repeated_vocalization' }
  }

  // 安全守门：明确出现工作/会议/技术语义时绝不误杀为歌词
  if (WORK_MEETING_TERM_RE.test(joined)) {
    return { isLyrics: false, score: 0, reason: null }
  }

  // 1. 检测副歌/重复句比例（歌曲歌词常见高复读结构）
  const clauses = joined
    .split(/[\n。！？!?;；，,]+/u)
    .map((s) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''))
    .filter((s) => s.length >= 4)
  const clauseCounts = new Map()
  let repeatedClauseHits = 0
  let maxClauseRepeat = 0
  for (const c of clauses) {
    const next = (clauseCounts.get(c) ?? 0) + 1
    clauseCounts.set(c, next)
    if (next > maxClauseRepeat) maxClauseRepeat = next
    if (next >= 2) repeatedClauseHits += 1
  }
  const repeatRatio = clauses.length >= 4 ? (repeatedClauseHits / clauses.length) : 0
  if (maxClauseRepeat >= 3 && (isSystemAudio || clauses.length >= 4)) {
    return { isLyrics: true, score: 0.85, reason: 'chorus_repetition' }
  }
  if (clauses.length >= 5 && repeatRatio >= 0.45) {
    return { isLyrics: true, score: 0.8, reason: 'high_line_repetition' }
  }

  // 2. 检测英文歌词高频抒情词密度（尤其是系统音频播放英文歌场景）
  const enWords = joined.toLowerCase().match(/\b[a-z]{2,20}\b/g) ?? []
  const zhChars = joined.match(/[\u4e00-\u9fff]/g) ?? []
  if (enWords.length >= 8 && enWords.length >= zhChars.length * 1.5) {
    const distinctLyric = new Set()
    let lyricWordHits = 0
    for (const w of enWords) {
      if (EN_LYRIC_WORDS.has(w)) {
        distinctLyric.add(w)
        lyricWordHits += 1
      }
    }
    const density = lyricWordHits / enWords.length
    if ((distinctLyric.size >= 3 && density >= 0.08) || (isSystemAudio && distinctLyric.size >= 2 && lyricWordHits >= 3 && density >= 0.06)) {
      return { isLyrics: true, score: 0.78, reason: 'english_lyrics_density' }
    }
  }

  // 3. 检测中文歌词高频抒情意象 + 复读特征
  const zhHints = [...joined.matchAll(ZH_LYRIC_HINT_RE)]
  if (zhHints.length >= 3 || (isSystemAudio && zhHints.length >= 2 && (maxClauseRepeat >= 2 || repeatRatio >= 0.25))) {
    return { isLyrics: true, score: 0.75, reason: 'chinese_lyrics_pattern' }
  }

  return { isLyrics: false, score: 0, reason: null }
}

const DIRECT_ASSISTANT_CMD_PATTERNS = [
  /(?:小助理|助理)[，,、\s]*(?:帮我|请帮我|麻烦)?(?:记一下|记个待办|记个事|记下来|加个待办|加到(?:今日)?待办|建个待办|创建待办|添加待办|提醒我|别忘了提醒我)[：:，,\s]*(.+)/u,
  /(?:帮我|请帮我)(?:记一下|记个待办|加个待办|加到(?:今日)?待办|建个待办|提醒我)[：:，,\s]*(.+)/u,
  /(?:提醒我|记得提醒我)[：:，,\s]*((?:今天|明天|后天|今晚|下午|上午|晚上|稍后|待会|回头|周[一二三四五六日天]|下周|下个月|\d+点|别忘|要|去|把|给).+)/u,
  /(?:加到|加入|写进)(?:今日|今天)?待办[：:，,\s]*(.+)/u,
]

const OWNER_COMMITMENT_PATTERNS = [
  /我(?:今天|明天|今晚|下午|稍后|待会|回头|晚点|这周|下周|周五前|本周前?)?(?:会|去|来|负责|得|需要|打算|准备)(?:把|给|向|跟|和)?(.{4,80})/u,
  /这(?:件事|个事|个问题|块|部分)我来(?:负责|跟进|处理|确认|整理|发|推|搞定)(.*)/u,
]

const HIGH_PRIORITY_HINT_RE = /(?:紧急|马上|立刻|务必|今天必须|千万别忘|高优|重点|加急)/u

const STOP_WORDS = new Set([
  '我们', '你们', '他们', '这个', '那个', '就是', '然后', '可以', '应该', '需要', '现在', '已经',
  '一下', '一个', '什么', '怎么', '为什么', '没有', '不是', '还是', '但是', '因为', '所以', '如果',
  '今天', '明天', '昨天', '上午', '下午', '晚上', '觉得', '可能', '比较', '其实', '确实', '大家',
  '发言人', '小助理', '录音', '实时录音', '离线录音',
])

function cleanActionTitle(raw) {
  let s = String(raw ?? '').trim()
  s = s.replace(/^[：:，,。\s]+/u, '').replace(/[。！？!?,，；;\s]+$/u, '')
  s = s.replace(/^(?:一下|一个|就是|说|把)\s*/u, '')
  if (s.length > 90) {
    const cut = s.search(/[。！？；;]/u)
    if (cut >= 8 && cut <= 90) s = s.slice(0, cut)
    else s = s.slice(0, 90)
  }
  return s.trim()
}

export function normalizeTodoDedupeKey(title) {
  return String(title ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 48)
}

/** 识别单句原文中的确定性口头待办指令（自动入今日 Todo）或主人承诺建议。 */
export function extractOralTodoCandidates(text, {
  isOwner = false,
  authority = 'meeting_participant',
  speaker = '发言人',
  eventId = null,
  sourceId = null,
} = {}) {
  const content = String(text ?? '').trim()
  if (!content || content.length < 4) return []

  const results = []
  const ownerLike = Boolean(isOwner || authority === 'user_direct' || authority === 'user_calibration')
  const addressesAssistant = /(?:小助理|加到(?:今日|今天)?待办|加个待办|记个待办|建个待办)/u.test(content)

  // 1. 明确面向小助理的口头待办指令（主人或显式呼唤小助理）
  if (ownerLike || addressesAssistant) {
    for (const re of DIRECT_ASSISTANT_CMD_PATTERNS) {
      const m = re.exec(content)
      if (!m || !m[1]) continue
      const title = cleanActionTitle(m[1])
      if (title.length < 4 || FILLER_ONLY_RE.test(title)) continue
      const priority = HIGH_PRIORITY_HINT_RE.test(content) ? 2 : 1
      results.push({
        kind: 'oral_command',
        autoCreate: true,
        title,
        priority,
        summary: `来自口头交代（${speaker || '我'}）：${content.slice(0, 180)}`,
        dedupeKey: normalizeTodoDedupeKey(title),
        eventId,
        sourceId,
        speaker: speaker || (ownerLike ? '我' : '发言人'),
        isOwner: ownerLike,
      })
      return results
    }
  }

  // 2. 主人亲口在实时对话/口述中的明确行动承诺（作为待确认建议展示在副驾驶，支持一键加待办）
  if (ownerLike) {
    for (const re of OWNER_COMMITMENT_PATTERNS) {
      const m = re.exec(content)
      if (!m) continue
      const rawClause = m[0]
      const title = cleanActionTitle(rawClause)
      if (title.length < 6 || FILLER_ONLY_RE.test(title)) continue
      const priority = HIGH_PRIORITY_HINT_RE.test(content) ? 2 : 1
      results.push({
        kind: 'commitment_suggestion',
        autoCreate: false,
        title,
        priority,
        summary: `本人语音承诺：${content.slice(0, 180)}`,
        dedupeKey: normalizeTodoDedupeKey(title),
        eventId,
        sourceId,
        speaker: speaker || '我',
        isOwner: true,
      })
      break
    }
  }

  return results
}

function speakerKeyOf(ev) {
  if (ev?.speakerIsOwner || ev?.locator?.isOwner || ev?.authority === 'user_direct') return 'owner'
  if (ev?.speakerProfileId || ev?.locator?.voiceprintProfileId) return `vp:${ev.speakerProfileId || ev.locator.voiceprintProfileId}`
  if (ev?.speakerPersonId || ev?.locator?.personId) return `per:${ev.speakerPersonId || ev.locator.personId}`
  const role = String(ev?.role ?? ev?.speaker ?? '').trim()
  if (role && role !== '发言人') return `role:${role}`
  return 'unknown'
}

/**
 * 评估实时音频流是否命中「语义对话段边界」（0 LLM）：
 *  - silence_gap：距离上一段语音停顿超过静音切段阈值；
 *  - rolling_window：当前未结算段跨度达到连续收音滚动时长上限（如 15 分钟）；
 *  - speaker_shift：停顿超过 speakerShiftSplitSeconds（如 90s）且说话人身份集合发生切换。
 */
export function evaluateLiveEpisodeBoundary(streamState, incomingSegments = [], {
  silenceSplitMs = 10 * 60_000,
  rollingMaxMs = 15 * 60_000,
  speakerShiftPauseMs = 90_000,
} = {}) {
  const segs = Array.isArray(incomingSegments) ? incomingSegments : []
  if (!segs.length) return { shouldCut: false, reason: null }
  if (!streamState || Number(streamState.uncoveredSegmentCount ?? 0) <= 0) {
    return { shouldCut: false, reason: null }
  }

  const firstStartMs = Number.isFinite(Number(segs[0]?.startMs)) ? Number(segs[0].startMs) : null
  const prevEndMs = Number.isFinite(Number(streamState.lastSegmentEndMs)) ? Number(streamState.lastSegmentEndMs) : null
  const gapMs = (firstStartMs !== null && prevEndMs !== null) ? (firstStartMs - prevEndMs) : null

  if (gapMs !== null && gapMs >= silenceSplitMs) {
    return { shouldCut: true, reason: 'silence_gap', gapMs }
  }

  const windowStartMs = Number.isFinite(Number(streamState.currentWindowStartMs))
    ? Number(streamState.currentWindowStartMs)
    : null
  if (windowStartMs !== null && firstStartMs !== null && (firstStartMs - windowStartMs) >= rollingMaxMs) {
    return { shouldCut: true, reason: 'rolling_window', spanMs: firstStartMs - windowStartMs }
  }

  // 停顿达到阈值且已识别的说话人组合完全切换（避免单人持续说话被误切）
  const prevSpeakers = streamState.currentWindowSpeakers instanceof Set
    ? [...streamState.currentWindowSpeakers].filter((k) => k !== 'unknown')
    : []
  const nextSpeakers = [...new Set(segs.map(speakerKeyOf))].filter((k) => k !== 'unknown')
  if (
    gapMs !== null
    && gapMs >= speakerShiftPauseMs
    && prevSpeakers.length > 0
    && nextSpeakers.length > 0
    && !nextSpeakers.some((k) => prevSpeakers.includes(k))
  ) {
    return { shouldCut: true, reason: 'speaker_shift', gapMs }
  }

  return { shouldCut: false, reason: null }
}

/**
 * 将一段连续录音的已落库事件按静音间隙、滚动时长上限与说话人切换拆分为多个语义对话段。
 */
export function splitTranscriptEventsIntoEpisodes(events = [], {
  silenceSplitMs = 10 * 60_000,
  rollingMaxMs = 15 * 60_000,
  speakerShiftPauseMs = 90_000,
} = {}) {
  const list = Array.isArray(events) ? events : []
  if (!list.length) return []

  const groups = []
  let cur = []
  let curStartMs = null
  let prevEndMs = null
  let curSpeakers = new Set()

  const evStartMs = (ev) => {
    const sm = ev?.locator?.startMs
    if (sm !== null && sm !== undefined && Number.isFinite(Number(sm))) return Number(sm)
    const t = ev?.occurredAt ? Date.parse(ev.occurredAt) : NaN
    return Number.isFinite(t) ? t : null
  }
  const evEndMs = (ev) => {
    const em = ev?.locator?.endMs
    if (em !== null && em !== undefined && Number.isFinite(Number(em))) return Number(em)
    return evStartMs(ev)
  }

  for (const ev of list) {
    const sMs = evStartMs(ev)
    const eMs = evEndMs(ev)
    const spKey = speakerKeyOf(ev)
    if (cur.length > 0) {
      const decision = evaluateLiveEpisodeBoundary(
        {
          uncoveredSegmentCount: cur.length,
          lastSegmentEndMs: prevEndMs,
          currentWindowStartMs: curStartMs,
          currentWindowSpeakers: curSpeakers,
        },
        [{ ...ev, startMs: sMs }],
        { silenceSplitMs, rollingMaxMs, speakerShiftPauseMs },
      )
      if (decision.shouldCut) {
        groups.push({ events: cur, cutReason: decision.reason })
        cur = []
        curStartMs = null
        curSpeakers = new Set()
      }
    }
    cur.push(ev)
    if (curStartMs === null && sMs !== null) curStartMs = sMs
    if (eMs !== null) prevEndMs = eMs
    curSpeakers.add(spKey)
  }
  if (cur.length > 0) groups.push({ events: cur, cutReason: 'end' })
  return groups
}

/**
 * 确定性听觉场景分诊（0 LLM）：
 *  - ambient_noise：全部命中忽略声纹、纯语气词/极短无意义碎片 → skipDigest=true，状态标 skipped_ambient；
 *  - voice_memo：主人本人独白/口述备忘或明确面向小助理交代 → episodeKind='voice_memo'（高权威）；
 *  - meeting：多人讨论或正式长语音段 → episodeKind='meeting'。
 */
export function classifyAudioScene(events = [], { ignoredSegmentCount = 0 } = {}) {
  const list = (Array.isArray(events) ? events : []).filter((e) => String(e?.content ?? e?.text ?? '').trim())
  const nonIgnored = list.filter((e) => (
    e?.locator?.voiceprintIgnored !== true
    && e?.locator?.echoSuperseded !== true
    && !e?.excludeFromModel
    && e?.role !== '背景声源'
  ))

  if (!nonIgnored.length) {
    return {
      scene: 'ambient_noise',
      episodeKind: 'ambient_noise',
      skipDigest: true,
      reason: ignoredSegmentCount > 0 || list.length > 0 ? '全部命中忽略声纹或背景媒体' : '无有效语音正文',
      speakerSummary: { totalSpeakers: 0, ownerCount: 0, otherCount: 0 },
    }
  }

  const joined = nonIgnored.map((e) => String(e.content ?? e.text ?? '').trim()).join('')
  const substantiveText = joined.replace(/[\s\p{P}\p{S}]+/gu, '')
  const hasOralCommand = nonIgnored.some((e) => extractOralTodoCandidates(e.content ?? e.text, {
    isOwner: Boolean(e.speakerIsOwner || e.locator?.isOwner || e.authority === 'user_direct'),
    authority: e.authority,
    speaker: e.role,
  }).length > 0)

  if (!hasOralCommand && (FILLER_ONLY_RE.test(joined) || (substantiveText.length < 10 && nonIgnored.length <= 2))) {
    return {
      scene: 'ambient_noise',
      episodeKind: 'ambient_noise',
      skipDigest: true,
      reason: '极短环境碎片或无实质语气词',
      speakerSummary: { totalSpeakers: 0, ownerCount: 0, otherCount: 0 },
    }
  }

  const isSystemAudioScene = nonIgnored.every((e) => (
    e?.locator?.captureMode === 'system_only'
    || e?.locator?.mediaSource === 'system_audio'
    || e?.captureMode === 'system_only'
    || e?.mediaSource === 'system_audio'
  ))
  const allFlaggedLyrics = nonIgnored.every((e) => e?.locator?.mediaLyricsFiltered === true || e?.mediaLyricsFiltered === true)
  const lyricsCheck = allFlaggedLyrics
    ? { isLyrics: true, reason: 'flagged_media_lyrics' }
    : detectMediaLyricsContent(nonIgnored, { isSystemAudio: isSystemAudioScene })
  if (!hasOralCommand && lyricsCheck.isLyrics) {
    return {
      scene: 'ambient_noise',
      episodeKind: 'ambient_noise',
      skipDigest: true,
      isMediaMusic: true,
      reason: '背景音乐或歌词媒体片段',
      speakerSummary: { totalSpeakers: 0, ownerCount: 0, otherCount: 0 },
    }
  }

  const speakerKeys = new Set()
  let ownerCount = 0
  let nonOwnerIdentifiedCount = 0
  for (const ev of nonIgnored) {
    const key = speakerKeyOf(ev)
    speakerKeys.add(key)
    if (key === 'owner') ownerCount += 1
    else if (key !== 'unknown') nonOwnerIdentifiedCount += 1
  }

  const knownNonOwner = nonOwnerIdentifiedCount > 0
  const ownerRatio = nonIgnored.length > 0 ? ownerCount / nonIgnored.length : 0

  if (
    (ownerCount > 0 && !knownNonOwner && ownerRatio >= 0.85)
    || (hasOralCommand && !knownNonOwner && nonIgnored.length <= 4)
  ) {
    return {
      scene: 'voice_memo',
      episodeKind: 'voice_memo',
      skipDigest: false,
      reason: ownerCount > 0 ? '主人本人单人口述/备忘' : '面向小助理的简短口头交代',
      speakerSummary: { totalSpeakers: speakerKeys.size, ownerCount, otherCount: nonIgnored.length - ownerCount },
    }
  }

  return {
    scene: 'meeting',
    episodeKind: 'meeting',
    skipDigest: false,
    reason: knownNonOwner ? '多人对话或会议讨论' : '常规会议/对话片段',
    speakerSummary: { totalSpeakers: speakerKeys.size, ownerCount, otherCount: nonIgnored.length - ownerCount },
  }
}

function extractMatchingTerms(text) {
  const raw = String(text ?? '')
  const terms = new Set()
  for (const m of raw.matchAll(/[A-Za-z][A-Za-z0-9._-]{2,28}/gu)) {
    const t = m[0].toLowerCase()
    if (!STOP_WORDS.has(t)) terms.add(t)
  }
  for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,12}/gu)) {
    const chunk = m[0]
    if (chunk.length <= 6 && !STOP_WORDS.has(chunk)) terms.add(chunk)
    for (let len = 2; len <= Math.min(4, chunk.length); len += 1) {
      for (let i = 0; i <= chunk.length - len; i += 1) {
        const sub = chunk.slice(i, i + len)
        if (!STOP_WORDS.has(sub)) terms.add(sub)
      }
    }
  }
  return terms
}

/**
 * 构建实时滚动现场上下文（Working Context，0 LLM，毫秒级）：
 * 聚合最近 windowMinutes（默认 10 分钟）活跃流、已识别参与说话人及与主人关系、
 * 匹配到的 L2 活跃事情与待拍板冲突、待确认声纹计数与近期口头待办/建议。
 */
export function buildLiveWorkingContext({
  store,
  activeStreams = [],
  recentSegments = [],
  recentOralTodos = [],
  livePartials = null,
  windowMinutes = 10,
  now = () => Date.now(),
} = {}) {
  const safeWindowMin = Math.max(1, Math.min(120, Number(windowMinutes) || 10))
  const cutoffIso = new Date(now() - safeWindowMin * 60_000).toISOString()

  const segs = Array.isArray(recentSegments)
    ? recentSegments.filter((s) => {
        const ts = s.recordedAt || s.occurredAt || ''
        return !ts || ts >= cutoffIso
      })
    : []

  const activePartials = Array.isArray(livePartials)
    ? livePartials.filter((p) => p && String(p.text ?? '').trim())
    : (Array.isArray(activeStreams)
      ? activeStreams.map((s) => s?.livePartial).filter((p) => p && String(p.text ?? '').trim())
      : [])

  const isSystemMediaSeg = (s) => Boolean(
    s?.captureMode === 'system_only'
    || s?.mediaSource === 'system_audio'
    || s?.locator?.captureMode === 'system_only'
    || s?.locator?.mediaSource === 'system_audio',
  )

  // 过滤疑似音乐/歌词片段，防止歌声污染发言人列表与业务事项弱关联
  const segsForMatching = segs.filter((s) => {
    if (s.mediaLyricsFiltered === true || s.locator?.mediaLyricsFiltered === true) return false
    const isSys = isSystemMediaSeg(s)
    const check = detectMediaLyricsContent(s.text ?? '', { isSystemAudio: isSys })
    return !check.isLyrics
  })
  const hasHumanMicSpeech = segsForMatching.some((s) => !isSystemMediaSeg(s))
  const matchingOnlySystemMedia = segsForMatching.length > 0 && !hasHumanMicSpeech
  const wholeSystemMediaLyrics = matchingOnlySystemMedia
    && detectMediaLyricsContent(segsForMatching, { isSystemAudio: true }).isLyrics
  const effectiveMatchSegs = wholeSystemMediaLyrics ? [] : segsForMatching

  const participantMap = new Map()
  for (const s of segs) {
    if (s.speaker === '背景声源') continue
    if (s.mediaLyricsFiltered === true || s.locator?.mediaLyricsFiltered === true) continue
    const isOwner = Boolean(s.isOwner || s.authority === 'user_direct' || s.speaker === '我')
    const key = isOwner
      ? 'owner'
      : (s.voiceprintProfileId ? `vp:${s.voiceprintProfileId}` : (s.personId ? `per:${s.personId}` : `name:${s.speaker || '发言人'}`))
    const cur = participantMap.get(key) ?? {
      key,
      name: isOwner ? '我' : (s.speaker || '发言人'),
      isOwner,
      personId: s.personId ?? null,
      profileId: s.voiceprintProfileId ?? null,
      relationToOwner: isOwner ? '本人' : (s.relationToOwner || ''),
      segmentsCount: 0,
      lastSpokeAt: s.recordedAt || s.occurredAt || null,
    }
    cur.segmentsCount += 1
    const ts = s.recordedAt || s.occurredAt || null
    if (ts && (!cur.lastSpokeAt || ts > cur.lastSpokeAt)) cur.lastSpokeAt = ts
    participantMap.set(key, cur)
  }
  const participants = [...participantMap.values()].sort((a, b) => Number(b.isOwner) - Number(a.isOwner) || b.segmentsCount - a.segmentsCount)

  const matchingPartialTexts = activePartials
    .filter((p) => {
      const isSys = p.captureMode === 'system_only' || p.mediaSource === 'system_audio'
      return !detectMediaLyricsContent(p.text ?? '', { isSystemAudio: isSys }).isLyrics
    })
    .map((p) => String(p.text ?? ''))
  const combinedText = [
    ...effectiveMatchSegs.map((s) => String(s.text ?? '')),
    ...matchingPartialTexts,
  ].join(' ')
  const combinedLower = combinedText.toLowerCase()
  const relatedMatters = []

  // 纯系统媒体音频若无人工对话背景，提高弱匹配门槛（避免歌词/视频泛词误触发业务事项）
  const minMatterScore = matchingOnlySystemMedia ? 6 : 3

  if (store && combinedText.trim().length >= 3) {
    const domainsById = new Map((store.listDomains?.() ?? []).map((d) => [d.domainId, d]))
    const matters = (store.listMatters?.() ?? []).filter((m) => ['active', 'waiting'].includes(m.lifecycleStatus))
    const allClaims = store.listClaims?.() ?? []
    const claimsByMatter = new Map()
    for (const c of allClaims) {
      if (c.subjectKind !== 'matter') continue
      if (['superseded', 'retracted', 'archived', 'rejected'].includes(c.status)) continue
      if (!claimsByMatter.has(c.subjectId)) claimsByMatter.set(c.subjectId, [])
      claimsByMatter.get(c.subjectId).push(c)
    }

    const textTerms = extractMatchingTerms(combinedText)
    for (const m of matters) {
      const dom = m.domainId ? domainsById.get(m.domainId) : null
      const candidates = new Set()
      if (m.title && m.title.length >= 2) candidates.add(m.title)
      if (dom?.name && dom.name.length >= 2) candidates.add(dom.name)
      for (const a of (dom?.aliases ?? [])) {
        if (String(a ?? '').trim().length >= 2) candidates.add(String(a).trim())
      }
      for (const v of Object.values(m.identityAttrs ?? {})) {
        if (typeof v === 'string' && v.trim().length >= 2) candidates.add(v.trim())
      }
      for (const tok of extractMatchingTerms(`${m.title || ''} ${m.summary || ''}`)) {
        if (tok.length >= 2) candidates.add(tok)
      }

      const matchedTerms = []
      let score = 0
      for (const cand of candidates) {
        const low = cand.toLowerCase()
        if (STOP_WORDS.has(low) || low.length < 2) continue
        if (combinedLower.includes(low) || textTerms.has(low)) {
          matchedTerms.push(cand)
          score += cand === m.title ? 8 : (cand === dom?.name ? 5 : Math.min(4, cand.length))
        }
      }
      if (score >= minMatterScore && matchedTerms.length > 0) {
        const mClaims = claimsByMatter.get(m.matterId) ?? []
        const contested = mClaims
          .filter((c) => c.status === 'contested')
          .slice(0, 3)
          .map((c) => ({
            claimId: c.claimId,
            attribute: c.attribute,
            value: typeof c.value === 'string' ? c.value : JSON.stringify(c.value),
          }))
        const keyClaims = mClaims
          .filter((c) => c.status === 'verified' || c.claimKind === 'decision' || c.claimKind === 'commitment')
          .slice(0, 3)
          .map((c) => ({
            claimId: c.claimId,
            attribute: c.attribute,
            claimKind: c.claimKind,
            status: c.status,
            value: typeof c.value === 'string' ? c.value : JSON.stringify(c.value),
          }))
        relatedMatters.push({
          matterId: m.matterId,
          title: m.title,
          summary: m.summary || '',
          domainName: dom?.name ?? null,
          lifecycleStatus: m.lifecycleStatus,
          score,
          matchedTerms: [...new Set(matchedTerms)].slice(0, 6),
          contestedClaims: contested,
          keyClaims,
        })
      }
    }
    relatedMatters.sort((a, b) => b.score - a.score || b.contestedClaims.length - a.contestedClaims.length)
  }

  const pendingVoiceprints = typeof store?.listPendingVoiceprints === 'function'
    ? store.listPendingVoiceprints({ status: 'pending', limit: 20 })
    : []

  const sceneInfo = segs.length
    ? classifyAudioScene(segs.map((s) => ({
        content: s.text,
        role: s.speaker,
        authority: s.authority,
        speakerIsOwner: s.isOwner,
        speakerProfileId: s.voiceprintProfileId,
        speakerPersonId: s.personId,
        captureMode: s.captureMode ?? s.locator?.captureMode ?? null,
        mediaSource: s.mediaSource ?? s.locator?.mediaSource ?? null,
        mediaLyricsFiltered: Boolean(s.mediaLyricsFiltered || s.locator?.mediaLyricsFiltered),
      })))
    : { scene: activeStreams.length ? 'listening' : 'idle', reason: activeStreams.length ? '正在等待人声' : '当前无活跃收音' }

  const oralWindowItems = (Array.isArray(recentOralTodos) ? recentOralTodos : [])
    .filter((item) => !item.at || item.at >= cutoffIso)
    .slice(-10)

  return {
    windowMinutes: safeWindowMin,
    updatedAt: new Date(now()).toISOString(),
    isListeningLive: activeStreams.length > 0,
    activeStreams,
    livePartials: activePartials,
    scene: sceneInfo.scene,
    sceneReason: sceneInfo.reason,
    participants,
    relatedMatters: relatedMatters.slice(0, 5),
    pendingVoiceprintsCount: pendingVoiceprints.length,
    pendingVoiceprintsPreview: pendingVoiceprints.slice(0, 3).map((p) => ({
      pendingId: p.pendingId,
      sampleText: p.sampleText,
      durationMs: p.durationMs,
      sampleCount: p.sampleCount,
      candidateProfileId: p.candidateProfileId,
      candidateScore: p.candidateScore,
      hasAudio: Boolean(p.sampleAudioPath),
    })),
    oralTodos: oralWindowItems,
    recentCount: segs.length,
    recentExcerpt: segs.slice(-6).map((s) => ({
      eventId: s.eventId,
      speaker: s.isOwner ? '我' : (s.speaker || '发言人'),
      relationToOwner: s.isOwner ? '本人' : (s.relationToOwner || ''),
      text: s.text,
      occurredAt: s.occurredAt,
      recordedAt: s.recordedAt,
    })),
  }
}
