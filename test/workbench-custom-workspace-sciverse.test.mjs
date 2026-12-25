/**
 * test/workbench-custom-workspace-sciverse.test.mjs
 *
 * 覆盖：
 *  1. 自定义小助理默认会话路径（校验、切换专属会话、同步 AGENTS.md、恢复默认）
 *  2. 记忆采集硬隔离（自定义目录与默认 .assistant-workspace 均永久排除，且禁止自定义路径吞并业务目录）
 *  3. 星河启智（SciVerse）detached project.json 检测、拒绝静默改写用户目录、显式无损修复与端点 /assistant-workspace/repair
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createWorkbenchHandler, WORKBENCH_ENDPOINT } from '../src/workbench-endpoint.js'
import { createCapture } from '../src/workbench-capture.js'
import {
  HIDDEN_ANALYSIS_DIR_NAME,
  HIDDEN_ASSISTANT_DIR_NAME,
  HIDDEN_ROUTINE_DIR_NAME,
} from '../src/workbench-path-utils.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function makeFakeCtx() {
  const createdSessions = []
  const sessions = []
  return {
    createdSessions,
    sessions,
    ctx: {
      sessionController: {
        async create({ cwd } = {}) {
          const sessionId = `ses-custom-${createdSessions.length + 1}`
          createdSessions.push({ sessionId, cwd: cwd ?? null })
          sessions.push({ header: { id: sessionId, cwd: cwd ?? null, createdAt: Date.now() } })
          return { sessionId }
        },
        async rename() {},
      },
      sessionQuery: {
        async listSessions() {
          return sessions
        },
        async readTitle() {
          return { title: '工作助理' }
        },
      },
    },
  }
}

test('自定义小助理默认会话路径：校验、切换专属会话、AGENTS.md 同步、采集硬隔离与恢复默认', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-custom-ws-'))
  const defaultAssistantDir = join(tmp, 'profile', HIDDEN_ASSISTANT_DIR_NAME)
  const analysisDir = join(tmp, 'profile', HIDDEN_ANALYSIS_DIR_NAME)
  const routineDir = join(tmp, 'profile', HIDDEN_ROUTINE_DIR_NAME)
  const customDir = join(tmp, 'my-custom-assistant')
  const bizDir = join(tmp, 'biz-repo')
  mkdirSync(bizDir, { recursive: true })

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const fake = makeFakeCtx()
  const capture = createCapture({
    ctx: fake.ctx,
    store,
    defaultAssistantWorkspace: defaultAssistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    logger: silentLogger,
  })
  const core = createWorkbenchCore({
    ctx: fake.ctx,
    store,
    capture,
    defaultAssistantWorkspace: defaultAssistantDir,
    analysisWorkspaceDir: analysisDir,
    routineWorkspaceDir: routineDir,
    logger: silentLogger,
  })

  try {
    // 1) 默认状态：未自定义时走默认隐藏目录
    const snap0 = core.snapshot()
    assert.equal(snap0.capabilities.assistantWorkspacePath, defaultAssistantDir)
    assert.equal(snap0.capabilities.defaultAssistantWorkspacePath, defaultAssistantDir)
    assert.equal(snap0.capabilities.assistantWorkspaceCustom, false)

    // 先配置业务工作区
    await core.updateSettings({ workspacePaths: [bizDir], sessionEnabled: true })

    // 2) 非法路径校验：相对路径、系统敏感目录、隔离目录重叠、吞并业务目录
    await assert.rejects(
      () => core.updateSettings({ assistantWorkspacePath: 'relative/path' }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantWorkspacePath: '/etc' }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantWorkspacePath: analysisDir }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantWorkspacePath: routineDir }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantWorkspacePath: bizDir }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )
    await assert.rejects(
      () => core.updateSettings({ assistantWorkspacePath: tmp }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
      '小助理自定义路径不得包含已有业务工作区',
    )

    // 3) 设置合法自定义路径：自动创建目录、写 AGENTS.md、自动切换专属会话
    const resCustom = await core.updateSettings({ assistantWorkspacePath: customDir })
    assert.equal(resCustom.assistantWorkspacePath, customDir)
    assert.equal(resCustom.effectiveAssistantWorkspacePath, customDir)
    assert.equal(existsSync(customDir), true)
    assert.equal(existsSync(join(customDir, 'AGENTS.md')), true, '自定义目录应自动写入 AGENTS.md')
    assert.equal(fake.createdSessions.length, 1)
    assert.equal(fake.createdSessions[0].cwd, customDir)
    assert.equal(store.binding()?.cwd, customDir)

    const snapCustom = core.snapshot()
    assert.equal(snapCustom.capabilities.assistantWorkspacePath, customDir)
    assert.equal(snapCustom.capabilities.assistantWorkspaceCustom, true)

    // 反向校验：后续把当前自定义小助理路径塞进业务白名单也必须拦截
    await assert.rejects(
      () => core.updateSettings({ workspacePaths: [bizDir, customDir] }),
      (err) => err?.code === 'INVALID_ASSISTANT_WORKSPACE',
    )

    // 4) 采集硬隔离：业务目录可采集，自定义小助理目录和旧默认隐藏目录都必须永久排除
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-biz', cwd: bizDir }).ok, true)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-custom', cwd: customDir }).ok, false)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-default', cwd: defaultAssistantDir }).ok, false)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-analysis', cwd: analysisDir }).ok, false)
    assert.equal(capture.isSessionEligibleForCapture({ id: 's-routine', cwd: routineDir }).ok, false)

    // 5) 清空恢复默认路径：自动切回默认隐藏目录并新建/切换专属会话
    const resReset = await core.updateSettings({ assistantWorkspacePath: '' })
    assert.equal(resReset.assistantWorkspacePath, '')
    assert.equal(resReset.effectiveAssistantWorkspacePath, defaultAssistantDir)
    assert.equal(fake.createdSessions.length, 2)
    assert.equal(fake.createdSessions[1].cwd, defaultAssistantDir)
    assert.equal(store.binding()?.cwd, defaultAssistantDir)
    assert.equal(core.snapshot().capabilities.assistantWorkspaceCustom, false)
  } finally {
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('星河启智 detached 元数据：自定义目录拦截保护 + 显式修复 + POST /assistant-workspace/repair', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-sciverse-repair-'))
  const defaultAssistantDir = join(tmp, 'profile', HIDDEN_ASSISTANT_DIR_NAME)
  const analysisDir = join(tmp, 'profile', HIDDEN_ANALYSIS_DIR_NAME)
  const customDetachedDir = join(tmp, 'detached-custom')

  mkdirSync(join(defaultAssistantDir, '.agent'), { recursive: true })
  mkdirSync(join(analysisDir, '.agent'), { recursive: true })
  mkdirSync(join(customDetachedDir, '.agent'), { recursive: true })

  const detachedJson = JSON.stringify({
    version: 1,
    type: 'LOCAL',
    name: 'old-proj',
    localId: 'loc-detached',
    cloud: { projectId: 'cloud-detached', machineId: '72' },
    detached: true,
  })
  const defaultMeta = join(defaultAssistantDir, '.agent', 'project.json')
  const analysisMeta = join(analysisDir, '.agent', 'project.json')
  const customMeta = join(customDetachedDir, '.agent', 'project.json')
  writeFileSync(defaultMeta, detachedJson, 'utf8')
  writeFileSync(analysisMeta, detachedJson, 'utf8')
  writeFileSync(customMeta, detachedJson, 'utf8')

  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const fake = makeFakeCtx()
  const core = createWorkbenchCore({
    ctx: fake.ctx,
    store,
    defaultAssistantWorkspace: defaultAssistantDir,
    analysisWorkspaceDir: analysisDir,
    logger: silentLogger,
  })
  const handler = createWorkbenchHandler(() => core, { logger: silentLogger })
  const server = createServer((req, res) => { void handler(req, res) })

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}${WORKBENCH_ENDPOINT}`

    // 1) 启动/ensureDedicatedSession 对默认内部隐藏目录自动无损自愈
    await core.ensureDedicatedSession()
    assert.equal(existsSync(defaultMeta), false, '默认隐藏目录应自动无损自愈 detached 元数据')
    assert.equal(core.snapshot().capabilities.assistantWorkspaceHealth.ok, true)

    // 2) 通过 HTTP PATCH /settings 指向 detached 自定义目录：拒绝且不修改用户文件
    const failRes = await fetch(`${base}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assistantWorkspacePath: customDetachedDir }),
    })
    assert.equal(failRes.status, 400)
    const failData = await failRes.json()
    assert.equal(failData?.error?.code, 'SCIVERSE_PROJECT_DETACHED')
    assert.equal(existsSync(customMeta), true, '未授权时不得改写自定义目录的 project.json')

    // 3) 带 repairAssistantWorkspaceDetached: true 显式修复并切换成功
    const okRes = await fetch(`${base}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assistantWorkspacePath: customDetachedDir,
        repairAssistantWorkspaceDetached: true,
      }),
    })
    assert.equal(okRes.status, 200)
    const okData = await okRes.json()
    assert.equal(okData.assistantWorkspacePath, customDetachedDir)
    assert.equal(okData.assistantWorkspaceHealth?.ok, true)
    assert.equal(existsSync(customMeta), false, '显式修复后原 project.json 应已备份移走')
    assert.equal(store.binding()?.cwd, customDetachedDir)

    // 4) POST /assistant-workspace/repair 可一次性清理 analysisDir 等残留 detached 元数据
    assert.equal(existsSync(analysisMeta), true)
    const repairRes = await fetch(`${base}/assistant-workspace/repair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(repairRes.status, 200)
    const repairData = await repairRes.json()
    assert.equal(repairData.ok, true)
    assert.equal(existsSync(analysisMeta), false, 'repair 端点应同时修复分析隔离目录的 detached 元数据')
    assert.equal(repairData.repaired.some((r) => r.dir === analysisDir), true)
    const backup = repairData.repaired.find((r) => r.dir === analysisDir)?.backupPath
    assert.ok(backup && existsSync(backup), '应生成可追溯的无损 .bak 备份')
    assert.equal(readFileSync(backup, 'utf8'), detachedJson)
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    store.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})
