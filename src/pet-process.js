/**
 * pet-process —— 原生 helper 的生命周期管理。
 *
 * 与「一次性 spawn 就完事」的做法相比，这里处理的是真实运行时会遇到的四类问题：
 *   1. **启动竞态**：ready 之前的消息必须先排队（按类型合并），就绪后补发；
 *   2. **重启风暴**：连续启动失败要退避并最终放弃，而不是无限重启；
 *   3. **僵尸残留**：DSH 退出/插件卸载时先发 shutdown，超时再 kill，
 *      同时监听 stdin 关闭，helper 自己也会退出（双保险）；
 *   4. **半死连接**：心跳 ping/pong，超时即判定掉线并重启。
 *
 * 四类问题里最容易漏掉的是「重启之后能不能自愈」：写通道的背压状态是**实例级**的，
 * 而子进程是**可换**的 —— 两者不绑在一起，一次背压就能让后面每个新 helper 都收不到
 * 一个字节（见 start() 里 writeBlocked 的复位说明）。心跳同理：定时器后移说明**宿主**
 * 自己卡了，不能算成 helper 不回话（见 #startHeartbeat）。
 *
 * 进程模型：helper 是独立 AppKit 进程，靠 stdin/stdout 上的 JSON 行通信；
 * 它崩溃绝不影响 DSH（所有子进程通道都挂了 error 兜底）。
 */

import { spawn } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COALESCED_KINDS,
  PetMessageKind,
  createMessage,
  decodeMessage,
  encodeMessage,
} from './protocol.js'
// 协议一致性自检要发"生产端真的会发"的通知形状 —— 与 reducer 共用同一个构造器
import { noticeMessage } from './pet-reducer.js'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

/** 按平台解析随包分发的原生 helper 路径（macOS / Windows）。可用 DSH_ASSISTANT_HELPER 覆盖。 */
export function defaultHelperPathForPlatform(platform = process.platform) {
  if (platform === 'win32') {
    return resolve(
      packageRoot,
      'runtime',
      'bin',
      'win32',
      'dsh-assistant-helper.exe',
    )
  }
  return resolve(
    packageRoot,
    'runtime',
    'bin',
    'darwin',
    'dsh-assistant-helper.app',
    'Contents',
    'MacOS',
    'dsh-assistant-helper',
  )
}

/** 随包分发的 helper（按当前平台自动选择 macOS .app 或 Windows .exe）。 */
export const defaultHelperPath = defaultHelperPathForPlatform(process.platform)

/** 素材包目录（helper 用它找 pet-manifest.json）。 */
export function defaultAssetRoot() {
  return process.env.DSH_ASSISTANT_ASSET_ROOT || resolve(packageRoot, 'assets', 'pack')
}

/**
 * helper 路径的解析规则 —— **只有这一处**：显式传入 > 环境变量 > 默认。
 *
 * 以前这条规则在 `PetProcess.start()` 与 `mountPet` 的可用性检查里各写一遍，
 * 后者还用无参默认值判（等于永远忽略显式传入的 helperPath）。
 */
export function resolveHelperPath(explicit) {
  return explicit || process.env.DSH_ASSISTANT_HELPER || defaultHelperPath
}

/** helper 是否可用；不可用时宿主只告警、不拉起进程。 */
export function helperAvailable(helperPath = process.env.DSH_ASSISTANT_HELPER || defaultHelperPath) {
  return Boolean(helperPath) && existsSync(helperPath)
}

/** 需要合并的“快照类”消息：helper 重启后补发一份最新值即可，不必回放历史。 */
const MERGEABLE = new Set(COALESCED_KINDS)

export class PetProcess {
  /**
   * @param {object} options
   * @param {string} [options.helperPath]
   * @param {string} [options.assetRoot]
   * @param {Record<string,string>} [options.env] 额外环境变量
   * @param {(message: object) => void} [options.onMessage] helper → 宿主的消息
   * @param {object} [options.logger]
   */
  constructor(options = {}, logger = console) {
    this.options = options
    this.logger = logger
    this.child = undefined
    this.ready = false
    this.stopped = false
    this.everStarted = false
    this.failures = 0
    this.maxFailures = options.maxFailures ?? 4
    this.queue = new Map()
    this.pending = []
    this.restartTimer = undefined
    this.heartbeatTimer = undefined
    this.startupTimer = undefined
    this.lastPongAt = 0
    this.lastPingAt = 0
    this.pongs = 0
    this.writeBlocked = false
    /** 上一次心跳巡检的时刻（用来分辨"helper 不回话"和"宿主自己被卡住"）。 */
    this.lastHeartbeatTickAt = 0
  }

  get pid() { return this.child?.pid }

  get isRunning() { return Boolean(this.child) && this.ready }

  /** 心跳观测：连续收到多少次 pong、最近一次往返耗时。 */
  get heartbeat() { return { pongs: this.pongs, latencyMs: Math.max(0, this.lastPongAt - this.lastPingAt) } }

  /** 启动（幂等）：已被显式停止或 helper 缺失时不会拉起。 */
  start() {
    if (this.stopped) return undefined
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child
    const helperPath = resolveHelperPath(this.options.helperPath)
    if (!helperAvailable(helperPath)) {
      this.stopped = true
      this.logger.warn?.(
        `dsh-assistant: 找不到原生 helper（${helperPath}），桌面宠物已停用；`
        + '在本插件目录执行 `npm run build:helper` 后重启 DSH。',
      )
      return undefined
    }

    const spawnImpl = this.options.spawnImpl ?? spawn
    let child
    try {
      if (process.platform !== 'win32') {
        try { chmodSync(helperPath, 0o755) } catch { /* 最优努力 */ }
      }
      child = spawnImpl(helperPath, this.options.args ?? [], {
        cwd: this.options.cwd ?? packageRoot,
        env: {
          ...process.env,
          ...(this.options.env ?? {}),
          DSH_ASSISTANT_ASSET_ROOT: this.options.assetRoot ?? defaultAssetRoot(),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true,
      })
    } catch (error) {
      this.#onFailure(`spawn 异常: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }

    this.child = child
    this.ready = false
    // 换子进程 = 换了一条 stdin，写阻塞标记必须跟着复位。
    //
    // 不复位的后果是**永久性**的：上一轮一旦撞上背压（write 返回 false、等 drain），
    // 而那个子进程在 drain 之前就没了（心跳超时被杀 / 重启），标记就再也没人翻回来；
    // 之后每条消息（连心跳 ping 在内）都只进 pending，永远写不出去 ——
    // 现象：新 helper 一个字节都收不到 → 不回 pong → 每十几秒被杀一次，
    // 而气泡文案（state 消息）也永远停在初始状态。2026-10-01 那天刷了 591 次。
    this.writeBlocked = false
    for (const [name, stream] of [['stdin', child.stdin], ['stdout', child.stdout], ['stderr', child.stderr]]) {
      stream?.on('error', (err) => {
        /* 通道断裂（如 EPIPE / ERR_STREAM_DESTROYED）不能冒泡到宿主 */
        this.logger.debug?.(`dsh-assistant: helper ${name} 通道错误（已忽略）: ${err?.code ?? err?.message ?? err}`)
      })
    }

    const stdoutRl = child.stdout ? createInterface({ input: child.stdout }) : null
    const stderrRl = child.stderr ? createInterface({ input: child.stderr }) : null

    child.once('spawn', () => {
      this.everStarted = true
      this.startupTimer = setTimeout(() => {
        if (this.child === child && !this.ready) {
          this.logger.warn?.('dsh-assistant: helper 就绪超时，重启一次')
          child.kill()
        }
      }, this.options.startupTimeoutMs ?? 8000)
      this.startupTimer.unref?.()
    })

    child.once('error', (error) => {
      if (this.child !== child) return
      this.#clearTimers()
      this.child = undefined
      this.ready = false
      this.#onFailure(`启动失败: ${error.message}`)
    })

    child.once('exit', (code, signal) => {
      try { stdoutRl?.close() } catch (err) {
        this.logger.debug?.(`dsh-assistant: 关闭 helper stdout readline 异常: ${err instanceof Error ? err.message : String(err)}`)
      }
      try { stderrRl?.close() } catch (err) {
        this.logger.debug?.(`dsh-assistant: 关闭 helper stderr readline 异常: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (this.child !== child) return
      const wasReady = this.ready
      this.#clearTimers()
      this.child = undefined
      this.ready = false
      if (this.stopped) return
      if (!wasReady) {
        this.#onFailure(`未就绪即退出（code=${String(code)}, signal=${String(signal)}）`)
        return
      }
      this.logger.warn?.(`dsh-assistant: helper 退出（code=${String(code)}），正在重启`)
      this.failures = 0
      this.#scheduleRestart()
    })

    stdoutRl?.on('line', (line) => {
      if (this.child !== child) return
      this.#handleLine(line)
    })
    stderrRl?.on('line', (line) => {
      const text = line.trim()
      if (text) this.logger.debug?.(`dsh-assistant helper: ${text}`)
    })

    return child
  }

  /** 发一条消息：未就绪时按类型合并排队，就绪后补发。 */
  send(message) {
    if (this.stopped) return
    const line = encodeMessage(message)
    if (!this.isRunning) {
      if (MERGEABLE.has(message.kind)) this.queue.set(message.kind, { kind: message.kind, line })
      else this.pending.push({ kind: message.kind, line })
      return
    }
    this.#write(line)
  }

  /** 优雅停止：shutdown → 等 helper 自己退 → 超时 kill。 */
  stop(reason = 'plugin-dispose') {
    this.stopped = true
    this.#clearTimers()
    const child = this.child
    if (!child) return
    const stdin = child.stdin
    if (child.exitCode === null && !child.killed && stdin?.writable && !stdin.destroyed && !stdin.writableEnded) {
      try {
        stdin.write(encodeMessage({ v: 1, kind: PetMessageKind.SHUTDOWN, reason }), 'utf8', (err) => {
          if (err) this.logger.debug?.(`dsh-assistant: helper shutdown 写入失败: ${err?.code ?? err?.message ?? err}`)
        })
        if (stdin.writable && !stdin.destroyed) stdin.end()
      } catch { /* 已经断开 */ }
    }
    const timer = setTimeout(() => {
      if (this.child === child) {
        this.logger.warn?.('dsh-assistant: helper 未在 3s 内退出，强制结束')
        child.kill('SIGTERM')
      }
    }, 3000)
    timer.unref?.()
  }

  // MARK: - 内部

  #write(line) {
    const child = this.child
    const stdin = child?.stdin
    if (!child || child.exitCode !== null || child.killed || !stdin?.writable || stdin.destroyed || stdin.writableEnded) return
    if (this.writeBlocked) {
      this.pending.push({ kind: 'deferred', line })
      return
    }
    let ok = true
    try {
      ok = stdin.write(line, 'utf8', (err) => {
        if (err) {
          this.logger.debug?.(`dsh-assistant: helper stdin 异步写入失败: ${err?.code ?? err?.message ?? err}`)
        }
      })
    } catch (err) {
      this.logger.debug?.(`dsh-assistant: helper stdin 写入异常: ${err?.code ?? err?.message ?? err}`)
      return
    }
    if (ok) return
    this.writeBlocked = true
    stdin.once('drain', () => {
      // 旧 child 的 drain 与新 child 无关：换过进程就别再动这一轮的标记，
      // 否则新进程的背压会被上一轮的 drain 提前清掉（或者反过来，永远清不掉）。
      if (this.child !== child) return
      this.writeBlocked = false
      this.#flush()
    })
  }

  #flush() {
    const snapshot = [...this.queue.values(), ...this.pending]
    this.queue.clear()
    this.pending = []
    for (const entry of snapshot) this.#write(entry.line)
  }

  #handleLine(line) {
    const message = decodeMessage(line)
    if (!message) return
    switch (message.kind) {
      case PetMessageKind.READY:
        if (this.ready) return
        this.ready = true
        this.lastPongAt = Date.now()
        this.#clearStartup()
        this.#flush()
        this.#startHeartbeat()
        // 补发顺序：先把排队时攒下的消息写出去，再叫宿主补一份"当前画面"的快照 ——
        // 新 helper 是个空进程，没有历史文案，光靠排队消息会一直停在挂起前那一帧。
        this.#notifyReady()
        break
      case PetMessageKind.PONG: {
        // 心跳不进业务消息通道：它只反映通道健康度，由 onHeartbeat 单独暴露
        const now = Date.now()
        const latencyMs = now - this.lastPingAt
        this.lastPongAt = now
        this.pongs += 1
        try {
          this.options.onHeartbeat?.({ latencyMs, pongs: this.pongs })
        } catch { /* 观测失败不影响通道 */ }
        return
      }
      case PetMessageKind.CLOSED:
        this.logger.info?.('dsh-assistant: helper 主动关闭，本次不再拉起')
        this.stopped = true
        break
      case PetMessageKind.ERROR:
        // helper 自己认不出的消息：说明两边协议漂移了，必须留痕（否则表现为"某个按钮没反应"）
        this.logger.warn?.(`dsh-assistant: helper 报错: ${String(message.message ?? 'unknown')}`)
        return
      default:
        break
    }
    try {
      this.options.onMessage?.(message)
    } catch (error) {
      this.logger.warn?.(`dsh-assistant: 处理 helper 消息失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  #startHeartbeat() {
    const interval = this.options.heartbeatMs ?? 5000
    if (interval <= 0) return
    const timeout = this.options.heartbeatTimeoutMs ?? interval * 3
    this.lastHeartbeatTickAt = Date.now()
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now()
      const gap = now - this.lastHeartbeatTickAt
      this.lastHeartbeatTickAt = now
      if (!this.isRunning) return
      // 定时器整体后移 = **宿主自己**的主线程被占住了（重活 / 卡顿），不是 helper 不回话。
      // 这时候按"距上次 pong 太久"判超时，恢复后的第一跳就会把一个健康的 helper 判死；
      // 那一刀之后通道还能不能自愈，取决于写阻塞标记有没有复位（见 start()）。
      // 所以这里把基准补到"现在"，跳过这一轮，下一轮正常发 ping。
      if (gap > interval * 2) {
        this.lastPongAt = now
        return
      }
      if (now - this.lastPongAt > timeout) {
        this.logger.warn?.('dsh-assistant: helper 心跳超时，重启')
        this.child?.kill()
        return
      }
      this.lastPingAt = now
      this.send({ v: 1, kind: PetMessageKind.PING, ts: this.lastPingAt })
    }, interval)
    this.heartbeatTimer.unref?.()
  }

  #onFailure(reason) {
    this.failures += 1
    if (this.failures >= this.maxFailures) {
      this.stopped = true
      this.logger.error?.(`dsh-assistant: helper 连续失败 ${this.failures} 次，已放弃（${reason}）`)
      return
    }
    this.logger.warn?.(`dsh-assistant: ${reason}；${this.failures}/${this.maxFailures} 次后放弃`)
    this.#scheduleRestart()
  }

  #scheduleRestart() {
    if (this.restartTimer || this.stopped || (this.child && this.child.exitCode === null && !this.child.killed)) return
    const delay = this.options.restartDelayMs ?? 800
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      this.start()
    }, delay)
    this.restartTimer.unref?.()
  }

  #clearStartup() {
    if (this.startupTimer) clearTimeout(this.startupTimer)
    this.startupTimer = undefined
  }

  /**
   * 通知宿主"新 helper 上线了"（`onReady`）。
   *
   * 留给宿主补一份当前快照（配置 / 称呼 / 状态文案）：helper 重启后是个空进程，
   * 没有排队消息要补的时候（半天没人动过），桌面上就是"没有气泡"的一只宠物 ——
   * 而 run 还在跑。回调里抛异常不牵连通路，记一条日志就够了。
   */
  #notifyReady() {
    try {
      this.options.onReady?.()
    } catch (error) {
      this.logger.warn?.(`dsh-assistant: onReady 回调失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  #clearTimers() {
    this.#clearStartup()
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = undefined
  }
}

/** 供自检脚本复用：起一个 headless helper 走一遍握手。 */
export function probeHelper(helperPath, { assetRoot, timeoutMs = 8000 } = {}) {
  return new Promise((resolveProbe) => {
    if (!helperAvailable(helperPath)) return resolveProbe({ ok: false, reason: 'helper-missing' })
    const child = spawn(helperPath, ['--headless'], {
      env: { ...process.env, DSH_ASSISTANT_ASSET_ROOT: assetRoot ?? defaultAssetRoot() },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const seen = []
    let settled = false
    let rl = null
    const safeWrite = (line) => {
      const stdin = child?.stdin
      if (!child || child.exitCode !== null || child.killed || !stdin?.writable || stdin.destroyed || stdin.writableEnded) return false
      try {
        stdin.write(line, 'utf8', () => {})
        return true
      } catch {
        return false
      }
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { rl?.close() } catch { /* 已经退了 */ }
      rl = null
      // 探测收尾：进程可能已经自己退了，杀不到不是问题（也不该影响这次探测的结果）
      try { child.kill() } catch { /* 已经退了 */ }
      resolveProbe(result)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', seen }), timeoutMs)
    child.stdin?.on('error', () => { /* 探测阶段忽略 EPIPE */ })
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.on('error', (error) => finish({ ok: false, reason: error.message, seen }))
    rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const message = decodeMessage(line)
      if (!message) return
      seen.push(message.kind)
      if (message.kind === PetMessageKind.READY) {
        safeWrite(encodeMessage({ v: 1, kind: PetMessageKind.HELLO, label: 'probe' }))
        safeWrite(encodeMessage({
          v: 1,
          kind: PetMessageKind.STATE,
          state: 'WORKING',
          message: '自检',
        }))
        safeWrite(encodeMessage({ v: 1, kind: PetMessageKind.PING }))
      }
      if (message.kind === PetMessageKind.PONG) {
        safeWrite(encodeMessage({ v: 1, kind: PetMessageKind.SHUTDOWN, reason: 'probe' }))
        finish({ ok: true, seen })
      }
    })
  })
}

/**
 * 协议一致性自检：把宿主**能发的每一种消息**都发一遍，看 helper 认不认。
 *
 * 为什么单独有这一条：握手能过只说明 ready/pong 对得上，消息名一旦漂移
 * （比如宿主改叫 `home`、原生只认 `reset-position`）握手照样是绿的，
 * 但桌面上那个按钮就是没反应。这里用 headless helper 走全量消息，
 * 任何 `error` 回执都算协议漂移。
 */
export function probeProtocol(helperPath, { assetRoot, timeoutMs = 8000 } = {}) {
  const resolvedRoot = assetRoot ?? defaultAssetRoot()
  const battery = [
    createMessage(PetMessageKind.HELLO, { label: '自检', version: '0.0.0' }),
    createMessage(PetMessageKind.CONFIG, { scale: 0.4, bubbleEnabled: true, bubbleTheme: 'light' }),
    createMessage(PetMessageKind.SKINS, {
      active: 'builtin',
      skins: [{ id: 'builtin', name: '内置默认', builtin: true }],
    }),
    createMessage(PetMessageKind.SKIN, {
      id: 'builtin',
      manifestPath: resolvedRoot,
      fallbackManifestPath: resolvedRoot,
    }),
    createMessage(PetMessageKind.STATE, { state: 'WORKING', message: '自检', detail: 'DSH · 自检' }),
    createMessage(PetMessageKind.PULSE, { state: 'SUCCESS', ttlMs: 100, message: '好了', resumeState: 'IDLE' }),
    createMessage(PetMessageKind.OVERLAY, { action: 'pat', message: '摸头', ttlMs: 100 }),
    // 与 reducer 同一个构造器：协议一致性自检必须发"生产端真的会发"的形状
    noticeMessage({ id: 'self-check:1', project: '自检', state: 'SUCCESS', title: '任务完成了', detail: '自检 · ok', sessionId: 'self-check' }),
    createMessage(PetMessageKind.NOTICE_CLEAR, { id: 'self-check:1', reason: 'done' }),
    createMessage(PetMessageKind.SESSIONS, {
      activeSessionId: 'self-check',
      recentSessionId: 'self-check',
      sessions: [{ sessionId: 'self-check', title: '小助理', status: 'idle', busy: false, blank: false, active: true, recent: true }],
    }),
    createMessage(PetMessageKind.COMMAND, { action: 'home' }),
    createMessage(PetMessageKind.COMMAND, { action: 'hide' }),
    createMessage(PetMessageKind.PING),
  ]
  return new Promise((resolveProbe) => {
    if (!helperAvailable(helperPath)) return resolveProbe({ ok: false, reason: 'helper-missing' })
    const child = spawn(helperPath, ['--headless'], {
      env: { ...process.env, DSH_ASSISTANT_ASSET_ROOT: assetRoot ?? defaultAssetRoot() },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const seen = []
    const errors = []
    let sent = false
    let settled = false
    let rl = null
    const safeWrite = (line) => {
      const stdin = child?.stdin
      if (!child || child.exitCode !== null || child.killed || !stdin?.writable || stdin.destroyed || stdin.writableEnded) return false
      try {
        stdin.write(line, 'utf8', () => {})
        return true
      } catch {
        return false
      }
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { rl?.close() } catch { /* 已经退了 */ }
      rl = null
      // 探测收尾：进程可能已经自己退了，杀不到不是问题（也不该影响这次探测的结果）
      try { child.kill() } catch { /* 已经退了 */ }
      resolveProbe({ seen, errors, ...result })
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs)
    child.stdin?.on('error', () => { /* 探测阶段忽略 EPIPE */ })
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    child.on('error', (error) => finish({ ok: false, reason: error.message }))
    rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const message = decodeMessage(line)
      if (!message) return
      seen.push(message.kind)
      if (message.kind === 'error') errors.push(String(message.message ?? 'error'))
      if (message.kind === PetMessageKind.READY && !sent) {
        sent = true
        for (const message of battery) safeWrite(encodeMessage(message))
      }
      if (message.kind === PetMessageKind.PONG) {
        safeWrite(encodeMessage({ v: 1, kind: PetMessageKind.SHUTDOWN, reason: 'self-check' }))
        finish({ ok: errors.length === 0, reason: errors.length === 0 ? undefined : 'helper 不认这些消息' })
      }
    })
  })
}
