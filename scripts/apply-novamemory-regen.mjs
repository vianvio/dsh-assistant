#!/usr/bin/env node
/**
 * scripts/apply-novamemory-regen.mjs
 *
 * 将 H20 算力节点产出的 regenerated SQLite（assistant.sqlite.gz + workspaces.sqlite.gz）
 * 原子合入本机星河启智正在运行的 novamemory.sqlite：
 *  1. 先对现网库做 VACUUM INTO 一致备份；
 *  2. 仅替换产物中包含的命名空间（保留未重建的新增实时命名空间及其干净 L2 状态不被破坏）；
 *  3. 暂存重建期间在被替换命名空间内新到达的实时事件（observed_at > maxSourceObservedAt），
 *     合入完成后按时间正序通过 /ingest 追加到尾部零丢失；
 *  4. 在单一 BEGIN IMMEDIATE 事务中完成删除、按 rowid 顺序写入、重映射 sem_rolling_state.through_rowid、
 *     恢复 episodic_events append-only 触发器与重建 FTS5 索引（完整保留 dsh_plugin_kv 与 dsh_session_cursors）；
 *  5. 通知运行中星河启智刷新引擎缓存（免重启热生效），并验证所有重建命名空间 pending=0（追加实时事件前）。
 *
 * Usage:
 *   node scripts/apply-novamemory-regen.mjs <artifactDir> [--base-url http://127.0.0.1:65492/plugins/novamemory]
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const NM_DB = process.env.NM_DB || '/Users/vian/sciverse/profiles/desktop/dsh-plugin-novamemory/novamemory.sqlite'
const BASE_URL = (() => {
  const i = process.argv.indexOf('--base-url')
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : (process.env.NM_BASE_URL || 'http://127.0.0.1:65492/plugins/novamemory')
})()
const ARTIFACT_DIR = process.argv[2]

if (!ARTIFACT_DIR || !existsSync(ARTIFACT_DIR)) {
  console.error('Usage: node scripts/apply-novamemory-regen.mjs <collected-job-dir>')
  process.exit(1)
}

function findSqliteGzFiles(dir) {
  const found = []
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.name.endsWith('.sqlite.gz')) found.push(p)
    }
  }
  walk(dir)
  return found.sort()
}

function hasTable(db, name, schema = 'main') {
  return Boolean(
    db.prepare(`SELECT 1 FROM "${schema}".sqlite_master WHERE type='table' AND name=? LIMIT 1`).get(name),
  )
}

async function main() {
  const gzFiles = findSqliteGzFiles(resolve(ARTIFACT_DIR))
  if (!gzFiles.length) throw new Error(`未在 ${ARTIFACT_DIR} 找到 *.sqlite.gz 产物`)
  console.log('[apply] 发现产物:', gzFiles)

  // 1) 解压产物到临时目录，校验完整性、收集被替换命名空间及最大时间戳
  const workDir = join(tmpdir(), `novamem-apply-${Date.now()}`)
  mkdirSync(workDir, { recursive: true })
  const srcDbs = []
  const regenNamespaces = new Set()
  let maxSourceObservedAt = 0

  try {
    for (let i = 0; i < gzFiles.length; i += 1) {
      const outPath = join(workDir, `part_${i}.sqlite`)
      writeFileSync(outPath, gunzipSync(readFileSync(gzFiles[i])))
      const probe = new DatabaseSync(outPath, { readOnly: true })
      const ic = probe.prepare('PRAGMA integrity_check').get()?.integrity_check
      if (ic !== 'ok') throw new Error(`part_${i} integrity_check failed: ${ic}`)
      const m = probe.prepare('SELECT MAX(observed_at) AS mx, COUNT(*) AS evs FROM episodic_events').get()
      const c = probe.prepare('SELECT COUNT(*) AS n FROM sem_claims').get()
      const r = probe.prepare('SELECT COUNT(*) AS n FROM sem_rolling_rounds').get()
      const nsRows = probe.prepare('SELECT DISTINCT task_key FROM episodic_events').all()
      for (const row of nsRows) {
        if (row.task_key) regenNamespaces.add(String(row.task_key))
      }
      if (Number(m?.mx) > maxSourceObservedAt) maxSourceObservedAt = Number(m.mx)
      console.log(`[apply] part_${i}: namespaces=${nsRows.length} events=${m?.evs}, rounds=${r?.n}, claims=${c?.n}`)
      probe.close()
      srcDbs.push(outPath)
    }

    const nsList = [...regenNamespaces].sort()
    if (!nsList.length) throw new Error('产物中未找到任何命名空间')
    console.log(`[apply] 待原子替换命名空间 (${nsList.length} 个):`, nsList.join(', '))
    console.log(`[apply] 产物最大时间戳 cutoff=${maxSourceObservedAt} (${new Date(maxSourceObservedAt * 1000).toISOString()})`)

    // 2) 备份现网库
    const backupDir = join(dirname(NM_DB), 'backups')
    mkdirSync(backupDir, { recursive: true })
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const backupPath = join(backupDir, `novamemory.pre-apply-${ts}.sqlite`)
    const db = new DatabaseSync(NM_DB)
    db.exec('PRAGMA busy_timeout = 30000')
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`)
    console.log(`[apply] 现网备份 OK -> ${backupPath}`)

    // 3) 暂存重建期间在被替换命名空间内新到达的实时事件（observed_at > maxSourceObservedAt）
    const placeholders = nsList.map(() => '?').join(', ')
    const newLiveRows = db.prepare(`
      SELECT task_key, session_id, source_event_id, source_seq, event_type, producer, role, content, correlation_id, authority, metadata_json, observed_at
        FROM episodic_events
       WHERE task_key IN (${placeholders})
         AND observed_at > ?
       ORDER BY observed_at ASC, rowid ASC
    `).all(...nsList, maxSourceObservedAt)
    console.log(`[apply] 暂存重建期间在被替换命名空间内新增实时事件: ${newLiveRows.length} 条`)

    const preservedNs = db.prepare(`
      SELECT task_key, COUNT(*) AS events
        FROM episodic_events
       WHERE task_key NOT IN (${placeholders})
       GROUP BY task_key
       ORDER BY events DESC
    `).all(...nsList)
    if (preservedNs.length) {
      console.log('[apply] 原样保留未重建的新增实时命名空间:', preservedNs.map((x) => `${x.task_key}(${x.events})`).join(', '))
    }

    const tablesToInsert = [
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

    // 4) 先 ATTACH 所有产物库，再在单一 BEGIN IMMEDIATE 事务中完成原子替换 + through_rowid 重映射 + FTS5 重建
    const attachedSchemas = []
    for (let i = 0; i < srcDbs.length; i += 1) {
      const schema = `src_${i}`
      db.exec(`ATTACH DATABASE '${srcDbs[i].replace(/'/g, "''")}' AS "${schema}"`)
      attachedSchemas.push(schema)
    }

    try {
      db.exec('PRAGMA foreign_keys = OFF')
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec('DROP TRIGGER IF EXISTS trg_episodic_event_no_delete')

        // 仅清理被替换命名空间的数据，保留其他实时命名空间完整 L1+L2
        const execIfTable = (tbl, sql, params = []) => {
          if (!hasTable(db, tbl)) return
          db.prepare(sql).run(...params)
        }
        execIfTable('sem_rolling_failures', `DELETE FROM sem_rolling_failures WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('sem_rolling_rounds', `DELETE FROM sem_rolling_rounds WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('sem_rolling_state', `DELETE FROM sem_rolling_state WHERE task_key IN (${placeholders})`, nsList)
        execIfTable(
          'sem_evidence',
          `DELETE FROM sem_evidence
            WHERE event_id IN (SELECT event_id FROM episodic_events WHERE task_key IN (${placeholders}))
               OR owner_id IN (SELECT claim_id FROM sem_claims WHERE task_key IN (${placeholders}))`,
          [...nsList, ...nsList],
        )
        execIfTable('sem_relations', `DELETE FROM sem_relations WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('sem_claims', `DELETE FROM sem_claims WHERE task_key IN (${placeholders})`, nsList)
        execIfTable(
          'sem_instances',
          `DELETE FROM sem_instances WHERE entity_id IN (SELECT entity_id FROM sem_entities WHERE task_key IN (${placeholders}))`,
          nsList,
        )
        execIfTable('sem_entities', `DELETE FROM sem_entities WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('sem_domains', `DELETE FROM sem_domains WHERE task_key IN (${placeholders})`, nsList)
        execIfTable(
          'sem_batches',
          `DELETE FROM sem_batches WHERE task_id IN (SELECT task_id FROM sem_tasks WHERE task_key IN (${placeholders}))`,
          nsList,
        )
        execIfTable('sem_tasks', `DELETE FROM sem_tasks WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('current_task_state', `DELETE FROM current_task_state WHERE task_key IN (${placeholders})`, nsList)
        execIfTable(
          'episode_events',
          `DELETE FROM episode_events
            WHERE episode_id IN (SELECT episode_id FROM episodes WHERE task_key IN (${placeholders}))
               OR event_id IN (SELECT event_id FROM episodic_events WHERE task_key IN (${placeholders}))`,
          [...nsList, ...nsList],
        )
        execIfTable(
          'event_relations',
          `DELETE FROM event_relations
            WHERE from_event_id IN (SELECT event_id FROM episodic_events WHERE task_key IN (${placeholders}))
               OR to_event_id IN (SELECT event_id FROM episodic_events WHERE task_key IN (${placeholders}))`,
          [...nsList, ...nsList],
        )
        execIfTable('episodes', `DELETE FROM episodes WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('episodic_events', `DELETE FROM episodic_events WHERE task_key IN (${placeholders})`, nsList)
        execIfTable('sessions', 'DELETE FROM sessions WHERE session_id NOT IN (SELECT DISTINCT session_id FROM episodic_events)')

        // 写入全部产物表（episodic_events 严格按 src rowid 顺序写入以保证单调递增）
        for (const schema of attachedSchemas) {
          for (const tbl of tablesToInsert) {
            if (!hasTable(db, tbl, schema) || !hasTable(db, tbl, 'main')) continue
            const mainCols = new Set(db.prepare(`PRAGMA main.table_info("${tbl}")`).all().map((c) => c.name))
            const srcCols = db.prepare(`PRAGMA "${schema}".table_info("${tbl}")`).all().map((c) => c.name)
            const cols = srcCols.filter((c) => mainCols.has(c))
            if (!cols.length) continue
            const colSql = cols.map((c) => `"${c}"`).join(', ')
            const orderClause = tbl === 'episodic_events' ? ' ORDER BY rowid ASC' : ''
            db.exec(`INSERT OR REPLACE INTO main."${tbl}" (${colSql}) SELECT ${colSql} FROM "${schema}"."${tbl}"${orderClause}`)
          }
        }

        // 重映射所有命名空间的 sem_rolling_state.through_rowid 到 main.episodic_events 的真实 rowid
        if (hasTable(db, 'sem_rolling_state')) {
          db.exec(`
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
        }

        // 恢复 append-only 触发器 + 重建 FTS5 索引
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS trg_episodic_event_no_delete
          BEFORE DELETE ON episodic_events
          BEGIN
              SELECT RAISE(ABORT, 'episodic_events is append-only');
          END;
        `)
        if (hasTable(db, 'episodic_events_fts')) {
          db.exec("INSERT INTO episodic_events_fts(episodic_events_fts) VALUES('rebuild')")
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      } finally {
        db.exec('PRAGMA foreign_keys = ON')
      }
    } finally {
      for (const schema of attachedSchemas) {
        try { db.exec(`DETACH DATABASE "${schema}"`) } catch { /* ignore */ }
      }
    }

    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')

    // 校验所有命名空间的 pending 计数（在补录实时事件前，被替换的 13 个命名空间应全为 0 pending）
    const summary = db.prepare(`
      SELECT e.task_key AS namespace,
             COUNT(DISTINCT e.event_id) AS events,
             COALESCE(st.round_index, 0) AS rounds,
             COALESCE(st.through_rowid, 0) AS through_rowid,
             (SELECT COUNT(*) FROM episodic_events pe
               WHERE pe.task_key = e.task_key
                 AND pe.rowid > COALESCE(st.through_rowid, 0)) AS pending_after_rowid,
             (SELECT COUNT(*) FROM sem_entities en WHERE en.task_key = e.task_key) AS entities,
             (SELECT COUNT(*) FROM sem_claims cl WHERE cl.task_key = e.task_key) AS claims,
             (SELECT COUNT(*) FROM sem_rolling_failures fl WHERE fl.task_key = e.task_key) AS failures
        FROM episodic_events e
        LEFT JOIN sem_rolling_state st ON st.task_key = e.task_key
       GROUP BY e.task_key
       ORDER BY events DESC
    `).all()
    const kvCount = db.prepare('SELECT COUNT(*) AS n FROM dsh_plugin_kv').get()?.n ?? 0
    db.close()

    console.log(`\n=== APPLIED NOVAMEMORY DB SUMMARY (dsh_plugin_kv=${kvCount}) ===`)
    for (const row of summary) {
      const tag = regenNamespaces.has(row.namespace) ? '[REGEN]' : '[KEPT ]'
      console.log(
        `  ${tag} ${row.namespace}: events=${row.events} rounds=${row.rounds} pending=${row.pending_after_rowid} entities=${row.entities} claims=${row.claims} fails=${row.failures}`,
      )
    }

    // 5) 通知运行中星河启智刷新内存中的 RollingPatchEngine 缓存，并补录重建期间新增实时事件
    try {
      const cfgResp = await fetch(`${BASE_URL}/config`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: { drainTimeoutMs: 180_000 } }),
      })
      console.log('[apply] 通知运行中星河启智刷新引擎缓存:', cfgResp.status)
      if (newLiveRows.length > 0) {
        const byNs = new Map()
        for (const r of newLiveRows) {
          const list = byNs.get(r.task_key) ?? []
          list.push({
            sessionId: r.session_id,
            sourceEventId: r.source_event_id,
            ...(r.source_seq !== null ? { sourceSeq: Number(r.source_seq) } : {}),
            eventType: r.event_type,
            producer: r.producer,
            ...(r.role ? { role: r.role } : {}),
            content: r.content,
            ...(r.correlation_id ? { correlationId: r.correlation_id } : {}),
            authority: r.authority,
            metadata: (() => { try { return JSON.parse(r.metadata_json || '{}') } catch { return {} } })(),
            observedAt: Number(r.observed_at),
          })
          byNs.set(r.task_key, list)
        }
        for (const [ns, events] of byNs.entries()) {
          const ingResp = await fetch(`${BASE_URL}/ingest`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ namespace: ns, events, autoSchedule: true }),
          })
          console.log(`[apply] 已补录重建期间实时事件 ${ns}: ${events.length} 条 (HTTP ${ingResp.status})`)
        }
      }
    } catch (err) {
      console.warn('[apply] 通知运行中星河启智失败（下次重启自动生效）:', err?.message ?? err)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[apply] FATAL:', err)
  process.exit(1)
})
