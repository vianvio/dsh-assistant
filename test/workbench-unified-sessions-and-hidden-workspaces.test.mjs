/**
 * test/workbench-unified-sessions-and-hidden-workspaces.test.mjs
 *
 * 覆盖：
 *  1. 跨平台路径工具（macOS / Windows / Linux 混合路径标准化、包含判断、worktree 与内部目录识别）
 *  2. 跨端统一小助理会话抽象（assistantSessionAliasPaths + assistantUnifyDefaultPaths：校验、自动发现、
 *     新端承接、切换续聊、防删除复活、业务采集/今日待办硬排除）
 *  3. 工作区列表隐藏会话目录与工单 worktree 目录（安全清理非云同步 workspaceRegistry、保留星河云同步绑定、
 *     workspace-picker 过滤与快照引用稳定性、client.js 侧边栏 CSS 精准隐藏与 isAssistantWorkspaceCwd 边界）
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { createCapture } from '../src/workbench-capture.js'
import { PetReducer } from '../src/pet-reducer.js'
import { PetMessageKind, PetState } from '../src/protocol.js'
import { createConfigHandler, REMOTE_TASKS_ENDPOINT } from '../src/pet-endpoint.js'
import { createMemoryScope } from '../src/pet-settings.js'
import { createServer } from 'node:http'
import { createWorkspacePickerAdapter, isDefaultExcludedWorkspacePath } from '../src/workbench-workspace-picker.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
  describePathPlatform,
  detectPathPlatform,
  hasHiddenInternalDirSegment,
  isAnyAbsolutePath,
  isCrossPlatformPathInside,
  isHiddenWorktreePath,
  normalizeAssistantAliasPaths,
  normalizeCrossPlatformPath,
} from '../src/workbench-path-utils.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function loadClientModule(extraWindow = {}) {
  const source = readFileSync(resolve(repoRoot, 'src/client.js'), 'utf8')
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  }
  let loaded
  const windowObj = {
    __ModuleLoader__: { load: (mod) => { loaded = mod } },
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
    ...extraWindow,
  }
  new Function('window', 'document', 'require', source)(windowObj, undefined, (id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  const mod = loaded.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  mod.__window = windowObj
  return mod
}

test('跨平台路径工具：混合 Mac/Windows 路径标准化、包含判断与 worktree/内部目录识别', () => {
  assert.equal(detectPathPlatform('C:\\Users\\Administrator\\sciverse\\.assistant-workspace'), 'win32')
  assert.equal(detectPathPlatform('d:/work/chat'), 'win32')
  assert.equal(detectPathPlatform('/Users/vian/sciverse/.assistant-workspace'), 'posix')
  assert.equal(detectPathPlatform('/home/dev/chat'), 'posix')

  assert.equal(isAnyAbsolutePath('C:\\Users\\Admin\\chat'), true)
  assert.equal(isAnyAbsolutePath('\\\\server\\share\\chat'), true)
  assert.equal(isAnyAbsolutePath('/Users/vian/chat'), true)
  assert.equal(isAnyAbsolutePath('relative/chat'), false)
  assert.equal(isAnyAbsolutePath(''), false)

  assert.equal(
    normalizeCrossPlatformPath('C:\\Users\\Admin\\Chat\\\\'),
    'c:/users/admin/chat',
  )
  assert.equal(
    isCrossPlatformPathInside('C:/Users/ADMIN/chat/sub', 'c:\\users\\admin\\chat'),
    true,
  )
  assert.equal(
    isCrossPlatformPathInside('/Users/vian/chat2', '/Users/vian/chat'),
    false,
  )

  const aliases = normalizeAssistantAliasPaths(
    'C:\\Users\\Admin\\chat\\\n  c:/users/admin/chat  \n/Users/vian/chat/\n',
  )
  assert.deepEqual(aliases, ['C:\\Users\\Admin\\chat', '/Users/vian/chat'])

  assert.equal(isHiddenWorktreePath('/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees/dsh-assistant-76708d/tk_abc123'), true)
  assert.equal(isHiddenWorktreePath('C:\\Users\\Admin\\sciverse\\profiles\\desktop\\dsh-assistant\\worktrees\\repo\\tk_1'), true)
  assert.equal(isHiddenWorktreePath('/custom/wt/tk_99', '/custom/wt'), true)
  assert.equal(isHiddenWorktreePath('/Users/vian/Documents/research/dsh-assistant'), false)

  assert.equal(hasHiddenInternalDirSegment('/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace'), true)
  assert.equal(hasHiddenInternalDirSegment('C:\\Users\\Admin\\x\\.analysis-workspace'), true)
  assert.equal(hasHiddenInternalDirSegment('/Users/vian/Documents/research/dsh-assistant'), false)

  assert.equal(describePathPlatform('C:\\Users\\Admin\\a'), 'Windows')
  assert.equal(describePathPlatform('/Users/vian/a'), 'macOS')
  assert.equal(describePathPlatform('/home/dev/a'), 'Linux')
})

test('跨端统一小助理会话：Mac/Win 路径映射、自动发现承接、切换防复活与采集硬隔离', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-unified-sessions-'))
  const macDefaultDir = join(tmp, 'mac-profile', HIDDEN_ASSISTANT_DIR_NAME)
  const analysisDir = join(tmp, 'mac-profile', HIDDEN_ANALYSIS_DIR_NAME)
  const routineDir = join(tmp, 'mac-profile', HIDDEN_ROUTINE_DIR_NAME)
  const worktreeBase = join(tmp, 'mac-profile', 'worktrees')
  const macCustomDir = join(tmp, 'mac-custom-chat')
  const bizDir = join(tmp, 'biz-repo')
  const winDefaultDir = 'C:\\Users\\Administrator\\sciverse\\profiles\\desktop\\dsh-assistant\\.assistant-workspace'
  const winCustomDir = 'C:\\Users\\Administrator\\my-assistant-chats'
  const ticketWtDir = join(worktreeBase, 'biz-repo-123456', 'tk_abc123456789')
  mkdirSync(bizDir, { recursive: true })
  mkdirSync(ticketWtDir, { recursive: true })

  const createdSessions = []
  const nowMs = Date.now()
  const hostSessions = [
    {
      header: {
        id: 'ses-win-default',
        cwd: winDefaultDir,
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 10_000,
      },
      title: 'Windows 默认小助理',
    },
    {
      header: {
        id: 'ses-win-custom',
        cwd: winCustomDir,
        createdAt: nowMs - 50_000,
        updatedAt: nowMs - 20_000,
      },
      title: 'Windows 自定义小助理',
    },
    {
      header: {
        id: 'ses-biz-repo',
        cwd: bizDir,
        createdAt: nowMs - 40_000,
        updatedAt: nowMs - 5_000,
      },
      title: '业务仓库会话',
    },
  ]

  const fakeCtx = {
    sessionController: {
      async create({ cwd } = {}) {
        const sessionId = `ses-local-${createdSessions.length + 1}`
        createdSessions.push({ sessionId, cwd: cwd ?? null })
        hostSessions.push({
          header: { id: sessionId, cwd: cwd ?? null, createdAt: Date.now(), updatedAt: Date.now() },
          title: '小助理',
        })
        return { sessionId }
      },
      async rename() {},
    },
    sessionQuery: {
      async listSessions() {
        return hostSessions
      },
      async readSession(id) {
        const found = hostSessions.find((s) => s.header.id === id)
        return found ? { header: found.header, events: [] } : null
      },
    },
  }

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const capture = createCapture({
    ctx: fakeCtx,
    store,
    defaultAssistantWorkspace: macDefaultDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    worktreeBaseDir: worktreeBase,
    logger: silentLogger,
  })
  const core = createWorkbenchCore({
    ctx: fakeCtx,
    store,
    capture,
    defaultAssistantWorkspace: macDefaultDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    worktreeBaseDir: worktreeBase,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    logger: silentLogger,
  })

  try {
    await core.updateSettings({ workspacePaths: [bizDir, ticketWtDir, macDefaultDir], sessionEnabled: true })
    // 业务白名单应自动过滤掉工单 worktree 与默认内部目录
    assert.deepEqual(store.settings().workspacePaths, [bizDir])

    // 1) 校验非法等价路径：相对路径、系统敏感目录、与业务目录冲突均拦截
    await assert.rejects(
      () => core.updateSettings({ assistantSessionAliasPaths: ['relative/win-chat'] }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantSessionAliasPaths: ['C:\\Windows\\System32'] }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantSessionAliasPaths: [bizDir] }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantSessionAliasPaths: [ticketWtDir] }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )

    // 2) 新端首次启动（默认 assistantUnifyDefaultPaths=true）：自动承接 Windows 同步过来的默认 .assistant-workspace 会话，不重复建空会话
    const ensured = await core.ensureDedicatedSession()
    assert.equal(ensured.created, false, '有跨端默认会话时应直接承接而非新建空白会话')
    assert.equal(ensured.adopted, true)
    assert.equal(ensured.binding.sessionId, 'ses-win-default')
    assert.equal(createdSessions.length, 0)
    const winDefaultItem = ensured.sessions.find((s) => s.sessionId === 'ses-win-default')
    assert.equal(winDefaultItem?.platformLabel, 'Windows')
    assert.equal(winDefaultItem?.remotePath, true)
    assert.equal(ensured.sessions.some((s) => s.sessionId === 'ses-biz-repo'), false, '业务会话绝不可混入小助理统一列表')

    // 3) 配置跨端自定义路径映射（含远端 Windows 路径，本机不存在也应接受）
    const upd = await core.updateSettings({
      assistantSessionAliasPaths: [winCustomDir, macCustomDir],
      assistantUnifyDefaultPaths: true,
    })
    assert.deepEqual(upd.assistantSessionAliasPaths, [winCustomDir, macCustomDir])
    assert.equal(upd.assistantUnifyDefaultPaths, true)

    const listAfterMap = await core.listAssistantSessions({ refresh: true })
    const idsAfterMap = listAfterMap.sessions.map((s) => s.sessionId)
    assert.ok(idsAfterMap.includes('ses-win-default'))
    assert.ok(idsAfterMap.includes('ses-win-custom'), '映射后应自动归并 Windows 自定义路径下的同步会话')
    assert.equal(idsAfterMap.includes('ses-biz-repo'), false)

    // 4) 切换到跨端自定义会话，新建对话仍落在本机生效目录
    const selected = await core.selectAssistantSession('ses-win-custom')
    assert.equal(selected.binding.sessionId, 'ses-win-custom')
    const created = await core.createAssistantSession({ title: '本机新对话', select: false })
    assert.equal(created.session.cwd, macDefaultDir)
    assert.equal(created.session.remotePath, false)

    // 5) 移出某个跨端会话后，再次刷新不得复活
    await core.removeAssistantSession('ses-win-custom')
    const listAfterRemove = await core.listAssistantSessions({ refresh: true })
    assert.equal(listAfterRemove.sessions.some((s) => s.sessionId === 'ses-win-custom'), false)

    // 6) 记忆采集硬隔离：跨端别名路径与工单 worktree 目录均永久排除
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-biz', cwd: bizDir }).ok, true)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-alias-win', cwd: winCustomDir }).ok, false)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-alias-mac', cwd: macCustomDir }).ok, false)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-wt', cwd: ticketWtDir }).ok, false)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-wt', cwd: ticketWtDir }).reason, 'ticket_worktree')

    // 7) 关闭自动统一默认路径时，仅保留本机目录 + 显式别名路径（其他机器默认 .assistant-workspace 不再自动匹配）
    await core.updateSettings({ assistantUnifyDefaultPaths: false })
    const policyOff = core.hiddenWorkspacePolicy()
    assert.equal(policyOff.unifyDefaultAssistantPaths, false)
    assert.ok(policyOff.assistantPaths.includes(winCustomDir))
    assert.ok(policyOff.hiddenPaths.includes(worktreeBase))
  } finally {
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('工作区注册表安全清理：移除工单 worktree/内部目录，同时保留星河启智云同步绑定并下发隐藏策略', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-prune-ws-'))
  const syncedAssistantDir = join(tmp, 'profile', HIDDEN_ASSISTANT_DIR_NAME)
  const analysisDir = join(tmp, 'profile', HIDDEN_ANALYSIS_DIR_NAME)
  const routineDir = join(tmp, 'profile', HIDDEN_ROUTINE_DIR_NAME)
  const worktreeBase = join(tmp, 'profile', 'worktrees')
  const ticketWtDir = join(worktreeBase, 'dsh-assistant-76708d', 'tk_b1c1c10bd523')
  const bizDir = join(tmp, 'dsh-assistant')

  mkdirSync(join(syncedAssistantDir, '.agent'), { recursive: true })
  mkdirSync(analysisDir, { recursive: true })
  mkdirSync(routineDir, { recursive: true })
  mkdirSync(ticketWtDir, { recursive: true })
  mkdirSync(bizDir, { recursive: true })

  // 模拟星河启智已绑定云同步的小助理目录（detached: false）
  writeFileSync(
    join(syncedAssistantDir, '.agent', 'project.json'),
    JSON.stringify({
      version: 1,
      type: 'LOCAL',
      name: HIDDEN_ASSISTANT_DIR_NAME,
      localId: 'loc-assistant-1',
      cloud: { projectId: 'cloud-proj-assistant-99', machineId: '72' },
      detached: false,
    }),
    'utf8',
  )

  const registered = [
    { workspaceId: 'ws-biz', path: bizDir, title: 'dsh-assistant', sessionIds: ['s-biz-1'] },
    { workspaceId: 'ws-assistant-cloud', path: syncedAssistantDir, title: '.assistant-workspace', sessionIds: ['s-asst-1'] },
    { workspaceId: 'ws-analysis', path: analysisDir, title: '.analysis-workspace', sessionIds: ['s-ana-1'] },
    { workspaceId: 'ws-routine', path: routineDir, title: '.routine-workspace', sessionIds: ['s-rtn-1'] },
    { workspaceId: 'ws-worktree', path: ticketWtDir, title: 'tk_b1c1c10bd523', sessionIds: ['s-tk-1'] },
  ]
  const deletedIds = []

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const core = createWorkbenchCore({
    ctx: {
      workspaceRegistry: {
        list: () => registered.filter((w) => !deletedIds.includes(w.workspaceId)),
        async delete(id) {
          deletedIds.push(id)
          return true
        },
      },
    },
    store,
    defaultAssistantWorkspace: syncedAssistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    worktreeBaseDir: worktreeBase,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    logger: silentLogger,
  })

  try {
    const removed = await core.pruneInternalWorkspacesFromRegistry()
    assert.equal(removed, 3, '应移除 analysis、routine 与工单 worktree 三个内部目录')
    assert.deepEqual(deletedIds.sort(), ['ws-analysis', 'ws-routine', 'ws-worktree'])
    assert.equal(deletedIds.includes('ws-biz'), false, '绝不可移除用户业务工作区')
    assert.equal(
      deletedIds.includes('ws-assistant-cloud'),
      false,
      '有有效星河云同步绑定的小助理目录不可从 workspaceRegistry 删除，以免破坏跨端同步',
    )

    const policy = core.hiddenWorkspacePolicy()
    assert.ok(policy.hiddenProjectIds.includes('cloud-proj-assistant-99'), '云同步项目 ID 应下发给前端做视图层隐藏')
    assert.ok(policy.hiddenProjectIds.includes('loc-assistant-1'))
    assert.ok(policy.hiddenPaths.includes(syncedAssistantDir))
    assert.ok(policy.hiddenPaths.includes(worktreeBase))
  } finally {
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('工作区选择器过滤与客户端侧边栏 CSS 精准隐藏（含星河云项目 ID、工单目录与未分组桶边界）', () => {
  // 1) workbench-workspace-picker 默认 + 策略过滤及快照引用稳定（满足 useSyncExternalStore 契约）
  assert.equal(isDefaultExcludedWorkspacePath('/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace'), true)
  assert.equal(isDefaultExcludedWorkspacePath('C:\\Users\\Admin\\sciverse\\profiles\\desktop\\dsh-assistant\\worktrees\\repo\\tk_1'), true)
  assert.equal(isDefaultExcludedWorkspacePath('/Users/vian/Documents/research/dsh-assistant'), false)

  const rawItems = [
    { workspaceId: 'ws-biz', title: 'dsh-assistant', path: '/Users/vian/Documents/research/dsh-assistant', sessionIds: ['s-biz'] },
    { workspaceId: 'ws-asst', title: '.assistant-workspace', path: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace', sessionIds: ['s-asst'] },
    { workspaceId: 'ws-custom', title: 'my-chat', path: '/Users/vian/my-assistant-chats', sessionIds: ['s-custom'] },
    { workspaceId: 'ws-wt', title: 'tk_b1c1c10bd523', path: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees/dsh-assistant-76708d/tk_b1c1c10bd523', sessionIds: ['s-wt'] },
  ]
  const rawSnap = { phase: 'ready', items: rawItems }
  const adapter = createWorkspacePickerAdapter({
    getWorkspaces: () => ({ list: { getSnapshot: () => rawSnap, subscribe: () => () => {} } }),
    slots: { entries: () => [], subscribe: () => () => {} },
    excludeWorkspace: (ws) => ws.path === '/Users/vian/my-assistant-chats',
  })
  const snap1 = adapter.readSnapshot()
  const snap2 = adapter.readSnapshot()
  assert.equal(snap1, snap2, '底层快照未变时必须返回同一对象引用以防 React useSyncExternalStore 死循环')
  assert.deepEqual(snap1.items.map((w) => w.workspaceId), ['ws-biz'])

  // 2) client.js 侧边栏规则计算 + isAssistantWorkspaceCwd 边界
  const clientMod = loadClientModule()
  const {
    workbenchBridge,
    isAssistantWorkspaceCwd,
    isWorkspaceHiddenByPolicy,
    computeHiddenSidebarRules,
  } = clientMod.__test

  const policy = {
    assistantPaths: [
      '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace',
      'C:\\Users\\Administrator\\my-assistant-chats',
    ],
    hiddenPaths: [
      '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace',
      'C:\\Users\\Administrator\\my-assistant-chats',
      '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.analysis-workspace',
      '/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees',
    ],
    hiddenProjectIds: ['cloud-proj-assistant-99'],
    hiddenSessionIds: ['s-asst-tracked', 's-tk-isolated'],
    hiddenTicketIds: ['tk_b1c1c10bd523'],
    worktreeBaseDir: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees',
    unifyDefaultAssistantPaths: true,
  }
  workbenchBridge.setHiddenWorkspacePolicy(policy)
  workbenchBridge.setSessionCwd('/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace')

  assert.equal(isAssistantWorkspaceCwd('C:\\Users\\Administrator\\my-assistant-chats'), true, '跨端别名路径应识别为小助理会话')
  assert.equal(isAssistantWorkspaceCwd('/Users/vian/sciverse/profiles/desktop/dsh-assistant/.analysis-workspace'), false, '后台分析目录不应误判为小助理对话')
  assert.equal(isAssistantWorkspaceCwd('/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees/r/tk_1'), false, '工单 worktree 不应误判为小助理对话')
  assert.equal(isWorkspaceHiddenByPolicy({ workspaceId: 'cloud-proj-assistant-99', path: '' }, policy), true)
  assert.equal(isWorkspaceHiddenByPolicy({ workspaceId: 'ws-biz', path: '/Users/vian/Documents/research/dsh-assistant' }, policy), false)

  // 当未分组会话全部属于隐藏目录时，隐藏未分组桶头；存在真实未分组业务会话时保留桶头仅隐藏内部会话
  const rulesAllHiddenUngrouped = computeHiddenSidebarRules({
    workspaces: [
      { workspaceId: 'ws-biz', path: '/Users/vian/Documents/research/dsh-assistant', sessionIds: ['s-biz-1'] },
      { workspaceId: 'ws-wt', path: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees/repo/tk_b1c1c10bd523', sessionIds: ['s-wt-1'] },
    ],
    sessionsById: {
      's-biz-1': { cwd: '/Users/vian/Documents/research/dsh-assistant' },
      's-wt-1': { cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees/repo/tk_b1c1c10bd523' },
      's-ungrouped-asst': { cwd: 'C:\\Users\\Administrator\\my-assistant-chats' },
    },
    policy,
  })
  assert.equal(rulesAllHiddenUngrouped.hideUngrouped, true)
  assert.ok(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="workspace:ws-wt"]'))
  assert.ok(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="workspace:cloud-proj-assistant-99"]'))
  assert.ok(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="workspace:"]'))
  assert.ok(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="session:s-wt-1"]'))
  assert.ok(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="session:s-ungrouped-asst"]'))
  assert.equal(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="workspace:ws-biz"]'), false)
  assert.equal(rulesAllHiddenUngrouped.selectors.includes('[data-row-key="session:s-biz-1"]'), false)

  const rulesMixedUngrouped = computeHiddenSidebarRules({
    workspaces: [
      { workspaceId: 'ws-biz', path: '/Users/vian/Documents/research/dsh-assistant', sessionIds: ['s-biz-1'] },
    ],
    sessionsById: {
      's-biz-1': { cwd: '/Users/vian/Documents/research/dsh-assistant' },
      's-ungrouped-asst': { cwd: 'C:\\Users\\Administrator\\my-assistant-chats' },
      's-ungrouped-real': { cwd: '/Users/vian/Documents/notes' },
    },
    policy,
  })
  assert.equal(rulesMixedUngrouped.hideUngrouped, false, '存在真实未分组业务会话时不可隐藏未分组桶头')
  assert.equal(rulesMixedUngrouped.selectors.includes('[data-row-key="workspace:"]'), false)
  assert.ok(rulesMixedUngrouped.selectors.includes('[data-row-key="session:s-ungrouped-asst"]'))
  assert.equal(rulesMixedUngrouped.selectors.includes('[data-row-key="session:s-ungrouped-real"]'), false)
})

test('星河启智跨设备会话发现（Windows 侧发现 Mac 默认路径与自定义别名对话）、remote-sync 回传与直开跨端会话', async () => {
  const clientMod = loadClientModule()
  const {
    workbenchBridge,
    fetchSciverseMeshCatalog,
    matchSciverseUnifiedCatalog,
    openSciverseOrLocalSession,
  } = clientMod.__test

  // 1) 模拟星河启智桌面端 window.sciverseNativeMesh 分块流式返回（Windows 机 1000000041 视角看 Mac 机 1000000020）
  const enc = new TextEncoder()
  const streams = new Map()
  let nextReq = 1
  const makeStreamResp = (payload) => {
    const requestId = `req-${nextReq++}`
    const bytes = enc.encode(JSON.stringify(payload))
    const mid = Math.ceil(bytes.length / 2)
    streams.set(requestId, [bytes.slice(0, mid), bytes.slice(mid)])
    return Promise.resolve({ requestId, status: 200, contentType: 'application/json' })
  }

  const fakeEnv = {
    sciverseProduct: {
      async meshMembershipStatus() {
        return { leftMesh: false, machineId: '1000000041' }
      },
    },
    sciverseNativeMesh: {
      listMachines: () => makeStreamResp({
        items: [
          { id: '1000000020', name: 'ViandeMacBook-Pro.local', os: 'Darwin', status: 'ONLINE' },
          { id: '1000000041', name: 'WIN-6M7RSFKGFKI', os: 'Windows_NT', status: 'ONLINE' },
        ],
      }),
      listProjects: () => makeStreamResp({
        items: [
          { id: 'project-mac-asst', name: '.assistant-workspace', projectType: 'LOCAL', machineId: '1000000020' },
          { id: 'project-mac-custom', name: 'mac-special-chat', projectType: 'LOCAL', machineId: '1000000020' },
          { id: 'project-mac-biz', name: 'dsh-assistant', projectType: 'LOCAL', machineId: '1000000020' },
          { id: 'project-mac-wt', name: 'tk_b1c1c10bd523', projectType: 'LOCAL', machineId: '1000000020' },
          { id: 'project-win-asst', name: '.assistant-workspace', projectType: 'LOCAL', machineId: '1000000041' },
        ],
      }),
      listSessions: () => makeStreamResp({
        items: [
          {
            id: 'session-mac-default-1',
            title: 'Mac 日常小助理',
            projectId: 'project-mac-asst',
            machineId: '1000000020',
            projectType: 'LOCAL',
            state: 'IDLE',
            blank: false,
            updatedAt: '2026-12-26T06:10:00.000Z',
          },
          {
            id: 'session-mac-custom-1',
            title: 'Mac 别名小助理',
            projectId: 'project-mac-custom',
            machineId: '1000000020',
            projectType: 'LOCAL',
            state: 'IDLE',
            blank: false,
            updatedAt: '2026-12-26T05:50:00.000Z',
          },
          {
            id: 'session-mac-biz-1',
            title: '业务代码调试',
            projectId: 'project-mac-biz',
            machineId: '1000000020',
            projectType: 'LOCAL',
            state: 'IDLE',
            blank: false,
            updatedAt: '2026-12-26T06:20:00.000Z',
          },
          {
            id: 'session-win-local-blank',
            title: '小助理',
            projectId: 'project-win-asst',
            machineId: '1000000041',
            projectType: 'LOCAL',
            state: 'IDLE',
            blank: true,
            updatedAt: '2026-12-26T06:30:00.000Z',
          },
        ],
      }),
      async read(reqId) {
        const q = streams.get(reqId)
        if (!q || q.length === 0) return { done: true }
        return { done: false, bytes: q.shift() }
      },
      async cancel(reqId) {
        streams.delete(reqId)
      },
    },
  }

  const catalog = await fetchSciverseMeshCatalog(fakeEnv)
  assert.equal(catalog.localMachineId, '1000000041')
  assert.equal(catalog.projects.length, 5)
  assert.equal(catalog.sessions.length, 4)

  const matched = matchSciverseUnifiedCatalog({
    ...catalog,
    localSessionIds: new Set(['session-win-local-blank']),
    policy: {
      unifyDefaultAssistantPaths: true,
      explicitAliasPaths: ['/Users/vian/mac-special-chat'],
      assistantPaths: ['C:\\Users\\Administrator\\sciverse\\profiles\\desktop\\dsh-assistant\\.assistant-workspace', '/Users/vian/mac-special-chat'],
      hiddenProjectIds: [],
    },
  })

  assert.deepEqual(
    matched.remoteSessions.map((s) => s.sessionId),
    ['session-mac-default-1', 'session-mac-custom-1'],
    'Windows 应同时发现 Mac 默认 .assistant-workspace 与别名路径下的跨端对话，并过滤业务与本机会话',
  )
  assert.equal(matched.remoteSessions[0].platformLabel, 'macOS')
  assert.equal(matched.remoteSessions[0].machineName, 'ViandeMacBook-Pro.local')
  assert.equal(matched.remoteSessions[0].remoteMachine, true)
  assert.ok(matched.hiddenProjectIds.includes('project-mac-asst'))
  assert.ok(matched.hiddenProjectIds.includes('project-mac-custom'))
  assert.ok(matched.hiddenProjectIds.includes('project-mac-wt'))
  assert.equal(matched.hiddenProjectIds.includes('project-mac-biz'), false)

  // 2) 通过 HTTP POST /assistant-sessions/remote-sync 回传后端：合并到统一快照，且 Mac 非空对话成为 recentSessionId
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-remote-sync-'))
  const winDefaultDir = join(tmp, HIDDEN_ASSISTANT_DIR_NAME)
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const localCreated = []
  const core = createWorkbenchCore({
    ctx: {
      sessionController: {
        async create({ cwd } = {}) {
          const sid = 'session-win-local-blank'
          localCreated.push({ sid, cwd })
          return { sessionId: sid }
        },
        async rename() {},
      },
      sessionQuery: {
        async listSessions() {
          return localCreated.map((x) => ({ header: { id: x.sid, cwd: x.cwd, createdAt: Date.now() }, blank: true }))
        },
      },
    },
    store,
    defaultAssistantWorkspace: winDefaultDir,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    logger: silentLogger,
  })
  const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer((req, res) => { void handler(req, res) })
  try {
    await core.ensureDedicatedSession()
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const syncRes = await fetch(`http://127.0.0.1:${port}${WORKBENCH_ENDPOINT}/assistant-sessions/remote-sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: matched.remoteSessions,
        hiddenProjectIds: matched.hiddenProjectIds,
      }),
    })
    assert.equal(syncRes.status, 200)
    const syncedSnap = await syncRes.json()
    assert.equal(syncedSnap.sessions.length, 3, '应合并 Windows 本机 1 条 + Mac 跨端 2 条')
    assert.equal(syncedSnap.recentSessionId, 'session-mac-default-1', '最近活跃非空 Mac 对话应优于 Windows 空白会话成为 recentSessionId')
    assert.ok(syncedSnap.hiddenWorkspacePolicy.hiddenProjectIds.includes('project-mac-asst'))

    // 3) 客户端打开远端 Mac 会话应调用 window.__SCIVERSE_OPEN_SESSION__ 并切回对话视图；打开本机空白会话（戳一下 forceOpenTab）直开对话不进插件面板
    const scvOpened = []
    const localOpened = []
    const panelCalls = []
    clientMod.__window.__SCIVERSE_OPEN_SESSION__ = (payload) => { scvOpened.push(payload); return Promise.resolve() }
    workbenchBridge.setRemoteAssistantSessions(matched.remoteSessions, matched.hiddenProjectIds)
    const fakeCtx = {
      get: (name) => {
        if (name === 'uiWorkspace') return { openSession: (id) => localOpened.push(id) }
        if (name === 'layout') return { selectPanel: (id) => panelCalls.push(id) }
        if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: { 'session-win-local-blank': { id: 'session-win-local-blank', blank: true } } }) } }
        return null
      },
    }
    // 打开远端 Mac 会话
    openSciverseOrLocalSession(fakeCtx, { sessionId: 'session-mac-default-1', remoteMachine: true }, { allowWorkbenchFallback: false })
    assert.equal(scvOpened.length, 1)
    assert.equal(scvOpened[0].id, 'session-mac-default-1')
    assert.equal(scvOpened[0].local, false)
    assert.deepEqual(panelCalls, [null], '打开远端对话应将主区切回对话视图（selectPanel(null)）')

    // 戳一下宠物或点完成气泡打开本机空白会话（星河启智下优先 __SCIVERSE_OPEN_SESSION__，不进插件面板）
    openSciverseOrLocalSession(fakeCtx, { sessionId: 'session-win-local-blank', blank: true }, { allowWorkbenchFallback: false })
    assert.equal(scvOpened.length, 2)
    assert.deepEqual(scvOpened[1], { id: 'session-win-local-blank', local: true })
    assert.equal(panelCalls.includes('dsh-assistant'), false, '宠物戳一下/点气泡不应跳进小助理插件界面')

    // 独立 DSH（无 __SCIVERSE_OPEN_SESSION__）回落 uiWorkspace.openSession
    delete clientMod.__window.__SCIVERSE_OPEN_SESSION__
    openSciverseOrLocalSession(fakeCtx, { sessionId: 'session-win-local-blank', blank: true }, { allowWorkbenchFallback: false })
    assert.deepEqual(localOpened, ['session-win-local-blank'])
    assert.equal(panelCalls.includes('dsh-assistant'), false)
  } finally {
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('跨设备运行中任务同步至桌面宠物：3 个远端任务实时显示 WORKING、完成弹通知并可跨端直开、失联超时自愈', async () => {
  const clientMod = loadClientModule()
  const {
    workbenchBridge,
    matchSciverseUnifiedCatalog,
    openSciverseOrLocalSession,
  } = clientMod.__test

  // 1) matchSciverseUnifiedCatalog 从星河启智会话中准确提取 3 个远端 RUNNING 任务并忽略 .analysis-workspace
  //    即便 s-mac-1 正在被 Windows 观察并出现在 localSessionIds 里，只要 machineId !== localMachineId 仍应识别为远端运行中任务
  const matched = matchSciverseUnifiedCatalog({
    localMachineId: '1000000041',
    localSessionIds: new Set(['s-mac-1']),
    machines: [
      { id: '1000000020', name: 'ViandeMacBook-Pro.local', os: 'Darwin' },
      { id: '1000000041', name: 'WIN-6M7RSFKGFKI', os: 'Windows_NT' },
    ],
    projects: [
      { id: 'p-dsh', name: 'dsh-assistant', machineId: '1000000020', projectType: 'LOCAL' },
      { id: 'p-nova', name: 'novaMemory', machineId: '1000000020', projectType: 'LOCAL' },
      { id: 'p-asst', name: '.assistant-workspace', machineId: '1000000020', projectType: 'LOCAL' },
      { id: 'p-ana', name: '.analysis-workspace', machineId: '1000000020', projectType: 'LOCAL' },
    ],
    sessions: [
      { id: 's-mac-1', title: '修复语音服务', projectId: 'p-dsh', machineId: '1000000020', state: 'RUNNING' },
      { id: 's-mac-2', title: '同步图谱', projectId: 'p-nova', machineId: '1000000020', state: 'RUNNING' },
      { id: 's-mac-3', title: '日常小助理', projectId: 'p-asst', machineId: '1000000020', state: 'RUNNING' },
      { id: 's-mac-ana', title: '后台分析', projectId: 'p-ana', machineId: '1000000020', state: 'RUNNING' },
      { id: 's-mac-idle', title: '空闲历史', projectId: 'p-dsh', machineId: '1000000020', state: 'IDLE' },
    ],
    policy: { unifyDefaultAssistantPaths: true },
  })

  assert.equal(matched.remoteActiveTasks.length, 3, '应识别出 3 个正在执行的跨设备任务并忽略 .analysis-workspace')
  assert.deepEqual(matched.remoteActiveTasks.map((t) => t.sessionId), ['s-mac-1', 's-mac-2', 's-mac-3'])
  assert.equal(matched.remoteActiveTasks[0].project, 'dsh-assistant')
  assert.equal(matched.remoteActiveTasks[2].project, '日常小助理', '小助理项目不应暴露 .assistant-workspace 名称')

  // 2) PetReducer.syncRemoteTasks：3 个任务进入 WORKING 并行态 → 1 个完成弹完成通知 → 全部完成进入 SUCCESS → tick 回落 IDLE
  let clock = 1_000_000
  const reducer = new PetReducer({ focusDwellMs: 0, now: () => clock })

  const m3 = reducer.syncRemoteTasks(matched.remoteActiveTasks, { viewedSessionId: null })
  const stateMsg3 = [...m3].reverse().find((m) => m.kind === PetMessageKind.STATE)
  assert.equal(stateMsg3?.state, PetState.WORKING, '3 个跨端任务运行时宠物应立即进入 WORKING 而非待机')
  assert.equal(stateMsg3?.parallel?.running, 3)

  // s-mac-1 结束，剩下 2 个继续跑：宠物保持 WORKING（2 个），同时弹出 s-mac-1 完成通知
  clock += 5_000
  const m2 = reducer.syncRemoteTasks(matched.remoteActiveTasks.slice(1), { viewedSessionId: null })
  const stateMsg2 = [...m2].reverse().find((m) => m.kind === PetMessageKind.STATE)
  const notice1 = m2.find((m) => m.kind === PetMessageKind.NOTICE && m.sessionId === 's-mac-1')
  assert.equal(stateMsg2?.state, PetState.WORKING)
  assert.equal(stateMsg2?.parallel?.running, 2)
  assert.ok(notice1, '远端任务结束且不在前台查看时应弹出完成通知卡片')

  // 剩下 2 个继续运行后全部结束（其中 s-mac-2 正在被用户查看，不弹通知；s-mac-3 弹通知）
  clock += 5_000
  const m0 = reducer.syncRemoteTasks([], { viewedSessionId: 's-mac-2' })
  assert.ok(m0.some((m) => m.kind === PetMessageKind.NOTICE && m.sessionId === 's-mac-3'))
  assert.equal(m0.some((m) => m.kind === PetMessageKind.NOTICE && m.sessionId === 's-mac-2'), false, '正在查看的远端会话完成不应重复弹通知')

  clock += 3_000
  const tickIdle = reducer.tick(clock)
  const idleMsg = [...tickIdle].reverse().find((m) => m.kind === PetMessageKind.STATE)
  assert.equal(idleMsg?.state, PetState.IDLE, '庆祝停留结束后应自动回到 IDLE')

  // 3) 失联超时兜底：120s 无心跳静默回落 IDLE，不产生误报完成通知
  clock += 1_000
  reducer.syncRemoteTasks([{ sessionId: 's-stale', project: 'stale-proj', state: 'RUNNING' }], { viewedSessionId: null })
  assert.equal(reducer.focus()?.state, PetState.WORKING)
  clock += 125_000
  const staleMsgs = reducer.tick(clock)
  assert.equal(reducer.focus()?.state, PetState.IDLE)
  assert.equal(staleMsgs.some((m) => m.kind === PetMessageKind.NOTICE), false, '失联超时回落不得发误报完成通知')

  // 4) HTTP POST /config/remote-tasks 端点 + 点击完成后通过 __SCIVERSE_OPEN_SESSION__ 直开远端业务会话
  const syncedPayloads = []
  const handler = createConfigHandler(
    createMemoryScope({}),
    () => ({ syncRemoteTasks: (tasks) => { syncedPayloads.push(tasks); return tasks.length } }),
    silentLogger,
  )
  const server = createServer((req, res) => { void handler(req, res) })
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    const res = await fetch(`http://127.0.0.1:${port}${REMOTE_TASKS_ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: matched.remoteActiveTasks }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.count, 3)
    assert.equal(syncedPayloads[0].length, 3)
  } finally {
    await new Promise((r) => server.close(r))
  }

  // 点击远端业务任务完成气泡：即使该会话不是小助理会话，也能命中 rememberRemoteTaskSessions 并走 __SCIVERSE_OPEN_SESSION__
  const scvOpened = []
  clientMod.__window.__SCIVERSE_OPEN_SESSION__ = (payload) => { scvOpened.push(payload); return Promise.resolve() }
  workbenchBridge.rememberRemoteTaskSessions(matched.remoteActiveTasks)
  openSciverseOrLocalSession({ get: () => null }, { sessionId: 's-mac-1', remoteMachine: true }, { allowWorkbenchFallback: false })
  assert.equal(scvOpened.length, 1)
  assert.equal(scvOpened[0].id, 's-mac-1')
  assert.equal(scvOpened[0].machineId, '1000000020')
  assert.equal(scvOpened[0].local, false)
})

test('跨设备双源融合与多轮复用：侧边栏 DOM ongoing/warning 零延迟融合、缺失 localMachineId 兜底、同一远端会话二轮重跑不再被锁死', async () => {
  const clientMod = loadClientModule()
  const {
    matchSciverseUnifiedCatalog,
    fetchSciverseMeshCatalog,
    scanSidebarActiveTasks,
    fuseActiveTasks,
  } = clientMod.__test

  // 1) localMachineId 与 localSessionIds 均缺失时：仍能靠 OS 差异/CLOUD 识别跨端小助理会话与运行中任务
  const fallbackMatched = matchSciverseUnifiedCatalog({
    localMachineId: '',
    localSessionIds: null,
    currentOs: 'Windows',
    machines: [
      { id: '1000000020', name: 'ViandeMacBook-Pro.local', os: 'Darwin' },
      { id: '1000000041', name: 'WIN-6M7RSFKGFKI', os: 'Windows_NT' },
    ],
    projects: [
      { id: 'p-asst-mac', name: '.assistant-workspace', machineId: '1000000020', projectType: 'LOCAL' },
      { id: 'p-cloud', name: 'cloud-exp', projectType: 'CLOUD' },
    ],
    sessions: [
      { id: 's-mac-asst', title: 'Mac日常', projectId: 'p-asst-mac', machineId: '1000000020', state: 'IDLE' },
      { id: 's-cloud-run', title: '云端训练', projectId: 'p-cloud', projectType: 'CLOUD', state: 'RUNNING' },
      { id: 's-mac-run', title: '修复语音', projectId: 'p-asst-mac', machineId: '1000000020', state: 'RUNNING' },
    ],
    policy: { unifyDefaultAssistantPaths: true },
  })
  assert.equal(fallbackMatched.remoteSessions.length, 2, '缺失 localMachineId 时应按 OS 差异识别 Mac 小助理对话')
  assert.equal(fallbackMatched.remoteActiveTasks.length, 2, '应识别出 CLOUD 与 Mac 两个运行中任务')

  // 2) fetchSciverseMeshCatalog 在 meshMembershipStatus 缺 machineId 时回退 localWorkspaceStatus
  const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj))
  const mockStreams = new Map()
  let seq = 0
  const openMock = (payload) => {
    const requestId = `req-${++seq}`
    mockStreams.set(requestId, [enc(payload)])
    return Promise.resolve({ requestId, status: 200 })
  }
  const cat = await fetchSciverseMeshCatalog({
    sciverseNativeMesh: {
      listMachines: () => openMock({ items: [{ id: '1000000041', name: 'WIN-6M7RSFKGFKI', os: 'Windows_NT' }] }),
      listProjects: () => openMock({ items: [] }),
      listSessions: () => openMock({ items: [] }),
      read: (id) => {
        const q = mockStreams.get(id) ?? []
        if (q.length > 0) return Promise.resolve({ done: false, bytes: q.shift() })
        return Promise.resolve({ done: true, bytes: new Uint8Array() })
      },
      cancel: () => Promise.resolve(),
    },
    sciverseProduct: {
      meshMembershipStatus: () => Promise.resolve({ ok: true, leftMesh: false }),
      localWorkspaceStatus: () => Promise.resolve({ ok: true, leftMesh: false, machineId: '1000000041', machineName: 'WIN-6M7RSFKGFKI' }),
    },
  })
  assert.equal(cat.localMachineId, '1000000041')
  assert.equal(cat.localMachineName, 'WIN-6M7RSFKGFKI')

  // 3) 侧边栏 DOM 扫描 + 双源融合（含跳过 .analysis-workspace 与归档行、以及 DOM 确认结束后立即收口）
  const makeRow = ({ key, title = '', state = '', archived = false }) => ({
    className: archived ? 'sessionRow archived' : 'sessionRow',
    textContent: title,
    getAttribute: (name) => {
      if (name === 'data-row-key') return key
      if (name === 'aria-description') return archived ? '已归档' : null
      return null
    },
    querySelector: (sel) => {
      if (sel.includes('title')) return { textContent: title }
      if (sel === '[data-state="ongoing"]') return state === 'ongoing' ? { tag: 'span' } : null
      if (sel === '[data-state="warning"]') return state === 'warning' ? { tag: 'span' } : null
      return null
    },
  })
  const mockDoc = {
    querySelectorAll: () => [
      makeRow({ key: 'workspace:ws-dao', title: 'dao-ai' }),
      makeRow({ key: 'session:s-dom-1', title: '修图任务', state: 'ongoing' }),
      makeRow({ key: 'session:s-dom-wait', title: '等待审批', state: 'warning' }),
      makeRow({ key: 'session:s-dom-done', title: '已完成会话', state: '' }),
      makeRow({ key: 'session:s-dom-arch', title: '归档会话', state: 'ongoing', archived: true }),
      makeRow({ key: 'workspace:ws-ana', title: '.analysis-workspace' }),
      makeRow({ key: 'session:s-ana-1', title: '后台分析', state: 'ongoing' }),
    ],
  }
  const domScan = scanSidebarActiveTasks(mockDoc)
  assert.deepEqual(
    domScan.activeTasks.map((t) => [t.sessionId, t.state, t.project]),
    [
      ['s-dom-1', 'RUNNING', 'dao-ai'],
      ['s-dom-wait', 'WAITING', 'dao-ai'],
    ],
  )
  assert.equal(domScan.idleSessionIds.has('s-dom-done'), true)

  const fused = fuseActiveTasks({
    meshTasks: [
      { sessionId: 's-dom-done', project: 'dao-ai', state: 'RUNNING' }, // DOM 已无 ongoing，应立刻收口
      { sessionId: 's-dom-wait', project: 'dao-ai', state: 'RUNNING' }, // DOM 提示 warning，应升级 WAITING
      { sessionId: 's-mesh-hidden', project: 'dsh-assistant', state: 'RUNNING' }, // 折叠不在 DOM，保留 Mesh
    ],
    domScan,
  })
  assert.deepEqual(
    fused.map((t) => [t.sessionId, t.state]),
    [
      ['s-dom-wait', 'WAITING'],
      ['s-mesh-hidden', 'RUNNING'],
      ['s-dom-1', 'RUNNING'],
    ],
  )

  // 4) PetReducer 多轮复用：远端会话完成一轮回到 IDLE 后，第二轮再次运行必须重新进入 WORKING；而本机事件流会话绝不被覆盖
  let clock = 2_000_000
  const reducer = new PetReducer({ focusDwellMs: 0, now: () => clock })
  // 先跑一个真实本机事件流会话并回到 IDLE
  reducer.handle({ header: { id: 's-local-win' } }, { type: 'turn/start' })
  reducer.handle({ header: { id: 's-local-win' } }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  assert.equal(reducer.focus()?.state, PetState.IDLE)

  // 远端会话第 1 轮运行 -> 完成 -> 回到 IDLE
  reducer.syncRemoteTasks([{ sessionId: 's-mac-multi', project: 'dao-ai', state: 'RUNNING' }], { viewedSessionId: null })
  assert.equal(reducer.focus()?.state, PetState.WORKING)
  clock += 4_000
  reducer.syncRemoteTasks([], { viewedSessionId: null })
  clock += 3_000
  reducer.tick(clock)
  assert.equal(reducer.focus()?.state, PetState.IDLE)

  // 远端会话第 2 轮再次运行（此前曾因 projects.has(sid) 误锁死！）+ 尝试混入本机会话 s-local-win
  clock += 1_000
  const mRound2 = reducer.syncRemoteTasks([
    { sessionId: 's-mac-multi', project: 'dao-ai', state: 'RUNNING' },
    { sessionId: 's-local-win', project: 'local-proj', state: 'RUNNING' },
  ], { viewedSessionId: null })
  const round2State = [...mRound2].reverse().find((m) => m.kind === PetMessageKind.STATE)
  assert.equal(round2State?.state, PetState.WORKING, '同一远端会话第 2 轮运行时必须能重新进入 WORKING')
  assert.equal(reducer.roster().filter((r) => r.active).length, 1, '本机实时事件流托管过的会话不得被远端快照覆盖')
})

test('自动总结/后台分析/每日代办/工单 worktree 严禁进入小助理会话（含多轮 remote-sync 反馈回路与历史残留自清）', async () => {
  const clientMod = loadClientModule()
  const {
    workbenchBridge,
    matchSciverseUnifiedCatalog,
    mergeLiveAssistantSessions,
  } = clientMod.__test

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-exclude-autosummary-'))
  const winDefaultDir = join(tmp, HIDDEN_ASSISTANT_DIR_NAME)
  const analysisDir = join(tmp, HIDDEN_ANALYSIS_DIR_NAME)
  const routineDir = join(tmp, HIDDEN_ROUTINE_DIR_NAME)
  const worktreeBase = join(tmp, 'worktrees')
  mkdirSync(join(winDefaultDir, '.agent'), { recursive: true })
  mkdirSync(join(analysisDir, '.agent'), { recursive: true })
  mkdirSync(routineDir, { recursive: true })
  mkdirSync(worktreeBase, { recursive: true })

  writeFileSync(
    join(winDefaultDir, '.agent', 'project.json'),
    JSON.stringify({ version: 1, type: 'LOCAL', localId: 'loc-win-asst', cloud: { projectId: 'cloud-win-asst' }, detached: false }),
    'utf8',
  )
  writeFileSync(
    join(analysisDir, '.agent', 'project.json'),
    JSON.stringify({ version: 1, type: 'LOCAL', localId: 'loc-win-ana', cloud: { projectId: 'cloud-win-ana' }, detached: false }),
    'utf8',
  )

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  store.setMeta('analysis_session', {
    sessionId: 'ses-local-ana-cur',
    retiredSessionId: 'ses-local-ana-prev',
    retiredSessionIds: ['ses-local-ana-old1', 'ses-local-ana-prev'],
    cwd: analysisDir,
    title: '小助理后台分析',
  })

  const hostSessions = [
    { header: { id: 'ses-local-asst', cwd: winDefaultDir, createdAt: Date.now() - 20_000, updatedAt: Date.now() - 10_000 }, title: '帮我总结今天的工作' },
    { header: { id: 'ses-local-ana-cur', cwd: analysisDir, createdAt: Date.now() - 15_000, updatedAt: Date.now() - 5_000 }, title: '小助理后台分析' },
    { header: { id: 'ses-local-ana-old1', cwd: analysisDir, createdAt: Date.now() - 30_000, updatedAt: Date.now() - 25_000 }, title: '小助理后台分析' },
    { header: { id: 'ses-local-rtn', cwd: routineDir, createdAt: Date.now() - 12_000, updatedAt: Date.now() - 6_000 }, title: '[每日代办] 晨间巡检 (2026-12-28)' },
  ]

  // 模拟 SQLite 中不慎残留了一条旧后台分析会话
  store.saveAssistantSessions([
    { sessionId: 'ses-local-asst', title: '帮我总结今天的工作', cwd: winDefaultDir, dedicated: true },
    { sessionId: 'ses-local-ana-old1', title: '小助理后台分析', cwd: analysisDir, dedicated: true },
  ])

  const core = createWorkbenchCore({
    ctx: {
      sessionController: {
        async create({ cwd } = {}) { return { sessionId: 'ses-created-unused', cwd } },
        async rename() {},
      },
      sessionQuery: {
        async listSessions() { return hostSessions },
        async readSession(id) {
          const found = hostSessions.find((s) => s.header.id === id)
          return found ? { header: found.header, events: [] } : null
        },
      },
    },
    store,
    defaultAssistantWorkspace: winDefaultDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    worktreeBaseDir: worktreeBase,
    orchestrator: false,
    dailyTodo: false,
    rsi: false,
    sandbox: false,
    cloudSync: false,
    logger: silentLogger,
  })

  try {
    // 1) policy 必须严格分离 assistantProjectIds 与 hiddenProjectIds（.analysis-workspace 只隐藏、绝不作为小助理项目）
    const initPolicy = core.hiddenWorkspacePolicy()
    assert.ok(initPolicy.assistantProjectIds.includes('cloud-win-asst'))
    assert.equal(initPolicy.assistantProjectIds.includes('cloud-win-ana'), false, '后台分析项目 ID 绝不可进入 assistantProjectIds')
    assert.ok(initPolicy.hiddenProjectIds.includes('cloud-win-ana'), '后台分析项目 ID 仍应保留在 hiddenProjectIds 以便侧边栏隐藏')
    assert.ok(initPolicy.internalSessionIds.includes('ses-local-ana-cur'))
    assert.ok(initPolicy.internalSessionIds.includes('ses-local-ana-old1'))

    // 2) 本地快照立即可见干净列表，且 hydrate 后自动清理 SQLite 残留，同时保留用户正常聊天的「帮我总结今天的工作」
    const snapBefore = core.assistantSessionsSnapshot()
    assert.deepEqual(snapBefore.sessions.map((s) => s.sessionId), ['ses-local-asst'])
    await core.listAssistantSessions({ refresh: true })
    assert.deepEqual(store.listAssistantSessions().map((s) => s.sessionId), ['ses-local-asst'])

    // 3) 模拟第 1 轮 + 第 2 轮跨端同步（重点回归：第 1 轮把 .analysis-workspace/.routine-workspace/tk_* 写入 hiddenProjectIds 后，
    //    第 2 轮把返回的 policy 传回 matchSciverseUnifiedCatalog，绝不可再把后台分析会话拉进 remoteSessions！）
    const meshInput = {
      localMachineId: '1000000041',
      localSessionIds: new Set(['ses-local-asst']),
      machines: [
        { id: '1000000020', name: 'ViandeMacBook-Pro.local', os: 'Darwin' },
        { id: '1000000041', name: 'WIN-6M7RSFKGFKI', os: 'Windows_NT' },
      ],
      projects: [
        { id: 'p-mac-asst', name: '.assistant-workspace', machineId: '1000000020', projectType: 'LOCAL' },
        { id: 'p-mac-ana', name: '.analysis-workspace', machineId: '1000000020', projectType: 'LOCAL' },
        { id: 'p-mac-rtn', name: '.routine-workspace', machineId: '1000000020', projectType: 'LOCAL' },
        { id: 'p-mac-wt', name: 'tk_b1c1c10bd523', machineId: '1000000020', projectType: 'LOCAL' },
      ],
      sessions: [
        { id: 's-mac-chat', title: '帮我总结今天的工作', projectId: 'p-mac-asst', machineId: '1000000020', state: 'IDLE', updatedAt: '2026-12-28T03:00:00.000Z' },
        { id: 's-mac-ana-1', title: '小助理后台分析', projectId: 'p-mac-ana', machineId: '1000000020', state: 'IDLE', updatedAt: '2026-12-28T03:05:00.000Z' },
        { id: 's-mac-ana-2', title: '自动提炼今日待办', projectId: 'p-mac-ana', machineId: '1000000020', state: 'RUNNING', updatedAt: '2026-12-28T03:06:00.000Z' },
        { id: 's-mac-rtn-1', title: '[每日代办] 热点巡检 (2026-12-28)', projectId: 'p-mac-rtn', machineId: '1000000020', state: 'RUNNING', updatedAt: '2026-12-28T03:07:00.000Z' },
        { id: 's-mac-wt-1', title: '工单修复任务', projectId: 'p-mac-wt', machineId: '1000000020', state: 'RUNNING', updatedAt: '2026-12-28T03:08:00.000Z' },
      ],
    }

    const round1 = matchSciverseUnifiedCatalog({ ...meshInput, policy: initPolicy })
    assert.deepEqual(round1.remoteSessions.map((s) => s.sessionId), ['s-mac-chat'])
    assert.ok(round1.hiddenProjectIds.includes('p-mac-ana'))
    assert.ok(round1.hiddenProjectIds.includes('p-mac-rtn'))
    assert.ok(round1.hiddenProjectIds.includes('p-mac-wt'))
    // 工单 worktree 运行中仍应驱动桌面宠物 WORKING，而 .analysis-workspace / .routine-workspace 必须排除
    assert.deepEqual(round1.remoteActiveTasks.map((t) => t.sessionId), ['s-mac-wt-1'])

    // 经由后端 remote-sync 回传，得到含 remoteHiddenProjectIds 的第 2 轮 policy
    const syncedSnap = core.syncRemoteAssistantSessions({
      sessions: round1.remoteSessions,
      hiddenProjectIds: round1.hiddenProjectIds,
    })
  const round2Policy = syncedSnap.hiddenWorkspacePolicy
    assert.ok(round2Policy.hiddenProjectIds.includes('p-mac-ana'))
    assert.equal(round2Policy.assistantProjectIds.includes('p-mac-ana'), false)
    assert.ok(round1.hiddenSessionIds.includes('s-mac-chat'), '隐藏项目下的小助理会话必须加入 hiddenSessionIds')
    assert.ok(round1.hiddenSessionIds.includes('s-mac-ana-1'), '隐藏项目下的后台分析会话必须加入 hiddenSessionIds')
    assert.ok(round1.hiddenSessionIds.includes('s-mac-rtn-1'), '隐藏项目下的每日代办会话必须加入 hiddenSessionIds')
    assert.ok(round1.hiddenSessionIds.includes('s-mac-wt-1'), '隐藏项目下的工单 worktree 会话必须加入 hiddenSessionIds')

    // 3b) 回归：未登记在 assistant_sessions 的 .agent/sessions 空白会话（如 session-786e31c2-...）也必须自动进入 hiddenSessionIds，
    //     同时跨端 remote-sync 下发的 hiddenSessionIds 也并入策略，绝不单独漏出到工作区列表。
    mkdirSync(join(winDefaultDir, '.agent', 'sessions', 'session-786e31c2-2a06-4bdb-b52a-0c56abf5fc2f'), { recursive: true })
    mkdirSync(join(analysisDir, '.agent', 'sessions', 'session-ana-disk-9999'), { recursive: true })
    const syncedWithHiddenSessions = core.syncRemoteAssistantSessions({
      sessions: round1.remoteSessions,
      hiddenProjectIds: round1.hiddenProjectIds,
      hiddenSessionIds: [...round1.hiddenSessionIds, 'session-remote-blank-leak'],
    })
    const policyWithLocalScan = syncedWithHiddenSessions.hiddenWorkspacePolicy
    assert.ok(
      policyWithLocalScan.hiddenSessionIds.includes('session-786e31c2-2a06-4bdb-b52a-0c56abf5fc2f'),
      '未登记在 SQLite 的 .assistant-workspace/.agent/sessions 空白会话必须被隐藏策略覆盖',
    )
    assert.ok(policyWithLocalScan.hiddenSessionIds.includes('session-ana-disk-9999'))
    assert.ok(policyWithLocalScan.internalSessionIds.includes('session-ana-disk-9999'))
    assert.ok(policyWithLocalScan.hiddenSessionIds.includes('session-remote-blank-leak'))
    const hideRules = clientMod.__test.computeHiddenSidebarRules({
      workspaces: [],
      sessionsById: {},
      policy: policyWithLocalScan,
    })
    assert.ok(hideRules.selectors.includes('[data-row-key="session:session-786e31c2-2a06-4bdb-b52a-0c56abf5fc2f"]'))
    assert.ok(hideRules.selectors.includes('[data-row-key="session:session-remote-blank-leak"]'))

    const round2 = matchSciverseUnifiedCatalog({ ...meshInput, policy: round2Policy })
    assert.deepEqual(
      round2.remoteSessions.map((s) => s.sessionId),
      ['s-mac-chat'],
      '第 2 轮同步即使 hiddenProjectIds 已包含 .analysis-workspace/.routine-workspace/tk_*，也绝不可将其拉入小助理会话',
    )
    assert.deepEqual(round2.remoteActiveTasks.map((t) => t.sessionId), ['s-mac-wt-1'])

    // 4) 后端 syncRemoteAssistantSessions 纵深防御：即使旧客户端直传后台分析/每日代办/工单会话也必须硬拒，同时保留正常用户总结对话
    const defended = core.syncRemoteAssistantSessions({
      sessions: [
        { sessionId: 's-mac-chat', title: '帮我总结今天的工作', cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace', workspaceKey: '.assistant-workspace' },
        { sessionId: 's-rogue-ana-path', title: '普通标题', cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.analysis-workspace', workspaceKey: '.analysis-workspace' },
        { sessionId: 's-rogue-ana-title', title: '小助理后台分析', cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace', workspaceKey: '.assistant-workspace' },
        { sessionId: 's-rogue-rtn', title: '[每日代办] 新闻汇总', cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.routine-workspace', workspaceKey: '.routine-workspace' },
        { sessionId: 's-rogue-wt', title: '修复工单', cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/worktrees/repo/tk_abcdef1234', workspaceKey: 'tk_abcdef1234' },
        { sessionId: 'ses-local-ana-old1', title: '遗留分析', cwd: '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace' },
      ],
      hiddenProjectIds: round1.hiddenProjectIds,
    })
    assert.deepEqual(defended.sessions.map((s) => s.sessionId).sort(), ['s-mac-chat', 'ses-local-asst'])

    // 5) 客户端桥接与 mergeLiveAssistantSessions 兜底过滤
    workbenchBridge.setHiddenWorkspacePolicy(round2Policy)
    workbenchBridge.setAssistantSessions([
      { sessionId: 'ses-local-asst', title: '帮我总结今天的工作', cwd: winDefaultDir },
      { sessionId: 's-leak-title', title: '小助理后台分析', cwd: winDefaultDir },
      { sessionId: 's-leak-ws', title: '摘要', workspaceKey: '.analysis-workspace' },
    ])
    assert.deepEqual(workbenchBridge.getAssistantSessions().map((s) => s.sessionId), ['ses-local-asst'])
    const liveMerged = mergeLiveAssistantSessions(
      [
        { sessionId: 'ses-local-asst', title: '小助理' },
        { sessionId: 's-became-ana', title: '小助理' },
      ],
      {
        'ses-local-asst': { title: '帮我总结今天的工作', cwd: winDefaultDir },
        's-became-ana': { title: '小助理后台分析', cwd: analysisDir },
      },
    )
    assert.deepEqual(liveMerged.map((s) => s.sessionId), ['ses-local-asst'])
  } finally {
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})
