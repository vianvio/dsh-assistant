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
import { createCapture } from '../src/workbench-capture.js'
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

function loadClientModule() {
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
  }
  new Function('window', 'document', 'require', source)(windowObj, undefined, (id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
  return loaded.factory((id) => {
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })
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
