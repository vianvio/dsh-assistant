import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createWorkspacePickerAdapter,
  createWorkbenchWorkspacePicker,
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

test('DSH 0.3.0 兼容：mountWorkspacePicker 使用 mountPortal 并向 DirectoryFlowOutlet 透传 renderFactorySlot', () => {
  let renderedBridge = null
  let mountedViaPortal = false
  let unmountedViaPortal = false
  let factoryCall = null
  function FakeWorkspacePicker(props) { return props }
  function FakeDirectoryFlowOutlet(props) {
    return props.renderFactorySlot('directory.browser', { open: props.open, busy: props.busy }, { fallback: null })
  }
  const fakeNode = () => ({
    dataset: {},
    style: { cssText: '' },
    children: [],
    append(child) { this.children.push(child) },
    remove() { this.removed = true },
    getAttribute() { return null },
    setAttribute() {},
    removeAttribute() {},
    getRootNode() { return null },
  })
  const container = fakeNode()
  container.ownerDocument = { body: fakeNode(), createElement: () => fakeNode() }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useSyncExternalStore: (_sub, getSnap) => getSnap(),
  }
  const mountWorkspacePicker = createWorkbenchWorkspacePicker({
    React,
    createRoot: () => { throw new Error('提供 mountPortal 时不应再建独立 createRoot') },
    mountPortal: () => {
      mountedViaPortal = true
      return {
        render(el) { renderedBridge = el },
        unmount() { unmountedViaPortal = true },
      }
    },
    slots: {
      entries: (name) => {
        if (name === 'conversation.hero.workspace') return [{ locale: 'workspace', component: FakeWorkspacePicker }]
        if (name === 'conversation.hero.workspace.directoryFlow') return [{ component: FakeDirectoryFlowOutlet }]
        return []
      },
      subscribe: () => () => {},
    },
    locale: { bind: () => (k) => k },
    getWorkspaces: () => ({ list: { getSnapshot: () => ({ phase: 'ready', items: [] }), subscribe: () => () => {} } }),
    renderFactorySlot: (name, owner, opts) => {
      factoryCall = { name, owner, opts }
      return { factoryRendered: name }
    },
  })
  const handle = mountWorkspacePicker(container, { value: '' })
  assert.equal(mountedViaPortal, true)
  const tree = renderedBridge.type(renderedBridge.props)
  const pickerEl = tree.children[1]
  const flowEl = pickerEl.props.renderSlot('conversation.hero.workspace.directoryFlow', { open: true, busy: false })
  assert.equal(flowEl.type, FakeDirectoryFlowOutlet)
  assert.equal(typeof flowEl.props.renderFactorySlot, 'function', 'DirectoryFlowOutlet 必须收到 renderFactorySlot')
  const out = flowEl.type(flowEl.props)
  assert.deepEqual(factoryCall, { name: 'directory.browser', owner: { open: true, busy: false }, opts: { fallback: null } })
  assert.deepEqual(out, { factoryRendered: 'directory.browser' })
  handle.dispose()
  assert.equal(unmountedViaPortal, true)
})
