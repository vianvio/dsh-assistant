import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createWorkbenchCore } from '../src/workbench-core.js'
import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchHandler, WORKBENCH_ASSETS } from '../src/workbench-endpoint.js'
import { chromePath, launchBrowser } from './workbench-browser.mjs'

const browserOptions = { skip: !existsSync(chromePath()) && 'Chrome binary unavailable', timeout: 30_000 }

// 已启动的宿主按启动时的清单提供磁盘上的最新文件。这里固定改版前的清单。
const previousAssets = new Set([
  'workbench-view.js', 'workbench.css', 'workbench-references.js', 'workbench-workspace-view.js',
  'workbench-graph-view.js', 'vendor/workbench-graph-libs.mjs',
  'workbench-model-picker.js', 'workbench-workspace-picker.js',
])

async function openWorkbench(t, { settings, runningHost = false, onStylesheet, ...options } = {}) {
  const store = createMemoryStore({ filePath: ':memory:' })
  store.updateSettings({ onboardingCompleted: true, sessionEnabled: true, workspacePaths: ['/Demo'], ...settings })
  const core = createWorkbenchCore({
    store, cloudSync: false, rsi: false, orchestrator: false, dailyTodo: false, ...options,
  })
  const preferences = []
  const connection = { offline: false }
  const pending = new Set()
  const handler = createWorkbenchHandler(() => core)
  const server = createServer((req, res) => {
    if (runningHost && req.url.startsWith(WORKBENCH_ASSETS)) {
      const asset = req.url.slice(WORKBENCH_ASSETS.length).split('?')[0]
      if (!previousAssets.has(asset)) {
        t.diagnostic(`已启动的宿主不提供 ${asset}`)
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: '资源不存在' } }))
      }
    }
    if (onStylesheet && req.url.split('?')[0] === WORKBENCH_ASSETS + 'workbench.css') {
      return onStylesheet(res, () => handler(req, res))
    }
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(`<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0}#app{height:100vh}</style><div id="app"></div>
        <script type="module">
          import { mountWorkbench } from '/plugins/dsh-assistant/workbench-assets/workbench-view.js'
          window.mount = () => {
            window.disposeWorkbench = mountWorkbench(document.querySelector('#app'))
            window.root = document.querySelector('#app > div').shadowRoot
          }
          window.find = selector => root.querySelector(selector)
          window.field = id => find('[data-focus-key="set-novamem-' + id + '"]')
          window.edit = (id, value) => {
            const input = field(id)
            input.value = value
            input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
          }
          window.__ready = true
        </script>`)
    }
    if (connection.offline && req.url.endsWith('/state')) {
      res.writeHead(503, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: '暂时离线' } }))
    }
    const response = handler(req, res)
    pending.add(response)
    response.finally(() => pending.delete(response))
  })
  const update = core.updateSettings
  core.updateSettings = (patch) => { preferences.push(patch); return update(patch) }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  let browser
  t.after(async () => {
    await browser?.evaluate('window.disposeWorkbench?.()').catch(() => {})
    browser?.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await Promise.all(pending)
    await core.stop()
    store.close()
  })
  browser = await launchBrowser()
  const { evaluate, setViewport } = browser
  async function until(expression) {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression)) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.fail(`等待超时 ${expression}\n${await evaluate("find('.wb-main').innerText")}`)
  }
  await setViewport(1120, 820)
  await browser.navigate('http://127.0.0.1:' + server.address().port)
  await evaluate('mount()')
  await until("find('.wb-main .wb-container') && !find('.wb-main').textContent.includes('连接中')")
  if (!onStylesheet) await until("find('.wb-root').checkVisibility() && getComputedStyle(find('.wb-root')).display === 'flex'")
  return { evaluate, until, setViewport, store, preferences, connection, exceptions: browser.exceptions }
}

test('小助理首屏等待样式，快速切回和再次打开都不会显示无样式内容', browserOptions, async (t) => {
  const styles = Promise.withResolvers()
  let requests = 0
  const { evaluate, until, exceptions } = await openWorkbench(t, {
    runningHost: true,
    onStylesheet(_res, serve) {
      requests++
      return styles.promise.then(serve)
    },
  })
  const frame = `new Promise(resolve => requestAnimationFrame(() => resolve({
    visible: find('.wb-header').checkVisibility({ visibilityProperty: true }),
    layout: getComputedStyle(find('.wb-topbar')).display,
  })))`
  const pending = await evaluate(frame)
  assert.equal(pending.visible, false, JSON.stringify(pending))
  assert.equal(await evaluate("find('[role=status]').checkVisibility()"), true)
  await evaluate('disposeWorkbench(); mount()')
  assert.equal((await evaluate(frame)).visible, false)
  styles.resolve()
  await until("find('[data-wb-today-head]')?.checkVisibility()")
  assert.deepEqual(await evaluate(frame), { visible: true, layout: 'flex' })
  await evaluate('disposeWorkbench(); mount()')
  assert.deepEqual(await evaluate(frame), { visible: true, layout: 'flex' })
  assert.equal(requests, 1)
  assert.deepEqual(exceptions, [])
})

test('小助理样式请求失败时可以原地重试，恢复前不显示错位的控件', browserOptions, async (t) => {
  let requests = 0
  const { evaluate, until, exceptions } = await openWorkbench(t, {
    onStylesheet(res, serve) {
      if (++requests > 1) return serve()
      res.writeHead(503)
      res.end()
    },
  })
  await until("find('[role=alert] button')?.checkVisibility()")
  assert.equal(await evaluate("find('.wb-header').checkVisibility({ visibilityProperty: true })"), false)
  await evaluate("find('[role=alert] button').click()")
  await until("find('[data-wb-today-head]')?.checkVisibility()")
  assert.equal(await evaluate("getComputedStyle(find('.wb-topbar')).display"), 'flex')
  assert.equal(requests, 2)
  assert.deepEqual(exceptions, [])
})

test('宿主未重启且仍使用改版前的资源清单时，小助理首页和两个设置页都能打开', browserOptions, async (t) => {
  const { evaluate, exceptions } = await openWorkbench(t, { runningHost: true })
  await evaluate(`find('[aria-label="来源与同步"]').click()`)
  assert.ok(await evaluate(`!!find('[data-source-sync="all"]')`))
  await evaluate(`find('[data-wb-open-page="memory-settings"]').click()`)
  assert.ok(await evaluate(`!!find('[data-memory-mode="builtin"]')`))
  assert.deepEqual(exceptions, [])
})

test('记忆设置经独立入口编辑，跨区保留草稿，模型失败可单独重试，配对与放弃修改互不影响', browserOptions, async (t) => {
  const config = {
    enabled: true,
    models: { route: 'auto', mcp: { enabled: true, serviceId: 'demo', l2Model: 'before' }, openai: { l2ApiKey: '***' } },
  }
  const patches = []
  const novaMemory = {
    ingestBatch() {}, queryL3() {},
    getConfig: () => config,
    getHealth: () => ({ namespaceCount: 3, rolling: { round_index: 12 }, models: { l2Routes: ['dsh_host_llm'] } }),
    updateConfig(patch) {
      patches.push(patch)
      if (patches.length === 1) throw new Error('测试模型暂不可用')
      Object.assign(config.models.mcp, patch.models.mcp)
      return config
    },
    pairMcpService: async () => ({ integrationId: 'demo-id', serviceId: 'paired' }),
  }
  const { evaluate, until, preferences, store, setViewport, exceptions } = await openWorkbench(t, { ctx: { novaMemory } })
  await evaluate(`
    find('button[aria-label="设置"]').click()
    find('[data-settings-page="memory-settings"]').click()
    find('[data-memory-mode="auto"]').click()
    field('bridge-recordings').click()
    find('[data-config-section="models"]').click()
    edit('mcp-l2', 'after')
    find('[data-config-section="status"]').click()
  `)
  assert.match(await evaluate("find('.wb-config-content').innerText"), /宿主默认模型/)
  assert.equal(await evaluate("find('[data-memory-effective]').dataset.memoryEffective"), 'builtin')
  await evaluate(`find('[data-wb-open-page="sources"]').click(); find('[data-memory-continue]').click()
    find('[data-config-section="models"]').click()`)
  assert.equal(await evaluate("field('mcp-l2').value"), 'after')
  await evaluate("find('[data-memory-save]').click()")
  await until("find('[data-memory-status]')?.innerText.includes('模型设置未保存')")
  assert.equal(await evaluate("field('mcp-l2').value"), 'after')
  assert.equal(await evaluate("find('[data-memory-effective]').dataset.memoryEffective"), 'novamemory_shadow')
  await evaluate("find('[data-memory-save]').click()")
  await until("find('[data-memory-status]')?.dataset.dirty === 'false'")
  assert.deepEqual(preferences, [{ novaMemory: { mode: 'auto', bridgeRecordings: true } }])
  assert.deepEqual(patches, Array(2).fill({ models: { mcp: { l2Model: 'after' } } }))
  assert.equal(store.settings().novaMemory.namespace, 'assistant:workbench')

  await setViewport(320, 590)
  await evaluate(`edit('mcp-pair', 'demo-code'); field('openai-enabled').click()
    edit('oai-l2-url', 'http://localhost:8000'); find('[data-memory-pair]').click()`)
  await until("field('mcp-integration')?.value === 'demo-id' && !find('.wb-config-layout').inert")
  assert.equal(await evaluate("field('mcp-pair').value"), '')
  assert.equal(await evaluate("field('oai-l2-url').value"), 'http://localhost:8000')
  assert.equal(await evaluate("find('.wb-main').scrollWidth"), 320)
  assert.equal(await evaluate("find('[data-memory-save]').getBoundingClientRect().bottom <= innerHeight"), true)
  await evaluate(`find('[data-wb-open-page="sources"]').click(); find('[data-memory-discard]').click()
    find('[data-wb-open-page="memory-settings"]').click(); find('[data-config-section="models"]').click()`)
  assert.equal(await evaluate("field('openai-enabled').checked"), false)
  assert.equal(await evaluate("field('mcp-integration').value"), 'demo-id')
  assert.equal(patches.length, 3)
  assert.deepEqual(exceptions, [])
})

test('来源页分开报告会话与录音的部分失败，缺失插件时记忆设置仍可用', browserOptions, async (t) => {
  const requests = []
  const capture = {
    sync(source) {
      requests.push(source)
      const sessions = { ok: true, read: 4, failed: 1 }
      const recordings = { ok: true, archived: 3, queuedForAsr: 2, providers: {
        'a1-ble': { ok: true, archived: 3 }, 'dingtalk-dws': { ok: false, error: { message: '请重新授权' } },
      } }
      return source === 'all' ? { sessions, recordings } : { sessions }
    },
    captureRecordings() { requests.push('recordings'); return { ok: true, skipped: 'disabled' } },
  }
  const { evaluate, until, preferences, exceptions } = await openWorkbench(t, { capture })
  await evaluate(`find('[aria-label="来源与同步"]').click(); find('[data-source-sync="all"]').click()`)
  await until("find('[data-sync-result]')")
  const summary = await evaluate("find('[data-sync-result]').innerText")
  assert.match(summary, /读取 4 条会话.*1 条读取失败/)
  assert.match(summary, /归档 3 条录音.*2 条待转写/)
  assert.match(summary, /钉钉云端同步失败.*请重新授权/)
  await evaluate(`find('[data-source-sync="sessions"]').click()`)
  await until("find('[data-sync-result]')?.innerText.includes('读取 4 条会话')")
  assert.doesNotMatch(await evaluate("find('[data-sync-result]').innerText"), /录音/)
  await evaluate(`find('[data-source-link="recordings"]').click(); find('[data-source-sync="recordings"]').click()`)
  await until("find('[data-sync-result]')?.innerText.includes('录音未开启')")
  assert.deepEqual(requests, ['all', 'sessions', 'recordings'])
  await evaluate(`find('[aria-label="关闭同步结果"]').click(); find('[data-wb-open-page="memory-settings"]').click()`)
  assert.match(await evaluate("find('.wb-memory-note').innerText"), /未检测到/)
  assert.equal(await evaluate("field('bridge-recordings').disabled"), true)
  await evaluate(`find('[data-memory-mode="novamemory_primary"]').click(); find('[data-memory-save]').click()`)
  await until("find('[data-memory-status]')?.dataset.dirty === 'false'")
  assert.deepEqual(preferences, [{ novaMemory: { mode: 'novamemory_primary' } }])
  assert.equal(await evaluate("find('[data-memory-effective]').dataset.memoryEffective"), 'builtin')
  assert.deepEqual(exceptions, [])
})

test('内置模式兼容历史收录偏好，插件暂停及保存后刷新失败时仍能恢复最新状态', browserOptions, async (t) => {
  const config = { enabled: false }
  const { evaluate, until, preferences, connection, exceptions } = await openWorkbench(t, {
    settings: { novaMemory: { mode: 'builtin', bridgeRecordings: true } },
    ctx: { novaMemory: { ingestBatch() {}, queryL3() {}, getConfig: () => config, getHealth: () => ({}) } },
  })
  await evaluate(`find('[aria-label="记忆图谱"]').click(); find('[data-wb-open-page="memory-settings"]').click()`)
  assert.equal(await evaluate("find('[data-memory-save]').disabled"), true)
  assert.match(await evaluate("find('.wb-memory-note').innerText"), /已暂停/)
  await evaluate(`find('[data-wb-open-page="sources"]').click(); find('[data-wb-open-page="memory-settings"]').click()`)
  connection.offline = true
  await evaluate(`find('[data-memory-mode="novamemory_primary"]').click(); find('[data-memory-save]').click()`)
  await until("find('[data-memory-effective]')?.innerText.includes('上次确认') && !find('.wb-config-layout').inert")
  assert.equal(await evaluate(`find('[data-memory-mode="novamemory_primary"]').checked`), true)
  assert.equal(await evaluate("find('[data-memory-save]').disabled"), true)
  assert.deepEqual(preferences, [{ novaMemory: { mode: 'novamemory_primary' } }])
  config.enabled = true
  connection.offline = false
  await evaluate(`find('[data-config-section="status"]').click(); find('[data-memory-refresh]').click()`)
  await until("find('[data-memory-effective]')?.dataset.memoryEffective === 'novamemory_primary'")
  await evaluate(`find('[data-config-section="mode"]').click(); find('[data-memory-mode="builtin"]').click()
    find('[data-memory-save]').click()`)
  await until("find('[data-memory-effective]')?.dataset.memoryEffective === 'builtin' && !find('.wb-config-layout').inert")
  assert.deepEqual(preferences[1], { novaMemory: { mode: 'builtin', bridgeRecordings: false } })
  assert.deepEqual(exceptions, [])
})

test('设置弹窗分析模型页：内置原生分组下拉可直接选模型并清理不支持的思考强度后保存', browserOptions, async (t) => {
  const { evaluate, until, store, exceptions } = await openWorkbench(t, {
    settings: { provider: '', model: '', reasoningEffort: 'max' },
    ctx: {
      llm: {
        listProviders: () => [{ id: 'sciverse-platform', name: '星河启智平台模型' }],
        listModels: async () => [
          { id: 'sv-fast', name: 'SciVerse Fast' },
          { id: 'sv-think', name: 'SciVerse Think' },
        ],
        resolveModelInfo: async (_pid, mid) => (
          mid === 'sv-think'
            ? { reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' } }
            : {}
        ),
      },
    },
  })
  await evaluate(`find('[aria-label="打开设置"], [title="设置"], [data-wb-open-settings]')?.click() || [...root.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.includes('设置') || b.title?.includes('设置'))?.click()`)
  await until("!!find('[data-settings-tab=\"model\"]')")
  await evaluate(`find('[data-settings-tab="model"]').click()`)
  await until("find('[data-focus-key=\"set-model-select\"]')?.options?.length >= 3")
  // 选中无 reasoningEfforts 的模型：应自动清空残留的 max 并激活保存按钮
  await evaluate(`(() => {
    const sel = find('[data-focus-key="set-model-select"]')
    sel.value = 'sciverse-platform\\u0000sv-fast'
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  assert.equal(await evaluate("find('[data-settings-save]').disabled"), false)
  await evaluate(`find('[data-settings-save]').click()`)
  await until("!find('.wb-dialog.is-settings')")
  assert.equal(store.settings().provider, 'sciverse-platform')
  assert.equal(store.settings().model, 'sv-fast')
  assert.equal(store.settings().reasoningEffort, '')
  assert.deepEqual(exceptions, [])
})

test('设置弹窗工作区页：高级配置可配置跨端等价小助理路径并持久化生效', browserOptions, async (t) => {
  const { evaluate, until, store, exceptions } = await openWorkbench(t, {
    settings: {
      assistantWorkspacePath: '',
      assistantSessionAliasPaths: [],
      assistantUnifyDefaultPaths: true,
    },
  })
  await evaluate(`find('[aria-label="打开设置"], [title="设置"], [data-wb-open-settings]')?.click() || [...root.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.includes('设置') || b.title?.includes('设置'))?.click()`)
  await until("!!find('[data-assistant-unified-advanced]')")
  await evaluate(`find('[data-assistant-unified-advanced] summary').click()`)
  await until("!!find('[data-focus-key=\"set-assistant-alias-paths\"]')")
  await evaluate(`(() => {
    const ta = find('[data-focus-key="set-assistant-alias-paths"]')
    ta.value = '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace\\nC:\\\\Users\\\\Administrator\\\\sciverse\\\\profiles\\\\desktop\\\\dsh-assistant\\\\.assistant-workspace'
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  assert.equal(await evaluate("find('[data-settings-save]').disabled"), false)
  await evaluate(`find('[data-settings-save]').click()`)
  await until("!find('.wb-dialog.is-settings')")
  assert.deepEqual(store.settings().assistantSessionAliasPaths, [
    '/Users/vian/sciverse/profiles/desktop/dsh-assistant/.assistant-workspace',
    'C:\\Users\\Administrator\\sciverse\\profiles\\desktop\\dsh-assistant\\.assistant-workspace',
  ])
  assert.equal(store.settings().assistantUnifyDefaultPaths, true)
  assert.deepEqual(exceptions, [])
})


