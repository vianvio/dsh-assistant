import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createVoiceprintManager } from '../src/workbench-audio-voiceprint.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler } from '../src/workbench-endpoint.js'
import { chromePath, launchBrowser } from './workbench-browser.mjs'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }
const HAS_CHROME = existsSync(chromePath())

/** Generate a valid PCM 16kHz mono 16-bit WAV buffer (durationSec seconds) so real Chrome <audio> plays cleanly. */
function makeSilentWav(durationSec = 2.5, sampleRate = 16000) {
  const numSamples = Math.floor(sampleRate * durationSec)
  const dataBytes = numSamples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM chunk size
  buf.writeUInt16LE(1, 20) // PCM format
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  // Tiny low-amplitude sine wave so audio decodes cleanly
  for (let i = 0; i < numSamples; i += 1) {
    const v = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 200)
    buf.writeInt16LE(v, 44 + i * 2)
  }
  return buf
}

test('Real Headless Chrome E2E: P0 滚动与焦点/播放防打断 + 声纹试听标注重构 + 3-Tab 配置页与暗色窄屏核验', {
  skip: !HAS_CHROME ? 'Chrome binary unavailable' : false,
  timeout: 60_000,
}, async (t) => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'wb-ui-refactor-e2e-'))
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  let coreRef = null
  const voiceprints = createVoiceprintManager({
    store,
    archiveDir: tmpDir,
    onChanged: (ev) => coreRef?.notify?.(ev),
    logger: silentLogger,
  })
  const captureShim = {
    voiceprints,
    status: () => ({
      audio: {
        providers: [],
        activeStreams: [],
        asrWorker: { remote: { enabled: true } },
        voiceprints: voiceprints.listVoiceprints().stats,
      },
    }),
    recentHeard: () => ({ segments: [], providers: [], activeStreams: [], isListeningLive: false }),
    liveContext: () => ({
      participants: [],
      relatedMatters: [],
      oralTodos: [],
      pendingVoiceprintsCount: voiceprints.listPending().count,
    }),
  }
  const core = createWorkbenchCore({
    store,
    capture: captureShim,
    logger: silentLogger,
    now: () => Date.parse('2026-12-10T10:00:00Z'),
  })
  coreRef = core

  // 配置：启用工作区 + DWS + A1 + H20 远端语音中枢
  store.updateSettings({
    onboardingCompleted: true,
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    sessionEnabled: true,
    workspacePaths: ['/tmp/demo-alpha', '/tmp/demo-beta'],
    recordingEnabled: true,
    dwsProfile: 'default',
    audioSources: {
      a1Ble: { enabled: true, autoDiscoverDefaultConfig: true, syncOfflineOnConnect: true },
      dingtalkDws: { enabled: true },
      remoteAsr: { enabled: true, mode: 'auto', transport: 'dsh_host_mcp', slowRefineEnabled: true },
    },
  })
  store.setBinding({ sessionId: 'sess-ui-e2e', title: '小助理', cwd: '/tmp/.assistant' }, 0)

  // 预置已建声纹档案（本人 + 同事 + 已忽略）
  store.upsertVoiceprintProfile({
    profileId: 'vp_owner_1',
    isOwner: true,
    displayName: '我',
    relationToOwner: '本人',
    status: 'active',
    embeddingEngine: '3dspeaker-eres2netv2-zh-192',
    centroid: [1, 0, 0],
    sampleCount: 6,
  })
  const colleagueProfile = store.upsertVoiceprintProfile({
    profileId: 'vp_zm_1',
    isOwner: false,
    displayName: '张明',
    relationToOwner: '同事',
    status: 'active',
    embeddingEngine: '3dspeaker-eres2netv2-zh-192',
    centroid: [0, 1, 0],
    sampleCount: 4,
  })
  store.upsertVoiceprintProfile({
    profileId: 'vp_ign_1',
    isOwner: false,
    displayName: '背景播报',
    status: 'ignored',
    embeddingEngine: 'campp-legacy',
    centroid: [0, 0, 1],
    sampleCount: 2,
  })

  // 预置 7 条待确认声纹（附真实可播放 WAV 样本 + 第 1 条带候选人 + 第 7 条带旧引擎以激活清理旧碎片按钮）
  const wavBuf = makeSilentWav(3.0)
  for (let i = 1; i <= 7; i += 1) {
    const wavPath = join(tmpDir, `sample-${i}.wav`)
    await writeFile(wavPath, wavBuf)
    store.upsertPendingVoiceprint({
      pendingId: `vpp_${i}`,
      clusterKey: `spk_${i}`,
      sampleAudioPath: wavPath,
      sampleText: `第 ${i} 段待确认说话人示例原话，用于验证最多两行截断与悬停查看完整句以及紧凑试听卡片排布效果。`,
      embeddingEngine: i === 7 ? 'campp-legacy' : '3dspeaker-eres2netv2-zh-192',
      embedding: [0.1 * i, 0.2, 0.3],
      sampleCount: i + 1,
      durationMs: 3000 + i * 400,
      candidateProfileId: i === 1 ? colleagueProfile.profileId : null,
      candidateScore: i === 1 ? 0.84 : null,
      status: 'pending',
    })
  }

  // 超过首批 20 条，以覆盖历史录音的分批展示。
  for (let i = 1; i <= 23; i += 1) {
    store.appendEpisodicEvents({
      source: {
        id: `recording:rec_${i}`,
        kind: 'recording',
        title: `项目周会录音 #${i}`,
        version: 1,
        metadata: {
          providerId: 'a1-ble',
          ingestMode: 'realtime_stream',
          asrStatus: 'completed',
        },
      },
      events: [{
        eventId: `ev:rec_${i}:1`,
        sourceSeq: 1,
        eventType: 'transcript_segment',
        role: 'speaker',
        authority: 'meeting_participant',
        occurredAt: `2026-12-10T09:${String(10 + i).padStart(2, '0')}:00Z`,
        content: `这是第 ${i} 场会议的实时转录正文示例，确保滚动条可自由滚动并验证后台推送不回弹。`,
      }],
    })
  }

  const wbHandler = createWorkbenchHandler(() => core, { archiveDir: tmpDir, logger: silentLogger })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/e2e-refactor.html') {
      const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workbench UI Refactor E2E</title>
<style>html,body,#app{margin:0;padding:0;width:100%;height:100vh;overflow:hidden;font-family:-apple-system,sans-serif;}</style>
</head>
<body>
<div id="app"></div>
<script type="module">
  import { mountWorkbench } from '/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.14.0-v17'
  const deepshareRpc = async (endpoint) => {
    if (endpoint === 'mcp/list') {
      return {
        services: [{
          id: 'h20-ear-asr',
          supplyId: 'sup-1',
          name: 'H20 私有语音中枢',
          online: true,
          toolCount: 16,
          integrationId: 'int-h20-1',
          defaultEnabled: false,
        }],
      }
    }
    return { ok: true }
  }
  mountWorkbench(document.getElementById('app'), { deepshareRpc })
  window.__ready = true
</script>
</body>
</html>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    await wbHandler(req, res)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  let browser
  t.after(async () => {
    browser?.close()
    server.closeAllConnections?.()
    await new Promise((done) => server.close(done))
    store.close()
    await rm(tmpDir, { recursive: true, force: true })
  })
  browser = await launchBrowser({ width: 1280, height: 760 })

  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  await browser.command('Emulation.setFocusEmulationEnabled', { enabled: true })
  await browser.navigate(`http://127.0.0.1:${port}/e2e-refactor.html`)
  await wait(450)

  // ── 1) 配置页面 3-Tab 信息架构 + 高级选项默认折叠 + 滚动条/焦点保护 + 后台 SSE 零打断 ──
  const settingsInit = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div')?.shadowRoot
    const settingsBtn = sr?.querySelector('button[aria-label="设置"]')
    settingsBtn?.click()
    const tabs = [...(sr?.querySelectorAll('[data-settings-tab]') ?? [])].map((b) => ({
      id: b.dataset.settingsTab,
      text: b.textContent.trim(),
      current: b.getAttribute('aria-current') === 'page',
    }))
    return {
      tabs,
      hasWorkspaceWhitelist: Boolean(sr?.querySelector('.wb-dialog')?.textContent?.includes('业务工作区（白名单）')),
    }
  })()`)
  assert.deepEqual(
    settingsInit.tabs.map((x) => [x.id, x.text, x.current]),
    [['workspace', '工作区', true], ['voice', '语音与设备', false], ['model', '分析模型', false]],
    '设置弹窗应拆分为「工作区 / 语音与设备 / 分析模型」3 个清晰 Tab，且默认进入「工作区」',
  )
  assert.equal(settingsInit.hasWorkspaceWhitelist, true)

  // 切到「语音与设备」Tab：验证两分区 + 高级选项默认折叠
  const voiceTabCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('[data-settings-tab="voice"]').click()
    const body = sr.querySelector('.wb-dialog-body')
    const adv = sr.querySelector('[data-settings-advanced="true"]')
    return {
      hasCaptureSection: Boolean(sr.querySelector('[data-settings-section="capture-devices"]')),
      hasSpeechSection: Boolean(sr.querySelector('[data-settings-section="speech-asr"]')),
      hasAdvanced: Boolean(adv),
      dirty: sr.querySelector('[data-settings-status]').dataset.dirty,
      canSave: !sr.querySelector('[data-settings-save]').disabled,
      advancedOpenInitially: Boolean(adv?.open),
      scrollTopAfterTabSwitch: body?.scrollTop ?? -1,
    }
  })()`)
  assert.equal(voiceTabCheck.hasCaptureSection, true)
  assert.equal(voiceTabCheck.hasSpeechSection, true)
  assert.equal(voiceTabCheck.hasAdvanced, true)
  assert.equal(voiceTabCheck.dirty, 'false', '后台自动匹配到语音服务不应被当作用户修改')
  assert.equal(voiceTabCheck.canSave, false)
  assert.equal(voiceTabCheck.advancedOpenInitially, false, '高级选项默认应处于折叠态')
  assert.equal(voiceTabCheck.scrollTopAfterTabSwitch, 0)

  // 展开「高级选项」，向下滚动并聚焦输入框，验证后台 SSE 更新与内部开关切换均不弹回顶部/不丢焦点
  const prepScroll = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const adv = sr.querySelector('[data-settings-advanced="true"]')
    adv.open = true
    const body = sr.querySelector('.wb-dialog-body')
    body.scrollTop = 260
    const dwsInput = sr.querySelector('[data-focus-key="set-dws-profile"]')
    dwsInput.focus({ preventScroll: true })
    dwsInput.value = 'team-prod'
    dwsInput.dispatchEvent(new Event('input', { bubbles: true }))
    dwsInput.setSelectionRange(4, 4)
    window.__settingsDialogRef = sr.querySelector('.wb-dialog')
    window.__dwsInputRef = dwsInput
    return {
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
      scrollTop: body.scrollTop,
      activeKey: sr.activeElement?.dataset?.focusKey || '',
    }
  })()`)
  assert.ok(prepScroll.scrollHeight > prepScroll.clientHeight, '展开高级选项后设置弹窗内容应可滚动')
  assert.ok(prepScroll.scrollTop > 80, `期望弹窗已向下滚动，实际 scrollTop=${prepScroll.scrollTop}`)

  // 后台推入新事件并立即通过 core.notify() 触发 SSE -> loadState({ silent: true })
  store.appendEpisodicEvents({
    source: { id: 'session:bg-push-1', kind: 'session', title: '后台并发会话', version: 1 },
    events: [{ eventId: 'ev:bg-1', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '后台刷新触发测试' }],
  })
  core.notify()
  await wait(350)

  const afterBgSseInSettings = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const dialog = sr.querySelector('.wb-dialog')
    const body = sr.querySelector('.wb-dialog-body')
    const active = sr.activeElement
    return {
      sameDialogInstance: dialog === window.__settingsDialogRef,
      sameInputInstance: active === window.__dwsInputRef,
      scrollTop: body?.scrollTop ?? -1,
      value: active?.value ?? '',
      selStart: active?.selectionStart ?? -1,
    }
  })()`)
  assert.equal(afterBgSseInSettings.sameDialogInstance, true, '后台 SSE 推送严禁触发全设置弹窗重建')
  assert.equal(afterBgSseInSettings.sameInputInstance, true, '后台 SSE 推送严禁打断表单输入焦点')
  assert.equal(afterBgSseInSettings.scrollTop, prepScroll.scrollTop, '后台 SSE 推送严禁重置设置弹窗 scrollTop')
  assert.equal(afterBgSseInSettings.value, 'team-prod')
  assert.equal(afterBgSseInSettings.selStart, 4)

  // 弹窗内点击开关触发 renderModal() 重绘：必须精准恢复 scrollTop 与焦点！
  const afterModalToggle = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const bodyBefore = sr.querySelector('.wb-dialog-body')
    bodyBefore.scrollTop = 200
    const beforeTop = bodyBefore.scrollTop
    const dwsSwitch = sr.querySelector('[data-focus-key="set-dws-enabled"]')
    dwsSwitch.focus({ preventScroll: true })
    dwsSwitch.click()
    const bodyAfter = sr.querySelector('.wb-dialog-body')
    return {
      beforeTop,
      afterTop: bodyAfter?.scrollTop ?? -1,
      activeKeyAfter: sr.activeElement?.dataset?.focusKey || '',
      advancedStillOpen: Boolean(sr.querySelector('[data-settings-advanced="true"]')?.open),
    }
  })()`)
  assert.ok(afterModalToggle.afterTop >= Math.min(afterModalToggle.beforeTop, 80), `renderModal 重绘后不应弹回顶部 (before=${afterModalToggle.beforeTop}, after=${afterModalToggle.afterTop})`)
  assert.equal(afterModalToggle.activeKeyAfter, 'set-dws-enabled', 'renderModal 重绘后应恢复原触发开关焦点')
  assert.equal(afterModalToggle.advancedStillOpen, true, '高级选项展开状态应在重绘后保持')

  // 跨页修改后，即使从右上角关闭也要先确认。返回编辑时仍能看到原来的输入。
  const modelTabCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('[data-settings-tab="model"]').click()
    const hasModelLabel = sr.querySelector('.wb-dialog')?.textContent?.includes('后台分析模型')
    const scrollTop = sr.querySelector('.wb-dialog-body')?.scrollTop ?? -1
    const dirty = sr.querySelector('[data-settings-status]').dataset.dirty
    sr.querySelector('.wb-dialog button[aria-label="关闭"]').click()
    const prompt = sr.querySelector('.wb-dialog-foot [role="alert"]')?.textContent
    const footerButton = (label) => [...sr.querySelectorAll('.wb-dialog-foot button')].find((btn) => btn.textContent === label)
    footerButton('继续编辑').click()
    sr.querySelector('[data-settings-tab="voice"]').click()
    const draft = sr.querySelector('[data-focus-key="set-dws-profile"]')?.value
    footerButton('取消').click()
    footerButton('放弃修改').click()
    return { hasModelLabel, scrollTop, dirty, prompt, draft, modalHidden: Boolean(sr.querySelector('.wb-overlay')?.hidden) }
  })()`)
  assert.equal(modelTabCheck.hasModelLabel, true)
  assert.equal(modelTabCheck.scrollTop, 0, '切换 Tab 时应回到新 Tab 顶部')
  assert.equal(modelTabCheck.dirty, 'true')
  assert.match(modelTabCheck.prompt, /放弃未保存的修改/)
  assert.equal(modelTabCheck.draft, 'team-prod')
  assert.equal(modelTabCheck.modalHidden, true)
  assert.equal(store.settings().dwsProfile, 'default')
  assert.equal(store.settings().recordingEnabled, true)

  // ── 2) 来源页声纹中心重构 + 主区滚动保持 + 音频播放与输入焦点保护 ──
  await browser.evaluate(`document.querySelector('#app > div').shadowRoot.querySelector('button[aria-label="来源与同步"]').click()`)
  await wait(350)

  const sections = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const visiblePane = () => [...sr.querySelectorAll('[data-sources-pane]')].filter(p => p.getClientRects().length).map(p => p.dataset.sourcesPane)
    const visits = [visiblePane()]
    const transcript = sr.querySelector('[data-live-transcript-panel="embedded"]')
    const recordings = []
    for (const id of ['audio', 'recordings', 'episodes', 'infra', 'overview']) {
      sr.querySelector('[data-config-section="' + id + '"]').click()
      visits.push(visiblePane())
      if (id === 'recordings') {
        recordings.push(sr.querySelectorAll('[data-recording-id]').length)
        sr.querySelector('[data-recording-more]').click()
        recordings.push(sr.querySelectorAll('[data-recording-id]').length)
      }
    }
    sr.querySelector('[data-source-link="voiceprint"]').click()
    visits.push(visiblePane())
    return { visits, recordings, same: !!transcript && sr.querySelector('[data-live-transcript-panel="embedded"]') === transcript }
  })()`)
  assert.deepEqual(sections.visits, ['overview', 'audio', 'recordings', 'episodes', 'infra', 'overview', 'voiceprint'].map(id => [id]))
  assert.deepEqual(sections.recordings, [20, 23])
  assert.equal(sections.same, true, '切换分区应保留实时转录面板')

  const vpCenterCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const getCenter = () => sr.querySelector('[data-voiceprint-center="true"]')
    const cardsInitial = getCenter().querySelectorAll('.wb-vp-card').length
    const firstPid = getCenter().querySelector('.wb-vp-card')?.dataset?.voiceprintPending || ''
    const toolsTrayBefore = Boolean(getCenter().querySelector('[data-vp-tools-tray="true"]'))
    const relPopHiddenInitially = getCenter().querySelector('[data-vp-rel-pop="' + firstPid + '"]')?.hidden ?? null

    // 聚焦关系输入框 -> 才显示轻量快捷项 -> 点选「合作方」后自动填入并收起
    const relInput = getCenter().querySelector('[data-vp-input-relation="' + firstPid + '"]')
    relInput.focus({ preventScroll: true })
    const relPopVisibleOnFocus = getCenter().querySelector('[data-vp-rel-pop="' + firstPid + '"]')?.hidden === false
    const partnerChip = [...getCenter().querySelectorAll('[data-vp-rel-pop="' + firstPid + '"] button')].find((b) => b.textContent.trim() === '合作方')
    partnerChip?.click()
    const relValAfterChip = relInput.value
    const relPopHiddenAfterPick = getCenter().querySelector('[data-vp-rel-pop="' + firstPid + '"]')?.hidden === true
    relInput.blur()

    // 展开「维护工具 ▾」
    getCenter().querySelector('[data-vp-tools-toggle="true"]')?.click()
    const toolsTrayOpen = Boolean(getCenter().querySelector('[data-vp-tools-tray="true"]'))
    const hasCleanupBtn = Boolean(getCenter().querySelector('[data-vp-cleanup-fragments="true"]'))
    getCenter().querySelector('[data-vp-tools-toggle="true"]')?.click()

    // 展开「展开其余 2 条」
    const moreBtn = getCenter().querySelector('[data-vp-toggle-all-pending="true"]')
    const moreBtnTextBefore = moreBtn?.textContent?.trim() || ''
    moreBtn?.click()
    const cardsAfterExpand = getCenter().querySelectorAll('.wb-vp-card').length
    const moreBtnTextAfter = getCenter().querySelector('[data-vp-toggle-all-pending="true"]')?.textContent?.trim() || ''

    // 展开「已建声纹档案」网格
    const profilesDetails = getCenter().querySelector('[data-vp-profiles-details="true"]')
    const profilesOpenInitially = Boolean(profilesDetails?.open)
    if (profilesDetails) profilesDetails.open = true
    const profileChipCount = getCenter().querySelectorAll('.wb-vp-profile-chip').length

    return {
      firstPid,
      cardsInitial,
      moreBtnTextBefore,
      cardsAfterExpand,
      moreBtnTextAfter,
      toolsTrayBefore,
      toolsTrayOpen,
      hasCleanupBtn,
      profilesOpenInitially,
      profileChipCount,
      relPopHiddenInitially,
      relPopVisibleOnFocus,
      relValAfterChip,
      relPopHiddenAfterPick,
    }
  })()`)

  assert.equal(vpCenterCheck.cardsInitial, 5, '待确认试听列表默认最多展开前 5 条')
  assert.equal(vpCenterCheck.moreBtnTextBefore, '展开其余 2 条')
  assert.equal(vpCenterCheck.cardsAfterExpand, 7, '点击展开后应显示全部 7 条')
  assert.equal(vpCenterCheck.moreBtnTextAfter, '收起至前 5 条')
  assert.equal(vpCenterCheck.toolsTrayBefore, false, '维护工具默认应折叠')
  assert.equal(vpCenterCheck.toolsTrayOpen, true, '点击「维护工具 ▾」后应展开维护操作')
  assert.equal(vpCenterCheck.hasCleanupBtn, true)
  assert.equal(vpCenterCheck.profilesOpenInitially, false, '已建声纹档案默认应折叠')
  assert.equal(vpCenterCheck.profileChipCount, 3, '展开后应以紧凑标签网格展示 3 个声纹档案')
  assert.equal(vpCenterCheck.relPopHiddenInitially, true, '关系快捷项默认隐藏，避免刷屏')
  assert.equal(vpCenterCheck.relPopVisibleOnFocus, true, '聚焦关系框时应展示轻量快捷项')
  assert.equal(vpCenterCheck.relValAfterChip, '合作方')
  assert.equal(vpCenterCheck.relPopHiddenAfterPick, true)

  // 主内容区滚动保护 + 音频播放 & 姓名输入防后台刷新打断
  const sourcesInteractivePrep = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const main = sr.querySelector('.wb-main')
    main.scrollTop = 420
    const center = sr.querySelector('[data-voiceprint-center="true"]')
    const card = center.querySelector('[data-voiceprint-pending="vpp_1"]')
    const audio = card.querySelector('audio')
    const playBtn = card.querySelector('[data-vp-play="vpp_1"]')
    const nameInput = card.querySelector('[data-vp-input-name="vpp_1"]')
    playBtn.click()
    nameInput.focus({ preventScroll: true })
    nameInput.value = '李明'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    window.__vpCardRef = card
    window.__vpAudioRef = audio
    window.__vpInputRef = nameInput
    return {
      mainScrollHeight: main.scrollHeight,
      mainClientHeight: main.clientHeight,
      scrollTop: main.scrollTop,
      vpPlayingAttr: audio.dataset.vpPlaying,
    }
  })()`)
  assert.ok(sourcesInteractivePrep.mainScrollHeight > sourcesInteractivePrep.mainClientHeight)
  assert.ok(sourcesInteractivePrep.scrollTop >= 300, `期望来源页已滚动，实际 scrollTop=${sourcesInteractivePrep.scrollTop}`)
  assert.equal(sourcesInteractivePrep.vpPlayingAttr, 'true')

  // 后台并发推送新整理记录 + 新增第 8 条待确认声纹
  const wav8 = join(tmpDir, 'sample-8.wav')
  await writeFile(wav8, wavBuf)
  store.upsertPendingVoiceprint({
    pendingId: 'vpp_8',
    clusterKey: 'spk_8',
    sampleAudioPath: wav8,
    sampleText: '后台实时新增的第 8 段待确认声音',
    embeddingEngine: '3dspeaker-eres2netv2-zh-192',
    embedding: [0.8, 0.1, 0.2],
    sampleCount: 2,
    durationMs: 4100,
    status: 'pending',
  })
  store.appendEpisodicEvents({
    source: { id: 'session:bg-push-2', kind: 'session', title: '后台并发会话 2', version: 1 },
    events: [{ eventId: 'ev:bg-2', sourceSeq: 1, role: 'user', authority: 'user_direct', content: '来源页刷新不打断测试' }],
  })
  core.notify({ kind: 'audio_voiceprint_pending', pendingId: 'vpp_8' })
  await wait(450)

  const afterBgOnSources = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const main = sr.querySelector('.wb-main')
    const center = sr.querySelector('[data-voiceprint-center="true"]')
    const card = center.querySelector('[data-voiceprint-pending="vpp_1"]')
    const audio = card?.querySelector('audio')
    const input = card?.querySelector('[data-vp-input-name="vpp_1"]')
    return {
      scrollTop: main.scrollTop,
      sameCard: card === window.__vpCardRef,
      sameAudio: audio === window.__vpAudioRef,
      sameInput: input === window.__vpInputRef,
      stillFocused: sr.activeElement === window.__vpInputRef,
      inputValue: input?.value ?? '',
      stillPlaying: audio?.dataset?.vpPlaying === 'true',
    }
  })()`)
  assert.equal(afterBgOnSources.scrollTop, sourcesInteractivePrep.scrollTop, '后台状态推送不得把来源页滚动条弹回顶部')
  assert.equal(afterBgOnSources.sameCard, true, '播放与输入保护期间不得销毁重建声纹卡片')
  assert.equal(afterBgOnSources.sameAudio, true, '后台刷新不得销毁正在播放的 <audio>')
  assert.equal(afterBgOnSources.sameInput, true, '后台刷新不得销毁聚焦中的 <input>')
  assert.equal(afterBgOnSources.stillFocused, true)
  assert.equal(afterBgOnSources.inputValue, '李明')
  assert.equal(afterBgOnSources.stillPlaying, true)

  // 验证纯音频播放保护（失焦输入框但音频仍在播放时，后台再推更新仍不得销毁 <audio>）
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const card = sr.querySelector('[data-voiceprint-pending="vpp_1"]')
    card.querySelector('[data-vp-input-name="vpp_1"]').blur()
  })()`)
  await wait(120)
  const audioOnlyCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const card = sr.querySelector('[data-voiceprint-pending="vpp_1"]')
    const audio = card?.querySelector('audio')
    const candBtn = card?.querySelector('[data-vp-candidate="vpp_1"]')
    return {
      sameAudioWhileBlurred: audio === window.__vpAudioRef,
      stillPlayingWhileBlurred: audio?.dataset?.vpPlaying === 'true' && audio?.paused === false,
      hasCandidateTag: Boolean(candBtn && candBtn.textContent.includes('张明')),
    }
  })()`)
  assert.equal(audioOnlyCheck.sameAudioWhileBlurred, true, '即使失焦，只要音频仍在播放就不得销毁 <audio>')
  assert.equal(audioOnlyCheck.stillPlayingWhileBlurred, true, '真实 <audio> 应仍在连续播放中')
  assert.equal(audioOnlyCheck.hasCandidateTag, true, '带候选人的待确认卡应展示单个轻量候选标签')

  const switching = await browser.evaluate(`(async () => {
    const sr = document.querySelector('#app > div').shadowRoot
    const original = window.__vpAudioRef
    const before = original.currentTime
    let interrupted = false
    const onPause = () => { interrupted = true }
    original.addEventListener('pause', onPause)
    sr.querySelector('[data-config-section="recordings"]').click()
    // 确认播放在分区隐藏期间仍前进，再切回检查节点与草稿。
    const deadline = performance.now() + 1000
    while (original.currentTime <= before && !original.paused && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    sr.querySelector('[data-config-section="voiceprint"]').click()
    original.removeEventListener('pause', onPause)
    const card = sr.querySelector('[data-voiceprint-pending="vpp_1"]')
    const audio = card.querySelector('audio')
    return {
      playing: audio === original && !interrupted && !audio.paused && audio.currentTime > before,
      name: card.querySelector('[data-vp-input-name="vpp_1"]').value,
    }
  })()`)
  assert.deepEqual(switching, { playing: true, name: '李明' })

  // 暂停播放后，被暂缓的后台新声纹应平滑补刷出来
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const card = sr.querySelector('[data-voiceprint-pending="vpp_1"]')
    card.querySelector('[data-vp-play="vpp_1"]').click()
  })()`)
  await wait(240)
  const flushedCount = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    return sr.querySelector('[data-voiceprint-center="true"]')?.textContent?.includes('待确认 8') ?? false
  })()`)
  assert.equal(flushedCount, true, '退出播放与输入保护后，暂缓的新声纹应自动补刷')

  // 主动跨页导航应正确回到顶部
  const navResetTop = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const todayBtn = [...sr.querySelectorAll('nav button')].find((b) => b.textContent.includes('今日'))
    todayBtn.click()
    return sr.querySelector('.wb-main')?.scrollTop ?? -1
  })()`)
  assert.equal(navResetTop, 0, '主动跨页导航时 mainEl.scrollTop 应置 0')

  // ── 3) 实时转录抽屉：单条聚焦步进模式（1 / N + 上一条/下一条 + 打开全部）与零重建稳定性 ──
  await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    sr.querySelector('button[data-live-transcript-entry="true"]').click()
  })()`)
  await wait(250)

  const drawerStepInit = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const drawer = sr.querySelector('.wb-transcript-drawer')
    drawer.querySelector('[data-toggle-vp-drawer-pane="drawer"]').click()
    const pane = drawer.querySelector('[data-live-voiceprint-pane="drawer"]')
    const cards = pane.querySelectorAll('.wb-vp-card')
    const countText = pane.querySelector('[data-vp-stepper-count="true"]')?.textContent?.trim() || ''
    const prevDisabled = Boolean(pane.querySelector('[data-vp-step="prev"]')?.disabled)
    const nextDisabled = Boolean(pane.querySelector('[data-vp-step="next"]')?.disabled)
    const hasOpenAll = Boolean(pane.querySelector('[data-vp-open-all="true"]'))
    window.__drawerCardRef = cards[0]
    window.__drawerAudioRef = cards[0]?.querySelector('audio')
    const input = cards[0]?.querySelector('[data-vp-input-name]')
    input?.focus({ preventScroll: true })
    if (input) {
      input.value = '陈晨'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return { cardCount: cards.length, countText, prevDisabled, nextDisabled, hasOpenAll }
  })()`)
  assert.equal(drawerStepInit.cardCount, 1, '实时转录抽屉试听区应改为单条聚焦模式，每次仅展示 1 张卡')
  assert.match(drawerStepInit.countText, /^1 \/ \d+$/)
  assert.equal(drawerStepInit.prevDisabled, true)
  assert.equal(drawerStepInit.nextDisabled, false)
  assert.equal(drawerStepInit.hasOpenAll, true)

  // 后台推流刷新：验证抽屉 vpPaneEl 零 DOM 重建、不杀 audio、不丢输入
  store.appendEpisodicEvents({
    source: { id: 'recording:rec_1', kind: 'recording', title: '项目周会录音 #1', version: 1, metadata: { providerId: 'a1-ble', ingestMode: 'realtime_stream' } },
    events: [{ eventId: 'ev:live-stream-1', sourceSeq: 99, eventType: 'transcript_segment', role: 'speaker', authority: 'meeting_participant', occurredAt: '2026-12-10T09:59:00Z', content: '新增实时字幕片段' }],
  })
  core.notify({ kind: 'audio_live_segment', sourceId: 'recording:rec_1', inserted: 1 })
  await wait(350)

  const drawerStability = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const pane = sr.querySelector('[data-live-voiceprint-pane="drawer"]')
    const card = pane.querySelector('.wb-vp-card')
    const audio = card?.querySelector('audio')
    const input = card?.querySelector('[data-vp-input-name]')
    return {
      sameCard: card === window.__drawerCardRef,
      sameAudio: audio === window.__drawerAudioRef,
      inputValue: input?.value ?? '',
    }
  })()`)
  assert.equal(drawerStability.sameCard, true, '实时推流时抽屉试听卡片必须零 DOM 重建')
  assert.equal(drawerStability.sameAudio, true)
  assert.equal(drawerStability.inputValue, '陈晨')

  // 步进切换：下一条 -> 2 / N -> 上一条 -> 1 / N -> 点击「打开全部」直达来源页
  const drawerNavCheck = await browser.evaluate(`(() => {
    const sr = document.querySelector('#app > div').shadowRoot
    const pane = sr.querySelector('[data-live-voiceprint-pane="drawer"]')
    pane.querySelector('[data-vp-input-name]')?.blur()
    pane.querySelector('[data-vp-step="next"]').click()
    const count2 = pane.querySelector('[data-vp-stepper-count="true"]')?.textContent?.trim() || ''
    const prevDisabledAt2 = Boolean(pane.querySelector('[data-vp-step="prev"]')?.disabled)
    pane.querySelector('[data-vp-step="prev"]').click()
    const countBack1 = pane.querySelector('[data-vp-stepper-count="true"]')?.textContent?.trim() || ''
    pane.querySelector('[data-vp-open-all="true"]').click()
    const drawerClosed = Boolean(sr.querySelector('.wb-transcript-drawer')?.hidden)
    const onSources = Boolean(sr.querySelector('[data-voiceprint-center="true"]')?.getClientRects().length)
    return { count2, prevDisabledAt2, countBack1, drawerClosed, onSources }
  })()`)
  assert.match(drawerNavCheck.count2, /^2 \/ \d+$/)
  assert.equal(drawerNavCheck.prevDisabledAt2, false)
  assert.match(drawerNavCheck.countBack1, /^1 \/ \d+$/)
  assert.equal(drawerNavCheck.drawerClosed, true)
  assert.equal(drawerNavCheck.onSources, true)

  // ── 4) 暗色模式 + 窄屏（480px）布局无水平溢出核验 ──
  await browser.setViewport(480, 800)
  await wait(120)
  const narrowDarkCheck = await browser.evaluate(`(() => {
    document.body.setAttribute('data-ds-dark-theme', '')
    const host = document.querySelector('#app > div')
    const sr = host.shadowRoot
    const vpCenter = sr.querySelector('[data-voiceprint-center="true"]')
    const vpOverflow = vpCenter ? (vpCenter.scrollWidth - vpCenter.clientWidth) : 999
    sr.querySelector('button[aria-label="设置"]').click()
    sr.querySelector('[data-settings-tab="voice"]').click()
    sr.querySelector('[data-settings-advanced]').open = true
    const dialog = sr.querySelector('.wb-dialog')
    const body = sr.querySelector('.wb-dialog-body')
    const dialogOverflow = Math.max(dialog.scrollWidth - dialog.clientWidth, body.scrollWidth - body.clientWidth)
    return {
      theme: host.dataset.theme,
      width: host.clientWidth,
      vpOverflow,
      dialogOverflow,
    }
  })()`)
  assert.equal(narrowDarkCheck.theme, 'dark')
  assert.equal(narrowDarkCheck.width, 480)
  assert.ok(narrowDarkCheck.vpOverflow <= 2, `窄屏下声纹试听中心不应水平溢出 (overflow=${narrowDarkCheck.vpOverflow}px)`)
  assert.ok(narrowDarkCheck.dialogOverflow <= 2, `窄屏下设置弹窗不应水平溢出 (overflow=${narrowDarkCheck.dialogOverflow}px)`)
  assert.equal(browser.exceptions.length, 0, `页面全程不应有任何未捕获异常: ${JSON.stringify(browser.exceptions)}`)
})
