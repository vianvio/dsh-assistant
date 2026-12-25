/**
 * test/workbench-device-sync.test.mjs
 *
 * 覆盖基于加密 Google Drive 密区（rclone crypt）的 Mac ↔ Windows 准实时跨设备双向同步：
 *  D1. Windows 注册表代理自动解析与注入（parseWindowsRegProxy）+ 自动发现 gdrive-30tb / gdrive-30tb-vault 密区
 *  D2. Mac ↔ Windows 双向同步「记忆（L2/L3 + 纪要 + 声纹）+ 当日总结待办/计划/反馈/个人节奏」：
 *      - 严格不泄露本机 workspacePaths / assistantWorkspacePath / sample_audio_path / origin='session' 本机会话
 *      - 合并后水位线校验确保零回声上传（无 ping-pong 死循环）
 *      - 反向同步（Windows 勾选完成、软删除、新增待办与事项）无冲突合并回 Mac
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createSandboxEngine } from '../src/workbench-sandbox.js'
import {
  createCloudSyncBus,
  parseWindowsRegProxy,
} from '../src/workbench-cloud-sync.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

test('D1: parseWindowsRegProxy 解析 Windows 系统代理 + 自动发现 gdrive-30tb / gdrive-30tb-vault', async () => {
  const winPlain = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:10796
`
  const p1 = parseWindowsRegProxy(winPlain)
  assert.equal(p1?.proxyUrl, 'http://127.0.0.1:10796')
  assert.equal(p1?.envPatch?.HTTPS_PROXY, 'http://127.0.0.1:10796')

  const winDisabled = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:10796
`
  assert.equal(parseWindowsRegProxy(winDisabled), null)

  const winMulti = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`
  const p2 = parseWindowsRegProxy(winMulti)
  assert.equal(p2?.proxyUrl, 'http://127.0.0.1:7891')
  assert.equal(p2?.envPatch?.HTTP_PROXY, 'http://127.0.0.1:7890')

  // Windows 上模拟 rclone listremotes 仅有 cfff / gdrive-30tb / gdrive-30tb-vault，验证自动识别并注入代理
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const sandbox = createSandboxEngine({ store, logger: silentLogger })
  let observedEnv = null
  const bus = createCloudSyncBus({
    store,
    sandbox,
    platform: 'win32',
    env: {},
    logger: silentLogger,
    execFileImpl: async (bin, args, opts) => {
      if (bin === 'reg') return { stdout: winPlain }
      if (args[0] === 'version') {
        observedEnv = opts?.env
        return { stdout: 'rclone v1.69.1\n' }
      }
      if (args[0] === 'listremotes') {
        return { stdout: 'cfff:\ngdrive-30tb:\ngdrive-30tb-vault:\n' }
      }
      throw new Error(`unexpected cmd: ${bin} ${args.join(' ')}`)
    },
  })

  try {
    const st = await bus.probeStatus()
    assert.equal(st.ready, true)
    assert.equal(st.state, 'ready')
    assert.equal(st.driveRemote, 'gdrive-30tb')
    assert.equal(st.vaultCryptRemote, 'gdrive-30tb-vault')
    assert.equal(st.zones.vault.ready, true)
    assert.equal(st.proxy?.proxyUrl, 'http://127.0.0.1:10796')
    assert.equal(observedEnv?.HTTPS_PROXY, 'http://127.0.0.1:10796')
  } finally {
    store.close()
  }
})

test('D2: Mac ↔ Windows 加密密区双向同步（记忆 + 当日总结待办 + 零回声 + 软删除 + 本机路径硬隔离）', async () => {
  const vaultRoot = mkdtempSync(join(tmpdir(), 'dsh-gdrive-sync-'))
  let fakeNowMs = Date.parse('2026-12-25T14:00:00.000Z')
  const now = () => fakeNowMs

  const macStore = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })
  const winStore = createMemoryStore({ filePath: ':memory:', logger: silentLogger, now })

  const macSandbox = createSandboxEngine({ store: macStore, logger: silentLogger, now })
  const winSandbox = createSandboxEngine({ store: winStore, logger: silentLogger, now })

  // 给两端设置各自不同的本机配置（绝不可互相污染）
  macStore.updateSettings({
    workspacePaths: ['/Users/vian/Documents/research/dsh-assistant'],
    assistantWorkspacePath: '/Users/vian/my-mac-assistant',
    dailyTodo: { lifeContext: '17:30 后关注孩子放学复述与家庭安排' },
  })
  winStore.updateSettings({
    workspacePaths: ['C:\\Users\\Administrator\\projects\\win-app'],
    assistantWorkspacePath: 'C:\\Users\\Administrator\\win-assistant',
  })

  const macBus = createCloudSyncBus({
    store: macStore,
    sandbox: macSandbox,
    localMockRoot: vaultRoot,
    platform: 'darwin',
    logger: silentLogger,
    now,
  })
  const winBus = createCloudSyncBus({
    store: winStore,
    sandbox: winSandbox,
    localMockRoot: vaultRoot,
    platform: 'win32',
    logger: silentLogger,
    now,
  })

  try {
    // 1) Mac 写入 L2 记忆（领域/事项/人物/断言）+ 声纹档案（含 Mac 本地音频路径）+ 当日总结待办 + 本机会话待办 + 反馈
    macStore.appendEpisodicEvents({
      source: { id: 'session:mac-sync-seed', kind: 'session', title: '跨端同步方案设计', version: 1 },
      events: [{
        eventId: 'ev:mac:sync:1',
        sourceSeq: 1,
        role: 'user',
        authority: 'user_direct',
        content: '通过加密 Google Drive 密区同步记忆与当日总结待办，由张总确认节奏。',
      }],
    })
    macStore.createEpisode({
      sourceId: 'session:mac-sync-seed',
      sourceVersion: 1,
      fromSeq: 1,
      toSeq: 1,
      episodeKind: 'work_session',
      title: '跨端同步方案设计纪要',
      summary: '确定采用 Google Drive 加密密区同步记忆与当日总结待办。',
      contentHash: 'hash-ep-1',
    })
    macStore.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        domains: [{
          ref: 'd_work',
          name: '个人助理工作台',
          definition: '多端协同小助理研发',
          evidence: [{ eventId: 'ev:mac:sync:1', quote: '通过加密 Google Drive 密区同步记忆与当日总结待办' }],
        }],
        matters: [{
          ref: 'm_sync',
          domainRef: 'd_work',
          identityAttrs: { topic: 'Windows 多端实时同步落地' },
          title: 'Windows 多端实时同步落地',
          summary: '通过加密 Google Drive 同步记忆与当日待办',
          lifecycleStatus: 'active',
          evidence: [{ eventId: 'ev:mac:sync:1', quote: '通过加密 Google Drive 密区同步记忆与当日总结待办' }],
        }],
        people: [{
          ref: 'p_zhang',
          label: '张总',
          sourceScope: 'feishu',
          aliases: ['老张'],
          evidence: [{ eventId: 'ev:mac:sync:1', quote: '由张总确认节奏' }],
        }],
        claims: [{
          subjectKind: 'matter',
          subjectRef: 'm_sync',
          domainRef: 'd_work',
          attribute: 'sync_transport',
          claimKind: 'decision',
          value: 'Google Drive 加密密区',
          evidence: [{ eventId: 'ev:mac:sync:1', quote: '通过加密 Google Drive 密区同步记忆与当日总结待办' }],
        }],
      },
    })
    const dom = macStore.listDomains()[0]
    const matter = macStore.listMatters({ activeOnly: false })[0]
    macStore.upsertVoiceprintProfile({
      profileId: 'vp-owner-1',
      isOwner: true,
      displayName: '主人',
      embeddingEngine: 'eres2netv2',
      centroid: [0.1, 0.2, 0.3],
      sampleAudioPath: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/recordings/owner.wav',
    })

    const tpl = macStore.createDailyTodoTemplate({
      title: '每日复盘当日重点进展',
      workspacePath: '/Users/vian/Documents/research/dsh-assistant',
      priority: 2,
    })
    const todoKeep = macStore.createDailyTodo({
      day: '2026-12-25',
      bucket: 'daily',
      origin: 'manual',
      title: '核对 Windows 端星河启智安装',
      summary: '确认插件加载与记忆同步',
      priority: 3,
      matterId: matter.matterId,
      domainId: dom.domainId,
      workspacePath: '/Users/vian/Documents/research/dsh-assistant',
    })
    const todoToDelete = macStore.createDailyTodo({
      day: '2026-12-25',
      bucket: 'daily',
      origin: 'auto_hourly',
      title: '旧的临时核对项',
      priority: 1,
    })
    // 本机会话待办（origin='session'，不应同步到 Windows）
    macStore.createDailyTodo({
      day: '2026-12-25',
      bucket: 'in_progress',
      origin: 'session',
      title: 'Mac 本机调试会话',
      sessionId: 'mac-ses-local-only',
      workspacePath: '/Users/vian/Documents/research/dsh-assistant',
    })
    macStore.setMeta('daily_todo_next_step_plan_v1', {
      day: '2026-12-25',
      dayPart: 'evening',
      generatedAt: '2026-12-25T14:00:00.000Z',
      situationSummary: '优先完成 Windows 小助理同步验证',
      items: [{ todoId: todoKeep.todoId, urgency: 'now', whyNow: '跨端联调关键步骤' }],
    })
    macStore.setMeta('daily_todo_feedback_v1', [
      { day: '2026-12-25', targetId: todoToDelete.todoId, action: 'not_urgent', at: '2026-12-25T14:00:00.000Z' },
    ])

    // 2) Mac 首次推送 -> Windows 首次拉取
    const macPush1 = await macBus.syncDevicesNow({ reason: 'manual' })
    assert.equal(macPush1.ok, true)
    assert.equal(macPush1.pushedMemory, true)
    assert.equal(macPush1.pushedTodos, true)

    const winPull1 = await winBus.syncDevicesNow({ reason: 'manual' })
    assert.equal(winPull1.ok, true)
    assert.ok(winPull1.pulledMemoryApplied >= 5, 'Windows 应拉取并合并领域/事项/人物/断言/声纹')
    assert.ok(winPull1.pulledTodosApplied >= 4, 'Windows 应拉取并合并模板/待办/nextStepPlan/反馈/个人节奏')
    assert.equal(winPull1.pushedMemory, false, '刚拉完 Mac 数据且本地无新改动时，Windows 绝不可产生回声上传')
    assert.equal(winPull1.pushedTodos, false, '刚拉完 Mac 待办且本地无新改动时，Windows 绝不可产生回声上传')

    // 验证 Windows 记忆与待办完整落地且本机路径零污染
    assert.equal(winStore.listMatters({ activeOnly: false }).length, 1)
    assert.equal(winStore.listMatters({ activeOnly: false })[0].title, 'Windows 多端实时同步落地')
    assert.equal(winStore.listPeople().length, 1)
    assert.equal(winStore.listEpisodes({ limit: 50 }).length, 1, '对端缺少原始 sources 记录时 episodes 仍应正常合入')
    assert.equal(winStore.listVoiceprintProfiles().length, 1)
    assert.equal(winStore.listVoiceprintProfiles()[0].sampleAudioPath, null, 'Mac 本地音频路径绝不可泄漏到 Windows')

    const winTodos = winStore.listDailyTodos({ day: '2026-12-25', includeCrossDayInProgress: true })
    assert.equal(winTodos.some((t) => t.todoId === todoKeep.todoId), true)
    assert.equal(winTodos.some((t) => t.origin === 'session'), false, 'Mac 本机 origin=session 临时会话项不应污染 Windows')
    assert.equal(winStore.getDailyTodoTemplate(tpl.templateId)?.workspacePath ?? null, null, '模板不应带走 Mac 本地路径')

    assert.deepEqual(winStore.settings().workspacePaths, ['C:\\Users\\Administrator\\projects\\win-app'])
    assert.equal(winStore.settings().assistantWorkspacePath, 'C:\\Users\\Administrator\\win-assistant')
    assert.equal(winStore.settings().dailyTodo.lifeContext, '17:30 后关注孩子放学复述与家庭安排')
    assert.equal(winStore.getMeta('daily_todo_next_step_plan_v1')?.situationSummary, '优先完成 Windows 小助理同步验证')

    // 3) Windows 上做出变更：勾选完成 todoKeep、软删除 todoToDelete、新建一条待办与事项
    fakeNowMs += 60_000
    winStore.updateDailyTodo(todoKeep.todoId, { status: 'done', bucket: 'done', completedAt: new Date(fakeNowMs).toISOString() })
    winStore.softDeleteDailyTodo(todoToDelete.todoId)
    const winNewTodo = winStore.createDailyTodo({
      day: '2026-12-25',
      bucket: 'daily',
      origin: 'manual',
      title: '在 Windows 4070 Ti 上压测推理吞吐',
      priority: 2,
    })
    winStore.appendEpisodicEvents({
      source: { id: 'session:win-bench', kind: 'session', title: 'Windows GPU 压测', version: 1 },
      events: [{
        eventId: 'ev:win:bench:1',
        sourceSeq: 1,
        role: 'user',
        authority: 'user_direct',
        content: '在 Windows 4070 Ti 上完成本地模型评测并记录吞吐结果。',
      }],
    })
    winStore.applyPlan({
      actorAuthority: 'user_direct',
      plan: {
        matters: [{
          ref: 'm_win_bench',
          domainId: dom.domainId,
          identityAttrs: { topic: '4070 Ti 本地模型评测' },
          title: '4070 Ti 本地模型评测',
          summary: '记录 Windows GPU 实测结果',
          lifecycleStatus: 'active',
          evidence: [{ eventId: 'ev:win:bench:1', quote: '在 Windows 4070 Ti 上完成本地模型评测并记录吞吐结果。' }],
        }],
      },
    })

    const winPush2 = await winBus.syncDevicesNow({ reason: 'manual' })
    assert.equal(winPush2.ok, true)
    assert.equal(winPush2.pushedMemory, true)
    assert.equal(winPush2.pushedTodos, true)

    // 4) Mac 拉取 Windows 更新：验证勾选完成、软删除墓碑与新增记忆/待办无冲突合入，且 Mac 本地路径完好
    const macPull2 = await macBus.syncDevicesNow({ reason: 'manual' })
    assert.equal(macPull2.ok, true)
    assert.ok(macPull2.pulledMemoryApplied >= 1)
    assert.ok(macPull2.pulledTodosApplied >= 3)
    assert.equal(macPull2.pushedMemory, false, 'Mac 合并完 Windows 改动后不应回声重传')
    assert.equal(macPull2.pushedTodos, false, 'Mac 合并完 Windows 待办后不应回声重传')

    assert.equal(macStore.getDailyTodo(todoKeep.todoId)?.status, 'done')
    assert.equal(macStore.getDailyTodo(todoToDelete.todoId)?.deleted, true, 'Windows 软删除应正确同步回 Mac')
    assert.equal(macStore.getDailyTodo(winNewTodo.todoId)?.title, '在 Windows 4070 Ti 上压测推理吞吐')
    assert.equal(macStore.listMatters({ activeOnly: false }).some((m) => m.title === '4070 Ti 本地模型评测'), true)
    assert.deepEqual(macStore.settings().workspacePaths, ['/Users/vian/Documents/research/dsh-assistant'])
  } finally {
    macBus.stopAutoDeviceSync()
    winBus.stopAutoDeviceSync()
    macStore.close()
    winStore.close()
    rmSync(vaultRoot, { recursive: true, force: true })
  }
})
