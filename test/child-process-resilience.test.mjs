/**
 * test/child-process-resilience.test.mjs —— 子进程 stdin EPIPE 防护与防双子进程泄漏回归测试：
 *  1. workbench-audio-mac：子进程刚死尚未派发 exit 时立即 sendRequest/setCaptureMode 触发异步 stdin EPIPE，
 *     绝不冒泡为 uncaughtException，pending 请求快速失败并正常退避重连；
 *  2. workbench-audio-mac：restartTimer 倒计时期间并发调用 setCaptureMode 仅拉起单个采集器进程，
 *     且旧子进程延迟退出/输出绝不误伤新子进程状态；
 *  3. workbench-audio-a1：A1 子进程 stdin EPIPE 防护、pending 请求快速失败、退避重连及旧进程退出隔离；
 *  4. workbench-local-asr：常驻本地 ASR Worker stdin EPIPE 防护、自动重启恢复、stop() 不反向拉起新进程；
 *  5. pet-process：PetProcess 异步 stdin EPIPE 防护与 restartTimer 期间调用 start() 防双进程泄漏；
 *  6. 真实 OS 管道 EPIPE 冒烟测试（真实 Node 子进程瞬退 + 立即写入，0 uncaughtException）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMacAudioProvider, MAC_CAPTURE_MODES, probeMacAudioHelper } from '../src/workbench-audio-mac.js'
import { createA1BleAudioProvider, probeA1Helper } from '../src/workbench-audio-a1.js'
import { createLocalAsrRunner } from '../src/workbench-local-asr.js'
import { PetProcess } from '../src/pet-process.js'
import { PetMessageKind, PetState, createMessage } from '../src/protocol.js'

const silentLogger = { info() {}, debug() {}, warn() {}, error() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 构造可控假子进程：使用真实 Node.js `Writable` 作为 stdin，
 * 开启 `failWithEpipe` 后会在 `_write` 中异步返回 `EPIPE` 错误——
 * 如果调用方未给 `proc.stdin` 绑定 `error` 监听器，Node.js 会立刻把该错误抛为 `uncaughtException`。
 */
function createFakeChild(pid = 90001) {
  const proc = new EventEmitter()
  proc.pid = pid
  proc.exitCode = null
  proc.killed = false
  proc.writtenLines = []
  proc.failWithEpipe = false

  proc.stdin = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString('utf8')
      proc.writtenLines.push(text)
      if (proc.failWithEpipe) {
        const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' })
        process.nextTick(() => callback(err))
        return
      }
      callback()
      if (text.includes('"shutdown"') && proc.exitCode === null) {
        process.nextTick(() => {
          if (proc.exitCode === null) proc.simulateExit(0, null)
        })
      }
    },
  })
  proc.stdout = new PassThrough()
  proc.stderr = new PassThrough()

  proc.emitJson = (obj) => {
    proc.stdout.write(JSON.stringify(obj) + '\n')
  }
  proc.kill = (signal = 'SIGTERM') => {
    proc.killed = true
    if (proc.exitCode === null) {
      process.nextTick(() => {
        if (proc.exitCode === null) proc.simulateExit(null, signal)
      })
    }
    return true
  }
  proc.simulateExit = (code = null, signal = 'SIGTRAP') => {
    proc.exitCode = code
    proc.emit('exit', code, signal)
  }
  return proc
}

async function withUncaughtGuard(fn) {
  const uncaught = []
  const onUncaught = (err) => uncaught.push(err)
  process.on('uncaughtException', onUncaught)
  try {
    await fn(uncaught)
    await sleep(30)
    assert.equal(
      uncaught.length,
      0,
      `严禁冒泡 uncaughtException，实际捕获: ${uncaught.map((e) => e?.stack || String(e)).join('\n')}`,
    )
  } finally {
    process.off('uncaughtException', onUncaught)
  }
}

test('workbench-audio-mac: sudden child death + immediate setCaptureMode EPIPE never throws uncaughtException and recovers via backoff', async () => {
  await withUncaughtGuard(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mac-epipe-'))
    const spawned = []
    let nextPid = 51000
    const provider = createMacAudioProvider({
      helperPath: process.execPath,
      platform: 'darwin',
      enableNativeCapture: true,
      initialBackoffMs: 40,
      maxBackoffMs: 120,
      heartbeatIntervalMs: 60_000,
      logger: silentLogger,
      spawnImpl: () => {
        const p = createFakeChild(nextPid++)
        spawned.push(p)
        return p
      },
    })

    try {
      await provider.start({
        archiveDir: dir,
        settings: () => ({ audioSources: { macAudio: { enabled: true } } }),
        notify() {},
      })
      assert.equal(spawned.length, 1)
      const proc1 = spawned[0]
      proc1.emitJson({ v: 1, kind: 'ready', supportedCommands: ['hello', 'ping', 'set_capture_mode', 'stop_capture', 'set_mute', 'shutdown'] })
      await sleep(15)
      assert.equal(provider.status().ready, true)

      // 模拟内核级刚死但 exit 事件尚未派发的黄金竞态窗口：stdin 写操作异步触发 EPIPE
      proc1.failWithEpipe = true
      const t0 = Date.now()
      const res = await provider.controls.setCaptureMode(MAC_CAPTURE_MODES.MIC_AND_SYSTEM, { timeoutMs: 4000 })
      const elapsed = Date.now() - t0
      assert.equal(res.ok, false, 'EPIPE 后 setCaptureMode 应优雅返回失败而非抛未捕获异常')
      assert.match(String(res.error ?? ''), /send_failed\(EPIPE\)/, `应快速返回 EPIPE 写失败，实际: ${JSON.stringify(res)}`)
      assert.ok(elapsed < 1000, `应在异步 EPIPE 回调时立即 fail-fast，不应傻等超时（实际 ${elapsed}ms）`)

      // 随后旧进程派发 SIGTRAP 退出，验证退避重连拉起 proc2 并自动恢复目标模式
      proc1.simulateExit(null, 'SIGTRAP')
      await sleep(90)
      assert.equal(spawned.length, 2, '退出后应按退避定时器自动拉起新采集器进程')
      const proc2 = spawned[1]
      proc2.emitJson({ v: 1, kind: 'ready', supportedCommands: ['hello', 'ping', 'set_capture_mode', 'stop_capture', 'set_mute', 'shutdown'] })
      await sleep(20)
      assert.equal(provider.status().ready, true)
      assert.ok(
        proc2.writtenLines.some((line) => line.includes('"set_capture_mode"') && line.includes('"mic_and_system"')),
        '新采集器就绪后应自动同步恢复 mic_and_system 模式',
      )
    } finally {
      await provider.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('workbench-audio-mac: concurrent setCaptureMode during restartTimer backoff spawns only ONE collector and isolates stale exit', async () => {
  await withUncaughtGuard(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mac-race-'))
    const spawned = []
    let nextPid = 52000
    const provider = createMacAudioProvider({
      helperPath: process.execPath,
      platform: 'darwin',
      enableNativeCapture: true,
      initialBackoffMs: 120,
      maxBackoffMs: 400,
      heartbeatIntervalMs: 60_000,
      logger: silentLogger,
      spawnImpl: () => {
        const p = createFakeChild(nextPid++)
        spawned.push(p)
        return p
      },
    })

    try {
      await provider.start({
        archiveDir: dir,
        settings: () => ({ audioSources: { macAudio: { enabled: true } } }),
        notify() {},
      })
      assert.equal(spawned.length, 1)
      const proc1 = spawned[0]
      proc1.emitJson({ v: 1, kind: 'ready', supportedCommands: ['hello', 'ping', 'set_capture_mode', 'stop_capture', 'set_mute', 'shutdown'] })
      await sleep(10)

      // 1. proc1 崩溃退出，进入 120ms restartTimer 倒计时
      proc1.simulateExit(null, 'SIGTRAP')
      assert.equal(provider.status().ready, false)

      // 2. 在 120ms 倒计时期间并发调用多次 setCaptureMode
      await sleep(20)
      const req1 = provider.controls.setCaptureMode(MAC_CAPTURE_MODES.MIC_AND_SYSTEM, { timeoutMs: 2000 })
      const req2 = provider.controls.setCaptureMode(MAC_CAPTURE_MODES.SYSTEM_ONLY, { timeoutMs: 2000 })
      const req3 = provider.controls.setCaptureMode(MAC_CAPTURE_MODES.MIC_AND_SYSTEM, { timeoutMs: 2000 })

      assert.equal(spawned.length, 2, '并发 setCaptureMode 必须只拉起单个新采集器进程（proc2）')
      const proc2 = spawned[1]

      // 给 3 个请求回执 capture_result
      proc2.emitJson({ v: 1, kind: 'ready', supportedCommands: ['hello', 'ping', 'set_capture_mode', 'stop_capture', 'set_mute', 'shutdown'] })
      await sleep(15)
      for (const line of proc2.writtenLines) {
        const parsed = JSON.parse(line)
        if (parsed.requestId) {
          proc2.emitJson({
            v: 1,
            kind: 'capture_result',
            requestId: parsed.requestId,
            ok: true,
            capturing: true,
            captureMode: parsed.mode || 'mic_and_system',
            micActive: parsed.mode !== 'system_only',
            systemAudioActive: true,
          })
        }
      }
      const results = await Promise.all([req1, req2, req3])
      assert.equal(results.every((r) => r.ok), true)

      // 3. 等待超过原本 120ms restartTimer 窗口，确认挂起定时器已被清除，绝不拉起第 3 个进程
      await sleep(180)
      assert.equal(spawned.length, 2, '挂起的 restartTimer 必须已被清除，不得拉起双采集进程')

      // 4. 模拟旧进程 proc1 延迟输出与重复 exit 事件，确认绝不污染新进程 proc2 的状态
      proc1.emitJson({ v: 1, kind: 'state', state: 'standby', capturing: false })
      proc1.simulateExit(1, null)
      await sleep(20)
      assert.equal(provider.status().ready, true, '旧进程退出不得把新进程 ready 状态清零')
      assert.equal(provider.status().capturing, true, '旧进程退出不得把新进程 capturing 状态清零')
      assert.equal(spawned.length, 2, '旧进程延迟退出不得触发额外重连')
    } finally {
      await provider.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('workbench-audio-a1: stdin EPIPE guard, fast request failure, backoff recovery & stale exit isolation', async () => {
  await withUncaughtGuard(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-a1-epipe-'))
    const cfgPath = join(dir, 'a1-config.json')
    await writeFile(cfgPath, JSON.stringify({
      serial_number: 'SN1234567890',
      device_secret: 'test-secret-0123456789abcdef',
      did: 'did_test_001',
      corp_id: 'corp_test_001',
    }), 'utf8')

    const spawned = []
    let nextPid = 53000
    const provider = createA1BleAudioProvider({
      helperPath: process.execPath,
      defaultConfigPath: cfgPath,
      platform: 'darwin',
      initialBackoffMs: 40,
      maxBackoffMs: 120,
      heartbeatIntervalMs: 60_000,
      logger: silentLogger,
      spawnImpl: () => {
        const p = createFakeChild(nextPid++)
        spawned.push(p)
        return p
      },
    })

    try {
      await provider.start({
        archiveDir: dir,
        settings: () => ({ audioSources: { a1Ble: { enabled: true } } }),
        knownA1Fids: () => [],
        notify() {},
      })
      assert.equal(spawned.length, 1)
      const proc1 = spawned[0]
      proc1.emitJson({
        v: 1,
        kind: 'ready',
        supportedCommands: ['hello', 'ping', 'sync_offline', 'list_offline', 'record_start', 'record_stop', 'cancel_sync', 'shutdown'],
      })
      proc1.emitJson({ v: 1, kind: 'device_status', connected: true, state: 'connected' })
      await sleep(15)
      assert.equal(provider.controls.isConnected(), true)

      // 注入异步 EPIPE：recordStart / syncOffline / listOffline / cancelSync 均必须快速失败且 0 uncaughtException
      proc1.failWithEpipe = true
      const recRes = await provider.controls.recordStart({ timeoutMs: 4000 })
      assert.equal(recRes.ok, false)
      assert.match(String(recRes.detail ?? ''), /send_failed\(EPIPE\)/)

      const syncRes = await provider.controls.syncOffline({ timeoutMs: 4000 })
      assert.equal(syncRes.ok, false)
      assert.equal(syncRes.error?.code, 'send_failed')

      const invRes = await provider.controls.listOffline({ timeoutMs: 4000 })
      assert.equal(invRes.ok, false)
      assert.match(String(invRes.error ?? ''), /send_failed/)

      const cancelRes = await provider.controls.cancelSync({ timeoutMs: 4000 })
      assert.equal(cancelRes.ok, false)
      assert.match(String(cancelRes.error ?? ''), /send_failed/)

      // 退出后退避拉起 proc2，并验证 proc1 延迟退出不影响 proc2
      proc1.simulateExit(null, 'SIGSEGV')
      await sleep(90)
      assert.equal(spawned.length, 2)
      const proc2 = spawned[1]
      proc2.emitJson({ v: 1, kind: 'ready', supportedCommands: ['hello', 'ping', 'shutdown'] })
      proc2.emitJson({ v: 1, kind: 'device_status', connected: true, state: 'connected' })
      await sleep(15)
      assert.equal(provider.controls.isConnected(), true)

      proc1.simulateExit(1, null)
      await sleep(20)
      assert.equal(provider.controls.isConnected(), true, '旧 A1 子进程延迟退出不得破坏新进程连接态')
      assert.equal(spawned.length, 2)
    } finally {
      await provider.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('workbench-local-asr: resident worker stdin EPIPE never throws uncaughtException, recovers on next RPC & stop() does not respawn', async () => {
  await withUncaughtGuard(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-asr-epipe-'))
    const fakeWorkerScript = join(dir, 'fake-worker.py')
    await writeFile(fakeWorkerScript, '# fake\n', 'utf8')

    const spawned = []
    let nextPid = 54000
    const runner = createLocalAsrRunner({
      pythonPath: process.execPath,
      workerScript: fakeWorkerScript,
      logger: silentLogger,
      spawnImpl: () => {
        const p = createFakeChild(nextPid++)
        spawned.push(p)
        // 启动后异步发 ready
        process.nextTick(() => p.emitJson({ event: 'ready', vadLoaded: true }))
        return p
      },
    })

    try {
      // 首次拉起并成功响应
      const open1Promise = runner.openStream({ streamId: 'stream-ok' })
      await sleep(20)
      assert.equal(spawned.length, 1)
      const proc1 = spawned[0]
      const req1 = JSON.parse(proc1.writtenLines.at(-1))
      proc1.emitJson({ id: req1.id, ok: true, modelLoaded: true })
      const open1 = await open1Promise
      assert.equal(open1.ok, true)

      // 模拟常驻 ASR 进程突发死亡触发异步 stdin EPIPE
      proc1.failWithEpipe = true
      await assert.rejects(
        () => runner.openStream({ streamId: 'stream-epipe' }),
        /EPIPE/,
        'ASR Worker stdin EPIPE 应干净 reject 当前 RPC 而不崩溃宿主',
      )

      // 进程退出清理后，下一次请求自动拉起 proc2 恢复服务
      proc1.simulateExit(137, 'SIGKILL')
      await sleep(15)
      const open2Promise = runner.openStream({ streamId: 'stream-recover' })
      await sleep(20)
      assert.equal(spawned.length, 2, '旧 ASR Worker 退出后下一次请求应自动拉起新 Worker')
      const proc2 = spawned[1]
      const req2 = JSON.parse(proc2.writtenLines.at(-1))
      proc2.emitJson({ id: req2.id, ok: true, modelLoaded: true })
      const open2 = await open2Promise
      assert.equal(open2.ok, true)

      // 模拟 proc2 已死但还未清理时调用 stop()，绝不能触发反向重新拉起第 3 个进程
      proc2.failWithEpipe = true
      proc2.simulateExit(1, null)
      await runner.stop()
      assert.equal(spawned.length, 2, 'stop() 不得在 Worker 已退出时重新拉起新进程')
    } finally {
      await runner.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

test('pet-process: stdin EPIPE protection & start() clears pending restartTimer to prevent dual helpers', async () => {
  await withUncaughtGuard(async () => {
    const spawned = []
    let nextPid = 55000
    const pet = new PetProcess({
      helperPath: process.execPath,
      heartbeatMs: 60_000,
      restartDelayMs: 120,
      spawnImpl: () => {
        const p = createFakeChild(nextPid++)
        spawned.push(p)
        return p
      },
    }, silentLogger)

    try {
      pet.start()
      assert.equal(spawned.length, 1)
      const proc1 = spawned[0]
      proc1.emitJson({ v: 1, kind: PetMessageKind.READY })
      await sleep(15)
      assert.equal(pet.isRunning, true)

      // 触发异步 EPIPE：send() 不得冒泡 uncaughtException
      proc1.failWithEpipe = true
      pet.send(createMessage(PetMessageKind.STATE, { state: PetState.WORKING, message: 'epipe-test' }))
      await sleep(20)

      // proc1 退出进入 120ms restartTimer 倒计时
      proc1.simulateExit(1, null)
      await sleep(20)
      // 在倒计时期间外部提前调用 start()：应清除 restartTimer 且只拉起 1 个新进程
      pet.start()
      pet.start()
      assert.equal(spawned.length, 2, 'restartTimer 倒计时内手动重入 start() 只应拉起单个新 helper')

      // 等待超过原 120ms 倒计时，确认无双进程泄漏
      await sleep(170)
      assert.equal(spawned.length, 2, '挂起的 restartTimer 必须已被清除')

      // stop() 遇到 EPIPE 也不得抛异常
      spawned[1].failWithEpipe = true
      pet.stop('test-epipe-stop')
      await sleep(20)
    } finally {
      pet.stop('cleanup')
    }
  })
})

test('real OS pipe EPIPE smoke: immediately exiting child process never crashes host on stdin write', async () => {
  await withUncaughtGuard(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-os-epipe-'))
    const spawned = []
    const provider = createMacAudioProvider({
      helperPath: process.execPath,
      platform: 'darwin',
      enableNativeCapture: true,
      initialBackoffMs: 5000,
      heartbeatIntervalMs: 60_000,
      logger: silentLogger,
      spawnImpl: () => {
        // 真实 OS 子进程：立即关闭 stdin 并退出，让后续 stdin.write 撞上真实内核 EPIPE
        const p = spawn(process.execPath, ['-e', 'process.stdin.destroy(); process.exit(0)'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        spawned.push(p)
        return p
      },
    })

    try {
      await provider.start({
        archiveDir: dir,
        settings: () => ({ audioSources: { macAudio: { enabled: true } } }),
        notify() {},
      })
      assert.equal(spawned.length, 1)
      // 高频并发写入真实内核管道，覆盖 exit 前后整个 EPIPE 窗口
      const writes = []
      for (let i = 0; i < 5; i += 1) {
        writes.push(provider.controls.setCaptureMode(MAC_CAPTURE_MODES.MIC_AND_SYSTEM, { timeoutMs: 300 }))
        await sleep(5)
      }
      await Promise.allSettled(writes)

      // 顺带验证两个 probe 在立即退出子进程下也绝不抛 EPIPE uncaughtException
      const pMac = await probeMacAudioHelper(process.execPath, {
        timeoutMs: 250,
        spawnImpl: () => {
          const fake = createFakeChild(56001)
          fake.failWithEpipe = true
          process.nextTick(() => fake.emitJson({ v: 1, kind: 'ready' }))
          return fake
        },
      })
      assert.equal(pMac.ok, false)

      const pA1 = await probeA1Helper(process.execPath, {
        timeoutMs: 250,
        spawnImpl: () => {
          const fake = createFakeChild(56002)
          fake.failWithEpipe = true
          process.nextTick(() => fake.emitJson({ v: 1, kind: 'ready' }))
          return fake
        },
      })
      assert.equal(pA1.ok, false)
    } finally {
      await provider.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
