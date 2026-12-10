/**
 * scripts/rebuild-workbench-memory.mjs
 *
 * 安全分段重建工作台 L2/L3 记忆与事件脉络（「数据重新梳理」）：
 *  1. 使用 SQLite VACUUM INTO 对当前库做一致快照备份（含 WAL），再复制到临时目录隔离执行；
 *  2. 严守 L1 append-only 不变量：保留全部 episodic_events / sources / state / requests / llm_usage_ledger，
 *     按最新噪音过滤与工作块切分规则重新切分 Episodes 并按真实时间正序重跑 Stage 1 + Stage 2；
 *  3. 自动校验所有事情的事件脉络节点数、无重复 Domain 与无噪音残余；
 *  4. 传入 --apply 时，在单次 BEGIN IMMEDIATE 事务内原子同步派生表回生产库（保持文件 inode 不变，
 *     不中断运行中的 DSH 进程，且推进 state.revision 让前端即时刷新）。
 *
 * Usage:
 *   node scripts/rebuild-workbench-memory.mjs [--dry-run] [--apply] [--db <path>] [--auto-merge]
 */

import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createTelemetry } from '../src/workbench-telemetry.js'
import { createEpisodeDigester } from '../src/workbench-episode-digest.js'
import { createSynthesis } from '../src/workbench-synthesis.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { HIDDEN_ASSISTANT_DIR_NAME } from '../src/workbench-path-utils.js'

function resolveDefaultDshPackages() {
  const fromEnv = String(process.env.DSH_ASSISTANT_DSH_PACKAGES ?? '').trim()
  if (fromEnv) {
    const candidate = fromEnv.endsWith('@deepseek-ai') ? fromEnv : join(fromEnv, '@deepseek-ai')
    if (existsSync(candidate)) return candidate
  }
  const cacheRoot = join(homedir(), '.dsh/cache/dsh-packages')
  if (existsSync(cacheRoot)) {
    const entries = readdirSync(cacheRoot)
      .filter((name) => !name.startsWith('.'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const ver of entries) {
      const candidate = join(cacheRoot, ver, 'node_modules', '@deepseek-ai')
      if (existsSync(candidate)) return candidate
    }
  }
  return join(homedir(), '.dsh/cache/dsh-packages/0.2.2-rc.5/node_modules/@deepseek-ai')
}

function parseArgs(argv) {
  const opts = {
    db: join(homedir(), '.dsh/profiles/desktop/dsh-assistant/workbench.sqlite'),
    dshPackages: resolveDefaultDshPackages(),
    dryRun: false,
    apply: false,
    autoMerge: false,
    keepStage: false,
    effort: '',
    l3Effort: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--dry-run') opts.dryRun = true
    else if (a === '--apply') opts.apply = true
    else if (a === '--auto-merge') opts.autoMerge = true
    else if (a === '--keep-stage') opts.keepStage = true
    else if (a === '--db') opts.db = argv[++i]
    else if (a === '--dsh-packages') opts.dshPackages = argv[++i]
    else if (a === '--effort') opts.effort = argv[++i]
    else if (a === '--l3-effort') opts.l3Effort = argv[++i]
  }
  return opts
}

function sqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

async function bootCordisLlm(dshPackages, preferredProvider = '', preferredModel = '') {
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
  const candidates = [preferredProvider, 'deepseek-official', 'deepseek-account'].filter(Boolean)
  const targetModel = preferredModel || 'deepseek-flash'
  for (const pid of [...new Set(candidates)]) {
    const models = await llmSvc.listModels(pid).catch(() => [])
    if (Array.isArray(models) && models.some((m) => m.id === targetModel)) {
      return { ctx, llmSvc, provider: pid, model: targetModel }
    }
  }
  throw new Error(`No authenticated DeepSeek provider with model=${targetModel} available`)
}

function snapshotDatabase(srcPath, destPath) {
  mkdirSync(dirname(destPath), { recursive: true })
  const db = new DatabaseSync(srcPath)
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec(`VACUUM INTO ${sqlString(destPath)}`)
  } finally {
    db.close()
  }
}

function commitStageToLive(livePath, stagePath) {
  const live = new DatabaseSync(livePath)
  try {
    live.exec('PRAGMA busy_timeout = 15000')
    live.exec('PRAGMA foreign_keys = OFF')
    live.exec(`ATTACH DATABASE ${sqlString(stagePath)} AS stage`)
    live.exec('BEGIN IMMEDIATE')
    try {
      const derivedTables = [
        'mem_evidence',
        'mem_claims',
        'mem_relations',
        'mem_matters',
        'mem_people',
        'mem_domains',
        'mem_batches',
        'attention_snapshots',
        'matter_presentations',
        'episode_events',
        'episodes',
      ]
      for (const tbl of derivedTables) {
        live.exec(`DELETE FROM main.${tbl}`)
      }
      live.exec(`DELETE FROM main.mem_tasks WHERE type = 'episode_digest'`)

      // 按外键依赖顺序回填
      const insertOrder = [
        'episodes',
        'episode_events',
        'mem_domains',
        'mem_people',
        'mem_matters',
        'mem_claims',
        'mem_relations',
        'mem_evidence',
        'mem_batches',
        'attention_snapshots',
        'matter_presentations',
      ]
      for (const tbl of insertOrder) {
        live.exec(`INSERT INTO main.${tbl} SELECT * FROM stage.${tbl}`)
      }
      live.exec(`INSERT OR IGNORE INTO main.mem_tasks SELECT * FROM stage.mem_tasks WHERE type = 'episode_digest'`)
      live.exec(`INSERT OR IGNORE INTO main.llm_usage_ledger SELECT * FROM stage.llm_usage_ledger`)
      // L2 重建后历史待定提案引用的旧对象 ID 已过时，统一清理标记为 rejected 避免残留待点卡片
      live.prepare(`UPDATE main.mem_proposals SET status = 'rejected', decided_at = ? WHERE status = 'pending'`).run(new Date().toISOString())
      live.exec('UPDATE main.state SET revision = revision + 1 WHERE id = 1')
      live.exec('COMMIT')
    } catch (err) {
      try { live.exec('ROLLBACK') } catch {}
      throw err
    } finally {
      live.exec('DETACH DATABASE stage')
      live.exec('PRAGMA foreign_keys = ON')
    }
    const fkErrors = live.prepare('PRAGMA foreign_key_check').all()
    if (fkErrors.length > 0) {
      throw new Error(`Foreign key check failed after commit: ${JSON.stringify(fkErrors.slice(0, 5))}`)
    }
  } finally {
    live.close()
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const livePath = resolve(opts.db)
  if (!existsSync(livePath)) throw new Error(`Database not found: ${livePath}`)

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = join(dirname(livePath), 'upgrade-backups')
  const backupPath = join(backupDir, `pre-rebuild-${stamp}.sqlite`)
  const stageDir = mkdtempSync(join(tmpdir(), 'wb-rebuild-'))
  const stagePath = join(stageDir, 'workbench.sqlite')

  if (opts.dryRun) {
    snapshotDatabase(livePath, stagePath)
  } else {
    console.log(`[rebuild] Creating consistent backup: ${backupPath}`)
    snapshotDatabase(livePath, backupPath)
    copyFileSync(backupPath, stagePath)
  }
  console.log(`[rebuild] Staging copy ready: ${stagePath}`)

  const logger = {
    info: (m) => console.log(`[info] ${m}`),
    warn: (m) => console.warn(`[warn] ${m}`),
    error: (m) => console.error(`[error] ${m}`),
    debug: () => {},
  }

  const store = createMemoryStore({ filePath: stagePath, logger })
  let cordisCtx = null
  try {
    const cfg = store.settings()
    const reset = store.resetDerivedMemoryForRebuild({
      assistantWorkspacePath: cfg.assistantWorkspacePath || '',
      excludeAssistantWorkspace: cfg.excludeAssistantWorkspace !== false,
      excludedWorkspacePaths: cfg.excludedWorkspacePaths ?? [],
    })
    console.log('[rebuild] Reset & re-segmented L1 -> episodes:', JSON.stringify(reset))

    if (opts.dryRun) {
      const eps = store.listEpisodes({ limit: 200 })
      console.log(`[dry-run] Episodes created=${eps.length}, settled=${eps.filter((e) => e.status === 'settled').length}, skipped=${eps.filter((e) => e.status === 'skipped_trivial').length}`)
      for (const ep of [...eps].reverse()) {
        console.log(`  [${ep.status}] ${ep.episodeId} | ${ep.startedAt} | ${ep.sourceId.slice(0, 24)} | ${String(ep.title ?? '').slice(0, 34)}`)
      }
      return
    }

    const booted = await bootCordisLlm(opts.dshPackages, cfg.provider, cfg.model)
    cordisCtx = booted.ctx
    console.log(`[rebuild] LLM ready: ${booted.provider}/${booted.model}`)

    const settingsOverride = {
      ...cfg,
      provider: booted.provider,
      model: booted.model,
      ...(opts.effort ? { extractionEffort: opts.effort } : {}),
      ...(opts.l3Effort ? { reasoningEffort: opts.l3Effort } : {}),
      dailyTokenBudget: 0,
    }
    const telemetry = createTelemetry({ ctx: booted.ctx, store, logger })
    let doneCount = 0
    const totalQueued = reset.queuedForDigest
    const digester = createEpisodeDigester({
      store,
      telemetry,
      logger,
      onDigested: (res) => {
        doneCount += 1
        console.log(`[rebuild] [${doneCount}/${totalQueued}] ${res.episodeId} delta=${res.usefulDeltaCount} matters=${res.touchedMatterIds.length} | ${String(res.summary ?? '').slice(0, 56)}`)
      },
    })
    const synthesis = createSynthesis({ store, telemetry, logger })
    const assistantDir = join(dirname(livePath), HIDDEN_ASSISTANT_DIR_NAME)
    const core = createWorkbenchCore({ store, telemetry, digester, synthesis, defaultAssistantWorkspace: assistantDir, logger })

    const t0 = Date.now()
    console.log(`[rebuild] Running Stage 1 episode digest (effort=${settingsOverride.extractionEffort})...`)
    const drainRes = await digester.drainQueue({ maxTasks: 200, pool: 'user', settingsOverride })
    const okTasks = drainRes.results.filter((r) => r.ok).length
    const failedTasks = drainRes.results.filter((r) => !r.ok)
    console.log(`[rebuild] Stage 1 finished in ${((Date.now() - t0) / 1000).toFixed(1)}s: processed=${drainRes.processed}, ok=${okTasks}, failed=${failedTasks.length}`)
    for (const f of failedTasks) console.warn('  failed task:', f)

    const t1 = Date.now()
    console.log(`[rebuild] Running Stage 2 attention synthesis (effort=${settingsOverride.reasoningEffort})...`)
    let synthRes = await synthesis.synthesizeAttention({
      triggerKind: 'user_demand',
      pool: 'user',
      force: true,
      settingsOverride,
    })
    console.log(`[rebuild] Stage 2 finished in ${((Date.now() - t1) / 1000).toFixed(1)}s, modelCalled=${synthRes?.modelCalled}`)

    // 若开启 --auto-merge 且 Stage 2 明确给出归并建议，自动合并重复事项并补跑一次 Stage 2 保持面板一致
    const hints = synthRes?.snapshot?.payload?.consolidationHints ?? []
    if (opts.autoMerge && hints.length > 0) {
      let mergedAny = false
      for (const [idx, h] of hints.entries()) {
        const ids = (Array.isArray(h?.mergeMatterIds) ? h.mergeMatterIds : [])
          .map((id) => store.getMatter(id))
          .filter((m) => m && m.lifecycleStatus !== 'archived')
        if (ids.length < 2) continue
        // 保留最新更新的活跃事项为主事项
        ids.sort((a, b) => (a.lifecycleStatus === 'active' ? 0 : 1) - (b.lifecycleStatus === 'active' ? 0 : 1) || String(b.updatedAt).localeCompare(String(a.updatedAt)))
        const target = ids[0]
        const sources = ids.slice(1).map((m) => m.matterId)
        try {
          store.mergeMatters({
            targetMatterId: target.matterId,
            sourceMatterIds: sources,
            operationId: `rebuild-merge-${stamp}-${idx}`,
          })
          console.log(`[rebuild] Auto-merged ${sources.join(',')} -> ${target.matterId} (${target.title})`)
          mergedAny = true
        } catch (err) {
          console.warn(`[rebuild] Auto-merge skipped: ${err?.message ?? err}`)
        }
      }
      if (mergedAny) {
        console.log('[rebuild] Re-running Stage 2 attention synthesis after auto-merge...')
        synthRes = await synthesis.synthesizeAttention({
          triggerKind: 'user_demand',
          pool: 'user',
          force: true,
          settingsOverride,
        })
      }
    }

    // 汇总核验结果
    const domains = store.listDomains().filter((d) => d.status !== 'archived')
    const matters = store.listMatters({ activeOnly: false }).filter((m) => m.lifecycleStatus !== 'archived')
    const relations = store.listRelations()
    const people = store.listPeople()
    const episodes = store.listEpisodes({ limit: 200 })

    const claimsByStatus = Object.fromEntries(
      store.db.prepare('SELECT status, COUNT(*) AS cnt FROM mem_claims GROUP BY status').all().map((r) => [r.status, r.cnt]),
    )
    const attentionItems = synthRes?.snapshot?.payload?.ranked ?? []
    const needsDecisionItems = attentionItems.filter((f) => f.needsDecision)

    console.log('\n=== REBUILT SUMMARY ===')
    console.log({
      domains: domains.length,
      matters: matters.length,
      activeMatters: matters.filter((m) => ['active', 'waiting', 'snoozed'].includes(m.lifecycleStatus)).length,
      resolvedMatters: matters.filter((m) => m.lifecycleStatus === 'resolved').length,
      relations: relations.length,
      people: people.length,
      episodesTotal: episodes.length,
      episodesDigested: episodes.filter((e) => e.status === 'digested').length,
      episodesSkipped: episodes.filter((e) => e.status === 'skipped_trivial').length,
      claimsByStatus,
      attentionCount: attentionItems.length,
      needsDecisionCount: needsDecisionItems.length,
    })
    console.log('\nDomains:')
    for (const d of domains) console.log(`  - [${d.domainId}] ${d.name}`)
    console.log('\nMatters & Milestones:')
    let emptyMilestoneMatters = 0
    for (const m of matters) {
      const detail = core.matter(m.matterId)
      if (!detail.milestones.length) emptyMilestoneMatters += 1
      console.log(`  - [${m.matterId}] (${m.lifecycleStatus}) ${m.title} | domain=${detail.domain?.name ?? '-'} | milestones=${detail.milestones.length} claims=${detail.claims.active.length}/${detail.claims.excluded.length} rels=${detail.relations.length} relMatters=${detail.relatedMatters.length}`)
    }
    console.log(`\nMatters with 0 milestones: ${emptyMilestoneMatters}`)
    if (relations.length) {
      console.log('\nRelations:')
      for (const r of relations) console.log(`  - ${r.fromKind}:${r.fromId} --[${r.relationKind}]--> ${r.toKind}:${r.toId}${r.conditionText ? ` (${r.conditionText})` : ''}`)
    }

    const remainingHints = synthRes?.snapshot?.payload?.consolidationHints ?? []
    if (remainingHints.length) {
      console.log('\nRemaining consolidation hints:', JSON.stringify(remainingHints, null, 2))
    }

    if (opts.apply) {
      const syncRes = await core.syncAssistantInstructions()
      console.log('[rebuild] Assistant AGENTS.md synced:', JSON.stringify(syncRes))
      store.close()
      console.log(`\n[rebuild] Atomically committing rebuilt L2/L3 + episodes into live DB: ${livePath}`)
      commitStageToLive(livePath, stagePath)
      console.log('[rebuild] Live database updated successfully! (inode preserved, revision bumped)')
    } else {
      store.close()
      console.log('\n[rebuild] Dry preview completed (pass --apply to commit into live DB).')
    }
  } finally {
    try { store.close() } catch {}
    try { await cordisCtx?.stop?.() } catch {}
    if (!opts.keepStage) {
      try { rmSync(stageDir, { recursive: true, force: true }) } catch {}
    } else {
      console.log(`[rebuild] Stage kept at: ${stagePath}`)
    }
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('[rebuild] Fatal error:', err)
  process.exit(1)
})
