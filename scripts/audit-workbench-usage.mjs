/**
 * Read-only historical workbench usage audit. Does not import application code,
 * migrate SQLite, call models, or emit source text / personal labels.
 * Usage: node scripts/audit-workbench-usage.mjs <workbench.sqlite> [report.json]
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

if (!process.argv[2]) throw new Error('Expected path to workbench.sqlite')
const sourcePath = resolve(process.argv[2])
const db = new DatabaseSync(sourcePath, { readOnly: true })
const parse = (value) => JSON.parse(value)
const percent = (value, total) => total ? Number((value / total * 100).toFixed(3)) : null
const localDay = (iso) => new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 10)
function repeatStats(rows, keyOf) {
  const groups = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    const group = groups.get(key) ?? { n: 0, signatures: new Set() }
    group.n += 1
    group.signatures.add(row.signature)
    groups.set(key, group)
  }
  return {
    committedRecords: rows.length,
    uniqueKeys: groups.size,
    keysAcrossMultipleSignatures: [...groups.values()].filter(row => row.signatures.size > 1).length,
    commitsBeyondFirstForSameKey: [...groups.values()].reduce((n, row) => n + row.n - 1, 0),
    maxCommitsForSameKey: Math.max(0, ...[...groups.values()].map(row => row.n)),
  }
}
try {
  db.exec('BEGIN')
  const schema = db.prepare('PRAGMA user_version').get().user_version
  const state = db.prepare('SELECT revision, settings FROM state WHERE id = 1').get()
  const settings = parse(state.settings)
  const daily = db.prepare("SELECT key,value,updated_at FROM meta WHERE key LIKE 'workbench.budget.%' ORDER BY key")
    .all().map(row => ({ day: row.key.split('.').at(-1), ...parse(row.value), lastRecordedAt: row.updated_at }))
  const sum = daily.reduce((acc, row) => {
    for (const key of ['input', 'output', 'total']) acc[key] += row[key]
    return acc
  }, { input: 0, output: 0, total: 0 })
  const unitemized = sum.total - sum.input - sum.output
  assert.ok(unitemized >= 0)
  const operations = db.prepare("SELECT operation_id, created_at, receipt_json FROM operations WHERE kind='knowledge'")
    .all().map(row => ({
      id: row.operation_id, at: row.created_at, ...parse(row.receipt_json).provenance,
    }))
  const stageCounts = {}
  const stageDailyCounts = {}
  for (const row of operations) {
    const task = row.task ?? row.id.split(':')[0]
    stageCounts[task] = (stageCounts[task] ?? 0) + 1
    const day = localDay(row.at)
    const counts = stageDailyCounts[day] ??= {}
    counts[task] = (counts[task] ?? 0) + 1
  }
  const failures = db.prepare("SELECT key,value FROM meta WHERE key LIKE 'workbench.meta.failures.%'").all()
    .flatMap(row => {
      const entries = parse(row.value)
      return Array.isArray(entries) ? entries.map(entry => ({ source: row.key, ...entry })) : []
    })
  const failureGroups = new Map()
  for (const row of failures) {
    const group = failureGroups.get(row.code) ?? { count: 0, sources: new Set(), first: row.at, last: row.at }
    group.count += 1
    group.sources.add(row.source)
    if (row.at < group.first) group.first = row.at
    if (row.at > group.last) group.last = row.at
    failureGroups.set(row.code, group)
  }
  const interactions = db.prepare('SELECT kind,origin,target_type,COUNT(*) AS count,MIN(created_at) AS first,MAX(created_at) AS last FROM workbench_interactions GROUP BY kind,origin,target_type').all()
  const ranges = db.prepare('SELECT s.kind,COUNT(*) AS commits,MIN(r.committed_at) AS first,MAX(r.committed_at) AS last FROM analysis_ranges r JOIN sources s ON s.id=r.source_id GROUP BY s.kind').all()
  const stages = db.prepare("SELECT key FROM meta WHERE key LIKE 'workbench.analysis.metrics.%'").all()
  const budgetsAfter = db.prepare("SELECT key,value,updated_at FROM meta WHERE key LIKE 'workbench.budget.%' ORDER BY key").all()
  assert.deepEqual(budgetsAfter.map(row => ({ day: row.key.split('.').at(-1), ...parse(row.value), lastRecordedAt: row.updated_at })), daily)
  const report = {
    auditedAt: new Date().toISOString(), sourcePath, sourceMode: 'SQLite readOnly, consistent read transaction; no app imports or model calls',
    schemaVersion: schema, databaseRevision: state.revision, timezone: 'Asia/Shanghai',
    daily, totals: {
      ...sum, unitemized,
      inputPercent: percent(sum.input, sum.total),
      outputPercent: percent(sum.output, sum.total),
      unitemizedPercent: percent(unitemized, sum.total),
    },
    usageInterpretation: {
      input: 'Stored input field; with the inspected DeepSeek adapter it excludes cache-read/cache-write input.',
      output: 'Stored output field; historical ledger has no independent reasoningTokens breakdown.',
      unitemized: 'total minus input minus output; compatible with combined cache-read/cache-write input under the inspected adapter, not a measured cache-hit rate.',
      scope: 'Historical workbench analysis-engine ledger, including initial import; not all DSH conversations or provider billing.',
      attribution: 'No per-call usage linked to trigger/event, task stage, source or operation; event token percentages cannot be reconstructed.',
    },
    settings: {
      provider: settings.provider, model: settings.model, reasoningEffort: settings.reasoningEffort,
      dailyTokenBudget: settings.dailyTokenBudget, workspaceCount: settings.workspacePaths?.length ?? 0,
      syncPolicies: settings.syncPolicies, briefTimes: settings.briefTimes,
    },
    historicalStageCommitCounts: stageCounts,
    historicalStageCommitCountsByDay: stageDailyCounts,
    aggregateRepetition: repeatStats(operations.filter(row => row.task === 'aggregate-group'), row => row.groupKey),
    peopleRepetition: repeatStats(operations.filter(row => row.task === 'people-chunk'), row => row.sourceId + '|' + row.chunkKey),
    retainedFailures: Object.fromEntries([...failureGroups].map(([key, row]) => [key, { ...row, sources: row.sources.size }])),
    interactions, analysisRangeCommits: ranges,
    newMetricsDayCount: stages.length,
    limitations: [
      'Commit counts are not model call counts or token shares; skipped/empty commits and failed/retried attempts differ.',
      'Repeated keys establish repeated processing; changed calibration, model or other context can justify a repetition.',
      'Failure lists keep only the last 20 entries per source; counts are retained-history lower bounds.',
      'Initial import and ordinary updates overlap in this ledger; there is no defensible exact token split.',
      'Schema 3 and absence of new metrics are historical baseline evidence, not post-v1 savings measurements.',
      'No daily budget records after 2026-11-12 were found here; this is not proof of zero usage elsewhere.',
    ],
  }
  db.exec('ROLLBACK')
  if (process.argv[3]) {
    const reportPath = resolve(process.argv[3])
    assert.notEqual(reportPath, sourcePath)
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  db.close()
}
