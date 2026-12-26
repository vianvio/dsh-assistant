/**
 * Reuse DSH's native WorkspacePicker (`conversation.hero.workspace`) and active
 * directory flow (`conversation.hero.workspace.directoryFlow` — macOS native
 * folder chooser or in-app DirectoryBrowser) inside the isolated workbench UI.
 *
 * Picking a workspace or folder here NEVER switches the active conversation or
 * creates a blank chat session; it only updates the caller's draft path.
 */
const WORKSPACE_PICKER_SLOT = 'conversation.hero.workspace'
const DIRECTORY_FLOW_SLOT = 'conversation.hero.workspace.directoryFlow'
const SYNTHETIC_PREFIX = 'wb-picked:'
let occurrence = 0

const FALLBACK_LABELS = Object.freeze({
  'menu.addWorkspace': '添加工作区…',
  'workspace.defaultName': '默认工作区',
  'picker.loading': '加载中…',
  'folderError.title': '无法打开文件夹',
  'folderError.retry': '重新选择',
  close: '关闭',
  cancel: '取消',
})

const EMPTY_SNAPSHOT = Object.freeze({ phase: 'ready', items: [] })

export function normalizeWorkspacePath(raw) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return ''
  // Windows 盘符根目录如 C:\ 或 C:/ 保留尾部斜杠
  if (/^[a-zA-Z]:[\\/]+$/u.test(s)) return s.slice(0, 2) + s[2]
  return s.length > 1 ? s.replace(/[\\/]+$/u, '') : s
}

export function workspacePathLabel(raw) {
  const norm = normalizeWorkspacePath(raw)
  if (!norm) return ''
  const parts = norm.split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] || norm
}

export function isDefaultExcludedWorkspacePath(raw) {
  const s = String(raw ?? '').trim().replace(/\\/g, '/')
  if (!s) return false
  if (/(?:^|\/)\.(?:assistant-workspace|analysis-workspace|routine-workspace)(?:\/|$)/i.test(s)) return true
  if (/(?:^|\/)(?:\.dsh-worktrees|dsh-assistant\/worktrees)(?:\/|$)/i.test(s)) return true
  return false
}

/** Locate the native WorkspacePicker component without calling its conversation inject. */
export function registeredWorkspacePicker(slots) {
  const entries = slots?.entries?.(WORKSPACE_PICKER_SLOT) ?? []
  return entries.find((entry) => entry.locale === 'workspace' && typeof entry.component === 'function')?.component
    ?? entries.find((entry) => typeof entry.component === 'function')?.component
}

/** Locate the active directory-flow occupant (native OS chooser or in-app browser). */
export function registeredDirectoryFlow(slots) {
  const entries = slots?.entries?.(DIRECTORY_FLOW_SLOT) ?? []
  return entries.find((entry) => typeof entry.component === 'function')
}

export function createWorkspacePickerAdapter({
  getWorkspaces,
  slots,
  registerWorkspace = true,
  excludeWorkspace = null,
  subscribeExclude = null,
  logger = console,
} = {}) {
  const pickedPaths = new Map()
  let cachedRawSnap = null
  let cachedVisibleKey = ''
  let cachedFilteredSnap = EMPTY_SNAPSHOT

  function isExcludedItem(ws) {
    if (!ws) return false
    if (isDefaultExcludedWorkspacePath(ws?.path)) return true
    if (typeof excludeWorkspace === 'function') {
      try {
        if (excludeWorkspace(ws)) return true
      } catch (err) {
        logger.warn?.('dsh-assistant: 过滤工作区条目跳过: ' + (err?.message ?? err))
      }
    }
    return false
  }

  function readRawSnapshot() {
    try {
      const snap = getWorkspaces?.()?.list?.getSnapshot?.()
      if (snap && Array.isArray(snap.items)) return snap
    } catch (err) {
      logger.warn?.('dsh-assistant: 读取工作区列表失败: ' + (err?.message ?? err))
    }
    return EMPTY_SNAPSHOT
  }

  function readSnapshot() {
    const snap = readRawSnapshot()
    if (!snap.items.length) return snap
    const filteredItems = snap.items.filter((ws) => !isExcludedItem(ws))
    if (filteredItems.length === snap.items.length) {
      cachedRawSnap = snap
      cachedVisibleKey = ''
      cachedFilteredSnap = snap
      return snap
    }
    const visibleKey = filteredItems.map((ws) => String(ws?.workspaceId ?? ws?.path ?? '')).join('\0')
    if (cachedRawSnap === snap && cachedVisibleKey === visibleKey && cachedFilteredSnap) {
      return cachedFilteredSnap
    }
    cachedRawSnap = snap
    cachedVisibleKey = visibleKey
    cachedFilteredSnap = { ...snap, items: filteredItems }
    return cachedFilteredSnap
  }

  function subscribeWorkspaces(listener) {
    const cleanups = []
    try {
      const unsub = getWorkspaces?.()?.list?.subscribe?.(listener)
      if (typeof unsub === 'function') cleanups.push(unsub)
    } catch (err) {
      logger.warn?.('dsh-assistant: 订阅工作区列表失败: ' + (err?.message ?? err))
    }
    if (typeof subscribeExclude === 'function') {
      try {
        const unsubEx = subscribeExclude(listener)
        if (typeof unsubEx === 'function') cleanups.push(unsubEx)
      } catch (err) {
        logger.warn?.('dsh-assistant: 订阅工作区隐藏策略失败: ' + (err?.message ?? err))
      }
    }
    return () => {
      for (const fn of cleanups) {
        try { fn() } catch (err) { void err }
      }
    }
  }

  function findByPath(rawPath) {
    const target = normalizeWorkspacePath(rawPath)
    if (!target) return null
    return readRawSnapshot().items.find((w) => normalizeWorkspacePath(w?.path) === target) ?? null
  }

  function resolvePickedPath(workspaceId) {
    if (pickedPaths.has(workspaceId)) {
      const path = pickedPaths.get(workspaceId)
      return { path, workspace: findByPath(path) }
    }
    const ws = readRawSnapshot().items.find((w) => w?.workspaceId === workspaceId) ?? null
    if (ws?.path) return { path: normalizeWorkspacePath(ws.path), workspace: ws }
    if (typeof workspaceId === 'string' && workspaceId.startsWith(SYNTHETIC_PREFIX)) {
      const path = normalizeWorkspacePath(workspaceId.slice(SYNTHETIC_PREFIX.length))
      return { path, workspace: null }
    }
    return { path: '', workspace: null }
  }

  async function adoptDirectory({ path }) {
    const clean = normalizeWorkspacePath(path)
    if (!clean) throw new Error('未选择有效目录')
    const existing = findByPath(clean)
    if (existing) return existing

    const syntheticId = SYNTHETIC_PREFIX + clean
    const workspaces = getWorkspaces?.()
    if (registerWorkspace && typeof workspaces?.create === 'function') {
      try {
        const created = await workspaces.create({ path: clean })
        if (created?.workspaceId) {
          pickedPaths.set(created.workspaceId, normalizeWorkspacePath(created.path || clean))
          return created
        }
      } catch (err) {
        // Selected folder may not yet be eligible or may alias an existing symlink:
        // preserve the picked path cleanly instead of blocking the user.
        logger.warn?.('dsh-assistant: 注册 DSH 工作区回退为直接路径: ' + (err?.message ?? err))
      }
    }
    pickedPaths.set(syntheticId, clean)
    return {
      workspaceId: syntheticId,
      path: clean,
      title: workspacePathLabel(clean),
      sessionIds: [],
    }
  }

  function hasDirectoryFlow() {
    return Boolean(registeredDirectoryFlow(slots))
  }

  function subscribeDirectoryFlow(listener) {
    const unsub = slots?.subscribe?.(DIRECTORY_FLOW_SLOT, listener)
    return typeof unsub === 'function' ? unsub : () => {}
  }

  return {
    readSnapshot,
    subscribeWorkspaces,
    findByPath,
    resolvePickedPath,
    adoptDirectory,
    hasDirectoryFlow,
    subscribeDirectoryFlow,
  }
}

export function createWorkbenchWorkspacePicker({
  React,
  createRoot,
  mountPortal,
  slots,
  locale,
  getWorkspaces,
  renderFactorySlot,
  excludeWorkspace = null,
  subscribeExclude = null,
  logger = console,
}) {
  const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React

  function folderSvg(open, isAdd) {
    if (isAdd) {
      return React.createElement('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, React.createElement('path', { d: 'M12 5v14M5 12h14' }))
    }
    return React.createElement('svg', {
      width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    }, React.createElement('path', {
      d: open
        ? 'M5 19a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4l2 2h9a2 2 0 0 1 2 2v1M5 19h14a2 2 0 0 0 1.94-1.51l1.5-6A2 2 0 0 0 20.5 9H7.5a2 2 0 0 0-1.94 1.51L4 17a2 2 0 0 0 1 2z'
        : 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
    }))
  }

  function chevronSvg() {
    return React.createElement('svg', {
      width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      style: { marginLeft: 'auto', opacity: 0.65, flex: 'none' },
    }, React.createElement('path', { d: 'M6 9l6 6 6-6' }))
  }

  return function mountWorkspacePicker(container, options = {}) {
    let PickerComponent = registeredWorkspacePicker(slots)
    if (!PickerComponent) throw new Error('宿主项目选择器尚未就绪')

    const doc = container.ownerDocument
    const previousStyle = container.getAttribute('style')
    const mode = options.mode === 'add' ? 'add' : 'single'
    const registerWorkspace = options.registerWorkspace !== undefined ? Boolean(options.registerWorkspace) : mode === 'single'

    Object.assign(container.style, {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'stretch',
      flexShrink: '0',
      minWidth: '0',
    })

    const node = doc.createElement('div')
    node.dataset.workbenchWorkspacePicker = mode
    node.style.cssText = mode === 'add' ? 'display:inline-flex;min-width:0;' : 'width:100%;min-width:0;'

    const slot = doc.createElement('slot')
    slot.style.cssText = mode === 'add'
      ? 'display:inline-flex;min-height:28px;flex:none;'
      : 'display:block;width:100%;min-height:36px;flex:none;'

    const name = 'workbench-workspace-picker-' + (++occurrence)
    const shadow = container.getRootNode()
    if (shadow?.host) {
      slot.name = name
      node.slot = name
      shadow.host.append(node)
      container.append(slot)
    } else {
      container.append(node)
    }

    const style = doc.createElement('style')
    style.textContent = [
      '[data-workbench-workspace-picker="single"]>div{width:100%;min-width:0}',
      '[data-workbench-workspace-picker] button.wb-ws-trigger{box-sizing:border-box;display:inline-flex;align-items:center;gap:7px;font-family:inherit;cursor:pointer;transition:background-color .12s,border-color .12s;color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28))}',
      '[data-workbench-workspace-picker="single"] button.wb-ws-trigger{width:100%;height:36px;padding:0 10px;border-radius:8px;font-size:13px;font-weight:500}',
      '[data-workbench-workspace-picker="add"] button.wb-ws-trigger{height:28px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:500}',
      '[data-workbench-workspace-picker] button.wb-ws-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}',
      '[data-workbench-workspace-picker] button.wb-ws-trigger[aria-expanded="true"]{border-color:var(--dsw-alias-state-business-primary,#4c8dff);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}',
      '[data-workbench-workspace-picker] button.wb-ws-trigger:disabled{opacity:.45;cursor:not-allowed}',
      '[data-workbench-workspace-picker] .wb-ws-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    ].join('')
    node.append(style)

    const mount = doc.createElement('div')
    mount.dataset.workbenchWorkspacePicker = mode
    node.append(mount)

    const adapter = createWorkspacePickerAdapter({
      getWorkspaces,
      slots,
      registerWorkspace,
      excludeWorkspace: typeof options.excludeWorkspace === 'function' ? options.excludeWorkspace : excludeWorkspace,
      subscribeExclude: typeof options.subscribeExclude === 'function' ? options.subscribeExclude : subscribeExclude,
      logger,
    })
    const rawBind = locale?.bind?.('workspace')
    const t = (key, params) => {
      if (typeof rawBind === 'function') {
        const res = rawBind(key, params)
        if (res && res !== key) return res
      }
      return FALLBACK_LABELS[key] ?? key
    }

    const root = typeof mountPortal === 'function' ? mountPortal(mount) : createRoot(mount)
    let currentValue = normalizeWorkspacePath(options.value)
    let disabled = Boolean(options.disabled)
    let placeholder = options.placeholder || (mode === 'add' ? '选择项目' : '选择项目目录')
    let ariaLabel = options.ariaLabel || placeholder
    let disposed = false
    let menuOpenRef = false

    function Bridge({ Picker, value, isDisabled, placeholderText, labelAria }) {
      const [open, setOpen] = useState(false)
      const anchorRef = useRef(null)

      useEffect(() => { menuOpenRef = open }, [open])

      const useWorkspaces = useCallback((selector) => {
        const snap = useSyncExternalStore(adapter.subscribeWorkspaces, adapter.readSnapshot, adapter.readSnapshot)
        return selector(snap)
      }, [])

      const useDirectoryFlow = useCallback((selector) => {
        const available = useSyncExternalStore(adapter.subscribeDirectoryFlow, adapter.hasDirectoryFlow, adapter.hasDirectoryFlow)
        return selector(available)
      }, [])

      const snapshot = useWorkspaces((s) => s)
      const matched = mode === 'single' && value
        ? snapshot.items.find((w) => normalizeWorkspacePath(w?.path) === value)
        : undefined
      const selectedId = matched?.workspaceId
      const displayLabel = mode === 'add'
        ? placeholderText
        : (matched?.title || workspacePathLabel(value) || placeholderText)

      const renderSlot = useCallback((slotName, ownerProps) => {
        const entry = registeredDirectoryFlow(slots)
        if (!entry || typeof entry.component !== 'function') return null
        const injected = typeof entry.inject === 'function' ? entry.inject() : (entry.inject ?? {})
        // DSH 0.3.0 起 directoryFlow 占位组件（DirectoryFlowOutlet）通过 renderFactorySlot('directory.browser', ...)
        // 委托给宿主工厂渲染原生/Web 目录选择器，需原样透传主面板的 renderFactorySlot（配合 mountPortal 保留宿主上下文）。
        return React.createElement(entry.component, {
          ...injected,
          ...ownerProps,
          ...(typeof renderFactorySlot === 'function' ? { renderFactorySlot } : {}),
        })
      }, [])

      const handlePick = useCallback((workspaceId) => {
        setOpen(false)
        const { path, workspace } = adapter.resolvePickedPath(workspaceId)
        if (!path) return
        if (mode === 'single') currentValue = path
        options.onChange?.(path, workspace)
        if (mode === 'single') render()
      }, [])

      return React.createElement(React.Fragment, null,
        React.createElement('button', {
          ref: anchorRef,
          type: 'button',
          className: 'wb-ws-trigger',
          disabled: isDisabled,
          title: mode === 'single' ? (value || placeholderText) : placeholderText,
          'aria-label': labelAria,
          'aria-haspopup': 'menu',
          'aria-expanded': String(open),
          onClick: () => setOpen((prev) => !prev),
        },
          folderSvg(Boolean(mode === 'single' && value), mode === 'add'),
          React.createElement('span', { className: 'wb-ws-label' }, displayLabel),
          chevronSvg(),
        ),
        React.createElement(Picker, {
          open,
          anchorRef,
          useWorkspaces,
          selectedId,
          onPick: handlePick,
          onClose: () => setOpen(false),
          createWorkspace: adapter.adoptDirectory,
          useDirectoryFlow,
          renderSlot,
          t,
        }),
      )
    }

    function render() {
      if (disposed) return
      root.render(React.createElement(Bridge, {
        Picker: PickerComponent,
        value: currentValue,
        isDisabled: disabled,
        placeholderText: placeholder,
        labelAria: ariaLabel,
      }))
    }

    const unsubscribe = slots?.subscribe?.(WORKSPACE_PICKER_SLOT, () => {
      const next = registeredWorkspacePicker(slots)
      if (next) { PickerComponent = next; render() }
    })

    render()

    return {
      isMenuOpen() { return !disposed && menuOpenRef },
      update(next = {}) {
        if (Object.hasOwn(next, 'value')) currentValue = normalizeWorkspacePath(next.value)
        if (Object.hasOwn(next, 'disabled')) disabled = Boolean(next.disabled)
        if (Object.hasOwn(next, 'placeholder')) placeholder = next.placeholder || placeholder
        render()
      },
      dispose() {
        if (disposed) return
        disposed = true
        menuOpenRef = false
        unsubscribe?.()
        root.unmount()
        node.remove()
        slot.remove()
        if (previousStyle === null) container.removeAttribute('style')
        else container.setAttribute('style', previousStyle)
      },
    }
  }
}
