import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HIDDEN_ASSISTANT_DIR_NAME,
  basenameForDisplay,
  ensureHiddenAssistantDir,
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
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
