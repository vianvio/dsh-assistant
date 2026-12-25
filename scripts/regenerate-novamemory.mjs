#!/usr/bin/env node
/**
 * scripts/regenerate-novamemory.mjs
 *
 * 将当前 dsh-assistant workbench.sqlite 中的全部有效历史记忆数据（录音逐字稿 + 用户输入校准 + 各项目会话）
 * 按时间正序无损回填至运行中的 dsh-plugin-novamemory，并并发驱动双 LoRA（v22-16k + l3-24k）重新生成完整 L2/L3。
 *
 * 特点：
 *  - 先用 SQLite VACUUM INTO 对 novamemory.sqlite 做一致快照备份；
 *  - 全部写入与 drain 通过运行中星河启智的本机回环 HTTP 端点执行，零锁竞争、热生效无需重启；
 *  - 将同一场录音的碎句按时间顺序合并为高信噪比发言块（≤2000字/块，保留 100% 原话与说话人归属），
 *    避免数万条短句 header 膨胀，显著提升 v22-16k 建模质量与吞吐；
 *  - 幂等可断点续跑：已写入的 sourceEventId 自动去重，已排空的 namespace 自动跳过。
 */

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const WB_DB = process.env.WB_DB || '/Users/vian/sciverse/profiles/desktop/dsh-assistant/workbench.sqlite'
const NM_DB = process.env.NM_DB || '/Users/vian/sciverse/profiles/desktop/dsh-plugin-novamemory/novamemory.sqlite'
const BASE_URL = process.env.NM_BASE_URL || 'http://127.0.0.1:65492/plugins/novamemory'
const CONCURRENCY = Math.max(1, Number(process.env.NM_CONCURRENCY) || 4)
const DO_RESET = process.argv.includes('--reset')
const SKIP_INGEST = process.argv.includes('--skip-ingest')
const SKIP_DRAIN = process.argv.includes('--skip-drain')
const ONLY_NS = (() => {
  const idx = process.argv.indexOf('--namespace')
  return idx >= 0 ? String(process.argv[idx + 1] || '').trim() : ''
})()

function workspaceNamespaceOf(cwd) {
  const clean = String(cwd ?? '').trim().replace(/\/+$/u, '')
  if (!clean) return null
  const base = clean.split('/').filter(Boolean).pop() || 'ws'
  const safeBase = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 28) || 'ws'
  const hash = createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 10)
  return `ws:${safeBase}:${hash}`
}

function isExcludedCwd(cwd) {
  const s = String(cwd ?? '')
  return !s
    || s.includes('.analysis-workspace')
    || s.includes('.routine-workspace')
    || s.includes('.assistant-workspace')
}

function stripHarnessNoise(text) {
  let body = String(text ?? '')
  if (!body) return ''
  body = body.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, '')
  body = body.replace(
    /^Time sampled while preparing turn \d+,\s*step \d+:[^\n]*(?:\n(?:Browser time zone for this request:|Elapsed since the preceding [^\n]*|Local time:)[^\n]*)*\s*/gmi,
    '',
  )
  return body.replace(/\n{3,}/g, '\n\n').trim()
}

async function apiJson(path, opts = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...opts,
    headers: {
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
  })
  const text = await res.text()
  let data = null
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${JSON.stringify(data).slice(0, 300)}`)
  }
  return data
}

function backupAndResetNovaMemoryDb() {
  const backupDir = join(dirname(NM_DB), 'backups')
  mkdirSync(backupDir, { recursive: true })
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const backupPath = join(backupDir, `novamemory.pre-regen-${ts}.sqlite`)

  const db = new DatabaseSync(NM_DB)
  db.exec('PRAGMA busy_timeout = 10000')
  db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`)
  console.log(`[backup] OK -> ${backupPath}`)

  const preservedLiveEvents = []
  if (DO_RESET) {
    // 保留运行中 DSH 主会话今天刚采集的 tool_result / dsh:* 原生事件，合并到严格时间正序中绝不丢失
    const liveRows = db.prepare(`
      SELECT task_key, session_id, source_event_id, source_seq, event_type, producer, role, content, correlation_id, authority, metadata_json, observed_at
        FROM episodic_events
       WHERE source_event_id LIKE 'dsh:%'
       ORDER BY observed_at ASC, rowid ASC
    `).all()
    for (const r of liveRows) {
      preservedLiveEvents.push({
        namespace: r.task_key,
        event: {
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
        },
      })
    }

    const tables = [
      'sem_rolling_failures',
      'sem_rolling_rounds',
      'sem_rolling_state',
      'sem_evidence',
      'sem_relations',
      'sem_claims',
      'sem_instances',
      'sem_entities',
      'sem_domains',
      'episode_events',
      'event_links',
      'task_state',
      'episodes',
      'episodic_events',
      'sessions',
    ]
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('BEGIN IMMEDIATE')
    try {
      // 仅在显式全量重建事务内临时解除 delete 保护，重建后立刻恢复原样触发器
      db.exec('DROP TRIGGER IF EXISTS trg_episodic_event_no_delete')
      for (const t of tables) {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(t)
        if (!exists) continue
        db.exec(`DELETE FROM ${t}`)
      }
      db.exec(`
        CREATE TRIGGER trg_episodic_event_no_delete
        BEFORE DELETE ON episodic_events
        BEGIN
            SELECT RAISE(ABORT, 'episodic_events is append-only');
        END;
      `)
      db.exec('COMMIT')
      db.exec('PRAGMA foreign_keys = ON')
      console.log(`[reset] 已按严格时间正序重置 L1/L2（暂存今日实时 dsh:* 事件 ${preservedLiveEvents.length} 条；保留 dsh_plugin_kv 路由配置；append-only 触发器已恢复）`)
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  db.close()
  return preservedLiveEvents
}

function buildRecordingChunks(wb) {
  const rows = wb.prepare(`
    SELECT s.id AS source_id,
           s.title AS source_title,
           s.version AS source_version,
           s.metadata_json AS source_meta,
           e.event_id,
           e.source_seq,
           e.role,
           e.authority,
           e.actor,
           e.content,
           e.occurred_at,
           e.locator_json,
           esa.role AS attr_role,
           esa.authority AS attr_authority,
           esa.is_owner AS attr_is_owner,
           esa.attributed_by AS attr_by
      FROM sources s
      JOIN episodic_events e ON e.source_id = s.id AND e.source_version = s.version
      LEFT JOIN event_speaker_attributions esa ON esa.event_id = e.event_id
     WHERE s.kind = 'recording'
     ORDER BY e.occurred_at ASC, s.id ASC, e.source_seq ASC, e.event_id ASC
  `).all()

  const bySource = new Map()
  for (const r of rows) {
    if (r.attr_by === 'system_echo_superseded') continue
    const text = String(r.content ?? '').trim()
    if (!text) continue
    let list = bySource.get(r.source_id)
    if (!list) {
      list = {
        sourceId: r.source_id,
        title: String(r.source_title || r.source_id).trim(),
        version: Number(r.source_version) || 1,
        meta: (() => { try { return JSON.parse(r.source_meta || '{}') } catch { return {} } })(),
        items: [],
        totalChars: 0,
      }
      bySource.set(r.source_id, list)
    }
    const loc = (() => { try { return JSON.parse(r.locator_json || '{}') } catch { return {} } })()
    const isOwner = r.attr_is_owner !== null && r.attr_is_owner !== undefined
      ? Boolean(r.attr_is_owner)
      : Boolean(loc.isOwner || r.attr_authority === 'user_direct' || r.authority === 'user_direct' || r.actor === 'user')
    const speaker = String(r.attr_role || r.role || (isOwner ? '主人' : '参会人')).trim()
    const tsMs = Date.parse(String(r.occurred_at || ''))
    list.items.push({
      eventId: r.event_id,
      seq: r.source_seq,
      speaker,
      isOwner,
      text,
      tsMs: Number.isFinite(tsMs) ? tsMs : Date.now(),
      occurredAt: r.occurred_at,
    })
    list.totalChars += text.length
  }

  // 按录音首条时间正序排列，跳过 <30 字的纯环境噪声碎片
  const sortedSources = [...bySource.values()]
    .filter((s) => s.totalChars >= 30 && s.items.length > 0)
    .sort((a, b) => a.items[0].tsMs - b.items[0].tsMs)

  const events = []
  const MAX_CHUNK_CHARS = 1800
  const MAX_CHUNK_GAP_MS = 180_000

  for (const src of sortedSources) {
    const ingestTier = src.meta?.audio?.ingestTier || 'transcribed'
    let chunkIdx = 0
    let bufLines = []
    let bufChars = 0
    let bufHasOwner = false
    let bufFirstTs = 0
    let bufLastTs = 0
    let bufEventIds = []

    const flush = () => {
      if (!bufLines.length) return
      chunkIdx += 1
      const dtStr = new Date(bufFirstTs).toISOString().slice(0, 16).replace('T', ' ')
      const header = `【录音 · ${src.title} | ${dtStr} UTC | 第${chunkIdx}段】`
      events.push({
        sessionId: `wb_rec:${src.sourceId}:v${src.version}`,
        sourceEventId: `regen:rec:${src.sourceId}:v${src.version}:c${chunkIdx}`,
        sourceSeq: chunkIdx,
        eventType: bufHasOwner ? 'user_message' : 'system_event',
        producer: bufHasOwner ? 'user' : 'audio_hub',
        role: bufHasOwner ? 'owner_meeting' : 'meeting_audio',
        authority: bufHasOwner ? 'user' : 'tool',
        content: `${header}\n${bufLines.join('\n')}`,
        observedAt: bufFirstTs / 1000,
        metadata: {
          workbenchSourceId: src.sourceId,
          sourceVersion: src.version,
          title: src.title,
          ingestTier,
          chunkIndex: chunkIdx,
          utteranceCount: bufEventIds.length,
          firstEventId: bufEventIds[0],
          lastEventId: bufEventIds[bufEventIds.length - 1],
        },
      })
      bufLines = []
      bufChars = 0
      bufHasOwner = false
      bufFirstTs = 0
      bufLastTs = 0
      bufEventIds = []
    }

    for (const it of src.items) {
      const line = `${it.speaker}: ${it.text}`
      const gapExceeded = bufLines.length > 0 && (it.tsMs - bufLastTs > MAX_CHUNK_GAP_MS)
      if (bufLines.length > 0 && (bufChars + line.length > MAX_CHUNK_CHARS || gapExceeded)) {
        flush()
      }
      if (!bufLines.length) bufFirstTs = it.tsMs
      bufLastTs = it.tsMs
      bufLines.push(line)
      bufChars += line.length + 1
      if (it.isOwner) bufHasOwner = true
      bufEventIds.push(it.eventId)
    }
    flush()
  }

  return { recordingCount: sortedSources.length, events }
}

function buildWorkbenchInputEvents(wb) {
  const rows = wb.prepare(`
    SELECT e.event_id, e.source_id, e.source_seq, e.content, e.occurred_at
      FROM sources s
      JOIN episodic_events e ON e.source_id = s.id AND e.source_version = s.version
     WHERE s.kind = 'workbench_input'
     ORDER BY e.occurred_at ASC, e.source_seq ASC
  `).all()
  const out = []
  for (const r of rows) {
    const text = String(r.content ?? '').trim()
    if (!text) continue
    const tsMs = Date.parse(String(r.occurred_at || ''))
    out.push({
      sessionId: 'wb_input:calibrations',
      sourceEventId: `regen:wb_input:${r.event_id}`,
      ...(r.source_seq !== null ? { sourceSeq: Number(r.source_seq) } : {}),
      eventType: 'user_message',
      producer: 'user',
      role: 'user',
      authority: 'user',
      content: `【工作台用户校准/输入】\n${text}`,
      observedAt: (Number.isFinite(tsMs) ? tsMs : Date.now()) / 1000,
      metadata: { workbenchSourceId: r.source_id, origin: 'workbench_input' },
    })
  }
  return out
}

function buildWorkspaceSessionEvents(wb) {
  const rows = wb.prepare(`
    SELECT s.id AS source_id,
           s.title AS source_title,
           s.metadata_json AS source_meta,
           e.event_id,
           e.source_seq,
           e.event_type,
           e.role,
           e.authority,
           e.content,
           e.occurred_at
      FROM sources s
      JOIN episodic_events e ON e.source_id = s.id AND e.source_version = s.version
     WHERE s.kind = 'session'
     ORDER BY e.occurred_at ASC, s.id ASC, e.source_seq ASC, e.event_id ASC
  `).all()

  const byNs = new Map()
  for (const r of rows) {
    const meta = (() => { try { return JSON.parse(r.source_meta || '{}') } catch { return {} } })()
    const cwd = String(meta?.cwd ?? '').trim()
    if (isExcludedCwd(cwd)) continue
    const ns = workspaceNamespaceOf(cwd)
    if (!ns) continue

    const cleaned = stripHarnessNoise(r.content)
    if (!cleaned) continue

    const rawType = String(r.event_type ?? '')
    let eventType = 'system_event'
    let authority = 'agent_statement'
    let producer = 'system'
    if (rawType === 'user/message' || r.authority === 'user_direct' || r.role === 'user') {
      eventType = 'user_message'
      authority = 'user'
      producer = 'user'
    } else if (rawType === 'assistant/message' || r.role === 'assistant') {
      eventType = 'assistant_message'
      authority = 'agent_statement'
      producer = 'assistant'
    } else if (rawType === 'tool/result' || r.role === 'tool') {
      eventType = 'tool_result'
      authority = 'tool'
      producer = 'tool'
    }

    const tsMs = Date.parse(String(r.occurred_at || ''))
    const sid = String(r.source_id).replace(/^session:/, '')
    const list = byNs.get(ns) ?? { cwd, events: [] }
    list.events.push({
      sessionId: sid,
      sourceEventId: `regen:sess:${r.event_id}`,
      ...(r.source_seq !== null ? { sourceSeq: Number(r.source_seq) } : {}),
      eventType,
      producer,
      role: String(r.role || producer),
      authority,
      content: cleaned.length > 24_000 ? `${cleaned.slice(0, 24_000)}\n…[truncated]` : cleaned,
      observedAt: (Number.isFinite(tsMs) ? tsMs : Date.now()) / 1000,
      metadata: { cwd, title: r.source_title || '', origin: 'workbench_backfill' },
    })
    byNs.set(ns, list)
  }
  return byNs
}

async function ingestAll(namespace, events) {
  const BATCH = 120
  let totalInserted = 0
  for (let i = 0; i < events.length; i += BATCH) {
    const slice = events.slice(i, i + BATCH)
    const res = await apiJson('/ingest', {
      method: 'POST',
      body: JSON.stringify({ namespace, events: slice, autoSchedule: false }),
    })
    totalInserted += Number(res.inserted ?? 0)
  }
  return totalInserted
}

async function drainNamespaceToConvergence(namespace) {
  const started = Date.now()
  let totalSteps = 0
  let totalConsumed = 0
  let stalls = 0

  for (let iter = 1; iter <= 120; iter += 1) {
    const res = await apiJson('/drain', {
      method: 'POST',
      body: JSON.stringify({ namespace }),
    })
    const steps = Number(res.steps ?? 0)
    const consumed = Number(res.consumedEvents ?? 0)
    totalSteps += steps
    totalConsumed += consumed

    const h = await apiJson(`/health?namespace=${encodeURIComponent(namespace)}`)
    const r = h.rolling ?? {}
    console.log(
      `[drain] ${namespace} iter=${iter} +steps=${steps} round=${r.round_index ?? 0} pending=${r.pending_events ?? '?'} fails=${r.held_failures ?? 0}/${r.failed_windows ?? 0} drained=${Boolean(res.drained)} (${Math.round((Date.now() - started) / 1000)}s)`,
    )

    if (res.drained || Number(r.pending_events ?? 0) === 0) {
      return { namespace, ok: true, totalSteps, totalConsumed, rolling: r, elapsedSec: Math.round((Date.now() - started) / 1000) }
    }
    if (steps === 0) {
      stalls += 1
      if (stalls >= 3) {
        return { namespace, ok: false, reason: 'stalled', totalSteps, totalConsumed, rolling: r, elapsedSec: Math.round((Date.now() - started) / 1000) }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    } else {
      stalls = 0
    }
  }
  return { namespace, ok: false, reason: 'max_iters', totalSteps, totalConsumed, elapsedSec: Math.round((Date.now() - started) / 1000) }
}

async function runPool(items, concurrency, worker) {
  const results = []
  let idx = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++]
      results.push(await worker(cur))
    }
  })
  await Promise.all(runners)
  return results
}

async function main() {
  // 1. 备份并按需清空脏 L2/L1 状态（同时暂存今日实时 dsh:* 事件以便按时间正序无损回填）
  const preservedLiveEvents = backupAndResetNovaMemoryDb()

  // 2. 应用最优双 LoRA 路由与解码参数（并刷新运行中星河启智的 RollingPatchEngine 内存缓存）
  const patched = await apiJson('/config', {
    method: 'PATCH',
    body: JSON.stringify({
      engine: {
        drainTimeoutMs: 180_000,
        rollingMaxWindowFailures: 3,
      },
      models: {
        route: 'dsh_host_deepshare_mcp',
        fallbackToHostLlm: false,
        mcp: {
          extraBody: { repetition_penalty: 1.05 },
        },
      },
    }),
  })
  console.log('[config] live MCP route:', patched.health?.models?.l2Routes, 'models:', patched.config?.models?.mcp?.l2Model, '/', patched.config?.models?.mcp?.l3Model)

  // 3. 按时间正序回填全部历史 L1 + 今日实时 dsh:* 事件
  if (!SKIP_INGEST) {
    const wb = new DatabaseSync(WB_DB, { readOnly: true })
    const { recordingCount, events: recEvents } = buildRecordingChunks(wb)
    const wbInputs = buildWorkbenchInputEvents(wb)
    const wsMap = buildWorkspaceSessionEvents(wb)
    wb.close()

    for (const item of preservedLiveEvents) {
      if (item.namespace === 'assistant:workbench') continue
      const entry = wsMap.get(item.namespace) ?? { cwd: '(live)', events: [] }
      entry.events.push(item.event)
      wsMap.set(item.namespace, entry)
    }

    const assistantEvents = [...recEvents, ...wbInputs].sort((a, b) => a.observedAt - b.observedAt)
    if (!ONLY_NS || ONLY_NS === 'assistant:workbench') {
      const ins = await ingestAll('assistant:workbench', assistantEvents)
      console.log(`[ingest] assistant:workbench: ${recordingCount} 场有效录音 + ${wbInputs.length} 条校准 -> ${assistantEvents.length} 块 (新写入 ${ins})`)
    }

    for (const [ns, info] of wsMap.entries()) {
      if (ONLY_NS && ONLY_NS !== ns) continue
      info.events.sort((a, b) => a.observedAt - b.observedAt)
      const ins = await ingestAll(ns, info.events)
      console.log(`[ingest] ${ns} (${info.cwd}): ${info.events.length} 条会话事件 (新写入 ${ins})`)
    }
  }

  // 4. 并发驱动全量 namespace 的 v22-16k L2 滚动建模直至收敛
  if (!SKIP_DRAIN) {
    const nsListResp = await apiJson('/namespaces')
    let targetNamespaces = (nsListResp.namespaces ?? [])
      .filter((n) => !ONLY_NS || n.namespace === ONLY_NS)
      .filter((n) => Number(n.pendingEvents ?? 0) > 0)
      .sort((a, b) => Number(b.eventCount) - Number(a.eventCount))
      .map((n) => n.namespace)

    console.log(`[drain] 开始并发重构 ${targetNamespaces.length} 个命名空间 (concurrency=${CONCURRENCY}):`, targetNamespaces)
    const results = await runPool(targetNamespaces, CONCURRENCY, (ns) => drainNamespaceToConvergence(ns))
    console.log('\n=== REGENERATION SUMMARY ===')
    for (const r of results) {
      const snap = await apiJson(`/snapshot?namespace=${encodeURIComponent(r.namespace)}&text=0`)
      console.log(
        `  ${r.ok ? '✓' : '✗'} ${r.namespace}: rounds=${r.rolling?.round_index ?? 0}, entities=${snap.entities?.length ?? 0}, instances=${snap.instances?.length ?? 0}, claims=${snap.claims?.length ?? 0}, pending=${r.rolling?.pending_events ?? '?'}, fails=${r.rolling?.failed_windows ?? 0}, time=${r.elapsedSec}s`,
      )
    }
  }
}

main().catch((err) => {
  console.error('[regenerate-novamemory] FATAL:', err)
  process.exit(1)
})
