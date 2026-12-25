#!/usr/bin/env node
/**
 * h20-novamem-regen-worker.mjs
 *
 * 在 H20 算力节点（localhost:10010 vLLM）上以每命名空间独立可断点续跑 SQLite 执行 novaMemory v2.2
 * 真实 RollingPatchEngine（wireMode='l2_only' / patch/2, model='v22-16k', repetition_penalty=1.05）全量重建。
 */

import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  EpisodicStore,
  RollingPatchEngine,
  SemanticStore,
  readRollingHealthSummary,
} from '../core/novamemory-core.mjs'
import { openNovaMemoryDatabase } from './sqlite-compat.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const VLLM_URL = process.env.VLLM_URL || 'http://127.0.0.1:10010/v1/chat/completions'
const L2_MODEL = process.env.L2_MODEL || 'v22-16k'

function argVal(flag, fallback = '') {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && process.argv[idx + 1] ? String(process.argv[idx + 1]) : fallback
}

const INPUT_PATH = argVal('--input')
const OUT_PATH = argVal('--out')
const GROUP = argVal('--group', 'all')
const CONCURRENCY = Math.max(1, Number(argVal('--concurrency', '1')) || 1)
const CHECKPOINT_DIR = argVal('--checkpoint-dir', '')
const MAX_SECONDS = Math.max(0, Number(argVal('--max-seconds', '0')) || 0)
const PACK_ONLY = process.argv.includes('--pack-only')
const GLOBAL_STARTED = Date.now()

function budgetExhausted() {
  return MAX_SECONDS > 0 && (Date.now() - GLOBAL_STARTED) / 1000 >= MAX_SECONDS
}

if (!INPUT_PATH || !OUT_PATH) {
  console.error('Usage: node h20-novamem-regen-worker.mjs --input <jsonl.gz> --out <sqlite.gz> [--group assistant|workspaces|all] [--concurrency 1] [--checkpoint-dir /tmp/dir] [--max-seconds 3000] [--pack-only]')
  process.exit(1)
}

const SYSTEM_PROMPT = readFileSync(join(THIS_DIR, '..', 'assets', 'rolling_ddd_patch_l2only_system.md'), 'utf8').trim()

async function callVllmL2(prompt, { systemPrompt = SYSTEM_PROMPT, temperature = 0, maxTokens = 4096 } = {}) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const resp = await fetch(VLLM_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: L2_MODEL,
          messages: [
            { role: 'system', content: systemPrompt || SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
          temperature: temperature ?? 0,
          max_tokens: maxTokens || 4096,
          repetition_penalty: 1.05,
        }),
        signal: AbortSignal.timeout(360_000),
      })
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '')
        throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 300)}`)
      }
      const json = await resp.json()
      const text = json?.choices?.[0]?.message?.content
      if (typeof text !== 'string') throw new Error('vLLM returned empty choices[0].message.content')
      return text
    } catch (err) {
      lastErr = err
      console.warn(`[vllm] attempt ${attempt + 1} failed: ${err?.message ?? err}`)
      if (attempt < 2) await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
    }
  }
  throw lastErr
}

function loadEventsByNamespace(inputPath, group) {
  const raw = gunzipSync(readFileSync(inputPath)).toString('utf8')
  const byNs = new Map()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const rec = JSON.parse(line)
    const ns = String(rec.namespace || '')
    if (!ns) continue
    if (group === 'assistant' && ns !== 'assistant:workbench') continue
    if (group === 'workspaces' && ns === 'assistant:workbench') continue
    let list = byNs.get(ns)
    if (!list) {
      list = []
      byNs.set(ns, list)
    }
    list.push(rec.event)
  }
  return byNs
}

async function processNamespace(ns, events, workDir, logFile) {
  const safeName = ns.replace(/[^A-Za-z0-9._-]/g, '_')
  const dbPath = join(workDir, `${safeName}.sqlite`)
  const db = openNovaMemoryDatabase(dbPath)
  const episodic = new EpisodicStore(db)
  const semantic = new SemanticStore(db)

  const log = (msg) => {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`
    console.log(line)
    if (logFile) {
      try { appendFileSync(logFile, `${line}\n`) } catch { /* ignore */ }
    }
  }

  // 1) 幂等写入全部 L1 事件（断点续跑时已存在事件自动跳过）
  let inserted = 0
  db.transaction(() => {
    for (const ev of events) {
      const existing = db.prepare(
        'SELECT event_id FROM episodic_events WHERE session_id = ? AND source_event_id = ? LIMIT 1',
      ).get(ev.sessionId, ev.sourceEventId)
      if (existing?.event_id) continue
      const res = episodic.appendEvent({
        sessionId: ev.sessionId,
        taskKey: ns,
        sourceEventId: ev.sourceEventId,
        ...(ev.sourceSeq !== undefined && ev.sourceSeq !== null ? { sourceSeq: Number(ev.sourceSeq) } : {}),
        eventType: ev.eventType,
        producer: ev.producer,
        ...(ev.role ? { role: ev.role } : {}),
        content: ev.content,
        ...(ev.correlationId ? { correlationId: ev.correlationId } : {}),
        authority: ev.authority,
        metadata: ev.metadata ?? {},
        observedAt: Number(ev.observedAt),
      })
      if (res.inserted) inserted += 1
    }
  })()

  // 2) 运行真实 RollingPatchEngine (wireMode='l2_only' / patch/2) 直到完全排空
  const rolling = new RollingPatchEngine({
    db,
    semantic,
    taskKey: ns,
    caller: (prompt, opts) => callVllmL2(prompt, opts),
    systemPrompt: SYSTEM_PROMPT,
    wireMode: 'l2_only',
    budgetTokens: 16_384,
    prevDddMaxTokens: 6_144,
    maxRepairRetries: 1,
    maxConsecutiveWindowFailures: 3,
    allowReset: false,
  })

  const started = Date.now()
  let totalRepairs = 0
  let pausedByBudget = false
  const initH = readRollingHealthSummary(db, ns)
  if (PACK_ONLY) {
    log(`[PACK_CHECK] ${ns}: events=${events.length} rounds=${initH.round_index} pending=${initH.pending_events} fails=${initH.failed_windows}`)
  } else if (initH.pending_events === 0) {
    log(`[ALREADY_DONE] ${ns}: events=${events.length} rounds=${initH.round_index} pending=0 fails=${initH.failed_windows}`)
  } else if (budgetExhausted()) {
    pausedByBudget = true
    log(`[SKIP_BUDGET] ${ns}: events=${events.length} initRound=${initH.round_index} pending=${initH.pending_events}`)
  } else {
    log(`[START] ${ns}: total=${events.length} newlyInserted=${inserted} initRound=${initH.round_index} pending=${initH.pending_events}`)

    for (let step = 0; step < 2000; step += 1) {
      if (budgetExhausted()) {
        pausedByBudget = true
        break
      }
      const res = await rolling.stepOnce()
      if (!res.advanced) {
        if (res.heldFailure) {
          log(`[WARN] ${ns} held failure: ${res.failureReason}`)
          continue
        }
        break
      }
      totalRepairs += Number(res.repairAttempts ?? 0)
      const h = readRollingHealthSummary(db, ns)
      log(
        `[${ns}] round=${h.round_index} pending=${h.pending_events} ops=${res.opCount} claims=${res.sync?.claims ?? '?'} inTok=${res.inputTokens} outTok=${res.outputTokens} ms=${res.elapsedMs}`,
      )
    }
  }

  const health = readRollingHealthSummary(db, ns)
  const counts = {
    entities: db.prepare('SELECT COUNT(*) AS n FROM sem_entities WHERE task_key = ?').get(ns)?.n ?? 0,
    instances: db.prepare('SELECT COUNT(*) AS n FROM sem_instances WHERE entity_id IN (SELECT entity_id FROM sem_entities WHERE task_key = ?)').get(ns)?.n ?? 0,
    claims: db.prepare('SELECT COUNT(*) AS n FROM sem_claims WHERE task_key = ?').get(ns)?.n ?? 0,
    evidence: db.prepare('SELECT COUNT(*) AS n FROM sem_evidence WHERE event_id IN (SELECT event_id FROM episodic_events WHERE task_key = ?)').get(ns)?.n ?? 0,
  }
  const tag = health.pending_events === 0 ? 'DONE' : (pausedByBudget ? 'PAUSED' : 'STOPPED')
  if (!PACK_ONLY) {
    log(
      `[${tag}] ${ns}: events=${events.length} rounds=${health.round_index} pending=${health.pending_events} entities=${counts.entities} instances=${counts.instances} claims=${counts.claims} ev=${counts.evidence} fails=${health.failed_windows} repairs=${totalRepairs} elapsed=${Math.round((Date.now() - started) / 1000)}s`,
    )
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  return { ns, dbPath, health, counts, complete: health.pending_events === 0 }
}

function mergeNamespaceDbs(results, outSqlitePath) {
  const merged = openNovaMemoryDatabase(outSqlitePath)
  const tablesInOrder = [
    'sessions',
    'episodic_events',
    'episodes',
    'episode_events',
    'event_relations',
    'current_task_state',
    'sem_domains',
    'sem_entities',
    'sem_instances',
    'sem_claims',
    'sem_relations',
    'sem_evidence',
    'sem_rolling_state',
    'sem_rolling_rounds',
    'sem_rolling_failures',
  ]
  merged.exec('PRAGMA foreign_keys = OFF')
  for (const r of results) {
    merged.exec(`ATTACH DATABASE '${r.dbPath.replace(/'/g, "''")}' AS src`)
    merged.exec('BEGIN IMMEDIATE')
    try {
      for (const tbl of tablesInOrder) {
        const exists = merged.prepare("SELECT 1 FROM src.sqlite_master WHERE type='table' AND name=? LIMIT 1").get(tbl)
        if (!exists) continue
        const cols = merged.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name)
        const colSql = cols.map((c) => `"${c}"`).join(', ')
        const orderClause = tbl === 'episodic_events' ? ' ORDER BY rowid ASC' : ''
        merged.exec(`INSERT OR REPLACE INTO main."${tbl}" (${colSql}) SELECT ${colSql} FROM src."${tbl}"${orderClause}`)
      }
      merged.exec('COMMIT')
    } catch (err) {
      merged.exec('ROLLBACK')
      throw err
    } finally {
      merged.exec('DETACH DATABASE src')
    }
  }
  // Remap through_rowid to the merged DB's actual episodic_events.rowid per namespace
  merged.exec(`
    UPDATE sem_rolling_state
       SET through_rowid = COALESCE(
         (SELECT e.rowid
            FROM episodic_events e
           WHERE e.task_key = sem_rolling_state.task_key
             AND e.event_id = sem_rolling_state.through_event_id
           LIMIT 1),
         through_rowid
       )
     WHERE through_event_id IS NOT NULL AND through_event_id != ''
  `)
  merged.exec('PRAGMA foreign_keys = ON')
  merged.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  merged.close()
}

async function runPool(items, concurrency, fn) {
  const out = []
  let idx = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const item = items[idx++]
      out.push(await fn(item))
    }
  })
  await Promise.all(workers)
  return out
}

async function main() {
  const t0 = Date.now()
  const byNs = loadEventsByNamespace(INPUT_PATH, GROUP)
  const entries = [...byNs.entries()].sort((a, b) => b[1].length - a[1].length)
  const workDir = CHECKPOINT_DIR || join(dirname(OUT_PATH), `work_${GROUP}`)
  mkdirSync(workDir, { recursive: true })
  const logFile = join(workDir, `progress_${GROUP}.log`)
  console.log(`[worker] group=${GROUP} namespaces=${entries.length} concurrency=${CONCURRENCY} maxSeconds=${MAX_SECONDS} packOnly=${PACK_ONLY} model=${L2_MODEL} workDir=${workDir}`)

  const results = await runPool(entries, PACK_ONLY ? 1 : CONCURRENCY, ([ns, evs]) => processNamespace(ns, evs, workDir, logFile))

  const remaining = results.filter((r) => !r.complete)
  const totalPending = remaining.reduce((sum, r) => sum + Number(r.health?.pending_events ?? 0), 0)
  const statusObj = {
    group: GROUP,
    updatedAt: new Date().toISOString(),
    elapsedSec: Math.round((Date.now() - t0) / 1000),
    allComplete: remaining.length === 0,
    remainingNamespaces: remaining.length,
    totalPending,
    namespaces: results.map((r) => ({
      ns: r.ns,
      rounds: r.health.round_index,
      pending: r.health.pending_events,
      fails: r.health.failed_windows,
      entities: r.counts.entities,
      claims: r.counts.claims,
    })),
  }
  writeFileSync(join(workDir, `status_${GROUP}.json`), JSON.stringify(statusObj, null, 2))

  if (remaining.length > 0) {
    console.log(`[worker] CHECKPOINT_PAUSED group=${GROUP} elapsed=${statusObj.elapsedSec}s remainingNamespaces=${remaining.length} totalPending=${totalPending}`)
    for (const nsInfo of statusObj.namespaces) {
      console.log(`  ${nsInfo.ns}: rounds=${nsInfo.rounds} pending=${nsInfo.pending} claims=${nsInfo.claims} fails=${nsInfo.fails}`)
    }
    if (PACK_ONLY) {
      throw new Error(`Cannot pack group=${GROUP}: ${remaining.length} namespaces still have ${totalPending} pending events`)
    }
    return
  }

  const mergedPath = join(dirname(OUT_PATH), `merged_${GROUP}.sqlite`)
  mkdirSync(dirname(OUT_PATH), { recursive: true })
  rmSync(mergedPath, { force: true })
  rmSync(`${mergedPath}-wal`, { force: true })
  rmSync(`${mergedPath}-shm`, { force: true })
  mergeNamespaceDbs(results, mergedPath)

  const gz = gzipSync(readFileSync(mergedPath), { level: 6 })
  writeFileSync(OUT_PATH, gz)
  writeFileSync(join(workDir, `merged_${GROUP}.sqlite.gz`), gz)
  console.log(`[worker] ALL DONE group=${GROUP} in ${Math.round((Date.now() - t0) / 1000)}s -> ${OUT_PATH} (${(gz.length / 1024 / 1024).toFixed(2)} MB gz)`)
}

main().catch((err) => {
  console.error('[worker] FATAL:', err)
  process.exit(1)
})
