import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HIDDEN_ASSISTANT_DIR_NAME,
  basenameForDisplay,
  ensureHiddenAssistantDir,
  expandUserPath,
  healDetachedSciverseProjectMetadata,
  inspectSciverseProjectMetadata,
  isAbsoluteUserPath,
  isBlockedAssistantDir,
  isPathInside,
  normalizePathForCompare,
  resolveAssistantWorkspaceDir,
  resolveProfileRoot,
  resolveWorkbenchDataPath,
} from '../src/workbench-path-utils.js'

test('cross-OS hidden assistant dir resolution picks safe user-space roots', () => {
  const winDir = resolveAssistantWorkspaceDir({
    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
    DSH_PROFILE: 'work',
  }, 'win32', 'C:\\Users\\Alice')
  assert.equal(winDir, `C:\\Users\\Alice\\AppData\\Local\\dsh\\profiles\\work\\dsh-assistant\\${HIDDEN_ASSISTANT_DIR_NAME}`)
  assert.equal(winDir.includes('Roaming'), false)
  assert.equal(winDir.includes('Documents'), false)

  const macDir = resolveAssistantWorkspaceDir({ DSH_PROFILE: 'desktop' }, 'darwin', '/Users/alice')
  assert.equal(macDir, `/Users/alice/.dsh/profiles/desktop/dsh-assistant/${HIDDEN_ASSISTANT_DIR_NAME}`)

  const linuxDir = resolveAssistantWorkspaceDir({ XDG_DATA_HOME: '/home/alice/.data', DSH_PROFILE: 'main' }, 'linux', '/home/alice')
  assert.equal(linuxDir, `/home/alice/.data/dsh/profiles/main/dsh-assistant/${HIDDEN_ASSISTANT_DIR_NAME}`)

  const explicit = resolveProfileRoot({ DSH_PROFILE_DIR: '/custom/profile' }, 'darwin', '/Users/alice')
  assert.equal(explicit, '/custom/profile')
  assert.equal(resolveWorkbenchDataPath({ DSH_PROFILE_DIR: '/custom/profile' }, 'darwin'), '/custom/profile/dsh-assistant/workbench.sqlite')
})

test('cross-OS path comparison handles Windows drive case, mixed slashes, and prefix boundaries', () => {
  assert.equal(
    normalizePathForCompare('C:\\Users\\Alice\\Repo\\', { platform: 'win32' }),
    'c:/users/alice/repo',
  )
  assert.equal(
    isPathInside('c:/users/alice/repo/sub/file', 'C:\\Users\\Alice\\Repo', { platform: 'win32' }),
    true,
  )
  assert.equal(
    isPathInside('C:\\Users\\Alice\\Repo2', 'C:\\Users\\Alice\\Repo', { platform: 'win32' }),
    false,
    '不得把同名目录前缀误判为子目录',
  )
  assert.equal(isPathInside('/work/app/sub', '/work/app/', { platform: 'darwin' }), true)
  assert.equal(isPathInside('/work/app2', '/work/app', { platform: 'darwin' }), false)
  assert.equal(basenameForDisplay('C:\\Users\\Alice\\Proj\\'), 'Proj')
  assert.equal(basenameForDisplay('/Users/alice/Proj/'), 'Proj')
})

test('ensureHiddenAssistantDir creates hidden dir and runs write-probe cleanly', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-hidden-probe-'))
  try {
    const target = join(tmp, HIDDEN_ASSISTANT_DIR_NAME)
    const health = ensureHiddenAssistantDir(target, { runAttrib: false })
    assert.equal(health.ok, true)
    assert.equal(health.writable, true)
    assert.equal(existsSync(target), true)
    assert.equal(health.sciverse?.state, 'clean')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('expandUserPath, isAbsoluteUserPath and isBlockedAssistantDir validate custom paths safely', () => {
  assert.equal(expandUserPath('~/my-assistant/', { platform: 'darwin', homeDir: '/Users/alice' }), '/Users/alice/my-assistant')
  assert.equal(expandUserPath('~', { platform: 'darwin', homeDir: '/Users/alice' }), '/Users/alice')
  assert.equal(expandUserPath('C:\\Users\\Alice\\Assistant\\', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }), 'C:\\Users\\Alice\\Assistant')

  assert.equal(isAbsoluteUserPath('/Users/alice/assistant', 'darwin'), true)
  assert.equal(isAbsoluteUserPath('relative/assistant', 'darwin'), false)
  assert.equal(isAbsoluteUserPath('/bad\u0000path', 'darwin'), false)
  assert.equal(isAbsoluteUserPath('C:\\Users\\Alice\\assistant', 'win32'), true)
  assert.equal(isAbsoluteUserPath('assistant\\sub', 'win32'), false)

  assert.equal(isBlockedAssistantDir('/', { platform: 'darwin', homeDir: '/Users/alice' }), true)
  assert.equal(isBlockedAssistantDir('/etc', { platform: 'darwin', homeDir: '/Users/alice' }), true)
  assert.equal(isBlockedAssistantDir('/Users/alice/.ssh/assistant', { platform: 'darwin', homeDir: '/Users/alice' }), true)
  assert.equal(isBlockedAssistantDir('/Users/alice/.sciverse/logs', { platform: 'darwin', homeDir: '/Users/alice' }), true)
  assert.equal(isBlockedAssistantDir('/Users/alice/my-assistant', { platform: 'darwin', homeDir: '/Users/alice' }), false)
  assert.equal(isBlockedAssistantDir('C:\\Windows', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }), true)
  assert.equal(isBlockedAssistantDir('C:\\Users\\Alice\\my-assistant', { platform: 'win32', homeDir: 'C:\\Users\\Alice' }), false)
})

test('SciVerse detached project.json: auto-heals internal hidden dirs, warns without modifying custom dirs until explicit heal', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-sciverse-meta-'))
  const silent = { info() {}, warn() {}, debug() {} }
  try {
    // 1) 内部隐藏目录：遇到 detached: true 时自动无损备份自愈
    const internalDir = join(tmp, HIDDEN_ASSISTANT_DIR_NAME)
    mkdirSync(join(internalDir, '.agent'), { recursive: true })
    const detachedPayload = JSON.stringify({
      version: 1,
      type: 'LOCAL',
      name: HIDDEN_ASSISTANT_DIR_NAME,
      localId: 'old-local-id',
      cloud: { projectId: 'proj-old-1', machineId: '72' },
      detached: true,
    })
    const internalMeta = join(internalDir, '.agent', 'project.json')
    writeFileSync(internalMeta, detachedPayload, 'utf8')
    assert.equal(inspectSciverseProjectMetadata(internalDir).state, 'detached')

    const internalHealth = ensureHiddenAssistantDir(internalDir, { logger: silent, runAttrib: false, isCustom: false })
    assert.equal(internalHealth.ok, true)
    assert.equal(internalHealth.sciverse.state, 'clean')
    assert.equal(existsSync(internalMeta), false, '失效 detached project.json 应已移走')
    assert.ok(internalHealth.sciverseHealed?.backupPath)
    assert.equal(existsSync(internalHealth.sciverseHealed.backupPath), true, '应保留无损 .bak 备份')
    assert.equal(readFileSync(internalHealth.sciverseHealed.backupPath, 'utf8'), detachedPayload)

    // 2) 正常绑定的自定义目录（detached !== true）：原封不动放行
    const validCustom = join(tmp, 'valid-sciverse-proj')
    mkdirSync(join(validCustom, '.agent'), { recursive: true })
    const validMeta = join(validCustom, '.agent', 'project.json')
    writeFileSync(validMeta, JSON.stringify({ version: 1, type: 'LOCAL', name: 'valid-sciverse-proj', localId: 'loc-ok' }), 'utf8')
    const validHealth = ensureHiddenAssistantDir(validCustom, { logger: silent, runAttrib: false, isCustom: true })
    assert.equal(validHealth.ok, true)
    assert.equal(validHealth.hiddenApplied, false)
    assert.equal(validHealth.sciverse.state, 'local')
    assert.equal(existsSync(validMeta), true)

    // 3) 已解绑的自定义目录：默认不擅自修改用户文件，返回 SCIVERSE_PROJECT_DETACHED；显式修复后再无损备份恢复
    const detachedCustom = join(tmp, 'detached-custom-proj')
    mkdirSync(join(detachedCustom, '.agent'), { recursive: true })
    const customMeta = join(detachedCustom, '.agent', 'project.json')
    writeFileSync(customMeta, detachedPayload, 'utf8')
    const warnHealth = ensureHiddenAssistantDir(detachedCustom, { logger: silent, runAttrib: false, isCustom: true })
    assert.equal(warnHealth.ok, false)
    assert.equal(warnHealth.writable, true)
    assert.equal(warnHealth.code, 'SCIVERSE_PROJECT_DETACHED')
    assert.equal(existsSync(customMeta), true, '未经显式确认不得改动用户自定义目录的 project.json')

    const healRes = healDetachedSciverseProjectMetadata(detachedCustom, { logger: silent, now: () => Date.UTC(2026, 11, 25, 7, 30, 0) })
    assert.equal(healRes.healed, true)
    assert.equal(existsSync(customMeta), false)
    assert.equal(existsSync(healRes.backupPath), true)
    assert.equal(ensureHiddenAssistantDir(detachedCustom, { logger: silent, runAttrib: false, isCustom: true }).ok, true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
