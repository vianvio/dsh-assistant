/**
 * workbench-audio-dws —— 钉钉「AI 听记 (DWS)」云端归档听觉源 Provider。
 *
 * 将既有 `workbench-dws.js` 只读适配层收口为标准 `AudioSourceProvider`（mode: `sync_pull`），
 * 与 A1 蓝牙听觉源、本机回环推流源完全平行，共享 AudioIngestHub 跨源去重、音频归档、
 * 本地 MLX ASR 与 L1/L2 消化管线。
 *
 * 支持：
 *  - 按历史天数（`sinceDays`，1–180 天）、指定本地日期（`date`，`YYYY-MM-DD`，默认 Asia/Shanghai）
 *    与单条录音（`taskUuid`）精准拉取；
 *  - `local_asr` 模式下，对非未转写硬件原件（`status !== 15`）或指定 `taskUuid` 先做轻量只读探测
 *    （`readTranscript`，绝不触发云端新建转写、不耗额度）：已有云端逐字稿则秒级直接入库 L1/FTS，
 *    音频归档不阻塞检索；无逐字稿则自动回退下载音频 + 本地 MLX ASR 转写。
 */

import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createDwsClient, normalizeDwsProfile, redactSecrets } from './workbench-dws.js'
import { defineAudioSourceProvider, sanitizeAudioToken } from './workbench-audio-hub.js'

const DAY_MS = 24 * 60 * 60 * 1000
export const MAX_SYNC_HISTORY_DAYS = 180
const DEFAULT_TIMEZONE = 'Asia/Shanghai'

function validSignal(signal) {
  return signal && typeof signal === 'object' ? signal : undefined
}

function makeDateFormatter(timeZone) {
  const tz = String(timeZone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
  } catch (err) {
    console.warn?.(`dsh-assistant: 无效时区 ${tz}，回退 ${DEFAULT_TIMEZONE}: ${err?.message ?? err}`)
    return new Intl.DateTimeFormat('en-US', {
      timeZone: DEFAULT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
  }
}

function localParts(ms, timeZone = DEFAULT_TIMEZONE) {
  const fmt = makeDateFormatter(timeZone)
  const map = {}
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') map[p.type] = Number(p.value)
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  }
}

export function formatLocalDateKey(ms, timeZone = DEFAULT_TIMEZONE) {
  if (!Number.isFinite(Number(ms))) return ''
  const p = localParts(Number(ms), timeZone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

export function normalizeSyncDate(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const text = String(raw).trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) {
    const err = new Error(`无效日期格式（需要 YYYY-MM-DD）: ${text}`)
    err.code = 'INVALID_DATE'
    err.status = 400
    throw err
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, day))
  if (
    check.getUTCFullYear() !== year
    || (check.getUTCMonth() + 1) !== month
    || check.getUTCDate() !== day
  ) {
    const err = new Error(`无效日历日期: ${text}`)
    err.code = 'INVALID_DATE'
    err.status = 400
    throw err
  }
  return text
}

export function normalizeSinceDays(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    const err = new Error(`无效历史天数 sinceDays（需要正整数，上限 ${MAX_SYNC_HISTORY_DAYS}）: ${raw}`)
    err.code = 'INVALID_SINCE_DAYS'
    err.status = 400
    throw err
  }
  return Math.min(MAX_SYNC_HISTORY_DAYS, Math.max(1, Math.trunc(n)))
}

function localMidnightUtcMs(year, month, day, timeZone = DEFAULT_TIMEZONE) {
  const targetUtc = Date.UTC(year, month - 1, day, 0, 0, 0)
  const p1 = localParts(targetUtc, timeZone)
  const offset1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second) - targetUtc
  let result = targetUtc - offset1
  // 二次校准以兼容夏令时切换日
  const p2 = localParts(result, timeZone)
  const offset2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second) - result
  result = targetUtc - offset2
  return result
}

/** 计算指定本地日期 `YYYY-MM-DD` 在目标时区的精确 UTC 起止范围 `[00:00:00.000, 23:59:59.999]`。 */
export function resolveLocalDayRange(dateStr, timeZone = DEFAULT_TIMEZONE) {
  const clean = normalizeSyncDate(dateStr)
  if (!clean) return null
  const [year, month, day] = clean.split('-').map(Number)
  const startMs = localMidnightUtcMs(year, month, day, timeZone)
  const nextDay = new Date(Date.UTC(year, month - 1, day + 1))
  const nextStartMs = localMidnightUtcMs(
    nextDay.getUTCFullYear(),
    nextDay.getUTCMonth() + 1,
    nextDay.getUTCDate(),
    timeZone,
  )
  const endMs = nextStartMs - 1
  return {
    date: clean,
    timeZone,
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  }
}

export function isDwsProviderEnabled(cfg = {}) {
  const explicit = cfg?.audioSources?.dingtalkDws?.enabled
  if (typeof explicit === 'boolean') return explicit
  return cfg?.recordingEnabled === true
}

export function createDwsAudioProvider({
  dws = null,
  logger = console,
  now = () => Date.now(),
} = {}) {
  const iso = (ms = now()) => new Date(ms).toISOString()

  let hubCtx = null
  let pollTimer = null
  let started = false
  let syncing = false

  const state = {
    state: 'idle',
    lastSyncAt: null,
    lastResult: null,
    lastError: null,
    scanned: 0,
    archived: 0,
    reusedTranscripts: 0,
    deduplicated: 0,
  }

  function resolveClient(cfg) {
    if (dws) return dws
    const profile = normalizeDwsProfile(cfg?.dwsProfile)
    return createDwsClient({ ...(profile ? { profile } : {}), logger })
  }

  function parseRowOccurredMs(row) {
    if (!row || row.occurredAt === undefined || row.occurredAt === null) return NaN
    if (typeof row.occurredAt === 'number' && Number.isFinite(row.occurredAt)) return row.occurredAt
    return Date.parse(String(row.occurredAt))
  }

  async function listDwsRows(client, cfg, { sinceDays = null, date = null, taskUuid = null, timeZone = DEFAULT_TIMEZONE, signal } = {}) {
    const activeSignal = validSignal(signal)
    const signalOpt = activeSignal ? { signal: activeSignal } : {}
    const dayRange = date ? resolveLocalDayRange(date, timeZone) : null
    const defaultDays = Math.min(MAX_SYNC_HISTORY_DAYS, Math.max(1, Number(cfg.historyDays ?? 30) || 30))
    const effectiveDays = sinceDays ?? (taskUuid ? Math.max(defaultDays, 30) : defaultDays)
    const sinceMs = dayRange ? dayRange.startMs : (now() - effectiveDays * DAY_MS)
    const endMs = dayRange ? dayRange.endMs : null

    let rawRows
    if (typeof client.listMinutes === 'function') {
      const res = await client.listMinutes({
        since: dayRange ? dayRange.startIso : iso(sinceMs),
        ...(dayRange ? { end: dayRange.endIso } : {}),
        scope: 'all',
        ...signalOpt,
      })
      rawRows = Array.isArray(res) ? res : (res?.rows ?? [])
    } else if (typeof client.listRecordings === 'function') {
      const res = await client.listRecordings({
        sinceMs,
        ...(endMs !== null ? { endMs } : {}),
        ...signalOpt,
      })
      rawRows = Array.isArray(res) ? res : (res?.rows ?? [])
    } else {
      throw new Error('DWS 客户端缺少 listMinutes 方法')
    }

    let filtered = rawRows
    if (dayRange) {
      filtered = filtered.filter((row) => {
        const ms = parseRowOccurredMs(row)
        if (!Number.isFinite(ms)) return false
        return formatLocalDateKey(ms, timeZone) === dayRange.date
      })
    }
    if (taskUuid) {
      const exact = filtered.filter((row) => String(row?.taskUuid ?? row?.uuid ?? row?.id ?? '').trim() === taskUuid)
      if (exact.length > 0) return exact
      // 若指定 taskUuid 超出当前列表时间窗，直接构造单条目标以便按 taskUuid 精准直拉
      const fromAll = rawRows.filter((row) => String(row?.taskUuid ?? row?.uuid ?? row?.id ?? '').trim() === taskUuid)
      if (fromAll.length > 0) return fromAll
      return [{ taskUuid }]
    }
    return filtered
  }

  function clearPoll() {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function schedulePoll(cfg) {
    clearPoll()
    if (!started || !isDwsProviderEnabled(cfg)) {
      state.state = isDwsProviderEnabled(cfg) ? 'idle' : 'disabled'
      return
    }
    state.state = syncing ? 'syncing' : 'idle'
    const intervalMin = Math.max(5, Number(cfg?.syncPolicies?.recordings?.intervalMinutes ?? 20))
    pollTimer = setInterval(() => {
      if (started && hubCtx && isDwsProviderEnabled(hubCtx.settings())) {
        void runSync({}, hubCtx)
      }
    }, intervalMin * 60_000)
    pollTimer.unref?.()
  }

  async function runSync({
    limit,
    skipAsr = false,
    inlineAsr = false,
    sinceDays,
    date,
    taskUuid: targetTaskUuid,
    signal,
  } = {}, ctx = hubCtx) {
    const activeCtx = ctx ?? hubCtx
    if (!activeCtx) return { ok: false, error: { code: 'not_started', message: 'DWS 听觉源尚未初始化' } }
    const cfg = activeCtx.settings()
    if (!isDwsProviderEnabled(cfg)) {
      state.state = 'disabled'
      return { ok: true, skipped: 'disabled', scanned: 0, fetched: 0, archived: 0, queuedForAsr: 0, transcribed: 0, reusedTranscripts: 0, deduplicated: 0 }
    }
    if (syncing) {
      return { ok: true, skipped: 'already_syncing', scanned: 0, fetched: 0, archived: 0, queuedForAsr: 0, transcribed: 0, reusedTranscripts: 0, deduplicated: 0 }
    }

    const activeSignal = validSignal(signal)
    const signalOpt = activeSignal ? { signal: activeSignal } : {}
    const timeZone = String(cfg.timezone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE
    const cleanDate = normalizeSyncDate(date)
    const explicitSinceDays = normalizeSinceDays(sinceDays)
    const cleanTaskUuid = String(targetTaskUuid ?? '').trim() || null

    syncing = true
    state.state = 'syncing'
    activeCtx.notify({ state: 'syncing' })

    const client = resolveClient(cfg)
    const mode = cfg.recordingTranscriptMode === 'cloud' ? 'cloud' : 'local_asr'
    const store = activeCtx.store
    const archiveDir = activeCtx.archiveDir

    try {
      const allRows = await listDwsRows(client, cfg, {
        sinceDays: explicitSinceDays,
        date: cleanDate,
        taskUuid: cleanTaskUuid,
        timeZone,
        ...signalOpt,
      })
      const rows = Number.isFinite(limit) && limit > 0 ? allRows.slice(0, limit) : allRows
      let fetched = 0
      let archivedCount = 0
      let queuedForAsr = 0
      let transcribedCount = 0
      let reusedTranscriptsCount = 0
      let deduplicatedCount = 0

      for (const row of rows) {
        if (activeSignal?.aborted) break
        const taskUuid = String(row.taskUuid ?? row.uuid ?? row.id ?? '').trim()
        if (!taskUuid) continue

        const sourceId = `recording:${taskUuid}`
        const known = store.getSource(sourceId)
        const title = String(row.title ?? known?.title ?? `会议录音 ${taskUuid.slice(0, 8)}`)
        const parsedRowMs = parseRowOccurredMs(row)
        const occurredAt = Number.isFinite(parsedRowMs)
          ? iso(parsedRowMs)
          : (known?.occurredAt ?? iso())
        const durationMs = row.durationMs ?? known?.metadata?.durationMs ?? null
        const dedupKeys = [`dws:${taskUuid}`]

        // 先走跨源去重预检：若该录音已被 A1 BLE 实时流/离线同步捕获，跳过重复下载与转写，仅合并谱系与标题
        const preMatch = activeCtx.findMatchingRecordingSource({
          providerId: 'dingtalk-dws',
          externalId: taskUuid,
          dedupKeys,
          occurredAt,
          durationMs,
        })
        if (preMatch.matched && preMatch.source && preMatch.source.id !== sourceId) {
          const mergedRes = await activeCtx.onArchivedRecording({
            providerId: 'dingtalk-dws',
            ingestMode: 'sync_pull',
            externalId: taskUuid,
            dedupKeys,
            title,
            occurredAt,
            durationMs,
            remoteStatus: row.status ?? null,
            transcriptMode: mode,
            metadata: {
              dwsTaskUuid: taskUuid,
              hardware: Boolean(row.raw?.hardwareFileInfoModel),
            },
            skipAsr,
            inlineAsr,
            ...signalOpt,
          })
          if (mergedRes.deduplicated) deduplicatedCount += 1
          continue
        }

        if (mode === 'local_asr') {
          const alreadyArchived = known?.metadata?.audio?.status === 'archived'
            && known?.metadata?.audioPath
            && existsSync(known.metadata.audioPath)
          const knownUnavailable = known?.metadata?.audio?.status === 'unavailable'
          const hasIngestedText = Boolean(
            known && (
              Number(known.capturedSeq ?? 0) > 0
              || known.metadata?.asrStatus === 'completed'
              || known.metadata?.transcriptReusedFromCloud === true
            ),
          )

          let audioPath = alreadyArchived ? known.metadata.audioPath : null
          let audioMime = alreadyArchived ? known.metadata.audioMime : null
          let audioBytes = alreadyArchived ? known.metadata.audio?.bytes : null
          let audioSha256 = alreadyArchived ? known.metadata.audio?.sha256 : null
          let downloadedNow = false

          // 若该条录音尚未入库文本且非未转写硬件原件（status=15），先轻量只读探测云端现成逐字稿（零云端转写消耗）；
          // 有则秒级直接入库 L1/FTS（不阻塞于音频下载），无则无缝回退下载音频 + 本地 MLX ASR。
          const isUntranscribedHardware = Number(row.status) === 15
          const shouldProbeCloudTranscript = !hasIngestedText
            && typeof client.readTranscript === 'function'
            && (!isUntranscribedHardware || cleanTaskUuid === taskUuid)

          if (shouldProbeCloudTranscript) {
            let cloudTranscript = null
            try {
              const probed = await client.readTranscript(taskUuid, signalOpt)
              if (Array.isArray(probed?.segments) && probed.segments.length > 0) {
                cloudTranscript = probed
              }
            } catch (err) {
              logger?.debug?.(
                `dsh-assistant: 探测云端已有逐字稿未命中（${taskUuid}），回退本地转写链路: ${redactSecrets(err?.message ?? String(err))}`,
              )
            }

            if (cloudTranscript) {
              const ingested = await activeCtx.onArchivedRecording({
                providerId: 'dingtalk-dws',
                ingestMode: 'sync_pull',
                externalId: taskUuid,
                dedupKeys,
                title,
                occurredAt,
                durationMs,
                audioPath,
                audioMime,
                audioBytes,
                audioSha256,
                remoteStatus: row.status ?? null,
                transcriptMode: 'cloud_reused',
                transcript: { complete: cloudTranscript.complete !== false, segments: cloudTranscript.segments },
                metadata: {
                  taskUuid,
                  transcriptReusedFromCloud: true,
                  hardware: Boolean(row.raw?.hardwareFileInfoModel),
                },
                skipAsr: true,
                ...signalOpt,
              })
              if (!known || ingested.inserted > 0) fetched += 1
              reusedTranscriptsCount += 1
              if (ingested.deduplicated) deduplicatedCount += 1
              continue
            }
          }

          if (!known) fetched += 1

          if (!alreadyArchived && !knownUnavailable && archiveDir && !hasIngestedText) {
            try {
              await mkdir(archiveDir, { recursive: true })
              const arch = await client.archiveRecording({
                taskUuid,
                dir: archiveDir,
                base: `${sanitizeAudioToken(cfg.dwsProfile)}_${taskUuid}`,
                ...signalOpt,
              })
              if (arch?.status === 'archived') {
                audioPath = arch.path
                audioMime = arch.mediaType
                audioBytes = arch.bytes
                audioSha256 = arch.sha256
                downloadedNow = true
              } else if (arch?.status === 'unavailable') {
                store.putSource({
                  id: sourceId,
                  kind: 'recording',
                  title,
                  occurredAt,
                  status: 'audio_unavailable',
                  metadata: {
                    taskUuid,
                    providerId: 'dingtalk-dws',
                    ingestMode: 'sync_pull',
                    dedupKeys,
                    audio: arch,
                    asrStatus: 'unavailable',
                  },
                })
                logger?.info?.(`dsh-assistant: 录音无可用云端音频（${taskUuid}）: ${arch.detail ?? arch.reason}`)
                continue
              } else if (arch?.status === 'failed') {
                logger?.warn?.(`dsh-assistant: 音频归档失败（${taskUuid}）: ${arch.message ?? arch.code}`)
              }
            } catch (err) {
              logger?.warn?.(`dsh-assistant: 音频归档异常（${taskUuid}）: ${redactSecrets(err?.message ?? String(err))}`)
            }
          }

          const ingested = await activeCtx.onArchivedRecording({
            providerId: 'dingtalk-dws',
            ingestMode: 'sync_pull',
            externalId: taskUuid,
            dedupKeys,
            title,
            occurredAt,
            durationMs,
            audioPath,
            audioMime,
            audioBytes,
            audioSha256,
            remoteStatus: row.status ?? null,
            transcriptMode: 'local_asr',
            metadata: {
              taskUuid,
              hardware: Boolean(row.raw?.hardwareFileInfoModel),
            },
            skipAsr,
            inlineAsr,
            ...signalOpt,
          })

          if (downloadedNow || ingested.archived) archivedCount += 1
          if (ingested.queuedForAsr) queuedForAsr += 1
          if (ingested.transcribed) transcribedCount += 1
          if (ingested.deduplicated) deduplicatedCount += 1
          continue
        }

        // cloud 模式：复用钉钉云端转写逐字稿
        const transcript = typeof client.readTranscript === 'function'
          ? await client.readTranscript(taskUuid, signalOpt)
          : await client.fetchTranscript({ taskUuid, ...signalOpt })
        const segments = transcript?.segments ?? []
        if (!segments.length) continue

        let audioPath = known?.metadata?.audioPath ?? null
        let audioMime = known?.metadata?.audioMime ?? null
        let audioBytes = known?.metadata?.audio?.bytes ?? null
        let audioSha256 = known?.metadata?.audio?.sha256 ?? null
        let downloadedNow = false

        if (cfg.archiveAudio && archiveDir && known?.metadata?.audio?.status !== 'archived') {
          try {
            await mkdir(archiveDir, { recursive: true })
            const arch = await client.archiveRecording({
              taskUuid,
              dir: archiveDir,
              base: `${sanitizeAudioToken(cfg.dwsProfile)}_${taskUuid}`,
              ...signalOpt,
            })
            if (arch?.status === 'archived') {
              audioPath = arch.path
              audioMime = arch.mediaType
              audioBytes = arch.bytes
              audioSha256 = arch.sha256
              downloadedNow = true
            }
          } catch (err) {
            logger?.warn?.(`dsh-assistant: 音频归档失败（不影响文本分析）: ${redactSecrets(err?.message ?? String(err))}`)
          }
        }

        const ingested = await activeCtx.onArchivedRecording({
          providerId: 'dingtalk-dws',
          ingestMode: 'sync_pull',
          externalId: taskUuid,
          dedupKeys,
          title,
          occurredAt,
          durationMs,
          audioPath,
          audioMime,
          audioBytes,
          audioSha256,
          remoteStatus: row.status ?? null,
          transcriptMode: 'cloud',
          transcript: { complete: transcript.complete === true, segments },
          metadata: { taskUuid },
          skipAsr: true,
          ...signalOpt,
        })
        if (ingested.inserted > 0) fetched += 1
        reusedTranscriptsCount += 1
        if (downloadedNow) archivedCount += 1
        if (ingested.deduplicated) deduplicatedCount += 1
      }

      state.scanned += rows.length
      state.archived += archivedCount
      state.reusedTranscripts += reusedTranscriptsCount
      state.deduplicated += deduplicatedCount
      state.lastSyncAt = iso()
      state.lastError = null
      state.lastResult = {
        mode,
        scanned: rows.length,
        fetched,
        archived: archivedCount,
        queuedForAsr,
        transcribed: transcribedCount,
        reusedTranscripts: reusedTranscriptsCount,
        deduplicated: deduplicatedCount,
        ...(cleanDate ? { date: cleanDate } : {}),
        ...(explicitSinceDays !== null ? { sinceDays: explicitSinceDays } : {}),
        ...(cleanTaskUuid ? { taskUuid: cleanTaskUuid } : {}),
      }
      logger?.info?.(
        `dsh-assistant: DWS 听觉源同步完成（mode=${mode}，scanned=${rows.length}，reusedTranscripts=${reusedTranscriptsCount}，`
        + `archived=${archivedCount}，queuedForAsr=${queuedForAsr}，deduplicated=${deduplicatedCount}）`,
      )
      return { ok: true, ...state.lastResult }
    } catch (error) {
      state.lastError = {
        code: error?.code ?? 'dws_sync_failed',
        message: redactSecrets(error?.message ?? String(error)),
        at: iso(),
      }
      logger?.warn?.(`dsh-assistant: DWS 听觉源同步失败: ${state.lastError.message}`)
      return { ok: false, error: state.lastError }
    } finally {
      syncing = false
      state.state = state.lastError ? 'degraded' : (isDwsProviderEnabled(activeCtx.settings()) ? 'idle' : 'disabled')
      activeCtx.notify({ state: state.state })
    }
  }

  return defineAudioSourceProvider({
    id: 'dingtalk-dws',
    name: '钉钉云端听记 (DWS)',
    kind: 'cloud_sync',
    modes: ['sync_pull'],
    description: '只读拉取钉钉云端听记音频与逐字稿，支持按天数/日期/单条精准补拉，自动优先复用已有云端逐字稿并与本地 A1 录音跨源去重融合',
    isEnabled: isDwsProviderEnabled,
    async start(ctx) {
      hubCtx = ctx
      started = true
      schedulePoll(ctx.settings())
    },
    async stop() {
      started = false
      clearPoll()
      state.state = 'idle'
    },
    async refreshSettings(cfg, ctx) {
      if (ctx) hubCtx = ctx
      schedulePoll(cfg)
    },
    sync: runSync,
    status() {
      return {
        state: state.state,
        lastSyncAt: state.lastSyncAt,
        lastResult: state.lastResult,
        lastError: state.lastError,
        metrics: {
          scanned: state.scanned,
          archived: state.archived,
          reusedTranscripts: state.reusedTranscripts,
          deduplicated: state.deduplicated,
        },
      }
    },
  })
}
