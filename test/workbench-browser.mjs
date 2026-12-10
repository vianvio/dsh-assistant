/**
 * 测试用 CDP 驱动：启动 headless Chrome，通过 Runtime.evaluate 操作真实页面。
 * 只服务 test/，不进入产品代码。
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

export function chromePath() {
  return process.env.DSH_WORKBENCH_CHROME || DEFAULT_CHROME
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function launchBrowser({ width = 1500, height = 1000 } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-workbench-chrome-'))
  const proc = spawn(chromePath(), [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    '--remote-debugging-port=0',
    'about:blank',
  ], { stdio: 'ignore' })

  let port = 0
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0])
      if (port) break
    } catch { /* 还没建好端口文件 */ }
    await sleep(100)
  }
  if (!port) {
    proc.kill('SIGKILL')
    throw new Error('Chrome 没有在 10 秒内打开 DevTools 端口')
  }

  let tab = null
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      tab = tabs.find((entry) => entry.type === 'page')
      if (tab) break
    } catch { /* 再等 */ }
    await sleep(100)
  }
  if (!tab) {
    proc.kill('SIGKILL')
    throw new Error('Chrome 没有可调试的页面')
  }

  const ws = new WebSocket(tab.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })

  let sequence = 0
  const pending = new Map()
  const exceptions = []
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails)
    if (message.id && pending.has(message.id)) {
      const [resolve, reject] = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    }
  })

  function command(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, [resolve, reject])
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async function evaluate(expression) {
    const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    }
    return result.result.value
  }

  async function navigate(url) {
    await command('Page.navigate', { url })
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const ready = await evaluate("document.readyState === 'complete' && window.__ready === true")
        if (ready) return
      } catch { /* 导航中 */ }
      await sleep(50)
    }
    throw new Error(`页面没有就绪：${url}`)
  }

  async function setViewport(width, height) {
    await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 })
  }

  async function setDarkMode(dark) {
    await command('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }],
    })
  }

  await command('Runtime.enable')
  await command('Page.enable')

  return {
    proc,
    exceptions,
    evaluate,
    navigate,
    setViewport,
    setDarkMode,
    command,
    close() {
      try { ws.close() } catch { /* 已关闭 */ }
      proc.kill('SIGTERM')
    },
  }
}
