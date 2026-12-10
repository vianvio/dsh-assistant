import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mountWorkbench } from '../src/workbench-host.js'

// Match the DSH WebServer contract, including the slash it adds after prefix keys.
test('宿主装配：真实 HTTP 通过前缀路由提供工作台资源，缺核心服务不妨碍加载与卸载', async (t) => {
  const routes = new Map()
  const scopeDisposers = []
  const logger = { info() {}, debug() {}, warn() {}, error() {} }
  const webServer = { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } }
  const ctx = {
    inject(deps, callback) {
      if (deps.length === 1 && deps[0] === 'webServer') {
        const scope = { get: (name) => name === 'webServer' ? webServer : undefined,
          effect: (create) => { scopeDisposers.push(create()) } }
        return callback(scope)
      }
      return () => {}
    },
  }
  const handle = mountWorkbench(ctx, logger, { filePath: '/unused/workbench.sqlite' })
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = [...routes.values()].filter((entry) => entry.kind === 'prefix'
      ? path === entry.path || path.startsWith(entry.path + '/') : path === entry.path)
      .sort((a,b) => b.path.length - a.path.length)[0]
    if (!route) { res.writeHead(404); res.end(); return }
    await route.handler(req, res)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => { await handle.stop(); for (const dispose of scopeDisposers) dispose(); await new Promise((done) => server.close(done)) })
  const base = 'http://127.0.0.1:' + server.address().port
  for (const [file, mime] of [['workbench-view.js','javascript'],['workbench-references.js','javascript'],['workbench.css','css']]) {
    const response = await fetch(base + '/plugins/dsh-assistant/workbench-assets/' + file)
    assert.equal(response.status, 200, file)
    assert.match(response.headers.get('content-type'), new RegExp(mime))
    assert.ok((await response.text()).length > 100)
  }
  const waiting = await fetch(base + '/plugins/dsh-assistant/workbench/state')
  assert.equal(waiting.status, 503)
  assert.equal((await waiting.json()).error.code, 'NOT_READY')
  await handle.stop()
  assert.equal(routes.size, 0)
})
