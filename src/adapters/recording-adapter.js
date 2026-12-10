/**
 * recording-adapter —— 钉钉 A1 会议录音通道策略（Adapter + Strategy）。
 *
 * 内聚录音同步、静音切段、本地 ASR 与会后即时综合策略。
 */

import { defineSourceAdapter } from './source-adapter.js'

export function createRecordingAdapter(settings = {}) {
  return defineSourceAdapter({
    id: 'dingtalk-recording',
    sourceKind: 'recording',
    context: 'meeting',
    boundaryPolicy: {
      gapSplitMinutes: Math.max(1, Number(settings.localAsrGapSplitMinutes ?? 10)),
      pollIntervalMinutes: Math.max(5, Number(settings.syncPolicies?.recordings?.intervalMinutes ?? 20)),
      transcriptMode: settings.recordingTranscriptMode === 'cloud' ? 'cloud' : 'local_asr',
      archiveAudio: settings.archiveAudio !== false,
    },
    authorityPolicy: {
      transcriptSegment: { authority: 'meeting_participant', actor: 'participant', signalKind: 'fact_assertion' },
    },
    extractionProfile: {
      episodeKind: 'meeting',
      extractPeople: true,
      immediateSynthesis: true,
      allowProgressSignals: false,
    },
  })
}
