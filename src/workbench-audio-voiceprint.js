/**
 * workbench-audio-voiceprint —— 声纹识别、聚类去重与「主人试听标注」主动学习闭环。
 *
 * 设计纪律：
 *  1. 零 PyTorch、纯确定性向量匹配与质心增量更新（支持 ONNX CAM++ 与声学降级向量，按 engine 隔离维度）。
 *  2. 严格聚簇去重：同一未知声音的多句话自动聚合到同一条 voiceprint_pending（自动挑 3-8 秒最清晰片段试听），
 *     绝不每句话产生一条待确认刷屏。
 *  3. 严守 L1 append-only 与 L2 单写入口不变量：
 *     - 历史 L1 事件署名与权威回填写入 `event_speaker_attributions` 叠层表，绝不 UPDATE `episodic_events`；
 *     - 人物实体（`mem_people`）与主人关系（`mem_relations` + `mem_claims`）全部通过 `store.applyPlan(user_calibration)` 原子落库。
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

export const ERES2NET_EMBEDDING_ENGINE = '3dspeaker-eres2netv2-zh-192'

export function l2Normalize(vec) {
  if (!Array.isArray(vec) || !vec.length) return []
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i])
    if (!Number.isFinite(v)) return []
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  if (!Number.isFinite(norm) || norm <= 1e-12) return []
  return vec.map((v) => Number((Number(v) / norm).toFixed(6)))
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return -1
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i])
    const y = Number(b[i])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return -1
    dot += x * y
    na += x * x
    nb += y * y
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  if (!Number.isFinite(denom) || denom <= 1e-12) return -1
  return dot / denom
}

export function updateWeightedCentroid(oldCentroid, oldCount, newVec, newWeight = 1) {
  const nVec = l2Normalize(newVec)
  if (!nVec.length) return l2Normalize(oldCentroid)
  const oVec = l2Normalize(oldCentroid)
  if (!oVec.length || oVec.length !== nVec.length) return nVec
  const wOld = Math.max(1, Number(oldCount) || 1)
  const wNew = Math.max(1, Number(newWeight) || 1)
  const merged = oVec.map((v, i) => (v * wOld + nVec[i] * wNew) / (wOld + wNew))
  return l2Normalize(merged)
}

/** 评估试听样本质量：优先 3–8 秒、人声清晰（RMS 适中）、正文信息量充足的片段。 */
export function scoreSampleQuality({ durationMs = 0, rms = 0, text = '' } = {}) {
  const sec = Math.max(0, Number(durationMs) || 0) / 1000
  let durScore = 0
  if (sec >= 3.0 && sec <= 8.0) {
    durScore = 1.0 - Math.abs(sec - 5.2) / 6.0
  } else if (sec >= 1.2 && sec < 3.0) {
    durScore = 0.35 + ((sec - 1.2) / 1.8) * 0.45
  } else if (sec > 8.0) {
    durScore = Math.max(0.4, 0.85 - (sec - 8.0) * 0.03)
  }
  const rmsVal = Math.max(0, Number(rms) || 0)
  const rmsScore = rmsVal > 0 ? Math.min(1, Math.log10(1 + rmsVal * 40) / Math.log10(11)) : 0.25
  const textLen = String(text ?? '').trim().length
  const textScore = Math.min(1, textLen / 24)
  return Number((durScore * 0.55 + rmsScore * 0.25 + textScore * 0.20).toFixed(4))
}

export function resolveVoiceprintThresholds(embeddingEngine = 'onnx-campplus', cfg = {}) {
  const vpCfg = cfg?.audioSources?.voiceprints ?? {}
  const eng = String(embeddingEngine || '').toLowerCase()
  const isFallback = eng.includes('acoustic')
  const isEres2Net = eng.includes('eres2net')
  const defaultHigh = isFallback ? 0.88 : (isEres2Net ? 0.66 : 0.72)
  const defaultCluster = isFallback ? 0.82 : (isEres2Net ? 0.58 : 0.65)
  const defaultCandidate = isFallback ? 0.72 : (isEres2Net ? 0.45 : 0.52)
  const defaultFastReadOnly = isFallback ? 0.90 : 0.74
  return {
    high: vpCfg.highThreshold != null && Number.isFinite(Number(vpCfg.highThreshold))
      ? Number(vpCfg.highThreshold)
      : defaultHigh,
    cluster: vpCfg.clusterThreshold != null && Number.isFinite(Number(vpCfg.clusterThreshold))
      ? Number(vpCfg.clusterThreshold)
      : defaultCluster,
    candidate: vpCfg.candidateThreshold != null && Number.isFinite(Number(vpCfg.candidateThreshold))
      ? Number(vpCfg.candidateThreshold)
      : defaultCandidate,
    fastReadOnly: vpCfg.fastReadOnlyThreshold != null && Number.isFinite(Number(vpCfg.fastReadOnlyThreshold))
      ? Number(vpCfg.fastReadOnlyThreshold)
      : defaultFastReadOnly,
  }
}

function runFfmpegClip(ffmpegBin, args, timeoutMs = 15_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(ffmpegBin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err) => {
      if (err) rejectPromise(err)
      else resolvePromise()
    })
  })
}

/**
 * 从本机已归档录音中截取指定起止毫秒区间的 16kHz mono WAV 试听片段（4-6s 最佳窗口），
 * 用于 H20 慢轨高纯度轨道级待确认声纹试听（严禁将试听音频保存在远端）。
 */
export async function extractPreviewClipFromLocalAudio({
  audioPath,
  startMs = 0,
  endMs = 5000,
  outDir,
  prefix = 'h20_track',
  ffmpegBin = 'ffmpeg',
  execImpl = null,
  logger = console,
} = {}) {
  if (!audioPath || !existsSync(audioPath) || !outDir) return null
  try {
    mkdirSync(outDir, { recursive: true })
  } catch {
    return null
  }
  const safeStartSec = Math.max(0, Number(startMs) || 0) / 1000
  const rawDurSec = Math.max(0, (Number(endMs) || 0) - (Number(startMs) || 0)) / 1000
  const safeDurSec = Math.max(1.5, Math.min(8.0, rawDurSec > 0.5 ? rawDurSec : 5.0))
  const safePrefix = String(prefix || 'h20_track').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)
  const outPath = join(outDir, `${safePrefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.wav`)
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-ss', safeStartSec.toFixed(3),
    '-t', safeDurSec.toFixed(3),
    '-i', audioPath,
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'pcm_s16le',
    outPath,
  ]
  try {
    if (typeof execImpl === 'function') {
      await execImpl(ffmpegBin, args, { outPath, audioPath, startMs, endMs })
    } else {
      await runFfmpegClip(ffmpegBin, args)
    }
    if (existsSync(outPath) && statSync(outPath).size > 44) {
      return outPath
    }
    try {
      if (existsSync(outPath)) unlinkSync(outPath)
    } catch (unlinkErr) {
      logger?.debug?.(`dsh-assistant: 清理空声纹试听切片失败: ${unlinkErr?.message ?? unlinkErr}`)
    }
    return null
  } catch (err) {
    logger?.debug?.(`dsh-assistant: 裁剪本地声纹试听片段失败（已优雅降级）: ${err?.message ?? err}`)
    try {
      if (existsSync(outPath)) unlinkSync(outPath)
    } catch (unlinkErr) {
      logger?.debug?.(`dsh-assistant: 裁剪失败后清理残余试听切片异常: ${unlinkErr?.message ?? unlinkErr}`)
    }
    return null
  }
}

export function createVoiceprintManager({
  store,
  archiveDir = '',
  onChanged = () => {},
  logger = console,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('createVoiceprintManager 需要 store')

  function sampleDir() {
    if (!archiveDir) return ''
    const dir = join(archiveDir, 'voice-samples')
    try {
      mkdirSync(dir, { recursive: true })
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 创建声纹样本目录失败（${dir}）: ${err?.message ?? err}`)
      return ''
    }
    return dir
  }

  function safeUnlinkSample(filePath) {
    if (!filePath || !archiveDir) return
    try {
      const root = resolve(archiveDir)
      const target = resolve(String(filePath))
      if (!target.startsWith(root + sep)) return
      if (existsSync(target)) unlinkSync(target)
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 清理临时声纹样本失败（${filePath}）: ${err?.message ?? err}`)
    }
  }

  function isEnabled() {
    const cfg = store.settings?.() ?? {}
    return cfg?.audioSources?.voiceprints?.enabled !== false
  }

  /**
   * 匹配单个语音段的声纹向量：
   *  - 命中高置信已建档声纹（本人 / 已标注人物 / 已忽略路人）→ 直接返回归属并清理多余试听片段；
   *  - 若 `readOnly=true`（快轨实时流防碎片红线）：未命中高置信（默认 >=0.74）时严禁创建 voiceprint_pending；
   *  - 否则未命中 / 灰区 → 按余弦相似度聚合到对应 voiceprint_pending 聚类，保留 3-8 秒最清晰试听样本。
   */
  function matchOrEnqueue({
    embedding,
    embeddingEngine = 'unknown',
    sourceId = null,
    eventId = null,
    eventIds = null,
    text = '',
    durationMs = 0,
    sampleAudioPath = null,
    sampleRms = 0,
    sampleCount = 1,
    readOnly = false,
    minMatchThreshold = null,
    trackId = null,
  } = {}) {
    if (!isEnabled()) {
      safeUnlinkSample(sampleAudioPath)
      return { status: 'disabled' }
    }

    const normVec = l2Normalize(embedding)
    if (!normVec.length) {
      safeUnlinkSample(sampleAudioPath)
      return { status: 'no_embedding' }
    }

    const cfg = store.settings?.() ?? {}
    const thresholds = resolveVoiceprintThresholds(embeddingEngine, cfg)
    const effectiveHigh = minMatchThreshold != null && Number.isFinite(Number(minMatchThreshold))
      ? Number(minMatchThreshold)
      : (readOnly ? Math.max(thresholds.high, thresholds.fastReadOnly ?? 0.74) : thresholds.high)
    const profiles = store.listVoiceprintProfiles()

    let bestProfile = null
    let bestScore = -1
    let bestActiveProfile = null
    let bestActiveScore = -1

    for (const p of profiles) {
      if (p.embeddingEngine && embeddingEngine && p.embeddingEngine !== embeddingEngine) continue
      const score = cosineSimilarity(normVec, p.centroid)
      if (score > bestScore) {
        bestScore = score
        bestProfile = p
      }
      if (p.status === 'active' && score > bestActiveScore) {
        bestActiveScore = score
        bestActiveProfile = p
      }
    }

    // 1. 高置信命中已有声纹档案
    if (bestProfile && bestScore >= effectiveHigh) {
      safeUnlinkSample(sampleAudioPath)
      const roundedScore = Number(bestScore.toFixed(4))
      if (bestProfile.status === 'ignored') {
        return {
          status: 'matched_ignored',
          score: roundedScore,
          profile: bestProfile,
          role: '背景声源',
          authority: 'external_system',
          isOwner: false,
          ignored: true,
          ...(trackId ? { trackId } : {}),
        }
      }
      if (bestProfile.isOwner) {
        return {
          status: 'matched_owner',
          score: roundedScore,
          profile: bestProfile,
          role: '我',
          authority: 'user_direct',
          personId: bestProfile.personId ?? null,
          relationToOwner: '本人',
          isOwner: true,
          ignored: false,
          ...(trackId ? { trackId } : {}),
        }
      }
      return {
        status: 'matched_person',
        score: roundedScore,
        profile: bestProfile,
        role: bestProfile.displayName,
        authority: 'meeting_participant',
        personId: bestProfile.personId ?? null,
        relationToOwner: bestProfile.relationToOwner || '',
        isOwner: false,
        ignored: false,
        ...(trackId ? { trackId } : {}),
      }
    }

    // 1b. 快轨只读模式：严禁创建或污染 voiceprint_pending，留待慢轨整场轨道级高纯度建簇
    const candidateProfile = bestActiveProfile && bestActiveScore >= thresholds.candidate ? bestActiveProfile : null
    const candidateScore = candidateProfile ? Number(bestActiveScore.toFixed(4)) : null
    if (readOnly) {
      safeUnlinkSample(sampleAudioPath)
      return {
        status: 'unmatched_readonly',
        candidateProfile,
        candidateScore,
        ...(trackId ? { trackId } : {}),
      }
    }

    // 2. 不确定或全新声音 → 聚类归并到 voiceprint_pending（绝不每句刷屏）
    const incomingEventIds = [
      ...(Array.isArray(eventIds) ? eventIds : []),
      ...(eventId ? [eventId] : []),
    ].filter(Boolean)
    const incomingWeight = Math.max(1, Number(sampleCount) || 1)
    const quality = scoreSampleQuality({ durationMs, rms: sampleRms, text })
    const openPendings = store.listPendingVoiceprints({ status: 'pending', limit: 100 })

    let matchedPending = null
    let matchedPendingScore = -1
    for (const pending of openPendings) {
      if (pending.embeddingEngine && embeddingEngine && pending.embeddingEngine !== embeddingEngine) continue
      const sc = cosineSimilarity(normVec, pending.embedding)
      if (sc >= thresholds.cluster && sc > matchedPendingScore) {
        matchedPendingScore = sc
        matchedPending = pending
      }
    }

    if (matchedPending) {
      const nextCentroid = updateWeightedCentroid(matchedPending.embedding, matchedPending.sampleCount, normVec, incomingWeight)
      const oldPath = matchedPending.sampleAudioPath
      const hasOldFile = Boolean(oldPath && existsSync(oldPath))
      const hasNewFile = Boolean(sampleAudioPath && existsSync(sampleAudioPath))
      const replaceSample = hasNewFile && (!hasOldFile || quality > Number(matchedPending.sampleQuality ?? 0))

      if (replaceSample && oldPath && oldPath !== sampleAudioPath) {
        safeUnlinkSample(oldPath)
      } else if (!replaceSample && sampleAudioPath && sampleAudioPath !== oldPath) {
        safeUnlinkSample(sampleAudioPath)
      }

      const bestCandId = (candidateScore !== null && (matchedPending.candidateScore === null || candidateScore > matchedPending.candidateScore))
        ? candidateProfile.profileId
        : matchedPending.candidateProfileId
      const bestCandScore = (candidateScore !== null && (matchedPending.candidateScore === null || candidateScore > matchedPending.candidateScore))
        ? candidateScore
        : matchedPending.candidateScore

      const updated = store.upsertPendingVoiceprint({
        pendingId: matchedPending.pendingId,
        clusterKey: matchedPending.clusterKey,
        sampleAudioPath: replaceSample ? sampleAudioPath : matchedPending.sampleAudioPath,
        sampleText: replaceSample && String(text).trim() ? String(text).trim() : (matchedPending.sampleText || String(text).trim()),
        sourceId: sourceId || matchedPending.sourceId,
        eventIds: incomingEventIds,
        embeddingEngine,
        embedding: nextCentroid,
        sampleCount: matchedPending.sampleCount + incomingWeight,
        sampleQuality: replaceSample ? quality : matchedPending.sampleQuality,
        candidateProfileId: bestCandId,
        candidateScore: bestCandScore,
        durationMs: replaceSample ? Math.max(0, Number(durationMs) || 0) : matchedPending.durationMs,
        status: 'pending',
      })
      onChanged({ kind: 'audio_voiceprint_pending', pendingId: updated.pendingId, sourceId, merged: true })
      return {
        status: 'pending',
        merged: true,
        pendingId: updated.pendingId,
        candidateProfile,
        candidateScore,
        ...(trackId ? { trackId } : {}),
      }
    }

    const created = store.upsertPendingVoiceprint({
      clusterKey: trackId
        ? `vp_track_${String(trackId).replace(/[^a-zA-Z0-9_-]/g, '')}_${now().toString(36)}`
        : `vp_${now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      sampleAudioPath: sampleAudioPath || null,
      sampleText: String(text ?? '').trim(),
      sourceId: sourceId || null,
      eventIds: incomingEventIds,
      embeddingEngine,
      embedding: normVec,
      sampleCount: incomingWeight,
      sampleQuality: quality,
      candidateProfileId: candidateProfile?.profileId ?? null,
      candidateScore,
      durationMs: Math.max(0, Number(durationMs) || 0),
      status: 'pending',
    })
    logger?.info?.(`dsh-assistant: 发现未知声纹聚类（pendingId=${created.pendingId}，engine=${embeddingEngine}，candidate=${candidateProfile?.displayName ?? 'none'}）`)
    onChanged({ kind: 'audio_voiceprint_pending', pendingId: created.pendingId, sourceId, merged: false })
    return {
      status: 'pending',
      merged: false,
      pendingId: created.pendingId,
      candidateProfile,
      candidateScore,
      ...(trackId ? { trackId } : {}),
    }
  }

  /**
   * H20 慢轨轨道级高纯度声纹匹配与整轨归并（Section 6.1 Step 4 & 8.3）：
   * 同一场会议每个纯净说话人轨道只算 1 个 Top-5 SNR 加权质心，命中则整轨批量归属，
   * 未命中则整轨只生成/归并 1 个高纯度 voiceprint_pending，彻底消灭声纹碎片！
   */
  function matchOrEnqueueTrack({
    trackId = 'SPK_00',
    embedding,
    embeddingEngine = ERES2NET_EMBEDDING_ENGINE,
    sourceId = null,
    eventIds = [],
    sampleText = '',
    durationMs = 0,
    speechSec = 0,
    sampleAudioPath = null,
    pureSegmentsUsed = 1,
    avgSnrDb = 0,
    readOnly = false,
  } = {}) {
    // 将 H20 实测 SNR(dB) 映射为近似 RMS 质量因子（25 dB -> ~0.20）
    const snrProxyRms = avgSnrDb > 0 ? Math.min(0.25, Math.max(0.03, avgSnrDb / 120)) : 0.08
    const resolvedDurationMs = Number(durationMs) > 0
      ? Number(durationMs)
      : Math.round(Math.max(0, Number(speechSec) || 0) * 1000)
    return matchOrEnqueue({
      embedding,
      embeddingEngine,
      sourceId,
      eventIds,
      text: sampleText,
      durationMs: resolvedDurationMs,
      sampleAudioPath,
      sampleRms: snrProxyRms,
      sampleCount: Math.max(1, Number(pureSegmentsUsed) || 1),
      readOnly,
      trackId,
    })
  }

  /** 将已确认的人物与主人关系经由 L2 单写入口 applyPlan(user_calibration) 原子落库。 */
  function ensurePersonAndOwnerRelation({ personId = null, personName = '', relationToOwner = '' } = {}) {
    const cleanName = String(personName ?? '').trim()
    const cleanRel = String(relationToOwner ?? '').trim()
    const existingPeople = store.listPeople()
    let targetPerson = personId ? store.getPerson(personId) : null
    if (!targetPerson && cleanName) {
      targetPerson = existingPeople.find((p) => p.label.toLowerCase() === cleanName.toLowerCase() && p.status !== 'archived') ?? null
    }
    const displayName = cleanName || targetPerson?.label || ''
    if (!displayName) {
      const err = new Error('标注他人声纹需要提供姓名（personName）或已有人物 ID（personId）')
      err.code = 'INVALID_ARGUMENT'
      err.status = 400
      throw err
    }

    const calText = cleanRel
      ? `声纹标注：${displayName}（与我的关系：${cleanRel}）；本人：我`
      : `声纹标注：${displayName}`
    const evId = store.appendUserCalibrationEvent(calText, { targetType: 'person' })

    const peoplePlan = []
    let ownerPerson = existingPeople.find((p) => (p.label === '我' || (p.aliases ?? []).includes('我')) && p.status !== 'archived') ?? null
    let ownerRef = ownerPerson?.personId ?? null
    if (cleanRel && !ownerPerson) {
      ownerRef = 'p_owner'
      peoplePlan.push({
        ref: ownerRef,
        label: '我',
        aliases: ['主人'],
        evidence: [{ eventId: evId, quote: '我', polarity: 'support' }],
      })
    }

    const targetRef = targetPerson?.personId ?? 'p_target'
    if (!targetPerson) {
      peoplePlan.push({
        ref: targetRef,
        label: displayName,
        evidence: [{ eventId: evId, quote: displayName, polarity: 'support' }],
      })
    }

    const claimsPlan = []
    const relationsPlan = []
    if (cleanRel) {
      claimsPlan.push({
        subjectKind: 'person',
        subjectRef: targetRef,
        attribute: 'relation_to_owner',
        claimKind: 'background',
        value: cleanRel,
        evidence: [{ eventId: evId, quote: cleanRel, polarity: 'support' }],
      })
      if (ownerRef) {
        relationsPlan.push({
          fromKind: 'person',
          fromRef: ownerRef,
          toKind: 'person',
          toRef: targetRef,
          relationKind: 'owner_relation',
          conditionText: cleanRel,
          outcome: cleanRel,
          evidence: [{ eventId: evId, quote: cleanRel, polarity: 'support' }],
        })
      }
    }

    if (peoplePlan.length || claimsPlan.length || relationsPlan.length) {
      const applied = store.applyPlan({
        actorAuthority: 'user_calibration',
        plan: {
          people: peoplePlan,
          claims: claimsPlan,
          relations: relationsPlan,
        },
      })
      if (!applied.ok) {
        logger?.warn?.(`dsh-assistant: 声纹人物关系落库校验失败: ${JSON.stringify(applied.violations)}`)
        const err = new Error(`人物关系落库失败: ${applied.violations?.[0]?.message ?? 'unknown'}`)
        err.code = 'VOICEPRINT_L2_FAILED'
        err.status = 400
        throw err
      }
    }

    const finalPerson = targetPerson
      ?? store.listPeople().find((p) => p.label.toLowerCase() === displayName.toLowerCase() && p.status !== 'archived')
      ?? null
    return {
      personId: finalPerson?.personId ?? null,
      displayName,
      relationToOwner: cleanRel,
    }
  }

  /** 当某个声纹档案更新质心后，自动级联归并其余已达高置信阈值的待确认聚类。 */
  function cascadeResolveOpenPendings(profile, excludePendingId) {
    const cfg = store.settings?.() ?? {}
    const thresholds = resolveVoiceprintThresholds(profile.embeddingEngine, cfg)
    const open = store.listPendingVoiceprints({ status: 'pending', limit: 100 })
    const cascadedIds = []
    let extraBackfilled = 0

    for (const item of open) {
      if (item.pendingId === excludePendingId) continue
      if (item.embeddingEngine !== profile.embeddingEngine) continue
      const sc = cosineSimilarity(item.embedding, profile.centroid)
      if (sc < thresholds.high) continue

      const attrRes = store.applySpeakerAttribution(item.eventIds, {
        role: profile.status === 'ignored' ? '背景声源' : (profile.isOwner ? '我' : profile.displayName),
        authority: profile.status === 'ignored'
          ? 'external_system'
          : (profile.isOwner ? 'user_direct' : 'meeting_participant'),
        profileId: profile.profileId,
        personId: profile.personId ?? null,
        relationToOwner: profile.isOwner ? '本人' : (profile.relationToOwner || ''),
        isOwner: profile.isOwner,
        attributedBy: 'voiceprint_cascade',
      })
      extraBackfilled += attrRes.updated
      store.upsertPendingVoiceprint({
        pendingId: item.pendingId,
        status: profile.status === 'ignored' ? 'ignored' : 'confirmed',
        resolvedProfileId: profile.profileId,
      })
      cascadedIds.push(item.pendingId)
    }
    return { cascadedIds, extraBackfilled }
  }

  /**
   * 主人确认待标注声纹聚类：
   *  - action='owner' / isOwner=true：建立/更新本人声纹，回填 L1 为 role='我' + authority='user_direct'；
   *  - action='person'：关联/新建 L2 mem_people 与 mem_relations（主人关系），更新人物声纹并回填 L1 署名；
   *  - action='ignore'：归入 ignored 声纹库，后续同声源静默跳过不打扰。
   */
  function resolvePending(pendingId, input = {}) {
    const id = String(pendingId ?? '').trim()
    const pending = store.getPendingVoiceprint(id)
    if (!pending) {
      const err = new Error(`待确认声纹不存在: ${id}`)
      err.code = 'NOT_FOUND'
      err.status = 404
      throw err
    }

    const rawAction = String(input.action ?? input.resolveAction ?? '').trim().toLowerCase()
    const action = rawAction === 'ignore'
      ? 'ignore'
      : (rawAction === 'owner' || input.isOwner === true ? 'owner' : 'person')

    let profile
    let backfilled = 0
    let personId = null

    if (action === 'owner') {
      const existingOwner = store.listVoiceprintProfiles({ status: 'active' })
        .find((p) => p.isOwner && p.embeddingEngine === pending.embeddingEngine) ?? null
      const nextCentroid = existingOwner
        ? updateWeightedCentroid(existingOwner.centroid, existingOwner.sampleCount, pending.embedding, pending.sampleCount)
        : l2Normalize(pending.embedding)
      profile = store.upsertVoiceprintProfile({
        profileId: existingOwner?.profileId,
        isOwner: true,
        personId: existingOwner?.personId ?? null,
        displayName: String(input.personName ?? '').trim() || existingOwner?.displayName || '我',
        relationToOwner: '本人',
        status: 'active',
        embeddingEngine: pending.embeddingEngine,
        centroid: nextCentroid,
        sampleCount: (existingOwner?.sampleCount ?? 0) + pending.sampleCount,
        sampleAudioPath: existingOwner?.sampleAudioPath ?? pending.sampleAudioPath,
      })
      backfilled = store.applySpeakerAttribution(pending.eventIds, {
        role: '我',
        authority: 'user_direct',
        profileId: profile.profileId,
        personId: profile.personId ?? null,
        relationToOwner: '本人',
        isOwner: true,
        attributedBy: 'voiceprint_owner_confirm',
      }).updated
    } else if (action === 'ignore') {
      const existingIgnored = store.listVoiceprintProfiles({ status: 'ignored' })
        .find((p) => p.embeddingEngine === pending.embeddingEngine && cosineSimilarity(p.centroid, pending.embedding) >= 0.8) ?? null
      const nextCentroid = existingIgnored
        ? updateWeightedCentroid(existingIgnored.centroid, existingIgnored.sampleCount, pending.embedding, pending.sampleCount)
        : l2Normalize(pending.embedding)
      profile = store.upsertVoiceprintProfile({
        profileId: existingIgnored?.profileId,
        isOwner: false,
        personId: null,
        displayName: String(input.personName ?? '').trim() || existingIgnored?.displayName || '已忽略声源（路人/媒体）',
        relationToOwner: '',
        status: 'ignored',
        embeddingEngine: pending.embeddingEngine,
        centroid: nextCentroid,
        sampleCount: (existingIgnored?.sampleCount ?? 0) + pending.sampleCount,
        sampleAudioPath: existingIgnored?.sampleAudioPath ?? pending.sampleAudioPath,
      })
      backfilled = store.applySpeakerAttribution(pending.eventIds, {
        role: '背景声源',
        authority: 'external_system',
        profileId: profile.profileId,
        personId: null,
        relationToOwner: '',
        isOwner: false,
        attributedBy: 'voiceprint_ignore',
      }).updated
    } else {
      const linked = ensurePersonAndOwnerRelation({
        personId: input.personId ?? null,
        personName: input.personName ?? input.displayName ?? '',
        relationToOwner: input.relationToOwner ?? '',
      })
      personId = linked.personId
      const existingPersonProfile = store.listVoiceprintProfiles({ status: 'active' }).find((p) => (
        !p.isOwner
        && p.embeddingEngine === pending.embeddingEngine
        && ((personId && p.personId === personId) || p.displayName.toLowerCase() === linked.displayName.toLowerCase())
      )) ?? null
      const nextCentroid = existingPersonProfile
        ? updateWeightedCentroid(existingPersonProfile.centroid, existingPersonProfile.sampleCount, pending.embedding, pending.sampleCount)
        : l2Normalize(pending.embedding)
      profile = store.upsertVoiceprintProfile({
        profileId: existingPersonProfile?.profileId,
        isOwner: false,
        personId,
        displayName: linked.displayName,
        relationToOwner: linked.relationToOwner || existingPersonProfile?.relationToOwner || '',
        status: 'active',
        embeddingEngine: pending.embeddingEngine,
        centroid: nextCentroid,
        sampleCount: (existingPersonProfile?.sampleCount ?? 0) + pending.sampleCount,
        sampleAudioPath: existingPersonProfile?.sampleAudioPath ?? pending.sampleAudioPath,
      })
      backfilled = store.applySpeakerAttribution(pending.eventIds, {
        role: linked.displayName,
        authority: 'meeting_participant',
        profileId: profile.profileId,
        personId,
        relationToOwner: profile.relationToOwner,
        isOwner: false,
        attributedBy: 'voiceprint_person_confirm',
      }).updated
    }

    const updatedPending = store.upsertPendingVoiceprint({
      pendingId: pending.pendingId,
      status: action === 'ignore' ? 'ignored' : 'confirmed',
      resolvedProfileId: profile.profileId,
    })

    const cascade = cascadeResolveOpenPendings(profile, pending.pendingId)
    const totalBackfilled = backfilled + cascade.extraBackfilled

    logger?.info?.(
      `dsh-assistant: 声纹确认完成（pendingId=${pending.pendingId}，action=${action}，profile=${profile.displayName}，`
      + `backfilledEvents=${totalBackfilled}，cascaded=${cascade.cascadedIds.length}）`,
    )
    onChanged({
      kind: 'audio_voiceprint_resolved',
      pendingId: pending.pendingId,
      profileId: profile.profileId,
      sourceId: pending.sourceId,
      action,
    })

    return {
      ok: true,
      action,
      pending: sanitizePending(updatedPending, new Map([[profile.profileId, profile]])),
      profile: sanitizeProfile(profile),
      personId,
      backfilledEvents: totalBackfilled,
      cascadedPendingIds: cascade.cascadedIds,
    }
  }

  function sanitizeProfile(p) {
    if (!p) return null
    return {
      profileId: p.profileId,
      isOwner: p.isOwner,
      personId: p.personId,
      displayName: p.displayName,
      relationToOwner: p.relationToOwner,
      status: p.status,
      embeddingEngine: p.embeddingEngine,
      embeddingDim: Array.isArray(p.centroid) ? p.centroid.length : 0,
      sampleCount: p.sampleCount,
      hasAudio: Boolean(p.sampleAudioPath && existsSync(p.sampleAudioPath)),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    }
  }

  function sanitizePending(item, profileMap) {
    if (!item) return null
    const cand = item.candidateProfileId ? profileMap.get(item.candidateProfileId) ?? null : null
    const hasAudio = Boolean(item.sampleAudioPath && existsSync(item.sampleAudioPath))
    return {
      pendingId: item.pendingId,
      clusterKey: item.clusterKey,
      sampleText: item.sampleText,
      sourceId: item.sourceId,
      eventIds: item.eventIds,
      eventCount: item.eventIds.length,
      sampleCount: item.sampleCount,
      durationMs: item.durationMs,
      embeddingEngine: item.embeddingEngine,
      embeddingDim: Array.isArray(item.embedding) ? item.embedding.length : 0,
      hasAudio,
      audioUrl: hasAudio ? `/plugins/dsh-assistant/workbench/voiceprints/samples/${encodeURIComponent(item.pendingId)}/audio` : null,
      candidateProfileId: item.candidateProfileId,
      candidateName: cand?.displayName ?? null,
      candidateRelation: cand?.relationToOwner ?? '',
      candidateIsOwner: Boolean(cand?.isOwner),
      candidateScore: item.candidateScore,
      status: item.status,
      resolvedProfileId: item.resolvedProfileId,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      resolvedAt: item.resolvedAt,
    }
  }

  function listVoiceprints() {
    const rawProfiles = store.listVoiceprintProfiles()
    const profileMap = new Map(rawProfiles.map((p) => [p.profileId, p]))
    const rawPending = store.listPendingVoiceprints({ status: 'pending', limit: 50 })
    const totalPending = typeof store.countPendingVoiceprints === 'function'
      ? store.countPendingVoiceprints({ status: 'pending' })
      : rawPending.length
    const eres2netPending = typeof store.countPendingVoiceprints === 'function'
      ? store.countPendingVoiceprints({ status: 'pending', embeddingEngine: ERES2NET_EMBEDDING_ENGINE })
      : rawPending.filter((p) => p.embeddingEngine === ERES2NET_EMBEDDING_ENGINE).length
    const eres2netProfiles = rawProfiles.filter((p) => p.embeddingEngine === ERES2NET_EMBEDDING_ENGINE && p.status === 'active').length
    const legacyProfiles = rawProfiles.filter((p) => p.embeddingEngine !== ERES2NET_EMBEDDING_ENGINE && p.status === 'active').length
    return {
      enabled: isEnabled(),
      profiles: rawProfiles.map(sanitizeProfile),
      pending: rawPending.map((p) => sanitizePending(p, profileMap)),
      stats: {
        ownerRegistered: rawProfiles.some((p) => p.isOwner && p.status === 'active'),
        ownerEres2NetReady: rawProfiles.some((p) => p.isOwner && p.status === 'active' && p.embeddingEngine === ERES2NET_EMBEDDING_ENGINE),
        activeProfiles: rawProfiles.filter((p) => p.status === 'active').length,
        ignoredProfiles: rawProfiles.filter((p) => p.status === 'ignored').length,
        eres2netProfiles,
        legacyProfiles,
        pendingCount: totalPending,
        pendingShown: rawPending.length,
        eres2netPending,
        legacyPending: Math.max(0, totalPending - eres2netPending),
      },
    }
  }

  /**
   * Phase 3 平滑声纹引擎迁移：
   * 从本机已确认档案的 `sampleAudioPath` 调用 H20 `/v1/voiceprint/embed` 提取 192 维 ERes2NetV2 质心，
   * 保留历史 CAM++ 档案用于断网本地兜底，绝不混算不同引擎的余弦相似度！
   */
  async function migrateProfilesToEngine({
    extractEmbedding,
    targetEngine = ERES2NET_EMBEDDING_ENGINE,
    force = false,
  } = {}) {
    if (typeof extractEmbedding !== 'function') {
      throw new Error('migrateProfilesToEngine 需要 extractEmbedding 函数')
    }
    const allProfiles = store.listVoiceprintProfiles()
    const targetByIdentity = new Map()
    for (const p of allProfiles) {
      if (p.embeddingEngine !== targetEngine) continue
      const key = p.isOwner
        ? 'owner'
        : `${p.status}:${p.personId || p.displayName.toLowerCase()}`
      targetByIdentity.set(key, p)
    }

    const migrated = []
    const skipped = []
    const failed = []

    for (const p of allProfiles) {
      if (p.embeddingEngine === targetEngine) continue
      const identityKey = p.isOwner
        ? 'owner'
        : `${p.status}:${p.personId || p.displayName.toLowerCase()}`
      const existingTarget = targetByIdentity.get(identityKey) ?? null
      if (existingTarget && !force) {
        skipped.push({ profileId: p.profileId, displayName: p.displayName, reason: 'already_migrated', targetProfileId: existingTarget.profileId })
        continue
      }
      if (!p.sampleAudioPath || !existsSync(p.sampleAudioPath)) {
        skipped.push({ profileId: p.profileId, displayName: p.displayName, reason: 'sample_audio_missing' })
        continue
      }
      try {
        const res = await extractEmbedding({ audioPath: p.sampleAudioPath })
        const vec = l2Normalize(res?.embedding ?? [])
        if (!vec.length) {
          failed.push({ profileId: p.profileId, displayName: p.displayName, error: 'empty_embedding' })
          continue
        }
        const resolvedEngine = String(res?.embeddingEngine || targetEngine).trim() || targetEngine
        const upserted = store.upsertVoiceprintProfile({
          ...(existingTarget ? { profileId: existingTarget.profileId } : {}),
          isOwner: p.isOwner,
          personId: p.personId,
          displayName: p.displayName,
          relationToOwner: p.relationToOwner,
          status: p.status,
          embeddingEngine: resolvedEngine,
          centroid: vec,
          sampleCount: Math.max(1, p.sampleCount),
          sampleAudioPath: p.sampleAudioPath,
        })
        targetByIdentity.set(identityKey, upserted)
        const cascade = cascadeResolveOpenPendings(upserted, null)
        migrated.push({
          sourceProfileId: p.profileId,
          targetProfileId: upserted.profileId,
          displayName: upserted.displayName,
          embeddingEngine: resolvedEngine,
          snrDb: res?.snrDb ?? null,
          cascadedPendingCount: cascade.cascadedIds.length,
          backfilledEvents: cascade.extraBackfilled,
        })
      } catch (err) {
        failed.push({
          profileId: p.profileId,
          displayName: p.displayName,
          error: err?.message ?? String(err),
        })
      }
    }

    if (migrated.length > 0) {
      onChanged({ kind: 'audio_voiceprint_migrated', targetEngine, migratedCount: migrated.length })
    }
    return {
      ok: true,
      targetEngine,
      migratedCount: migrated.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      migrated,
      skipped,
      failed,
    }
  }

  /**
   * Phase 3 历史碎片化待确认声纹清洗（清理 CAM++/acoustic 单句碎片，保留 ERes2NetV2 轨道级高纯度聚类与全部已确认档案）。
   */
  function cleanupFragmentedPending({
    legacyEnginesOnly = true,
    excludeEngine = ERES2NET_EMBEDDING_ENGINE,
    maxSampleCount = null,
    maxDurationMs = null,
    dryRun = false,
    removeAudioFiles = true,
  } = {}) {
    if (typeof store.dismissFragmentedPendingVoiceprints !== 'function') {
      return { ok: false, error: 'store_cleanup_unavailable' }
    }
    const res = store.dismissFragmentedPendingVoiceprints({
      excludeEngine,
      legacyEnginesOnly,
      maxSampleCount,
      maxDurationMs,
      dryRun,
    })
    let removedFiles = 0
    if (!dryRun && removeAudioFiles && Array.isArray(res.samplePaths) && res.samplePaths.length) {
      const protectedPaths = new Set(
        store.listVoiceprintProfiles()
          .map((p) => p.sampleAudioPath)
          .filter(Boolean)
          .map((p) => resolve(String(p))),
      )
      for (const fp of res.samplePaths) {
        try {
          if (protectedPaths.has(resolve(String(fp)))) continue
          safeUnlinkSample(fp)
          removedFiles += 1
        } catch (unlinkErr) {
          logger?.debug?.(`dsh-assistant: 清理历史碎片声纹音频失败: ${unlinkErr?.message ?? unlinkErr}`)
        }
      }
    }
    if (!dryRun && res.dismissed > 0) {
      onChanged({ kind: 'audio_voiceprint_cleaned', dismissed: res.dismissed })
    }
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      matched: res.matched,
      dismissed: res.dismissed,
      byEngine: res.byEngine,
      removedFiles,
    }
  }

  function listPending({ status = 'pending', limit = 50 } = {}) {
    const rawProfiles = store.listVoiceprintProfiles()
    const profileMap = new Map(rawProfiles.map((p) => [p.profileId, p]))
    const rows = store.listPendingVoiceprints({ status, limit })
    return {
      pending: rows.map((p) => sanitizePending(p, profileMap)),
      count: rows.length,
      totalCount: typeof store.countPendingVoiceprints === 'function'
        ? store.countPendingVoiceprints({ status })
        : rows.length,
    }
  }

  function deleteProfile(profileId) {
    const existing = store.getVoiceprintProfile(profileId)
    if (!existing) {
      const err = new Error(`声纹档案不存在: ${profileId}`)
      err.code = 'NOT_FOUND'
      err.status = 404
      throw err
    }
    const deleted = store.deleteVoiceprintProfile(profileId)
    if (deleted) {
      onChanged({ kind: 'audio_voiceprint_deleted', profileId })
    }
    return { ok: deleted, profileId }
  }

  function getSampleAudioPath(pendingId) {
    const item = store.getPendingVoiceprint(pendingId)
    if (!item || !item.sampleAudioPath) return null
    return {
      pendingId: item.pendingId,
      audioPath: item.sampleAudioPath,
      audioMime: item.sampleAudioPath.endsWith('.ogg') ? 'audio/ogg' : 'audio/wav',
    }
  }

  return {
    sampleDir,
    isEnabled,
    matchOrEnqueue,
    matchOrEnqueueTrack,
    resolvePending,
    migrateProfilesToEngine,
    cleanupFragmentedPending,
    listVoiceprints,
    listPending,
    deleteProfile,
    getSampleAudioPath,
  }
}
