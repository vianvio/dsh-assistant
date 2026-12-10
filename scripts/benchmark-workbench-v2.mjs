/**
 * scripts/benchmark-workbench-v2.mjs
 *
 * Real live-model benchmark of Workbench v2.0 on a READ-ONLY copy of the historical
 * 3-day corpus (~56 sources: 14 recordings + 42 sessions).
 *
 * Strict safety invariants:
 *  - Opens the source SQLite database strictly with `{ readOnly: true }`; NEVER mutates it.
 *  - Writes all v2.0 state to a brand-new isolated temporary SQLite database.
 *  - Uses only sanctioned `@deepseek-ai/*` Cordis plugins (`dsh-credentials-local`, `dsh-llm`,
 *    `dsh-llm-deepseek-api-key`, `dsh-llm-deepseek-account`) to obtain `ctx.llm`.
 *  - Never outputs raw private quotes, conversation text, or person names into stdout or JSON reports —
 *    only anonymized aggregate metrics (counts, token breakdowns, cache hit rates, latencies, invariant checks).
 *
 * Usage:
 *   node scripts/benchmark-workbench-v2.mjs [options]
 *     --source <path>        Read-only historical workbench.sqlite (default: ~/.dsh/profiles/desktop/dsh-assistant/workbench.sqlite)
 *     --dry-run              Import & segment corpus only (0 LLM calls) to inspect episode/window/compression stats
 *     --effort <off|low|high|max>   Stage 1 extractionEffort (default: low)
 *     --l3-effort <low|high|max>    Stage 2 reasoningEffort (default: high)
 *     --stage2-mode <every-meeting|daily|final>  When to run real Stage 2 attention synthesis (default: every-meeting)
 *     --limit-episodes <N>   Optional cap on digested episodes (for quick pilot check)
 *     --interpretations <N>  Number of on-demand matter_interpretation calls to measure at end (default: 2)
 *     --out <path>           Write anonymized JSON report to this path
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createCapture } from '../src/workbench-capture.js'
import { createEpisodeDigester, renderFrozenDirectoryPrefix } from '../src/workbench-episode-digest.js'
import { createSynthesis } from '../src/workbench-synthesis.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import {
  condenseSessionEvents,
  planWindows,
  DEFAULT_WINDOW_BUDGET_BYTES,
} from '../src/workbench-memory-rules.js'

function defaultDshPackagesDir() {
  const cacheRoot = join(homedir(), '.dsh/cache/dsh-packages')
  try {
    const entries = readdirSync(cacheRoot).sort().reverse()
    for (const ver of entries) {
      const candidate = join(cacheRoot, ver, 'node_modules/@deepseek-ai')
      if (existsSync(candidate)) return candidate
    }
  } catch {}
  return join(cacheRoot, 'latest/node_modules/@deepseek-ai')
}

function parseArgs(argv) {
  const opts = {
    source: join(homedir(), '.dsh/profiles/desktop/dsh-assistant/workbench.sqlite'),
    dshPackages: defaultDshPackagesDir(),
    dryRun: false,
    effort: 'low',
    l3Effort: 'high',
    stage2Mode: 'every-meeting',
    limitEpisodes: 0,
    interpretations: 2,
    idleMinutes: 15,
    out: null,
    keepDb: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') opts.dryRun = true
    else if (a === '--keep-db') opts.keepDb = true
    else if (a === '--source') opts.source = argv[++i]
    else if (a === '--dsh-packages') opts.dshPackages = argv[++i]
    else if (a === '--effort') opts.effort = argv[++i]
    else if (a === '--l3-effort') opts.l3Effort = argv[++i]
    else if (a === '--stage2-mode') opts.stage2Mode = argv[++i]
    else if (a === '--limit-episodes') opts.limitEpisodes = Number(argv[++i] || 0)
    else if (a === '--interpretations') opts.interpretations = Number(argv[++i] || 0)
    else if (a === '--idle-minutes') opts.idleMinutes = Number(argv[++i] || 15)
    else if (a === '--out') opts.out = argv[++i]
  }
  return opts
}

function loadHistoricalCorpus(sourcePath) {
  const db = new DatabaseSync(resolve(sourcePath), { readOnly: true })
  try {
    const sources = db.prepare('SELECT id, kind, version, discovered_at, occurred_at, updated_at, status, payload FROM sources ORDER BY occurred_at ASC, id ASC').all()
    const evidenceRows = db.prepare('SELECT id, source_id, version, occurred_at, payload FROM evidence ORDER BY source_id ASC, occurred_at ASC, id ASC').all()

    const bySource = new Map()
    for (const s of sources) {
      const sp = JSON.parse(s.payload || '{}')
      bySource.set(s.id, {
        id: s.id,
        kind: s.kind,
        version: Number(s.version) || 1,
        title: sp.title ?? s.id,
        occurredAt: s.occurred_at ?? sp.occurredAt ?? s.discovered_at,
        metadata: sp.metadata ?? {},
        events: [],
      })
    }

    for (const row of evidenceRows) {
      const src = bySource.get(row.source_id)
      if (!src || Number(row.version) !== src.version) continue
      const p = JSON.parse(row.payload || '{}')
      const loc = p.locator ?? {}
      const seqHint = Number(loc.fromSeq ?? loc.toSeq ?? 0)
      src.events.push({
        eventId: String(p.id ?? row.id),
        role: String(p.role ?? (src.kind === 'recording' ? '发言人' : 'assistant')),
        occurredAt: p.occurredAt ?? row.occurred_at ?? src.occurredAt,
        text: String(p.text ?? ''),
        locator: loc,
        seqHint,
      })
    }

    // Sort events inside each source by seqHint then occurredAt then eventId
    for (const src of bySource.values()) {
      src.events.sort((a, b) => {
        if (a.seqHint !== b.seqHint) return a.seqHint - b.seqHint
        const ta = Date.parse(a.occurredAt ?? '') || 0
        const tb = Date.parse(b.occurredAt ?? '') || 0
        if (ta !== tb) return ta - tb
        return a.eventId.localeCompare(b.eventId)
      })
    }

    // Historical budget baseline (read-only from meta key='workbench.budget.*')
    const budgetRows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'workbench.budget.%' ORDER BY key ASC").all().map((r) => {
      const p = JSON.parse(r.value || '{}')
      return {
        day: r.key.replace('workbench.budget.', ''),
        inputTokens: Number(p.input ?? p.inputTokens ?? 0),
        outputTokens: Number(p.output ?? p.outputTokens ?? 0),
        totalTokens: Number(p.total ?? p.totalTokens ?? 0),
      }
    })
    const histTotals = budgetRows.reduce((acc, r) => ({
      inputTokens: acc.inputTokens + r.inputTokens,
      outputTokens: acc.outputTokens + r.outputTokens,
      totalTokens: acc.totalTokens + r.totalTokens,
      days: acc.days + 1,
    }), { inputTokens: 0, outputTokens: 0, totalTokens: 0, days: 0 })

    return {
      sources: [...bySource.values()].sort((a, b) => (Date.parse(a.occurredAt ?? '') || 0) - (Date.parse(b.occurredAt ?? '') || 0)),
      historicalBaseline: { ...histTotals, byDay: budgetRows },
    }
  } finally {
    db.close()
  }
}

/** Split a session's event list into chronological work-blocks when a new user turn arrives after >= idleMs. */
function splitSessionBlocks(events, idleMs) {
  if (!events.length) return []
  const blocks = []
  let current = []
  let lastModelMs = null
  for (const ev of events) {
    const t = Date.parse(ev.occurredAt ?? '')
    const isModelEligible = ev.role !== 'tool'
    if (current.length > 0 && ev.role === 'user' && Number.isFinite(t) && lastModelMs !== null && (t - lastModelMs) >= idleMs) {
      blocks.push(current)
      current = []
    }
    current.push(ev)
    if (isModelEligible && Number.isFinite(t)) lastModelMs = t
  }
  if (current.length > 0) blocks.push(current)
  return blocks
}

async function bootCordisLlm(dshPackages) {
  const { Context } = await import(`${dshPackages}/cordis/lib/index.js`)
  const credLocal = await import(`${dshPackages}/dsh-credentials-local/lib/index.js`)
  const llm = await import(`${dshPackages}/dsh-llm/lib/index.js`)
  const account = await import(`${dshPackages}/dsh-deepseek-account/lib/index.js`)
  const dsApiKey = await import(`${dshPackages}/dsh-llm-deepseek-api-key/lib/index.js`)
  const dsAccount = await import(`${dshPackages}/dsh-llm-deepseek-account/lib/index.js`)

  const ctx = new Context()
  ctx.plugin(credLocal.default, { watch: false })
  ctx.plugin(llm.default)
  ctx.plugin(account.default)
  ctx.plugin(dsApiKey, {})
  ctx.plugin(dsAccount, {})
  await new Promise((r) => setTimeout(r, 1500))

  const llmSvc = ctx.get('llm')
  if (!llmSvc) throw new Error('Failed to boot DSH Cordis llm service')
  let chosenProvider = null
  for (const pid of ['deepseek-official', 'deepseek-account']) {
    const models = await llmSvc.listModels(pid).catch(() => [])
    if (Array.isArray(models) && models.some((m) => m.id === 'deepseek-flash')) {
      chosenProvider = pid
      break
    }
  }
  if (!chosenProvider) throw new Error('No authenticated DeepSeek provider with deepseek-flash available')
  return { ctx, llmSvc, provider: chosenProvider, model: 'deepseek-flash' }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const quietLogger = { info() {}, debug() {}, warn(msg) { console.error('[warn]', msg) }, error(msg) { console.error('[error]', msg) } }

  const corpus = loadHistoricalCorpus(opts.source)
  const tmpDir = mkdtempSync(join(tmpdir(), 'workbench-v2-bench-'))
  const dbPath = join(tmpDir, 'workbench-v2.sqlite')
  const store = createMemoryStore({ filePath: dbPath, logger: quietLogger })

  const corpusStats = {
    sourcesTotal: corpus.sources.length,
    recordings: 0,
    sessions: 0,
    rawEventsTotal: 0,
    rawModelEligibleEvents: 0,
    rawToolEvents: 0,
    rawModelEligibleChars: 0,
    rawRecordingChars: 0,
    rawSessionUserChars: 0,
    rawSessionAssistantChars: 0,
    condensedSessionChars: 0,
    episodesTotal: 0,
    meetingEpisodes: 0,
    sessionEpisodesQueued: 0,
    sessionEpisodesSkippedTrivial: 0,
    plannedWindowsTotal: 0,
    plannedMeetingWindows: 0,
    plannedSessionWindows: 0,
  }

  // Create capture (only used for deterministic session settlement)
  const idleMs = opts.idleMinutes * 60_000
  const capture = createCapture({ store, logger: quietLogger })
  store.updateSettings({
    sessionIdleMinutes: opts.idleMinutes,
    extractionEffort: opts.effort,
    reasoningEffort: opts.l3Effort,
    extractPeopleFromSessions: false,
    dailyTokenBudget: 0, // no artificial cap during benchmark measurement
  })

  // Phase 1: Deterministic L1 ingestion + Episode segmentation (0 LLM)
  const chronologicalEpisodes = []

  for (const src of corpus.sources) {
    if (src.kind === 'recording') {
      corpusStats.recordings += 1
      const episodic = src.events.map((ev, idx) => {
        corpusStats.rawEventsTotal += 1
        corpusStats.rawModelEligibleEvents += 1
        corpusStats.rawModelEligibleChars += ev.text.length
        corpusStats.rawRecordingChars += ev.text.length
        return {
          eventId: ev.eventId,
          sourceSeq: idx + 1,
          role: ev.role,
          authority: 'meeting_participant',
          content: ev.text,
          occurredAt: ev.occurredAt,
          locator: ev.locator,
          excludeFromModel: false,
        }
      })
      store.appendEpisodicEvents({
        source: {
          id: src.id,
          kind: 'recording',
          title: src.title,
          version: src.version,
          occurredAt: src.occurredAt,
          status: 'ready',
          capturedSeq: episodic.length,
          metadata: src.metadata,
        },
        events: episodic,
      })
      if (episodic.length > 0) {
        const res = store.createEpisode({
          sourceId: src.id,
          sourceVersion: src.version,
          fromSeq: 1,
          toSeq: episodic.length,
          episodeKind: 'meeting',
          status: 'settled',
          title: src.title,
          eventIds: episodic.map((e) => e.eventId),
          startedAt: episodic[0].occurredAt,
          endedAt: episodic.at(-1).occurredAt,
          metadata: { settleReason: 'transcript_complete' },
          enqueueDigest: true,
        })
        if (res.created) {
          const wins = planWindows(episodic.filter((e) => e.content.trim()), DEFAULT_WINDOW_BUDGET_BYTES)
          corpusStats.episodesTotal += 1
          corpusStats.meetingEpisodes += 1
          corpusStats.plannedWindowsTotal += wins.length
          corpusStats.plannedMeetingWindows += wins.length
          chronologicalEpisodes.push({
            episodeId: res.episode.episodeId,
            kind: 'meeting',
            endedAt: res.episode.endedAt ?? src.occurredAt,
            day: (res.episode.endedAt ?? src.occurredAt ?? '').slice(0, 10),
            windows: wins.length,
          })
        }
      }
    } else if (src.kind === 'session') {
      corpusStats.sessions += 1
      const blocks = splitSessionBlocks(src.events, idleMs)
      let seqCursor = 0
      for (const block of blocks) {
        const episodic = block.map((ev) => {
          seqCursor += 1
          corpusStats.rawEventsTotal += 1
          const isTool = ev.role === 'tool'
          if (isTool) {
            corpusStats.rawToolEvents += 1
          } else {
            corpusStats.rawModelEligibleEvents += 1
            corpusStats.rawModelEligibleChars += ev.text.length
            if (ev.role === 'user') corpusStats.rawSessionUserChars += ev.text.length
            else corpusStats.rawSessionAssistantChars += ev.text.length
          }
          const authority = ev.role === 'user'
            ? 'user_direct'
            : (isTool ? 'external_system' : 'assistant_statement')
          return {
            eventId: ev.eventId,
            sourceSeq: seqCursor,
            role: ev.role,
            authority,
            content: ev.text,
            occurredAt: ev.occurredAt,
            locator: ev.locator,
            excludeFromModel: isTool,
          }
        })
        store.appendEpisodicEvents({
          source: {
            id: src.id,
            kind: 'session',
            title: src.title,
            version: src.version,
            occurredAt: src.occurredAt,
            status: 'ready',
            capturedSeq: seqCursor,
            metadata: src.metadata,
          },
          events: episodic,
        })
        const settled = capture.settleSessionSource(src.id, { force: true, reason: 'idle_settled' })
        for (const ep of settled) {
          corpusStats.episodesTotal += 1
          if (ep.status === 'skipped_trivial') {
            corpusStats.sessionEpisodesSkippedTrivial += 1
          } else {
            corpusStats.sessionEpisodesQueued += 1
            const condensed = condenseSessionEvents(store.getEpisodeEvents(ep.episodeId))
            corpusStats.condensedSessionChars += condensed.stats.totalKeptChars
            const wins = planWindows(condensed.events, DEFAULT_WINDOW_BUDGET_BYTES)
            corpusStats.plannedWindowsTotal += wins.length
            corpusStats.plannedSessionWindows += wins.length
            chronologicalEpisodes.push({
              episodeId: ep.episodeId,
              kind: 'work_session',
              endedAt: ep.endedAt ?? src.occurredAt,
              day: (ep.endedAt ?? src.occurredAt ?? '').slice(0, 10),
              windows: wins.length,
            })
          }
        }
      }
    }
  }

  chronologicalEpisodes.sort((a, b) => (Date.parse(a.endedAt ?? '') || 0) - (Date.parse(b.endedAt ?? '') || 0))

  const sessionRawTotal = corpusStats.rawSessionUserChars + corpusStats.rawSessionAssistantChars
  const sessionCompressionRatio = sessionRawTotal > 0
    ? Number((1 - corpusStats.condensedSessionChars / sessionRawTotal).toFixed(4))
    : 0

  if (opts.dryRun) {
    const dryReport = {
      mode: 'dry-run',
      generatedAt: new Date().toISOString(),
      config: { effort: opts.effort, l3Effort: opts.l3Effort, idleMinutes: opts.idleMinutes },
      corpusStats: {
        ...corpusStats,
        sessionCompressionRatio,
        effectiveModelCharsAfterCondense: corpusStats.rawRecordingChars + corpusStats.condensedSessionChars,
      },
      historicalBaseline: corpus.historicalBaseline,
    }
    console.log(JSON.stringify(dryReport, null, 2))
    store.close()
    if (!opts.keepDb) rmSync(tmpDir, { recursive: true, force: true })
    return
  }

  // Phase 2: Boot sanctioned DSH Cordis LLM stack
  const cordis = await bootCordisLlm(opts.dshPackages)
  store.updateSettings({
    provider: cordis.provider,
    model: cordis.model,
    extractionEffort: opts.effort,
    reasoningEffort: opts.l3Effort,
  })

  // Wrap telemetry with high-threshold circuit breaker so genuine benchmark completes cleanly,
  // while still verifying zero-delta / token counts transparently.
  const telemetry = createTelemetry({
    ctx: cordis.ctx,
    store,
    logger: quietLogger,
    circuitBreaker: {
      consecutiveZeroDeltaLimit: 100,
      rollingBackgroundTokenGuard: 20_000_000,
    },
  })

  const synthesis = createSynthesis({ store, telemetry, logger: quietLogger })
  const digester = createEpisodeDigester({ store, telemetry, logger: quietLogger })
  const core = createWorkbenchCore({ ctx: cordis.ctx, store, telemetry, capture, digester, synthesis, logger: quietLogger })

  const targetEpisodes = opts.limitEpisodes > 0
    ? chronologicalEpisodes.slice(0, opts.limitEpisodes)
    : chronologicalEpisodes

  const benchStartedAt = Date.now()
  const stage1Results = []
  const stage2Results = []
  const interpretationResults = []

  // Run episodes chronologically with batch-frozen L2 directory prefix (same policy as drainQueue)
  let frozenPrefix = null
  let prefixUses = 0
  let matterCountAtFreeze = 0
  const freezeBatchSize = 8
  let currentDay = null

  const refreshPrefix = () => renderFrozenDirectoryPrefix(store.compactL2Snapshot())

  console.error(`[bench] Starting live run: provider=${cordis.provider} model=${cordis.model} effort=${opts.effort} l3Effort=${opts.l3Effort} episodes=${targetEpisodes.length} stage2Mode=${opts.stage2Mode}`)

  for (let i = 0; i < targetEpisodes.length; i++) {
    const item = targetEpisodes[i]
    // On day rollover under daily or every-meeting mode, simulate end-of-day UI check
    if (currentDay && item.day && item.day !== currentDay && (opts.stage2Mode === 'daily' || opts.stage2Mode === 'every-meeting')) {
      const t0 = Date.now()
      try {
        const syn = await synthesis.synthesizeAttention({ triggerKind: 'ui_active_daily', pool: 'background' })
        stage2Results.push({ ok: true, trigger: 'ui_active_daily', day: currentDay, modelCalled: syn.modelCalled, skipped: syn.skipped ?? null, latencyMs: Date.now() - t0 })
        if (syn.modelCalled) console.error(`[bench]   Stage2 (day-end ${currentDay}): ranked=${syn.snapshot.payload.ranked.length} tokens=${syn.usage?.totalTokens ?? 0} ${Date.now() - t0}ms`)
      } catch (err) {
        stage2Results.push({ ok: false, trigger: 'ui_active_daily', day: currentDay, error: err?.code ?? err?.message })
        console.error(`[bench]   Stage2 FAILED (day-end ${currentDay}): ${err?.message ?? err}`)
      }
    }
    currentDay = item.day || currentDay

    if (!frozenPrefix || prefixUses >= freezeBatchSize) {
      frozenPrefix = refreshPrefix()
      matterCountAtFreeze = store.listMatters().length
      prefixUses = 0
    }

    const t0 = Date.now()
    try {
      const res = await digester.digestEpisode(item.episodeId, {
        taskId: `bench:${i + 1}`,
        pool: 'background',
        frozenPrefix,
      })
      prefixUses += 1
      if (store.listMatters().length >= matterCountAtFreeze + 3) {
        frozenPrefix = null
        prefixUses = 0
      }
      stage1Results.push({
        idx: i + 1,
        kind: item.kind,
        ok: true,
        skipped: Boolean(res.skipped),
        windows: res.windows,
        usefulDeltaCount: res.usefulDeltaCount,
        touchedMatters: res.touchedMatterIds.length,
        latencyMs: Date.now() - t0,
      })
      const agg = telemetry.status(store.settings())
      console.error(`[bench] [${i + 1}/${targetEpisodes.length}] ${item.kind} ok windows=${res.windows} delta=${res.usefulDeltaCount} matters=${store.listMatters().length} cumTokens=${agg.totalTokens} cacheHit=${(agg.providerCacheHitRate * 100).toFixed(1)}% ${Date.now() - t0}ms`)

      if (opts.stage2Mode === 'every-meeting' && item.kind === 'meeting' && res.usefulDeltaCount > 0) {
        const st0 = Date.now()
        try {
          const syn = await synthesis.synthesizeAttention({ triggerKind: 'meeting_ready', pool: 'background' })
          stage2Results.push({ ok: true, trigger: 'meeting_ready', episodeIdx: i + 1, modelCalled: syn.modelCalled, skipped: syn.skipped ?? null, latencyMs: Date.now() - st0 })
          if (syn.modelCalled) console.error(`[bench]   Stage2 (meeting #${i + 1}): ranked=${syn.snapshot.payload.ranked.length} tokens=${syn.usage?.totalTokens ?? 0} ${Date.now() - st0}ms`)
        } catch (err) {
          stage2Results.push({ ok: false, trigger: 'meeting_ready', episodeIdx: i + 1, error: err?.code ?? err?.message })
          console.error(`[bench]   Stage2 FAILED (meeting #${i + 1}): ${err?.message ?? err}`)
        }
      }
    } catch (err) {
      stage1Results.push({
        idx: i + 1,
        kind: item.kind,
        ok: false,
        code: err?.code ?? 'error',
        violations: err?.violations?.map((v) => v.code) ?? [],
        latencyMs: Date.now() - t0,
      })
      console.error(`[bench] [${i + 1}/${targetEpisodes.length}] ${item.kind} FAILED (${err?.code ?? 'err'}): ${err?.message ?? err}`)
    }
  }

  // Final Stage 2 L3 Attention Synthesis (explicit user open)
  {
    const t0 = Date.now()
    try {
      const syn = await synthesis.synthesizeAttention({ triggerKind: 'user_demand', pool: 'user', force: true })
      stage2Results.push({ ok: true, trigger: 'final_user_open', modelCalled: syn.modelCalled, skipped: syn.skipped ?? null, ranked: syn.snapshot?.payload?.ranked?.length ?? 0, excludedSummaryCount: syn.snapshot?.excludedSummary?.length ?? 0, consolidationHintsCount: syn.snapshot?.payload?.consolidationHints?.length ?? 0, latencyMs: Date.now() - t0 })
      console.error(`[bench] Final Stage2: ranked=${syn.snapshot?.payload?.ranked?.length ?? 0} excluded=${syn.snapshot?.excludedSummary?.length ?? 0} tokens=${syn.usage?.totalTokens ?? 0} ${Date.now() - t0}ms`)
    } catch (err) {
      stage2Results.push({ ok: false, trigger: 'final_user_open', error: err?.code ?? err?.message })
      console.error(`[bench] Final Stage2 FAILED: ${err?.message ?? err}`)
    }
  }

  // On-demand Matter Interpretations (top N matters)
  const topMatters = store.listMatters({ status: 'active' }).slice(0, opts.interpretations)
  for (const m of topMatters) {
    const t0 = Date.now()
    try {
      const pres = await synthesis.synthesizeMatterPresentation(m.matterId)
      interpretationResults.push({
        ok: true,
        cached: Boolean(pres.cached),
        optionsCount: pres.presentation?.payload?.interpretations?.length ?? 0,
        latencyMs: Date.now() - t0,
      })
      console.error(`[bench] Interpretation: options=${pres.presentation?.payload?.interpretations?.length ?? 0} ${Date.now() - t0}ms`)
    } catch (err) {
      interpretationResults.push({ ok: false, error: err?.code ?? err?.message, latencyMs: Date.now() - t0 })
    }
  }

  // Verify 0-LLM deterministic brief & 0-LLM user calibration
  const callsBeforeZeroLlm = telemetry.status(store.settings()).calls
  const briefRes = await core.brief('18:30')
  let calibrationVerified = false
  if (topMatters[0]) {
    const stance = core.decideFocus(topMatters[0].matterId, {
      operationId: 'bench:stance-1',
      choice: 'note',
      note: 'Benchmark calibration check (0-LLM)',
    })
    calibrationVerified = stance?.stance?.status === 'verified'
  }
  const callsAfterZeroLlm = telemetry.status(store.settings()).calls

  // Collect comprehensive anonymized metrics directly from SQLite tables
  const tel = telemetry.status(store.settings())
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const batchStats = db.prepare('SELECT status, COUNT(*) c FROM mem_batches GROUP BY status').all()
  const claimStats = db.prepare('SELECT status, COUNT(*) c FROM mem_claims GROUP BY status').all()
  const claimKindStats = db.prepare('SELECT claim_kind, COUNT(*) c FROM mem_claims GROUP BY claim_kind').all()
  const matterStats = db.prepare('SELECT lifecycle_status, COUNT(*) c FROM mem_matters GROUP BY lifecycle_status').all()
  const peopleCount = db.prepare('SELECT COUNT(*) c FROM mem_people').get().c
  const domainCount = db.prepare('SELECT COUNT(*) c FROM mem_domains').get().c
  const relationCount = db.prepare('SELECT COUNT(*) c FROM mem_relations').get().c
  const memEvidenceCount = db.prepare('SELECT COUNT(*) c FROM mem_evidence').get().c
  const retryCalls = db.prepare('SELECT COUNT(*) c FROM llm_usage_ledger WHERE retry_of IS NOT NULL').get().c
  const callsByStatus = db.prepare('SELECT status, COUNT(*) c FROM llm_usage_ledger GROUP BY status').all()
  const callsByTrigger = db.prepare(`
    SELECT trigger_kind, role, COUNT(*) calls,
      COALESCE(SUM(input_tokens),0) inputTokens,
      COALESCE(SUM(cache_read_tokens),0) cacheReadTokens,
      COALESCE(SUM(output_tokens),0) outputTokens,
      COALESCE(SUM(total_tokens),0) totalTokens,
      ROUND(AVG(latency_ms)) avgLatencyMs
    FROM llm_usage_ledger
    GROUP BY trigger_kind, role
    ORDER BY totalTokens DESC
  `).all()
  const multiSourceMatters = db.prepare(`
    SELECT COUNT(*) c FROM (
      SELECT me.owner_id, COUNT(DISTINCT ee.source_id) sc
      FROM mem_evidence me
      JOIN episodic_events ee ON ee.event_id = me.event_id
      WHERE me.owner_kind = 'matter'
      GROUP BY me.owner_id
      HAVING sc >= 2
    )
  `).get().c
  const claimsPerMatter = db.prepare(`
    SELECT ROUND(AVG(cnt), 2) avgClaims, MAX(cnt) maxClaims FROM (
      SELECT subject_id, COUNT(*) cnt FROM mem_claims WHERE subject_kind = 'matter' GROUP BY subject_id
    )
  `).get()
  const evidenceByAuthority = db.prepare(`
    SELECT ee.authority, COUNT(*) c
    FROM mem_evidence me
    JOIN episodic_events ee ON ee.event_id = me.event_id
    GROUP BY ee.authority
    ORDER BY c DESC
  `).all()
  db.close()

  const wallElapsedMs = Date.now() - benchStartedAt
  const histTotal = corpus.historicalBaseline.totalTokens || 1
  const histOutput = corpus.historicalBaseline.outputTokens || 1

  const report = {
    generatedAt: new Date().toISOString(),
    config: {
      provider: cordis.provider,
      model: cordis.model,
      extractionEffort: opts.effort,
      l3ReasoningEffort: opts.l3Effort,
      stage2Mode: opts.stage2Mode,
      idleMinutes: opts.idleMinutes,
      episodesRequested: targetEpisodes.length,
      episodesTotalInCorpus: chronologicalEpisodes.length,
      fullCorpus: targetEpisodes.length === chronologicalEpisodes.length,
    },
    wallElapsedMs,
    corpusStats: {
      ...corpusStats,
      sessionCompressionRatio,
      effectiveModelCharsAfterCondense: corpusStats.rawRecordingChars + corpusStats.condensedSessionChars,
    },
    tokenUsage: {
      ...tel,
      retryCalls,
      callsByStatus,
      callsByTrigger,
    },
    comparisonVsHistorical: {
      historicalTotalTokens: corpus.historicalBaseline.totalTokens,
      historicalInputTokens: corpus.historicalBaseline.inputTokens,
      historicalOutputTokens: corpus.historicalBaseline.outputTokens,
      v2TotalTokens: tel.totalTokens,
      v2UncachedInputTokens: tel.inputTokens,
      v2CacheReadTokens: tel.cacheReadTokens,
      v2OutputTokens: tel.outputTokens,
      totalTokenReductionPct: Number(((1 - tel.totalTokens / histTotal) * 100).toFixed(2)),
      totalTokenReductionFactor: tel.totalTokens > 0 ? Number((histTotal / tel.totalTokens).toFixed(1)) : null,
      outputTokenReductionPct: Number(((1 - tel.outputTokens / histOutput) * 100).toFixed(2)),
      outputTokenReductionFactor: tel.outputTokens > 0 ? Number((histOutput / tel.outputTokens).toFixed(1)) : null,
    },
    l2MemoryQuality: {
      domains: domainCount,
      mattersByStatus: matterStats,
      multiSourceMatters,
      people: peopleCount,
      claimsByStatus: claimStats,
      claimsByKind: claimKindStats,
      claimsPerMatter,
      relations: relationCount,
      verifiedVerbatimEvidenceLinks: memEvidenceCount,
      evidenceLinksByAuthority: evidenceByAuthority,
      batchesByStatus: batchStats,
    },
    pipelineExecution: {
      stage1Succeeded: stage1Results.filter((r) => r.ok).length,
      stage1Failed: stage1Results.filter((r) => !r.ok).length,
      stage1FailureCodes: stage1Results.filter((r) => !r.ok).map((r) => ({ idx: r.idx, kind: r.kind, code: r.code, violations: r.violations })),
      stage2Calls: stage2Results.filter((r) => r.ok && r.modelCalled).length,
      stage2Skipped: stage2Results.filter((r) => r.ok && !r.modelCalled).length,
      stage2Failed: stage2Results.filter((r) => !r.ok).length,
      interpretationsSucceeded: interpretationResults.filter((r) => r.ok).length,
      zeroLlmBriefMode: briefRes.mode,
      zeroLlmCalibrationVerified: calibrationVerified,
      zeroLlmExtraCalls: callsAfterZeroLlm - callsBeforeZeroLlm,
    },
  }

  const outJson = JSON.stringify(report, null, 2)
  if (opts.out) writeFileSync(resolve(opts.out), outJson + '\n')
  console.log(outJson)

  await core.stop()
  store.close()
  await cordis.ctx.stop?.()
  if (!opts.keepDb) rmSync(tmpDir, { recursive: true, force: true })
  process.exit(0)
}

main().catch((err) => {
  console.error('[bench] FATAL:', err)
  process.exit(1)
})
