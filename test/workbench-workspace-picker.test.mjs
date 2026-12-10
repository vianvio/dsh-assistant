import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createWorkspacePickerAdapter,
  normalizeWorkspacePath,
  registeredDirectoryFlow,
  registeredWorkspacePicker,
  workspacePathLabel,
} from '../src/workbench-workspace-picker.js'

test('workspace picker: locates native WorkspacePicker and directoryFlow without invoking conversation inject', () => {
  function NativeWorkspacePicker() {}
  function NativeFlow() {}
  let pickerInjectCalls = 0
  const slots = {
    entries(name) {
      if (name === 'conversation.hero.workspace') {
        return [{
          locale: 'workspace',
          component: NativeWorkspacePicker,
          inject() { pickerInjectCalls += 1; throw new Error('must not touch conversation') },
        }]
      }
      if (name === 'conversation.hero.workspace.directoryFlow') {
        return [{ component: NativeFlow, inject: () => ({ pick: async () => '/tmp/demo' }) }]
      }
      return []
    },
  }
  assert.equal(registeredWorkspacePicker(slots), NativeWorkspacePicker)
  assert.equal(pickerInjectCalls, 0)
  assert.equal(registeredDirectoryFlow(slots)?.component, NativeFlow)
})

test('workspace picker adapter: resolves existing DSH workspace, registers new assistant dir, and skips sidebar registration for excluded dirs', async () => {
  const items = [
    { workspaceId: 'ws:1', title: 'my-app', path: '/Users/example/projects/my-app/', sessionIds: [] },
  ]
  const createdCalls = []
  const listeners = new Set()
  const workspaces = {
    list: {
      getSnapshot: () => ({ phase: 'ready', items }),
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    },
    async create({ path }) {
      createdCalls.push(path)
      const ws = { workspaceId: `ws:${items.length + 1}`, title: workspacePathLabel(path), path, sessionIds: [] }
      items.push(ws)
      return ws
    },
  }
  const slots = {
    entries: (name) => (name === 'conversation.hero.workspace.directoryFlow' ? [{ component() {} }] : []),
    subscribe: () => () => {},
  }

  assert.equal(normalizeWorkspacePath('/Users/example/foo///'), '/Users/example/foo')
  assert.equal(workspacePathLabel('/Users/example/foo/'), 'foo')

  // 1) registerWorkspace=true（小助理专属目录）：命中已有工作区直接复用，新目录自动注册
  const assistantAdapter = createWorkspacePickerAdapter({ getWorkspaces: () => workspaces, slots, registerWorkspace: true })
  assert.equal(assistantAdapter.hasDirectoryFlow(), true)
  assert.equal(assistantAdapter.resolvePickedPath('ws:1').path, '/Users/example/projects/my-app')

  const reused = await assistantAdapter.adoptDirectory({ path: '/Users/example/projects/my-app/' })
  assert.equal(reused.workspaceId, 'ws:1')
  assert.equal(createdCalls.length, 0)

  const added = await assistantAdapter.adoptDirectory({ path: '/Users/example/assistant-dir' })
  assert.equal(createdCalls.length, 1)
  assert.equal(createdCalls[0], '/Users/example/assistant-dir')
  assert.equal(assistantAdapter.resolvePickedPath(added.workspaceId).path, '/Users/example/assistant-dir')

  // 2) registerWorkspace=false（额外排除目录）：直接返回路径，不污染 DSH 侧边栏工作区
  const excludeAdapter = createWorkspacePickerAdapter({ getWorkspaces: () => workspaces, slots, registerWorkspace: false })
  const picked = await excludeAdapter.adoptDirectory({ path: '/Users/example/scratch-exclude' })
  assert.equal(createdCalls.length, 1, '排除目录选择不应新增侧边栏工作区')
  assert.equal(excludeAdapter.resolvePickedPath(picked.workspaceId).path, '/Users/example/scratch-exclude')
})

test('workspace picker adapter: falls back cleanly to direct path if workspaces.create fails', async () => {
  const warnings = []
  const workspaces = {
    list: { getSnapshot: () => ({ phase: 'ready', items: [] }), subscribe: () => () => {} },
    async create() { throw new Error('permission denied') },
  }
  const adapter = createWorkspacePickerAdapter({
    getWorkspaces: () => workspaces,
    slots: { entries: () => [], subscribe: () => () => {} },
    registerWorkspace: true,
    logger: { warn: (m) => warnings.push(m) },
  })
  const res = await adapter.adoptDirectory({ path: '/Users/example/custom-dir' })
  assert.equal(adapter.resolvePickedPath(res.workspaceId).path, '/Users/example/custom-dir')
  assert.equal(warnings.length, 1)
})
