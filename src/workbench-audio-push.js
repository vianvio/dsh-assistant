/**
 * workbench-audio-push —— 本机回环推流与音频导入接入源（Provider: `loopback-push`）。
 *
 * 为未来多端听觉源（Mac 麦克风 / 系统音频采集、iOS A1Core 伴侣 App、第三方硬件桥接、
 * 本地录音目录监听脚本）提供标准本机回环接入契约：
 *  - 实时推流：startStream -> pushChunk(PCM s16le 16kHz mono) -> stopStream（自动落盘 .wav + 实时增量 ASR）；
 *  - 文件导入：ingestFile（支持 base64 原始音频、本机音频路径导入或自带逐字稿片段，经魔数嗅探 + 跨源去重）。
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { looksLikeErrorBody, sniffMedia } from './workbench-dws.js'
import {
  defineAudioSourceProvider,
  formatLocalRecordingStamp,
  sanitizeAudioToken,
} from './workbench-audio-hub.js'

const MAX_PUSH_AUDIO_BYTES = 32 * 1024 * 1024 // 单次 JSON/HTTP 导入上限 32MB

export function isPushProviderEnabled(cfg = {}) {
  const explicit = cfg?.audioSources?.pushIngest?.enabled
  if (typeof explicit === 'boolean') return explicit
  return true
}

function makeWavHeader(dataBytes, sampleRate = 16000, channels = 1, bitsPerSample = 16) {
  const buf = Buffer.alloc(44)
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  buf.write('RIFF', 0, 4, 'ascii')
  buf.writeUInt32LE((36 + dataBytes) >>> 0, 4)
  buf.write('WAVE', 8, 4, 'ascii')
  buf.write('fmt ', 12, 4, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(byteRate, 28)
  buf.writeUInt16LE(blockAlign, 32)
  buf.writeUInt16LE(bitsPerSample, 34)
  buf.write('data', 36, 4, 'ascii')
  buf.writeUInt32LE(dataBytes >>> 0, 40)
  return buf
}

export function createPushAudioProvider({
  logger = console,
  now = () => Date.now(),
} = {}) {
  const iso = (ms = now()) => new Date(ms).toISOString()

  let hubCtx = null
  const openPushStreams = new Map() // streamId -> { fh, wavPath, sampleRate, channels, dataBytes, startedMs, hash }
  const metrics = {
    streamsStarted: 0,
    filesIngested: 0,
    lastIngestAt: null,
    lastError: null,
  }

  function ensureEnabled() {
    if (!hubCtx) {
      const err = new Error('本机推流接入尚未就绪')
      err.status = 503
      err.code = 'AUDIO_PUSH_NOT_READY'
      throw err
    }
    if (!isPushProviderEnabled(hubCtx.settings())) {
      const err = new Error('本机推流接入已在设置中关闭')
      err.status = 403
      err.code = 'AUDIO_PUSH_DISABLED'
      throw err
    }
  }

  async function startStream(input = {}) {
    ensureEnabled()
    const streamId = String(input.streamId || `push_${randomUUID().slice(0, 10)}`).trim()
    const sourceTag = sanitizeAudioToken(input.sourceTag || input.clientName || 'push')
    const externalId = String(input.externalId || `${sourceTag}_${sanitizeAudioToken(streamId)}`).trim()
    const sampleRate = Math.max(8000, Math.min(48000, Number(input.sampleRate ?? 16000) || 16000))
    const channels = Math.max(1, Math.min(2, Number(input.channels ?? 1) || 1))
    const startedAt = input.startedAt || iso()
    const localStamp = formatLocalRecordingStamp(startedAt, hubCtx?.settings?.()?.timezone)
    const title = String(input.title || `本地推送录音 ${localStamp || startedAt.slice(5, 16).replace('T', ' ')}`).trim()
    const dedupKeys = Array.isArray(input.dedupKeys) ? input.dedupKeys : []

    let wavPath = null
    let fh = null
    if (hubCtx.archiveDir) {
      await mkdir(hubCtx.archiveDir, { recursive: true })
      wavPath = join(hubCtx.archiveDir, `push_${sanitizeAudioToken(externalId)}.wav`)
      fh = await open(wavPath, 'w')
      await fh.write(makeWavHeader(0, sampleRate, channels, 16), 0, 44, 0)
    }

    openPushStreams.set(streamId, {
      fh,
      wavPath,
      sampleRate,
      channels,
      dataBytes: 0,
      startedMs: now(),
      hash: createHash('sha256'),
    })
    metrics.streamsStarted += 1
    metrics.lastIngestAt = iso()

    const res = await hubCtx.onStreamStart({
      providerId: 'loopback-push',
      streamId,
      externalId,
      dedupKeys,
      title,
      deviceId: input.deviceId || sourceTag,
      deviceSn: input.deviceSn || null,
      fid: input.fid ?? null,
      sampleRate,
      channels,
      encoding: 'pcm_s16le',
      startedAt,
      archivePath: wavPath,
      metadata: {
        clientName: input.clientName || sourceTag,
        ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
      },
    })
    logger?.info?.(`dsh-assistant: 接收本机推送实时音频流（streamId=${streamId}，client=${sourceTag}）`)
    return { ...res, streamId, archivePath: wavPath }
  }

  async function pushChunk(streamId, { pcmBuffer = null, pcmBase64 = null, segments = null } = {}) {
    ensureEnabled()
    const sid = String(streamId ?? '').trim()
    const st = openPushStreams.get(sid)
    if (!st) {
      const err = new Error(`推送流不存在或已结束: ${sid}`)
      err.status = 404
      err.code = 'STREAM_NOT_FOUND'
      throw err
    }

    if (Array.isArray(segments) && segments.length > 0) {
      metrics.lastIngestAt = iso()
      return hubCtx.onDirectTranscriptChunk({ providerId: 'loopback-push', streamId: sid, segments })
    }

    const buf = Buffer.isBuffer(pcmBuffer)
      ? pcmBuffer
      : (pcmBase64 ? Buffer.from(String(pcmBase64), 'base64') : Buffer.alloc(0))
    if (!buf.length) return { ok: true, streamId: sid, segments: 0 }

    if (st.fh) {
      await st.fh.write(buf, 0, buf.length, 44 + st.dataBytes)
      st.dataBytes += buf.length
      st.hash.update(buf)
    }
    metrics.lastIngestAt = iso()
    return hubCtx.onStreamPcm({
      providerId: 'loopback-push',
      streamId: sid,
      pcmBuffer: buf,
    })
  }

  async function stopStream(streamId, input = {}) {
    ensureEnabled()
    const sid = String(streamId ?? '').trim()
    const st = openPushStreams.get(sid)
    openPushStreams.delete(sid)

    let archiveBytes = null
    let durationMs = input.durationMs ?? null
    if (st) {
      if (st.fh) {
        try {
          const header = makeWavHeader(st.dataBytes, st.sampleRate, st.channels, 16)
          await st.fh.write(header, 0, 44, 0)
          await st.fh.sync()
          await st.fh.close()
          archiveBytes = 44 + st.dataBytes
        } catch (err) {
          logger?.warn?.(`dsh-assistant: 封口推送 WAV 文件失败（${sid}）: ${err?.message ?? err}`)
        }
      }
      if (!durationMs && st.dataBytes > 0) {
        durationMs = Math.round((st.dataBytes / (st.sampleRate * st.channels * 2)) * 1000)
      }
    }

    return hubCtx.onStreamStop({
      providerId: 'loopback-push',
      streamId: sid,
      endedAt: input.endedAt || iso(),
      archivePath: st?.wavPath ?? null,
      archiveBytes,
      durationMs,
      reason: input.reason || 'push_stop',
    })
  }

  async function ingestFile(input = {}) {
    ensureEnabled()
    const sourceTag = sanitizeAudioToken(input.sourceTag || input.clientName || 'push')
    const externalId = String(input.externalId || `${sourceTag}_${randomUUID().slice(0, 10)}`).trim()
    const occurredAt = input.occurredAt || iso()
    const localStamp = formatLocalRecordingStamp(occurredAt, hubCtx?.settings?.()?.timezone)
    const title = String(input.title || `本地导入录音 ${localStamp || occurredAt.slice(5, 16).replace('T', ' ')}`).trim()
    const dedupKeys = Array.isArray(input.dedupKeys) ? input.dedupKeys : []
    const durationMs = Number.isFinite(Number(input.durationMs)) ? Number(input.durationMs) : null

    let archivePath = null
    let audioMime = null
    let audioBytes = null
    let audioSha256 = null

    if (input.audioBase64) {
      const raw = Buffer.from(String(input.audioBase64), 'base64')
      if (!raw.length || raw.length > MAX_PUSH_AUDIO_BYTES) {
        const err = new Error('音频数据为空或超过 32MB 限制')
        err.status = 400
        err.code = 'INVALID_AUDIO_SIZE'
        throw err
      }
      if (looksLikeErrorBody(raw, input.mimeType || '')) {
        const err = new Error('上传内容不是有效音频')
        err.status = 400
        err.code = 'INVALID_AUDIO_MEDIA'
        throw err
      }
      const sniffed = sniffMedia(raw)
      if (!sniffed) {
        const err = new Error('无法识别音频格式（支持 Ogg/Opus、WAV、MP3、M4A、WebM、AAC）')
        err.status = 400
        err.code = 'UNSUPPORTED_AUDIO_FORMAT'
        throw err
      }
      await mkdir(hubCtx.archiveDir, { recursive: true })
      archivePath = join(hubCtx.archiveDir, `push_${sanitizeAudioToken(externalId)}${sniffed.ext}`)
      await writeFile(archivePath, raw)
      audioMime = sniffed.mediaType
      audioBytes = raw.length
      audioSha256 = createHash('sha256').update(raw).digest('hex')
    } else if (input.localPath) {
      const srcPath = resolve(String(input.localPath))
      if (!existsSync(srcPath)) {
        const err = new Error(`找不到本地音频文件: ${srcPath}`)
        err.status = 404
        err.code = 'AUDIO_FILE_NOT_FOUND'
        throw err
      }
      const info = statSync(srcPath)
      if (!info.isFile() || info.size === 0) {
        const err = new Error('指定路径不是有效的非空音频文件')
        err.status = 400
        err.code = 'INVALID_AUDIO_FILE'
        throw err
      }
      await mkdir(hubCtx.archiveDir, { recursive: true })
      const ext = /^\.(ogg|opus|wav|mp3|m4a|mp4|aac|webm)$/i.test(extname(srcPath)) ? extname(srcPath).toLowerCase() : '.ogg'
      archivePath = join(hubCtx.archiveDir, `push_${sanitizeAudioToken(externalId)}${ext}`)
      if (resolve(archivePath) !== srcPath) {
        await copyFile(srcPath, archivePath)
      }
      audioBytes = info.size
    }

    const segments = Array.isArray(input.segments) ? input.segments : []
    if (!archivePath && !segments.length) {
      const err = new Error('请提供 audioBase64、localPath 或 segments 之一')
      err.status = 400
      err.code = 'MISSING_AUDIO_PAYLOAD'
      throw err
    }

    metrics.filesIngested += 1
    metrics.lastIngestAt = iso()

    const res = await hubCtx.onArchivedRecording({
      providerId: 'loopback-push',
      ingestMode: 'push_ingest',
      externalId,
      dedupKeys,
      title,
      occurredAt,
      durationMs,
      audioPath: archivePath,
      audioMime,
      audioBytes,
      audioSha256,
      transcript: segments.length ? { complete: input.complete !== false, segments } : null,
      skipAsr: Boolean(input.skipAsr),
      inlineAsr: Boolean(input.inlineAsr),
      metadata: {
        clientName: input.clientName || sourceTag,
        ...(input.metadata && typeof input.metadata === 'object' ? input.metadata : {}),
      },
    })
    logger?.info?.(`dsh-assistant: 本机音频导入完成（sourceId=${res.sourceId}，deduplicated=${Boolean(res.deduplicated)}）`)
    return res
  }

  const provider = defineAudioSourceProvider({
    id: 'loopback-push',
    name: '本机推流与导入接入',
    kind: 'push_gateway',
    modes: ['push_ingest', 'realtime_stream'],
    description: '标准本机回环 HTTP/PCM 接入端点，预留 Mac 麦克风、iOS A1Core 伴侣与其他音频源',
    isEnabled: isPushProviderEnabled,
    async start(ctx) {
      hubCtx = ctx
    },
    async stop() {
      for (const [sid, st] of openPushStreams.entries()) {
        if (st.fh) {
          try { await st.fh.close() } catch (err) { logger?.debug?.(`dsh-assistant: 关闭推送流文件句柄异常（${sid}）: ${err?.message ?? err}`) }
        }
      }
      openPushStreams.clear()
    },
    status() {
      const enabled = isPushProviderEnabled(hubCtx?.settings?.() ?? {})
      return {
        state: !enabled ? 'disabled' : (openPushStreams.size > 0 ? 'streaming' : 'idle'),
        activePushStreams: openPushStreams.size,
        endpoint: '/plugins/dsh-assistant/workbench/audio/ingest/*',
        metrics: { ...metrics },
      }
    },
  })

  return Object.assign(Object.create(null), provider, {
    startStream,
    pushChunk,
    stopStream,
    ingestFile,
  })
}
