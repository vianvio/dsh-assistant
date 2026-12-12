/**
 * dsh-context —— Cordis 4.1 / 4.2（DSH 0.2 / 0.3）兼容的上下文读取辅助。
 *
 * Cordis 4.2.0（DSH 0.3.0）将 `ctx.root` 收敛为内部 Symbol（`Symbol.for('cordis.root')`），
 * 且代理访问未在 `inject` 中声明的字符串属性（如 `ctx.root`、`ctx[name]`）会直接抛出
 * `cannot get property "..." without inject`。
 *
 * 规则：
 *   · 只要 `ctx.get` 是函数（真实 Cordis 上下文），只走 `ctx.get(name)`，绝不落回 `ctx[name]`；
 *   · 仅对测试里的普通对象（无 `ctx.get`）直接读 `ctx[name]`；
 *   · 取事件总线优先用 `ctx` 本身（Cordis 4.x 中 `ctx.on(event, fn, { global: true })`
 *     既能收到全局事件，又自动绑定当前插件 fiber 生命周期）；仅当 `ctx` 本身不支持 `on`
 *     （部分极简测试桩把事件挂在 `root` 上）时才回退 `root`。
 */

const CORDIS_ROOT = Symbol.for('cordis.root')

/**
 * 安全读取根上下文（仅用于兼容旧测试桩或 Cordis 4.2 内部根 Symbol）。
 * 绝不触发 Cordis 4.2 对字符串属性 `'root'` 的未注入代理异常。
 */
export function readRootContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined
  const bySymbol = ctx[CORDIS_ROOT]
  if (bySymbol && typeof bySymbol === 'object') return bySymbol
  if (Object.hasOwn(ctx, 'root')) {
    const byOwn = ctx.root
    if (byOwn && typeof byOwn === 'object') return byOwn
  }
  return undefined
}

/**
 * 安全读取 Cordis 服务：
 *   · 真实 Cordis 上下文（含 `get()`）只通过 `get(name)` 读取，缺席时返回 `undefined` 而不抛错；
 *   · 测试桩 / 普通对象（无 `get()`）直接读取属性。
 */
export function readService(ctx, name) {
  if (!ctx || typeof name !== 'string' || !name) return undefined
  if (typeof ctx.get === 'function') {
    const direct = ctx.get(name)
    if (direct !== undefined) return direct
    const root = readRootContext(ctx)
    if (root && root !== ctx) {
      if (typeof root.get === 'function') return root.get(name)
      if (Object.hasOwn(root, name)) return root[name]
    }
    return undefined
  }
  if (Object.hasOwn(ctx, name) || name in ctx) return ctx[name]
  return undefined
}

/**
 * 解析事件总线：Cordis 4.1 / 4.2 中直接在 `ctx` 上订阅（配 `{ global: true }`）即可接收
 * 全量事件并随插件 fiber 自动回收，无需也不应访问已移除的字符串属性 `ctx.root`。
 */
export function resolveEventBus(ctx, explicitEventCtx) {
  if (explicitEventCtx) return explicitEventCtx
  if (!ctx) return undefined
  if (typeof ctx.on === 'function') return ctx
  const root = readRootContext(ctx)
  if (root && typeof root.on === 'function') return root
  return ctx
}
