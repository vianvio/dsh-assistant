import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelPickerDirectory, createWorkbenchModelPicker, registeredModelSelect } from '../src/workbench-model-picker.js'

const catalog = {
  default: { provider: 'conversation-provider', model: 'chat-model', reasoningEffort: 'high' },
  routableProviders: ['analysis-provider'],
  groups: [{ id: 'analysis-provider', name: 'Analysis', models: [
    { id: 'worker-model', name: 'Worker', reasoning: { efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }], defaultEffort: 'off' } },
    { id: 'no-effort', name: 'Simple' },
  ] }], failures: [],
}
const logger = { warn() {} }

test('原生组件复用不调用会话 inject 或 selectModel', () => {
  function ModelSelect() {}
  let injected = 0
  const entry = { locale: 'model', children: { 'conversation.input.model.label': {} }, component: ModelSelect, inject() { injected++; throw new Error('must not resume a conversation') } }
  const selected = registeredModelSelect({ entries: () => [{ component() {}, locale: 'other' }, entry] })
  assert.equal(selected, ModelSelect)
  assert.equal(injected, 0)
  assert.equal(registeredModelSelect({ entries: () => [] }), undefined)
})

test('工作台模型目录忽略对话默认值，选择只更新本地草稿', async () => {
  const changes = []
  const currentChat = structuredClone(catalog.default)
  const picker = createModelPickerDirectory({ value: {}, loadCatalog: async () => ({ modelCatalog: catalog }), onChange: (value) => changes.push(value), logger })
  await picker.load()
  assert.equal(picker.directory.getSnapshot().current, null)
  const selected = await picker.select({ provider: 'analysis-provider', model: 'worker-model', reasoningEffort: 'high' })
  assert.equal(selected.ok, true)
  assert.deepEqual(changes, [{ provider: 'analysis-provider', model: 'worker-model', reasoningEffort: 'high' }])
  assert.deepEqual(picker.directory.getSnapshot().current, changes[0])
  assert.deepEqual(catalog.default, currentChat)
  picker.dispose()
})

test('思考强度只允许目录声明值，切换无强度模型可清除旧值', async () => {
  const changes = []
  const picker = createModelPickerDirectory({ value: { provider: 'analysis-provider', model: 'worker-model', reasoningEffort: 'high' }, loadCatalog: async () => catalog, onChange: (v) => changes.push(v), logger })
  await picker.load()
  const invalid = await picker.select({ provider: 'analysis-provider', model: 'worker-model', reasoningEffort: 'invented' })
  assert.equal(invalid.ok, false)
  assert.equal(changes.length, 0)
  assert.equal(picker.directory.getSnapshot().current.reasoningEffort, 'high')
  assert.equal((await picker.select({ provider: 'analysis-provider', model: 'no-effort' })).ok, true)
  assert.equal(changes[0].reasoningEffort, '')
  assert.equal(picker.directory.getSnapshot().current.reasoningEffort, undefined)
  picker.dispose()
})

test('目录失败可重试且取消后不接收迟到响应', async () => {
  let calls = 0, complete
  const picker = createModelPickerDirectory({ value: {}, loadCatalog: async () => { calls++; if (calls === 1) throw new Error('offline'); return new Promise(resolve => { complete = resolve }) }, logger })
  await picker.load()
  assert.equal(picker.directory.getSnapshot().status, 'error')
  assert.equal(picker.directory.getSnapshot().error, 'offline')
  const loading = picker.load()
  await Promise.resolve()
  picker.dispose()
  complete(catalog)
  await loading
  assert.equal(picker.directory.getSnapshot().groups.length, 0)
  assert.equal(await picker.select({ provider: 'analysis-provider', model: 'worker-model' }), undefined)
})

test('外部草稿更新不采用对话目录的默认模型', async () => {
  const picker = createModelPickerDirectory({ value: {}, loadCatalog: async () => catalog, logger })
  await picker.load()
  picker.update({ provider: 'analysis-provider', model: 'worker-model', reasoningEffort: '' })
  assert.deepEqual(picker.directory.getSnapshot().current, { provider: 'analysis-provider', model: 'worker-model' })
  picker.update({})
  assert.equal(picker.directory.getSnapshot().current, null)
  picker.dispose()
})

test('DSH 0.3.0 兼容：mountModelSelector 透传 useMobile / useDocumentPortal 并优先使用宿主 mountPortal', async () => {
  let capturedProps = null
  let mountedViaPortal = false
  let unmountedViaPortal = false
  function FakeModelSelect(props) { return props }
  const fakeNode = () => ({
    dataset: {},
    style: { cssText: '' },
    children: [],
    append(child) { this.children.push(child) },
    remove() { this.removed = true },
    querySelector() { return null },
    getAttribute() { return null },
    setAttribute() {},
    removeAttribute() {},
    getRootNode() { return null },
  })
  const body = fakeNode()
  const container = fakeNode()
  container.ownerDocument = { body, createElement: () => fakeNode() }
  const HostPortal = ({ children }) => children
  const hostUseMobile = () => true
  const hostUseDocumentPortal = () => HostPortal
  const mountModelSelector = createWorkbenchModelPicker({
    React: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props, children }),
    },
    createRoot: () => { throw new Error('提供 mountPortal 时不应再建独立 createRoot') },
    mountPortal: () => {
      mountedViaPortal = true
      return {
        render(el) { capturedProps = el.props },
        unmount() { unmountedViaPortal = true },
      }
    },
    slots: {
      entries: () => [{ locale: 'model', children: { 'conversation.input.model.label': {} }, component: FakeModelSelect }],
      subscribe: () => () => {},
    },
    locale: { bind: () => (k) => k, resolveText: (v) => String(v ?? '') },
    useMobile: hostUseMobile,
    useDocumentPortal: hostUseDocumentPortal,
    loadCatalog: async () => catalog,
    logger,
  })
  const handle = mountModelSelector(container, { value: {} })
  assert.equal(mountedViaPortal, true)
  assert.equal(capturedProps?.useMobile, hostUseMobile, '应透传宿主 useMobile')
  assert.equal(capturedProps?.useDocumentPortal, hostUseDocumentPortal, '应透传宿主 useDocumentPortal')
  assert.equal(capturedProps?.useMobile(), true)
  assert.equal(capturedProps?.useDocumentPortal(), HostPortal)
  handle.dispose()
  assert.equal(unmountedViaPortal, true)
})

test('core.models() 在 modelController 缺失或抛错时降级从 llm 构建完整目录并隔离失败提供方', async () => {
  const { createMemoryStore } = await import('../src/workbench-memory-store.js')
  const { createWorkbenchCore } = await import('../src/workbench-core.js')
  const store = createMemoryStore({ filePath: ':memory:' })
  const warnings = []
  const core = createWorkbenchCore({
    store,
    cloudSync: false,
    rsi: false,
    orchestrator: false,
    dailyTodo: false,
    logger: { debug() {}, info() {}, warn: (m) => warnings.push(String(m)), error() {} },
    ctx: {
      llm: {
        listProviders: () => [
          { id: 'sciverse-platform', name: '星河启智平台模型' },
          { id: 'broken-provider', name: '故障提供方' },
        ],
        listModels: async (pid) => {
          if (pid === 'broken-provider') throw new Error('token expired')
          return [
            { id: 'sv-fast', name: 'SciVerse Fast' },
            { id: 'sv-think', name: 'SciVerse Think' },
          ]
        },
        resolveModelInfo: async (_pid, mid) => (
          mid === 'sv-think'
            ? { reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' } }
            : {}
        ),
      },
      modelController: {
        catalog: async () => { throw new Error('modelController not ready') },
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'sciverse-platform', model: 'sv-think', reasoningEffort: 'high' }),
      },
    },
  })
  try {
    const res = await core.models()
    assert.equal(res.providers.length, 2)
    assert.equal(res.modelCatalog.groups.length, 1)
    assert.equal(res.modelCatalog.groups[0].id, 'sciverse-platform')
    assert.deepEqual(res.modelCatalog.groups[0].models.map((m) => m.id), ['sv-fast', 'sv-think'])
    assert.equal(res.modelCatalog.groups[0].models[1].reasoning?.defaultEffort, 'high')
    assert.equal(res.modelCatalog.failures.length, 1)
    assert.equal(res.modelCatalog.failures[0].id, 'broken-provider')
    assert.deepEqual(res.defaultModel, { provider: 'sciverse-platform', model: 'sv-think', reasoningEffort: 'high' })
    assert.ok(warnings.some((w) => w.includes('modelController.catalog()')), '应记录降级告警日志')
  } finally {
    await core.stop()
    store.close()
  }
})

