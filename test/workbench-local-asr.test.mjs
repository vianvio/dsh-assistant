/**
 * test/workbench-local-asr.test.mjs —— Step 1 + Step 2 单元测试：
 *  1. L2 记忆实体热词抽取（People > Domains > Active Matters > 基础专词）与保守大小写归一；
 *  2. 长录音静音间隙切分（6-8h 录音按 gapSplitMs 拆成独立对话段）；
 *  3. DWS Audio-Only 同步（零云端转写调用，直接归档未转写 status=15 的 A1 .ogg 音频）→ 本地 ASR → L1 + Episode 入队。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryStore, DEFAULT_SETTINGS } from '../src/workbench-memory-store.js'
import { createCapture } from '../src/workbench-capture.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { registerWorkbenchTools } from '../src/workbench-tools.js'
import {
  buildMemoryAsrContext,
  applyEntityLexiconHints,
  splitSegmentsByGap,
  createLocalAsrRunner,
} from '../src/workbench-local-asr.js'
import {
  stripHarnessNoise,
  stripWorkbenchMarkers,
  condenseSessionEvents,
  condenseUserText,
  extractVisibleEventText,
} from '../src/workbench-memory-rules.js'
import { resolveRoleCallConfig } from '../src/workbench-telemetry.js'

test('buildMemoryAsrContext ranks People > Domains > Matters and applyEntityLexiconHints preserves meaning', () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  try {
    assert.equal(DEFAULT_SETTINGS.recordingTranscriptMode, 'local_asr')
    store.appendEpisodicEvents({
      source: { id: 'session:seed', kind: 'session', title: 'seed', version: 1 },
      events: [{ eventId: 'ev:seed:1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '林明在推进 FlowEngine 与 MemCore 还有 mesh-bridge 改造。' }],
    })
    const applied = store.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        people: [{ ref: 'p1', label: '林明', aliases: ['发言人1', '老林'], evidence: [{ eventId: 'ev:seed:1', quote: '林明', polarity: 'support' }] }],
        domains: [
          { ref: 'd1', name: 'FlowEngine（workflow-core）', aliases: ['flow-web'], definition: '工作流平台', evidence: [{ eventId: 'ev:seed:1', quote: 'FlowEngine', polarity: 'support' }] },
          { ref: 'd2', name: 'MemCore（记忆引擎）', definition: '记忆架构', evidence: [{ eventId: 'ev:seed:1', quote: 'MemCore', polarity: 'support' }] },
        ],
        matters: [
          { ref: 'm1', domainRef: 'd1', identityAttrs: { topic: 'mesh-bridge 改造' }, title: 'mesh-bridge 改造', summary: '推进中', lifecycleStatus: 'active', evidence: [{ eventId: 'ev:seed:1', quote: 'mesh-bridge 改造', polarity: 'support' }] },
        ],
      },
    })
    assert.equal(applied.ok, true)

    const ctx = buildMemoryAsrContext(store)
    assert.equal(ctx.hotwords[0], '林明', '人物姓名必须最高权排最前')
    assert.equal(ctx.hotwords.includes('老林'), true)
    assert.equal(ctx.hotwords.includes('发言人1'), false, '占位符发言人编号不得混入热词')
    assert.equal(ctx.hotwords.includes('FlowEngine'), true)
    assert.equal(ctx.hotwords.includes('MemCore'), true)
    assert.equal(ctx.hotwords.includes('mesh-bridge'), true)
    assert.equal(ctx.hotwords.includes('DeepSeek'), true)

    const norm = applyEntityLexiconHints('今天把 flowengine 和 memcore 接到 deepseek 上了', ctx)
    assert.equal(norm.changed, true)
    assert.equal(norm.text, '今天把 FlowEngine 和 MemCore 接到 DeepSeek 上了')
  } finally {
    store.close()
  }
})

test('splitSegmentsByGap splits all-day recording across long silence gaps', () => {
  const segs = [
    { index: 1, startMs: 10_000, endMs: 25_000, gapBeforeMs: 0, text: '上午讨论 FlowEngine' },
    { index: 2, startMs: 30_000, endMs: 45_000, gapBeforeMs: 5_000, text: '继续上午议题' },
    { index: 3, startMs: 3_600_000, endMs: 3_620_000, gapBeforeMs: 3_555_000, text: '下午讨论 MemCore' },
  ]
  const groups = splitSegmentsByGap(segs, { gapSplitMs: 10 * 60_000 })
  assert.equal(groups.length, 2)
  assert.equal(groups[0].length, 2)
  assert.equal(groups[1].length, 1)
})

test('DWS audio-only local_asr capture: archives status=15 untranscribed Ogg with 0 cloud transcript calls & splits episodes', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-cap-'))
  try {
    store.updateSettings({
      recordingEnabled: true,
      recordingTranscriptMode: 'local_asr',
      localAsrGapSplitMinutes: 10,
    })

    let cloudTranscriptCalled = 0
    let archivedCalls = 0
    const fakeDws = {
      async listMinutes() {
        return {
          rows: [
            {
              taskUuid: 'a1-raw-001',
              title: '2026-11-20 18:52:23 文件',
              occurredAt: '2026-11-20T10:52:23.000Z',
              durationMs: 376 * 60_000,
              status: 15,
              raw: { hardwareFileInfoModel: { deviceId: 184650510 } },
            },
          ],
          complete: true,
        }
      },
      async readTranscript() {
        cloudTranscriptCalled += 1
        throw new Error('local_asr 模式绝不允许调用云端逐字稿接口')
      },
      async archiveRecording({ taskUuid, dir: outDir, base }) {
        archivedCalls += 1
        const p = join(outDir, `${base}.ogg`)
        await writeFile(p, Buffer.from('OggS\x00\x02OpusHead'))
        return { status: 'archived', path: p, bytes: 14, ext: '.ogg', mediaType: 'audio/ogg', sha256: 'sha-ogg-1', verified: true }
      },
    }

    let asrInput = null
    const localAsr = createLocalAsrRunner({
      store,
      pythonPath: process.execPath, // 仅用于通过 existsSync 检查；实际由 execFileImpl 接管
      execFileImpl: async (_bin, args) => {
        asrInput = args
        return {
          stdout: JSON.stringify({
            ok: true,
            engine: 'mlx-audio',
            model: 'mlx-community/Fun-ASR-Nano-2512',
            audioDurationMs: 3_700_000,
            speechDurationMs: 120_000,
            silenceRatio: 0.9676,
            hotwordsUsed: ['DeepSeek', 'DSH'],
            timings: { totalSec: 4.2, realtimeSpeedX: 28.5 },
            segments: [
              { index: 1, startMs: 10_000, endMs: 25_000, gapBeforeMs: 0, speaker: '发言人', text: '上午用 deepseek 验证工作台。' },
              { index: 2, startMs: 28_000, endMs: 42_000, gapBeforeMs: 3_000, speaker: '发言人', text: '下午继续联调录音同步。' },
              { index: 3, startMs: 1_800_000, endMs: 1_820_000, gapBeforeMs: 1_758_000, speaker: '发言人', text: '晚间复盘：决定全部走本地转写。' },
            ],
          }),
          stderr: '',
        }
      },
    })

    const enqueued = []
    const capture = createCapture({
      store,
      dws: fakeDws,
      localAsr,
      archiveDir: dir,
      onEpisodeEnqueued: (ep) => enqueued.push(ep),
    })

    const res = await capture.captureRecordings()
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'local_asr')
    assert.equal(res.archived, 1)
    assert.equal(res.queuedForAsr, 1, '音频归档后应非阻塞入队 audio_transcribe')
    assert.equal(cloudTranscriptCalled, 0, '严禁消耗云端转写接口')
    assert.equal(archivedCalls, 1)

    // 验证任务队列隔离：digester 只认 episode_digest，绝不抢占 audio_transcribe！
    await capture.whenAudioIdle()
    assert.ok(asrInput.includes('--hotwords-json'))
    assert.equal(store.taskQueueStats({ types: ['audio_transcribe'] }).done, 1)

    // 幂等校验：二次同步不重复下载也不重复入队
    const res2 = await capture.captureRecordings()
    assert.equal(res2.archived, 0)
    assert.equal(res2.queuedForAsr, 0)
    assert.equal(archivedCalls, 1)

    // L1 事件校验（英文专词保守大小写归一 + 保留 rawText 溯源）
    const events = store.listSourceEvents('recording:a1-raw-001', { version: 1 })
    assert.equal(events.length, 3)
    assert.equal(events[0].content, '上午用 DeepSeek 验证工作台。')
    assert.equal(events[0].locator.rawText, '上午用 deepseek 验证工作台。')

    // 毫秒级确定性录音逐字稿检索（0 LLM，带前后上下文）
    const hits = store.searchRecordingTranscripts('本地转写', { limit: 5, contextWindow: 1 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].taskUuid, 'a1-raw-001')
    assert.equal(hits[0].context.length, 2)
    assert.equal(hits[0].context.some((c) => c.isHit && c.text.includes('本地转写')), true)

    // 长静音切分校验：1758s > 10min → 自动拆成 2 个独立 meeting Episode 并全部入队
    assert.equal(enqueued.length, 2)
    assert.equal(enqueued[0].title.includes('对话段 1/2'), true)
    assert.equal(enqueued[1].title.includes('对话段 2/2'), true)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Fixed hidden assistant dir hard isolation + whitelist capture + standard dsh_assistant_recordings tool', async () => {
  const store = createMemoryStore({ filePath: ':memory:' })
  const rootDir = await mkdtemp(join(tmpdir(), 'dsh-asst-ws-'))
  const assistantDir = join(rootDir, '.assistant-workspace')
  const businessDir = join(rootDir, 'biz-flowengine')
  const outsideDir = join(rootDir, 'outside-project')
  try {
    store.updateSettings({
      sessionEnabled: true,
      recordingEnabled: true,
      workspacePaths: [businessDir, assistantDir], // 即使误填了固定隐藏目录也必须被系统硬不变量拦截！
    })

    const createdSessions = []
    const sessionsMap = new Map([
      ['ses:biz', { header: { id: 'ses:biz', cwd: businessDir, createdAt: Date.now() }, events: [{ seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '推进 FlowEngine 上线验收。' }] } }] }],
      ['ses:asst-1', { header: { id: 'ses:asst-1', cwd: assistantDir, createdAt: Date.now() }, events: [{ seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '小助理帮我查一下最近录音。' }] } }] }],
      ['ses:asst-sub', { header: { id: 'ses:asst-sub', cwd: join(assistantDir, 'sub'), createdAt: Date.now() }, events: [{ seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '小助理子目录对话。' }] } }] }],
      ['ses:bound', { header: { id: 'ses:bound', cwd: businessDir, createdAt: Date.now() }, events: [{ seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '已绑定的小助理主对话。' }] } }] }],
      ['ses:out', { header: { id: 'ses:out', cwd: outsideDir, createdAt: Date.now() }, events: [{ seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '白名单外项目会话。' }] } }] }],
    ])

    const fakeCtx = {
      sessionController: {
        async create(opts) {
          const sid = `ses:created:${createdSessions.length + 1}`
          createdSessions.push({ sessionId: sid, cwd: opts?.cwd ?? null })
          sessionsMap.set(sid, { header: { id: sid, cwd: opts?.cwd ?? null, createdAt: Date.now() }, events: [] })
          return { sessionId: sid }
        },
        async rename() {},
      },
      sessionQuery: {
        async listSessions() { return [...sessionsMap.values()].map((x) => ({ header: x.header })) },
        async readSession(id) { return { events: sessionsMap.get(id)?.events ?? [] } },
        async readTitle(id) { return { title: id } },
      },
      tools: (() => {
        const reg = new Map()
        return {
          reg,
          register(def) { reg.set(def.name, def); return () => reg.delete(def.name) },
        }
      })(),
    }

    store.setBinding({ sessionId: 'ses:bound', title: '我的工作助理', cwd: assistantDir }, 0)

    const fakeDws = {
      async listMinutes() { return { rows: [{ taskUuid: 'rec-std-1', title: '周末社区活动讨论', occurredAt: '2026-11-20T10:00:00Z', status: 15 }] } },
      async archiveRecording({ dir, base }) {
        const p = join(dir, `${base}.ogg`)
        await writeFile(p, Buffer.from('OggS\x00\x02OpusHead'))
        return { status: 'archived', path: p, bytes: 14, ext: '.ogg', mediaType: 'audio/ogg', sha256: 'sha-std-1', verified: true }
      },
    }
    const localAsr = createLocalAsrRunner({
      store,
      pythonPath: process.execPath,
      execFileImpl: async () => ({
        stdout: JSON.stringify({
          ok: true,
          engine: 'mlx-audio',
          model: 'mlx-community/Fun-ASR-Nano-2512',
          audioDurationMs: 60_000,
          speechDurationMs: 20_000,
          silenceRatio: 0.66,
          segments: [{ index: 1, startMs: 1000, endMs: 5000, gapBeforeMs: 0, speaker: '发言人', text: '周六上午九点社区中心集合参加志愿活动。' }],
        }),
        stderr: '',
      }),
    })

    const capture = createCapture({
      ctx: fakeCtx,
      store,
      dws: fakeDws,
      localAsr,
      archiveDir: join(rootDir, 'recordings'),
      defaultAssistantWorkspace: assistantDir,
    })
    const core = createWorkbenchCore({
      ctx: fakeCtx,
      store,
      capture,
      defaultAssistantWorkspace: assistantDir,
    })
    const disposeTools = registerWorkbenchTools(fakeCtx, core)

    try {
      // 1) 新建小助理会话默认自动落入统一 assistantWorkspacePath，且目录自动创建
      const created = await core.createSession({ title: '我的工作助理' })
      assert.equal(created.cwd, assistantDir)
      assert.equal(core.snapshot().capabilities.assistantWorkspacePath, assistantDir)

      // 2) 全量扫描 + 事件级 sessionIds 触发，均严格过滤小助理专属目录 / 绑定会话 / 排除目录 / 白名单外目录！
      const cap1 = await capture.captureSessions({ settleNow: false })
      assert.equal(cap1.ok, true)
      assert.equal(cap1.scoped, 1, '只允许采集唯一命中的业务会话 ses:biz')
      assert.equal(cap1.filteredAssistant >= 3, true)
      assert.equal(store.getSource('session:ses:biz') != null, true)
      assert.equal(store.getSource('session:ses:asst-1'), null)
      assert.equal(store.getSource('session:ses:asst-sub'), null)
      assert.equal(store.getSource('session:ses:bound'), null)
      assert.equal(store.getSource('session:ses:out'), null)

      // 事件总线点名传 sessionIds 也绝不能绕过硬隔离与白名单规则
      const capEvent = await capture.captureSessions({ sessionIds: ['ses:asst-1', 'ses:out', 'ses:bound'] })
      assert.equal(capEvent.scoped, 0)

      // 3) 标准确定性录音工具 dsh_assistant_recordings：sync -> list -> search（0 Agent 写脚本！）
      const recTool = fakeCtx.tools.reg.get('dsh_assistant_recordings')
      assert.ok(recTool, '必须注册标准确定性工具 dsh_assistant_recordings')
      const syncOut = await recTool.execute({ action: 'sync' }, { agent: { id: 'ses:bound' }, callId: 'c1' })
      assert.equal(syncOut.archived, 1)
      assert.equal(syncOut.queuedForAsr, 1)
      await capture.whenAudioIdle()

      const listOut = await recTool.execute({ action: 'list' }, { agent: { id: 'ses:bound' }, callId: 'c2' })
      assert.equal(listOut.recordings.length, 1)
      assert.equal(listOut.recordings[0].asrStatus, 'completed')

      const searchOut = await recTool.execute({ action: 'search', query: '社区 志愿' }, { agent: { id: 'ses:bound' }, callId: 'c3' })
      assert.equal(searchOut.hits.length, 1)
      assert.equal(searchOut.hits[0].text.includes('志愿活动'), true)
    } finally {
      disposeTools()
    }
  } finally {
    store.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

test('stripHarnessNoise eliminates DSH <system-reminder>, Time sampled, and checkpoint noise + Stage 2 maxTokens=24576', () => {
  const sysReminder = '<system-reminder>\nThe available skill catalog changed.\n...\n</system-reminder>'
  const timeSample = 'Time sampled while preparing turn 7, step 1: 2026-11-20T23:05:04+08:00[Asia/Shanghai]\nBrowser time zone for this request: Asia/Shanghai. Interpret otherwise-unqualified dates and times in this zone.\nElapsed since the preceding model-visible message: 14h 44m 48s.'
  const checkpoint = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.\n\n<compacted-summary>\nAntigravity 模式的对话上下文由供给端维护。\n</compacted-summary>'

  assert.equal(stripHarnessNoise(sysReminder), '')
  assert.equal(stripHarnessNoise(timeSample), '')
  assert.equal(stripHarnessNoise(checkpoint), '')
  assert.equal(stripWorkbenchMarkers(`${sysReminder}\n\n请把本地 ASR 接入工作台\n\n${timeSample}`), '请把本地 ASR 接入工作台')

  // 纯框架噪音会话（如定时/轮询中间态）必须判定 trivial=true（0 LLM 跳过）
  const pureNoise = condenseSessionEvents([
    { eventId: 'e1', authority: 'user_direct', content: sysReminder },
    { eventId: 'e2', authority: 'user_direct', content: timeSample },
    { eventId: 'e3', authority: 'user_direct', content: checkpoint },
    { eventId: 'e4', authority: 'assistant_statement', content: '正在等待后台脚本执行完成。' },
  ])
  assert.equal(pureNoise.trivial, true)
  assert.equal(pureNoise.stats.userChars, 0)

  // 混合消息保留人类真实表达
  const mixed = condenseSessionEvents([
    { eventId: 'e5', authority: 'user_direct', content: `${sysReminder}\n复用现在的dws，只用本地asr，方案简化且可控` },
  ])
  assert.equal(mixed.trivial, false)
  assert.equal(mixed.events[0].rendered, '复用现在的dws，只用本地asr，方案简化且可控')

  // 超长用户日志粘贴（>3000 字）做保守头尾折叠，正常短消息不折叠
  const shortMsg = '常规用户指令保持 100% 原样。'
  assert.equal(condenseUserText(shortMsg), shortMsg)
  const giantLog = 'A'.repeat(1600) + 'LOG_MIDDLE'.repeat(300) + 'Z'.repeat(1500)
  const folded = condenseUserText(giantLog)
  assert.equal(folded.length < giantLog.length, true)
  assert.equal(folded.startsWith('A'.repeat(1400)), true)
  assert.equal(folded.endsWith('Z'.repeat(1200)), true)

  // Stage 2 attention_synthesis maxTokens 升至 24576 防 max 思考截断
  const s2Cfg = resolveRoleCallConfig('attention_synthesis', { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })
  assert.equal(s2Cfg.ok, true)
  assert.equal(s2Cfg.maxTokens, 24576)

  // 协议级门控：extractVisibleEventText 必须依据 DSH event.data.source.kind 直接拦掉所有非人类注入（即使未来换文案也不漏！）
  for (const kind of ['time-context', 'skill-catalog', 'agent-instructions', 'runtime-context', 'compact-checkpoint', 'tool-jobs', 'repeat-tool-reminder']) {
    const res = extractVisibleEventText({
      type: 'user/message',
      data: { role: 'user', source: { kind }, content: [{ type: 'text', text: '任意未来可能改版的新框架提示文案' }] },
    })
    assert.equal(res.authority, null, `source.kind=${kind} 不得被当成 user_direct`)
    assert.equal(res.skipped, `non_human_source:${kind}`)
  }
  const realHuman = extractVisibleEventText({
    type: 'user/message',
    data: { role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '帮我核对上线时间' }] },
  })
  assert.equal(realHuman.authority, 'user_direct')
  assert.equal(realHuman.text, '帮我核对上线时间')
  const questionReply = extractVisibleEventText({
    type: 'user/message',
    data: { role: 'user', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: '选方案 A' }] },
  })
  assert.equal(questionReply.authority, 'user_direct')
})
