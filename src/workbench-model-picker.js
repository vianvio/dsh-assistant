/**
 * Reuse the host's ModelSelect presentation with an isolated workbench directory.
 * Never invoke the session-scoped slot inject or ModelDirectory.select: those
 * mutate the conversation and its default. Only the settings draft changes here.
 */
const MODEL_SLOT = 'conversation.input.model'
let occurrence = 0

function selectionOf(value) {
  const provider = typeof value?.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value?.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const effort = typeof value?.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
}

export function createModelPickerDirectory({ value, loadCatalog, onChange, logger = console }) {
  let snapshot = { current: selectionOf(value), routable: null, groups: [], failures: [], status: 'idle', pending: null, error: null }
  let disposed = false
  let inflight = null
  let generation = 0
  const listeners = new Set()
  function publish(patch) {
    if (disposed) return
    snapshot = { ...snapshot, ...patch }
    for (const listener of [...listeners]) listener()
  }
  const directory = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
  async function load() {
    if (disposed) return snapshot
    if (inflight) return inflight
    const run = ++generation
    publish({ status: 'loading', error: null })
    inflight = Promise.resolve().then(loadCatalog).then((response) => {
      if (disposed || run !== generation) return snapshot
      const catalog = response?.modelCatalog ?? response
      if (!catalog || !Array.isArray(catalog.groups)) throw new Error('宿主未返回可用的模型目录')
      // Deliberately ignore catalog.default: this selector has its own value.
      publish({ groups: catalog.groups, failures: catalog.failures ?? [], routable: catalog.routableProviders ?? [], status: 'ready', error: null })
      return snapshot
    }).catch((error) => {
      if (!disposed && run === generation) {
        logger.warn?.('dsh-assistant: 自动分析模型目录读取失败: ' + error.message)
        publish({ status: 'error', error: error.message ?? '读取模型失败' })
      }
      return snapshot
    }).finally(() => { if (run === generation) inflight = null })
    return inflight
  }
  async function select(raw) {
    if (disposed) return undefined
    const next = selectionOf(raw)
    const group = snapshot.groups.find((entry) => entry.id === next?.provider)
    const model = group?.models?.find((entry) => entry.id === next?.model)
    const invalidEffort = next?.reasoningEffort && !model?.reasoning?.efforts?.some((entry) => entry.id === next.reasoningEffort)
    if (!model || invalidEffort) return { ok: false, error: { code: 'INVALID_ANALYSIS_MODEL', message: invalidEffort ? '该模型不支持所选思考强度，请重新选择' : '模型目录已变化，请重新选择' } }
    publish({ pending: next, status: 'selecting', error: null })
    try {
      await onChange?.({ provider: next.provider, model: next.model, reasoningEffort: next.reasoningEffort ?? '' })
      if (disposed) return undefined
      publish({ current: next, pending: null, status: 'ready' })
      return { ok: true, value: { selected: next } }
    } catch (error) {
      publish({ pending: null, status: 'error', error: error.message })
      return { ok: false, error: { code: 'MODEL_DRAFT_FAILED', message: error.message ?? '模型选择未保存到草稿' } }
    }
  }
  return {
    directory, load, select,
    update(value) { publish({ current: selectionOf(value) }) },
    dispose() { disposed = true; generation += 1; listeners.clear(); inflight = null },
  }
}

/** The public slot registration exposes the real component, without its inject. */
export function registeredModelSelect(slots) {
  const entries = slots?.entries?.(MODEL_SLOT) ?? []
  return entries.find((entry) => entry.locale === 'model'
    && entry.children?.['conversation.input.model.label']
    && typeof entry.component === 'function')?.component
}

export function createWorkbenchModelPicker({
  React,
  createRoot,
  mountPortal,
  createPortal,
  slots,
  locale,
  useMobile,
  useDocumentPortal,
  loadCatalog,
  logger = console,
}) {
  return function mountModelSelector(container, options = {}) {
    let Component = registeredModelSelect(slots)
    if (!Component) throw new Error('宿主模型选择器尚未加载，请稍后重试')
    const doc = container.ownerDocument
    const previousStyle = container.getAttribute('style')
    // The settings form is a flex column: the native occurrence must contribute
    // its full intrinsic height instead of shrinking below the projected slot.
    Object.assign(container.style, { display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: '0', gap: '4px' })
    const node = doc.createElement('div')
    node.dataset.workbenchModelPicker = ''
    node.style.cssText = 'width:100%;min-width:0;font-size:13px;'
    const slot = doc.createElement('slot')
    slot.style.cssText = 'display:block;width:100%;min-height:40px;margin-top:4px;flex:none;'
    const name = 'workbench-model-picker-' + (++occurrence)
    const shadow = container.getRootNode()
    // Native CSS and document-level menu portals remain in the host's light DOM.
    // The slot projects only this occurrence into the isolated workbench form.
    if (shadow?.host) {
      slot.name = name
      node.slot = name
      shadow.host.append(node)
      container.append(slot)
    } else container.append(node)
    const style = doc.createElement('style')
    style.textContent = '[data-workbench-model-picker]>div{width:100%;min-width:0}[data-workbench-model-picker]>div>button{box-sizing:border-box;width:100%;max-width:none;height:40px;min-height:40px;justify-content:flex-start;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));border-radius:8px;padding:8px 10px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-input,transparent)}[data-workbench-model-picker]>div>button>svg:last-child{margin-left:auto}'
    node.append(style)
    const mount = doc.createElement('div')
    // Wrapper is kept separate so native component unmount does not remove style.
    mount.dataset.workbenchModelPicker = ''
    node.append(mount)
    const abort = new AbortController()
    const controller = createModelPickerDirectory({ value: options.value, loadCatalog: () => loadCatalog({ signal: abort.signal }), onChange: options.onChange, logger })
    const unsubscribeState = typeof options.onCatalogState === 'function'
      ? controller.directory.subscribe(() => { options.onCatalogState(controller.directory.getSnapshot()) })
      : null
    const root = typeof mountPortal === 'function' ? mountPortal(mount) : createRoot(mount)
    let disabled = Boolean(options.disabled)
    let disposed = false
    const t = locale?.bind?.('model')
    if (typeof t !== 'function') { root.unmount(); node.remove(); slot.remove(); throw new Error('宿主模型选择器语言资源尚未就绪') }
    const resolveText = (text) => {
      if (typeof locale?.resolveText === 'function') return locale.resolveText(text)
      if (typeof text === 'string') return text
      const id = locale?.getLocale?.()?.id ?? 'zh'
      return text?.[id] ?? text?.zh ?? text?.en ?? ''
    }
    // DSH 0.3.0 起 ModelSelect 依赖槽位标准属性 useMobile / useDocumentPortal；
    // 优先使用宿主主面板透传的真实 hook，旧版或独立单测环境使用身份稳定的兜底实现。
    const effectiveUseMobile = typeof useMobile === 'function' ? useMobile : () => false
    const FallbackPortal = function WorkbenchFallbackDocumentPortal({ children }) {
      if (typeof createPortal === 'function' && doc?.body) return createPortal(children, doc.body)
      return React.createElement(React.Fragment, null, children)
    }
    const effectiveUseDocumentPortal = typeof useDocumentPortal === 'function'
      ? useDocumentPortal
      : () => FallbackPortal
    function render() {
      if (disposed) return
      root.render(React.createElement(Component, {
        locked: disabled, available: true, directory: controller.directory,
        load: controller.load, select: controller.select, t, resolveText,
        useMobile: effectiveUseMobile,
        useDocumentPortal: effectiveUseDocumentPortal,
        // Label customization is session-scoped; use the native fallback here.
        renderSlot: (_key, _props, opts) => opts?.fallback ?? null,
      }))
    }
    const unsubscribe = slots?.subscribe?.(MODEL_SLOT, () => {
      const next = registeredModelSelect(slots)
      if (next) { Component = next; render() }
    })
    render()
    void controller.load()
    return {
      isMenuOpen() { return !disposed && mount.querySelector('button[aria-haspopup="menu"]')?.getAttribute('aria-expanded') === 'true' },
      update(next = {}) {
        if (Object.hasOwn(next, 'value')) controller.update(next.value)
        if (Object.hasOwn(next, 'disabled')) disabled = Boolean(next.disabled)
        render()
      },
      dispose() {
        if (disposed) return
        disposed = true
        abort.abort()
        unsubscribeState?.()
        unsubscribe?.()
        controller.dispose()
        root.unmount()
        node.remove()
        slot.remove()
        if (previousStyle === null) container.removeAttribute('style')
        else container.setAttribute('style', previousStyle)
      },
    }
  }
}
