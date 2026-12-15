/**
 * workbench-view —— 工作台 v2.1 交互优先生产界面。
 *
 * 装配契约：
 *   mountWorkbench(element, { openSession, mountModelSelector }) -> dispose
 *
 * 设计纪律：
 *  - 用空间布局、状态色、图标、直接操作与渐进披露表达信息，杜绝说明性文案堆砌与内部工程术语。
 *  - 全部状态以宿主 HTTP 为准；全部 DOM 以 textContent 创建，杜绝 innerHTML；样式隔离在 ShadowRoot。
 */

import {
  appendReference,
  bundleText,
  formatClock,
  formatDateTime,
  makeSelectionReference,
  referenceKey,
  removeReference,
  textOf,
} from './workbench-references.js?v=0.7.4-v2'
import { createMemoryGraphView } from './workbench-graph-view.js?v=0.8.1-v4'
import {
  CREATE_MATERIAL_KINDS,
  DENSITY_OPTIONS,
  MATERIAL_KINDS,
  RELATED_MATTER_LINK_LABELS,
  REQUEST_STATUS_LABELS,
  ROLE_LABELS,
  STAGE1_EFFORT_OPTIONS,
  STAGE2_EFFORT_OPTIONS,
  TRIGGER_LABELS,
  attentionCopy,
  authorityMeta,
  buildMatterSnapshotBuckets,
  claimAuthoritySummary,
  claimKindLabel,
  claimStatusMeta,
  cleanEpisodeSummary,
  deriveMilestoneHeadline,
  formatClaimValue,
  formatDuration,
  formatPercent,
  formatTokens,
  groupContestedClaims,
  humanizeAttribute,
  humanizeClaim,
  materialDraft,
  materialPatch,
  matterStatusMeta,
  relationKindLabel,
  resolveMatterMilestones,
  resolveRelatedMatters,
  verificationStateOf,
  workspaceReference,
} from './workbench-workspace-view.js?v=0.11.0-v8'

export const WORKBENCH_BASE = '/plugins/dsh-assistant/workbench'

const SEARCH_DEBOUNCE_MS = 260
const TOAST_MS = 3200
const EVENT_RETRY_MS = 2500

const ICONS = Object.freeze({
  sparkle: 'M12 3l1.8 5.4L19.2 10l-5.4 1.8L12 17.2l-1.8-5.4L4.8 10l5.4-1.8L12 3z',
  search: 'M21 21l-4.35-4.35M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14z',
  sync: 'M21 12a9 9 0 0 1-15.4 6.36M3 12a9 9 0 0 1 15.4-6.36M21 5v5h-5M3 19v-5h5',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  check: 'M20 6L9 17l-5-5',
  quote: 'M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4-4 4 M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4-4 4',
  locate: 'M4 6h16M4 12h10M4 18h14',
  layers: 'M12 2L2 7l10 5 10-5-10-5z M2 17l10 5 10-5 M2 12l10 5 10-5',
  merge: 'M6 3v6a6 6 0 0 0 6 6h6 M18 3v6a6 6 0 0 1-6 6 M15 18l3-3-3-3',
  graph: 'M12 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M5 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M19 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M11 8l-5 7 M13 8l5 7 M7 17h10',
  edit: 'M12 20h9 M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z',
  plus: 'M12 5v14M5 12h14',
  send: 'M12 19V5M5 12l7-7 7 7',
  clip: 'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
  mic: 'M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z M19 10v2a7 7 0 0 1-14 0v-2 M12 19v4M8 23h8',
  chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  copy: 'M9 9h10v10H9z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  arrowUpRight: 'M7 17L17 7M7 7h10v10',
  archive: 'M21 8v13H3V8M1 3h22v5H1zM10 12h4',
  close: 'M18 6L6 18M6 6l12 12',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M12 6v6l4 2',
  alert: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 17h.01',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  trash: 'M3 6h18 M8 6V4h8v2 M19 6l-1 14H6L5 6 M10 11v6 M14 11v6',
  repeat: 'M17 1l4 4-4 4 M3 11V9a4 4 0 0 1 4-4h14 M7 23l-4-4 4-4 M21 13v2a4 4 0 0 1-4 4H3',
  play: 'M5 3l14 9-14 9V3z',
  pause: 'M6 4h4v16H6z M14 4h4v16h-4z',
  undo: 'M3 7v6h6 M21 17a9 9 0 0 0-15-6.7L3 13',
  arrowDown: 'M12 5v14M5 12l7 7 7-7',
  chevronDown: 'M6 9l6 6 6-6',
  chevronLeft: 'M15 18l-6-6 6-6',
  chevronRight: 'M9 18l6-6-6-6',
  maximize: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
})

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = String(value)
    else if (key === 'dataset') Object.assign(node.dataset, value)
    else if (key === 'style') Object.assign(node.style, value)
    else if (key === 'attrs') {
      for (const [name, attr] of Object.entries(value)) {
        if (attr !== null && attr !== undefined) node.setAttribute(name, String(attr))
      }
    } else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value)
    } else if (key in node && key !== 'list' && key !== 'type') {
      try { node[key] = value } catch (err) { node.setAttribute(key, String(value)); void err }
    } else {
      node.setAttribute(key, value === true ? '' : String(value))
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function svgIcon(pathD, size = 14) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.85')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', pathD)
  svg.append(path)
  return svg
}

function opId(prefix = 'op') {
  try {
    if (globalThis.crypto?.randomUUID) return `${prefix}:${globalThis.crypto.randomUUID()}`
  } catch (err) { void err }
  return `${prefix}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

function arr(v) { return Array.isArray(v) ? v : [] }

export function mountWorkbench(element, options = {}) {
  if (!(element instanceof Element)) throw new TypeError('mountWorkbench 需要宿主元素')
  const openSession = typeof options.openSession === 'function' ? options.openSession : null
  const mountModelSelector = typeof options.mountModelSelector === 'function' ? options.mountModelSelector : null
  const mountWorkspacePicker = typeof options.mountWorkspacePicker === 'function' ? options.mountWorkspacePicker : null
  const deepshareRpc = typeof options.deepshareRpc === 'function' ? options.deepshareRpc : null
  const bridge = options.bridge ?? null

  const host = document.createElement('div')
  host.style.cssText = 'display:block;width:100%;height:100%;min-width:0;min-height:420px;'
  const shadow = host.attachShadow({ mode: 'open' })

  const link = document.createElement('link')
  link.rel = 'stylesheet'
  try {
    link.href = new URL('./workbench.css?v=0.14.0-v17', import.meta.url).href
  } catch (err) {
    link.href = './workbench.css?v=0.14.0-v17'
    void err
  }
  link.addEventListener?.('load', () => {
    try { memoryGraphInstance?.refreshTheme?.() } catch (err) { void err }
  })
  shadow.append(link)

  // 同步 DSH 宿主真实主题（body[data-ds-dark-theme]），避免与系统 prefers-color-scheme 分叉
  const syncHostTheme = () => {
    const body = typeof document !== 'undefined' ? document.body : null
    if (!body) return
    const darkAttr = Boolean(body.hasAttribute?.('data-ds-dark-theme') || document.documentElement?.hasAttribute?.('data-ds-dark-theme'))
    const hasDshTheme = darkAttr
      || (typeof getComputedStyle === 'function' && Boolean(getComputedStyle(body).getPropertyValue('--dsw-alias-bg-base')?.trim()))
    if (hasDshTheme) {
      host.dataset.theme = darkAttr ? 'dark' : 'light'
    } else if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      host.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    }
    try { memoryGraphInstance?.refreshTheme?.() } catch (err) { void err }
  }
  syncHostTheme()
  let themeObserver = null
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
    try {
      themeObserver = new MutationObserver(() => syncHostTheme())
      themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
      if (document.documentElement) {
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
      }
    } catch (err) { void err }
  }
  let themeMediaQuery = null
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
      themeMediaQuery.addEventListener?.('change', syncHostTheme)
    } catch (err) { void err }
  }

  const state = {
    disposed: false,
    snapshot: null,
    loading: true,
    loadError: '',
    page: 'today', // 'today' | 'attention' | 'tickets' | 'matters' | 'matter' | 'memory' | 'sources'
    // 今日 Todo 三分区工作台状态
    todoQuickTitle: '',
    todoQuickPriority: 1,
    todoQuickAsTemplate: false,
    todoEditingId: null,
    todoEditDraft: { title: '', summary: '', priority: 1 },
    todoShowSnoozed: false,
    todoDoneExpanded: null, // null = 无未读新发现时默认折叠，有未读新发现时自动展开；boolean = 用户手动切换
    todoLastUnreadFindings: 0,
    todoShowAllDone: false,
    todoProgressFilter: 'all', // 'all' | 'triage' | 'healthy'
    todoProgressChannel: 'all', // 'all' | 'ticket' | 'session' | 'external'
    todoProgressWorkspace: 'all',
    todoHealthyExpanded: false,
    todoCallbackOpenIds: new Set(),
    todoReportOpenIds: new Set(),
    todoQuickProgressOpen: false,
    todoQuickProgressDraft: { title: '', summary: '', externalRef: '' },
    focusedTodoId: null,
    // 执行编排（高并发工单分诊）状态
    ticketFilter: 'triage', // 'triage' | 'healthy' | 'archived' | 'all'
    ticketWorkspace: 'all',
    ticketQuery: '',
    selectedTickets: new Set(),
    expandedTickets: new Set(),
    replyingTicketId: null,
    replyDrafts: {},
    replyModes: {}, // ticketId -> 'queue' | 'steer'
    briefingHealthyExpanded: false,
    focusedTicketId: null,
    ticketCreateOpen: false,
    ticketCreateDraft: { workspacePath: '', title: '', objective: '', writeIntent: 'write', isolationMode: 'auto' },
    memoryTab: 'people', // 'people' | 'domains' | 'rules' | 'stances'
    memoryMergeOpen: false,
    matterId: null,
    matterDetail: null,
    matterLoading: false,
    matterError: '',
    // 事情详情页脉络交互态
    matterTimelineOrder: 'desc', // 'desc' 最新优先 | 'asc' 从早到晚
    matterShowAllTimelineNodes: false, // 默认仅看关键里程碑，可切换全部记录
    matterEntityFilter: null, // null | { kind: 'person' | 'source' | 'matter', id, label }
    matterExpandedNodes: new Set(),
    matterExpandedSummaries: new Set(),
    matterHighlightNodeId: null,
    matterShowAllSnapshot: false,
    matterPerspectivesOpen: false,
    density: 'comfortable',
    // 初次配置状态（一次性弹窗，完成后收进设置）
    onboardingAutoPrompted: false,
    onboardingDraft: {
      assistantWorkspacePath: null,
      excludeAssistantWorkspace: true,
      workspacePaths: null,
      recordingEnabled: null,
      showBizInput: false,
    },
    // 事情筛选与联动
    filterDomain: 'all',
    filterStatus: 'open', // 'open' | 'resolved' | 'all'
    filterContestedOnly: false,
    filterAttentionOnly: false,
    filterText: '',
    highlightMatterId: null,
    selectedMergeMatters: new Set(),
    mergeTargetId: '',
    // 此刻关注交互态
    expandedInterpretations: new Set(),
    loadingInterpretations: new Set(),
    // 全局检索
    searchQuery: '',
    searchOpen: false,
    searchLoading: false,
    searchResult: null,
    searchError: '',
    // 引用与对话侧栏
    references: [],
    draftQuestion: '',
    railOpen: bridge ? Boolean(bridge.isRailOpen?.()) : false,
    // 记忆图谱状态
    graphData: null,
    graphLoading: false,
    graphError: '',
    graphFocusNodeId: null,
    // 弹窗与设置分页
    modal: null, // null | { kind: 'onboarding' | 'settings' | 'ops' | 'rsi' | 'binding' | 'editor' | 'graph' | 'preview', ... }
    settingsTab: 'workspace', // 'workspace' | 'voice' | 'model'
    settingsAdvancedOpen: false,
    settingsDeferredRefresh: false,
    sessionsList: null,
    sessionsLoading: false,
    settingsDraft: null,
    opsDraft: null,
    rsiAutoPromptedDays: new Set(),
    dismissedRemoteAsrAlertKey: '',
    // 实时转录可视区与历史录音逐字稿状态
    liveTranscriptOpen: false,
    liveAudioRevision: 0,
    liveTranscript: {
      loading: false,
      loaded: false,
      error: '',
      isListeningLive: false,
      activeStreams: [],
      providers: [],
      arbiter: null,
      asrWorker: null,
      segments: [],
      filterProvider: 'all', // 'all' | providerId | `stream:${streamId}`
      sinceMinutes: 120,
      query: '',
      autoScroll: true,
      unreadCount: 0,
      lastUpdatedAt: null,
    },
    expandedRecordingIds: new Set(),
    recordingTranscripts: new Map(), // sourceId -> { loading, error, data }
    // 实时现场上下文（会议副驾驶）与声纹主动学习标注状态
    liveContext: null,
    voiceprints: {
      loaded: false,
      loading: false,
      error: '',
      enabled: true,
      profiles: [],
      pending: [],
      stats: { ownerRegistered: false, activeProfiles: 0, ignoredProfiles: 0, pendingCount: 0 },
    },
    vpDrawerExpanded: false,
    vpDrawerIndex: 0,
    vpToolsOpen: false,
    vpShowAllPending: false,
    vpProfilesExpanded: false,
    vpDrafts: {}, // pendingId -> { personName, relationToOwner }
    adoptedOralKeys: new Set(),
    infra: null,
    infraLoading: false,
    busy: {},
    toastText: '',
  }

  let eventAbort = null
  let searchTimer = null
  let refSaveTimer = null
  let interactionTimer = null
  let toastTimer = null
  let livePollTimer = null
  let liveFetchInFlight = false
  let liveFetchQueued = false
  let liveContextInFlight = false
  let voiceprintsInFlight = false
  let drawerTranscriptView = null
  let embeddedTranscriptView = null
  const pendingInteractions = []
  const trackedImpressions = new Set()
  let mountedPickers = []
  let pendingModalMounts = []
  let pendingSelectionRef = null
  let memoryGraphInstance = null
  let memoryGraphMountEl = null
  let lastRenderedPage = null
  let lastModalViewKey = ''
  let activeVpAudioEl = null
  let sourcesShell = null
  let vpCenterDirty = false
  let recordingsDirty = false

  function walkElements(rootNode, visit) {
    if (!rootNode) return
    if (rootNode.nodeType === 1) {
      if (visit(rootNode) === false) return
    }
    const kids = rootNode.children
    if (!kids) return
    for (let i = 0; i < kids.length; i += 1) {
      walkElements(kids[i], visit)
    }
  }

  function findFirstEl(rootNode, pred) {
    let found = null
    walkElements(rootNode, (node) => {
      if (pred(node)) {
        found = node
        return false
      }
    })
    return found
  }

  function getActiveElInside(container) {
    if (!container) return null
    const candidates = [shadow?.activeElement, typeof document !== 'undefined' ? document.activeElement : null]
    for (const cand of candidates) {
      if (cand && cand.nodeType === 1 && container.contains?.(cand)) return cand
    }
    return null
  }

  function focusKeyOf(node) {
    if (!node || node.nodeType !== 1) return ''
    const ds = node.dataset ?? {}
    if (ds.focusKey) return `fk:${ds.focusKey}`
    if (ds.vpInputName) return `vpn:${ds.vpInputName}`
    if (ds.vpInputRelation) return `vpr:${ds.vpInputRelation}`
    if (ds.remoteAsrDshPairInput) return 'ra:dshPair'
    if (ds.remoteAsrTransportSelect) return 'ra:transport'
    const tag = String(node.tagName || '').toUpperCase()
    const aria = node.getAttribute?.('aria-label') || ''
    const ph = node.getAttribute?.('placeholder') || ''
    const type = node.getAttribute?.('type') || ''
    const name = node.getAttribute?.('name') || ''
    if (aria || name || ph) return `attr:${tag}:${type}:${name}:${aria}:${ph}`
    return ''
  }

  function captureFocusSnapshot(container) {
    const active = getActiveElInside(container)
    if (!active) return null
    const key = focusKeyOf(active)
    if (!key) return null
    let selectionStart = null
    let selectionEnd = null
    let selectionDirection = null
    try {
      if (typeof active.selectionStart === 'number') selectionStart = active.selectionStart
      if (typeof active.selectionEnd === 'number') selectionEnd = active.selectionEnd
      if (typeof active.selectionDirection === 'string') selectionDirection = active.selectionDirection
    } catch (err) { void err }
    return { key, selectionStart, selectionEnd, selectionDirection }
  }

  function restoreFocusSnapshot(container, snap) {
    if (!container || !snap?.key) return false
    const matched = findFirstEl(container, (node) => focusKeyOf(node) === snap.key)
    if (!matched || typeof matched.focus !== 'function') return false
    try {
      matched.focus({ preventScroll: true })
    } catch (err) {
      try { matched.focus() } catch (e2) { void e2 }
      void err
    }
    if (snap.selectionStart !== null && snap.selectionEnd !== null && typeof matched.setSelectionRange === 'function') {
      try {
        matched.setSelectionRange(snap.selectionStart, snap.selectionEnd, snap.selectionDirection || undefined)
      } catch (err) { void err }
    }
    return true
  }

  function isTrackedScrollClass(cls) {
    if (!cls) return false
    const parts = String(cls).split(/\s+/)
    return parts.includes('wb-dialog-body')
      || parts.includes('wb-vp-drawer-pane')
      || parts.includes('wb-transcript-feed')
      || parts.includes('wb-rec-transcript')
  }

  function captureScrollPositions(container) {
    const entries = []
    if (!container) return entries
    let bodyIdx = 0
    let paneIdx = 0
    walkElements(container, (node) => {
      const st = Number(node.scrollTop || 0)
      const sl = Number(node.scrollLeft || 0)
      const dsKey = node.dataset?.scrollKey || ''
      const cls = String(node.className || '')
      const isDialogBody = cls.split(/\s+/).includes('wb-dialog-body')
      if (dsKey) {
        if (st > 0 || sl > 0) entries.push({ kind: 'key', key: dsKey, scrollTop: st, scrollLeft: sl })
      } else if (isDialogBody) {
        if (st > 0 || sl > 0) entries.push({ kind: 'dialogBody', idx: bodyIdx, scrollTop: st, scrollLeft: sl })
        bodyIdx += 1
      } else if (isTrackedScrollClass(cls)) {
        if (st > 0 || sl > 0) entries.push({ kind: 'cls', cls, idx: paneIdx, scrollTop: st, scrollLeft: sl })
        paneIdx += 1
      }
    })
    return entries
  }

  function restoreScrollPositions(container, entries) {
    if (!container || !entries?.length) return
    const byKey = new Map()
    const byBodyIdx = new Map()
    const byClsIdx = new Map()
    for (const e of entries) {
      if (e.kind === 'key') byKey.set(e.key, e)
      else if (e.kind === 'dialogBody') byBodyIdx.set(e.idx, e)
      else if (e.kind === 'cls') byClsIdx.set(`${e.cls}:${e.idx}`, e)
    }
    let bodyIdx = 0
    let paneIdx = 0
    walkElements(container, (node) => {
      const dsKey = node.dataset?.scrollKey || ''
      const cls = String(node.className || '')
      const isDialogBody = cls.split(/\s+/).includes('wb-dialog-body')
      let hit = null
      if (dsKey) {
        hit = byKey.get(dsKey) ?? null
      } else if (isDialogBody) {
        hit = byBodyIdx.get(bodyIdx) ?? null
        bodyIdx += 1
      } else if (isTrackedScrollClass(cls)) {
        hit = byClsIdx.get(`${cls}:${paneIdx}`) ?? null
        paneIdx += 1
      }
      if (hit) {
        node.scrollTop = hit.scrollTop
        if (hit.scrollLeft > 0) node.scrollLeft = hit.scrollLeft
      }
    })
  }

  function isContainerAudioPlaying(container) {
    if (!container) return false
    let playing = false
    walkElements(container, (node) => {
      if (String(node.tagName || '').toUpperCase() === 'AUDIO') {
        if (node.dataset?.vpPlaying === 'true' || (node.paused === false && node.ended !== true)) {
          playing = true
          return false
        }
      }
    })
    return playing
  }

  function isContainerInputFocused(container) {
    const active = getActiveElInside(container)
    if (!active) return false
    const tag = String(active.tagName || '').toUpperCase()
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
  }

  function isVoiceprintInteractiveProtected(container) {
    return isContainerAudioPlaying(container) || isContainerInputFocused(container)
  }

  function disposeMemoryGraph() {
    try { memoryGraphInstance?.dispose?.() } catch (err) { void err }
    memoryGraphInstance = null
    memoryGraphMountEl = null
  }

  function disposePickers() {
    for (const handle of mountedPickers) {
      try { handle?.dispose?.() } catch (err) { void err }
    }
    mountedPickers = []
  }

  function hasOpenNativeMenu() {
    return mountedPickers.some((h) => {
      try { return Boolean(h?.isMenuOpen?.()) } catch (err) { void err; return false }
    })
  }

  function pathBase(p) {
    const clean = textOf(p).replace(/[\\/]+$/u, '')
    if (!clean) return ''
    const parts = clean.split(/[\\/]/u).filter(Boolean)
    return parts[parts.length - 1] || clean
  }

  function renderSingleDirectoryField({ value, placeholder, ariaLabel, registerWorkspace = true, onChange }) {
    const fallbackInput = () => el('input', {
      class: 'wb-input is-mono',
      value: textOf(value),
      placeholder: placeholder || '/path/to/directory',
      attrs: ariaLabel ? { 'aria-label': ariaLabel } : undefined,
      onInput: (e) => onChange(e.target.value),
    })
    if (!mountWorkspacePicker) return fallbackInput()

    const slotBox = el('div', {})
    const caption = el('p', {
      class: 'wb-path-caption',
      text: textOf(value),
      attrs: { title: textOf(value) },
    })
    caption.hidden = !textOf(value)
    pendingModalMounts.push(() => {
      try {
        const handle = mountWorkspacePicker(slotBox, {
          value: textOf(value),
          placeholder: placeholder || '选择项目目录',
          ariaLabel: ariaLabel || '选择项目目录',
          mode: 'single',
          registerWorkspace,
          onChange: (nextPath) => {
            onChange(nextPath)
            caption.textContent = textOf(nextPath)
            caption.setAttribute('title', textOf(nextPath))
            caption.hidden = !textOf(nextPath)
          },
        })
        if (handle) mountedPickers.push(handle)
      } catch (err) {
        void err
        slotBox.replaceChildren(fallbackInput())
        caption.hidden = true
      }
    })
    return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0' } }, slotBox, caption)
  }

  function renderMultiDirectoryField({ textValue, onChangeText, placeholder, ariaLabel, rows = '2' }) {
    const fallbackTextarea = () => el('textarea', {
      class: 'wb-textarea is-mono',
      rows,
      value: textOf(textValue),
      placeholder: placeholder || '/Users/.../project（每行一个）',
      attrs: ariaLabel ? { 'aria-label': ariaLabel } : undefined,
      onInput: (e) => onChangeText(e.target.value),
    })
    if (!mountWorkspacePicker) return fallbackTextarea()

    const paths = textOf(textValue).split('\n').map((s) => s.trim()).filter(Boolean)
    const addSlot = el('div', { style: { display: 'inline-flex' } })
    const container = el('div', { class: 'wb-dir-chips' },
      ...paths.map((p) => el('span', { class: 'wb-dir-chip', attrs: { title: p } },
        svgIcon(ICONS.folder, 12),
        el('span', { text: pathBase(p) }),
        el('button', {
          type: 'button',
          text: '×',
          attrs: { 'aria-label': `移除 ${pathBase(p)}` },
          onClick: () => {
            const next = paths.filter((x) => x !== p)
            onChangeText(next.join('\n'))
            renderModal()
          },
        }),
      )),
      addSlot,
    )
    pendingModalMounts.push(() => {
      try {
        const handle = mountWorkspacePicker(addSlot, {
          mode: 'add',
          registerWorkspace: false,
          placeholder: placeholder || '添加目录',
          ariaLabel: ariaLabel || '添加目录',
          onChange: (pickedPath) => {
            const clean = textOf(pickedPath).replace(/\/+$/u, '')
            if (!clean) return
            const cur = textOf(textValue).split('\n').map((s) => s.trim()).filter(Boolean)
            if (!cur.some((x) => x.replace(/\/+$/u, '') === clean)) {
              cur.push(clean)
              onChangeText(cur.join('\n'))
            }
            renderModal()
          },
        })
        if (handle) mountedPickers.push(handle)
      } catch (err) {
        void err
        container.replaceChildren(fallbackTextarea())
      }
    })
    return container
  }

  // ── 根 DOM 骨架 ──
  const root = el('div', { class: 'wb-root', dataset: { density: state.density } })
  const headerEl = el('header', { class: 'wb-header' })
  const searchPanelEl = el('section', { class: 'wb-search-panel', hidden: true, attrs: { 'aria-label': '搜索结果' } })
  const mainEl = el('main', { class: 'wb-main' })
  const transcriptDrawerEl = el('aside', {
    class: 'wb-transcript-drawer',
    hidden: true,
    attrs: { role: 'complementary', 'aria-label': '实时转录' },
  })
  const overlayEl = el('div', { class: 'wb-overlay', hidden: true })
  const selPopEl = el('button', { class: 'wb-selection-pop', type: 'button', hidden: true, text: '+ 引用选中文字' })
  const toastEl = el('div', { class: 'wb-toast', hidden: true, attrs: { role: 'status', 'aria-live': 'polite' } })

  root.append(headerEl, searchPanelEl, mainEl, transcriptDrawerEl, overlayEl, selPopEl, toastEl)
  shadow.append(root)
  element.replaceChildren(host)

  const tz = () => state.snapshot?.settings?.timezone || 'Asia/Shanghai'
  const settings = () => state.snapshot?.settings ?? {}

  function toast(msg, { actionLabel = '', onAction = null, durationMs = null } = {}) {
    state.toastText = String(msg ?? '')
    if (!state.toastText) {
      toastEl.hidden = true
      toastEl.replaceChildren()
      return
    }
    if (actionLabel && typeof onAction === 'function') {
      toastEl.replaceChildren(
        el('span', { text: state.toastText }),
        el('button', {
          class: 'wb-toast-action',
          type: 'button',
          text: actionLabel,
          onClick: () => {
            if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
            toastEl.hidden = true
            state.toastText = ''
            void Promise.resolve(onAction()).catch((err) => { void err })
          },
        }),
      )
    } else {
      toastEl.textContent = state.toastText
    }
    toastEl.hidden = false
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastEl.hidden = true
      state.toastText = ''
    }, durationMs ?? (actionLabel ? 5500 : TOAST_MS))
  }

  async function api(route, { method = 'GET', body, signal } = {}) {
    const res = await fetch(`${WORKBENCH_BASE}${route}`, {
      method,
      cache: 'no-store',
      signal,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch (err) { data = { raw: text }; void err }
    if (!res.ok) {
      const err = new Error(data?.error?.message || `HTTP ${res.status}`)
      err.code = data?.error?.code || `HTTP_${res.status}`
      err.status = res.status
      err.details = data?.error?.details
      throw err
    }
    return data
  }

  function trackInteraction(ev) {
    if (!ev || !ev.kind || state.disposed) return
    pendingInteractions.push({ origin: 'user', ...ev })
    if (interactionTimer) return
    interactionTimer = setTimeout(() => {
      interactionTimer = null
      if (state.disposed || !pendingInteractions.length) return
      const batch = pendingInteractions.splice(0, 40)
      void api('/interactions', { method: 'POST', body: { events: batch } }).catch((err) => { void err })
    }, 600)
  }

  function openRsiModal(reviewOverride = null, { autoPopup = false } = {}) {
    const rsi = state.snapshot?.rsi
    const review = reviewOverride ?? rsi?.latest ?? null
    state.modal = {
      kind: 'rsi',
      review,
      rejectOpenId: null,
      rejectDrafts: {},
      running: false,
      busyId: '',
      error: '',
      autoPopup,
    }
    if (review?.reviewId && autoPopup) {
      state.rsiAutoPromptedDays.add(review.reviewDay)
      void api(`/rsi/reviews/${encodeURIComponent(review.reviewId)}/ack`, { method: 'POST', body: { action: 'presented' } })
        .catch((err) => { void err })
    }
    renderModal()
  }

  async function loadState({ silent = false } = {}) {
    if (!silent) { state.loading = true; renderMain() }
    try {
      const snap = await api('/state')
      if (state.disposed) return
      const prevRev = state.snapshot?.revision
      state.snapshot = snap
      state.liveAudioRevision = Math.max(state.liveAudioRevision, Number(snap?.audioRevision ?? 0))
      const audioConn = snap?.connectionStatus?.audio ?? snap?.connectionStatus?.capture?.audio ?? null
      if (audioConn) {
        const snapStreams = arr(audioConn.activeStreams)
        state.liveTranscript.isListeningLive = snapStreams.length > 0
        state.liveTranscript.activeStreams = snapStreams
        state.liveTranscript.providers = arr(audioConn.providers)
        if (audioConn.arbiter) state.liveTranscript.arbiter = audioConn.arbiter
        if (!state.liveTranscript.loaded || audioConn.asrWorker) {
          state.liveTranscript.asrWorker = audioConn.asrWorker ?? null
        }
        if (audioConn.voiceprints && !state.voiceprints.loaded) {
          state.voiceprints.stats = {
            ...state.voiceprints.stats,
            ...audioConn.voiceprints,
          }
        }
      }
      state.loading = false
      state.loadError = ''
      bridge?.setTicketsSnapshot?.(snap?.tickets ?? null)
      if (snap?.binding?.sessionId) {
        bridge?.setSessionId?.(snap.binding.sessionId)
        if (snap.binding.cwd) bridge?.setSessionCwd?.(snap.binding.cwd)
      }
      const serverDensity = snap?.settings?.uiDensity === 'compact' ? 'compact' : 'comfortable'
      if (prevRev === undefined || state.density !== serverDensity) {
        state.density = serverDensity
        root.dataset.density = state.density
      }
      if (!refSaveTimer && Array.isArray(snap?.references?.references)) {
        state.references = snap.references.references
      }
      if (!refSaveTimer && typeof snap?.references?.draft === 'string' && !state.draftQuestion) {
        state.draftQuestion = snap.references.draft
      }
      const isSettingsOpen = state.modal?.kind === 'settings'
      if (isSettingsOpen && silent) {
        // 设置弹窗打开期间，后台同步/SSE 绝不触发全弹窗重置破坏滚动与输入，仅更新顶栏并保护式刷新主区
        renderHeader()
        renderMain({ reason: 'background' })
        state.settingsDeferredRefresh = true
      } else {
        renderAll({ reason: silent ? 'background' : 'user' })
      }
      syncAllTranscriptViewsStatus()
      syncLivePollTimer()
      if ((state.liveTranscriptOpen || state.page === 'sources') && !state.liveTranscript.loaded) {
        void refreshLiveTranscript({ incremental: false })
      }
      if ((state.liveTranscriptOpen || state.page === 'sources') && !state.liveContext) {
        void refreshLiveContext()
      }
      if ((state.liveTranscriptOpen || state.page === 'sources') && !state.voiceprints.loaded) {
        void refreshVoiceprints({ render: state.page === 'sources', reason: 'background' })
      }
      const loadedCfg = snap?.settings ?? {}
      const needsOnboarding = loadedCfg.onboardingCompleted !== true && !textOf(loadedCfg.assistantWorkspacePath)
      if (needsOnboarding && !state.onboardingAutoPrompted && !state.modal) {
        state.onboardingAutoPrompted = true
        openOnboardingModal({ fromSettings: false })
      } else if (!state.modal && snap?.rsi?.pendingPopup && !state.rsiAutoPromptedDays.has(snap.rsi.pendingPopup.reviewDay)) {
        openRsiModal(snap.rsi.pendingPopup, { autoPopup: true })
      } else if (state.modal?.kind === 'rsi' && snap?.rsi?.latest) {
        state.modal.review = snap.rsi.latest
        renderModal()
      } else if (state.modal?.kind === 'todo_templates') {
        renderModal()
      }
      if (state.page === 'matter' && state.matterId && prevRev !== snap?.revision) {
        void loadMatter(state.matterId, { silent: true })
      }
    } catch (err) {
      if (state.disposed) return
      state.loading = false
      state.loadError = err?.message ?? String(err)
      renderAll({ reason: silent ? 'background' : 'user' })
    }
  }

  async function loadMatter(matterId, { silent = false } = {}) {
    state.matterId = matterId
    if (!silent) { state.matterLoading = true; state.matterError = ''; renderMain() }
    try {
      const data = await api(`/matters/${encodeURIComponent(matterId)}`)
      if (state.disposed || state.matterId !== matterId) return
      state.matterDetail = data
      state.matterLoading = false
      state.matterError = ''
      renderMain()
    } catch (err) {
      if (state.disposed || state.matterId !== matterId) return
      state.matterLoading = false
      state.matterError = err?.message ?? String(err)
      renderMain()
    }
  }

  async function startEventLoop() {
    while (!state.disposed) {
      const after = Number(state.snapshot?.revision ?? 0)
      const audioAfter = Number(state.liveAudioRevision ?? state.snapshot?.audioRevision ?? 0)
      eventAbort = new AbortController()
      try {
        const res = await api(`/events?after=${after}&audioAfter=${audioAfter}`, { signal: eventAbort.signal })
        if (state.disposed) break
        const nextRev = Number(res?.revision ?? after)
        const nextAudioRev = Number(res?.audioRevision ?? audioAfter)
        const revChanged = nextRev > after
        const audioChanged = nextAudioRev > audioAfter
        const audioKind = String(res?.lastAudioEvent?.kind ?? '')
        const hasLiveFlag = typeof res?.isListeningLive === 'boolean'
        const liveNow = hasLiveFlag ? res.isListeningLive : state.liveTranscript.isListeningLive
        const liveFlipped = hasLiveFlag && liveNow !== state.liveTranscript.isListeningLive

        if (audioChanged) state.liveAudioRevision = nextAudioRev
        const isArbiterEvent = audioKind === 'audio_arbiter_state' || audioKind === 'audio_sync_progress'
        if (liveFlipped || isArbiterEvent) {
          if (liveFlipped) state.liveTranscript.isListeningLive = liveNow
          if (typeof res?.audioMuted === 'boolean' && state.liveTranscript.arbiter) {
            state.liveTranscript.arbiter = {
              ...state.liveTranscript.arbiter,
              muted: res.audioMuted,
              ...(res.arbiterState ? { state: res.arbiterState } : {}),
              ...(res.activeEar ? { activeEar: res.activeEar } : {}),
              ...(res.macCaptureMode ? { macCaptureMode: res.macCaptureMode } : {}),
              ...(typeof res.macMicActive === 'boolean' ? { macMicActive: res.macMicActive } : {}),
              ...(typeof res.macSystemAudioActive === 'boolean' ? { macSystemAudioActive: res.macSystemAudioActive } : {}),
              ...(typeof res.parallelSystemAudioActive === 'boolean' ? { parallelSystemAudioActive: res.parallelSystemAudioActive } : {}),
            }
          }
          renderHeader()
          syncAllTranscriptViewsStatus()
          syncLivePollTimer()
        }

        const isVpEvent = audioKind === 'audio_voiceprint_pending'
          || audioKind === 'audio_voiceprint_resolved'
          || audioKind === 'audio_voiceprint_deleted'
          || audioKind === 'audio_voiceprint_cleaned'
          || audioKind === 'recording_refined'
        const isOralEvent = audioKind === 'audio_oral_todo'

        if (audioChanged && (state.liveTranscriptOpen || state.page === 'sources' || liveNow || liveFlipped || isArbiterEvent || audioKind === 'audio_voiceprint_resolved')) {
          void refreshLiveTranscript({ incremental: audioKind !== 'audio_voiceprint_resolved', force: audioKind === 'audio_voiceprint_resolved' })
          const changedSrc = res?.lastAudioEvent?.sourceId
          if (changedSrc && state.expandedRecordingIds.has(changedSrc)) {
            void loadRecordingTranscript(changedSrc, { silent: true })
          }
          if (audioKind === 'audio_voiceprint_resolved') {
            for (const srcId of state.expandedRecordingIds) {
              void loadRecordingTranscript(srcId, { silent: true })
            }
          }
        }
        if (audioChanged && (isVpEvent || isOralEvent)) {
          void refreshVoiceprints({ render: state.page === 'sources', reason: 'background' })
          void refreshLiveContext()
        } else if (audioChanged && (state.liveTranscriptOpen || state.page === 'sources') && (audioKind === 'audio_live_segment' || audioKind === 'audio_stream_start' || audioKind === 'audio_stream_stop')) {
          void refreshLiveContext()
        }

        if (revChanged) {
          if (audioKind === 'audio_live_segment' && state.snapshot) {
            // 实时语音分片增量入库：仅增量刷新转录区与游标，不整页重刷 DOM 打断滚动与输入
            state.snapshot.revision = nextRev
            state.snapshot.audioRevision = nextAudioRev
          } else {
            await loadState({ silent: true })
          }
        } else if (audioChanged && (audioKind === 'audio_stream_start' || audioKind === 'audio_stream_stop' || audioKind === 'audio_provider_status' || isArbiterEvent)) {
          if (state.page === 'sources') {
            await loadState({ silent: true })
          } else {
            renderHeader()
          }
        }
      } catch (err) {
        if (state.disposed) break
        void err
        await new Promise((r) => setTimeout(r, EVENT_RETRY_MS))
      }
    }
  }

  // ── 实时转录与历史录音逐字稿子系统（增量更新、零抖动、不打断滚动） ──

  async function copyPlainText(text) {
    const str = String(text ?? '')
    if (!str) return false
    try {
      if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(str)
        return true
      }
    } catch (err) { void err }
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.execCommand === 'function') {
        const ta = document.createElement('textarea')
        ta.value = str
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;'
        document.body.appendChild(ta)
        ta.select?.()
        const ok = document.execCommand('copy')
        ta.remove()
        return Boolean(ok)
      }
    } catch (err) { void err }
    return false
  }

  function segmentDisplayTime(seg) {
    if (seg?.ingestMode === 'realtime_stream' && seg.recordedAt) {
      const occ = seg.occurredAt ? Date.parse(seg.occurredAt) : NaN
      const rec = Date.parse(seg.recordedAt)
      if (!Number.isFinite(occ) || (Number.isFinite(rec) && Math.abs(rec - occ) > 60_000)) {
        return seg.recordedAt
      }
    }
    return seg?.occurredAt || seg?.recordedAt || ''
  }

  function transcriptSourceLabel(seg) {
    const pid = seg?.providerId
    const mode = seg?.ingestMode
    if (pid === 'a1-ble') return mode === 'realtime_stream' ? 'A1 实时' : 'A1 离线'
    if (pid === 'mac-audio') {
      return (seg?.captureMode === 'system_only' || seg?.mediaSource === 'system_audio') ? 'Mac 系统音频' : 'Mac 兜底'
    }
    if (pid === 'loopback-push') return '本机推流'
    if (pid === 'dingtalk-dws') return '钉钉云端'
    return pid || '录音'
  }

  function currentAudioArbiter() {
    const audioConn = state.snapshot?.connectionStatus?.audio ?? state.snapshot?.connectionStatus?.capture?.audio ?? null
    return state.liveTranscript.arbiter ?? audioConn?.arbiter ?? null
  }

  function currentSyncProgress(arbiter, providers = []) {
    if (arbiter?.syncProgress) return arbiter.syncProgress
    const a1 = arr(providers).find((p) => p.id === 'a1-ble')
    return a1?.syncProgress ?? null
  }

  function describeActiveEarLabel(arbiter) {
    if (!arbiter) return ''
    if (arbiter.muted || arbiter.state === 'MUTED') return '已临时静音'
    if (arbiter.state === 'A1_LIVE_PRIMARY') {
      return arbiter.parallelSystemAudioActive
        ? 'A1 卡片（现场）+ Mac 系统音频（并行）'
        : '当前主耳：A1 卡片'
    }
    if (arbiter.state === 'A1_SYNCING_MAC_COVER') return '当前主耳：Mac 顶班同步中'
    return '当前主耳：Mac 兜底'
  }

  function renderSyncProgressEl(progress) {
    if (!progress) return null
    const pct = Math.max(0, Math.min(100, Number(progress.percent ?? progress.overallPercent ?? 0)))
    const countText = progress.totalFiles > 0 ? `${progress.fileIndex || 1}/${progress.totalFiles}` : ''
    const label = progress.detail || `离线同步中 ${countText}${countText ? ' · ' : ''}${pct}%`
    return el('div', { class: 'wb-sync-progress', dataset: { audioSyncProgress: 'true' } },
      el('div', { class: 'wb-sync-progress-track' },
        el('div', { class: 'wb-sync-progress-fill', style: { width: `${pct}%` } }),
      ),
      el('span', { class: 'wb-hint wb-num', text: label }),
    )
  }

  async function toggleAudioMute() {
    const cur = Boolean(currentAudioArbiter()?.muted)
    const nextMuted = !cur
    await runBusy('toggleAudioMute', async () => {
      const res = await api('/audio/mute', { method: 'POST', body: { muted: nextMuted } })
      if (state.disposed) return
      if (res?.arbiter) state.liveTranscript.arbiter = res.arbiter
      await loadState({ silent: true })
      if (state.disposed) return
      syncAllTranscriptViewsStatus()
      toast(nextMuted ? '已临时静音（麦克风已释放）' : '已恢复无感双耳收音')
    })
  }

  function renderHighlightedNodes(text, query) {
    const raw = String(text ?? '')
    const q = String(query ?? '').trim()
    if (!q) return [raw]
    const low = raw.toLowerCase()
    const needle = q.toLowerCase()
    const parts = []
    let cursor = 0
    while (cursor < raw.length) {
      const idx = low.indexOf(needle, cursor)
      if (idx < 0) {
        parts.push(raw.slice(cursor))
        break
      }
      if (idx > cursor) parts.push(raw.slice(cursor, idx))
      parts.push(el('mark', { class: 'wb-mark', text: raw.slice(idx, idx + q.length) }))
      cursor = idx + q.length
    }
    return parts.length ? parts : [raw]
  }

  function filteredLiveSegments() {
    const lt = state.liveTranscript
    const filter = lt.filterProvider || 'all'
    const q = String(lt.query || '').trim().toLowerCase()
    const activeStreamMap = new Map(arr(lt.activeStreams).map((s) => [s.streamId, s]))
    return arr(lt.segments).filter((seg) => {
      if (filter.startsWith('stream:')) {
        const sid = filter.slice('stream:'.length)
        const target = activeStreamMap.get(sid)
        if (target && seg.sourceId !== target.sourceId) return false
      } else if (filter !== 'all' && seg.providerId !== filter) {
        return false
      }
      if (q) {
        const hay = `${seg.text || ''} ${seg.speaker || ''} ${seg.title || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }

  function formatTranscriptForCopy(segments) {
    const zone = tz()
    return arr(segments).map((seg) => {
      const clock = formatClock(segmentDisplayTime(seg), zone) || '--:--:--'
      const tag = transcriptSourceLabel(seg)
      const speaker = seg.speaker && seg.speaker !== '发言人' ? ` ${seg.speaker}` : ''
      return `[${clock}] ${tag}${speaker}：${seg.text || ''}`
    }).join('\n')
  }

  function speakerBadgeInfo(seg) {
    if (seg?.isOwner || seg?.authority === 'user_direct' || seg?.speaker === '我') {
      return { cls: 'wb-transcript-src is-owner', text: '我 · 本人' }
    }
    if (seg?.speaker === '背景声源') {
      return { cls: 'wb-transcript-src', text: '背景声源' }
    }
    if (seg?.speaker && seg.speaker !== '发言人') {
      const label = seg.relationToOwner ? `${seg.speaker} · ${seg.relationToOwner}` : seg.speaker
      return { cls: 'wb-transcript-src is-person', text: label }
    }
    return { cls: 'wb-transcript-src', text: transcriptSourceLabel(seg) }
  }

  function pendingVoiceprintCount() {
    if (state.voiceprints.loaded) return arr(state.voiceprints.pending).length
    if (state.liveContext && Number.isFinite(Number(state.liveContext.pendingVoiceprintsCount))) {
      return Number(state.liveContext.pendingVoiceprintsCount)
    }
    return Number(state.voiceprints.stats?.pendingCount
      ?? state.snapshot?.connectionStatus?.audio?.voiceprints?.pendingCount
      ?? 0)
  }

  async function refreshLiveContext() {
    if (state.disposed || liveContextInFlight) return
    liveContextInFlight = true
    try {
      const prevPending = pendingVoiceprintCount()
      const data = await api('/audio/live-context?windowMinutes=10')
      if (state.disposed) return
      state.liveContext = data
      if (!state.voiceprints.loaded && Number.isFinite(Number(data?.pendingVoiceprintsCount))) {
        state.voiceprints.stats = {
          ...state.voiceprints.stats,
          pendingCount: Number(data.pendingVoiceprintsCount),
        }
      }
      if (prevPending !== pendingVoiceprintCount()) {
        renderHeader()
      }
      syncAllTranscriptViewsStatus()
    } catch (err) {
      void err
    } finally {
      liveContextInFlight = false
    }
  }

  async function refreshVoiceprints({ render = true, reason = 'user' } = {}) {
    if (state.disposed || voiceprintsInFlight) return
    voiceprintsInFlight = true
    state.voiceprints.loading = true
    try {
      const data = await api('/voiceprints')
      if (state.disposed) return
      state.voiceprints.loading = false
      state.voiceprints.loaded = true
      state.voiceprints.error = ''
      state.voiceprints.enabled = data?.enabled !== false
      state.voiceprints.profiles = arr(data?.profiles)
      state.voiceprints.pending = arr(data?.pending)
      state.voiceprints.stats = data?.stats ?? {
        ownerRegistered: state.voiceprints.profiles.some((p) => p.isOwner && p.status === 'active'),
        activeProfiles: state.voiceprints.profiles.filter((p) => p.status === 'active').length,
        ignoredProfiles: state.voiceprints.profiles.filter((p) => p.status === 'ignored').length,
        pendingCount: state.voiceprints.pending.length,
      }
      if (state.voiceprints.pending.length === 0) {
        state.vpDrawerExpanded = false
        state.vpDrawerIndex = 0
      } else if (state.vpDrawerIndex >= state.voiceprints.pending.length) {
        state.vpDrawerIndex = Math.max(0, state.voiceprints.pending.length - 1)
      }
      renderHeader()
      syncAllTranscriptViewsStatus()
      if (render && state.page === 'sources') renderMain({ reason })
    } catch (err) {
      if (state.disposed) return
      state.voiceprints.loading = false
      state.voiceprints.error = err?.message ?? String(err)
      syncAllTranscriptViewsStatus()
      if (render && state.page === 'sources') renderMain({ reason })
    } finally {
      voiceprintsInFlight = false
    }
  }

  async function resolveVoiceprintItem(pendingId, payload) {
    if (!pendingId) return
    await runBusy(`vpResolve:${pendingId}`, async () => {
      const res = await api(`/voiceprints/pending/${encodeURIComponent(pendingId)}/resolve`, {
        method: 'POST',
        body: payload,
      })
      delete state.vpDrafts[pendingId]
      const backfilled = Number(res?.backfilledEvents ?? 0)
      if (payload.action === 'owner' || payload.isOwner) {
        toast(`已确认为本人声纹${backfilled > 0 ? `，已同步更新 ${backfilled} 条说话记录` : ''}`)
      } else if (payload.action === 'ignore') {
        toast('已加入忽略声源，后续同类声音不再打扰')
      } else {
        const who = res?.profile?.displayName || payload.personName || '说话人'
        const rel = res?.profile?.relationToOwner ? `（${res.profile.relationToOwner}）` : ''
        toast(`已标注为「${who}」${rel}${backfilled > 0 ? `，已回填 ${backfilled} 条记录` : ''}`)
      }
      await Promise.all([
        refreshVoiceprints({ render: state.page === 'sources' }),
        refreshLiveContext(),
        refreshLiveTranscript({ incremental: false, force: true }),
      ])
      for (const srcId of state.expandedRecordingIds) {
        void loadRecordingTranscript(srcId, { silent: true })
      }
      await loadState({ silent: true })
    })
  }

  async function deleteVoiceprintItem(profileId, displayName) {
    if (!profileId) return
    await runBusy(`vpDel:${profileId}`, async () => {
      await api(`/voiceprints/${encodeURIComponent(profileId)}`, { method: 'DELETE' })
      toast(`已移除声纹「${displayName || profileId}」`)
      await refreshVoiceprints({ render: state.page === 'sources' })
      await loadState({ silent: true })
    })
  }

  async function adoptOralTodoSuggestion(item) {
    if (!item?.title) return
    const key = item.dedupeKey || item.title
    await runBusy(`oralAdopt:${key}`, async () => {
      await api('/todos', {
        method: 'POST',
        body: {
          title: item.title,
          summary: item.summary || '',
          priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : 1,
          bucket: 'daily',
          matterId: item.matterId || undefined,
          sourceRef: item.eventId || undefined,
        },
      })
      state.adoptedOralKeys.add(key)
      toast(`已加入今日待办：${item.title}`)
      syncAllTranscriptViewsStatus()
      await loadState({ silent: true })
    })
  }

  function renderVoiceprintPendingCard(item, { compact = false } = {}) {
    const pid = item.pendingId
    const draft = state.vpDrafts[pid] ?? (state.vpDrafts[pid] = {
      personName: item.candidateName && !item.candidateIsOwner ? item.candidateName : '',
      relationToOwner: item.candidateRelation || '',
    })
    const busy = Boolean(state.busy[`vpResolve:${pid}`])
    const totalSec = Math.max(0.5, Number(item.durationMs || 0) / 1000)
    const durLabel = `${totalSec.toFixed(1)}s`
    const countLabel = Number(item.sampleCount || item.eventCount || 1)
    const hasAudio = Boolean(item.hasAudio && item.audioUrl)

    let audioEl = null
    let playBtnEl = null
    let progressFillEl = null
    let timeMetaEl = null

    const setPlayUi = (playing) => {
      if (!playBtnEl) return
      playBtnEl.className = `wb-vp-play-btn${playing ? ' is-playing' : ''}`
      playBtnEl.setAttribute('aria-label', playing ? '暂停试听' : '试听声音')
      playBtnEl.setAttribute('title', playing ? '暂停' : '试听')
      playBtnEl.replaceChildren(svgIcon(playing ? ICONS.pause : ICONS.play, 11))
    }

    if (hasAudio) {
      audioEl = el('audio', {
        class: 'wb-vp-audio-el',
        preload: 'none',
        src: item.audioUrl,
        dataset: { vpAudio: pid, vpPlaying: 'false' },
      })
      audioEl.addEventListener('play', () => {
        if (activeVpAudioEl && activeVpAudioEl !== audioEl) {
          activeVpAudioEl.dataset.vpPlaying = 'false'
          try { activeVpAudioEl.pause?.() } catch (err) { void err }
        }
        activeVpAudioEl = audioEl
        audioEl.dataset.vpPlaying = 'true'
        setPlayUi(true)
      })
      audioEl.addEventListener('pause', () => {
        audioEl.dataset.vpPlaying = 'false'
        if (activeVpAudioEl === audioEl) activeVpAudioEl = null
        setPlayUi(false)
      })
      audioEl.addEventListener('ended', () => {
        audioEl.dataset.vpPlaying = 'false'
        if (activeVpAudioEl === audioEl) activeVpAudioEl = null
        setPlayUi(false)
        if (progressFillEl) progressFillEl.style.width = '0%'
        if (timeMetaEl) timeMetaEl.textContent = `${durLabel} · ${countLabel}段`
      })
      audioEl.addEventListener('timeupdate', () => {
        const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : totalSec
        const cur = Number.isFinite(audioEl.currentTime) ? Math.max(0, audioEl.currentTime) : 0
        const pct = Math.max(0, Math.min(100, (cur / Math.max(0.1, dur)) * 100))
        if (progressFillEl) progressFillEl.style.width = `${pct.toFixed(1)}%`
        if (timeMetaEl) {
          timeMetaEl.textContent = cur > 0.05
            ? `${cur.toFixed(1)}/${dur.toFixed(1)}s · ${countLabel}段`
            : `${durLabel} · ${countLabel}段`
        }
      })
    }

    playBtnEl = el('button', {
      class: 'wb-vp-play-btn',
      type: 'button',
      disabled: !hasAudio,
      dataset: { vpPlay: pid },
      attrs: { 'aria-label': hasAudio ? '试听声音' : '暂无音频', title: hasAudio ? '试听' : '暂无音频' },
      onClick: () => {
        if (!audioEl) return
        const isPlaying = audioEl.dataset.vpPlaying === 'true' || (audioEl.paused === false && audioEl.ended !== true)
        if (isPlaying) {
          audioEl.dataset.vpPlaying = 'false'
          setPlayUi(false)
          try { audioEl.pause?.() } catch (err) { void err }
          audioEl.dispatch?.('pause')
        } else {
          if (activeVpAudioEl && activeVpAudioEl !== audioEl) {
            activeVpAudioEl.dataset.vpPlaying = 'false'
            try { activeVpAudioEl.pause?.() } catch (err) { void err }
          }
          activeVpAudioEl = audioEl
          audioEl.dataset.vpPlaying = 'true'
          setPlayUi(true)
          try {
            const p = audioEl.play?.()
            if (p && typeof p.catch === 'function') {
              p.catch(() => {
                audioEl.dataset.vpPlaying = 'false'
                if (activeVpAudioEl === audioEl) activeVpAudioEl = null
                setPlayUi(false)
              })
            }
          } catch (err) {
            audioEl.dataset.vpPlaying = 'false'
            setPlayUi(false)
            void err
          }
        }
      },
    }, svgIcon(ICONS.play, 11))

    progressFillEl = el('span', { class: 'wb-vp-progress-fill', style: { width: '0%' } })
    const progressTrackEl = el('span', {
      class: 'wb-vp-progress-track',
      attrs: { title: hasAudio ? '点击跳转进度' : '暂无音频' },
      onClick: (e) => {
        if (!audioEl || !hasAudio) return
        const rect = progressTrackEl.getBoundingClientRect?.()
        if (!rect || !rect.width) return
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
        const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : totalSec
        try { audioEl.currentTime = ratio * dur } catch (err) { void err }
        progressFillEl.style.width = `${(ratio * 100).toFixed(1)}%`
      },
    }, progressFillEl)

    timeMetaEl = el('span', { class: 'wb-vp-meta wb-num', text: `${durLabel} · ${countLabel}段` })

    const submitPerson = () => {
      const personName = String(draft.personName || nameInput.value || '').trim()
      const relationToOwner = String(draft.relationToOwner || relInput.value || '').trim()
      if (!personName) {
        toast('请先填写说话人姓名')
        return
      }
      void resolveVoiceprintItem(pid, { action: 'person', personName, relationToOwner })
    }

    const nameInput = el('input', {
      class: 'wb-vp-input wb-vp-input-name',
      type: 'text',
      value: draft.personName,
      placeholder: '姓名（如 张明）',
      dataset: { vpInputName: pid, focusKey: `vp-name:${pid}` },
      attrs: { 'aria-label': '说话人姓名' },
      onInput: (e) => { draft.personName = e.target.value },
      onKeydown: (e) => { if (e.key === 'Enter') { e.preventDefault?.(); submitPerson() } },
    })

    const relationPresets = ['同事', '老板', '合作方', '家人', '朋友']
    let relPopEl = null
    const relInput = el('input', {
      class: 'wb-vp-input wb-vp-input-rel',
      type: 'text',
      value: draft.relationToOwner,
      placeholder: '关系（可选）',
      dataset: { vpInputRelation: pid, focusKey: `vp-rel:${pid}` },
      attrs: { 'aria-label': '与我的关系' },
      onInput: (e) => { draft.relationToOwner = e.target.value },
      onFocus: () => { if (relPopEl) relPopEl.hidden = false },
      onClick: () => { if (relPopEl) relPopEl.hidden = false },
      onBlur: () => { if (relPopEl) relPopEl.hidden = true },
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault?.()
          if (relPopEl) relPopEl.hidden = true
          submitPerson()
        } else if (e.key === 'Escape') {
          if (relPopEl) relPopEl.hidden = true
        }
      },
    })

    relPopEl = el('div', {
      class: 'wb-vp-rel-pop',
      hidden: true,
      dataset: { vpRelPop: pid },
    },
      ...relationPresets.map((rel) => el('button', {
        class: 'wb-vp-chip',
        type: 'button',
        text: rel,
        onMousedown: (e) => e.preventDefault?.(),
        onClick: () => {
          draft.relationToOwner = rel
          relInput.value = rel
          relPopEl.hidden = true
        },
      })),
    )

    const relWrap = el('div', { class: 'wb-vp-rel-wrap' }, relInput, relPopEl)

    const sampleQuote = textOf(item.sampleText)
    const candidateTag = item.candidateName
      ? el('button', {
        class: 'wb-vp-candidate-tag',
        type: 'button',
        dataset: { vpCandidate: pid },
        attrs: { title: item.candidateIsOwner ? '点击直接确认为本人' : '点击一键填入候选人信息' },
        text: `疑为 ${item.candidateName} ${Math.round(Number(item.candidateScore || 0) * 100)}%`,
        onClick: () => {
          if (item.candidateIsOwner) {
            void resolveVoiceprintItem(pid, { action: 'owner', isOwner: true })
          } else {
            draft.personName = item.candidateName
            draft.relationToOwner = item.candidateRelation || draft.relationToOwner
            nameInput.value = draft.personName
            relInput.value = draft.relationToOwner
            nameInput.focus?.({ preventScroll: true })
          }
        },
      })
      : null

    return el('div', {
      class: `wb-vp-card${compact ? ' is-compact' : ''}`,
      dataset: { voiceprintPending: pid },
    },
      // 第一段：听与语境行（紧凑播放条 + 最多 2 行截断原话 + 候选小标签）
      el('div', { class: 'wb-vp-listen-row' },
        el('div', { class: 'wb-vp-player' },
          audioEl,
          playBtnEl,
          progressTrackEl,
          timeMetaEl,
        ),
        el('div', { class: 'wb-vp-context' },
          sampleQuote
            ? el('p', {
              class: 'wb-vp-quote-line',
              attrs: { title: sampleQuote },
              text: `“${sampleQuote}”`,
            })
            : el('p', { class: 'wb-vp-quote-line is-empty', text: '无代表原话文本，请点击左侧试听' }),
          candidateTag,
        ),
      ),
      // 第二段：一步决策行（高频「是我本人 / 忽略」与「姓名 + 关系 + 确认标注」紧凑排布）
      el('div', { class: 'wb-vp-decision-row' },
        el('div', { class: 'wb-vp-quick-actions' },
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: busy,
            dataset: { vpAction: 'owner', pendingId: pid },
            text: busy ? '保存中…' : '是我本人',
            onClick: () => void resolveVoiceprintItem(pid, { action: 'owner', isOwner: true }),
          }),
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: busy,
            dataset: { vpAction: 'ignore', pendingId: pid },
            attrs: { title: '忽略（路人/媒体声源）' },
            text: '忽略',
            onClick: () => void resolveVoiceprintItem(pid, { action: 'ignore' }),
          }),
        ),
        el('span', { class: 'wb-vp-divider', attrs: { 'aria-hidden': 'true' } }),
        el('div', { class: 'wb-vp-name-form' },
          nameInput,
          relWrap,
          el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: busy,
            dataset: { vpAction: 'person', pendingId: pid },
            text: '确认标注',
            onClick: submitPerson,
          }),
        ),
      ),
    )
  }

  function createLiveTranscriptView({ mode = 'drawer' } = {}) {
    const isDrawer = mode === 'drawer'
    const rootEl = el(isDrawer ? 'div' : 'section', {
      class: isDrawer ? 'wb-transcript-panel' : 'wb-card wb-transcript-panel',
      dataset: { liveTranscriptPanel: mode },
    })

    const headBadgeSlot = el('span', { class: 'wb-meta-row' })
    const muteBtnEl = el('button', {
      class: 'wb-btn is-ghost is-sm wb-mute-btn',
      type: 'button',
      dataset: { audioMuteToggle: 'true', transcriptMute: mode },
      text: '临时静音',
      onClick: () => void toggleAudioMute(),
    })
    const headActions = el('div', { class: 'wb-action-row' },
      muteBtnEl,
      isDrawer
        ? el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          text: '来源页',
          onClick: () => {
            toggleLiveTranscriptDrawer(false)
            navigateTo('sources')
          },
        })
        : el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          attrs: { title: '展开独立实时转录面板' },
          onClick: () => toggleLiveTranscriptDrawer(true),
        }, svgIcon(ICONS.maximize, 12), '独立面板'),
      isDrawer
        ? el('button', {
          class: 'wb-icon-btn is-sm',
          type: 'button',
          attrs: { 'aria-label': '关闭实时转录', title: '关闭 (Esc)' },
          onClick: () => toggleLiveTranscriptDrawer(false),
        }, svgIcon(ICONS.close, 14))
        : null,
    )
    const headEl = el('div', { class: 'wb-transcript-head' },
      el('div', { class: 'wb-meta-row' },
        svgIcon(ICONS.mic, 14),
        el(isDrawer ? 'strong' : 'h3', { class: isDrawer ? '' : 'wb-section-title', text: '实时转录' }),
        headBadgeSlot,
      ),
      headActions,
    )

    const statusLeftEl = el('div', { class: 'wb-meta-row' })
    const statusRightEl = el('div', { class: 'wb-meta-row' })
    const syncProgressSlot = el('div', { style: { width: '100%' } })
    const statusEl = el('div', { class: 'wb-transcript-status', dataset: { liveTranscriptStatus: 'true' } },
      statusLeftEl,
      statusRightEl,
      syncProgressSlot,
    )

    const providerSelectEl = el('select', {
      class: 'wb-transcript-select',
      attrs: { 'aria-label': '筛选听觉源' },
      onChange: (e) => {
        state.liveTranscript.filterProvider = e.target.value || 'all'
        syncAllTranscriptViews({ forceRebuild: true })
      },
    })
    const windowSelectEl = el('select', {
      class: 'wb-transcript-select',
      attrs: { 'aria-label': '时间范围' },
      onChange: (e) => {
        state.liveTranscript.sinceMinutes = Number(e.target.value)
        void refreshLiveTranscript({ incremental: false, force: true })
      },
    },
      el('option', { value: '30', text: '近 30 分钟' }),
      el('option', { value: '120', text: '近 2 小时' }),
      el('option', { value: '720', text: '近 12 小时' }),
      el('option', { value: '0', text: '全部近期' }),
    )
    const filterInputEl = el('input', {
      class: 'wb-transcript-filter-input',
      type: 'search',
      value: state.liveTranscript.query,
      placeholder: '过滤关键词…',
      attrs: { 'aria-label': '过滤转录关键词' },
      onInput: (e) => {
        state.liveTranscript.query = e.target.value
        syncAllTranscriptViews({ forceRebuild: true, skipInputSyncEl: filterInputEl })
      },
    })
    const copyBtnEl = el('button', {
      class: 'wb-btn is-subtle is-sm',
      type: 'button',
      dataset: { liveTranscriptCopy: 'true' },
      onClick: async () => {
        const list = filteredLiveSegments()
        if (!list.length) { toast('暂无可复制的转录文本'); return }
        const ok = await copyPlainText(formatTranscriptForCopy(list))
        toast(ok ? `已复制 ${list.length} 条转录文本` : '已准备转录文本（当前环境不支持剪贴板）')
      },
    }, svgIcon(ICONS.copy, 12), '复制')
    const refreshBtnEl = el('button', {
      class: 'wb-icon-btn is-outlined is-sm',
      type: 'button',
      attrs: { title: '刷新实时转录', 'aria-label': '刷新实时转录' },
      onClick: () => void refreshLiveTranscript({ incremental: false, force: true }),
    }, svgIcon(ICONS.sync, 12))

    const toolbarEl = el('div', { class: 'wb-transcript-toolbar' },
      providerSelectEl,
      windowSelectEl,
      filterInputEl,
      copyBtnEl,
      refreshBtnEl,
    )

    const feedEl = el('div', {
      class: 'wb-transcript-feed',
      dataset: { liveTranscriptFeed: mode },
      attrs: { role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions' },
    })

    const jumpBtnEl = el('button', {
      class: 'wb-btn is-primary is-sm wb-transcript-jump',
      type: 'button',
      hidden: true,
      dataset: { liveTranscriptJump: 'true' },
      onClick: () => {
        state.liveTranscript.autoScroll = true
        state.liveTranscript.unreadCount = 0
        feedEl.scrollTop = Number(feedEl.scrollHeight || 0)
        syncAllTranscriptJumpButtons()
      },
    }, svgIcon(ICONS.arrowDown, 12), '回到最新')

    const checkAtBottom = () => {
      const sh = Number(feedEl.scrollHeight || 0)
      const ch = Number(feedEl.clientHeight || 0)
      const st = Number(feedEl.scrollTop || 0)
      if (sh <= ch + 4) return true
      return (sh - st - ch) <= 36
    }

    feedEl.addEventListener('scroll', () => {
      const atBottom = checkAtBottom()
      if (!atBottom && state.liveTranscript.autoScroll) {
        state.liveTranscript.autoScroll = false
        syncAllTranscriptJumpButtons()
      } else if (atBottom && !state.liveTranscript.autoScroll) {
        state.liveTranscript.autoScroll = true
        state.liveTranscript.unreadCount = 0
        syncAllTranscriptJumpButtons()
      }
    })

    const copilotEl = el('div', {
      class: 'wb-copilot-strip',
      hidden: true,
      dataset: { liveCopilot: mode },
    })
    const vpBannerEl = el('div', {
      class: 'wb-vp-banner',
      hidden: true,
      dataset: { liveVoiceprintBanner: mode },
    })
    const vpPaneEl = el('div', {
      class: 'wb-vp-drawer-pane',
      hidden: true,
      dataset: { liveVoiceprintPane: mode },
    })

    const feedWrapEl = el('div', { class: 'wb-transcript-feed-wrap' }, feedEl, jumpBtnEl)
    rootEl.append(headEl, statusEl, toolbarEl, copilotEl, vpBannerEl, vpPaneEl, feedWrapEl)

    const renderedIds = new Set()
    let renderedFilterKey = ''
    let renderedProviderOptsKey = ''
    let renderedCopilotSig = ''
    let renderedVpBannerSig = ''
    let renderedVpPaneSig = ''
    let renderedVpPendingId = ''
    let renderedVpBusy = false
    let vpPaneDirty = false

    const scheduleFlushVpPane = () => {
      setTimeout(() => {
        if (state.disposed || !vpPaneDirty) return
        if (!isVoiceprintInteractiveProtected(vpPaneEl)) {
          vpPaneDirty = false
          syncCopilotAndVoiceprints()
        }
      }, 60)
    }
    vpPaneEl.addEventListener('focusout', scheduleFlushVpPane)
    vpPaneEl.addEventListener('pause', scheduleFlushVpPane, true)
    vpPaneEl.addEventListener('ended', scheduleFlushVpPane, true)

    function buildRow(seg, isNew = false) {
      const clock = formatClock(segmentDisplayTime(seg), tz()) || '--:--:--'
      const badge = speakerBadgeInfo(seg)
      return el('div', {
        class: `wb-transcript-row${isNew ? ' is-new' : ''}`,
        dataset: { eventId: seg.eventId, sourceId: seg.sourceId, providerId: seg.providerId },
      },
        el('div', { class: 'wb-transcript-meta' },
          el('span', { class: 'wb-transcript-time wb-num', text: clock }),
          el('span', { class: badge.cls, text: badge.text, attrs: { title: seg.title || seg.sourceId } }),
        ),
        el('p', { class: 'wb-transcript-text' }, ...renderHighlightedNodes(seg.text || '', state.liveTranscript.query)),
      )
    }

    function syncCopilotAndVoiceprints({ forceStep = false } = {}) {
      const ctx = state.liveContext
      const participants = arr(ctx?.participants)
      const relatedMatters = arr(ctx?.relatedMatters)
      const oralTodos = arr(ctx?.oralTodos)
      const hasCopilot = participants.length > 0 || relatedMatters.length > 0 || oralTodos.length > 0

      copilotEl.hidden = !hasCopilot
      const nextCopilotSig = !hasCopilot
        ? 'hidden'
        : JSON.stringify([
          participants.slice(0, 6).map((p) => [p.isOwner ? 1 : 0, p.personId || p.profileId || '', p.name || '', p.relationToOwner || '']),
          relatedMatters.slice(0, 4).map((m) => [m.matterId, m.title, arr(m.contestedClaims).length]),
          oralTodos.slice(-3).map((item) => {
            const key = item.dedupeKey || item.title
            return [key, item.title, item.created || state.adoptedOralKeys.has(key) ? 1 : 0, state.busy[`oralAdopt:${key}`] ? 1 : 0]
          }),
        ])
      if (hasCopilot && renderedCopilotSig !== nextCopilotSig) {
        renderedCopilotSig = nextCopilotSig
        const rows = []
        if (participants.length) {
          rows.push(el('div', { class: 'wb-copilot-row' },
            el('span', { class: 'wb-copilot-label', text: '现场说话人' }),
            ...participants.slice(0, 6).map((p) => {
              const cls = p.isOwner ? 'wb-pill is-verified' : (p.personId || p.profileId ? 'wb-pill is-brand' : 'wb-pill')
              const label = p.isOwner
                ? '我 · 本人'
                : (p.relationToOwner ? `${p.name} · ${p.relationToOwner}` : p.name)
              return el('span', { class: cls, text: label })
            }),
          ))
        }
        if (relatedMatters.length) {
          rows.push(el('div', { class: 'wb-copilot-row' },
            el('span', { class: 'wb-copilot-label', text: '关联事情' }),
            ...relatedMatters.slice(0, 4).map((m) => {
              const contested = arr(m.contestedClaims).length
              return el('button', {
                class: `wb-btn is-sm${contested > 0 ? ' is-subtle' : ' is-ghost'}`,
                type: 'button',
                dataset: { copilotMatterId: m.matterId },
                text: contested > 0 ? `${m.title}（${contested} 处冲突）` : m.title,
                onClick: () => {
                  if (isDrawer) toggleLiveTranscriptDrawer(false)
                  navigateTo('matter', { matterId: m.matterId })
                },
              })
            }),
          ))
        }
        if (oralTodos.length) {
          rows.push(el('div', { class: 'wb-copilot-row' },
            el('span', { class: 'wb-copilot-label', text: '口头待办' }),
            ...oralTodos.slice(-3).map((item) => {
              const key = item.dedupeKey || item.title
              const adopted = Boolean(item.created || state.adoptedOralKeys.has(key))
              if (adopted) {
                return el('button', {
                  class: 'wb-pill is-verified',
                  type: 'button',
                  text: `已加入今日待办：${item.title}`,
                  onClick: () => {
                    if (isDrawer) toggleLiveTranscriptDrawer(false)
                    navigateTo('today', { todoId: item.todoId || null })
                  },
                })
              }
              return el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                disabled: Boolean(state.busy[`oralAdopt:${key}`]),
                dataset: { adoptOralTodo: key },
                text: `+ 加入今日待办：${item.title}`,
                onClick: () => void adoptOralTodoSuggestion(item),
              })
            }),
          ))
        }
        copilotEl.replaceChildren(...rows)
      } else if (!hasCopilot) {
        renderedCopilotSig = 'hidden'
      }

      const pendingCount = pendingVoiceprintCount()
      const pendingItems = arr(state.voiceprints.pending)
      vpBannerEl.hidden = pendingCount <= 0
      const nextBannerSig = pendingCount > 0 ? `${pendingCount}:${state.vpDrawerExpanded ? 1 : 0}` : 'hidden'
      if (renderedVpBannerSig !== nextBannerSig) {
        renderedVpBannerSig = nextBannerSig
        if (pendingCount > 0) {
          vpBannerEl.replaceChildren(
            el('span', { text: `${pendingCount} 段未知声音待试听确认` }),
            el('button', {
              class: 'wb-btn is-sm is-subtle',
              type: 'button',
              dataset: { toggleVpDrawerPane: mode },
              text: state.vpDrawerExpanded ? '收起试听' : '试听标注',
              onClick: () => {
                state.vpDrawerExpanded = !state.vpDrawerExpanded
                if (state.vpDrawerExpanded && !state.voiceprints.loaded) {
                  void refreshVoiceprints({ render: false, reason: 'background' })
                }
                syncAllTranscriptViewsStatus()
              },
            }),
          )
        }
      }

      const showPane = state.vpDrawerExpanded && pendingCount > 0
      vpPaneEl.hidden = !showPane
      if (!showPane) {
        if (renderedVpPaneSig !== 'hidden') {
          renderedVpPaneSig = 'hidden'
          renderedVpPendingId = ''
          renderedVpBusy = false
          vpPaneDirty = false
          vpPaneEl.replaceChildren()
        }
        return
      }

      if (!state.voiceprints.loaded && state.voiceprints.loading) {
        if (renderedVpPaneSig !== 'loading') {
          renderedVpPaneSig = 'loading'
          renderedVpPendingId = ''
          vpPaneEl.replaceChildren(el('p', { class: 'wb-hint', text: '正在加载待确认声纹音频…' }))
        }
        return
      }

      if (!pendingItems.length) {
        if (renderedVpPaneSig !== 'empty') {
          renderedVpPaneSig = 'empty'
          renderedVpPendingId = ''
          vpPaneEl.replaceChildren(el('p', { class: 'wb-hint', text: '暂无待确认声音' }))
        }
        return
      }

      const total = pendingItems.length
      let idx = Math.min(Math.max(0, Number(state.vpDrawerIndex || 0)), total - 1)
      state.vpDrawerIndex = idx
      const curItem = pendingItems[idx]
      const curBusy = Boolean(state.busy[`vpResolve:${curItem.pendingId}`])
      const nextPaneSig = [
        'items',
        pendingItems.map((it) => it.pendingId).join(','),
        idx,
        curItem.pendingId,
        curItem.durationMs || 0,
        curItem.sampleCount || curItem.eventCount || 1,
        curItem.sampleText || '',
        curItem.hasAudio ? (curItem.audioUrl || '') : '',
        curItem.candidateName || '',
        Math.round(Number(curItem.candidateScore || 0) * 100),
        curBusy ? 1 : 0,
      ].join('|')

      // 签名未变时严格零 DOM 重建，避免随字幕推流反复杀掉 <audio> 与输入框焦点
      if (!forceStep && renderedVpPaneSig === nextPaneSig) return

      // 若用户正在当前试听卡播放音频或打字，且当前条目仍存在于队列且非 busy 切换，则保护卡内 DOM 不销毁
      if (!forceStep && renderedVpPendingId && isVoiceprintInteractiveProtected(vpPaneEl)) {
        const sameItemIdx = pendingItems.findIndex((it) => it.pendingId === renderedVpPendingId)
        const sameBusy = Boolean(state.busy[`vpResolve:${renderedVpPendingId}`])
        if (sameItemIdx >= 0 && sameBusy === renderedVpBusy) {
          state.vpDrawerIndex = sameItemIdx
          const countEl = findFirstEl(vpPaneEl, (n) => n.dataset?.vpStepperCount === 'true')
          if (countEl) countEl.textContent = `${sameItemIdx + 1} / ${total}`
          const prevBtn = findFirstEl(vpPaneEl, (n) => n.dataset?.vpStep === 'prev')
          const nextBtn = findFirstEl(vpPaneEl, (n) => n.dataset?.vpStep === 'next')
          if (prevBtn) prevBtn.disabled = sameItemIdx <= 0
          if (nextBtn) nextBtn.disabled = sameItemIdx >= total - 1
          vpPaneDirty = true
          return
        }
      }

      const savedScrollTop = Number(vpPaneEl.scrollTop || 0)
      const savedFocus = forceStep ? null : captureFocusSnapshot(vpPaneEl)

      const stepperBar = el('div', { class: 'wb-vp-stepper', dataset: { vpStepper: mode } },
        el('span', {
          class: 'wb-vp-stepper-count wb-num',
          dataset: { vpStepperCount: 'true' },
          text: `${idx + 1} / ${total}`,
        }),
        el('div', { class: 'wb-vp-stepper-actions' },
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: idx <= 0,
            dataset: { vpStep: 'prev' },
            text: '上一条',
            onClick: () => {
              if (state.vpDrawerIndex > 0) {
                state.vpDrawerIndex -= 1
                syncCopilotAndVoiceprints({ forceStep: true })
              }
            },
          }),
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: idx >= total - 1,
            dataset: { vpStep: 'next' },
            text: '下一条',
            onClick: () => {
              if (state.vpDrawerIndex < pendingItems.length - 1) {
                state.vpDrawerIndex += 1
                syncCopilotAndVoiceprints({ forceStep: true })
              }
            },
          }),
          el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            dataset: { vpOpenAll: 'true' },
            text: '打开全部',
            onClick: () => {
              if (isDrawer) toggleLiveTranscriptDrawer(false)
              navigateTo('sources', { sourcesSection: 'voiceprint' })
            },
          }),
        ),
      )

      vpPaneEl.replaceChildren(
        stepperBar,
        renderVoiceprintPendingCard(curItem, { compact: true }),
      )
      renderedVpPaneSig = nextPaneSig
      renderedVpPendingId = curItem.pendingId
      renderedVpBusy = curBusy
      vpPaneDirty = false
      if (!forceStep && savedScrollTop > 0) vpPaneEl.scrollTop = savedScrollTop
      if (savedFocus) restoreFocusSnapshot(vpPaneEl, savedFocus)
    }

    function syncStatus() {
      const lt = state.liveTranscript
      const streams = arr(lt.activeStreams)
      const providers = arr(lt.providers)
      const arbiter = currentAudioArbiter()
      const isMuted = Boolean(arbiter?.muted || arbiter?.state === 'MUTED')
      const syncProg = currentSyncProgress(arbiter, providers)
      const isLive = !isMuted && (streams.length > 0 || lt.isListeningLive)
      statusEl.className = `wb-transcript-status${isMuted ? ' is-muted' : (isLive ? ' is-live' : '')}`

      muteBtnEl.className = `wb-btn is-ghost is-sm wb-mute-btn${isMuted ? ' is-muted' : ''}`
      muteBtnEl.textContent = isMuted ? '恢复收音' : '临时静音'
      muteBtnEl.dataset.muted = String(isMuted)
      muteBtnEl.disabled = Boolean(state.busy.toggleAudioMute)

      const primaryStream = streams[0] ?? null
      const activeProvider = primaryStream
        ? providers.find((p) => p.id === primaryStream.providerId)
        : (providers.find((p) => p.connected || p.state === 'connected')
          ?? providers.find((p) => p.enabled && p.id === 'a1-ble')
          ?? providers.find((p) => p.enabled)
          ?? providers[0]
          ?? null)
      const sourceName = primaryStream?.providerName || activeProvider?.name || '听觉中枢'
      const earLabel = describeActiveEarLabel(arbiter)

      headBadgeSlot.replaceChildren(
        isMuted
          ? el('span', { class: 'wb-pill', text: '已临时静音' })
          : isLive
            ? el('span', { class: 'wb-pill is-verified' },
              el('span', { class: 'wb-live-dot', attrs: { 'aria-hidden': 'true' } }),
              `收音中${streams.length > 1 ? ` · ${streams.length} 路` : ''}`,
            )
            : el('span', { class: 'wb-pill', text: arbiter?.state === 'A1_SYNCING_MAC_COVER' ? '同步中' : (activeProvider?.connected ? '已连接待机' : activeProvider?.state === 'scanning' ? '扫描待机' : '待机') }),
        earLabel && !isMuted
          ? el('span', {
            class: `wb-pill${arbiter?.state === 'A1_LIVE_PRIMARY' ? ' is-verified' : (arbiter?.state === 'A1_SYNCING_MAC_COVER' ? ' is-waiting' : '')}`,
            dataset: { activeEarBadge: arbiter?.state ?? '' },
            text: earLabel,
          })
          : null,
      )

      const totalChunks = streams.reduce((n, s) => n + Number(s.chunksReceived ?? 0), 0)
      const totalGaps = streams.reduce((n, s) => n + Number(s.gapCount ?? 0), 0)
      const totalLiveSegs = streams.reduce((n, s) => n + Number(s.segmentsCount ?? 0), 0)

      const macProv = providers.find((p) => p.id === 'mac-audio')
      const parallelHint = arbiter?.state === 'A1_LIVE_PRIMARY' && arbiter?.parallelSystemAudioActive
        ? 'Mac 麦克风已释放，仅监听系统音频'
        : null
      const subtleDetail = isMuted
        ? '已释放 Mac 麦克风与系统音频，点击「恢复收音」继续自动仲裁'
        : (parallelHint
          || primaryStream?.title
          || (arbiter?.state === 'A1_SYNCING_MAC_COVER' ? (arbiter.reasonLabel || 'Mac 耳朵顶班承接中') : null)
          || (!isLive && macProv?.systemAudioFallbackReason ? macProv.systemAudioDetail : null)
          || (!isLive ? activeProvider?.detail : null))

      statusLeftEl.replaceChildren(
        isLive ? el('span', { class: 'wb-live-dot', attrs: { 'aria-hidden': 'true' } }) : null,
        el('strong', { text: earLabel || sourceName }),
        subtleDetail ? el('span', { class: 'wb-hint', text: subtleDetail }) : null,
      )

      const progNode = renderSyncProgressEl(syncProg)
      if (progNode) {
        syncProgressSlot.hidden = false
        syncProgressSlot.replaceChildren(progNode)
      } else {
        syncProgressSlot.hidden = true
        syncProgressSlot.replaceChildren()
      }

      const asr = lt.asrWorker ?? null
      const remoteAsr = asr?.remote ?? null
      const remoteLabel = textOf(remoteAsr?.displayName || settings()?.audioSources?.remoteAsr?.displayName || settings()?.audioSources?.speech?.remoteServiceLabel) || '远端语音服务'
      const remoteAlertLive = resolveRemoteAsrAlert({
        connectionStatus: { audio: { asrWorker: asr, refineQueue: state.snapshot?.connectionStatus?.audio?.refineQueue } },
      })
      const asrLabel = asr?.activeBackend === 'remote_h20'
        ? (lt.refining ? `${remoteLabel} · 精修中` : `${remoteLabel} · 实时快轨`)
        : remoteAlertLive?.kind === 'pair_h20_mcp'
          ? (remoteAlertLive.localFallback ? `${remoteLabel}未接入 · 本地 MLX 兜底` : `${remoteLabel}未接入（点击配置）`)
          : remoteAlertLive?.kind === 'check_credentials'
            ? (remoteAlertLive.localFallback ? `${remoteLabel}鉴权异常 · 本地 MLX 兜底` : `${remoteLabel}鉴权异常（点击检查）`)
            : asr?.fallbackActive
              ? `本地 MLX（${remoteLabel}熔断兜底）`
              : asr?.modelLoaded
                ? '语音模型就绪'
                : asr?.available && asr?.running
                  ? '语音引擎待命'
                  : asr?.available
                    ? '本地语音可用'
                    : '本地语音未就绪'
      const asrCls = asr?.activeBackend === 'remote_h20'
        ? 'wb-pill is-verified'
        : remoteAlertLive?.severity === 'danger'
          ? 'wb-pill is-contested'
          : (remoteAlertLive || asr?.fallbackActive)
            ? 'wb-pill is-waiting'
            : (asr?.modelLoaded ? 'wb-pill is-verified' : 'wb-pill')
      const asrTitleParts = []
      if (asr?.model) asrTitleParts.push(`引擎：${asr.model}`)
      if (remoteAsr?.enabled) {
        const remoteTransport = remoteAsr.effectiveTransport || remoteAsr.resolvedTransport || remoteAsr.transport
        const remoteTarget = remoteTransport === 'dsh_host_mcp'
          ? `DSTN（${remoteAsr.dstnServiceId || 'remote-speech'}）`
          : remoteTransport === 'mcp_http'
            ? (remoteAsr.mcpUrl || remoteAsr.baseUrl)
            : remoteAsr.baseUrl
        asrTitleParts.push(`${remoteLabel}：${remoteTarget}（circuit=${remoteAsr.circuit}）`)
        if (remoteAsr.health?.gpuMemUsedGb != null) {
          asrTitleParts.push(`显存：${remoteAsr.health.gpuMemUsedGb}/${remoteAsr.health.gpuMemTotalGb ?? '?'} GB`)
        }
        if (remoteAsr.lastError) {
          asrTitleParts.push(`原因：${remoteAsr.lastError}`)
        }
      }

      statusRightEl.replaceChildren(
        isLive
          ? el('span', { class: 'wb-pill wb-num', text: `分片 ${totalChunks} · ${totalGaps} 丢包` })
          : el('span', { class: 'wb-hint wb-num', text: `近期 ${arr(lt.segments).length} 条` }),
        isLive && totalLiveSegs > 0
          ? el('span', { class: 'wb-hint wb-num', text: `${totalLiveSegs} 句` })
          : null,
        remoteAlertLive
          ? el('button', {
            class: asrCls,
            type: 'button',
            style: { cursor: 'pointer' },
            dataset: { liveRemoteAsrAlertPill: remoteAlertLive.kind },
            text: asrLabel,
            attrs: asrTitleParts.length ? { title: `${asrTitleParts.join(' · ')}（点击打开听觉设置）` } : undefined,
            onClick: () => openSettingsModal('voice'),
          })
          : el('span', {
            class: asrCls,
            text: asrLabel,
            attrs: asrTitleParts.length ? { title: asrTitleParts.join(' · ') } : undefined,
          }),
      )

      // 更新听觉源/活跃流筛选下拉（仅在选项变化时重建，不打断用户操作）
      const optDefs = [
        { value: 'all', label: '全部听觉源' },
        ...streams.map((s) => ({
          value: `stream:${s.streamId}`,
          label: `实时流：${s.title || s.providerName || s.streamId}`,
        })),
        ...providers.map((p) => ({
          value: p.id,
          label: p.name || p.id,
        })),
      ]
      const optsKey = optDefs.map((o) => `${o.value}:${o.label}`).join('|')
      if (optsKey !== renderedProviderOptsKey) {
        renderedProviderOptsKey = optsKey
        providerSelectEl.replaceChildren(
          ...optDefs.map((o) => el('option', { value: o.value, text: o.label })),
        )
      }
      if (!optDefs.some((o) => o.value === lt.filterProvider)) {
        lt.filterProvider = 'all'
      }
      providerSelectEl.value = lt.filterProvider
      windowSelectEl.value = String(lt.sinceMinutes)
      syncCopilotAndVoiceprints()
    }

    function syncJump() {
      const show = !state.liveTranscript.autoScroll
      jumpBtnEl.hidden = !show
      if (show) {
        const unread = Number(state.liveTranscript.unreadCount || 0)
        jumpBtnEl.replaceChildren(
          svgIcon(ICONS.arrowDown, 12),
          unread > 0 ? `回到最新（+${unread}）` : '回到最新',
        )
      }
    }

    function syncFeed({ forceRebuild = false, skipInputSyncEl = null } = {}) {
      const lt = state.liveTranscript
      if (skipInputSyncEl !== filterInputEl && filterInputEl.value !== lt.query) {
        filterInputEl.value = lt.query
      }
      const list = filteredLiveSegments()
      const filterKey = `${lt.filterProvider}|${lt.query}|${lt.sinceMinutes}`
      const canIncremental = !forceRebuild
        && filterKey === renderedFilterKey
        && renderedIds.size > 0
        && list.length >= renderedIds.size
        && list.slice(0, renderedIds.size).every((s) => renderedIds.has(s.eventId))

      if (lt.error && !list.length) {
        renderedIds.clear()
        renderedFilterKey = filterKey
        feedEl.replaceChildren(
          el('div', { class: 'wb-transcript-empty' },
            el('span', { style: { color: 'var(--wb-danger)' }, text: `加载实时转录失败：${lt.error}` }),
          ),
        )
        syncJump()
        return
      }

      const activePartials = arr(lt.livePartials).filter((p) => {
        if (!p?.text) return false
        if (lt.filterProvider && lt.filterProvider !== 'all') {
          if (lt.filterProvider.startsWith('stream:')) {
            if (p.streamId !== lt.filterProvider.slice(7)) return false
          } else if (p.providerId !== lt.filterProvider) {
            return false
          }
        }
        return true
      })

      const renderPartialRow = (p) => el('div', {
        class: 'wb-transcript-row is-partial',
        dataset: { livePartial: p.streamId || 'partial' },
        style: { opacity: '0.82', fontStyle: 'italic' },
      },
        el('div', { class: 'wb-transcript-meta' },
          el('span', { class: 'wb-pill is-brand', text: '快轨实时出字' }),
          p.latencyMs != null ? el('span', { class: 'wb-hint wb-num', text: `${p.latencyMs}ms` }) : null,
        ),
        el('div', { class: 'wb-transcript-text', text: `${p.text}…` }),
      )

      const syncPartialNodes = () => {
        const kids = Array.isArray(feedEl.children) ? [...feedEl.children] : [...(feedEl.childNodes ?? [])]
        for (const old of kids) {
          if (old?.dataset?.livePartial !== undefined) {
            if (typeof old.remove === 'function') old.remove()
            else if (typeof feedEl.removeChild === 'function') feedEl.removeChild(old)
          }
        }
        for (const p of activePartials) {
          feedEl.appendChild(renderPartialRow(p))
        }
        if (activePartials.length && lt.autoScroll) {
          feedEl.scrollTop = Number(feedEl.scrollHeight || 0)
        }
      }

      if (!list.length && !activePartials.length) {
        renderedIds.clear()
        renderedFilterKey = filterKey
        const msg = lt.loading && !lt.loaded
          ? '正在同步近期转录…'
          : lt.query
            ? `未找到包含「${lt.query}」的转录文本`
            : lt.isListeningLive
              ? '正在收音，等待说话片段转写…'
              : '暂无实时转录文本。按下 A1 听记卡录音或开启本机推流后，逐字文本会在此实时出现。'
        feedEl.replaceChildren(
          el('div', { class: 'wb-transcript-empty' },
            svgIcon(ICONS.mic, 18),
            el('span', { text: msg }),
          ),
        )
        syncJump()
        return
      }

      if (canIncremental) {
        let appended = 0
        for (const seg of list) {
          if (renderedIds.has(seg.eventId)) continue
          renderedIds.add(seg.eventId)
          feedEl.appendChild(buildRow(seg, true))
          appended += 1
        }
        syncPartialNodes()
        if (appended > 0) {
          if (lt.autoScroll) {
            feedEl.scrollTop = Number(feedEl.scrollHeight || 0)
          } else {
            lt.unreadCount += appended
          }
        }
        syncJump()
        return
      }

      const prevScrollTop = Number(feedEl.scrollTop || 0)
      renderedIds.clear()
      renderedFilterKey = filterKey
      const rows = list.map((seg) => {
        renderedIds.add(seg.eventId)
        return buildRow(seg, false)
      })
      feedEl.replaceChildren(...rows, ...activePartials.map(renderPartialRow))
      if (lt.autoScroll) {
        feedEl.scrollTop = Number(feedEl.scrollHeight || 0)
      } else {
        feedEl.scrollTop = prevScrollTop
      }
      syncJump()
    }

    return { rootEl, syncStatus, syncFeed, syncJump }
  }

  function ensureDrawerTranscriptView() {
    if (!drawerTranscriptView) {
      drawerTranscriptView = createLiveTranscriptView({ mode: 'drawer' })
      transcriptDrawerEl.replaceChildren(drawerTranscriptView.rootEl)
    }
    return drawerTranscriptView
  }

  function ensureEmbeddedTranscriptView() {
    if (!embeddedTranscriptView) {
      embeddedTranscriptView = createLiveTranscriptView({ mode: 'embedded' })
    }
    return embeddedTranscriptView
  }

  function syncAllTranscriptViewsStatus() {
    if (state.disposed) return
    drawerTranscriptView?.syncStatus()
    embeddedTranscriptView?.syncStatus()
  }

  function syncAllTranscriptJumpButtons() {
    if (state.disposed) return
    drawerTranscriptView?.syncJump()
    embeddedTranscriptView?.syncJump()
  }

  function syncAllTranscriptViews(opts = {}) {
    if (state.disposed) return
    if (drawerTranscriptView) {
      drawerTranscriptView.syncStatus()
      drawerTranscriptView.syncFeed(opts)
    }
    if (embeddedTranscriptView) {
      embeddedTranscriptView.syncStatus()
      embeddedTranscriptView.syncFeed(opts)
    }
  }

  function syncLivePollTimer() {
    const shouldPoll = !state.disposed
      && state.liveTranscript.isListeningLive
      && (state.liveTranscriptOpen || state.page === 'sources')
    if (shouldPoll && !livePollTimer) {
      livePollTimer = setInterval(() => {
        if (state.disposed) return
        void refreshLiveTranscript({ incremental: true })
      }, 1500)
      livePollTimer?.unref?.()
    } else if (!shouldPoll && livePollTimer) {
      clearInterval(livePollTimer)
      livePollTimer = null
    }
  }

  async function refreshLiveTranscript({ incremental = true, force = false } = {}) {
    if (state.disposed) return
    if (liveFetchInFlight) {
      if (force || incremental) liveFetchQueued = true
      return
    }
    liveFetchInFlight = true
    const lt = state.liveTranscript
    if (!lt.loaded) {
      lt.loading = true
      syncAllTranscriptViews()
    }
    try {
      const qs = new URLSearchParams({
        limit: '160',
        sinceMinutes: String(lt.sinceMinutes),
      })
      const data = await api(`/audio/recent?${qs.toString()}`)
      if (state.disposed) return
      const prevLive = lt.isListeningLive
      lt.loading = false
      lt.loaded = true
      lt.error = ''
      lt.activeStreams = arr(data?.activeStreams)
      lt.isListeningLive = Boolean(data?.isListeningLive || lt.activeStreams.length > 0)
      if (Array.isArray(data?.providers)) lt.providers = data.providers
      if (data?.arbiter) lt.arbiter = data.arbiter
      if (data?.asrWorker) lt.asrWorker = data.asrWorker
      lt.refining = data?.refining ?? null
      lt.livePartials = arr(data?.livePartials)
      lt.segments = arr(data?.segments)
      lt.lastUpdatedAt = new Date().toISOString()
      if (Number.isFinite(Number(data?.audioRevision))) {
        state.liveAudioRevision = Math.max(state.liveAudioRevision, Number(data.audioRevision))
      }
      if (prevLive !== lt.isListeningLive) {
        renderHeader()
      }
      syncAllTranscriptViews({ forceRebuild: !incremental })
      syncLivePollTimer()
    } catch (err) {
      if (state.disposed) return
      lt.loading = false
      lt.error = err?.message ?? String(err)
      syncAllTranscriptViews()
    } finally {
      liveFetchInFlight = false
      if (liveFetchQueued && !state.disposed) {
        liveFetchQueued = false
        void refreshLiveTranscript({ incremental: true })
      }
    }
  }

  function toggleLiveTranscriptDrawer(forceState = null) {
    const next = typeof forceState === 'boolean' ? forceState : !state.liveTranscriptOpen
    state.liveTranscriptOpen = next
    transcriptDrawerEl.hidden = !next
    if (next) {
      ensureDrawerTranscriptView()
      syncAllTranscriptViews({ forceRebuild: false })
      void refreshLiveTranscript({ incremental: state.liveTranscript.loaded })
      void refreshLiveContext()
      void refreshVoiceprints({ render: false })
    }
    renderHeader()
    syncLivePollTimer()
  }

  async function loadRecordingTranscript(sourceId, { silent = false } = {}) {
    if (!sourceId || state.disposed) return
    const prev = state.recordingTranscripts.get(sourceId)
    if (!silent) {
      state.recordingTranscripts.set(sourceId, { loading: true, error: '', data: prev?.data ?? null })
      if (state.page === 'sources') renderMain()
    }
    try {
      const data = await api(`/recordings/${encodeURIComponent(sourceId)}/transcript?limit=500`)
      if (state.disposed) return
      state.recordingTranscripts.set(sourceId, { loading: false, error: '', data })
      if (state.page === 'sources') renderMain()
    } catch (err) {
      if (state.disposed) return
      state.recordingTranscripts.set(sourceId, {
        loading: false,
        error: err?.message ?? String(err),
        data: prev?.data ?? null,
      })
      if (state.page === 'sources') renderMain()
    }
  }

  function toggleRecordingTranscript(sourceId, { liveActive = false } = {}) {
    if (!sourceId) return
    if (state.expandedRecordingIds.has(sourceId)) {
      state.expandedRecordingIds.delete(sourceId)
      renderMain()
      return
    }
    state.expandedRecordingIds.add(sourceId)
    const cached = state.recordingTranscripts.get(sourceId)
    if (!cached?.data || liveActive) {
      void loadRecordingTranscript(sourceId, { silent: Boolean(cached?.data) })
    }
    renderMain()
  }

  function scheduleSaveReferences() {
    if (refSaveTimer) clearTimeout(refSaveTimer)
    refSaveTimer = setTimeout(async () => {
      refSaveTimer = null
      try {
        await api('/references', {
          method: 'PUT',
          body: { references: state.references, draft: state.draftQuestion },
        })
      } catch (err) {
        toast(`保存失败：${err.message}`)
      }
    }, 350)
  }

  function addReference(ref) {
    if (!ref) return
    const key = referenceKey(ref)
    if (!state.references.some((r) => referenceKey(r) === key)) {
      state.references = appendReference(state.references, ref).references
      scheduleSaveReferences()
    }
    void api('/references/register', { method: 'POST', body: ref })
      .then((reg) => {
        const enriched = {
          ...ref,
          refId: reg?.refId ?? ref.refId,
          token: reg?.token ?? ref.token,
          label: reg?.reference?.label ?? ref.title,
        }
        bridge?.pushReference?.(enriched)
      })
      .catch(() => {
        bridge?.pushReference?.(ref)
      })
    renderHeader()
    toast(`已引用：${ref.title || ref.label || '页面区域'}`)
  }

  function dropReference(id) {
    state.references = removeReference(state.references, id)
    bridge?.removeReference?.(id)
    scheduleSaveReferences()
    renderHeader()
  }

  async function locateReference(ref) {
    if (!ref) return
    let resolved = ref
    if (ref.refId && !ref.surfaceId && !ref.id) {
      try {
        const res = await api(`/references/${encodeURIComponent(ref.refId)}`)
        if (res?.snapshot) resolved = { ...res.snapshot, type: res.type, label: res.label }
      } catch (err) { void err }
    }
    const objRef = resolved.snapshot?.objectRef ?? { type: resolved.type, id: resolved.id }
    const surfaceId = resolved.surfaceId || (objRef?.type && objRef?.id ? `${objRef.type}:${objRef.id}` : '')
    if (objRef?.type === 'matter' && objRef.id) {
      navigateTo('matter', { matterId: objRef.id })
    } else if (objRef?.type === 'ticket' && objRef.id) {
      navigateTo('tickets', { ticketId: objRef.id })
    } else if (objRef?.type === 'todo' && objRef.id) {
      navigateTo('today', { todoId: objRef.id })
    } else if (['person', 'domain', 'project', 'directive', 'material'].includes(objRef?.type) && objRef.id) {
      navigateTo('memory', { focusGraphNodeId: objRef.id })
    } else if (objRef?.type === 'claim' && objRef.id) {
      const m = arr(state.snapshot?.matters).find((mt) => mt.id === resolved.itemId)
      if (m) navigateTo('matter', { matterId: m.id })
    }
    setTimeout(() => {
      if (state.disposed) return
      const esc = (v) => String(v ?? '').replace(/["\\]/g, '\\$&')
      const target = (surfaceId && mainEl.querySelector?.(`[data-wb-surface="${esc(surfaceId)}"]`))
        || (objRef?.id && mainEl.querySelector?.(`[data-graph-node-id="${esc(objRef.id)}"]`))
        || (resolved.regionId && mainEl.querySelector?.(`[data-wb-region="${esc(resolved.regionId)}"]`))
        || null
      if (target) {
        target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        target.classList?.remove?.('wb-locate-pulse')
        target.classList?.add?.('wb-locate-pulse')
        setTimeout(() => target.classList?.remove?.('wb-locate-pulse'), 2200)
      }
    }, 120)
  }

  async function setDensity(next) {
    const density = next === 'compact' ? 'compact' : 'comfortable'
    if (state.density === density) return
    state.density = density
    root.dataset.density = density
    renderHeader()
    renderMain()
    try {
      await api('/settings', { method: 'PATCH', body: { uiDensity: density } })
    } catch (err) {
      toast(`保存失败：${err.message}`)
    }
  }

  async function runBusy(key, fn) {
    if (state.busy[key]) return
    state.busy[key] = true
    renderHeader()
    renderMain()
    try {
      return await fn()
    } finally {
      state.busy[key] = false
      if (!state.disposed) {
        renderHeader()
        renderMain()
      }
    }
  }

  // ── 微型语义组件 ──

  function authorityBadge(authority) {
    const m = authorityMeta(authority)
    return el('span', { class: `wb-auth tone-${m.tone}`, attrs: { title: m.hint } }, m.label)
  }

  function statusPill(status, kind = 'matter') {
    const m = kind === 'claim' ? claimStatusMeta(status) : matterStatusMeta(status)
    const cls = m.tone === 'contested' ? 'is-contested'
      : m.tone === 'verified' ? 'is-verified'
      : m.tone === 'waiting' ? 'is-waiting'
      : m.tone === 'active' ? 'is-brand'
      : 'is-excluded'
    return el('span', { class: `wb-pill ${cls}`, text: m.label })
  }

  function toggleRow(label, checked, onChange, { icon = null, title = '', focusKey = '' } = {}) {
    return el('label', { class: 'wb-toggle-row', attrs: title ? { title } : undefined },
      el('span', { class: 'wb-toggle-label' }, icon ? svgIcon(icon, 14) : null, label),
      el('input', {
        class: 'wb-switch',
        type: 'checkbox',
        checked: Boolean(checked),
        dataset: focusKey ? { focusKey } : undefined,
        onChange: (e) => onChange(e.target.checked),
      }),
    )
  }

  function navigateTo(page, {
    matterId = null,
    highlightMatterId = null,
    focusGraphNodeId = null,
    ticketFilter = null,
    ticketWorkspace = null,
    ticketId = null,
    todaySection = null,
    todayProgressFilter = null,
    todoId = null,
    sourcesSection = null,
  } = {}) {
    state.page = page === 'telemetry' ? 'sources' : page
    state.searchOpen = false
    searchPanelEl.hidden = true
    if (state.page === 'today') {
      if (todayProgressFilter && ['all', 'triage', 'healthy'].includes(todayProgressFilter)) {
        state.todoProgressFilter = todayProgressFilter
        if (todayProgressFilter === 'healthy') state.todoHealthyExpanded = true
      }
      if (todoId) state.focusedTodoId = todoId
      if (ticketId) {
        state.focusedTicketId = ticketId
        state.expandedTickets.add(ticketId)
      }
    }
    if (state.page === 'tickets') {
      if (ticketFilter) state.ticketFilter = ticketFilter
      if (ticketWorkspace) state.ticketWorkspace = ticketWorkspace
      if (ticketId) {
        state.focusedTicketId = ticketId
        state.expandedTickets.add(ticketId)
        const hit = arr(state.snapshot?.tickets?.items).find((t) => t.ticketId === ticketId)
        if (hit) {
          if (['waiting_human', 'failed', 'reviewable'].includes(hit.status)) state.ticketFilter = 'triage'
          else if (['working', 'queued'].includes(hit.status)) state.ticketFilter = 'healthy'
          else state.ticketFilter = 'all'
        }
      }
    }
    if (state.page === 'memory') {
      if (focusGraphNodeId) state.graphFocusNodeId = focusGraphNodeId
      void loadGraph({ silent: Boolean(state.graphData) })
    } else {
      disposeMemoryGraph()
    }
    if (page === 'matters') {
      state.highlightMatterId = highlightMatterId || null
      if (highlightMatterId) {
        const target = arr(state.snapshot?.matters).find((m) => m.id === highlightMatterId)
        state.filterDomain = 'all'
        state.filterAttentionOnly = false
        state.filterContestedOnly = false
        state.filterText = ''
        if (target && !['active', 'waiting', 'snoozed'].includes(target.status)) state.filterStatus = 'all'
      }
    } else {
      state.highlightMatterId = null
    }
    if (page === 'matter' && matterId) {
      if (state.matterId !== matterId) {
        state.matterDetail = null
        state.matterShowAllTimelineNodes = false
        state.matterEntityFilter = null
        state.matterExpandedNodes.clear()
        state.matterExpandedSummaries.clear()
        state.matterHighlightNodeId = null
        state.matterShowAllSnapshot = false
        state.matterPerspectivesOpen = false
      }
      void loadMatter(matterId)
    } else {
      state.matterId = null
      state.matterDetail = null
      state.matterEntityFilter = null
      state.matterHighlightNodeId = null
    }
    renderHeader()
    renderMain({ resetScroll: true, reason: 'navigate' })
    if (state.page === 'sources') {
      void refreshLiveTranscript({ incremental: state.liveTranscript.loaded })
      void refreshLiveContext()
      void refreshVoiceprints({ render: true, reason: 'background' })
      void refreshInfra({ refreshSync: true, render: true })
    }
    syncLivePollTimer()
    if (state.page === 'today' && todaySection) {
      const esc = (v) => String(v ?? '').replace(/["\\]/g, '\\$&')
      const secEl = mainEl.querySelector?.(`[data-wb-today-section="${esc(todaySection)}"]`)
      if (secEl && typeof secEl.scrollIntoView === 'function') {
        secEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    } else if (state.page === 'sources' && sourcesSection === 'voiceprint') {
      const vpEl = findFirstEl(mainEl, (n) => n.dataset?.voiceprintCenter === 'true')
      if (vpEl && typeof vpEl.scrollIntoView === 'function') {
        vpEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    } else {
      mainEl.scrollTop = 0
    }
  }

  function formatBreakerSummary(breaker) {
    if (!breaker || typeof breaker !== 'object') return '异常保护'
    const reason = String(breaker.reason ?? '').trim()
    const errorCode = String(breaker.errorCode ?? '').trim()
    if (reason && errorCode && !reason.includes(errorCode)) {
      return `[${errorCode}] ${reason}`
    }
    return reason || (errorCode ? `错误码 ${errorCode}` : '异常保护')
  }

  /**
   * 归约 H20 远端语音可操作异常，供首页、来源页、实时字幕与听觉设置统一做交互兜底提示。
   * - 未接入/配对（REMOTE_ASR_MCP_UNAVAILABLE）与凭据异常：主动透出至首页并引导一键接入或切回仅本机 MLX；
   * - 临时网络断连且已回落本机 MLX：仅在来源页与实时状态中提示，避免短暂网络波动打扰首页。
   */
  function resolveRemoteAsrAlert(snap = state.snapshot) {
    const audioConn = snap?.connectionStatus?.audio ?? snap?.connectionStatus?.capture?.audio ?? null
    const asr = audioConn?.asrWorker ?? null
    const remote = asr?.remote ?? null
    const cfgRemote = settings()?.audioSources?.remoteAsr ?? {}
    const enabled = remote ? remote.enabled === true : cfgRemote.enabled === true
    const mode = textOf(remote?.mode || cfgRemote.mode) || 'auto'
    if (!enabled || mode === 'local_mlx' || remote?.lastHealthOk === true) return null
    const detail = textOf(remote?.lastError)
    if (!detail) return null
    const errorCode = textOf(remote?.lastErrorCode || asr?.lastErrorCode)
    const rawAction = textOf(remote?.actionRequired)
    let kind = ''
    if (
      rawAction === 'pair_h20_mcp'
      || errorCode === 'REMOTE_ASR_MCP_UNAVAILABLE'
      || /尚未接入|尚未建立接入|配对码|未启用\s*MCP/u.test(detail)
    ) {
      kind = 'pair_h20_mcp'
    } else if (
      rawAction === 'check_credentials'
      || errorCode === 'REMOTE_ASR_UNAUTHORIZED'
      || errorCode === 'REMOTE_ASR_HMAC_INVALID'
    ) {
      kind = 'check_credentials'
    } else if (rawAction === 'check_connection' || remote?.circuit === 'open') {
      kind = 'check_connection'
    } else {
      return null
    }
    const localFallback = Boolean(asr?.localAvailable !== false && mode !== 'remote_h20' && mode !== 'remote_service')
    const queuedRefine = Number(audioConn?.refineQueue?.queued ?? 0)
    const serviceId = textOf(remote?.dstnServiceId || cfgRemote.dstnServiceId) || 'remote-speech'
    const serviceLabel = textOf(remote?.displayName || cfgRemote.displayName || settings()?.audioSources?.speech?.remoteServiceLabel) || '远端语音服务'
    let headline = ''
    let severity = localFallback ? 'warn' : 'danger'
    let primaryLabel = '听觉设置'
    let promoteToHome = !localFallback
    if (kind === 'pair_h20_mcp') {
      headline = localFallback
        ? `${serviceLabel}（${serviceId}）尚未在当前客户端接入，已自动降级为本机 MLX${queuedRefine > 0 ? `（${queuedRefine} 条慢轨精修待接入）` : ''}`
        : `${serviceLabel}（${serviceId}）尚未在当前客户端接入，当前无法执行远端语音转写`
      severity = localFallback ? 'warn' : 'danger'
      primaryLabel = '去听觉设置接入'
      promoteToHome = true
    } else if (kind === 'check_credentials') {
      headline = localFallback
        ? `${serviceLabel}凭据校验失败（${errorCode || 'AUTH'}），已暂降级为本机 MLX`
        : `${serviceLabel}凭据校验失败（${errorCode || 'AUTH'}）`
      severity = 'danger'
      primaryLabel = '检查听觉设置'
      promoteToHome = true
    } else {
      headline = localFallback
        ? `${serviceLabel}暂不可达，已自动降级为本机 MLX${queuedRefine > 0 ? `（${queuedRefine} 条慢轨精修排队中）` : ''}`
        : `${serviceLabel}不可达，当前无法执行远端语音转写`
      severity = localFallback ? 'warn' : 'danger'
      primaryLabel = '检查听觉设置'
      promoteToHome = !localFallback
    }
    return {
      kind,
      errorCode,
      severity,
      headline,
      detail,
      serviceId,
      serviceLabel,
      localFallback,
      queuedRefine,
      primaryLabel,
      promoteToHome,
      key: `${kind}:${errorCode}:${detail}`,
    }
  }

  async function switchToLocalAsrOnly() {
    await runBusy('disableRemoteAsr', async () => {
      await api('/settings', {
        method: 'PATCH',
        body: { audioSources: { remoteAsr: { enabled: false } } },
      })
      state.dismissedRemoteAsrAlertKey = ''
      if (state.settingsDraft) {
        state.settingsDraft.remoteAsrEnabled = false
      }
      await loadState({ silent: true })
      if (state.modal?.kind === 'settings') renderModal()
      toast('已切换为仅本机 MLX，可随时在「听觉设置」重新开启远端语音路线')
    })
  }

  function renderRemoteAsrAlertBanner(snap = state.snapshot, { surface = 'home' } = {}) {
    const alert = resolveRemoteAsrAlert(snap)
    if (!alert) return null
    if (surface === 'home') {
      if (!alert.promoteToHome) return null
      if (state.dismissedRemoteAsrAlertKey && state.dismissedRemoteAsrAlertKey === alert.key) return null
    }
    const cls = alert.severity === 'danger' ? 'wb-banner is-danger' : 'wb-banner is-warn'
    return el('div', {
      class: cls,
      attrs: { role: 'alert' },
      dataset: {
        remoteAsrAlertBanner: surface,
        remoteAsrAlertKind: alert.kind,
        ...(alert.errorCode ? { remoteAsrAlertCode: alert.errorCode } : {}),
      },
    },
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0', flex: '1 1 240px' } },
        el('strong', { style: { fontSize: '12.5px', lineHeight: '1.35' }, text: alert.headline }),
        el('span', { style: { fontSize: '11.5px', opacity: '0.88', lineHeight: '1.4', wordBreak: 'break-word' }, text: alert.detail }),
      ),
      el('div', { class: 'wb-action-row' },
        surface !== 'settings'
          ? el('button', {
            class: alert.severity === 'danger' ? 'wb-btn is-danger is-sm' : 'wb-btn is-primary is-sm',
            type: 'button',
            dataset: { remoteAsrAlertFixBtn: surface },
            text: alert.primaryLabel,
            onClick: () => openSettingsModal('voice'),
          })
          : null,
        alert.localFallback && alert.kind !== 'check_connection'
          ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: Boolean(state.busy.disableRemoteAsr),
            dataset: { remoteAsrAlertLocalOnlyBtn: surface },
            text: state.busy.disableRemoteAsr ? '切换中…' : '暂用本机 MLX',
            onClick: () => void switchToLocalAsrOnly(),
          })
          : null,
        surface === 'home'
          ? el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            dataset: { remoteAsrAlertDismissBtn: surface },
            text: '暂不提示',
            onClick: () => {
              state.dismissedRemoteAsrAlertKey = alert.key
              renderMain()
            },
          })
          : null,
      ),
    )
  }

  // ── 顶栏渲染（极简、状态靠色点与图标表达） ──

  function renderHeader() {
    const snap = state.snapshot
    const tel = snap?.telemetry ?? snap?.efficiency
    const freshness = snap?.freshness?.status ?? 'ready'
    const breakerTripped = Boolean(tel?.circuitBreaker?.tripped)
    const contestedCount = arr(snap?.matters).reduce((n, m) => n + Number(m?.claimCounts?.contested ?? 0), 0)
    const activeMattersCount = arr(snap?.matters).filter((m) => ['active', 'waiting'].includes(m.status)).length
    const needsDecisionCount = arr(snap?.attention).filter((f) => Boolean(f?.needsDecision) || Number(f?.claimCounts?.contested ?? 0) > 0).length

    const dotCls = breakerTripped ? 'is-danger'
      : freshness === 'rebuilding' ? 'is-running'
      : freshness === 'stale' ? 'is-stale'
      : ''
    const freshTitle = breakerTripped ? `后台已暂停 · ${formatBreakerSummary(tel?.circuitBreaker)}`
      : freshness === 'rebuilding' ? '正在更新关注列表'
      : freshness === 'stale' ? '有新内容待整理'
      : '已同步'

    const searchInput = el('input', {
      class: 'wb-search-input',
      type: 'search',
      value: state.searchQuery,
      placeholder: '搜索…',
      attrs: { 'aria-label': '全文检索' },
      onInput: (e) => {
        state.searchQuery = e.target.value
        scheduleSearch()
      },
      onFocus: () => {
        if (state.searchQuery.trim() && state.searchResult) {
          state.searchOpen = true
          renderSearchPanel()
        }
      },
      onKeydown: (e) => {
        if (e.key === 'Escape') {
          state.searchOpen = false
          searchPanelEl.hidden = true
        } else if (e.key === 'Enter') {
          state.searchQuery = e.target.value
          void executeSearch()
        }
      },
    })

    const densitySwitch = el('div', { class: 'wb-segmented', attrs: { role: 'group', 'aria-label': '视图密度' } },
      ...DENSITY_OPTIONS.map((opt) => el('button', {
        type: 'button',
        text: opt.label,
        attrs: { 'aria-pressed': String(state.density === opt.value), title: opt.title },
        onClick: () => void setDensity(opt.value),
      })),
    )

    const audioConnHeader = snap?.connectionStatus?.audio ?? snap?.connectionStatus?.capture?.audio ?? null
    const liveStreamsHeader = state.liveTranscript.loaded
      ? arr(state.liveTranscript.activeStreams)
      : arr(audioConnHeader?.activeStreams)
    const arbiterHeader = currentAudioArbiter()
    const isAudioMuted = Boolean(arbiterHeader?.muted || arbiterHeader?.state === 'MUTED')
    const isSyncingA1 = arbiterHeader?.state === 'A1_SYNCING_MAC_COVER' || Boolean(currentSyncProgress(arbiterHeader, audioConnHeader?.providers))
    const isListeningLive = !isAudioMuted && (state.liveTranscript.isListeningLive || liveStreamsHeader.length > 0)
    const pendingVpCount = pendingVoiceprintCount()
    const earHeaderShort = isAudioMuted
      ? '已静音'
      : arbiterHeader?.state === 'A1_LIVE_PRIMARY'
        ? (arbiterHeader?.parallelSystemAudioActive ? 'A1 + 系统音频' : 'A1 卡片')
        : isSyncingA1
          ? 'Mac 同步中'
          : (arbiterHeader?.macCapturing ? 'Mac 兜底' : '')

    const topbar = el('div', { class: 'wb-topbar' },
      el('div', { class: 'wb-brand', attrs: { title: freshTitle } },
        el('div', { class: 'wb-brand-mark' }, svgIcon(ICONS.sparkle, 15)),
        el('h1', { class: 'wb-brand-title', text: '小助理' }),
        el('span', { class: `wb-dot ${dotCls}`, attrs: { 'aria-label': freshTitle } }),
      ),
      el('div', { class: 'wb-search-wrap' },
        el('span', { class: 'wb-search-icon' }, svgIcon(ICONS.search, 13)),
        searchInput,
        state.searchQuery ? el('button', {
          class: 'wb-search-clear',
          type: 'button',
          text: '×',
          attrs: { 'aria-label': '清空搜索' },
          onClick: () => {
            state.searchQuery = ''
            state.searchOpen = false
            state.searchResult = null
            searchPanelEl.hidden = true
            renderHeader()
          },
        }) : null,
      ),
      el('div', { class: 'wb-actions' },
        densitySwitch,
        el('button', {
          class: `${isListeningLive ? 'wb-btn is-sm wb-live-entry is-live' : pendingVpCount > 0 ? 'wb-btn is-sm wb-live-entry' : 'wb-icon-btn is-outlined wb-live-entry'}${state.liveTranscriptOpen ? ' is-active' : ''}`,
          type: 'button',
          dataset: {
            liveTranscriptEntry: 'true',
            listening: String(isListeningLive),
            pendingVoiceprints: String(pendingVpCount),
          },
          attrs: {
            title: isListeningLive
              ? `实时转录（收音中 · ${Math.max(1, liveStreamsHeader.length)} 路${pendingVpCount > 0 ? ` · ${pendingVpCount} 段声音待确认` : ''}）`
              : pendingVpCount > 0
                ? `实时转录（有 ${pendingVpCount} 段未知声音待试听标注）`
                : '实时转录',
            'aria-label': isListeningLive
              ? '实时转录（收音中）'
              : pendingVpCount > 0
                ? `实时转录（${pendingVpCount} 段声音待确认）`
                : '实时转录',
            'aria-pressed': String(state.liveTranscriptOpen),
          },
          onClick: () => toggleLiveTranscriptDrawer(),
        },
          isListeningLive ? el('span', { class: 'wb-live-dot', attrs: { 'aria-hidden': 'true' } }) : null,
          svgIcon(ICONS.mic, 14),
          isListeningLive
            ? el('span', { text: earHeaderShort ? `收音中 · ${earHeaderShort}` : '收音中' })
            : (isSyncingA1 ? el('span', { text: '同步中' }) : null),
          pendingVpCount > 0
            ? el('span', { class: 'wb-live-vp-badge wb-num', dataset: { liveVpBadge: 'true' }, text: String(pendingVpCount) })
            : null,
        ),
        arbiterHeader ? el('button', {
          class: `wb-btn is-sm is-ghost wb-mute-btn${isAudioMuted ? ' is-muted' : ''}`,
          type: 'button',
          disabled: Boolean(state.busy.toggleAudioMute),
          dataset: {
            audioMuteToggle: 'true',
            topbarMute: 'true',
            muted: String(isAudioMuted),
          },
          attrs: {
            title: isAudioMuted ? '恢复自动双耳收音' : '临时静音（立即释放麦克风）',
            'aria-label': isAudioMuted ? '恢复收音' : '临时静音',
            'aria-pressed': String(isAudioMuted),
          },
          text: isAudioMuted ? '恢复收音' : '静音',
          onClick: () => void toggleAudioMute(),
        }) : null,
        el('button', {
          class: `wb-icon-btn is-outlined${state.page === 'memory' ? ' is-active' : ''}`,
          type: 'button',
          attrs: { title: '记忆图谱（档案柜）', 'aria-label': '记忆图谱', 'aria-pressed': String(state.page === 'memory') },
          onClick: () => navigateTo(state.page === 'memory' ? 'today' : 'memory'),
        }, svgIcon(ICONS.graph, 14)),
        el('button', {
          class: `wb-icon-btn is-outlined${state.page === 'sources' ? ' is-active' : ''}${snap?.capabilities?.assistantWorkspaceHealth?.ok === false ? ' is-alert' : ''}`,
          type: 'button',
          attrs: { title: '来源与同步', 'aria-label': '来源与同步', 'aria-pressed': String(state.page === 'sources') },
          onClick: () => navigateTo(state.page === 'sources' ? 'today' : 'sources'),
        }, svgIcon(ICONS.sync, 14)),
        el('button', {
          class: `wb-icon-btn is-outlined${(state.busy.refresh || state.busy.refreshTodos) ? ' wb-spin' : ''}`,
          type: 'button',
          disabled: Boolean(state.busy.refresh || state.busy.refreshTodos),
          attrs: {
            title: state.page === 'today' ? '立即整理今日待办' : '刷新简报',
            'aria-label': state.page === 'today' ? '刷新今日待办' : '刷新简报',
          },
          onClick: () => {
            if (state.page === 'today') {
              void runRefreshDailyTodos()
            } else {
              void runBusy('refresh', async () => {
                await api('/understanding/refresh', { method: 'POST', body: { force: true } })
                await loadState({ silent: true })
                toast('已刷新简报')
              })
            }
          },
        }, svgIcon(ICONS.sparkle, 14)),
        el('button', {
          class: `wb-icon-btn is-outlined${breakerTripped ? ' is-alert' : ''}`,
          type: 'button',
          attrs: { title: breakerTripped ? '用量与运维（后台已暂停）' : '用量与运维', 'aria-label': '用量与运维' },
          onClick: () => openOpsModal(),
        }, svgIcon(ICONS.activity, 14)),
        bridge ? el('button', {
          class: `wb-btn is-sm${state.railOpen ? ' is-primary' : ' is-subtle'}`,
          type: 'button',
          attrs: { title: state.railOpen ? '收起右侧小助理对话' : '展开右侧小助理对话', 'aria-label': '小助理对话', 'aria-pressed': String(state.railOpen) },
          onClick: () => { state.railOpen = bridge.toggleRail(); renderHeader() },
        }, svgIcon(ICONS.chat, 13), state.railOpen ? '收起小助理' : '小助理') : null,
        el('button', {
          class: 'wb-icon-btn is-outlined',
          type: 'button',
          attrs: { title: '设置', 'aria-label': '设置' },
          onClick: () => openSettingsModal(),
        }, svgIcon(ICONS.gear, 14)),
      ),
    )

    const ticketCounts = snap?.tickets?.counts ?? {}
    const ticketTriageCount = Number(ticketCounts.triage ?? 0)
    const ticketActiveTotal = Number(ticketCounts.active ?? 0) + Number(ticketCounts.failed ?? 0)
    const ticketAlert = Number(ticketCounts.waiting_human ?? 0) > 0 || Number(ticketCounts.failed ?? 0) > 0
    const todoCounts = snap?.dailyTodo?.counts ?? {}
    const todayOpenTotal = Number(todoCounts.daily ?? 0) + Number(todoCounts.inProgress ?? 0)
    const todayAlert = Number(todoCounts.inProgressWaiting ?? 0) > 0
      || Number(todoCounts.inProgressFailed ?? 0) > 0
      || Number(todoCounts.dailyAttention ?? 0) > 0
      || Number(todoCounts.doneUnreadFindings ?? 0) > 0

    const navTabs = [
      { id: 'today', label: '今日', badge: todayOpenTotal || null, alert: todayAlert },
      { id: 'attention', label: '简报', badge: needsDecisionCount || null, alert: needsDecisionCount > 0 || contestedCount > 0 },
      { id: 'tickets', label: '执行', badge: ticketTriageCount || ticketActiveTotal || null, alert: ticketAlert },
      { id: 'matters', label: '事情', badge: activeMattersCount || null, alert: false },
    ]
    const activeTab = state.page === 'matter' ? 'matters' : state.page
    const nav = el('nav', { class: 'wb-nav', attrs: { 'aria-label': '工作台导航' } },
      ...navTabs.map((t) => el('button', {
        type: 'button',
        class: 'wb-nav-tab',
        attrs: { 'aria-current': activeTab === t.id ? 'page' : null },
        onClick: () => navigateTo(t.id),
      },
        el('span', { text: t.label }),
        t.badge ? el('span', { class: `wb-tab-badge wb-num${t.alert ? ' is-alert' : ''}`, text: String(t.badge) }) : null,
      )),
      (state.page === 'memory' || state.page === 'sources') ? el('button', {
        type: 'button',
        class: 'wb-nav-tab',
        attrs: { 'aria-current': 'page' },
        onClick: () => navigateTo('today'),
      }, el('span', { text: state.page === 'memory' ? '记忆图谱' : '来源与同步' })) : null,
    )

    headerEl.replaceChildren(topbar, nav)
  }

  // ── 全局检索 ──

  function scheduleSearch() {
    if (searchTimer) clearTimeout(searchTimer)
    const q = state.searchQuery.trim()
    if (!q) {
      state.searchOpen = false
      state.searchResult = null
      searchPanelEl.hidden = true
      return
    }
    searchTimer = setTimeout(() => { void executeSearch() }, SEARCH_DEBOUNCE_MS)
  }

  async function executeSearch() {
    const q = state.searchQuery.trim()
    if (!q) return
    state.searchOpen = true
    state.searchLoading = true
    state.searchError = ''
    renderSearchPanel()
    try {
      const res = await api(`/search?q=${encodeURIComponent(q)}`)
      if (state.disposed || state.searchQuery.trim() !== q) return
      state.searchResult = res
      state.searchLoading = false
      renderSearchPanel()
    } catch (err) {
      if (state.disposed) return
      state.searchLoading = false
      state.searchError = err.message
      renderSearchPanel()
    }
  }

  function renderSearchPanel() {
    if (!state.searchOpen) {
      searchPanelEl.hidden = true
      return
    }
    searchPanelEl.hidden = false
    const head = el('div', { class: 'wb-search-head' },
      el('strong', { text: `“${state.searchQuery.trim()}”` }),
      el('button', {
        class: 'wb-icon-btn is-sm',
        type: 'button',
        attrs: { 'aria-label': '关闭搜索' },
        onClick: () => { state.searchOpen = false; searchPanelEl.hidden = true },
      }, svgIcon(ICONS.close, 14)),
    )
    if (state.searchLoading) {
      searchPanelEl.replaceChildren(head, el('p', { class: 'wb-hint', text: '搜索中…' }))
      return
    }
    if (state.searchError) {
      searchPanelEl.replaceChildren(head, el('p', { class: 'wb-hint', text: state.searchError }))
      return
    }
    const l2 = arr(state.searchResult?.l2)
    const l1 = arr(state.searchResult?.l1)
    if (!l2.length && !l1.length) {
      searchPanelEl.replaceChildren(head, el('p', { class: 'wb-hint', text: '无匹配结果' }))
      return
    }

    const body = []
    if (l2.length) {
      body.push(el('div', {},
        el('p', { class: 'wb-search-group-title', text: `相关事情 · ${l2.length}` }),
        ...l2.slice(0, 8).map((hit) => el('div', { class: 'wb-search-hit' },
          el('div', { class: 'wb-search-hit-top' },
            el('div', { class: 'wb-meta-row' },
              el('strong', { text: hit.title || hit.label || hit.subjectId || hit.ownerId }),
              authorityBadge(hit.authority),
            ),
            hit.subjectKind === 'matter' || hit.ownerKind === 'matter'
              ? el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                text: '打开',
                onClick: () => navigateTo('matter', { matterId: hit.subjectId ?? hit.ownerId }),
              })
              : null,
          ),
          el('blockquote', { class: 'wb-quote', text: hit.matchedQuote }),
        )),
      ))
    }
    if (l1.length) {
      body.push(el('div', {},
        el('p', { class: 'wb-search-group-title', text: `原始记录 · ${l1.length}` }),
        ...l1.slice(0, 10).map((ev) => el('div', { class: 'wb-search-hit' },
          el('div', { class: 'wb-search-hit-top' },
            el('div', { class: 'wb-meta-row' },
              authorityBadge(ev.authority),
              el('span', { text: ev.role || ev.sourceId }),
              ev.occurredAt ? el('span', { class: 'wb-num', text: formatDateTime(ev.occurredAt, tz()) }) : null,
            ),
            el('button', {
              class: 'wb-icon-btn is-sm',
              type: 'button',
              attrs: { title: '引用', 'aria-label': '引用原文' },
              onClick: () => addReference(workspaceReference('evidence', {
                id: ev.eventId,
                title: `${ev.role || '原文'} · ${formatDateTime(ev.occurredAt, tz())}`,
                content: ev.content,
                evidenceIds: [ev.eventId],
                sourceIds: [ev.sourceId],
              }, { path: ['搜索'] })),
            }, svgIcon(ICONS.quote, 13)),
          ),
          el('p', { class: 'wb-evidence-body', text: String(ev.content ?? '').slice(0, 320) }),
        )),
      ))
    }
    searchPanelEl.replaceChildren(head, ...body)
  }

  // ── 通用事情快捷操作（行内状态 / 置顶 / 合并 / 视角） ──

  async function toggleInterpretation(matterId, force = false) {
    if (!force && state.expandedInterpretations.has(matterId)) {
      state.expandedInterpretations.delete(matterId)
      renderMain()
      return
    }
    state.expandedInterpretations.add(matterId)
    const matter = arr(state.snapshot?.matters).find((m) => m.id === matterId)
    const needsFetch = force || !arr(matter?.interpretations).length || matter?.presentation?.state === 'stale'
    if (needsFetch) {
      state.loadingInterpretations.add(matterId)
      renderMain()
      try {
        await api('/focus-presentations', { method: 'POST', body: { focusIds: [matterId], force } })
        await loadState({ silent: true })
        if (state.page === 'matter' && state.matterId === matterId) await loadMatter(matterId, { silent: true })
      } catch (err) {
        toast(`加载视角失败：${err.message}`)
      } finally {
        state.loadingInterpretations.delete(matterId)
        renderMain()
      }
    } else {
      renderMain()
    }
  }

  async function submitDecision(matterId, payload, successMsg) {
    try {
      await api(`/focuses/${encodeURIComponent(matterId)}/decisions`, {
        method: 'POST',
        body: { operationId: opId('dec'), ...payload },
      })
      await loadState({ silent: true })
      if (state.page === 'matter' && state.matterId === matterId) await loadMatter(matterId, { silent: true })
      toast(successMsg)
    } catch (err) {
      toast(`保存失败：${err.message}`)
    }
  }

  async function updateMatterQuick(matter, patch, successMsg) {
    const matterId = matter.id ?? matter.matterId
    try {
      await api(`/materials/${encodeURIComponent(matterId)}`, {
        method: 'PATCH',
        body: {
          targetType: 'matter',
          expectedVersion: matter.version,
          operationId: opId('mat-q'),
          patch,
        },
      })
      await loadState({ silent: true })
      if (state.page === 'matter' && state.matterId === matterId) await loadMatter(matterId, { silent: true })
      toast(successMsg)
    } catch (err) {
      toast(`更新失败：${err.message}`)
    }
  }

  async function executeMergeMatters(targetMatterId, sourceMatterIds, successMsg) {
    const cleanSources = arr(sourceMatterIds).filter((id) => id && id !== targetMatterId)
    if (!targetMatterId || !cleanSources.length) {
      toast('请至少选择 2 项')
      return
    }
    try {
      const res = await api('/matters/merge', {
        method: 'POST',
        body: { targetMatterId, sourceMatterIds: cleanSources, operationId: opId('mrg-mat') },
      })
      state.selectedMergeMatters.clear()
      state.mergeTargetId = ''
      if (state.highlightMatterId && cleanSources.includes(state.highlightMatterId)) {
        state.highlightMatterId = targetMatterId
      }
      await loadState({ silent: true })
      toast(successMsg || `已合并 ${arr(res?.mergedSourceIds).length + 1} 项`)
    } catch (err) {
      toast(`合并失败：${err.message}`)
    }
  }

  function renderInlineStatusSelect(matter) {
    const curStatus = matter.status ?? matter.lifecycleStatus ?? 'active'
    const meta = matterStatusMeta(curStatus)
    return el('select', {
      class: `wb-status-select tone-${meta.tone}`,
      attrs: {
        'aria-label': `切换「${matter.title}」状态`,
        title: '切换状态',
      },
      onClick: (e) => e?.stopPropagation?.(),
      onChange: (e) => {
        e?.stopPropagation?.()
        const nextStatus = e.target.value
        if (!nextStatus || nextStatus === curStatus) return
        void updateMatterQuick(
          matter,
          { lifecycleStatus: nextStatus },
          `已改为${matterStatusMeta(nextStatus).label}`,
        )
      },
    }, ...['active', 'waiting', 'resolved', 'snoozed'].map((st) => el('option', {
      value: st,
      selected: curStatus === st,
      text: matterStatusMeta(st).label,
    })))
  }

  async function updateViewPreference(payload, successMsg) {
    try {
      await api('/view-preferences', { method: 'POST', body: payload })
      await loadState({ silent: true })
      if (state.page === 'matter' && state.matterId && payload?.targetId === state.matterId) {
        await loadMatter(state.matterId, { silent: true })
      }
      if (successMsg) toast(successMsg)
    } catch (err) {
      toast(`操作失败：${err.message}`)
    }
  }

  async function verdictClaimAction(claimId, verdict, matterId) {
    try {
      await api(`/claims/${encodeURIComponent(claimId)}/verdict`, {
        method: 'POST',
        body: { operationId: opId('vc'), verdict },
      })
      await loadState({ silent: true })
      if (state.page === 'matter' && matterId) await loadMatter(matterId, { silent: true })
      toast(verdict === 'verify' ? '已确认为有效事实' : '已否定该待核实条目')
    } catch (err) {
      toast(`操作失败：${err.message}`)
    }
  }

  function renderPinButton(matter) {
    const isPinned = Boolean(matter.pinned ?? matter.userOverrides?.pinned)
    const inAttention = Boolean(matter.attentionTier)
    const tierTip = matter.attentionTier === 'primary' ? '主关注' : matter.attentionTier === 'secondary' ? '次关注' : ''
    const matterId = matter.id ?? matter.matterId
    return el('button', {
      class: `wb-pin-btn${isPinned ? ' is-pinned' : (inAttention ? ' is-in-attention' : '')}`,
      type: 'button',
      text: isPinned ? '★' : '☆',
      attrs: {
        'aria-pressed': String(isPinned),
        'aria-label': isPinned ? `取消置顶「${matter.title}」` : `置顶「${matter.title}」`,
        title: isPinned ? '已置顶 · 点击取消' : (tierTip ? `${tierTip} · 点击置顶` : '置顶到此刻关注'),
      },
      onClick: (e) => {
        e?.stopPropagation?.()
        void updateViewPreference(
          { targetKind: 'matter', targetId: matterId, pinned: !isPinned },
          !isPinned ? '已置顶' : '已取消置顶',
        )
      },
    })
  }

  function renderInterpretationPanel(focus) {
    const id = focus.id ?? focus.matterId
    const loading = state.loadingInterpretations.has(id)
    const options = arr(focus.interpretations)
    const customInput = el('input', {
      class: 'wb-input',
      type: 'text',
      placeholder: '写下你的判断…',
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          const note = customInput.value.trim()
          if (!note) return
          customInput.value = ''
          void submitDecision(id, { choice: 'note', note }, '已记录看法')
        }
      },
    })

    return el('div', { class: 'wb-interp-panel' },
      el('div', { class: 'wb-section-head' },
        el('span', { class: 'wb-section-title', text: '不同视角' }),
        el('button', {
          class: `wb-icon-btn is-sm${loading ? ' wb-spin' : ''}`,
          type: 'button',
          disabled: loading,
          attrs: { title: '刷新视角', 'aria-label': '刷新视角' },
          onClick: () => void toggleInterpretation(id, true),
        }, svgIcon(ICONS.sync, 13)),
      ),
      loading
        ? el('p', { class: 'wb-hint', text: '分析中…' })
        : options.length
          ? options.map((opt) => el('div', { class: 'wb-interp-option' },
            el('div', { class: 'wb-interp-option-head' },
              el('p', { class: 'wb-interp-text', text: opt.text }),
              el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                text: '采用',
                onClick: () => void submitDecision(id, { choice: 'interpretation', interpretationId: opt.id }, '已采用'),
              }),
            ),
            opt.rationale ? el('p', { class: 'wb-interp-rationale', text: opt.rationale }) : null,
          ))
          : null,
      el('div', { class: 'wb-inline-stance' },
        customInput,
        el('button', {
          class: 'wb-btn is-primary is-sm',
          type: 'button',
          text: '保存',
          onClick: () => {
            const note = customInput.value.trim()
            if (!note) return
            customInput.value = ''
            void submitDecision(id, { choice: 'note', note }, '已记录看法')
          },
        }),
      ),
    )
  }

  // ── 视图 1b：高并发执行编排（调度脉冲条 · 待分诊队列 · 15-20+ 执行台） ──

  function ticketStatusMeta(ticket) {
    const st = ticket?.status ?? 'working'
    const wr = ticket?.waitReason ?? null
    if (st === 'waiting_human') {
      const label = wr === 'approval' ? '需批复'
        : wr === 'question' ? '需回答'
        : wr === 'stalled' ? '疑似卡死'
        : wr === 'aborted' ? '已中断'
        : '需拍板'
      return { label, tone: 'waiting', pillCls: 'is-waiting', dotCls: 'is-waiting' }
    }
    if (st === 'failed') return { label: '异常', tone: 'danger', pillCls: 'is-danger', dotCls: 'is-danger' }
    if (st === 'reviewable') return { label: '可验收', tone: 'reviewable', pillCls: 'is-verified', dotCls: 'is-reviewable' }
    if (st === 'queued') return { label: '排队中', tone: 'working', pillCls: 'is-brand', dotCls: 'is-working' }
    if (st === 'working') {
      const phase = ticket?.livePhase ?? ticket?.workingPhase
      const label = phase === 'long_running' ? '长跑中' : '进行中'
      return { label, tone: 'working', pillCls: 'is-brand', dotCls: 'is-working' }
    }
    if (st === 'done') return { label: '已闭环', tone: 'done', pillCls: '', dotCls: '' }
    return { label: '已取消', tone: 'done', pillCls: '', dotCls: '' }
  }

  function formatRelativeAge(isoStr) {
    const ts = Date.parse(isoStr || '')
    if (!Number.isFinite(ts)) return ''
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    if (diffSec < 60) return '刚刚'
    const diffMin = Math.floor(diffSec / 60)
    if (diffMin < 60) return `${diffMin}m`
    const diffHr = Math.floor(diffMin / 60)
    if (diffHr < 24) return `${diffHr}h`
    return `${Math.floor(diffHr / 24)}d`
  }

  function ticketItems() {
    return arr(state.snapshot?.tickets?.items)
  }

  async function runTicketCommand(ticketId, body, successMsg) {
    return runBusy(`ticket:${ticketId}`, async () => {
      try {
        await api(`/tickets/${encodeURIComponent(ticketId)}/command`, {
          method: 'POST',
          body: { operationId: opId('tk'), ...body },
        })
        if (state.replyingTicketId === ticketId) {
          state.replyingTicketId = null
          delete state.replyDrafts[ticketId]
        }
        state.selectedTickets.delete(ticketId)
        await loadState({ silent: true })
        if (state.page === 'matter' && state.matterId) await loadMatter(state.matterId, { silent: true })
        if (successMsg) toast(successMsg)
      } catch (err) {
        toast(`操作失败：${err.message}`)
      }
    })
  }

  async function runBatchTickets(action, ticketIds) {
    const ids = [...new Set(arr(ticketIds).filter(Boolean))]
    if (!ids.length) return
    return runBusy(`ticketBatch:${action}`, async () => {
      try {
        const res = await api('/tickets/batch', {
          method: 'POST',
          body: { action, ticketIds: ids },
        })
        for (const r of arr(res?.results)) {
          if (r.ok) state.selectedTickets.delete(r.ticketId)
        }
        await loadState({ silent: true })
        const label = action === 'accept' ? '验收闭环' : action === 'retry' ? '重试' : '取消'
        toast(`已批量${label} ${Number(res?.succeeded ?? 0)}/${ids.length} 条`)
      } catch (err) {
        toast(`批量操作失败：${err.message}`)
      }
    })
  }

  function sendTicketsToAssistant(tickets) {
    const list = arr(tickets).filter(Boolean)
    if (!list.length) return
    for (const t of list.slice(0, 10)) {
      const headline = t.lastReport?.headline || t.objective || ''
      addReference({
        id: `ticket:${t.ticketId}`,
        surfaceId: `ticket:${t.ticketId}`,
        type: 'ticket',
        title: t.title,
        label: t.title,
        text: `${t.workspaceName || ''} · ${ticketStatusMeta(t).label} · ${headline}`.trim(),
        snapshot: {
          objectRef: { type: 'ticket', id: t.ticketId, revision: t.version ?? 1 },
          title: t.title,
          status: t.status,
          workspaceName: t.workspaceName,
          headline,
        },
      })
    }
    state.selectedTickets.clear()
    renderMain()
  }

  function renderTicketBatchBar(allItems, visibleItems = allItems) {
    const byId = new Map(arr(allItems).map((t) => [t.ticketId, t]))
    const selected = [...state.selectedTickets].map((id) => byId.get(id)).filter(Boolean)
    if (!selected.length) return null
    const acceptIds = selected.filter((t) => ['reviewable', 'waiting_human', 'working'].includes(t.status)).map((t) => t.ticketId)
    const retryIds = selected.filter((t) => ['failed', 'waiting_human'].includes(t.status)).map((t) => t.ticketId)
    const cancelIds = selected.filter((t) => !['done', 'cancelled'].includes(t.status)).map((t) => t.ticketId)

    return el('div', { class: 'wb-merge-bar', dataset: { wbTicketBatchBar: 'true' } },
      el('div', { class: 'wb-meta-row' },
        el('strong', { style: { color: 'var(--wb-brand-text)' }, text: `已选 ${selected.length}` }),
        visibleItems.length > selected.length ? el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          text: `全选 (${visibleItems.length})`,
          onClick: () => {
            for (const it of visibleItems) state.selectedTickets.add(it.ticketId)
            renderMain()
          },
        }) : null,
      ),
      el('div', { class: 'wb-action-row' },
        acceptIds.length ? el('button', {
          class: 'wb-btn is-primary is-sm',
          type: 'button',
          disabled: Boolean(state.busy['ticketBatch:accept']),
          text: `批量验收 (${acceptIds.length})`,
          onClick: () => void runBatchTickets('accept', acceptIds),
        }) : null,
        retryIds.length ? el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          disabled: Boolean(state.busy['ticketBatch:retry']),
          text: `批量重试 (${retryIds.length})`,
          onClick: () => void runBatchTickets('retry', retryIds),
        }) : null,
        cancelIds.length ? el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          disabled: Boolean(state.busy['ticketBatch:cancel']),
          text: `批量取消 (${cancelIds.length})`,
          onClick: () => void runBatchTickets('cancel', cancelIds),
        }) : null,
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          onClick: () => sendTicketsToAssistant(selected),
        }, svgIcon(ICONS.chat, 12), '带入小助理追补'),
        el('button', {
          class: 'wb-icon-btn is-sm',
          type: 'button',
          attrs: { title: '清空选择', 'aria-label': '清空选择' },
          onClick: () => { state.selectedTickets.clear(); renderMain() },
        }, svgIcon(ICONS.close, 13)),
      ),
    )
  }

  function renderTicketExpandDetail(t) {
    const report = t.lastReport
    const delivs = arr(report?.deliverables)
    const ver = report?.verification
    return el('div', { class: 'wb-ticket-expand' },
      el('div', { class: 'wb-meta-row' },
        el('span', { text: `工单 ${t.ticketId}` }),
        t.activeSessionId ? el('span', { text: `会话 ${t.activeSessionId.slice(0, 12)}` }) : null,
        t.attemptCount > 1 ? el('span', { text: `第 ${t.attemptCount} 次尝试` }) : null,
        t.followupCount > 0 ? el('span', { text: `追补 ${t.followupCount} 次` }) : null,
        t.isolationMode === 'worktree' && t.worktreeBranch ? el('span', { text: `分支 ${t.worktreeBranch} (${t.worktreeStatus})` }) : null,
      ),
      t.objective ? el('div', { text: `目标：${t.objective.slice(0, 220)}${t.objective.length > 220 ? '…' : ''}` }) : null,
      ver ? el('div', { text: `验证：${ver.status}${ver.command ? ` · ${ver.command}` : ''}${ver.summary ? ` · ${ver.summary}` : ''}` }) : null,
      delivs.length ? el('div', { class: 'wb-ticket-deliverables' },
        ...delivs.map((d) => el('div', { class: 'wb-ticket-deliv-item' },
          d.ref ? el('span', { class: 'wb-ticket-deliv-ref', text: d.ref }) : null,
          d.summary ? el('span', { text: d.summary }) : null,
        )),
      ) : null,
      report?.nextSuggestion ? el('div', { text: `建议：${report.nextSuggestion}` }) : null,
    )
  }

  function renderTicketInlineReply(t) {
    const isDecide = t.status === 'waiting_human'
    const mode = state.replyModes[t.ticketId] || 'queue'
    const inputEl = el('input', {
      class: 'wb-input',
      type: 'text',
      value: state.replyDrafts[t.ticketId] ?? '',
      placeholder: isDecide ? '输入拍板结论或补充指令…' : '输入追补需求，回车发送…',
      onInput: (e) => { state.replyDrafts[t.ticketId] = e.target.value },
      onKeydown: (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault()
          const msg = inputEl.value.trim()
          if (!msg) return
          void runTicketCommand(
            t.ticketId,
            { action: isDecide ? 'decide' : 'followup', deliveryMode: mode, message: msg },
            isDecide ? '已回复 Worker 继续推进' : '已路由追补指令',
          )
        } else if (e.key === 'Escape') {
          state.replyingTicketId = null
          renderMain()
        }
      },
    })
    return el('div', { class: 'wb-ticket-inline-reply' },
      inputEl,
      t.status === 'working' ? el('button', {
        class: `wb-btn is-sm${mode === 'steer' ? ' is-primary' : ' is-ghost'}`,
        type: 'button',
        attrs: { title: mode === 'steer' ? '中途立即纠偏（steer）' : '下轮顺接（queue）' },
        text: mode === 'steer' ? '立即纠偏' : '顺接',
        onClick: () => {
          state.replyModes[t.ticketId] = mode === 'steer' ? 'queue' : 'steer'
          renderMain()
        },
      }) : null,
      el('button', {
        class: 'wb-btn is-primary is-sm',
        type: 'button',
        text: '发送',
        onClick: () => {
          const msg = inputEl.value.trim()
          if (!msg) return
          void runTicketCommand(
            t.ticketId,
            { action: isDecide ? 'decide' : 'followup', deliveryMode: mode, message: msg },
            isDecide ? '已回复 Worker 继续推进' : '已路由追补指令',
          )
        },
      }),
      el('button', {
        class: 'wb-icon-btn is-sm',
        type: 'button',
        attrs: { 'aria-label': '关闭输入框' },
        onClick: () => { state.replyingTicketId = null; renderMain() },
      }, svgIcon(ICONS.close, 12)),
    )
  }

  function renderTicketEntry(t, { compactRow = false } = {}) {
    const meta = ticketStatusMeta(t)
    const isSelected = state.selectedTickets.has(t.ticketId)
    const isExpanded = state.expandedTickets.has(t.ticketId)
    const isFocused = state.focusedTicketId === t.ticketId
    const isBusy = Boolean(state.busy[`ticket:${t.ticketId}`])
    const headline = t.lastReport?.headline || t.errorMessage || (
      t.status === 'working' && t.todoProgress?.current
        ? `${t.todoProgress.completed}/${t.todoProgress.total} · ${t.todoProgress.current}`
        : t.objective
    )
    const isAutoFallback = t.lastReportSource === 'event_fallback'
    const ageText = formatRelativeAge(t.updatedAt || t.lastActivityAt || t.createdAt)

    const toggleSelect = (checked) => {
      if (checked) state.selectedTickets.add(t.ticketId)
      else state.selectedTickets.delete(t.ticketId)
      renderMain()
    }
    const toggleExpand = () => {
      state.focusedTicketId = t.ticketId
      if (state.expandedTickets.has(t.ticketId)) state.expandedTickets.delete(t.ticketId)
      else state.expandedTickets.add(t.ticketId)
      renderMain()
    }

    const checkbox = el('input', {
      class: 'wb-row-check',
      type: 'checkbox',
      checked: isSelected,
      attrs: { 'aria-label': `勾选工单「${t.title}」` },
      onClick: (e) => e?.stopPropagation?.(),
      onChange: (e) => { e?.stopPropagation?.(); toggleSelect(e.target.checked) },
    })

    const openBtn = openSession && t.activeSessionId ? el('button', {
      class: t.status === 'waiting_human' && ['approval', 'question'].includes(t.waitReason) ? 'wb-btn is-primary is-sm' : 'wb-btn is-ghost is-sm',
      type: 'button',
      text: t.status === 'waiting_human' && t.waitReason === 'approval' ? '去审批 ↗' : '会话 ↗',
      onClick: (e) => {
        e?.stopPropagation?.()
        trackInteraction({ kind: 'handoff_opened', targetType: 'handoff', targetId: t.handoffId || t.ticketId, sessionId: t.activeSessionId })
        openSession(t.activeSessionId)
      },
    }) : null

    if (compactRow) {
      return el('div', {
        dataset: { wbSurface: `ticket:${t.ticketId}`, wbTicketId: t.ticketId, wbTicketStatus: t.status },
      },
        el('div', {
          class: `wb-ticket-row tone-${meta.tone}${isSelected ? ' is-selected' : ''}${isFocused ? ' is-focused' : ''}`,
          onClick: toggleExpand,
        },
          el('div', { class: 'wb-meta-row', style: { flexWrap: 'nowrap' } },
            checkbox,
            el('span', { class: `wb-ticket-dot ${meta.dotCls}` }),
            el('span', { class: `wb-pill ${meta.pillCls}`, text: meta.label }),
          ),
          el('div', { class: 'wb-meta-row', style: { flexWrap: 'nowrap', minWidth: 0 } },
            t.workspaceName ? el('span', { class: 'wb-pill', text: t.workspaceName }) : null,
            t.isolationMode === 'worktree' ? el('span', { class: 'wb-pill is-worktree', text: '⎇ wt' }) : null,
            el('span', { class: 'wb-ticket-row-title', text: t.title }),
          ),
          el('span', { class: 'wb-ticket-row-line', text: headline || '' }),
          el('div', { class: 'wb-action-row', style: { flexWrap: 'nowrap' }, onClick: (e) => e?.stopPropagation?.() },
            t.status === 'reviewable' ? el('button', {
              class: 'wb-btn is-primary is-sm',
              type: 'button',
              disabled: isBusy,
              text: '验收',
              onClick: () => void runTicketCommand(t.ticketId, { action: 'accept' }, `已验收闭环「${t.title}」`),
            }) : null,
            t.status === 'failed' ? el('button', {
              class: 'wb-btn is-subtle is-sm',
              type: 'button',
              disabled: isBusy,
              text: '重试',
              onClick: () => void runTicketCommand(t.ticketId, { action: 'retry' }, `已重新拉起「${t.title}」`),
            }) : null,
            openBtn,
            ageText ? el('span', { class: 'wb-hint wb-num', text: ageText }) : null,
          ),
        ),
        isExpanded ? renderTicketExpandDetail(t) : null,
        state.replyingTicketId === t.ticketId ? renderTicketInlineReply(t) : null,
      )
    }

    const decisionOptions = t.status === 'waiting_human' && !['approval', 'question'].includes(t.waitReason)
      ? arr(t.lastReport?.decisionNeeded?.options)
      : []
    const recommendedOpt = t.lastReport?.decisionNeeded?.recommended || null

    return el('article', {
      class: `wb-ticket-card tone-${meta.tone}${isSelected ? ' is-selected' : ''}${isFocused ? ' is-focused' : ''}`,
      dataset: { wbSurface: `ticket:${t.ticketId}`, wbTicketId: t.ticketId, wbTicketStatus: t.status, wbLabel: t.title },
    },
      el('div', { class: 'wb-ticket-head' },
        el('div', { class: 'wb-meta-row', style: { minWidth: 0, flex: '1 1 auto' } },
          checkbox,
          el('span', { class: `wb-pill ${meta.pillCls}`, text: meta.label }),
          t.workspaceName ? el('span', { class: 'wb-pill', text: t.workspaceName }) : null,
          t.isolationMode === 'worktree' ? el('span', { class: 'wb-pill is-worktree', attrs: { title: t.worktreeBranch || 'worktree' }, text: `⎇ ${t.worktreeBranch || 'worktree'}` }) : null,
          isAutoFallback ? el('span', { class: 'wb-pill', text: '自动摘录' }) : null,
          el('h4', { class: 'wb-ticket-title', text: t.title, onClick: toggleExpand }),
        ),
        el('div', { class: 'wb-meta-row', style: { flex: 'none' } },
          t.matterId && t.matterTitle ? el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: t.matterTitle.slice(0, 14),
            onClick: () => navigateTo('matter', { matterId: t.matterId }),
          }) : null,
          ageText ? el('span', { class: 'wb-hint wb-num', text: ageText }) : null,
        ),
      ),
      headline ? el('p', { class: 'wb-ticket-headline', text: headline }) : null,
      decisionOptions.length ? el('div', { class: 'wb-ticket-options' },
        ...decisionOptions.map((opt) => el('button', {
          class: `wb-ticket-opt-btn${recommendedOpt && opt === recommendedOpt ? ' is-recommended' : ''}`,
          type: 'button',
          disabled: isBusy,
          text: recommendedOpt && opt === recommendedOpt ? `${opt}（推荐）` : opt,
          onClick: () => void runTicketCommand(
            t.ticketId,
            { action: 'decide', selectedOption: opt, message: `按方案执行：${opt}` },
            `已确认方案「${opt}」`,
          ),
        })),
      ) : null,
      el('div', { class: 'wb-ticket-foot' },
        el('div', { class: 'wb-action-row' },
          t.status === 'reviewable' ? el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: isBusy,
            text: '验收闭环',
            onClick: () => void runTicketCommand(t.ticketId, { action: 'accept' }, `已验收闭环「${t.title}」`),
          }) : null,
          t.status === 'failed' ? el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: isBusy,
            text: '续跑',
            onClick: () => void runTicketCommand(t.ticketId, { action: 'retry', newSession: false }, `已续跑「${t.title}」`),
          }) : null,
          t.status === 'failed' ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: isBusy,
            text: '新会话重开',
            onClick: () => void runTicketCommand(t.ticketId, { action: 'retry', newSession: true }, `已新开会话重跑「${t.title}」`),
          }) : null,
          ['waiting_human', 'reviewable', 'working'].includes(t.status) ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: isBusy,
            text: t.status === 'waiting_human' ? '回复' : '追补',
            onClick: () => {
              state.replyingTicketId = state.replyingTicketId === t.ticketId ? null : t.ticketId
              renderMain()
            },
          }) : null,
          ['done', 'cancelled'].includes(t.status) ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: isBusy,
            text: '重开',
            onClick: () => void runTicketCommand(t.ticketId, { action: 'reopen', message: '主人要求重开并继续跟进' }, `已重开「${t.title}」`),
          }) : null,
          !['done', 'cancelled'].includes(t.status) ? el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: isBusy,
            text: '取消',
            onClick: () => void runTicketCommand(t.ticketId, { action: 'cancel' }, `已取消「${t.title}」`),
          }) : null,
        ),
        el('div', { class: 'wb-action-row' },
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: isExpanded ? '收起' : '详情',
            onClick: toggleExpand,
          }),
          openBtn,
        ),
      ),
      state.replyingTicketId === t.ticketId ? renderTicketInlineReply(t) : null,
      isExpanded ? renderTicketExpandDetail(t) : null,
    )
  }

  function renderDispatchPulseSection() {
    const snapTickets = state.snapshot?.tickets
    const counts = snapTickets?.counts ?? {}
    const items = ticketItems()
    const activeCount = Number(counts.active ?? 0) + Number(counts.failed ?? 0)
    if (activeCount <= 0) return []

    const waiting = Number(counts.waiting_human ?? 0)
    const failed = Number(counts.failed ?? 0)
    const reviewable = Number(counts.reviewable ?? 0)
    const healthy = Number(counts.healthy ?? 0)
    const triageItems = items.filter((t) => ['waiting_human', 'failed', 'reviewable'].includes(t.status))
    const healthyItems = items.filter((t) => ['working', 'queued'].includes(t.status))

    const pulseCls = failed > 0 ? 'wb-dispatch-pulse is-danger'
      : waiting > 0 ? 'wb-dispatch-pulse is-alert'
      : 'wb-dispatch-pulse'

    const pulse = el('div', { class: pulseCls, dataset: { wbDispatchPulse: 'true' } },
      el('div', { class: 'wb-dispatch-pulse-chips' },
        waiting > 0 ? el('button', {
          class: 'wb-pulse-chip is-waiting',
          type: 'button',
          text: `⏸ ${waiting} 需拍板`,
          onClick: () => navigateTo('tickets', { ticketFilter: 'triage' }),
        }) : null,
        failed > 0 ? el('button', {
          class: 'wb-pulse-chip is-danger',
          type: 'button',
          text: `! ${failed} 异常`,
          onClick: () => navigateTo('tickets', { ticketFilter: 'triage' }),
        }) : null,
        reviewable > 0 ? el('button', {
          class: 'wb-pulse-chip is-reviewable',
          type: 'button',
          text: `✓ ${reviewable} 可验收`,
          onClick: () => navigateTo('tickets', { ticketFilter: 'triage' }),
        }) : null,
        healthy > 0 ? el('button', {
          class: 'wb-pulse-chip is-working',
          type: 'button',
          text: `● ${healthy} 进行中`,
          onClick: () => {
            if (triageItems.length === 0) {
              state.briefingHealthyExpanded = !state.briefingHealthyExpanded
              renderMain()
            } else {
              navigateTo('tickets', { ticketFilter: 'healthy' })
            }
          },
        }) : null,
      ),
      el('div', { class: 'wb-action-row' },
        healthy > 0 ? el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          text: state.briefingHealthyExpanded ? '收起 ▴' : '展开 ▾',
          onClick: () => { state.briefingHealthyExpanded = !state.briefingHealthyExpanded; renderMain() },
        }) : null,
        el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          text: '执行台 →',
          onClick: () => navigateTo('tickets', { ticketFilter: triageItems.length > 0 ? 'triage' : 'healthy' }),
        }),
      ),
    )

    const blocks = [pulse]

    if (triageItems.length > 0) {
      const topTriage = triageItems.slice(0, 6)
      const batchBar = renderTicketBatchBar(items, topTriage)
      if (batchBar) blocks.push(batchBar)
      blocks.push(el('div', { class: 'wb-ticket-list', dataset: { wbBriefingTriage: 'true' } },
        ...topTriage.map((t) => renderTicketEntry(t, { compactRow: state.density === 'compact' })),
      ))
      if (triageItems.length > topTriage.length) {
        blocks.push(el('div', { class: 'wb-action-row', style: { justifyContent: 'flex-end' } },
          el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            text: `查看全部 ${triageItems.length} 条待分诊 →`,
            onClick: () => navigateTo('tickets', { ticketFilter: 'triage' }),
          }),
        ))
      }
    }

    if (state.briefingHealthyExpanded && healthyItems.length > 0) {
      blocks.push(el('div', { class: 'wb-ticket-list', dataset: { wbBriefingHealthy: 'true' } },
        ...healthyItems.map((t) => renderTicketEntry(t, { compactRow: true })),
      ))
    }

    return blocks
  }

  function renderTicketsPage() {
    const snapTickets = state.snapshot?.tickets
    const counts = snapTickets?.counts ?? {}
    const wsCounts = snapTickets?.workspaceCounts ?? {}
    const allItems = ticketItems()
    const workspaces = arr(settings().workspacePaths)

    let filtered = allItems
    if (state.ticketFilter === 'triage') {
      filtered = filtered.filter((t) => ['waiting_human', 'failed', 'reviewable'].includes(t.status))
    } else if (state.ticketFilter === 'healthy') {
      filtered = filtered.filter((t) => ['working', 'queued'].includes(t.status))
    } else if (state.ticketFilter === 'archived') {
      filtered = filtered.filter((t) => ['done', 'cancelled'].includes(t.status))
    }
    if (state.ticketWorkspace !== 'all') {
      filtered = filtered.filter((t) => t.workspaceName === state.ticketWorkspace)
    }
    const q = state.ticketQuery.trim().toLowerCase()
    if (q) {
      filtered = filtered.filter((t) => (
        String(t.title ?? '').toLowerCase().includes(q)
        || String(t.workspaceName ?? '').toLowerCase().includes(q)
        || String(t.lastReport?.headline ?? '').toLowerCase().includes(q)
        || String(t.objective ?? '').toLowerCase().includes(q)
      ))
    }

    const filterInput = el('input', {
      class: 'wb-input',
      style: { width: '160px', height: '28px', padding: '0 9px', fontSize: '12px' },
      type: 'search',
      value: state.ticketQuery,
      placeholder: '筛选工单…',
      attrs: { 'aria-label': '筛选工单' },
      onInput: (e) => { state.ticketQuery = e.target.value; renderMain() },
    })

    const wsEntries = Object.entries(wsCounts).sort((a, b) => b[1] - a[1])
    const toolbar = el('div', { class: 'wb-toolbar' },
      el('div', { class: 'wb-toolbar-group' },
        el('div', { class: 'wb-segmented', attrs: { role: 'group', 'aria-label': '工单状态筛选' } },
          ...[
            ['triage', `待处理 ${Number(counts.triage ?? 0)}`],
            ['healthy', `进行中 ${Number(counts.healthy ?? 0)}`],
            ['archived', `已归档 ${Number(counts.done ?? 0) + Number(counts.cancelled ?? 0)}`],
            ['all', `全部 ${allItems.length}`],
          ].map(([val, label]) => el('button', {
            type: 'button',
            text: label,
            attrs: { 'aria-pressed': String(state.ticketFilter === val) },
            onClick: () => { state.ticketFilter = val; renderMain() },
          })),
        ),
        ...wsEntries.slice(0, 8).map(([wsName, n]) => el('button', {
          class: 'wb-chip',
          type: 'button',
          text: `${wsName} ${n}`,
          attrs: { 'aria-pressed': String(state.ticketWorkspace === wsName) },
          onClick: () => {
            state.ticketWorkspace = state.ticketWorkspace === wsName ? 'all' : wsName
            renderMain()
          },
        })),
      ),
      el('div', { class: 'wb-toolbar-group' },
        filterInput,
        el('button', {
          class: `wb-btn is-sm${state.ticketCreateOpen ? ' is-primary' : ' is-subtle'}`,
          type: 'button',
          text: state.ticketCreateOpen ? '收起' : '+ 派发',
          onClick: () => {
            state.ticketCreateOpen = !state.ticketCreateOpen
            if (!state.ticketCreateDraft.workspacePath && workspaces.length) {
              state.ticketCreateDraft.workspacePath = workspaces[0]
            }
            renderMain()
          },
        }),
      ),
    )

    const blocks = [toolbar]

    if (state.ticketCreateOpen) {
      const d = state.ticketCreateDraft
      const wsSelect = workspaces.length
        ? el('select', {
          class: 'wb-select',
          style: { maxWidth: '240px', height: '30px', fontSize: '12px' },
          onChange: (e) => { d.workspacePath = e.target.value },
        }, ...workspaces.map((wp) => el('option', { value: wp, selected: d.workspacePath === wp, text: pathBase(wp) })))
        : el('input', {
          class: 'wb-input',
          type: 'text',
          value: d.workspacePath,
          placeholder: '工作区目录路径',
          onInput: (e) => { d.workspacePath = e.target.value },
        })
      const titleInput = el('input', {
        class: 'wb-input',
        type: 'text',
        value: d.title,
        placeholder: '工单标题（简短动词短语）',
        onInput: (e) => { d.title = e.target.value },
      })
      const objInput = el('textarea', {
        class: 'wb-textarea',
        rows: '2',
        value: d.objective,
        placeholder: '任务目标与验收口径…',
        onInput: (e) => { d.objective = e.target.value },
      })
      blocks.push(el('div', { class: 'wb-ticket-create-box' },
        el('div', { class: 'wb-meta-row' },
          wsSelect,
          el('select', {
            class: 'wb-select',
            style: { width: 'auto', height: '30px', fontSize: '12px' },
            onChange: (e) => { d.writeIntent = e.target.value },
          },
            el('option', { value: 'write', selected: d.writeIntent !== 'readonly', text: '写代码（冲突自动 worktree）' }),
            el('option', { value: 'readonly', selected: d.writeIntent === 'readonly', text: '只读调研（0隔离成本）' }),
          ),
        ),
        titleInput,
        objInput,
        el('div', { class: 'wb-action-row', style: { justifyContent: 'flex-end' } },
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: Boolean(state.busy.createTicket),
            text: state.busy.createTicket ? '派发中…' : '创建并开跑',
            onClick: () => void runBusy('createTicket', async () => {
              const title = d.title.trim()
              const objective = d.objective.trim()
              if (!title || !objective) { toast('请填写标题和目标'); return }
              try {
                await api('/tickets', {
                  method: 'POST',
                  body: {
                    title,
                    objective,
                    workspacePath: d.workspacePath,
                    writeIntent: d.writeIntent,
                    isolationMode: d.isolationMode,
                  },
                })
                state.ticketCreateOpen = false
                state.ticketCreateDraft = { workspacePath: workspaces[0] ?? '', title: '', objective: '', writeIntent: 'write', isolationMode: 'auto' }
                state.ticketFilter = 'healthy'
                await loadState({ silent: true })
                toast(`已派发工单「${title}」`)
              } catch (err) {
                toast(`派发失败：${err.message}`)
              }
            }),
          }),
        ),
      ))
    }

    const batchBar = renderTicketBatchBar(allItems, filtered)
    if (batchBar) blocks.push(batchBar)

    if (!filtered.length) {
      blocks.push(el('div', { class: 'wb-empty' },
        el('strong', { style: { color: 'var(--wb-ink)' }, text: state.ticketFilter === 'triage' ? '当前没有待分诊工单' : '暂无匹配工单' }),
        state.ticketFilter === 'triage' && Number(counts.healthy ?? 0) > 0
          ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            text: `查看 ${counts.healthy} 条进行中`,
            onClick: () => { state.ticketFilter = 'healthy'; renderMain() },
          })
          : null,
      ))
      return blocks
    }

    const useCompactRows = state.density === 'compact' || state.ticketFilter === 'healthy' || state.ticketFilter === 'archived'
    blocks.push(el('div', { class: 'wb-ticket-list', dataset: { wbTicketsBoard: 'true' } },
      ...filtered.map((t) => renderTicketEntry(t, { compactRow: useCompactRows })),
    ))

    return blocks
  }

  // ── 视图 0：今日 Todo 三分区工作台（每小时自动重排 + 推进项三通道实时回调） ──

  function formatClockTime(isoStr) {
    if (!isoStr) return '—'
    const d = new Date(isoStr)
    if (Number.isNaN(d.getTime())) return '—'
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        timeZone: tz(),
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(d)
    } catch (err) {
      void err
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
  }

  function formatTodayHeading(dayStr) {
    if (!dayStr) return '今日 Todo'
    const parts = String(dayStr).split('-').map(Number)
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return `今日 Todo · ${dayStr}`
    const [y, m, d] = parts
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    const wk = weekdays[dt.getUTCDay()] ?? ''
    return `今日 Todo · ${m}月${d}日${wk ? ` ${wk}` : ''}`
  }

  function todoOriginMeta(item) {
    if (item?.metadata?.resolvedMatter) return { label: '事项解决', cls: 'is-auto' }
    switch (item?.origin) {
      case 'recurring': return { label: '例行', cls: 'is-recurring' }
      case 'plan_generated': return { label: '计划', cls: 'is-plan' }
      case 'assistant_routine': return { label: '助理代办', cls: 'is-routine' }
      case 'auto_hourly': return { label: '自动整理', cls: 'is-auto' }
      case 'ticket': return { label: '工单', cls: 'is-ticket' }
      case 'session': return { label: '会话', cls: 'is-session' }
      case 'external': return { label: '回调', cls: 'is-external' }
      default: return { label: '手动', cls: 'is-manual' }
    }
  }

  function todoStatusMeta(item) {
    const st = item?.status ?? 'open'
    const wr = item?.waitReason ?? null
    if (st === 'waiting' || st === 'blocked') {
      const label = wr === 'approval' ? '等待审批'
        : wr === 'question' ? '需回答'
        : wr === 'stalled' ? '疑似卡死'
        : wr === 'aborted' ? '已中止'
        : (st === 'blocked' ? '受阻' : '待处理')
      return { label, pillCls: 'is-waiting', barCls: 'is-waiting' }
    }
    if (st === 'failed') return { label: '异常', pillCls: 'is-danger', barCls: 'is-danger' }
    if (st === 'reviewable' || st === 'done') return { label: '已完成', pillCls: 'is-verified', barCls: 'is-done' }
    if (st === 'snoozed') return { label: '已暂缓', pillCls: '', barCls: '' }
    return { label: '推进中', pillCls: 'is-brand', barCls: '' }
  }

  function nextMorningIso() {
    const d = new Date(Date.now() + 18 * 3_600_000)
    return d.toISOString()
  }

  function sendTodoToAssistant(item) {
    if (!item?.todoId) return
    const origin = todoOriginMeta(item).label
    const status = todoStatusMeta(item).label
    const reportPreview = item.metadata?.reportMarkdown
      ? String(item.metadata.reportMarkdown).trim().slice(0, 240)
      : ''
    addReference({
      id: `todo:${item.todoId}`,
      surfaceId: `todo:${item.todoId}`,
      type: 'todo',
      title: item.title,
      label: item.title,
      text: `${origin} · ${status}${item.phaseText ? ` · ${item.phaseText}` : ''}${item.summary ? ` · ${item.summary}` : ''}${reportPreview ? `\n${reportPreview}` : ''}`,
      snapshot: {
        objectRef: { type: 'todo', id: item.todoId, revision: item.version ?? 1 },
        title: item.title,
        bucket: item.bucket,
        origin: item.origin,
        status: item.status,
        summary: item.summary,
        phaseText: item.phaseText,
        callbackKey: item.callbackKey,
        runId: item.runId ?? item.metadata?.runId ?? null,
        hasNewFindings: Boolean(item.metadata?.hasNewFindings),
        reportMarkdown: item.metadata?.reportMarkdown ? String(item.metadata.reportMarkdown).slice(0, 4000) : '',
      },
    })
  }

  async function runRefreshDailyTodos() {
    return runBusy('refreshTodos', async () => {
      try {
        const res = await api('/todos/refresh', { method: 'POST', body: { force: true } })
        await loadState({ silent: true })
        toast(res?.reused ? '内容无变化，已保持最新清单' : '已更新今日待办')
      } catch (err) {
        toast(`整理失败：${err.message}`)
      }
    })
  }

  async function patchDailyTodo(todoId, patch, successMsg = '', undoOpts = null) {
    return runBusy(`todo:${todoId}`, async () => {
      try {
        await api(`/todos/${encodeURIComponent(todoId)}`, {
          method: 'PATCH',
          body: patch,
        })
        if (state.todoEditingId === todoId) state.todoEditingId = null
        await loadState({ silent: true })
        if (successMsg) toast(successMsg, undoOpts || {})
      } catch (err) {
        toast(`更新失败：${err.message}`)
      }
    })
  }

  async function removeDailyTodo(item) {
    return runBusy(`todo:${item.todoId}`, async () => {
      try {
        await api(`/todos/${encodeURIComponent(item.todoId)}`, { method: 'DELETE' })
        if (state.todoEditingId === item.todoId) state.todoEditingId = null
        await loadState({ silent: true })
        toast(`已移除「${item.title}」`)
      } catch (err) {
        toast(`移除失败：${err.message}`)
      }
    })
  }

  async function promoteDailyTodo(item) {
    return runBusy(`todo:${item.todoId}`, async () => {
      try {
        await api(`/todos/${encodeURIComponent(item.todoId)}/promote-ticket`, {
          method: 'POST',
          body: item.workspacePath ? { workspacePath: item.workspacePath } : {},
        })
        await loadState({ silent: true })
        toast(`已派发工单推进「${item.title}」`)
      } catch (err) {
        toast(`派单失败：${err.message}`)
      }
    })
  }

  function renderMiniProgress(item, statusMeta) {
    const prog = item.todoProgress
    const pct = item.progressPercent !== null && item.progressPercent !== undefined
      ? Math.max(0, Math.min(100, Number(item.progressPercent)))
      : (prog && Number(prog.total) > 0 ? Math.max(0, Math.min(100, Math.round((Number(prog.completed) / Number(prog.total)) * 100))) : null)
    if (pct === null) return null
    const label = prog && Number(prog.total) > 0 ? `${prog.completed}/${prog.total}` : `${pct}%`
    const barCls = statusMeta.barCls || (pct >= 100 ? 'is-done' : '')
    return el('span', { class: 'wb-mini-progress', attrs: { title: `进度 ${pct}%` } },
      el('span', { class: 'wb-mini-progress-track' },
        el('span', { class: `wb-mini-progress-bar${barCls ? ` ${barCls}` : ''}`, style: { width: `${pct}%` } }),
      ),
      el('span', { class: 'wb-hint wb-num', text: label }),
    )
  }

  function renderCallbackSnippet(item) {
    const origin = (typeof location !== 'undefined' && location.origin && location.origin !== 'null')
      ? location.origin
      : 'http://127.0.0.1'
    const payload = JSON.stringify({
      callbackKey: item.callbackKey || item.todoId,
      status: 'in_progress',
      phase: '执行中',
      progressPercent: 50,
      summary: '填写最新阶段摘要',
    })
    const cmd = `curl -X POST ${origin}${WORKBENCH_BASE}/todos/callback \\\n  -H 'content-type: application/json' \\\n  -d '${payload}'`
    return el('div', { class: 'wb-callback-snippet', dataset: { wbCallbackSnippet: item.todoId } },
      el('div', { class: 'wb-section-head', style: { marginBottom: '4px' } },
        el('span', { text: `实时回调键：${item.callbackKey || item.todoId}` }),
        el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          text: '复制命令',
          onClick: () => navigator.clipboard?.writeText(cmd).then(() => toast('已复制回调命令')).catch((err) => { void err; toast('复制失败') }),
        }),
      ),
      el('div', { text: cmd }),
    )
  }

  function renderDailyTaskRow(item, workspaces) {
    const origin = todoOriginMeta(item)
    const isBusy = Boolean(state.busy[`todo:${item.todoId}`])
    const isEditing = state.todoEditingId === item.todoId
    const isSnoozed = item.status === 'snoozed'
    const rowCls = [
      'wb-todo-row',
      item.needsAttention ? 'is-attention' : '',
      item.pinned ? 'is-pinned' : '',
      isSnoozed ? 'is-snoozed' : '',
    ].filter(Boolean).join(' ')

    const completeItem = () => {
      const prevStatus = item.status
      const prevBucket = item.bucket
      void patchDailyTodo(
        item.todoId,
        { status: 'done', bucket: 'done' },
        `已完成「${item.title}」`,
        {
          actionLabel: '撤销',
          onAction: () => patchDailyTodo(item.todoId, { status: prevStatus === 'done' ? 'open' : prevStatus, bucket: prevBucket || 'daily' }, `已恢复「${item.title}」`),
        },
      )
    }

    const editBox = isEditing ? (() => {
      const d = state.todoEditDraft
      const titleInput = el('input', {
        class: 'wb-input',
        type: 'text',
        value: d.title,
        placeholder: '待办标题',
        attrs: { 'aria-label': '编辑待办标题' },
        onInput: (e) => { d.title = e.target.value },
      })
      const sumInput = el('textarea', {
        class: 'wb-textarea',
        rows: '2',
        value: d.summary,
        placeholder: '补充要点或验收口径（可选）',
        attrs: { 'aria-label': '编辑待办要点' },
        onInput: (e) => { d.summary = e.target.value },
      })
      return el('div', { class: 'wb-todo-inline-edit' },
        titleInput,
        sumInput,
        el('div', { class: 'wb-section-head' },
          el('select', {
            class: 'wb-select',
            style: { width: 'auto', height: '28px', fontSize: '12px' },
            attrs: { 'aria-label': '编辑优先级' },
            onChange: (e) => { d.priority = Number(e.target.value) },
          },
            el('option', { value: '1', selected: Number(d.priority) <= 1, text: '常规' }),
            el('option', { value: '2', selected: Number(d.priority) === 2, text: '重要' }),
            el('option', { value: '3', selected: Number(d.priority) >= 3, text: '紧急' }),
          ),
          el('div', { class: 'wb-action-row' },
            el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              text: '取消',
              onClick: () => { state.todoEditingId = null; renderMain() },
            }),
            el('button', {
              class: 'wb-btn is-primary is-sm',
              type: 'button',
              disabled: isBusy,
              text: '保存',
              onClick: () => {
                const nextTitle = d.title.trim()
                if (!nextTitle) { toast('标题不能为空'); return }
                void patchDailyTodo(item.todoId, {
                  title: nextTitle,
                  summary: d.summary.trim(),
                  priority: Number(d.priority) || 1,
                }, '已保存待办')
              },
            }),
          ),
        ),
      )
    })() : null

    return el('article', {
      class: rowCls,
      dataset: {
        wbSurface: `todo:${item.todoId}`,
        wbTodoId: item.todoId,
        wbTodoBucket: 'daily',
        wbTodoOrigin: item.origin,
        wbLabel: item.title,
      },
    },
      el('div', { class: 'wb-todo-row-main' },
        el('input', {
          class: 'wb-todo-check',
          type: 'checkbox',
          checked: false,
          disabled: isBusy,
          attrs: { 'aria-label': `完成「${item.title}」` },
          onChange: completeItem,
        }),
        el('div', { class: 'wb-todo-body' },
          el('div', { class: 'wb-todo-title-line' },
            el('span', { class: `wb-origin-tag ${origin.cls}`, text: origin.label }),
            item.metadata?.planDayLabel ? el('span', { class: 'wb-pill', text: item.metadata.planDayLabel }) : null,
            item.origin === 'plan_generated' && item.metadata?.templateTitle ? el('span', { class: 'wb-origin-tag', text: item.metadata.templateTitle }) : null,
            item.priority >= 2 ? el('span', {
              class: 'wb-origin-tag is-priority-high',
              text: item.priority >= 3 ? '紧急' : '重要',
            }) : null,
            item.metadata?.carriedOver ? el('span', { class: 'wb-origin-tag', text: '滚存' }) : null,
            isSnoozed ? el('span', { class: 'wb-origin-tag', text: '暂缓' }) : null,
            el('span', { class: 'wb-todo-title', text: item.title }),
            arr(item.metadata?.checklist).length > 0 ? el('span', {
              class: 'wb-hint wb-num',
              text: `${arr(item.metadata.checklist).filter((s) => s.done).length}/${arr(item.metadata.checklist).length}`,
            }) : null,
            item.matterId && item.matterTitle ? el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              text: item.matterTitle.slice(0, 14),
              onClick: () => navigateTo('matter', { matterId: item.matterId }),
            }) : null,
            item.workspaceName ? el('span', { class: 'wb-pill', text: item.workspaceName }) : null,
          ),
          item.summary ? el('p', { class: 'wb-todo-summary', text: item.summary }) : null,
          arr(item.metadata?.checklist).length > 0 ? el('div', { class: 'wb-todo-checklist', dataset: { wbTodoChecklist: item.todoId } },
            ...arr(item.metadata.checklist).map((step, stepIdx) => el('label', { class: `wb-todo-step${step.done ? ' is-done' : ''}` },
              el('input', {
                type: 'checkbox',
                checked: Boolean(step.done),
                disabled: isBusy,
                attrs: { 'aria-label': `步骤「${step.text}」` },
                onChange: () => {
                  const nextList = arr(item.metadata.checklist).map((s, i) => (i === stepIdx ? { text: s.text, done: !s.done } : { text: s.text, done: Boolean(s.done) }))
                  void patchDailyTodo(item.todoId, { checklist: nextList })
                },
              }),
              el('span', { text: step.text }),
            )),
          ) : null,
        ),
        el('div', { class: 'wb-todo-actions' },
          !isSnoozed ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: isBusy,
            attrs: { title: '移入正在推进区并生成实时回调键' },
            text: '开始推进',
            onClick: () => void patchDailyTodo(item.todoId, { bucket: 'in_progress', status: 'in_progress' }, `已移入推进区「${item.title}」`),
          }) : null,
          !isSnoozed && (workspaces.length > 0 || item.workspacePath) ? el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: isBusy,
            attrs: { title: '创建受管工单并自动派发 Worker 会话执行' },
            text: '派单',
            onClick: () => void promoteDailyTodo(item),
          }) : null,
          el('button', {
            class: `wb-pin-btn${item.pinned ? ' is-pinned' : ''}`,
            type: 'button',
            disabled: isBusy,
            text: item.pinned ? '★' : '☆',
            attrs: { title: item.pinned ? '取消置顶' : '置顶到今日最前', 'aria-label': `${item.pinned ? '取消置顶' : '置顶'}「${item.title}」` },
            onClick: () => void patchDailyTodo(item.todoId, { pinned: !item.pinned }, item.pinned ? '已取消置顶' : '已置顶'),
          }),
          el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            disabled: isBusy,
            attrs: { title: '编辑', 'aria-label': `编辑「${item.title}」` },
            onClick: () => {
              if (state.todoEditingId === item.todoId) {
                state.todoEditingId = null
              } else {
                state.todoEditingId = item.todoId
                state.todoEditDraft = { title: item.title, summary: item.summary || '', priority: item.priority ?? 1 }
              }
              renderMain()
            },
          }, svgIcon(ICONS.edit, 13)),
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: isBusy,
            text: isSnoozed ? '恢复' : '暂缓',
            onClick: () => void patchDailyTodo(
              item.todoId,
              isSnoozed ? { snoozeUntil: null, status: 'open' } : { snoozeUntil: nextMorningIso() },
              isSnoozed ? '已恢复到今日待办' : '已暂缓至明天',
            ),
          }),
          bridge ? el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            attrs: { title: '带入右侧小助理聊', 'aria-label': `和小助理聊「${item.title}」` },
            onClick: () => sendTodoToAssistant(item),
          }, svgIcon(ICONS.chat, 13)) : null,
          el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            disabled: isBusy,
            attrs: { title: '删除', 'aria-label': `删除「${item.title}」` },
            onClick: () => void removeDailyTodo(item),
          }, svgIcon(ICONS.trash, 13)),
        ),
      ),
      editBox,
    )
  }

  function renderProgressTodoRow(item, { isTriage = false } = {}) {
    const origin = todoOriginMeta(item)
    const stMeta = todoStatusMeta(item)
    const isBusy = Boolean(state.busy[`todo:${item.todoId}`])
    const ageText = formatRelativeAge(item.lastCallbackAt || item.updatedAt)
    const showCallback = state.todoCallbackOpenIds.has(item.todoId)
    const summaryText = item.summary && item.summary !== item.phaseText ? item.summary : ''

    const markDone = () => {
      const prevStatus = item.status
      void patchDailyTodo(
        item.todoId,
        { status: 'done', bucket: 'done' },
        `已完成「${item.title}」`,
        {
          actionLabel: '撤销',
          onAction: () => patchDailyTodo(item.todoId, { status: prevStatus === 'done' ? 'in_progress' : prevStatus, bucket: 'in_progress' }, `已恢复「${item.title}」`),
        },
      )
    }

    return el('article', {
      class: `wb-todo-row${isTriage ? ' is-attention' : ''}`,
      dataset: {
        wbSurface: `todo:${item.todoId}`,
        wbTodoId: item.todoId,
        wbTodoBucket: 'in_progress',
        wbTodoOrigin: item.origin,
        wbTodoStatus: item.status,
        wbLabel: item.title,
      },
    },
      el('div', { class: 'wb-todo-row-main' },
        el('div', { class: 'wb-todo-body' },
          el('div', { class: 'wb-todo-title-line' },
            el('span', { class: `wb-origin-tag ${origin.cls}`, text: origin.label }),
            el('span', { class: `wb-pill ${stMeta.pillCls}`, text: stMeta.label }),
            item.workspaceName ? el('span', { class: 'wb-pill', text: item.workspaceName }) : null,
            el('span', { class: 'wb-todo-title', text: item.title }),
            renderMiniProgress(item, stMeta),
            ageText ? el('span', { class: 'wb-hint wb-num', text: ageText }) : null,
          ),
          (item.phaseText || summaryText) ? el('p', {
            class: 'wb-todo-summary',
            text: [item.phaseText, summaryText].filter(Boolean).join(' · '),
          }) : null,
        ),
        el('div', { class: 'wb-todo-actions' },
          item.sessionId && openSession ? el('button', {
            class: isTriage ? 'wb-btn is-primary is-sm' : 'wb-btn is-subtle is-sm',
            type: 'button',
            text: item.waitReason === 'approval' ? '去审批 ↗' : '会话 ↗',
            onClick: () => openSession(item.sessionId),
          }) : null,
          el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: isBusy,
            text: '标为完成',
            onClick: markDone,
          }),
          item.callbackKey ? el('button', {
            class: `wb-btn is-ghost is-sm${showCallback ? ' is-subtle' : ''}`,
            type: 'button',
            text: '回调',
            attrs: { title: '查看或复制实时进度回调命令' },
            onClick: () => {
              if (state.todoCallbackOpenIds.has(item.todoId)) state.todoCallbackOpenIds.delete(item.todoId)
              else state.todoCallbackOpenIds.add(item.todoId)
              renderMain()
            },
          }) : null,
          bridge ? el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            attrs: { title: '带入小助理聊', 'aria-label': `和小助理聊「${item.title}」` },
            onClick: () => sendTodoToAssistant(item),
          }, svgIcon(ICONS.chat, 13)) : null,
          el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            disabled: isBusy,
            attrs: { title: '移除', 'aria-label': `移除「${item.title}」` },
            onClick: () => void removeDailyTodo(item),
          }, svgIcon(ICONS.trash, 13)),
        ),
      ),
      showCallback ? renderCallbackSnippet(item) : null,
    )
  }

  function renderTodayPage() {
    const snap = state.snapshot
    const cfg = settings()
    const tel = snap?.telemetry ?? snap?.efficiency
    const dailySnap = snap?.dailyTodo ?? {
      day: '',
      daily: [],
      inProgress: [],
      done: [],
      templates: [],
      counts: {},
      workspaceCounts: {},
      schedule: {},
    }
    const counts = dailySnap.counts ?? {}
    const sched = dailySnap.schedule ?? {}
    const workspaces = arr(cfg.workspacePaths)
    const blocks = []

    if (!cfg.provider || !cfg.model) {
      blocks.push(el('div', { class: 'wb-banner is-info' },
        el('span', { text: '尚未配置后台模型，当前展示例行任务、手动待办与实时推进项' }),
        el('button', { class: 'wb-btn is-primary is-sm', type: 'button', text: '去配置', onClick: () => openSettingsModal('model') }),
      ))
    }

    if (tel?.circuitBreaker?.tripped) {
      blocks.push(el('div', { class: 'wb-banner is-danger' },
        el('span', { text: `后台已暂停 · ${formatBreakerSummary(tel.circuitBreaker)}` }),
        el('button', {
          class: 'wb-btn is-danger is-sm',
          type: 'button',
          text: '恢复运行',
          onClick: () => void runBusy('resetBreaker', async () => {
            await api('/telemetry/reset-breaker', { method: 'POST' })
            await loadState({ silent: true })
            toast('已恢复')
          }),
        }),
      ))
    }

    const remoteAsrHomeBanner = renderRemoteAsrAlertBanner(snap, { surface: 'home' })
    if (remoteAsrHomeBanner) blocks.push(remoteAsrHomeBanner)

    const rsiLatest = snap?.rsi?.latest
    const pendingRsiCount = arr(rsiLatest?.proposals).filter((p) => p.status === 'pending').length
    if (rsiLatest?.status === 'ready' && (pendingRsiCount > 0 || arr(rsiLatest?.missedDelegations).length > 0)) {
      blocks.push(el('div', { class: 'wb-banner is-info', dataset: { wbRsiBanner: 'true' } },
        el('span', {
          text: pendingRsiCount > 0
            ? `每日自我强化复盘（${rsiLatest.reviewDay}）· ${pendingRsiCount} 条建议待审核`
            : `每日自我强化复盘（${rsiLatest.reviewDay}）· 发现 ${arr(rsiLatest.missedDelegations).length} 项可代理任务`,
        }),
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          text: '查看复盘',
          onClick: () => openRsiModal(rsiLatest, { autoPopup: false }),
        }),
      ))
    }

    // ── 顶部日期与每小时节奏头 ──
    const isRefreshing = Boolean(state.busy.refreshTodos || sched.running)
    const syncMetaText = isRefreshing
      ? '正在整理今日待办…'
      : sched.enabled === false
        ? '定时自动整理已关闭'
        : sched.inQuietHours
          ? `静默时段 · 下次 ${formatClockTime(sched.nextScheduledAt)}`
          : [
            sched.lastRunAt
              ? `上次整理 ${formatClockTime(sched.lastRunAt)}${sched.lastRunStatus === 'reused' ? '（无变化）' : ''}`
              : '每小时整点自动整理',
            sched.nextScheduledAt ? `下次 ${formatClockTime(sched.nextScheduledAt)}` : '',
          ].filter(Boolean).join(' · ')

    blocks.push(el('div', { class: 'wb-today-head', dataset: { wbTodayHead: 'true' } },
      el('div', { class: 'wb-today-head-left' },
        el('h2', { class: 'wb-today-date', text: formatTodayHeading(dailySnap.day) }),
        el('span', { class: 'wb-today-sync-meta' },
          el('span', { class: `wb-dot${isRefreshing ? ' is-running' : ''}` }),
          el('span', { text: syncMetaText }),
        ),
      ),
      el('div', { class: 'wb-action-row' },
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          attrs: { 'aria-label': '管理每日计划与助理代办' },
          dataset: { wbOpenPlansBtn: 'true' },
          onClick: () => openTodoTemplatesModal('user'),
        }, svgIcon(ICONS.repeat, 12), `计划与代办${Number(counts.templatesEnabled ?? 0) > 0 ? ` (${counts.templatesEnabled})` : ''}`),
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          disabled: isRefreshing,
          onClick: () => void runRefreshDailyTodos(),
        }, svgIcon(ICONS.sync, 12), isRefreshing ? '整理中…' : '立即整理'),
      ),
    ))

    // ── 分区 1：每日任务（今日待办） ──
    const allDaily = arr(dailySnap.daily)
    const visibleDaily = state.todoShowSnoozed ? allDaily : allDaily.filter((t) => t.status !== 'snoozed')
    const submitQuickAdd = () => {
      const title = state.todoQuickTitle.trim()
      if (!title) return
      const priority = Number(state.todoQuickPriority) || 1
      const asTemplate = Boolean(state.todoQuickAsTemplate)
      void runBusy('createTodo', async () => {
        try {
          await api('/todos', {
            method: 'POST',
            body: { title, priority, asTemplate },
          })
          state.todoQuickTitle = ''
          state.todoQuickPriority = 1
          state.todoQuickAsTemplate = false
          await loadState({ silent: true })
          toast(asTemplate ? `已新增每日例行「${title}」` : `已添加「${title}」`)
        } catch (err) {
          toast(`添加失败：${err.message}`)
        }
      })
    }

    const quickInput = el('input', {
      class: 'wb-todo-quick-input',
      type: 'text',
      value: state.todoQuickTitle,
      placeholder: '添加今日任务，回车创建…',
      attrs: { 'aria-label': '添加今日任务' },
      onInput: (e) => { state.todoQuickTitle = e.target.value },
      onKeydown: (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault?.()
          submitQuickAdd()
        }
      },
    })

    const dailySection = el('section', { class: 'wb-today-section', dataset: { wbTodaySection: 'daily' } },
      el('div', { class: 'wb-today-section-head' },
        el('h3', { class: 'wb-today-section-title' },
          el('span', { text: '每日任务' }),
          el('span', { class: 'wb-today-count wb-num', text: String(counts.daily ?? visibleDaily.length) }),
        ),
        el('div', { class: 'wb-action-row' },
          Number(counts.dailySnoozed ?? 0) > 0 ? el('button', {
            class: 'wb-chip',
            type: 'button',
            text: `已暂缓 ${counts.dailySnoozed}`,
            attrs: { 'aria-pressed': String(state.todoShowSnoozed) },
            onClick: () => { state.todoShowSnoozed = !state.todoShowSnoozed; renderMain() },
          }) : null,
        ),
      ),
      el('div', { class: 'wb-todo-quick-add', dataset: { wbTodoQuickAdd: 'true' } },
        quickInput,
        el('div', { class: 'wb-todo-quick-controls' },
          el('select', {
            class: 'wb-select-pill',
            attrs: { 'aria-label': '新任务优先级' },
            onChange: (e) => { state.todoQuickPriority = Number(e.target.value) || 1 },
          },
            el('option', { value: '1', selected: Number(state.todoQuickPriority) <= 1, text: '常规' }),
            el('option', { value: '2', selected: Number(state.todoQuickPriority) === 2, text: '重要' }),
            el('option', { value: '3', selected: Number(state.todoQuickPriority) >= 3, text: '紧急' }),
          ),
          el('button', {
            class: 'wb-chip',
            type: 'button',
            text: '设为例行',
            attrs: { 'aria-pressed': String(state.todoQuickAsTemplate), title: '勾选后每天自动生成此任务' },
            onClick: () => { state.todoQuickAsTemplate = !state.todoQuickAsTemplate; renderMain() },
          }),
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: Boolean(state.busy.createTodo),
            text: state.busy.createTodo ? '添加中…' : '添加',
            onClick: submitQuickAdd,
          }),
        ),
      ),
      visibleDaily.length
        ? el('div', { class: 'wb-todo-list', dataset: { wbTodoDailyList: 'true' } },
          ...visibleDaily.map((item) => renderDailyTaskRow(item, workspaces)),
        )
        : el('div', { class: 'wb-empty' },
          el('strong', { style: { color: 'var(--wb-ink)' }, text: '今日暂无待办任务' }),
          el('span', { class: 'wb-hint', text: '上方回车可快速记录，或点击「立即整理」从近期会议与工作脉络中提炼' }),
        ),
    )
    blocks.push(dailySection)

    // ── 分区 2：正在推进的工作（三通道实时回调：受管工单 + 手开会话 + 外部回调） ──
    const allInProgress = arr(dailySnap.inProgress)
    const wsEntries = Object.entries(dailySnap.workspaceCounts ?? {}).sort((a, b) => b[1] - a[1])
    let filteredProgress = allInProgress
    if (state.todoProgressFilter === 'triage') {
      filteredProgress = filteredProgress.filter((t) => t.isTriage)
    } else if (state.todoProgressFilter === 'healthy') {
      filteredProgress = filteredProgress.filter((t) => !t.isTriage)
    }
    if (state.todoProgressChannel !== 'all') {
      filteredProgress = filteredProgress.filter((t) => t.origin === state.todoProgressChannel)
    }
    if (state.todoProgressWorkspace !== 'all') {
      filteredProgress = filteredProgress.filter((t) => t.workspaceName === state.todoProgressWorkspace)
    }

    const triageProgress = filteredProgress.filter((t) => t.isTriage)
    const healthyProgress = filteredProgress.filter((t) => !t.isTriage)
    const byOrigin = counts.inProgressByOrigin ?? {}
    const activeOriginKinds = [
      ['assistant_routine', `助理代办 ${byOrigin.assistant_routine ?? 0}`, Number(byOrigin.assistant_routine ?? 0)],
      ['ticket', `工单 ${byOrigin.ticket ?? 0}`, Number(byOrigin.ticket ?? 0)],
      ['session', `会话 ${byOrigin.session ?? 0}`, Number(byOrigin.session ?? 0)],
      ['external', `回调 ${byOrigin.external ?? 0}`, Number(byOrigin.external ?? 0)],
    ].filter((x) => x[2] > 0)

    const progressBlocks = []
    if (state.todoQuickProgressOpen) {
      const pd = state.todoQuickProgressDraft
      progressBlocks.push(el('div', { class: 'wb-ticket-create-box' },
        el('div', { class: 'wb-form-row-2' },
          el('input', {
            class: 'wb-input',
            type: 'text',
            value: pd.title,
            placeholder: '推进中任务名称（如：发布流水线 / 外部脚本）',
            attrs: { 'aria-label': '外部推进任务名称' },
            onInput: (e) => { pd.title = e.target.value },
          }),
          el('input', {
            class: 'wb-input is-mono',
            type: 'text',
            value: pd.externalRef,
            placeholder: '外部标识 externalRef（可选，如 pr:123）',
            attrs: { 'aria-label': '外部回调标识' },
            onInput: (e) => { pd.externalRef = e.target.value },
          }),
        ),
        el('input', {
          class: 'wb-input',
          type: 'text',
          value: pd.summary,
          placeholder: '当前阶段或目标说明（可选）',
          onInput: (e) => { pd.summary = e.target.value },
        }),
        el('div', { class: 'wb-action-row', style: { justifyContent: 'flex-end' } },
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: '取消',
            onClick: () => { state.todoQuickProgressOpen = false; renderMain() },
          }),
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: Boolean(state.busy.createProgress),
            text: '创建并获取回调键',
            onClick: () => void runBusy('createProgress', async () => {
              const title = pd.title.trim()
              if (!title) { toast('请填写任务名称'); return }
              try {
                const res = await api('/todos', {
                  method: 'POST',
                  body: {
                    title,
                    summary: pd.summary.trim(),
                    bucket: 'in_progress',
                    externalRef: pd.externalRef.trim() || undefined,
                  },
                })
                state.todoQuickProgressOpen = false
                state.todoQuickProgressDraft = { title: '', summary: '', externalRef: '' }
                if (res?.todo?.todoId) state.todoCallbackOpenIds.add(res.todo.todoId)
                await loadState({ silent: true })
                toast(`已创建推进项「${title}」`)
              } catch (err) {
                toast(`创建失败：${err.message}`)
              }
            }),
          }),
        ),
      ))
    }

    const visibleTickets = filteredProgress.map((t) => t.ticket).filter(Boolean)
    const progressBatchBar = renderTicketBatchBar(ticketItems(), visibleTickets)
    if (progressBatchBar) progressBlocks.push(progressBatchBar)

    if (triageProgress.length > 0) {
      progressBlocks.push(el('div', { class: 'wb-progress-subhead' },
        el('span', { text: `需你处理 · ${triageProgress.length}` }),
        el('span', { class: 'wb-hint', text: '拍板 · 审批 · 异常' }),
      ))
      progressBlocks.push(el('div', { class: 'wb-todo-list', dataset: { wbTodoProgressTriage: 'true' } },
        ...triageProgress.map((item) => (
          item.origin === 'ticket' && item.ticket
            ? renderTicketEntry(item.ticket, { compactRow: state.density === 'compact' })
            : renderProgressTodoRow(item, { isTriage: true })
        )),
      ))
    }

    if (healthyProgress.length > 0) {
      const shouldCollapse = healthyProgress.length > 6 && triageProgress.length > 0 && state.todoProgressFilter !== 'healthy'
      const shownHealthy = shouldCollapse && !state.todoHealthyExpanded ? healthyProgress.slice(0, 4) : healthyProgress
      if (triageProgress.length > 0) {
        progressBlocks.push(el('div', { class: 'wb-progress-subhead' },
          el('span', { text: `正在推进 · ${healthyProgress.length}` }),
          shouldCollapse ? el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: state.todoHealthyExpanded ? '收起 ▴' : `展开全部 ${healthyProgress.length} 项 ▾`,
            onClick: () => { state.todoHealthyExpanded = !state.todoHealthyExpanded; renderMain() },
          }) : null,
        ))
      }
      progressBlocks.push(el('div', { class: 'wb-todo-list', dataset: { wbTodoProgressHealthy: 'true' } },
        ...shownHealthy.map((item) => (
          item.origin === 'ticket' && item.ticket
            ? renderTicketEntry(item.ticket, { compactRow: true })
            : renderProgressTodoRow(item, { isTriage: false })
        )),
      ))
    }

    if (!filteredProgress.length) {
      progressBlocks.push(el('div', { class: 'wb-empty' },
        el('strong', { style: { color: 'var(--wb-ink)' }, text: allInProgress.length ? '当前筛选下无推进项' : '当前没有正在推进的工作' }),
        el('span', { class: 'wb-hint', text: '派发受管工单、开启活跃工作会话、运行助理代办或接入实时回调后，进度会秒级同步到这里' }),
      ))
    }

    const progressSection = el('section', { class: 'wb-today-section', dataset: { wbTodaySection: 'in_progress' } },
      el('div', { class: 'wb-today-section-head' },
        el('div', { class: 'wb-meta-row' },
          el('h3', { class: 'wb-today-section-title' },
            el('span', { text: '正在推进的工作' }),
            el('span', { class: 'wb-today-count wb-num', text: String(counts.inProgress ?? allInProgress.length) }),
          ),
          allInProgress.length > 0 ? el('div', { class: 'wb-segmented', attrs: { role: 'group', 'aria-label': '推进项状态筛选' } },
            ...[
              ['all', `全部 ${counts.inProgress ?? allInProgress.length}`],
              ['triage', `需处理 ${counts.inProgressTriage ?? 0}`],
              ['healthy', `进行中 ${counts.inProgressHealthy ?? 0}`],
            ].map(([val, label]) => el('button', {
              type: 'button',
              text: label,
              attrs: { 'aria-pressed': String(state.todoProgressFilter === val) },
              onClick: () => { state.todoProgressFilter = val; renderMain() },
            })),
          ) : null,
        ),
        el('div', { class: 'wb-action-row' },
          ...activeOriginKinds.map(([kind, label]) => el('button', {
            class: 'wb-chip',
            type: 'button',
            text: label,
            attrs: { 'aria-pressed': String(state.todoProgressChannel === kind) },
            onClick: () => {
              state.todoProgressChannel = state.todoProgressChannel === kind ? 'all' : kind
              renderMain()
            },
          })),
          ...wsEntries.slice(0, 4).map(([wsName, n]) => el('button', {
            class: 'wb-chip',
            type: 'button',
            text: `${wsName} ${n}`,
            attrs: { 'aria-pressed': String(state.todoProgressWorkspace === wsName) },
            onClick: () => {
              state.todoProgressWorkspace = state.todoProgressWorkspace === wsName ? 'all' : wsName
              renderMain()
            },
          })),
          el('button', {
            class: `wb-btn is-sm${state.todoQuickProgressOpen ? ' is-primary' : ' is-ghost'}`,
            type: 'button',
            text: state.todoQuickProgressOpen ? '收起' : '+ 外部推进',
            onClick: () => { state.todoQuickProgressOpen = !state.todoQuickProgressOpen; renderMain() },
          }),
        ),
      ),
      ...progressBlocks,
    )
    blocks.push(progressSection)

    // ── 分区 3：今天已完成的工作（默认折叠、低噪免操作，始终置于页面最下方） ──
    const allDone = arr(dailySnap.done)
    const doneCount = Number(counts.done ?? allDone.length)
    const unreadFindingsCount = Number(counts.doneUnreadFindings ?? 0)
    if (unreadFindingsCount > state.todoLastUnreadFindings) {
      state.todoDoneExpanded = true
    }
    state.todoLastUnreadFindings = unreadFindingsCount
    const doneOpen = state.todoDoneExpanded !== null ? state.todoDoneExpanded : unreadFindingsCount > 0
    const shownDone = state.todoShowAllDone ? allDone : allDone.slice(0, 12)
    const doneSessionCount = allDone.filter((t) => t.origin === 'session').length
    const doneExternalCount = allDone.filter((t) => t.origin === 'external').length
    const doneBreakdown = [
      Number(counts.doneManual ?? 0) > 0 ? `任务 ${counts.doneManual}` : '',
      Number(counts.doneRoutine ?? 0) > 0 ? `代办 ${counts.doneRoutine}` : '',
      Number(counts.doneTicket ?? 0) > 0 ? `工单 ${counts.doneTicket}` : '',
      doneSessionCount > 0 ? `会话 ${doneSessionCount}` : '',
      doneExternalCount > 0 ? `回调 ${doneExternalCount}` : '',
      Number(counts.doneMatter ?? 0) > 0 ? `事项 ${counts.doneMatter}` : '',
    ].filter(Boolean).join(' · ')

    const renderRoutineReportPanel = (item) => {
      const items = arr(item.metadata?.items)
      const md = textOf(item.metadata?.reportMarkdown).trim()
      return el('div', { class: 'wb-routine-report', dataset: { wbRoutineReport: item.todoId } },
        items.length > 0 ? el('div', { class: 'wb-routine-items' },
          ...items.map((it) => el('div', { class: 'wb-routine-item-card' },
            el('div', { class: 'wb-routine-item-head' },
              it.isNew !== false ? el('span', { class: 'wb-origin-tag is-new-finding', text: '新' }) : el('span', { class: 'wb-origin-tag', text: '已知' }),
              it.url && /^https?:\/\//i.test(String(it.url))
                ? el('a', {
                  class: 'wb-routine-item-title',
                  attrs: { href: String(it.url), target: '_blank', rel: 'noopener noreferrer' },
                  text: it.title || it.key || '详情',
                })
                : el('span', { class: 'wb-routine-item-title', text: it.title || it.key || '条目' }),
            ),
            it.detail ? el('p', { class: 'wb-routine-item-detail', text: it.detail }) : null,
          )),
        ) : null,
        md ? el('pre', { class: 'wb-routine-md', text: md }) : null,
      )
    }

    const doneToggle = el('button', {
      class: `wb-done-toggle${doneOpen ? ' is-open' : ''}${unreadFindingsCount > 0 ? ' has-unread' : ''}`,
      type: 'button',
      dataset: { wbTodoDoneToggle: 'true' },
      attrs: {
        'aria-expanded': String(doneOpen),
        'aria-label': doneOpen ? `收起今天已完成的工作（${doneCount} 项）` : `展开今天已完成的工作（${doneCount} 项）`,
      },
      onClick: () => {
        state.todoDoneExpanded = !doneOpen
        renderMain()
      },
    },
      el('span', { class: 'wb-done-toggle-left' },
        el('span', { class: 'wb-done-toggle-title', text: `今天已完成的工作 · ${doneCount}` }),
        unreadFindingsCount > 0 ? el('span', {
          class: 'wb-origin-tag is-new-finding',
          text: `有新发现 ${unreadFindingsCount}`,
        }) : null,
      ),
      el('span', { class: 'wb-done-toggle-right' },
        doneBreakdown ? el('span', { class: 'wb-done-toggle-meta', text: doneBreakdown }) : null,
        el('span', { class: 'wb-done-toggle-arrow', attrs: { 'aria-hidden': 'true' }, text: doneOpen ? '▴' : '▾' }),
      ),
    )

    const doneSection = el('section', {
      class: `wb-today-section wb-done-section${doneOpen ? ' is-open' : ' is-collapsed'}`,
      dataset: { wbTodaySection: 'done', wbDoneExpanded: String(doneOpen) },
    },
      doneToggle,
      doneOpen
        ? (shownDone.length
          ? el('div', { class: 'wb-done-list', dataset: { wbTodoDoneList: 'true' } },
            ...shownDone.map((item) => {
              const origin = todoOriginMeta(item)
              const isBusy = Boolean(state.busy[`todo:${item.todoId}`])
              const isRoutine = item.origin === 'assistant_routine'
              const hasNewFindings = Boolean(item.metadata?.hasNewFindings)
              const isUnreadFinding = isRoutine && hasNewFindings && !item.metadata?.findingsRead
              const hasReport = isRoutine && Boolean(textOf(item.metadata?.reportMarkdown).trim() || arr(item.metadata?.items).length)
              const reportOpen = hasReport && state.todoReportOpenIds.has(item.todoId)

              const rowCore = el('div', {
                class: 'wb-done-row',
                dataset: {
                  wbTodoId: item.todoId,
                  wbTodoBucket: 'done',
                  wbTodoOrigin: item.origin,
                  ...(hasNewFindings ? { wbNewFindings: isUnreadFinding ? 'unread' : 'read' } : {}),
                },
              },
                el('div', { class: 'wb-done-row-left' },
                  el('span', { style: { color: isUnreadFinding ? 'var(--wb-contested)' : 'var(--wb-ink-3)', display: 'inline-flex', flex: 'none' } }, svgIcon(isUnreadFinding ? ICONS.sparkle : ICONS.check, 12)),
                  el('span', { class: `wb-origin-tag ${origin.cls}`, text: origin.label }),
                  isRoutine && isUnreadFinding ? el('span', { class: 'wb-origin-tag is-new-finding', text: '有新发现' }) : null,
                  isRoutine && hasNewFindings && !isUnreadFinding ? el('span', { class: 'wb-origin-tag is-read-finding', text: '已读' }) : null,
                  isRoutine && !hasNewFindings ? el('span', { class: 'wb-origin-tag', text: '无新增' }) : null,
                  item.matterId
                    ? el('button', {
                      class: 'wb-done-title is-link',
                      type: 'button',
                      style: { border: 'none', background: 'transparent', padding: 0, textAlign: 'left', font: 'inherit' },
                      text: item.title,
                      onClick: () => navigateTo('matter', { matterId: item.matterId }),
                    })
                    : el('span', { class: isRoutine ? 'wb-todo-title' : 'wb-done-title', text: item.title }),
                  item.workspaceName && !isRoutine ? el('span', { class: 'wb-done-ws', text: item.workspaceName }) : null,
                ),
                el('div', { class: 'wb-done-row-right' },
                  item.completedAt ? el('span', { class: 'wb-hint wb-num', text: formatClockTime(item.completedAt) }) : null,
                  hasReport ? el('button', {
                    class: 'wb-done-link',
                    type: 'button',
                    text: reportOpen ? '收起报告' : '查看报告',
                    onClick: () => {
                      state.todoDoneExpanded = true
                      if (state.todoReportOpenIds.has(item.todoId)) state.todoReportOpenIds.delete(item.todoId)
                      else state.todoReportOpenIds.add(item.todoId)
                      renderMain()
                    },
                  }) : null,
                  isUnreadFinding ? el('button', {
                    class: 'wb-done-link',
                    type: 'button',
                    disabled: isBusy,
                    text: '标为已读',
                    onClick: () => {
                      state.todoDoneExpanded = true
                      void patchDailyTodo(item.todoId, { markFindingsRead: true }, '已标为已读')
                    },
                  }) : null,
                  isRoutine && bridge ? el('button', {
                    class: 'wb-done-link',
                    type: 'button',
                    text: '带入小助理',
                    onClick: () => sendTodoToAssistant(item),
                  }) : null,
                  item.ticketId ? el('button', {
                    class: 'wb-done-link',
                    type: 'button',
                    text: '详情',
                    onClick: () => navigateTo('tickets', { ticketId: item.ticketId }),
                  }) : null,
                  !item.ticketId && item.sessionId && openSession ? el('button', {
                    class: 'wb-done-link',
                    type: 'button',
                    text: '会话 ↗',
                    onClick: () => openSession(item.sessionId),
                  }) : null,
                ),
              )

              if (!isRoutine) return rowCore
              return el('div', {
                class: `wb-done-item${isUnreadFinding ? ' is-new-finding' : ''}`,
                dataset: { wbRoutineDoneItem: item.todoId },
              },
                rowCore,
                item.summary ? el('p', { class: 'wb-done-headline', text: item.summary }) : null,
                reportOpen ? renderRoutineReportPanel(item) : null,
              )
            }),
            allDone.length > 12 ? el('button', {
              class: 'wb-done-link',
              type: 'button',
              style: { alignSelf: 'flex-start', paddingLeft: '10px' },
              text: state.todoShowAllDone ? '收起' : `展开全部 ${allDone.length} 项`,
              onClick: () => { state.todoShowAllDone = !state.todoShowAllDone; renderMain() },
            }) : null,
          )
          : el('p', { class: 'wb-hint wb-done-empty', text: '完成的待办、会话回合、已交付工单和助理每日代办会自动静默归档在这里' }))
        : null,
    )
    blocks.push(doneSection)

    return blocks
  }

  function formatScheduleDaysLabel(days) {
    const list = arr(days)
    if (!list.length || list.length >= 7) return '每天'
    const key = [...list].sort().join(',')
    if (key === 'fri,mon,thu,tue,wed') return '工作日'
    if (key === 'sat,sun') return '周末'
    const map = { mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五', sat: '周六', sun: '周日' }
    return list.map((d) => map[d] || d).join('、')
  }

  function renderTodoTemplatesDialog() {
    const m = state.modal
    const allTemplates = arr(state.snapshot?.dailyTodo?.templates)
    const userTemplates = allTemplates.filter((t) => t.owner !== 'assistant')
    const assistantTemplates = allTemplates.filter((t) => t.owner === 'assistant')
    const activeTab = m.tab === 'assistant' ? 'assistant' : 'user'
    const userMode = m.generationMode === 'plan_generated' ? 'plan_generated' : 'static'

    const schedulePresetToDays = (preset) => {
      if (preset === 'weekdays') return ['mon', 'tue', 'wed', 'thu', 'fri']
      if (preset === 'weekends') return ['sat', 'sun']
      return ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    }

    const addTemplate = async () => {
      const title = textOf(m.title).trim()
      if (!title) {
        m.error = activeTab === 'assistant' ? '请输入助理代办标题' : '请输入计划或例行标题'
        renderModal()
        return
      }
      if (activeTab === 'assistant' && !textOf(m.executionPrompt).trim()) {
        m.error = '请填写助理每天要执行的具体目标与口径'
        renderModal()
        return
      }
      if (activeTab === 'user' && userMode === 'plan_generated' && !textOf(m.planGoal).trim()) {
        m.error = '请填写长期计划目标与排期说明'
        renderModal()
        return
      }
      m.saving = true
      m.error = ''
      renderModal()
      try {
        const body = activeTab === 'assistant'
          ? {
            owner: 'assistant',
            generationMode: 'assistant_routine',
            title,
            executionPrompt: textOf(m.executionPrompt).trim(),
            scheduleTime: textOf(m.scheduleTime).trim() || '09:00',
            scheduleDays: schedulePresetToDays(m.schedulePreset || 'daily'),
            notifyPolicy: m.notifyPolicy === 'always' ? 'always' : 'only_on_new_findings',
            priority: Number(m.priority) || 2,
            enabled: true,
          }
          : userMode === 'plan_generated'
            ? {
              owner: 'user',
              generationMode: 'plan_generated',
              title,
              notes: textOf(m.notes).trim(),
              planSpec: {
                goal: textOf(m.planGoal).trim(),
                cycleDays: Math.max(1, Number(m.cycleDays) || 30),
                itemsPerDay: Math.max(1, Math.min(5, Number(m.itemsPerDay) || 2)),
              },
              scheduleTime: '00:00',
              scheduleDays: schedulePresetToDays(m.schedulePreset || 'daily'),
              priority: Number(m.priority) || 2,
              enabled: true,
            }
            : {
              owner: 'user',
              generationMode: 'static',
              title,
              notes: textOf(m.notes).trim(),
              scheduleDays: schedulePresetToDays(m.schedulePreset || 'daily'),
              priority: Number(m.priority) || 1,
              enabled: true,
            }

        const created = await api('/todo-templates', { method: 'POST', body })
        if (state.modal?.kind === 'todo_templates') {
          state.modal.title = ''
          state.modal.notes = ''
          state.modal.planGoal = ''
          state.modal.executionPrompt = ''
          state.modal.priority = activeTab === 'assistant' ? 2 : 1
          state.modal.saving = false
        }
        await loadState({ silent: true })
        toast(
          activeTab === 'assistant'
            ? `已新增助理每日代办「${title}」`
            : (userMode === 'plan_generated' ? `已创建动态计划「${title}」，点击「生成今日项」立即排期` : `已新增每日例行「${title}」`),
        )
        // 若是动态计划且新建成功，保留弹窗便于一键点「生成今日项」
        void created
      } catch (err) {
        if (state.modal?.kind === 'todo_templates') {
          state.modal.saving = false
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const toggleTemplate = async (tpl, enabled) => {
      try {
        await api(`/todo-templates/${encodeURIComponent(tpl.templateId)}`, {
          method: 'PATCH',
          body: { enabled },
        })
        await loadState({ silent: true })
        toast(enabled ? `已启用「${tpl.title}」` : `已停用「${tpl.title}」`)
      } catch (err) {
        toast(`操作失败：${err.message}`)
      }
    }

    const deleteTemplate = async (tpl) => {
      try {
        await api(`/todo-templates/${encodeURIComponent(tpl.templateId)}`, { method: 'DELETE' })
        await loadState({ silent: true })
        toast(`已删除「${tpl.title}」`)
      } catch (err) {
        toast(`删除失败：${err.message}`)
      }
    }

    const generatePlanToday = async (tpl) => {
      return runBusy(`planGen:${tpl.templateId}`, async () => {
        try {
          const res = await api(`/todo-templates/${encodeURIComponent(tpl.templateId)}/generate`, {
            method: 'POST',
            body: { force: true },
          })
          await loadState({ silent: true })
          const n = arr(res?.createdTodos).length
          toast(`已为「${tpl.title}」生成 ${n} 项今日任务`)
        } catch (err) {
          toast(`生成失败：${err.message}`)
        }
      })
    }

    const runRoutineNow = async (tpl) => {
      return runBusy(`routineRun:${tpl.templateId}`, async () => {
        try {
          await api(`/todo-templates/${encodeURIComponent(tpl.templateId)}/run`, {
            method: 'POST',
            body: { force: true, async: true },
          })
          await loadState({ silent: true })
          toast(`已启动「${tpl.title}」，可在「正在推进的工作」查看实时进度`)
        } catch (err) {
          toast(`启动失败：${err.message}`)
        }
      })
    }

    const toggleRunsHistory = async (tpl) => {
      if (m.historyTemplateId === tpl.templateId) {
        m.historyTemplateId = null
        m.historyRuns = []
        renderModal()
        return
      }
      m.historyTemplateId = tpl.templateId
      m.historyLoading = true
      m.historyRuns = []
      renderModal()
      try {
        const res = await api(`/todo-templates/${encodeURIComponent(tpl.templateId)}/runs?limit=10`)
        if (state.modal?.kind === 'todo_templates' && state.modal.historyTemplateId === tpl.templateId) {
          state.modal.historyRuns = arr(res?.runs)
          state.modal.historyLoading = false
          renderModal()
        }
      } catch (err) {
        if (state.modal?.kind === 'todo_templates') {
          state.modal.historyLoading = false
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const scheduleSelect = el('select', {
      class: 'wb-select',
      style: { width: 'auto' },
      attrs: { 'aria-label': '执行频率' },
      onChange: (e) => { m.schedulePreset = e.target.value },
    },
      el('option', { value: 'daily', selected: (m.schedulePreset || 'daily') === 'daily', text: '每天' }),
      el('option', { value: 'weekdays', selected: m.schedulePreset === 'weekdays', text: '工作日' }),
      el('option', { value: 'weekends', selected: m.schedulePreset === 'weekends', text: '周末' }),
    )

    const prioritySelect = el('select', {
      class: 'wb-select',
      style: { width: 'auto' },
      attrs: { 'aria-label': '优先级' },
      onChange: (e) => { m.priority = Number(e.target.value) || 1 },
    },
      el('option', { value: '1', selected: Number(m.priority) <= 1, text: '常规' }),
      el('option', { value: '2', selected: Number(m.priority) === 2, text: '重要' }),
      el('option', { value: '3', selected: Number(m.priority) >= 3, text: '紧急' }),
    )

    const formBlock = activeTab === 'user'
      ? el('div', { class: 'wb-form-group' },
        el('div', { class: 'wb-meta-row' },
          el('div', { class: 'wb-segmented', attrs: { role: 'group', 'aria-label': '计划类型' } },
            el('button', {
              type: 'button',
              text: '固定例行',
              dataset: { wbPlanMode: 'static' },
              attrs: { 'aria-pressed': String(userMode === 'static') },
              onClick: () => { m.generationMode = 'static'; m.error = ''; renderModal() },
            }),
            el('button', {
              type: 'button',
              text: '动态计划',
              dataset: { wbPlanMode: 'plan_generated' },
              attrs: { 'aria-pressed': String(userMode === 'plan_generated') },
              onClick: () => { m.generationMode = 'plan_generated'; m.error = ''; renderModal() },
            }),
          ),
          scheduleSelect,
          prioritySelect,
        ),
        el('div', { class: 'wb-meta-row' },
          el('input', {
            class: 'wb-input',
            style: { flex: '1 1 220px' },
            type: 'text',
            value: m.title || '',
            placeholder: userMode === 'plan_generated' ? '计划名称（如：8 周体能与阅读计划）' : '例行任务标题（如：晨间复盘日程）',
            attrs: { 'aria-label': '例行任务标题' },
            onInput: (e) => { m.title = e.target.value },
            onKeydown: (e) => { if (e.key === 'Enter' && !e.isComposing && userMode === 'static') { e.preventDefault?.(); void addTemplate() } },
          }),
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: m.saving,
            text: m.saving ? '保存中…' : (userMode === 'plan_generated' ? '+ 创建动态计划' : '+ 新增例行'),
            onClick: () => void addTemplate(),
          }),
        ),
        userMode === 'plan_generated'
          ? el('div', { class: 'wb-form-group' },
            el('textarea', {
              class: 'wb-textarea',
              rows: '2',
              value: m.planGoal || '',
              placeholder: '计划目标与排期规则（如：每周 5 次有氧与力量交替训练，每次 30–45 分钟，周日拉伸恢复）',
              attrs: { 'aria-label': '计划目标与规则' },
              onInput: (e) => { m.planGoal = e.target.value },
            }),
            el('div', { class: 'wb-meta-row' },
              el('label', { class: 'wb-hint', text: '周期天数' }),
              el('input', {
                class: 'wb-input',
                style: { width: '74px' },
                type: 'number',
                min: '1',
                max: '365',
                value: String(m.cycleDays || 30),
                attrs: { 'aria-label': '计划周期天数' },
                onInput: (e) => { m.cycleDays = Math.max(1, Math.min(365, Number(e.target.value) || 30)) },
              }),
              el('label', { class: 'wb-hint', text: '每日生成项数' }),
              el('select', {
                class: 'wb-select',
                style: { width: 'auto' },
                attrs: { 'aria-label': '每日生成项数' },
                onChange: (e) => { m.itemsPerDay = Number(e.target.value) || 2 },
              },
                ...[1, 2, 3, 4].map((n) => el('option', { value: String(n), selected: Number(m.itemsPerDay || 2) === n, text: `${n} 项` })),
              ),
            ),
          )
          : el('input', {
            class: 'wb-input',
            type: 'text',
            value: m.notes || '',
            placeholder: '备注或检查要点（可选）',
            attrs: { 'aria-label': '例行任务备注' },
            onInput: (e) => { m.notes = e.target.value },
          }),
      )
      : el('div', { class: 'wb-form-group' },
        el('div', { class: 'wb-meta-row' },
          el('input', {
            class: 'wb-input',
            style: { flex: '1 1 220px' },
            type: 'text',
            value: m.title || '',
            placeholder: '代办名称（如：每日追踪关注领域的最新动态与发布）',
            attrs: { 'aria-label': '助理代办标题' },
            onInput: (e) => { m.title = e.target.value },
          }),
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: m.saving,
            text: m.saving ? '保存中…' : '+ 新增助理代办',
            onClick: () => void addTemplate(),
          }),
        ),
        el('textarea', {
          class: 'wb-textarea',
          rows: '3',
          value: m.executionPrompt || '',
          placeholder: '助理执行指令：写清每天要查的范围、筛选标准、去重要求与汇报格式…',
          attrs: { 'aria-label': '助理代办执行指令' },
          onInput: (e) => { m.executionPrompt = e.target.value },
        }),
        el('div', { class: 'wb-meta-row' },
          el('label', { class: 'wb-hint', text: '每日时间' }),
          el('input', {
            class: 'wb-input',
            style: { width: '96px' },
            type: 'time',
            value: m.scheduleTime || '09:00',
            attrs: { 'aria-label': '每日执行时间' },
            onInput: (e) => { m.scheduleTime = e.target.value || '09:00' },
          }),
          scheduleSelect,
          el('select', {
            class: 'wb-select',
            style: { width: 'auto' },
            attrs: { 'aria-label': '提醒策略' },
            onChange: (e) => { m.notifyPolicy = e.target.value },
          },
            el('option', { value: 'only_on_new_findings', selected: (m.notifyPolicy || 'only_on_new_findings') === 'only_on_new_findings', text: '仅新发现提醒' }),
            el('option', { value: 'always', selected: m.notifyPolicy === 'always', text: '每次都提醒' }),
          ),
          prioritySelect,
        ),
      )

    const currentList = activeTab === 'assistant' ? assistantTemplates : userTemplates
    const listBlock = currentList.length
      ? el('div', { class: 'wb-tpl-list', dataset: { wbTplList: activeTab } },
        ...currentList.map((tpl) => {
          const isPlan = tpl.generationMode === 'plan_generated'
          const isRoutine = tpl.owner === 'assistant'
          const genBusy = Boolean(state.busy[`planGen:${tpl.templateId}`])
          const runBusyNow = Boolean(state.busy[`routineRun:${tpl.templateId}`])
          const showHist = m.historyTemplateId === tpl.templateId
          return el('div', { class: `wb-tpl-card${tpl.enabled ? '' : ' is-disabled'}`, dataset: { wbTemplateId: tpl.templateId } },
            el('div', { class: 'wb-tpl-card-head' },
              el('div', { class: 'wb-todo-body' },
                el('div', { class: 'wb-todo-title-line' },
                  el('input', {
                    class: 'wb-switch',
                    type: 'checkbox',
                    checked: Boolean(tpl.enabled),
                    attrs: { 'aria-label': `启用「${tpl.title}」` },
                    onChange: (e) => void toggleTemplate(tpl, e.target.checked),
                  }),
                  el('span', {
                    class: `wb-origin-tag ${isRoutine ? 'is-routine' : (isPlan ? 'is-plan' : 'is-recurring')}`,
                    text: isRoutine ? `每日 ${tpl.scheduleTime || '09:00'}` : (isPlan ? '动态计划' : '固定例行'),
                  }),
                  el('span', { class: 'wb-pill', text: formatScheduleDaysLabel(tpl.scheduleDays) }),
                  isRoutine ? el('span', {
                    class: 'wb-pill',
                    text: tpl.notifyPolicy === 'only_on_new_findings' ? '仅新发现提醒' : '每次提醒',
                  }) : null,
                  isRoutine && arr(tpl.seenKeys).length > 0 ? el('span', { class: 'wb-hint wb-num', text: `已去重 ${arr(tpl.seenKeys).length}` }) : null,
                  el('span', { class: 'wb-todo-title', text: tpl.title }),
                ),
                isRoutine && tpl.executionPrompt ? el('p', { class: 'wb-todo-summary', text: tpl.executionPrompt }) : null,
                isPlan && tpl.planSpec?.goal ? el('p', { class: 'wb-todo-summary', text: tpl.planSpec.goal }) : null,
                !isRoutine && tpl.notes ? el('p', { class: 'wb-todo-summary', text: tpl.notes }) : null,
                tpl.lastSummary ? el('p', {
                  class: 'wb-hint',
                  style: { margin: '2px 0 0' },
                  text: `最近（${tpl.lastRunDay || '今日'}）：${tpl.lastSummary}`,
                }) : null,
              ),
              el('div', { class: 'wb-action-row', style: { flex: 'none' } },
                isPlan ? el('button', {
                  class: 'wb-btn is-subtle is-sm',
                  type: 'button',
                  disabled: genBusy,
                  text: genBusy ? '生成中…' : '重新生成今日项',
                  onClick: () => void generatePlanToday(tpl),
                }) : null,
                isRoutine ? el('button', {
                  class: 'wb-btn is-primary is-sm',
                  type: 'button',
                  disabled: runBusyNow,
                  text: runBusyNow ? '启动中…' : '立即运行',
                  onClick: () => void runRoutineNow(tpl),
                }) : null,
                (isRoutine || isPlan) ? el('button', {
                  class: `wb-btn is-sm${showHist ? ' is-subtle' : ' is-ghost'}`,
                  type: 'button',
                  text: showHist ? '收起历史' : '历史',
                  onClick: () => void toggleRunsHistory(tpl),
                }) : null,
                el('button', {
                  class: 'wb-icon-btn is-sm',
                  type: 'button',
                  attrs: { title: '删除', 'aria-label': `删除模板「${tpl.title}」` },
                  onClick: () => void deleteTemplate(tpl),
                }, svgIcon(ICONS.trash, 13)),
              ),
            ),
            showHist ? el('div', { class: 'wb-tpl-runs', dataset: { wbTplRuns: tpl.templateId } },
              m.historyLoading
                ? el('span', { class: 'wb-hint', text: '加载历史记录…' })
                : arr(m.historyRuns).length
                  ? arr(m.historyRuns).map((r) => el('div', { class: 'wb-tpl-run-line' },
                    el('span', { text: `${r.day} · ${r.status === 'completed' ? (r.hasNewFindings ? '有新发现' : '无新增') : r.status} · ${r.headline || r.errorMessage || '已完成'}` }),
                    el('span', { class: 'wb-hint wb-num', text: formatClockTime(r.finishedAt || r.startedAt) }),
                  ))
                  : el('span', { class: 'wb-hint', text: '暂无历史运行记录' }),
            ) : null,
          )
        }),
      )
      : el('p', {
        class: 'wb-hint',
        text: activeTab === 'assistant'
          ? '暂无助理每日代办，新增后小助理将每天到点自动巡检并去重汇报'
          : '暂无我的每日计划或例行，新增后会每天自动生成到「每日任务」中',
      })

    return el('div', { class: 'wb-dialog is-wide', attrs: { role: 'dialog', 'aria-label': '每日计划与助理代办' }, dataset: { wbTodoTemplatesModal: 'true' } },
      el('div', { class: 'wb-dialog-head' },
        el('div', { class: 'wb-meta-row' },
          svgIcon(ICONS.repeat, 15),
          el('h2', { class: 'wb-dialog-title', text: '每日计划 & 助理代办' }),
        ),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' },
        el('div', { class: 'wb-modal-tabs', attrs: { role: 'tablist', 'aria-label': '每日计划与助理代办分类' } },
          el('button', {
            class: 'wb-modal-tab',
            type: 'button',
            dataset: { wbTplTab: 'user' },
            attrs: { role: 'tab', 'aria-selected': String(activeTab === 'user') },
            text: `我的每日计划 (${userTemplates.length})`,
            onClick: () => { m.tab = 'user'; m.error = ''; renderModal() },
          }),
          el('button', {
            class: 'wb-modal-tab',
            type: 'button',
            dataset: { wbTplTab: 'assistant' },
            attrs: { role: 'tab', 'aria-selected': String(activeTab === 'assistant') },
            text: `助理每日代办 (${assistantTemplates.length})`,
            onClick: () => { m.tab = 'assistant'; m.error = ''; renderModal() },
          }),
        ),
        formBlock,
        listBlock,
      ),
      el('div', { class: 'wb-dialog-foot' },
        m.error
          ? el('span', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: m.error })
          : el('span', {
            class: 'wb-hint',
            text: activeTab === 'assistant'
              ? '助理代办在隔离空间自动执行，进度实时显示在「正在推进的工作」'
              : '动态计划会结合近 7 天打卡记录生成今日具体项目，绝不覆盖已勾选内容',
          }),
        el('button', { class: 'wb-btn', type: 'button', text: '关闭', onClick: closeModal }),
      ),
    )
  }

  // ── 视图 1：高管简报（0–3 条需你拍板 + 近期关键变化） ──

  function renderAttentionCard(focus, { isHero = false, isDecision = false } = {}) {
    const copy = attentionCopy(focus)
    const contestedCount = Number(focus?.claimCounts?.contested ?? 0)
    const conflicts = arr(focus.conflicts)
    const decisionPrompt = textOf(focus.decisionPrompt) || (conflicts.length ? conflicts.join('；') : '')
    const showWhyNow = Boolean(copy.whyNow)
      && copy.whyNow !== '当前活跃事情'
      && copy.whyNow !== '当前活跃事情。'
      && copy.whyNow !== decisionPrompt
    const expanded = state.expandedInterpretations.has(focus.id)

    const sendToAssistant = () => {
      trackInteraction({ kind: 'briefing_action', targetType: 'matter', targetId: focus.id, action: isDecision ? 'delegate' : 'chat', tier: isDecision ? 'decision' : 'recent' })
      addReference(workspaceReference('matter', focus, {
        fields: {
          现状: copy.oneLine,
          ...(decisionPrompt ? { 待拍板: decisionPrompt } : {}),
          ...(showWhyNow ? { 动态: copy.whyNow } : {}),
        },
        path: ['简报'],
      }))
    }

    const impKey = `${state.snapshot?.revision ?? 0}:${focus.id}`
    if (!trackedImpressions.has(impKey)) {
      trackedImpressions.add(impKey)
      trackInteraction({ kind: 'briefing_impression', targetType: 'matter', targetId: focus.id, isDecision })
    }

    return el('article', {
      class: `wb-card${isHero ? ' is-hero' : ''}${isDecision ? ' is-contested' : ''}`,
      dataset: { wbSurface: `matter:${focus.id}`, wbRegion: `focus:${focus.id}`, wbLabel: focus.title },
    },
      el('div', { class: 'wb-section-head' },
        el('div', { class: 'wb-meta-row' },
          renderInlineStatusSelect(focus),
          focus.project ? el('span', { class: 'wb-pill', text: focus.project.label }) : null,
          isDecision ? el('span', { class: 'wb-pill is-contested', text: contestedCount > 0 ? `${contestedCount} 处分歧待拍板` : '需你拍板' }) : null,
        ),
        el('div', { class: 'wb-action-row' },
          renderPinButton(focus),
          el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            attrs: { title: '标为已解决', 'aria-label': '标为已解决' },
            onClick: () => void submitDecision(focus.id, { choice: 'resolved', expectedVersion: focus.version }, '已解决'),
          }, svgIcon(ICONS.check, 14)),
        ),
      ),
      el('h2', {
        class: 'wb-card-title wb-title-link',
        text: focus.title,
        onClick: () => navigateTo('matter', { matterId: focus.id }),
      }),
      el('p', { class: 'wb-one-line', dataset: { wbField: 'oneLine', wbLabel: '现状摘要' }, text: copy.oneLine }),
      isDecision && decisionPrompt
        ? el('div', { class: 'wb-decision-prompt', dataset: { wbField: 'decisionPrompt', wbLabel: '需拍板事项' } },
          el('span', { text: decisionPrompt }),
        )
        : (showWhyNow ? el('p', { class: 'wb-why-now', dataset: { wbField: 'whyNow', wbLabel: '近期动态' }, text: copy.whyNow }) : null),
      el('div', { class: 'wb-card-foot' },
        el('div', { class: 'wb-action-row' },
          el('button', {
            class: isDecision ? 'wb-btn is-primary is-sm' : 'wb-btn is-subtle is-sm',
            type: 'button',
            onClick: sendToAssistant,
          }, svgIcon(ICONS.chat, 13), isDecision ? '交给助理处理' : '和助理聊'),
          el('button', {
            class: `wb-btn is-ghost is-sm${expanded ? ' is-subtle' : ''}`,
            type: 'button',
            onClick: () => void toggleInterpretation(focus.id),
          }, svgIcon(ICONS.layers, 13), expanded ? '收起视角' : '不同视角'),
        ),
        el('div', { class: 'wb-action-row' },
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: '详情',
            onClick: () => {
              trackInteraction({ kind: 'briefing_action', targetType: 'matter', targetId: focus.id, action: 'detail' })
              navigateTo('matter', { matterId: focus.id })
            },
          }),
        ),
      ),
      expanded ? renderInterpretationPanel(focus) : null,
    )
  }

  function renderAttentionPage() {
    const snap = state.snapshot
    const cfg = settings()
    const tel = snap?.telemetry ?? snap?.efficiency
    const blocks = []

    if (!cfg.provider || !cfg.model) {
      blocks.push(el('div', { class: 'wb-banner is-info' },
        el('span', { text: '尚未选择后台模型' }),
        el('button', { class: 'wb-btn is-primary is-sm', type: 'button', text: '去配置', onClick: () => openSettingsModal('model') }),
      ))
    }

    if (tel?.circuitBreaker?.tripped) {
      blocks.push(el('div', { class: 'wb-banner is-danger' },
        el('span', { text: `后台已暂停 · ${formatBreakerSummary(tel.circuitBreaker)}` }),
        el('button', {
          class: 'wb-btn is-danger is-sm',
          type: 'button',
          text: '恢复运行',
          onClick: () => void runBusy('resetBreaker', async () => {
            await api('/telemetry/reset-breaker', { method: 'POST' })
            await loadState({ silent: true })
            toast('已恢复')
          }),
        }),
      ))
    }

    const remoteAsrHomeBanner = renderRemoteAsrAlertBanner(snap, { surface: 'home' })
    if (remoteAsrHomeBanner) blocks.push(remoteAsrHomeBanner)

    const rsiLatest = snap?.rsi?.latest
    const pendingRsiCount = arr(rsiLatest?.proposals).filter((p) => p.status === 'pending').length
    if (rsiLatest?.status === 'ready' && (pendingRsiCount > 0 || arr(rsiLatest?.missedDelegations).length > 0)) {
      blocks.push(el('div', { class: 'wb-banner is-info', dataset: { wbRsiBanner: 'true' } },
        el('span', {
          text: pendingRsiCount > 0
            ? `每日自我强化复盘（${rsiLatest.reviewDay}）· ${pendingRsiCount} 条设计建议待审核`
            : `每日自我强化复盘（${rsiLatest.reviewDay}）· 发现 ${arr(rsiLatest.missedDelegations).length} 项可代理漏接任务`,
        }),
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          text: '查看复盘',
          onClick: () => openRsiModal(rsiLatest, { autoPopup: false }),
        }),
      ))
    }

    // 0) 高并发执行编排：1 行静音脉冲条 + 待分诊区（0 活跃工单时不占位）
    blocks.push(...renderDispatchPulseSection())

    const attention = arr(snap?.attention)
    const activeMatters = arr(snap?.matters).filter((m) => ['active', 'waiting'].includes(m.status) && !m.snoozed)
    const briefingPool = attention.length ? attention : activeMatters.slice(0, 5)
    const decisionItems = briefingPool
      .filter((f) => Boolean(f?.needsDecision) || Number(f?.claimCounts?.contested ?? 0) > 0)
      .slice(0, 3)
    const decisionIdSet = new Set(decisionItems.map((f) => f.id))
    const recentUpdates = briefingPool.filter((f) => !decisionIdSet.has(f.id))

    if (!briefingPool.length) {
      blocks.push(el('div', { class: 'wb-empty' },
        svgIcon(ICONS.sparkle, 22),
        el('strong', { style: { color: 'var(--wb-ink)' }, text: '当下没有进行中的重点事项' }),
        el('span', { class: 'wb-hint', text: '你可以直接在右侧和小助理沟通，或同步最新的工作会话与录音' }),
        el('div', { class: 'wb-action-row' },
          el('button', { class: 'wb-btn is-primary is-sm', type: 'button', text: '同步最新来源', onClick: () => void runBusy('sync', async () => { await api('/sync', { method: 'POST', body: { source: 'all' } }); await loadState({ silent: true }); toast('已同步') }) }),
          el('button', { class: 'wb-btn is-sm', type: 'button', text: '查看全部事情', onClick: () => navigateTo('matters') }),
        ),
      ))
    } else {
      // 1) 需你拍板（0–3 条；无真分歧时给一句安心的静默状态条）
      if (decisionItems.length) {
        blocks.push(el('div', { class: 'wb-brief-group-head' },
          el('span', { class: 'wb-pulse-dot is-warn' }),
          el('h3', { class: 'wb-section-title', text: `需你拍板 · ${decisionItems.length}` }),
        ))
        blocks.push(...decisionItems.map((item, idx) => renderAttentionCard(item, { isHero: idx === 0, isDecision: true })))
      } else {
        blocks.push(el('div', { class: 'wb-brief-calm' },
          el('div', { class: 'wb-meta-row' },
            svgIcon(ICONS.check, 14),
            el('strong', { text: '当下没有需要你拍板的分歧或卡点' }),
          ),
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: Boolean(state.busy.sync),
            text: state.busy.sync ? '同步中…' : '同步更新',
            onClick: () => void runBusy('sync', async () => {
              await api('/sync', { method: 'POST', body: { source: 'all' } })
              await loadState({ silent: true })
              toast('已同步最新来源')
            }),
          }),
        ))
      }

      // 2) 近期关键变化
      if (recentUpdates.length) {
        blocks.push(el('div', { class: 'wb-brief-group-head' },
          el('span', { class: 'wb-pulse-dot is-brand' }),
          el('h3', { class: 'wb-section-title', text: `近期关键变化 · ${recentUpdates.length}` }),
        ))
        blocks.push(renderAttentionCard(recentUpdates[0], { isHero: decisionItems.length === 0 }))
        if (recentUpdates.length > 1) {
          blocks.push(el('div', { class: 'wb-grid-2' },
            ...recentUpdates.slice(1, 5).map((item) => renderAttentionCard(item, { isHero: false })),
          ))
        }
      }
    }

    // 相似合并建议（默认折叠，不再抢首屏注意力）
    const mattersById = new Map(arr(snap?.matters).map((m) => [m.id, m]))
    const actionableHints = arr(snap?.consolidationHints)
      .map((h) => {
        const ids = [...new Set(arr(h.mergeMatterIds).filter((id) => mattersById.has(id)))]
        return { ...h, ids }
      })
      .filter((h) => h.ids.length >= 2)

    if (actionableHints.length) {
      blocks.push(el('details', { class: 'wb-disclosure' },
        el('summary', {},
          el('span', { class: 'wb-meta-row', style: { color: 'var(--wb-ink-2)' } }, svgIcon(ICONS.merge, 13), `可合并 · ${actionableHints.length}`),
          el('span', { class: 'wb-hint', text: '▾' }),
        ),
        el('div', { class: 'wb-disclosure-body' },
          ...actionableHints.map((h) => {
            const targetId = h.ids[0]
            const sourceIds = h.ids.slice(1)
            const titles = h.ids.map((id) => mattersById.get(id)?.title || id)
            return el('div', { class: 'wb-hint-row' },
              el('div', { style: { minWidth: 0, flex: '1' } },
                el('div', { style: { fontWeight: '600', color: 'var(--wb-ink)', fontSize: '12.5px' }, text: titles.join('  +  ') }),
                h.reason ? el('p', { class: 'wb-hint', text: h.reason }) : null,
              ),
              el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                disabled: Boolean(state.busy[`merge:${targetId}`]),
                text: '合并',
                onClick: () => void runBusy(`merge:${targetId}`, () => executeMergeMatters(targetId, sourceIds, `已合并到「${titles[0]}」`)),
              }),
            )
          }),
        ),
      ))
    }

    const excluded = arr(snap?.excludedSummary)
    if (excluded.length) {
      blocks.push(el('details', { class: 'wb-disclosure' },
        el('summary', {},
          el('span', { text: `已下沉 · ${excluded.length}` }),
          el('span', { class: 'wb-hint', text: '▾' }),
        ),
        el('div', { class: 'wb-disclosure-body' },
          ...excluded.map((entry, idx) => {
            const item = typeof entry === 'string'
              ? { id: `sunk:${idx}`, matterId: null, title: entry, reasonText: '' }
              : entry
            const canOpen = Boolean(item.matterId && mattersById.has(item.matterId))
            return el('div', {
              class: 'wb-sunk-row',
              dataset: {
                wbSurface: item.matterId ? `matter:${item.matterId}` : `sunk:${item.id}`,
                wbRegion: `sunk:${item.matterId || item.id}`,
                wbLabel: item.title || '已下沉事项',
              },
            },
              el('div', { class: 'wb-sunk-info' },
                canOpen
                  ? el('button', {
                    class: 'wb-link-inline wb-sunk-title',
                    type: 'button',
                    text: item.title || item.matterId,
                    onClick: () => navigateTo('matter', { matterId: item.matterId }),
                  })
                  : el('span', { class: 'wb-sunk-title', text: item.title || item.reasonText }),
                item.reasonText && item.reasonText !== item.title
                  ? el('span', { class: 'wb-hint', text: item.reasonText })
                  : null,
              ),
              el('div', { class: 'wb-action-row' },
                canOpen ? el('button', {
                  class: 'wb-btn is-subtle is-sm',
                  type: 'button',
                  text: '拉回关注',
                  onClick: () => void updateViewPreference(
                    { targetKind: 'matter', targetId: item.matterId, action: 'pull_back' },
                    `已将「${item.title}」拉回关注`,
                  ),
                }) : null,
                el('button', {
                  class: 'wb-btn is-ghost is-sm',
                  type: 'button',
                  text: '忽略',
                  onClick: () => void updateViewPreference(
                    {
                      targetKind: item.matterId ? 'matter' : 'sunk',
                      targetId: item.matterId || item.id || `sunk:${idx}`,
                      action: 'dismiss_sunk',
                    },
                    '已隐藏该下沉条目',
                  ),
                }),
              ),
            )
          }),
        ),
      ))
    }

    return blocks
  }

  // ── 视图 2：事情列表（单行工具栏 + 直接交互联动） ──

  function renderMattersPage() {
    const snap = state.snapshot
    const allMatters = arr(snap?.matters)
    const attention = arr(snap?.attention)
    const domains = arr(snap?.board?.projects)
    const mattersById = new Map(allMatters.map((m) => [m.id, m]))
    const totalContested = allMatters.filter((m) => Number(m?.claimCounts?.contested ?? 0) > 0).length

    for (const id of [...state.selectedMergeMatters]) {
      if (!mattersById.has(id)) state.selectedMergeMatters.delete(id)
    }
    const selectedIds = [...state.selectedMergeMatters]
    if (selectedIds.length && !state.selectedMergeMatters.has(state.mergeTargetId)) {
      state.mergeTargetId = selectedIds[0]
    }

    const filtered = allMatters.filter((m) => {
      if (state.filterStatus === 'open' && !['active', 'waiting', 'snoozed'].includes(m.status)) return false
      if (state.filterStatus === 'resolved' && m.status !== 'resolved') return false
      if (state.filterDomain !== 'all' && m.project?.id !== state.filterDomain) return false
      if (state.filterAttentionOnly && !m.attentionTier) return false
      if (state.filterContestedOnly && !(Number(m?.claimCounts?.contested ?? 0) > 0)) return false
      if (state.filterText.trim()) {
        const q = state.filterText.trim().toLowerCase()
        const hay = `${m.title} ${m.oneLine} ${m.summary} ${m.project?.label ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    // 统一单行工具栏（取代原 3 层堆叠栏）
    const domainSelect = domains.length ? el('select', {
      class: `wb-select-pill${state.filterDomain !== 'all' ? ' is-filtered' : ''}`,
      attrs: { 'aria-label': '按项目筛选' },
      onChange: (e) => { state.filterDomain = e.target.value; renderMain() },
    },
      el('option', { value: 'all', selected: state.filterDomain === 'all', text: '全部项目' }),
      ...domains.map((d) => el('option', { value: d.id, selected: state.filterDomain === d.id, text: d.label })),
    ) : null

    const filterInput = el('input', {
      class: 'wb-input',
      style: { width: '168px', height: '28px', padding: '0 9px', fontSize: '12px' },
      type: 'search',
      value: state.filterText,
      placeholder: '筛选…',
      attrs: { 'aria-label': '筛选事情' },
      onInput: (e) => { state.filterText = e.target.value; renderMain() },
    })

    const toolbar = el('div', { class: 'wb-toolbar' },
      el('div', { class: 'wb-toolbar-group' },
        el('div', { class: 'wb-segmented' },
          ...[['open', '活跃'], ['resolved', '已解决'], ['all', '全部']].map(([val, label]) => el('button', {
            type: 'button',
            text: label,
            attrs: { 'aria-pressed': String(state.filterStatus === val) },
            onClick: () => { state.filterStatus = val; renderMain() },
          })),
        ),
        el('button', {
          class: 'wb-chip',
          type: 'button',
          text: `★ 关注 ${attention.length}`,
          attrs: { 'aria-pressed': String(state.filterAttentionOnly), title: '只看此刻关注中的事项' },
          onClick: () => { state.filterAttentionOnly = !state.filterAttentionOnly; renderMain() },
        }),
        (totalContested > 0 || state.filterContestedOnly) ? el('button', {
          class: 'wb-chip is-conflict',
          type: 'button',
          text: `冲突 ${totalContested}`,
          attrs: { 'aria-pressed': String(state.filterContestedOnly) },
          onClick: () => { state.filterContestedOnly = !state.filterContestedOnly; renderMain() },
        }) : null,
        domainSelect,
      ),
      el('div', { class: 'wb-toolbar-group' }, filterInput),
    )

    // 勾选时才浮现的上下文合并条
    let mergeBar = null
    if (selectedIds.length >= 1) {
      const targetSel = selectedIds.length >= 2 ? el('select', {
        class: 'wb-select',
        style: { width: 'auto', maxWidth: '240px', padding: '3px 8px', height: '26px', fontSize: '12px' },
        attrs: { 'aria-label': '选择合并后保留的主工作项' },
        onChange: (e) => { state.mergeTargetId = e.target.value },
      }, ...selectedIds.map((id) => {
        const m = mattersById.get(id)
        return el('option', { value: id, selected: state.mergeTargetId === id, text: `保留：${m?.title || id}` })
      })) : null

      mergeBar = el('div', { class: 'wb-merge-bar' },
        el('div', { class: 'wb-meta-row' },
          el('strong', { style: { color: 'var(--wb-brand-text)' }, text: `已选 ${selectedIds.length}` }),
          targetSel,
        ),
        el('div', { class: 'wb-action-row' },
          selectedIds.length >= 2 ? el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: Boolean(state.busy.mergeMatters),
            text: `合并 (${selectedIds.length})`,
            onClick: () => void runBusy('mergeMatters', () => {
              const targetId = state.mergeTargetId || selectedIds[0]
              const sourceIds = selectedIds.filter((id) => id !== targetId)
              const target = mattersById.get(targetId)
              return executeMergeMatters(targetId, sourceIds, `已合并到「${target?.title || targetId}」`)
            }),
          }) : null,
          el('button', {
            class: 'wb-icon-btn is-sm',
            type: 'button',
            attrs: { title: '取消选择', 'aria-label': '取消选择' },
            onClick: () => { state.selectedMergeMatters.clear(); state.mergeTargetId = ''; renderMain() },
          }, svgIcon(ICONS.close, 13)),
        ),
      )
    }

    const headBlocks = [toolbar, mergeBar].filter(Boolean)

    if (!filtered.length) {
      return [
        ...headBlocks,
        el('div', { class: 'wb-empty' },
          el('strong', { style: { color: 'var(--wb-ink)' }, text: '无匹配事项' }),
          (state.filterStatus !== 'all' || state.filterDomain !== 'all' || state.filterAttentionOnly || state.filterContestedOnly || state.filterText)
            ? el('button', {
              class: 'wb-btn is-sm',
              type: 'button',
              text: '重置筛选',
              onClick: () => {
                state.filterStatus = 'open'
                state.filterDomain = 'all'
                state.filterAttentionOnly = false
                state.filterContestedOnly = false
                state.filterText = ''
                renderMain()
              },
            })
            : null,
        ),
      ]
    }

    const listEl = el('div', { class: `wb-grid-matters${selectedIds.length ? ' is-selecting' : ''}` },
      ...filtered.map((m) => {
        const contested = Number(m?.claimCounts?.contested ?? 0)
        const isSelected = state.selectedMergeMatters.has(m.id)
        const isHighlighted = state.highlightMatterId === m.id
        const rowCheck = el('input', {
          class: 'wb-row-check',
          type: 'checkbox',
          checked: isSelected,
          attrs: { 'aria-label': `勾选合并「${m.title}」`, title: '多选合并' },
          onClick: (e) => e?.stopPropagation?.(),
          onChange: (e) => {
            e?.stopPropagation?.()
            if (e.target.checked) state.selectedMergeMatters.add(m.id)
            else state.selectedMergeMatters.delete(m.id)
            renderMain()
          },
        })

        if (state.density === 'compact') {
          return el('div', {
            class: `wb-matter-row${contested > 0 ? ' has-conflict' : ''}${m.attentionTier ? ' is-in-attention' : ''}${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}`,
            onClick: () => navigateTo('matter', { matterId: m.id }),
          },
            el('div', { class: 'wb-meta-row', style: { flexWrap: 'nowrap', minWidth: 0 } },
              rowCheck,
              renderInlineStatusSelect(m),
              el('span', { class: 'wb-matter-row-title', text: m.title }),
            ),
            el('span', { class: 'wb-matter-row-line', text: m.oneLine || m.summary || '' }),
            el('div', { class: 'wb-meta-row', style: { flexWrap: 'nowrap' } },
              m.project ? el('span', { class: 'wb-pill', text: m.project.label }) : null,
              contested > 0 ? el('span', { class: 'wb-pill is-contested', text: `${contested} 冲突` }) : null,
            ),
            el('div', { class: 'wb-meta-row', style: { flexWrap: 'nowrap' } },
              renderPinButton(m),
              el('span', { class: 'wb-hint wb-num', text: formatDateTime(m.updatedAt, tz()).slice(5, 10) }),
            ),
          )
        }

        return el('article', {
          class: `wb-card is-clickable${contested > 0 ? ' is-contested' : ''}${m.attentionTier ? ' is-in-attention' : ''}${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}`,
          onClick: () => navigateTo('matter', { matterId: m.id }),
        },
          el('div', { class: 'wb-section-head' },
            el('div', { class: 'wb-meta-row' },
              rowCheck,
              renderInlineStatusSelect(m),
              m.project ? el('span', { class: 'wb-pill', text: m.project.label }) : null,
              contested > 0 ? el('span', { class: 'wb-pill is-contested', text: `${contested} 冲突` }) : null,
            ),
            renderPinButton(m),
          ),
          el('h3', { class: 'wb-card-title', text: m.title }),
          (m.oneLine || m.summary) ? el('p', { class: 'wb-one-line', text: m.oneLine || m.summary }) : null,
          el('div', { class: 'wb-meta-row' },
            m.claimCounts?.verified ? el('span', { class: 'wb-num', text: `${m.claimCounts.verified} 核实` }) : null,
            m.updatedAt ? el('span', { class: 'wb-num', text: formatDateTime(m.updatedAt, tz()) }) : null,
          ),
        )
      }),
    )

    return [...headBlocks, listEl]
  }

  // ── 视图 2b：事情详情（全貌概览 + 发展脉络时间线 + 实体与关联副栏） ──

  function renderEvidenceCardItem(ev, sourcesById, matterTitle) {
    const src = sourcesById.get(ev.sourceId)
    const evId = ev.eventId ?? ev.id
    return el('article', {
      class: 'wb-evidence-card',
      dataset: { wbSurface: `evidence:${evId}`, wbEvId: evId, wbSourceId: ev.sourceId },
    },
      el('div', { class: 'wb-section-head' },
        el('div', { class: 'wb-meta-row' },
          authorityBadge(ev.authority),
          el('span', { text: ev.role || src?.title || ev.sourceId }),
          ev.occurredAt ? el('span', { class: 'wb-num', text: formatDateTime(ev.occurredAt, tz()) }) : null,
        ),
        el('button', {
          class: 'wb-icon-btn is-sm',
          type: 'button',
          attrs: { title: '引用原文', 'aria-label': '引用原文' },
          onClick: () => addReference(workspaceReference('evidence', {
            id: evId,
            title: `${src?.title || ev.role || '原文'}`,
            content: ev.content ?? ev.text,
            evidenceIds: [evId],
            sourceIds: [ev.sourceId],
          }, { path: ['事情', matterTitle] })),
        }, svgIcon(ICONS.quote, 13)),
      ),
      el('p', { class: 'wb-evidence-body', dataset: { wbField: 'content', wbLabel: '原文' }, text: ev.content ?? ev.text ?? '' }),
      src?.audioUrl ? el('audio', { class: 'wb-audio', controls: true, preload: 'none', src: src.audioUrl }) : null,
    )
  }

  function renderMatterDossier() {
    if (state.matterLoading && !state.matterDetail) {
      return [el('div', { class: 'wb-empty', text: '加载中…' })]
    }
    if (state.matterError) {
      return [el('div', { class: 'wb-banner is-danger' },
        el('span', { text: state.matterError }),
        el('button', { class: 'wb-btn is-sm', type: 'button', text: '返回', onClick: () => navigateTo('matters') }),
      )]
    }
    const d = state.matterDetail
    if (!d?.matter) return [el('div', { class: 'wb-empty', text: '事项不存在' })]

    const m = d.matter
    const liveMatter = arr(state.snapshot?.matters).find((x) => x.id === m.id)
    const attentionTier = liveMatter?.attentionTier ?? null
    const activeClaims = arr(d.claims?.active)
    const contestedClaims = arr(d.claims?.contested)
    const excludedClaims = arr(d.claims?.excluded)
    const milestones = resolveMatterMilestones(d)
    const relatedMatters = resolveRelatedMatters(d)
    const people = arr(d.people)
    const relations = arr(d.relations)
    const sources = arr(d.sources)
    const stances = arr(d.stances)
    const sourcesById = new Map(sources.map((s) => [s.id, s]))
    const buckets = buildMatterSnapshotBuckets(activeClaims, contestedClaims)

    // 建立 claimId -> nodeId 反查索引，支持点击右栏「最新态势」直接定位脉络节点
    const claimToNodeId = new Map()
    for (const node of milestones) {
      for (const c of arr(node.claims)) {
        if (!claimToNodeId.has(c.claimId) || !c.isCorroboration) {
          claimToNodeId.set(c.claimId, node.id)
        }
      }
    }

    const focusTimelineNode = (nodeId) => {
      if (!nodeId) return
      state.matterShowAllTimelineNodes = true
      state.matterEntityFilter = null
      state.matterHighlightNodeId = nodeId
      renderMain()
      const safeId = String(nodeId).replace(/["\\]/g, '\\$&')
      const target = mainEl.querySelector?.(`[data-node-id="${safeId}"]`)
      target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    }

    const toggleEntityFilter = (kind, id, label) => {
      const cur = state.matterEntityFilter
      if (cur && cur.kind === kind && cur.id === id) state.matterEntityFilter = null
      else state.matterEntityFilter = { kind, id, label }
      state.matterHighlightNodeId = null
      renderMain()
    }

    // ── 顶部全貌概览（Hero + 脉络脉冲指标条） ──
    const firstNodeTime = milestones[0]?.startedAt || milestones[0]?.occurredAt || m.createdAt
    const lastNodeTime = milestones[milestones.length - 1]?.occurredAt || milestones[milestones.length - 1]?.endedAt || m.updatedAt
    const fmtShortDay = (isoStr) => {
      const s = formatDateTime(isoStr, tz())
      return s ? s.slice(5, 10) : ''
    }
    const startDay = fmtShortDay(firstNodeTime)
    const endDay = fmtShortDay(lastNodeTime)
    const spanText = startDay && endDay ? (startDay === endDay ? endDay : `${startDay} → ${endDay}`) : ''
    const totalLinkedCount = relatedMatters.length + relations.filter((r) => r.otherKind !== 'person' && r.otherKind !== 'matter').length
    const latestSummary = textOf(m.summary) || textOf(m.oneLine)
    const whyNowText = textOf(m.whyNow || liveMatter?.whyNow)

    const headCard = el('section', {
      class: 'wb-card is-hero wb-dossier-hero',
      dataset: { wbSurface: `matter:${m.id}`, wbRegion: `matter-hero:${m.id}`, wbLabel: m.title },
    },
      el('div', { class: 'wb-section-head' },
        el('div', { class: 'wb-meta-row' },
          el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '← 事情', onClick: () => navigateTo('matters') }),
          d.domain ? el('button', {
            class: 'wb-pill is-brand is-clickable',
            type: 'button',
            text: d.domain.name,
            attrs: { title: '查看同项目全部事情' },
            onClick: () => {
              state.filterDomain = d.domain.domainId
              state.filterStatus = 'all'
              navigateTo('matters')
            },
          }) : null,
          contestedClaims.length ? el('span', { class: 'wb-pill is-contested', text: `${contestedClaims.length} 处分歧待拍板` }) : null,
        ),
        el('div', { class: 'wb-action-row' },
          renderInlineStatusSelect({ ...m, status: m.lifecycleStatus }),
          renderPinButton({ ...m, status: m.lifecycleStatus, attentionTier }),
          el('button', {
            class: 'wb-icon-btn is-outlined is-sm',
            type: 'button',
            attrs: { title: '在记忆图谱中查看', 'aria-label': '关系图谱' },
            onClick: () => navigateTo('memory', { focusGraphNodeId: m.id }),
          }, svgIcon(ICONS.graph, 14)),
          el('button', {
            class: 'wb-icon-btn is-outlined is-sm',
            type: 'button',
            attrs: { title: '编辑', 'aria-label': '编辑事情' },
            onClick: () => openEditorModal('matter', m),
          }, svgIcon(ICONS.edit, 13)),
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            onClick: () => addReference(workspaceReference('matter', m, {
              fields: { 现状摘要: latestSummary },
              evidence: arr(d.evidence),
              sources,
              path: ['事情'],
            })),
          }, svgIcon(ICONS.chat, 13), '和助理聊这件事'),
        ),
      ),
      el('h2', { class: 'wb-card-title', text: m.title }),
      latestSummary ? el('p', { class: 'wb-one-line', text: latestSummary }) : null,
      whyNowText && whyNowText !== '当前活跃事情' && whyNowText !== '当前活跃事情。'
        ? el('p', { class: 'wb-why-now', text: whyNowText })
        : null,
      el('div', { class: 'wb-pulse-strip' },
        el('span', { class: 'wb-pulse-item' },
          svgIcon(ICONS.clock, 12),
          el('span', { class: 'wb-num', text: spanText ? `${spanText} · ${milestones.length} 记录` : `${milestones.length} 条记录` }),
        ),
        buckets.decisions.length ? el('span', { class: 'wb-pulse-item' },
          el('span', { class: 'wb-pulse-dot is-brand' }),
          el('span', { class: 'wb-num', text: `${buckets.decisions.length} 已定结论` }),
        ) : null,
        people.length ? el('span', { class: 'wb-pulse-item' },
          svgIcon(ICONS.user, 12),
          el('span', { class: 'wb-num', text: `${people.length} 人物` }),
        ) : null,
        totalLinkedCount ? el('span', { class: 'wb-pulse-item' },
          svgIcon(ICONS.link, 12),
          el('span', { class: 'wb-num', text: `${totalLinkedCount} 关联` }),
        ) : null,
        lastNodeTime ? el('span', { class: 'wb-pulse-item is-muted wb-num', text: `更新于 ${formatDateTime(lastNodeTime, tz())}` }) : null,
      ),
    )

    // ── 需你拍板区（仅存在真正多源决策分歧时展示，可直接采用或交给助理处理） ──
    let conflictBanner = null
    if (contestedClaims.length) {
      const groups = groupContestedClaims(contestedClaims)
      conflictBanner = el('section', { class: 'wb-card is-contested' },
        el('div', { class: 'wb-section-head' },
          el('h3', { class: 'wb-section-title', style: { color: 'var(--wb-contested)' }, text: `需你拍板 · ${groups.length}` }),
          el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            onClick: () => addReference(workspaceReference('matter', m, {
              fields: { 待拍板分歧: groups.map((g) => humanizeAttribute(g.attribute) || g.attribute).join('、') },
              evidence: arr(d.evidence),
              sources,
              path: ['事情', '需你拍板'],
            })),
          }, svgIcon(ICONS.chat, 13), '交给助理处理'),
        ),
        ...groups.map((grp) => {
          const attrDisplay = humanizeAttribute(grp.attribute) || grp.attribute
          const customResolveInput = el('input', {
            class: 'wb-input',
            type: 'text',
            placeholder: `自定义「${attrDisplay}」…`,
          })
          return el('div', { class: 'wb-conflict-group' },
            el('div', { class: 'wb-section-head' },
              el('strong', { text: attrDisplay }),
              el('span', { class: 'wb-pill is-contested', text: `${grp.items.length} 说法` }),
            ),
            el('div', { class: 'wb-conflict-sides' },
              ...grp.items.map((c) => {
                const auth = claimAuthoritySummary(c)
                const humanized = humanizeClaim(c)
                const valText = humanized.text || formatClaimValue(c.value)
                return el('div', { class: 'wb-conflict-side' },
                  el('div', { class: 'wb-meta-row' },
                    auth.highest ? authorityBadge(auth.highest) : null,
                    el('span', { class: 'wb-pill', text: claimKindLabel(c.claimKind) }),
                  ),
                  el('strong', { text: valText }),
                  ...arr(c.evidence).slice(0, 2).map((ev) => el('blockquote', { class: 'wb-quote', text: `“${ev.quote}”` })),
                  el('button', {
                    class: 'wb-btn is-primary is-sm',
                    type: 'button',
                    text: '采用',
                    onClick: () => void submitDecision(m.id, {
                      choice: 'resolve_claim',
                      attribute: grp.attribute,
                      value: c.value,
                      claimKind: c.claimKind,
                    }, `已采用：${valText}`),
                  }),
                )
              }),
            ),
            el('div', { class: 'wb-inline-stance' },
              customResolveInput,
              el('button', {
                class: 'wb-btn is-sm',
                type: 'button',
                text: '确定',
                onClick: () => {
                  const val = customResolveInput.value.trim()
                  if (!val) return
                  customResolveInput.value = ''
                  void submitDecision(m.id, {
                    choice: 'resolve_claim',
                    attribute: grp.attribute,
                    value: val,
                    claimKind: grp.items[0]?.claimKind || 'decision',
                  }, `已确定：${val}`)
                },
              }),
            ),
          )
        }),
      )
    }

    // ── 左主栏：关键里程碑（默认仅聚焦关键里程碑，可按需切回全部记录） ──
    const leftCol = el('div', { class: 'wb-dossier-col wb-dossier-main' })

    const isKeyMilestone = (n) => n.milestoneLevel !== 'routine'
    const matchesEntityFilter = (n) => {
      const ef = state.matterEntityFilter
      if (!ef) return true
      if (ef.kind === 'person') return arr(n.entities?.people).some((p) => p.personId === ef.id)
      if (ef.kind === 'source') return n.sourceId === ef.id
      if (ef.kind === 'matter') {
        return arr(n.relatedEvents?.coMatters).some((cm) => cm.matterId === ef.id)
          || arr(n.relatedEvents?.relations).some((r) => r.otherId === ef.id)
      }
      return true
    }

    const keyMilestoneCount = milestones.filter(isKeyMilestone).length
    const hasHiddenRoutine = keyMilestoneCount > 0 && keyMilestoneCount < milestones.length
    const showingAllNodes = state.matterShowAllTimelineNodes || !hasHiddenRoutine || Boolean(state.matterEntityFilter)

    const filteredMilestones = milestones.filter((n) => {
      if (!matchesEntityFilter(n)) return false
      if (!showingAllNodes && !isKeyMilestone(n)) return false
      return true
    })
    const orderedMilestones = state.matterTimelineOrder === 'desc'
      ? [...filteredMilestones].reverse()
      : filteredMilestones

    const nodeKindMeta = (kind) => {
      if (kind === 'meeting') return { icon: ICONS.mic, label: '会议录音', cls: 'is-meeting' }
      if (kind === 'calibration') return { icon: ICONS.check, label: '人工校准', cls: 'is-calibration' }
      if (kind === 'operation') return { icon: ICONS.edit, label: '状态变更', cls: 'is-calibration' }
      if (kind === 'request') return { icon: ICONS.arrowUpRight, label: '主会话协作', cls: 'is-brand' }
      return { icon: ICONS.chat, label: '工作会话', cls: '' }
    }

    const timelineHead = el('div', { class: 'wb-section-head' },
      el('div', { class: 'wb-meta-row' },
        el('h3', {
          class: 'wb-section-title',
          text: showingAllNodes && hasHiddenRoutine
            ? `全部记录 · ${orderedMilestones.length}${orderedMilestones.length !== milestones.length ? ` / ${milestones.length}` : ''}`
            : `关键里程碑 · ${orderedMilestones.length}${orderedMilestones.length !== milestones.length ? ` / ${milestones.length}` : ''}`,
        }),
      ),
      el('div', { class: 'wb-action-row' },
        hasHiddenRoutine ? el('div', { class: 'wb-segmented', attrs: { role: 'group', 'aria-label': '记录粒度' } },
          el('button', {
            type: 'button',
            text: `关键里程碑 ${keyMilestoneCount}`,
            attrs: { 'aria-pressed': String(!state.matterShowAllTimelineNodes) },
            onClick: () => { state.matterShowAllTimelineNodes = false; renderMain() },
          }),
          el('button', {
            type: 'button',
            text: `全部记录 ${milestones.length}`,
            attrs: { 'aria-pressed': String(state.matterShowAllTimelineNodes) },
            onClick: () => { state.matterShowAllTimelineNodes = true; renderMain() },
          }),
        ) : null,
        orderedMilestones.length > 1 ? el('div', { class: 'wb-segmented', attrs: { role: 'group', 'aria-label': '脉络排序' } },
          el('button', {
            type: 'button',
            text: '最新优先',
            attrs: { 'aria-pressed': String(state.matterTimelineOrder === 'desc') },
            onClick: () => { state.matterTimelineOrder = 'desc'; renderMain() },
          }),
          el('button', {
            type: 'button',
            text: '从早到晚',
            attrs: { 'aria-pressed': String(state.matterTimelineOrder === 'asc') },
            onClick: () => { state.matterTimelineOrder = 'asc'; renderMain() },
          }),
        ) : null,
      ),
    )

    const filterRow = state.matterEntityFilter ? el('div', { class: 'wb-timeline-filters' },
      el('button', {
        class: 'wb-chip is-entity-active',
        type: 'button',
        text: `筛选：${state.matterEntityFilter.label} ×`,
        attrs: { title: '清除实体筛选' },
        onClick: () => { state.matterEntityFilter = null; renderMain() },
      }),
    ) : null

    const timelineBody = orderedMilestones.length
      ? el('div', { class: 'wb-timeline' },
        ...orderedMilestones.map((node) => {
          const km = nodeKindMeta(node.nodeKind)
          const headline = deriveMilestoneHeadline(node)
          const cleanedSummary = cleanEpisodeSummary(node.summary, 140)
          const summaryExpanded = state.matterExpandedSummaries.has(node.id)
          const evidenceExpanded = state.matterExpandedNodes.has(node.id)
          const isHighlighted = state.matterHighlightNodeId === node.id
          const nodeClaims = arr(node.claims)
          const nodePeople = arr(node.entities?.people)
          const nodeCoMatters = arr(node.relatedEvents?.coMatters)
          const nodeRels = arr(node.relatedEvents?.relations)
          const nodeEvidence = arr(node.evidence)
          const canOpenSession = Boolean(openSession && node.sourceId?.startsWith('session:'))
          const rawSessionId = canOpenSession ? node.sourceId.slice('session:'.length) : null

          const dotCls = node.importance === 'conflict' ? 'is-conflict'
            : node.isLatest ? 'is-latest'
            : node.nodeKind === 'calibration' || node.nodeKind === 'operation' ? 'is-calibration'
            : node.importance === 'milestone' ? 'is-milestone'
            : node.isOrigin ? 'is-origin'
            : ''

          const showSummary = Boolean(cleanedSummary.short) && (
            !nodeClaims.length
            || !headline.includes(cleanedSummary.short.slice(0, 24))
          )

          const hasFooterLinks = nodePeople.length > 0
            || nodeCoMatters.length > 0
            || nodeRels.length > 0
            || nodeEvidence.length > 0
            || Boolean(node.cwd)
            || canOpenSession

          return el('div', {
            class: `wb-node${node.isLatest ? ' is-latest' : ''}${node.importance === 'conflict' ? ' is-conflict' : ''}${isHighlighted ? ' is-highlighted' : ''}`,
            dataset: { nodeId: node.id },
          },
            el('div', { class: 'wb-node-rail' },
              el('span', { class: `wb-node-dot ${dotCls}` }),
              el('span', { class: 'wb-node-line' }),
            ),
            el('article', { class: 'wb-node-card' },
              el('div', { class: 'wb-node-head' },
                el('div', { class: 'wb-meta-row' },
                  node.isLatest ? el('span', { class: 'wb-pill is-brand', text: '最新' }) : null,
                  node.isOrigin ? el('span', { class: 'wb-pill', text: '起点' }) : null,
                  el('span', { class: `wb-node-kind ${km.cls}` }, svgIcon(km.icon, 11), km.label),
                  node.occurredAt ? el('span', { class: 'wb-hint wb-num', text: formatDateTime(node.occurredAt, tz()) }) : null,
                  node.hasAudio ? el('span', { class: 'wb-pill is-verified', text: '含音频' }) : null,
                ),
                el('div', { class: 'wb-action-row' },
                  canOpenSession ? el('button', {
                    class: 'wb-icon-btn is-sm',
                    type: 'button',
                    attrs: { title: '打开原会话', 'aria-label': '打开原会话' },
                    onClick: () => void openSession(rawSessionId),
                  }, svgIcon(ICONS.arrowUpRight, 13)) : null,
                  el('button', {
                    class: 'wb-icon-btn is-sm',
                    type: 'button',
                    attrs: { title: '引用此节点', 'aria-label': '引用此节点' },
                    onClick: () => addReference(workspaceReference('event', {
                      id: node.id,
                      title: headline,
                      summary: cleanedSummary.full || nodeClaims.map((c) => humanizeClaim(c).text).join('；'),
                      evidenceIds: nodeEvidence.map((e) => e.eventId ?? e.id),
                      sourceIds: node.sourceId ? [node.sourceId] : [],
                    }, { evidence: nodeEvidence, sources, path: ['事情', m.title] })),
                  }, svgIcon(ICONS.quote, 13)),
                ),
              ),
              el('h4', { class: 'wb-node-title', text: headline }),
              (() => {
                // 仅提炼对理解走势有用的关键要点（最多 3 条），不堆砌机械断言盒与待核实标签
                const keyPoints = nodeClaims
                  .filter((c) => !['superseded', 'negated', 'expired'].includes(c.status))
                  .map((c) => {
                    const h = humanizeClaim(c)
                    const text = h.label ? `${h.label}：${h.text}` : h.text
                    return { claim: c, h, text }
                  })
                  .filter((item) => item.text && item.text !== headline)
                  .slice(0, 3)
                if (!keyPoints.length) return null
                return el('div', { class: 'wb-milestone-points' },
                  ...keyPoints.map(({ claim: c, h, text }) => {
                    const isWarn = c.status === 'contested' || c.claimKind === 'risk'
                    const isDec = ['decision', 'commitment', 'stance'].includes(c.claimKind)
                    const pillCls = c.status === 'contested' ? 'is-contested' : isWarn ? 'is-waiting' : isDec ? 'is-brand' : ''
                    return el('div', { class: 'wb-milestone-point' },
                      el('span', { class: `wb-pill ${pillCls}`, text: c.status === 'contested' ? '分歧' : claimKindLabel(c.claimKind) }),
                      el('span', { class: 'wb-milestone-point-text', text }),
                      h.meta.length ? el('span', { class: 'wb-hint', text: h.meta[0] }) : null,
                    )
                  }),
                )
              })(),
              node.nodeKind === 'request' && node.request?.status
                ? el('div', { class: 'wb-meta-row' },
                  el('span', { class: 'wb-pill is-brand', text: REQUEST_STATUS_LABELS[node.request.status] ?? node.request.status }),
                )
                : null,
              showSummary ? el('div', { class: 'wb-node-summary-wrap' },
                el('p', { class: 'wb-node-summary', text: summaryExpanded ? cleanedSummary.full : cleanedSummary.short }),
                cleanedSummary.isLong ? el('button', {
                  class: 'wb-link-inline',
                  type: 'button',
                  text: summaryExpanded ? '收起纪要' : '展开完整纪要',
                  onClick: () => {
                    if (summaryExpanded) state.matterExpandedSummaries.delete(node.id)
                    else state.matterExpandedSummaries.add(node.id)
                    renderMain()
                  },
                }) : null,
              ) : null,
              hasFooterLinks ? el('div', { class: 'wb-node-links' },
                // 节点内相关实体（人物 / 目录 / 显式实体关系）
                ...nodePeople.map((p) => {
                  const active = state.matterEntityFilter?.kind === 'person' && state.matterEntityFilter.id === p.personId
                  const roleLabel = arr(p.relationKinds).length ? relationKindLabel(p.relationKinds[0], 'person') : ''
                  return el('button', {
                    class: `wb-entity-chip is-person${active ? ' is-active' : ''}`,
                    type: 'button',
                    attrs: { title: `按人物「${p.label}」筛选脉络` },
                    onClick: () => toggleEntityFilter('person', p.personId, p.label),
                  }, svgIcon(ICONS.user, 11), el('span', { text: roleLabel ? `${p.label} · ${roleLabel}` : p.label }))
                }),
                node.cwd ? el('span', { class: 'wb-entity-chip is-workspace', attrs: { title: '关联代码目录' } },
                  svgIcon(ICONS.folder, 11),
                  el('span', { text: node.cwd }),
                ) : null,
                ...nodeRels.map((r) => {
                  const rLabel = relationKindLabel(r.relationKind, r.direction)
                  const isMatterLink = r.otherKind === 'matter'
                  return el(isMatterLink ? 'button' : 'span', {
                    class: `wb-link-chip${isMatterLink ? ' is-clickable' : ''}`,
                    type: isMatterLink ? 'button' : undefined,
                    attrs: isMatterLink ? { title: `跳转到关联事情：${r.otherLabel}` } : undefined,
                    onClick: isMatterLink ? () => navigateTo('matter', { matterId: r.otherId }) : undefined,
                  }, svgIcon(ICONS.link, 11), el('span', { text: `${rLabel}：${r.otherLabel}` }))
                }),
                // 节点内关联事件（同场共现事情）
                ...nodeCoMatters.map((cm) => el('button', {
                  class: 'wb-link-chip is-clickable is-event',
                  type: 'button',
                  attrs: { title: `同一${node.nodeKind === 'meeting' ? '会议' : '会话'}关联事情 · 点击进入` },
                  onClick: () => navigateTo('matter', { matterId: cm.matterId }),
                }, svgIcon(ICONS.arrowUpRight, 11), el('span', { text: `关联：${cm.title}` }))),
                // 原位展开本节点原始依据
                nodeEvidence.length ? el('button', {
                  class: `wb-link-chip is-clickable is-evidence${evidenceExpanded ? ' is-active' : ''}`,
                  type: 'button',
                  attrs: { 'aria-expanded': String(evidenceExpanded) },
                  onClick: () => {
                    if (evidenceExpanded) state.matterExpandedNodes.delete(node.id)
                    else state.matterExpandedNodes.add(node.id)
                    renderMain()
                  },
                }, el('span', { text: `${evidenceExpanded ? '收起原文' : '原文依据'} · ${nodeEvidence.length}` })) : null,
              ) : null,
              evidenceExpanded && nodeEvidence.length ? el('div', { class: 'wb-node-evidence' },
                ...nodeEvidence.map((ev) => renderEvidenceCardItem(ev, sourcesById, m.title)),
              ) : null,
            ),
          )
        }),
      )
      : el('div', { class: 'wb-empty', style: { padding: '20px 14px' } },
        el('span', { text: state.matterEntityFilter || !showingAllNodes ? '当前筛选下无匹配记录' : '暂无关键里程碑记录' }),
        (state.matterEntityFilter || !showingAllNodes) ? el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          text: '显示全部记录',
          onClick: () => { state.matterShowAllTimelineNodes = true; state.matterEntityFilter = null; renderMain() },
        }) : null,
      )

    leftCol.append(el('section', { class: 'wb-card wb-timeline-card' },
      timelineHead,
      filterRow,
      timelineBody,
    ))

    if (excludedClaims.length) {
      leftCol.append(el('details', { class: 'wb-disclosure' },
        el('summary', {},
          el('span', { text: `历史演进与已更新 · ${excludedClaims.length}` }),
          el('span', { class: 'wb-hint', text: '▾' }),
        ),
        el('div', { class: 'wb-disclosure-body' },
          ...excludedClaims.map((c) => {
            const h = humanizeClaim(c)
            return el('div', { class: 'wb-claim-item' },
              el('div', { class: 'wb-meta-row' },
                statusPill(c.status, 'claim'),
                el('span', { class: 'wb-pill', text: claimKindLabel(c.claimKind) }),
                c.excludeReason ? el('span', { class: 'wb-hint', text: c.excludeReason }) : null,
              ),
              el('div', {},
                h.label ? el('strong', { text: `${h.label}：` }) : null,
                el('span', { text: h.text }),
              ),
            )
          }),
        ),
      ))
    }

    if (arr(d.evidence).length) {
      leftCol.append(el('details', { class: 'wb-disclosure' },
        el('summary', {},
          el('span', { text: `全部原始依据 · ${arr(d.evidence).length}` }),
          el('span', { class: 'wb-hint', text: '▾' }),
        ),
        el('div', { class: 'wb-disclosure-body' },
          ...arr(d.evidence).slice(0, 30).map((ev) => renderEvidenceCardItem(ev, sourcesById, m.title)),
        ),
      ))
    }

    // ── 右副栏：最新态势速览 + 相关实体与关联事件 + 看法与视角 ──
    const rightCol = el('div', { class: 'wb-dossier-col wb-dossier-side' })

    const renderSnapshotItem = (item) => {
      const nodeId = claimToNodeId.get(item.claim.claimId) || item.primaryEpisodeId
      const text = item.humanized.label ? `${item.humanized.label}：${item.humanized.text}` : item.humanized.text
      const kindCls = ['risk', 'question'].includes(item.claim.claimKind) ? 'is-waiting'
        : ['decision', 'commitment'].includes(item.claim.claimKind) ? 'is-brand'
        : ''
      return el('div', {
        class: `wb-snapshot-item${item.isAiOnly ? ' is-ai-only' : ''}`,
        dataset: { wbSurface: `claim:${item.claim.claimId}`, wbLabel: text.slice(0, 48) },
      },
        el('button', {
          class: 'wb-snapshot-main',
          type: 'button',
          attrs: { title: nodeId ? '点击定位到对应里程碑' : text },
          onClick: () => { if (nodeId) focusTimelineNode(nodeId) },
        },
          el('div', { class: 'wb-meta-row' },
            el('span', { class: `wb-pill ${kindCls}`, text: claimKindLabel(item.claim.claimKind) }),
            item.isAiOnly ? el('span', { class: 'wb-hint', text: 'AI 整理' }) : null,
            item.claim.observedAt ? el('span', { class: 'wb-hint wb-num', text: formatDateTime(item.claim.observedAt, tz()).slice(5, 16) }) : null,
          ),
          el('span', { class: 'wb-snapshot-text', dataset: { wbField: 'content', wbLabel: '现状要点' }, text }),
        ),
      )
    }

    const snapshotGroups = []
    const urgentLimit = state.matterShowAllSnapshot ? buckets.urgent.length : 4
    const decisionLimit = state.matterShowAllSnapshot ? buckets.decisions.length : 5
    const factLimit = state.matterShowAllSnapshot ? buckets.facts.length : (buckets.urgent.length + buckets.decisions.length < 3 ? 4 : 2)
    const hiddenSnapshotCount = Math.max(0, buckets.urgent.length - urgentLimit)
      + Math.max(0, buckets.decisions.length - decisionLimit)
      + Math.max(0, buckets.facts.length - factLimit)

    if (buckets.decisions.length) {
      snapshotGroups.push(el('div', { class: 'wb-snapshot-group' },
        el('div', { class: 'wb-snapshot-group-head' },
          el('span', { class: 'wb-pulse-dot is-brand' }),
          el('span', { text: `已定结论 · ${buckets.decisions.length}` }),
        ),
        ...buckets.decisions.slice(0, decisionLimit).map(renderSnapshotItem),
      ))
    }
    if (buckets.urgent.length) {
      snapshotGroups.push(el('div', { class: 'wb-snapshot-group' },
        el('div', { class: 'wb-snapshot-group-head' },
          el('span', { class: 'wb-pulse-dot is-warn' }),
          el('span', { text: `当前关注点 · ${buckets.urgent.length}` }),
        ),
        ...buckets.urgent.slice(0, urgentLimit).map(renderSnapshotItem),
      ))
    }
    if (buckets.facts.length) {
      snapshotGroups.push(el('div', { class: 'wb-snapshot-group' },
        el('div', { class: 'wb-snapshot-group-head' },
          el('span', { class: 'wb-pulse-dot' }),
          el('span', { text: `关键背景 · ${buckets.facts.length}` }),
        ),
        ...buckets.facts.slice(0, factLimit).map(renderSnapshotItem),
      ))
    }

    rightCol.append(el('section', { class: 'wb-card' },
      el('div', { class: 'wb-section-head' },
        el('h3', { class: 'wb-section-title', text: '最新态势' }),
        activeClaims.length ? el('span', { class: 'wb-hint wb-num', text: `${activeClaims.length} 项要点` }) : null,
      ),
      snapshotGroups.length
        ? snapshotGroups
        : el('p', { class: 'wb-hint', text: '暂无提炼要点，可在右侧直接问小助理' }),
      (hiddenSnapshotCount > 0 || state.matterShowAllSnapshot) && activeClaims.length > 4
        ? el('button', {
          class: 'wb-link-inline',
          type: 'button',
          text: state.matterShowAllSnapshot ? '收起要点' : `展开其余 ${hiddenSnapshotCount} 项`,
          onClick: () => { state.matterShowAllSnapshot = !state.matterShowAllSnapshot; renderMain() },
        })
        : null,
    ))

    // 右栏卡 2：相关实体与关联事件总览（项目 / 人物 / 关联事情与显式关系 / 来源）
    const entitySections = []

    if (d.domain) {
      entitySections.push(el('div', { class: 'wb-entity-section' },
        el('span', { class: 'wb-entity-heading', text: '所属项目' }),
        el('button', {
          class: 'wb-related-row is-clickable',
          type: 'button',
          onClick: () => {
            state.filterDomain = d.domain.domainId
            state.filterStatus = 'all'
            navigateTo('matters')
          },
        },
          el('div', { class: 'wb-meta-row' },
            svgIcon(ICONS.folder, 13),
            el('strong', { text: d.domain.name }),
          ),
          d.domain.definition ? el('span', { class: 'wb-hint wb-clamp-2', text: d.domain.definition }) : null,
        ),
      ))
    }

    if (people.length) {
      entitySections.push(el('div', { class: 'wb-entity-section' },
        el('span', { class: 'wb-entity-heading', text: `相关人物 · ${people.length}` }),
        el('div', { class: 'wb-entity-list' },
          ...people.map((p) => {
            const active = state.matterEntityFilter?.kind === 'person' && state.matterEntityFilter.id === p.personId
            const rolesText = arr(p.relationKinds).map((rk) => relationKindLabel(rk, 'person')).join(' / ')
            return el('button', {
              class: `wb-person-row${active ? ' is-active' : ''}`,
              type: 'button',
              attrs: { title: `筛选「${p.label}」参与的脉络节点` },
              onClick: () => toggleEntityFilter('person', p.personId, p.label),
            },
              el('span', { class: 'wb-avatar is-sm', text: String(p.label || '?').slice(0, 1) }),
              el('div', { class: 'wb-person-info' },
                el('strong', { text: p.label }),
                (rolesText || p.bio) ? el('span', { class: 'wb-hint', text: [rolesText, p.bio].filter(Boolean).join(' · ') }) : null,
              ),
              arr(p.episodeIds).length ? el('span', { class: 'wb-hint wb-num', text: `${p.episodeIds.length} 节点` }) : null,
            )
          }),
        ),
      ))
    }

    if (relatedMatters.length) {
      entitySections.push(el('div', { class: 'wb-entity-section' },
        el('span', { class: 'wb-entity-heading', text: `关联事情 · ${relatedMatters.length}` }),
        el('div', { class: 'wb-entity-list' },
          ...relatedMatters.slice(0, 6).map((rm) => {
            const relTags = arr(rm.relations).map((r) => relationKindLabel(r.relationKind, r.direction))
            const primaryTag = relTags[0]
              || (rm.sharedEpisodeCount ? `同场提及 · ${rm.sharedEpisodeCount} 次` : RELATED_MATTER_LINK_LABELS[rm.linkKinds?.[0]] || '相关')
            return el('button', {
              class: 'wb-related-row is-clickable',
              type: 'button',
              attrs: { title: '打开关联事情详情' },
              onClick: () => navigateTo('matter', { matterId: rm.matterId }),
            },
              el('div', { class: 'wb-section-head' },
                el('span', { class: 'wb-pill is-brand', text: primaryTag }),
                statusPill(rm.lifecycleStatus, 'matter'),
              ),
              el('span', { class: 'wb-related-title', text: rm.title }),
            )
          }),
        ),
      ))
    }

    const visibleSources = sources.filter((s) => s.id !== 'calibration:user' && s.id !== 'workbench:input')
    if (visibleSources.length) {
      const nodeCountBySource = new Map()
      for (const n of milestones) {
        if (n.sourceId) nodeCountBySource.set(n.sourceId, (nodeCountBySource.get(n.sourceId) ?? 0) + 1)
      }
      entitySections.push(el('div', { class: 'wb-entity-section' },
        el('span', { class: 'wb-entity-heading', text: `关联来源 · ${visibleSources.length}` }),
        el('div', { class: 'wb-entity-list' },
          ...visibleSources.slice(0, 6).map((s) => {
            const active = state.matterEntityFilter?.kind === 'source' && state.matterEntityFilter.id === s.id
            const isRec = s.kind === 'recording'
            const cnt = nodeCountBySource.get(s.id) ?? 0
            const canJump = Boolean(openSession && s.id.startsWith('session:'))
            return el('div', { class: `wb-source-row${active ? ' is-active' : ''}` },
              el('button', {
                class: 'wb-source-main',
                type: 'button',
                attrs: { title: '按此来源筛选发展脉络' },
                onClick: () => toggleEntityFilter('source', s.id, s.title || s.id),
              },
                svgIcon(isRec ? ICONS.mic : ICONS.chat, 12),
                el('span', { class: 'wb-source-title', text: s.title || (isRec ? '会议录音' : '工作会话') }),
                cnt > 0 ? el('span', { class: 'wb-hint wb-num', text: `${cnt} 节点` }) : null,
              ),
              canJump ? el('button', {
                class: 'wb-icon-btn is-sm',
                type: 'button',
                attrs: { title: '打开原会话', 'aria-label': '打开原会话' },
                onClick: () => void openSession(s.id.slice('session:'.length)),
              }, svgIcon(ICONS.arrowUpRight, 12)) : null,
            )
          }),
        ),
      ))
    }

    const linkedTickets = arr(d.tickets)
    if (linkedTickets.length) {
      rightCol.append(el('section', { class: 'wb-card' },
        el('div', { class: 'wb-section-head' },
          el('h3', { class: 'wb-section-title', text: `关联工单 · ${linkedTickets.length}` }),
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: '执行台',
            onClick: () => navigateTo('tickets', { ticketFilter: 'all' }),
          }),
        ),
        el('div', { class: 'wb-ticket-list' },
          ...linkedTickets.slice(0, 6).map((t) => renderTicketEntry(t, { compactRow: true })),
        ),
      ))
    }

    rightCol.append(el('section', { class: 'wb-card' },
      el('div', { class: 'wb-section-head' },
        el('h3', { class: 'wb-section-title', text: '相关实体与关联' }),
        el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          onClick: () => navigateTo('memory', { focusGraphNodeId: m.id }),
        }, svgIcon(ICONS.graph, 12), '图谱'),
      ),
      entitySections.length
        ? entitySections
        : el('p', { class: 'wb-hint', text: '暂无关联实体或事件' }),
    ))

    // 右栏卡 3：我的看法与按需视角（克制紧凑，不抢主脉络重心）
    const stanceCard = el('section', { class: 'wb-card' },
      el('div', { class: 'wb-section-head' },
        el('h3', { class: 'wb-section-title', text: stances.length ? `我的看法 · ${stances.length}` : '看法与视角' }),
        el('button', {
          class: 'wb-btn is-ghost is-sm',
          type: 'button',
          text: state.matterPerspectivesOpen ? '收起视角' : '不同视角',
          onClick: () => {
            state.matterPerspectivesOpen = !state.matterPerspectivesOpen
            if (state.matterPerspectivesOpen && !arr(m.interpretations).length) {
              void toggleInterpretation(m.id, false)
            } else {
              renderMain()
            }
          },
        }),
      ),
      stances.length ? el('div', { class: 'wb-entity-list' },
        ...stances.map((st) => el('div', { class: 'wb-stance-chip' },
          el('span', { text: st.statement }),
          st.expressedAt ? el('span', { class: 'wb-hint wb-num', text: formatDateTime(st.expressedAt, tz()).slice(5, 16) }) : null,
        )),
      ) : null,
      state.matterPerspectivesOpen
        ? renderInterpretationPanel(m)
        : (() => {
          const quickStance = el('input', {
            class: 'wb-input',
            type: 'text',
            placeholder: '记下你的判断或下一步…',
            onKeydown: (e) => {
              if (e.key === 'Enter') {
                const note = quickStance.value.trim()
                if (!note) return
                quickStance.value = ''
                void submitDecision(m.id, { choice: 'note', note }, '已记录看法')
              }
            },
          })
          return el('div', { class: 'wb-inline-stance' },
            quickStance,
            el('button', {
              class: 'wb-btn is-primary is-sm',
              type: 'button',
              text: '保存',
              onClick: () => {
                const note = quickStance.value.trim()
                if (!note) return
                quickStance.value = ''
                void submitDecision(m.id, { choice: 'note', note }, '已记录看法')
              },
            }),
          )
        })(),
    )
    rightCol.append(stanceCard)

    return [
      headCard,
      conflictBanner,
      el('div', { class: 'wb-dossier-layout' }, leftCol, rightCol),
    ].filter(Boolean)
  }

  // ── 视图 3：记忆（全画布交互图谱：Cytoscape.js + 悬浮控制岛 + 滑动 Inspector） ──

  async function loadGraph({ silent = false } = {}) {
    if (!silent) {
      state.graphLoading = true
      if (state.page === 'memory') renderMain()
    }
    try {
      const data = await api('/graph')
      state.graphData = data
      state.graphError = ''
    } catch (err) {
      state.graphError = err.message
    } finally {
      state.graphLoading = false
      if (state.page === 'memory') renderMain()
    }
  }

  function renderMemoryPage() {
    if (state.graphLoading && !state.graphData) {
      return [el('div', { class: 'wb-empty', text: '正在构建记忆关系图谱…' })]
    }
    if (state.graphError && !state.graphData) {
      return [el('div', { class: 'wb-banner is-danger' },
        el('span', { text: state.graphError }),
        el('button', { class: 'wb-btn is-sm', type: 'button', text: '重试', onClick: () => void loadGraph() }),
      )]
    }
    if (!memoryGraphMountEl) {
      memoryGraphMountEl = el('div', { class: 'wb-graph-mount' })
    }
    if (!memoryGraphInstance) {
      memoryGraphInstance = createMemoryGraphView(memoryGraphMountEl, {
        tz,
        onOpenMatter: (matterId) => navigateTo('matter', { matterId }),
        onEditMaterial: (mat) => openEditorModal('material', mat),
        onNewMaterial: (kind) => openEditorModal('new-material', { kind: kind || 'directive' }),
        onArchiveDirective: async (node) => {
          try {
            await api(`/materials/${encodeURIComponent(node.id)}`, {
              method: 'PATCH',
              body: { targetType: 'material', expectedVersion: node.version, operationId: opId('arch'), patch: { status: 'archived' } },
            })
            await loadState({ silent: true })
            await loadGraph({ silent: true })
            toast('已归档')
          } catch (err) {
            toast(`归档失败：${err.message}`)
          }
        },
        onVerdictClaim: async (claimId, verdict, matterId) => {
          await verdictClaimAction(claimId, verdict, matterId)
          await loadGraph({ silent: true })
        },
        onTogglePin: async (matterId, pinned) => {
          await updateViewPreference({ targetKind: 'matter', targetId: matterId, pinned }, pinned ? '已置顶' : '已取消置顶')
          await loadGraph({ silent: true })
        },
        onMergeMatters: async (targetId, sourceIds) => {
          await executeMergeMatters(targetId, sourceIds, '已合并事情')
          await loadGraph({ silent: true })
        },
        onMergeDomains: async (targetDomainId, sourceDomainIds) => {
          try {
            await api('/domains/merge', {
              method: 'POST',
              body: { targetDomainId, sourceDomainIds, operationId: opId('mrg-dom') },
            })
            if (sourceDomainIds.includes(state.filterDomain)) state.filterDomain = targetDomainId
            await loadState({ silent: true })
            await loadGraph({ silent: true })
            toast('已合并项目')
          } catch (err) {
            toast(`合并失败：${err.message}`)
          }
        },
        onCalibratePerson: async (left, right, decision) => {
          try {
            await api(`/entities/${encodeURIComponent(left.id)}/identity`, {
              method: 'POST',
              body: {
                otherId: right.id,
                decision,
                expectedVersion: left.version,
                expectedOtherVersion: right.version,
                operationId: opId('idcal'),
              },
            })
            await loadState({ silent: true })
            await loadGraph({ silent: true })
            toast(decision === 'same' ? '已合并为同一人' : '已标记为不同人')
          } catch (err) {
            toast(`操作失败：${err.message}`)
          }
        },
        onRemoveRelation: async (relationId) => {
          try {
            await api(`/relations/${encodeURIComponent(relationId)}`, { method: 'DELETE' })
            await loadState({ silent: true })
            await loadGraph({ silent: true })
            toast('已移除关系')
          } catch (err) {
            toast(`移除失败：${err.message}`)
          }
        },
        onAddReference: (ref) => addReference(ref),
      })
    }
    const focusNodeId = state.graphFocusNodeId
    state.graphFocusNodeId = null
    memoryGraphInstance.update({ graph: state.graphData, snapshot: state.snapshot, focusNodeId })
    return [memoryGraphMountEl]
  }

  async function refreshInfra({ refreshSync = false, render = true } = {}) {
    state.infraLoading = true
    try {
      const data = await api(`/infra${refreshSync ? '?refreshSync=1' : ''}`)
      if (state.disposed) return null
      state.infra = data
      if (state.snapshot) state.snapshot.infra = data
      return data
    } catch (err) {
      void err
      return null
    } finally {
      state.infraLoading = false
      if (!state.disposed && render && state.page === 'sources') renderMain({ reason: 'background' })
    }
  }

  // ── 视图 4：来源与同步（持久化分槽更新：严禁销毁播放中的音频、输入框焦点与实时转录） ──

  function ensureSourcesShell() {
    if (sourcesShell) return sourcesShell
    const makeSlot = (name) => el('div', { class: 'wb-slot-contents', dataset: { sourcesSlot: name } })
    const containerEl = el('div', { class: 'wb-container', dataset: { wbPage: 'sources' } })
    const slots = {
      health: makeSlot('health'),
      workspace: makeSlot('workspace'),
      infra: makeSlot('infra'),
      audioHub: makeSlot('audioHub'),
      liveTranscript: makeSlot('liveTranscript'),
      voiceprint: makeSlot('voiceprint'),
      recordings: makeSlot('recordings'),
      episodes: makeSlot('episodes'),
    }
    containerEl.append(
      slots.health,
      slots.workspace,
      slots.infra,
      slots.audioHub,
      slots.liveTranscript,
      slots.voiceprint,
      slots.recordings,
      slots.episodes,
    )
    const scheduleFlushProtected = () => {
      setTimeout(() => {
        if (state.disposed || state.page !== 'sources') return
        if (vpCenterDirty && !isVoiceprintInteractiveProtected(slots.voiceprint)) {
          vpCenterDirty = false
          syncSourcesPage({ reason: 'user', onlySlot: 'voiceprint' })
        }
        if (recordingsDirty && !isContainerAudioPlaying(slots.recordings)) {
          recordingsDirty = false
          syncSourcesPage({ reason: 'user', onlySlot: 'recordings' })
        }
      }, 60)
    }
    slots.voiceprint.addEventListener('focusout', scheduleFlushProtected)
    slots.voiceprint.addEventListener('pause', scheduleFlushProtected, true)
    slots.voiceprint.addEventListener('ended', scheduleFlushProtected, true)
    slots.recordings.addEventListener('pause', scheduleFlushProtected, true)
    slots.recordings.addEventListener('ended', scheduleFlushProtected, true)
    sourcesShell = { containerEl, slots, vpSig: '' }
    return sourcesShell
  }

  function syncSourcesPage({ reason = 'user', onlySlot = null } = {}) {
    const shell = ensureSourcesShell()
    const snap = state.snapshot
    const cov = snap?.coverage ?? {}
    const cfg = settings()
    const health = snap?.capabilities?.assistantWorkspaceHealth
    const audioConn = snap?.connectionStatus?.audio ?? snap?.connectionStatus?.capture?.audio ?? null
    const want = (name) => !onlySlot || onlySlot === name

    if (want('health')) {
      if (health && health.ok === false) {
        shell.slots.health.replaceChildren(el('div', { class: 'wb-banner is-danger' },
          el('span', { text: `小助理隐藏目录不可写（${health.dir || '默认路径'}）：${health.error || '权限不足'}。请检查系统目录权限或安全软件拦截。` }),
        ))
      } else {
        shell.slots.health.replaceChildren()
      }
    }

    if (want('workspace')) {
      const sessionSources = arr(snap?.sources).filter((s) => s.kind === 'session')
      const workspaceList = arr(cfg.workspacePaths)
      const workspaceCard = el('section', { class: 'wb-card' },
        el('div', { class: 'wb-section-head' },
          el('div', { class: 'wb-meta-row' },
            svgIcon(ICONS.folder, 14),
            el('h3', { class: 'wb-section-title', text: `工作区会话 · ${workspaceList.length} 个目录` }),
            el('span', { class: `wb-pill${cfg.sessionEnabled ? ' is-verified' : ''}`, text: cfg.sessionEnabled ? `已收录 ${sessionSources.length} 条会话` : '未开启' }),
          ),
          el('div', { class: 'wb-action-row' },
            el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              text: '配置数据源',
              onClick: () => openSettingsModal('workspace'),
            }),
            el('button', {
              class: 'wb-btn is-subtle is-sm',
              type: 'button',
              disabled: Boolean(state.busy.syncSess),
              onClick: () => void runBusy('syncSess', async () => {
                await api('/sync', { method: 'POST', body: { source: 'sessions' } })
                await loadState({ silent: true })
                toast('已同步工作区会话')
              }),
            }, svgIcon(ICONS.sync, 12), state.busy.syncSess ? '同步中…' : '同步会话'),
          ),
        ),
        workspaceList.length
          ? el('div', { class: 'wb-toolbar-group' },
            ...workspaceList.map((p) => el('span', { class: 'wb-pill', attrs: { title: p }, text: pathBase(p) || p })),
          )
          : el('p', { class: 'wb-hint', text: '尚未勾选业务工作区。点击右上角「配置数据源」选择需要整理的工作项目。' }),
      )
      shell.slots.workspace.replaceChildren(workspaceCard)
    }

    // 算力与沙箱（四层资源抽象底座 + v1 自保护沙箱 + 加密云存储双区状态）
    if (want('infra')) {
      const infraData = state.infra ?? snap?.infra ?? null
      if (infraData) {
        const computeUnits = arr(infraData.computeUnits)
        const storageUnits = arr(infraData.storageUnits)
        const taskMappings = arr(infraData.taskMappings)
        const sandboxInfo = infraData.sandbox ?? {}
      const activeVersion = sandboxInfo.activeVersion || 'v1'
      const latestAudit = sandboxInfo.latestAudit ?? null
      const openQuarantines = Number(sandboxInfo.quarantine?.openCount ?? 0)
      const recentQuarantines = arr(sandboxInfo.quarantine?.recent)
      const syncInfo = infraData.cloudSync ?? snap?.connectionStatus?.cloudSync ?? null

      const trustLabel = (tier) => (
        tier === 'trusted_local_brain' ? '本机可信'
          : tier === 'public_edge' ? '公网边缘'
          : tier === 'partitioned_encrypted_cloud' ? '分区加密云'
          : '不可信云沙箱'
      )
      const unitStatusMeta = (st) => {
        if (st === 'online' || st === 'ready') return { label: '在线', cls: 'is-verified' }
        if (st === 'ssh_authenticated') return { label: 'SSH 就绪', cls: 'is-verified' }
        if (st === 'available_partial') return { label: '部分可用', cls: 'is-brand' }
        if (st === 'verified_ready_to_mount') return { label: '待挂载', cls: 'is-waiting' }
        if (st === 'candidate_needs_billing_init') return { label: '待开通', cls: '' }
        if (st === 'unreachable' || st === 'failed') return { label: '不可达', cls: 'is-danger' }
        return { label: st || '未知', cls: '' }
      }
      const taskStatusMeta = (st) => {
        if (st === 'running' || st === 'active') return { label: '运行中', cls: 'is-verified' }
        if (st === 'needs_migration_and_backfill') return { label: '待迁移', cls: 'is-waiting' }
        if (st === 'planned') return { label: '计划中', cls: '' }
        return { label: st || '未知', cls: '' }
      }
      const syncPillMeta = (info) => {
        if (!info) return { label: '未探测', cls: '' }
        if (info.state === 'ready') return { label: info.mode === 'local_mirror' ? '本地镜像就绪' : '云存储已连接 · 密区就绪', cls: 'is-verified' }
        if (info.state === 'needs_oauth') return { label: '云存储待 OAuth', cls: 'is-waiting' }
        if (info.state === 'needs_crypt_zone') return { label: '待建加密密区', cls: 'is-waiting' }
        return { label: '未装 rclone', cls: 'is-danger' }
      }
      const syncPill = syncPillMeta(syncInfo)
      const auditPill = !latestAudit
        ? { label: '待自检', cls: '' }
        : latestAudit.status === 'failed' || Number(latestAudit.redTeamLeaks ?? 0) > 0
          ? { label: `自检异常 · 漏放 ${latestAudit.redTeamLeaks ?? 0}`, cls: 'is-danger' }
          : { label: `自检通过 · 红队 0 漏放`, cls: 'is-verified' }

      const infraCard = el('section', { class: 'wb-card wb-infra-card', dataset: { infraPanel: 'true' } },
        el('div', { class: 'wb-section-head' },
          el('div', { class: 'wb-meta-row' },
            svgIcon(ICONS.shield, 14),
            el('h3', { class: 'wb-section-title', text: '算力与沙箱' }),
            el('span', { class: 'wb-pill is-brand', dataset: { infraSandboxVersion: activeVersion }, text: `沙箱 ${activeVersion}` }),
            el('span', { class: `wb-pill ${auditPill.cls}`, dataset: { infraAuditPill: 'true' }, text: auditPill.label }),
            el('span', { class: `wb-pill ${syncPill.cls}`, dataset: { infraSyncPill: 'true' }, text: syncPill.label }),
            openQuarantines > 0
              ? el('span', { class: 'wb-pill is-danger', dataset: { infraQuarantinePill: 'true' }, text: `防火墙拦截 ${openQuarantines}` })
              : null,
          ),
          el('div', { class: 'wb-action-row' },
            el('button', {
              class: 'wb-btn is-subtle is-sm',
              type: 'button',
              dataset: { infraAuditBtn: 'true' },
              disabled: Boolean(state.busy.infraAudit),
              onClick: () => void runBusy('infraAudit', async () => {
                const res = await api('/infra/sandbox/audit', { method: 'POST', body: { includeRedTeam: true } })
                await refreshInfra({ refreshSync: false, render: false })
                await loadState({ silent: true })
                toast(res?.audit?.summary || '沙箱自检完成')
              }),
            }, svgIcon(ICONS.shield, 12), state.busy.infraAudit ? '自检中…' : '沙箱自检'),
            el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              dataset: { infraSyncBtn: 'true' },
              disabled: Boolean(state.busy.infraSync),
              onClick: () => void runBusy('infraSync', async () => {
                const res = await api('/infra/sync/now', { method: 'POST', body: { scopes: ['all'] } })
                await refreshInfra({ refreshSync: true, render: false })
                await loadState({ silent: true })
                if (res?.degraded) {
                  toast(res.message || '尚未完成 Google Drive OAuth 授权，已保持安全降级')
                } else {
                  toast(`同步完成：热备 ${res?.sqlite?.ok ? '✓' : '-'} · 回流放行 ${res?.sandboxDrop?.acceptedEnvelopes ?? 0} · 隔离 ${res?.sandboxDrop?.quarantinedEnvelopes ?? 0}`)
                }
              }),
            }, svgIcon(ICONS.sync, 12), state.busy.infraSync ? '同步中…' : '立即同步'),
          ),
        ),

        syncInfo && !syncInfo.ready && syncInfo.setupGuide?.commands?.oauthAuthorize
          ? el('div', { class: 'wb-infra-notice', dataset: { infraOauthGuide: 'true' } },
            el('span', { text: syncInfo.message || '完成一次性 Google Drive OAuth 后即可启用加密双区同步。' }),
            el('div', { class: 'wb-infra-cmd-row' },
              el('code', { class: 'wb-infra-cmd', text: syncInfo.setupGuide.commands.oauthAuthorize }),
              el('button', {
                class: 'wb-btn is-ghost is-sm',
                type: 'button',
                text: '复制授权命令',
                onClick: () => void copyText(syncInfo.setupGuide.commands.oauthAuthorize, '已复制 rclone OAuth 授权命令'),
              }),
            ),
          )
          : null,

        el('div', { class: 'wb-infra-grid' },
          // 1) 算力单元池
          el('div', { class: 'wb-infra-col', dataset: { infraComputeList: 'true' } },
            el('div', { class: 'wb-infra-subhead' },
              el('span', { text: `算力单元池 · ${computeUnits.length}` }),
              el('span', { class: 'wb-hint', text: '云算力默认不可信' }),
            ),
            computeUnits.length
              ? el('div', { class: 'wb-infra-rows' },
                ...computeUnits.map((cu) => {
                  const st = unitStatusMeta(cu.status)
                  return el('div', { class: 'wb-infra-row', dataset: { computeUnit: cu.id } },
                    el('div', { class: 'wb-meta-row' },
                      el('span', { class: `wb-pill ${st.cls}`, text: st.label }),
                      el('strong', { class: 'wb-infra-name', text: cu.name }),
                    ),
                    el('div', { class: 'wb-meta-row' },
                      el('span', { class: `wb-pill${cu.trustTier === 'trusted_local_brain' ? ' is-verified' : ''}`, text: trustLabel(cu.trustTier) }),
                      cu.sandboxProfile ? el('span', { class: 'wb-hint wb-num', text: cu.sandboxProfile }) : null,
                    ),
                  )
                }),
              )
              : el('p', { class: 'wb-hint', text: '尚未登记算力单元' }),
          ),

          // 2) 存储单元与双区加密隔离
          el('div', { class: 'wb-infra-col', dataset: { infraStorageList: 'true' } },
            el('div', { class: 'wb-infra-subhead' },
              el('span', { text: `存储与分区隔离 · ${storageUnits.length}` }),
              el('span', { class: 'wb-hint', text: syncInfo?.rcloneVersion ? `${syncInfo.rcloneVersion}` : '主备密区仅本机' }),
            ),
            storageUnits.length
              ? el('div', { class: 'wb-infra-rows' },
                ...storageUnits.map((su) => {
                  const st = (su.kind === 'cloud_drive' && syncInfo?.ready)
                    ? { label: '已连接', cls: 'is-verified' }
                    : unitStatusMeta(su.status)
                  const capLabel = su.capacityTB ? `${su.capacityTB} TB` : (su.capacityGB ? `${su.capacityGB} GB` : '')
                  return el('div', { class: 'wb-infra-row is-stack', dataset: { storageUnit: su.id } },
                    el('div', { class: 'wb-section-head' },
                      el('div', { class: 'wb-meta-row' },
                        el('span', { class: `wb-pill ${st.cls}`, text: st.label }),
                        el('strong', { class: 'wb-infra-name', text: su.name }),
                      ),
                      capLabel ? el('span', { class: 'wb-hint wb-num', text: capLabel }) : null,
                    ),
                    arr(su.zones).length
                      ? el('div', { class: 'wb-infra-zones' },
                        ...arr(su.zones).map((z) => el('span', {
                          class: `wb-pill${z.zoneId === 'zone:local-private-vault' ? ' is-verified' : ' is-brand'}`,
                          attrs: { title: z.accessPolicy || '' },
                          text: z.zoneId === 'zone:local-private-vault' ? '主备密区 (Master Key #1)' : '单任务投递区 (0-LLM 防火墙)',
                        })),
                      )
                      : null,
                  )
                }),
              )
              : el('p', { class: 'wb-hint', text: '尚未登记存储单元' }),
          ),
        ),

        // 3) 任务 ↔ 算力映射
        taskMappings.length
          ? el('div', { class: 'wb-infra-tasks', dataset: { infraTaskList: 'true' } },
            el('div', { class: 'wb-infra-subhead' },
              el('span', { text: `任务 ↔ 算力映射 · ${taskMappings.length}` }),
              el('span', { class: 'wb-hint', text: '权威上限 external_system' }),
            ),
            el('div', { class: 'wb-infra-rows' },
              ...taskMappings.map((tm) => {
                const st = taskStatusMeta(tm.status)
                return el('div', { class: 'wb-infra-row', dataset: { taskMapping: tm.taskId } },
                  el('div', { class: 'wb-meta-row' },
                    el('span', { class: `wb-pill ${st.cls}`, text: st.label }),
                    el('strong', { class: 'wb-infra-name', text: tm.name }),
                    tm.schedule ? el('span', { class: 'wb-hint', text: tm.schedule }) : null,
                  ),
                  el('div', { class: 'wb-meta-row' },
                    el('span', { class: 'wb-pill', text: `当前 ${tm.currentCompute}` }),
                    tm.preferredCompute && tm.preferredCompute !== tm.currentCompute
                      ? el('span', { class: 'wb-hint', text: `→ 优选 ${tm.preferredCompute}` })
                      : null,
                    tm.sandboxZone ? el('span', { class: 'wb-hint wb-num', text: tm.sandboxZone.split(' ')[0] }) : null,
                  ),
                )
              }),
            ),
          )
          : null,

        // 4) 防火墙自检与隔离摘要
        el('div', { class: 'wb-infra-footer', dataset: { infraSandboxAudit: 'true' } },
          el('span', {
            class: 'wb-hint',
            text: latestAudit
              ? `最近自检：${latestAudit.summary}（${formatDateTime(latestAudit.finishedAt || latestAudit.startedAt, tz())}）`
              : `沙箱 ${activeVersion} 已启用 0-LLM 防火墙（HMAC-SHA256 + 白名单 + 仅 https:// + 防注入），点击右上角「沙箱自检」运行红队回归。`,
          }),
          recentQuarantines.length
            ? el('div', { class: 'wb-infra-quarantine-list', dataset: { infraQuarantineList: 'true' } },
              ...recentQuarantines.slice(0, 3).map((q) => el('div', { class: 'wb-infra-quarantine-row', dataset: { quarantineId: q.quarantineId } },
                el('span', { class: 'wb-pill is-danger', text: q.riskLevel }),
                el('span', { text: `${q.taskId} · ${arr(q.violationCodes).slice(0, 3).join(', ')}` }),
                el('span', { class: 'wb-hint wb-num', text: formatDateTime(q.detectedAt, tz()) }),
              )),
            )
            : null,
        ),
      )
      shell.slots.infra.replaceChildren(infraCard)
      } else {
        shell.slots.infra.replaceChildren()
      }
    }

    // 听觉中枢（多源实时收音与离线同步状态 + 独立开关）
    if (want('audioHub')) {
      const audioProviders = arr(audioConn?.providers)
      const activeAudioStreams = arr(audioConn?.activeStreams)
      const audioArbiter = audioConn?.arbiter ?? state.liveTranscript.arbiter ?? null
      const audioSyncProg = currentSyncProgress(audioArbiter, audioProviders)
      const audioStateMeta = (p) => {
        if (!p.enabled || p.state === 'disabled') return { label: '已关闭', cls: '' }
        if (p.state === 'muted') return { label: '已静音', cls: '' }
        if (p.state === 'suspended') return { label: '锁屏挂起', cls: '' }
        if (p.state === 'streaming') return { label: '收音中', cls: 'is-verified' }
        if (p.state === 'listening') return { label: '值守中', cls: 'is-verified' }
        if (p.state === 'standby') return { label: '待命', cls: '' }
        if (p.state === 'connected') return { label: '已连接待机', cls: 'is-verified' }
        if (p.state === 'syncing') return { label: '同步中', cls: 'is-waiting' }
        if (p.state === 'scanning' || p.state === 'connecting' || p.state === 'starting') return { label: '扫描中', cls: 'is-waiting' }
        if (p.bluetoothAuth === 'denied' || p.micAuth === 'denied' || p.lastError?.code === 'unauthorized') return { label: p.id === 'mac-audio' ? '需麦克风授权' : '需蓝牙授权', cls: 'is-contested' }
        if (p.state === 'degraded' || p.state === 'error') return { label: '异常', cls: 'is-contested' }
        if (p.state === 'unavailable') return { label: '不可用', cls: '' }
        if (p.id === 'a1-ble' && Number(p.configuredDeviceCount ?? 0) === 0) return { label: '待配对', cls: '' }
        return { label: '就绪', cls: 'is-verified' }
      }
      const modeLabel = (m) => (
        m === 'realtime_stream' ? '实时流'
          : m === 'sync_pull' ? '离线同步'
          : m === 'push_ingest' ? '本机推流'
          : m
      )
      if (audioProviders.length) {
        const arbMuted = Boolean(audioArbiter?.muted || audioArbiter?.state === 'MUTED')
        const remoteAsrSourcesAlert = resolveRemoteAsrAlert(snap)
        const remoteAsrSourcesBanner = renderRemoteAsrAlertBanner(snap, { surface: 'sources' })
        const sourcesRemoteLabel = textOf(audioConn?.asrWorker?.remote?.displayName || settings()?.audioSources?.remoteAsr?.displayName || settings()?.audioSources?.speech?.remoteServiceLabel) || '远端语音服务'
        const computeMeshSpeechState = audioConn?.asrWorker?.computeMesh ?? null
        const audioHubCard = el('section', { class: 'wb-card', dataset: { audioHub: 'true' } },
          el('div', { class: 'wb-section-head' },
            el('div', { class: 'wb-meta-row' },
              svgIcon(ICONS.mic, 14),
              el('h3', { class: 'wb-section-title', text: `听觉源 · ${audioProviders.length}` }),
              activeAudioStreams.length
                ? el('span', { class: 'wb-pill is-verified', text: `实时收音中 · ${activeAudioStreams.length} 路` })
                : null,
              audioConn?.asrWorker?.activeBackend === 'remote_h20'
                ? el('span', { class: 'wb-pill is-verified', text: `${sourcesRemoteLabel}已接入` })
                : remoteAsrSourcesAlert
                  ? el('button', {
                    class: `wb-pill ${remoteAsrSourcesAlert.severity === 'danger' ? 'is-contested' : 'is-waiting'}`,
                    type: 'button',
                    style: { cursor: 'pointer' },
                    attrs: { title: `${remoteAsrSourcesAlert.detail}（点击打开听觉设置）` },
                    text: remoteAsrSourcesAlert.kind === 'pair_h20_mcp'
                      ? (remoteAsrSourcesAlert.localFallback ? `${sourcesRemoteLabel}未接入 · 本地 MLX 兜底` : `${sourcesRemoteLabel}未接入`)
                      : remoteAsrSourcesAlert.kind === 'check_credentials'
                        ? (remoteAsrSourcesAlert.localFallback ? `${sourcesRemoteLabel}鉴权异常 · 本地 MLX 兜底` : `${sourcesRemoteLabel}鉴权异常`)
                        : `${sourcesRemoteLabel}熔断 · 本地 MLX 兜底`,
                    onClick: () => openSettingsModal('voice'),
                  })
                  : audioConn?.asrWorker?.fallbackActive
                    ? el('span', { class: 'wb-pill is-waiting', text: `${sourcesRemoteLabel}熔断 · 本地 MLX 兜底` })
                    : audioConn?.asrWorker?.modelLoaded
                      ? el('span', { class: 'wb-pill', text: '本地语音模型已预热' })
                      : null,
              computeMeshSpeechState?.enabled
                ? el('span', {
                  class: `wb-pill${computeMeshSpeechState.available ? ' is-brand' : ''}`,
                  text: computeMeshSpeechState.pool?.eligibleNodeCount
                    ? `算力网批处理 · ${computeMeshSpeechState.pool.eligibleNodeCount} 节点`
                    : '算力网批处理已启用',
                })
                : null,
            ),
            el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              text: '听觉设置',
              onClick: () => openSettingsModal('voice'),
            }),
          ),
          remoteAsrSourcesBanner,
        audioArbiter ? el('div', { class: 'wb-arbiter-bar', dataset: { audioArbiterCard: audioArbiter.state || '' } },
          el('div', { class: 'wb-meta-row' },
            el('span', {
              class: `wb-pill${audioArbiter.state === 'A1_LIVE_PRIMARY' ? ' is-verified' : (audioArbiter.state === 'A1_SYNCING_MAC_COVER' ? ' is-waiting' : '')}`,
              text: describeActiveEarLabel(audioArbiter),
            }),
            audioArbiter.reasonLabel ? el('span', { class: 'wb-hint', text: audioArbiter.reasonLabel }) : null,
          ),
          el('button', {
            class: `wb-btn is-sm is-subtle wb-mute-btn${arbMuted ? ' is-muted' : ''}`,
            type: 'button',
            disabled: Boolean(state.busy.toggleAudioMute),
            dataset: { audioMuteToggle: 'true', sourcesMute: 'true', muted: String(arbMuted) },
            text: arbMuted ? '恢复收音' : '临时静音',
            onClick: () => void toggleAudioMute(),
          }),
          renderSyncProgressEl(audioSyncProg),
        ) : null,
        el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          ...audioProviders.map((p) => {
            const st = audioStateMeta(p)
            const canSync = arr(p.modes).includes('sync_pull')
            const infoParts = []
            if (p.serialMasked) infoParts.push(`设备 ${p.serialMasked}`)
            if (Number.isFinite(Number(p.batteryPercent))) infoParts.push(`电量 ${p.batteryPercent}%${p.charging ? '（充电中）' : ''}`)
            if (p.id === 'mac-audio') {
              if (p.captureMode === 'system_only') {
                infoParts.push(p.systemAudioActive ? '麦克风已释放 · 仅监听系统音频' : '麦克风已释放 · 系统音频待命')
              } else {
                if (p.micDeviceName) infoParts.push(`麦克风：${p.micDeviceName}`)
                if (p.systemAudioActive) infoParts.push('系统音频回环已混音')
                else if (p.systemAudioFallbackReason) infoParts.push('纯内置麦降级中')
              }
            }
            if (p.lastSyncAt) infoParts.push(`上次同步 ${formatRelativeAge(p.lastSyncAt)}`)
            else if (p.lastStreamAt) infoParts.push(`上次收音 ${formatRelativeAge(p.lastStreamAt)}`)
            else if (p.id === 'a1-ble' && Number(p.configuredDeviceCount ?? 0) === 0) infoParts.push('未检测到设备凭据，优雅待机中')
            return el('div', { class: 'wb-claim-item', dataset: { audioProvider: p.id } },
              el('div', { class: 'wb-section-head' },
                el('div', { class: 'wb-meta-row' },
                  el('span', { class: `wb-pill${st.cls ? ` ${st.cls}` : ''}`, text: st.label }),
                  el('strong', { text: p.name || p.id }),
                  ...arr(p.modes).map((m) => el('span', { class: 'wb-hint', text: modeLabel(m) })),
                ),
                el('div', { class: 'wb-action-row' },
                  canSync ? el('button', {
                    class: 'wb-btn is-ghost is-sm',
                    type: 'button',
                    disabled: Boolean(state.busy[`syncAudio:${p.id}`]) || !p.enabled,
                    text: state.busy[`syncAudio:${p.id}`] ? '同步中…' : '同步',
                    onClick: () => void runBusy(`syncAudio:${p.id}`, async () => {
                      const r = await api(`/audio/sources/${encodeURIComponent(p.id)}/sync`, { method: 'POST', body: {} })
                      await loadState({ silent: true })
                      toast(r?.ok ? `${p.name}同步完成（归档 ${r?.archived ?? 0} 条）` : (r?.error?.message || '同步未完成'))
                    }),
                  }) : null,
                  p.id !== 'mac-audio' ? el('button', {
                    class: 'wb-btn is-subtle is-sm',
                    type: 'button',
                    disabled: Boolean(state.busy[`toggleAudio:${p.id}`]),
                    text: p.enabled ? '关闭' : '开启',
                    onClick: () => void runBusy(`toggleAudio:${p.id}`, async () => {
                      await api(`/audio/sources/${encodeURIComponent(p.id)}/toggle`, { method: 'POST', body: { enabled: !p.enabled } })
                      await loadState({ silent: true })
                      toast(`${p.name}${p.enabled ? '已关闭' : '已开启'}`)
                    }),
                  }) : null,
                ),
              ),
              infoParts.length ? el('p', { class: 'wb-hint', text: infoParts.join(' · ') }) : null,
              p.id === 'a1-ble' && p.syncProgress ? renderSyncProgressEl(p.syncProgress) : null,
              !p.lastError?.message && p.detail ? el('p', { class: 'wb-hint', text: p.detail }) : null,
              p.lastError?.message ? el('p', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: p.lastError.message }) : null,
            )
          }),
        ),
      )
        shell.slots.audioHub.replaceChildren(audioHubCard)
      } else {
        shell.slots.audioHub.replaceChildren()
      }
    }

    // 实时转录可视区（持久化挂载在独立槽位中，绝不随背景状态刷新重建或移动）
    if (want('liveTranscript')) {
      const embeddedView = ensureEmbeddedTranscriptView()
      if (shell.slots.liveTranscript.children?.[0] !== embeddedView.rootEl) {
        shell.slots.liveTranscript.replaceChildren(embeddedView.rootEl)
      }
      embeddedView.syncStatus()
      embeddedView.syncFeed({ forceRebuild: false })
    }

    // 声纹库与待主人试听标注中心（收敛顶栏 + 可折叠维护工具 + 默认最多 5 条 + 紧凑档案网格 + 播放/输入防打断保护）
    if (want('voiceprint')) {
      const vpState = state.voiceprints
      const vpPending = arr(vpState.pending)
      const vpProfiles = arr(vpState.profiles)
      const vpActiveProfiles = vpProfiles.filter((p) => p.status === 'active')
      const vpIgnoredProfiles = vpProfiles.filter((p) => p.status === 'ignored')
      const vpOwnerRegistered = Boolean(vpState.stats?.ownerRegistered || vpActiveProfiles.some((p) => p.isOwner))
      const remoteEnabled = Boolean(audioConn?.asrWorker?.remote?.enabled || audioConn?.asrWorker?.computeMesh?.enabled)
      const legacyProfiles = Number(vpState.stats?.legacyProfiles ?? 0)
      const legacyPending = Number(vpState.stats?.legacyPending ?? 0)
      const eres2netProfiles = Number(vpState.stats?.eres2netProfiles ?? 0)
      const hasMaintenanceTools = Boolean(
        (remoteEnabled && legacyProfiles > 0)
        || legacyPending > 0
        || remoteEnabled
        || eres2netProfiles > 0,
      )

      const nextVpSig = JSON.stringify([
        vpState.loaded,
        vpState.loading,
        vpState.error,
        vpOwnerRegistered,
        state.vpToolsOpen,
        state.vpShowAllPending,
        state.vpProfilesExpanded,
        remoteEnabled,
        legacyProfiles,
        legacyPending,
        eres2netProfiles,
        Boolean(state.busy.vpMigrate),
        Boolean(state.busy.vpCleanup),
        Boolean(state.busy.vpBatchRefine),
        audioConn?.refining?.taskUuid || '',
        audioConn?.refining?.title || '',
        Number(audioConn?.refineQueue?.queued ?? 0),
        vpPending.map((it) => [
          it.pendingId,
          it.durationMs || 0,
          it.sampleCount || it.eventCount || 1,
          it.sampleText || '',
          it.hasAudio ? (it.audioUrl || '') : '',
          it.candidateName || '',
          Math.round(Number(it.candidateScore || 0) * 100),
          Boolean(state.busy[`vpResolve:${it.pendingId}`]),
        ]),
        vpProfiles.map((p) => [
          p.profileId,
          p.displayName || '',
          p.status || '',
          Boolean(p.isOwner),
          p.relationToOwner || '',
          p.sampleCount || 1,
          p.embeddingEngine || '',
          Boolean(state.busy[`vpDel:${p.profileId}`]),
        ]),
      ])

      const hasMountedVp = (shell.slots.voiceprint.children?.length ?? 0) > 0
      const vpProtected = hasMountedVp && isVoiceprintInteractiveProtected(shell.slots.voiceprint)
      if (reason === 'background' && vpProtected) {
        if (shell.vpSig !== nextVpSig) vpCenterDirty = true
      } else if (!hasMountedVp || shell.vpSig !== nextVpSig) {
        const vpFocusSnap = hasMountedVp ? captureFocusSnapshot(shell.slots.voiceprint) : null
        const MAX_VP_VISIBLE = 5
        const visiblePending = state.vpShowAllPending ? vpPending : vpPending.slice(0, MAX_VP_VISIBLE)
        const hiddenPendingCount = Math.max(0, vpPending.length - visiblePending.length)

        const toolsTray = (hasMaintenanceTools && state.vpToolsOpen)
          ? el('div', { class: 'wb-vp-tools-tray', dataset: { vpToolsTray: 'true' } },
            eres2netProfiles > 0
              ? el('span', { class: 'wb-pill is-brand', text: `ERes2NetV2 192d · ${eres2netProfiles}` })
              : null,
            remoteEnabled && legacyProfiles > 0 ? el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              disabled: Boolean(state.busy.vpMigrate),
              dataset: { vpMigrateH20: 'true' },
              text: state.busy.vpMigrate ? '迁移中…' : '迁移至 ERes2NetV2',
              onClick: () => void runBusy('vpMigrate', async () => {
                const r = await api('/voiceprints/migrate-engine', { method: 'POST', body: {} })
                await refreshVoiceprints({ render: true, reason: 'user' })
                toast(`已迁移 ${r?.migratedCount ?? 0} 个声纹档案至 ERes2NetV2`)
              }),
            }) : null,
            legacyPending > 0 ? el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              disabled: Boolean(state.busy.vpCleanup),
              dataset: { vpCleanupFragments: 'true' },
              text: state.busy.vpCleanup ? '清理中…' : `清理旧碎片 (${legacyPending})`,
              onClick: () => void runBusy('vpCleanup', async () => {
                const r = await api('/voiceprints/cleanup-fragments', { method: 'POST', body: { legacyEnginesOnly: true } })
                await refreshVoiceprints({ render: true, reason: 'user' })
                toast(`已清理 ${r?.dismissed ?? 0} 条历史碎片化待确认声纹`)
              }),
            }) : null,
            remoteEnabled ? el('button', {
              class: 'wb-btn is-ghost is-sm',
              type: 'button',
              disabled: Boolean(state.busy.vpBatchRefine),
              dataset: { vpBatchRefineHistory: 'true' },
              text: state.busy.vpBatchRefine ? '入队中…' : '历史精修重提声纹',
              onClick: () => void runBusy('vpBatchRefine', async () => {
                const r = await api('/audio/refine/batch', {
                  method: 'POST',
                  body: { sinceDays: 60, limit: 200, highValueOnly: true, cleanupLegacyFragments: true },
                })
                await loadState({ silent: true })
                await refreshVoiceprints({ render: true, reason: 'user' })
                const cleaned = Number(r?.cleanup?.dismissed ?? 0)
                toast(`已将 ${r?.queued ?? 0} 场高质量历史录音加入离线精修队列${cleaned > 0 ? `（并清空 ${cleaned} 条旧碎片）` : ''}`)
              }),
            }) : null,
          )
          : null

        const profilesSection = vpProfiles.length
          ? el('details', {
            class: 'wb-vp-profiles-details',
            open: Boolean(state.vpProfilesExpanded),
            dataset: { vpProfilesDetails: 'true' },
            onToggle: (e) => {
              state.vpProfilesExpanded = Boolean(e.target?.open)
            },
          },
            el('summary', { class: 'wb-vp-profiles-summary' },
              el('span', {
                text: `已建声纹档案 · ${vpActiveProfiles.length} 人${vpIgnoredProfiles.length ? ` · ${vpIgnoredProfiles.length} 已忽略` : ''}`,
              }),
              svgIcon(ICONS.chevronDown, 12),
            ),
            el('div', { class: 'wb-vp-profile-grid', dataset: { vpProfileGrid: 'true' } },
              ...vpProfiles.map((p) => {
                const engineLabel = String(p.embeddingEngine || '').includes('eres2net')
                  ? 'ERes2NetV2 192d'
                  : (p.embeddingEngine || 'local')
                const roleLabel = p.status === 'ignored'
                  ? '已忽略'
                  : (p.isOwner ? '本人' : (p.relationToOwner || '已识别'))
                return el('div', {
                  class: `wb-vp-profile-chip${p.status === 'ignored' ? ' is-ignored' : p.isOwner ? ' is-owner' : ''}`,
                  dataset: { voiceprintProfile: p.profileId },
                },
                  el('span', {
                    class: `wb-pill${p.status === 'ignored' ? ' is-excluded' : p.isOwner ? ' is-verified' : ' is-brand'}`,
                    text: roleLabel,
                  }),
                  el('span', {
                    class: 'wb-vp-profile-name',
                    text: p.isOwner ? `${p.displayName || '我'}（本人）` : (p.displayName || p.profileId),
                  }),
                  el('span', {
                    class: 'wb-vp-profile-meta wb-num',
                    attrs: { title: `${p.sampleCount || 1} 段样本 · ${engineLabel}` },
                    text: `${p.sampleCount || 1}段 · ${engineLabel}`,
                  }),
                  el('button', {
                    class: 'wb-vp-profile-del',
                    type: 'button',
                    disabled: Boolean(state.busy[`vpDel:${p.profileId}`]),
                    dataset: { vpDeleteProfile: p.profileId },
                    attrs: { 'aria-label': `移除 ${p.displayName || p.profileId}`, title: '移除声纹档案' },
                    text: '×',
                    onClick: () => void deleteVoiceprintItem(p.profileId, p.displayName),
                  }),
                )
              }),
            ),
          )
          : null

        const voiceprintCard = el('section', { class: 'wb-card wb-vp-center', dataset: { voiceprintCenter: 'true' } },
          el('div', { class: 'wb-section-head' },
            el('div', { class: 'wb-meta-row' },
              svgIcon(ICONS.user, 14),
              el('h3', { class: 'wb-section-title', text: '声纹与说话人确认' }),
              el('span', {
                class: `wb-pill${vpOwnerRegistered ? ' is-verified' : ''}`,
                text: vpOwnerRegistered ? '本人声纹已建立' : '待建立本人声纹',
              }),
              vpPending.length > 0
                ? el('span', { class: 'wb-pill is-waiting wb-num', text: `待确认 ${vpPending.length}` })
                : null,
            ),
            el('div', { class: 'wb-action-row' },
              hasMaintenanceTools
                ? el('button', {
                  class: `wb-btn is-ghost is-sm${state.vpToolsOpen ? ' is-active' : ''}`,
                  type: 'button',
                  dataset: { vpToolsToggle: 'true' },
                  attrs: { 'aria-expanded': String(state.vpToolsOpen) },
                  text: state.vpToolsOpen ? '维护工具 ▴' : '维护工具 ▾',
                  onClick: () => {
                    state.vpToolsOpen = !state.vpToolsOpen
                    syncSourcesPage({ reason: 'user', onlySlot: 'voiceprint' })
                  },
                })
                : null,
              el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                disabled: Boolean(vpState.loading),
                onClick: () => void refreshVoiceprints({ render: true, reason: 'user' }),
              }, svgIcon(ICONS.sync, 12), vpState.loading ? '刷新中…' : '刷新'),
            ),
          ),
          toolsTray,
          (audioConn?.refining || Number(audioConn?.refineQueue?.queued ?? 0) > 0)
            ? el('div', { class: 'wb-hint-row', dataset: { vpRefineQueueBanner: 'true' } },
              el('span', {
                class: 'wb-pill is-waiting',
                text: audioConn?.refining
                  ? `离线慢轨精修中：${audioConn.refining.title || audioConn.refining.taskUuid}`
                  : '离线慢轨精修排队中',
              }),
              el('span', {
                class: 'wb-hint wb-num',
                text: `队列待处理 ${Number(audioConn?.refineQueue?.queued ?? 0)} 场 · 完成后自动聚类更新`,
              }),
            )
            : null,
          vpState.error
            ? el('p', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: `加载声纹失败：${vpState.error}` })
            : null,
          vpPending.length
            ? el('div', { class: 'wb-vp-pending-list', dataset: { vpPendingList: 'true' } },
              ...visiblePending.map((item) => renderVoiceprintPendingCard(item, { compact: false })),
              vpPending.length > MAX_VP_VISIBLE
                ? el('div', { class: 'wb-vp-more-row' },
                  el('button', {
                    class: 'wb-btn is-ghost is-sm',
                    type: 'button',
                    dataset: { vpToggleAllPending: 'true' },
                    text: state.vpShowAllPending ? '收起至前 5 条' : `展开其余 ${hiddenPendingCount} 条`,
                    onClick: () => {
                      state.vpShowAllPending = !state.vpShowAllPending
                      syncSourcesPage({ reason: 'user', onlySlot: 'voiceprint' })
                    },
                  }),
                )
                : null,
            )
            : el('p', {
              class: 'wb-hint',
              text: vpState.loaded
                ? '暂无待确认声音。收音遇到新说话人时，会自动保留清晰片段在此供试听标注。'
                : '正在同步声纹队列…',
            }),
          profilesSection,
        )

        shell.slots.voiceprint.replaceChildren(voiceprintCard)
        shell.vpSig = nextVpSig
        vpCenterDirty = false
        if (vpFocusSnap) restoreFocusSnapshot(shell.slots.voiceprint, vpFocusSnap)
      }
    }

    // 录音与本地转写（后台刷新时若用户正在试听录音音频则暂缓替换）
    if (want('recordings')) {
      const hasMountedRec = (shell.slots.recordings.children?.length ?? 0) > 0
      if (reason === 'background' && hasMountedRec && isContainerAudioPlaying(shell.slots.recordings)) {
        recordingsDirty = true
      } else {
        const recSources = arr(snap?.sources).filter((s) => s.kind === 'recording')
        const recConn = snap?.connectionStatus?.capture?.recordings ?? {}
        const audioQueue = cov.queue?.byType?.audio_transcribe ?? { queued: 0, claimed: 0, done: 0, failed: 0 }
        const sourceBadgeLabel = (m) => {
          if (m.providerId === 'a1-ble') return m.ingestMode === 'realtime_stream' ? 'A1 实时' : 'A1 离线'
          if (m.providerId === 'mac-audio') {
            return (m.captureMode === 'system_only' || m.mediaSource === 'system_audio') ? 'Mac 系统音频' : 'Mac 兜底'
          }
          if (m.providerId === 'loopback-push') return '本机推流'
          if (m.providerId === 'dingtalk-dws') return '钉钉云端'
          return m.providerId || ''
        }
        const recordingCard = el('section', { class: 'wb-card' },
      el('div', { class: 'wb-section-head' },
        el('div', { class: 'wb-meta-row' },
          svgIcon(ICONS.mic, 14),
          el('h3', { class: 'wb-section-title', text: `录音与转写 · ${recSources.length}` }),
          recConn.transcribing
            ? el('span', { class: 'wb-pill is-waiting', text: `转写中：${recConn.transcribing.title || recConn.transcribing.taskUuid}` })
            : (audioQueue.queued ? el('span', { class: 'wb-pill', text: `排队 ${audioQueue.queued}` }) : null),
          recConn.refining
            ? el('span', { class: 'wb-pill is-brand', text: `精修中：${recConn.refining.title || recConn.refining.taskUuid}` })
            : ((cov.queue?.byType?.audio_refine?.queued ?? 0) > 0
              ? el('span', { class: 'wb-pill is-brand', text: `慢轨排队 ${cov.queue.byType.audio_refine.queued}` })
              : null),
        ),
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          disabled: Boolean(state.busy.syncRec),
          onClick: () => void runBusy('syncRec', async () => {
            const r = await api('/recordings/sync', { method: 'POST', body: {} })
            await loadState({ silent: true })
            toast(`归档 ${r?.archived ?? 0} 条 · 入队 ${r?.queuedForAsr ?? 0} 条`)
          }),
        }, svgIcon(ICONS.sync, 12), state.busy.syncRec ? '同步中…' : '同步录音'),
      ),
      recSources.length
        ? el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          ...recSources.slice(0, 20).map((s) => {
            const m = s.metadata ?? {}
            const asrState = m.asrStatus || (s.status === 'ready' ? 'completed' : 'pending')
            const taskUuid = m.taskUuid || s.id.replace(/^recording:/, '')
            const stateLabel = asrState === 'completed' ? '已转写'
              : asrState === 'streaming' ? '实时收音中'
              : asrState === 'running' ? '转写中'
              : asrState === 'queued' ? '排队中'
              : asrState === 'empty_speech' ? '无人声'
              : asrState === 'failed' ? '失败'
              : '待转写'
            const originTag = sourceBadgeLabel(m)
            const mergedCount = arr(m.provenance).length
            const segCount = Number(s.capturedSeq ?? 0)
            const isExpanded = state.expandedRecordingIds.has(s.id)
            const trEntry = state.recordingTranscripts.get(s.id)
            const trSegments = arr(trEntry?.data?.segments)

            return el('div', { class: 'wb-claim-item', dataset: { recordingId: s.id } },
              el('div', { class: 'wb-section-head' },
                el('div', { class: 'wb-meta-row' },
                  el('span', {
                    class: `wb-pill${asrState === 'completed' || asrState === 'streaming' ? ' is-verified' : asrState === 'running' ? ' is-waiting' : asrState === 'failed' ? ' is-contested' : ''}`,
                    text: stateLabel,
                  }),
                  originTag ? el('span', { class: 'wb-pill', text: originTag }) : null,
                  m.refineStatus === 'completed'
                    ? el('span', {
                      class: 'wb-pill is-brand',
                      text: `${m.refineRouteKind === 'compute_mesh' ? '算力网精修' : '慢轨精修'} v${s.version || 2}${m.refineTrackCount ? ` · ${m.refineTrackCount}轨` : ''}`,
                    })
                    : m.refineStatus === 'running' || m.refineStatus === 'queued'
                      ? el('span', { class: 'wb-pill is-waiting', text: m.refineStatus === 'running' ? '慢轨精修中' : '慢轨排队' })
                      : null,
                  mergedCount > 1 ? el('span', { class: 'wb-hint', text: `已去重融合 ${mergedCount} 源` }) : null,
                  el('button', {
                    class: 'wb-rec-title-btn',
                    type: 'button',
                    text: s.title || s.id,
                    attrs: { 'aria-expanded': String(isExpanded), title: isExpanded ? '收起逐字稿' : '点击展开逐字稿' },
                    onClick: () => toggleRecordingTranscript(s.id, { liveActive: Boolean(m.liveActive) }),
                  }),
                  segCount > 0 ? el('span', { class: 'wb-hint wb-num', text: `${segCount} 段` }) : null,
                  m.audio?.bytes ? el('span', { class: 'wb-hint wb-num', text: `${(m.audio.bytes / 1048576).toFixed(1)} MB` }) : null,
                  m.asrHotwordsCount ? el('span', { class: 'wb-hint wb-num', text: `热词 ${m.asrHotwordsCount}` }) : null,
                ),
                el('div', { class: 'wb-action-row' },
                  el('button', {
                    class: `wb-btn is-sm${isExpanded ? ' is-subtle' : ' is-ghost'}`,
                    type: 'button',
                    dataset: { toggleRecordingTranscript: s.id },
                    text: isExpanded ? '收起逐字稿' : '查看逐字稿',
                    onClick: () => toggleRecordingTranscript(s.id, { liveActive: Boolean(m.liveActive) }),
                  }),
                  m.audioPath && asrState !== 'streaming' && (audioConn?.asrWorker?.remote?.enabled || audioConn?.asrWorker?.computeMesh?.enabled) ? el('button', {
                    class: 'wb-btn is-ghost is-sm',
                    type: 'button',
                    dataset: { refineRecording: taskUuid },
                    text: m.refineStatus === 'completed' ? '再精修' : '离线精修',
                    onClick: () => void runBusy(`refine:${taskUuid}`, async () => {
                      await api(`/recordings/${encodeURIComponent(taskUuid)}/refine`, { method: 'POST', body: { force: m.refineStatus === 'completed' } })
                      await loadState({ silent: true })
                      toast('已加入离线慢轨精修队列')
                    }),
                  }) : null,
                  m.audioPath && asrState !== 'streaming' ? el('button', {
                    class: 'wb-btn is-ghost is-sm',
                    type: 'button',
                    text: asrState === 'completed' ? '重转写' : '转写',
                    onClick: () => void runBusy(`asr:${taskUuid}`, async () => {
                      await api(`/recordings/${encodeURIComponent(taskUuid)}/transcribe`, { method: 'POST', body: { force: asrState === 'completed' } })
                      await loadState({ silent: true })
                      toast('已加入转写队列')
                    }),
                  }) : null,
                ),
              ),
              m.asrError ? el('p', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: m.asrError }) : null,
              isExpanded ? el('div', { class: 'wb-rec-transcript-box', dataset: { recordingTranscriptBody: s.id } },
                trEntry?.loading && !trSegments.length
                  ? el('p', { class: 'wb-hint', text: '正在加载逐字稿…' })
                  : trEntry?.error && !trSegments.length
                    ? el('div', { class: 'wb-section-head' },
                      el('span', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: `加载失败：${trEntry.error}` }),
                      el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '重试', onClick: () => void loadRecordingTranscript(s.id) }),
                    )
                    : [
                      el('div', { class: 'wb-section-head' },
                        el('span', { class: 'wb-hint wb-num', text: trSegments.length ? `共 ${trEntry?.data?.total ?? trSegments.length} 段逐字稿` : '暂无转写文本' }),
                        el('div', { class: 'wb-action-row' },
                          trSegments.length ? el('button', {
                            class: 'wb-btn is-subtle is-sm',
                            type: 'button',
                            onClick: async () => {
                              const ok = await copyPlainText(formatTranscriptForCopy(trSegments))
                              toast(ok ? `已复制 ${trSegments.length} 段逐字稿` : '已准备逐字稿文本')
                            },
                          }, svgIcon(ICONS.copy, 12), '复制逐字稿') : null,
                          m.liveActive ? el('button', {
                            class: 'wb-btn is-ghost is-sm',
                            type: 'button',
                            text: '打开实时面板',
                            onClick: () => toggleLiveTranscriptDrawer(true),
                          }) : null,
                        ),
                      ),
                      m.audioPath ? el('audio', {
                        class: 'wb-rec-audio',
                        controls: true,
                        preload: 'none',
                        src: `${WORKBENCH_BASE}/sources/${encodeURIComponent(s.id)}/audio`,
                      }) : null,
                      trSegments.length
                        ? el('div', { class: 'wb-rec-transcript-list' },
                          ...trSegments.map((seg) => {
                            const clock = formatClock(segmentDisplayTime(seg), tz()) || '--:--:--'
                            const badge = speakerBadgeInfo(seg)
                            return el('div', { class: 'wb-transcript-row' },
                              el('div', { class: 'wb-transcript-meta' },
                                el('span', { class: 'wb-transcript-time wb-num', text: clock }),
                                el('span', { class: badge.cls, text: badge.text }),
                              ),
                              el('p', { class: 'wb-transcript-text', text: seg.text || '' }),
                            )
                          }),
                        )
                        : null,
                    ],
              ) : null,
            )
          }),
        )
        : el('div', { class: 'wb-section-head' },
          el('span', { class: 'wb-hint', text: '暂无录音' }),
          !cfg.recordingEnabled ? el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '在设置中开启', onClick: () => openSettingsModal('voice') }) : null,
        ),
        )
        shell.slots.recordings.replaceChildren(recordingCard)
        recordingsDirty = false
      }
    }

    if (want('episodes')) {
      const episodes = arr(snap?.episodes)
      const episodeFeed = el('section', { class: 'wb-card' },
        el('div', { class: 'wb-section-head' },
          el('h3', { class: 'wb-section-title', text: `近期整理记录 · ${episodes.length}` }),
          el('span', { class: 'wb-hint wb-num', text: `已整理 ${cov.digestedEpisodes ?? 0} · 略过 ${cov.skippedTrivialEpisodes ?? 0}` }),
        ),
        episodes.length
          ? episodes.map((ep) => el('div', { class: 'wb-claim-item' },
            el('div', { class: 'wb-section-head' },
              el('div', { class: 'wb-meta-row' },
                svgIcon(ep.episodeKind === 'meeting' || ep.episodeKind === 'voice_memo' ? ICONS.mic : ICONS.chat, 13),
                el('span', {
                  class: `wb-pill${ep.status === 'digested' ? ' is-verified' : ep.status === 'skipped_trivial' || ep.status === 'skipped_ambient' ? ' is-excluded' : ' is-waiting'}`,
                  text: ep.status === 'digested'
                    ? '已整理'
                    : ep.status === 'skipped_ambient'
                      ? '环境略过'
                      : ep.status === 'skipped_trivial'
                        ? '略过'
                        : ep.status,
                }),
                ep.episodeKind === 'voice_memo' ? el('span', { class: 'wb-pill is-verified', text: '语音备忘' }) : null,
                el('strong', { text: ep.title || ep.sourceId }),
              ),
              el('span', { class: 'wb-hint wb-num', text: formatDateTime(ep.endedAt || ep.createdAt, tz()) }),
            ),
            ep.summary ? el('p', { class: 'wb-hint', style: { color: 'var(--wb-ink-2)' }, text: ep.summary }) : null,
          ))
          : el('p', { class: 'wb-hint', text: '暂无整理记录' }),
      )
      shell.slots.episodes.replaceChildren(episodeFeed)
    }

    return shell.containerEl
  }

  // ── 主区域分发（同页刷新严格保留 scrollTop 与输入焦点，仅主动跨页导航归零） ──

  function renderMain({ resetScroll = false, reason = 'user' } = {}) {
    if (state.disposed) return
    if (state.loading && !state.snapshot) {
      mainEl.replaceChildren(el('div', { class: 'wb-container' }, el('div', { class: 'wb-empty', text: '连接中…' })))
      return
    }
    if (state.loadError && !state.snapshot) {
      mainEl.replaceChildren(el('div', { class: 'wb-container' },
        el('div', { class: 'wb-banner is-danger' },
          el('span', { text: state.loadError }),
          el('button', { class: 'wb-btn is-sm', type: 'button', text: '重试', onClick: () => void loadState() }),
        ),
      ))
      return
    }

    const pageKey = state.page === 'telemetry' ? 'sources' : state.page
    const samePage = Boolean(!resetScroll && lastRenderedPage && lastRenderedPage === pageKey)
    const savedMainScrollTop = samePage ? Number(mainEl.scrollTop || 0) : 0
    const savedMainScrollLeft = samePage ? Number(mainEl.scrollLeft || 0) : 0
    const savedInnerScrolls = samePage ? captureScrollPositions(mainEl) : []
    const savedFocus = samePage ? captureFocusSnapshot(mainEl) : null

    const isGraphMode = pageKey === 'memory'
    mainEl.className = isGraphMode ? 'wb-main is-graph-mode' : 'wb-main'
    if (isGraphMode && memoryGraphMountEl && mainEl.firstChild === memoryGraphMountEl) {
      lastRenderedPage = pageKey
      renderMemoryPage()
      return
    }

    if (pageKey === 'sources') {
      const containerEl = syncSourcesPage({ reason })
      if (mainEl.children?.[0] !== containerEl) {
        mainEl.replaceChildren(containerEl)
      }
      lastRenderedPage = pageKey
      if (samePage) {
        mainEl.scrollTop = savedMainScrollTop
        if (savedMainScrollLeft > 0) mainEl.scrollLeft = savedMainScrollLeft
        restoreScrollPositions(mainEl, savedInnerScrolls)
      } else if (resetScroll) {
        mainEl.scrollTop = 0
      }
      return
    }

    let nodes = []
    if (pageKey === 'today') nodes = renderTodayPage()
    else if (pageKey === 'attention') nodes = renderAttentionPage()
    else if (pageKey === 'tickets') nodes = renderTicketsPage()
    else if (pageKey === 'matters') nodes = renderMattersPage()
    else if (pageKey === 'matter') nodes = renderMatterDossier()
    else if (pageKey === 'memory') nodes = renderMemoryPage()

    if (isGraphMode) {
      mainEl.replaceChildren(...nodes)
    } else {
      mainEl.replaceChildren(el('div', { class: 'wb-container' }, ...nodes))
    }
    lastRenderedPage = pageKey

    if (samePage) {
      mainEl.scrollTop = savedMainScrollTop
      if (savedMainScrollLeft > 0) mainEl.scrollLeft = savedMainScrollLeft
      restoreScrollPositions(mainEl, savedInnerScrolls)
      if (savedFocus) restoreFocusSnapshot(mainEl, savedFocus)
      mainEl.scrollTop = savedMainScrollTop
    } else if (resetScroll) {
      mainEl.scrollTop = 0
    }
  }

  // ── 底部命令栏已升级为右侧常驻小助理协作栏（src/client.js），此处移除冗余底栏 ──

  // ── 弹窗系统（分页 Settings / Binding / Editor / Graph / Preview） ──

  function closeModal() {
    const wasSettings = state.modal?.kind === 'settings'
    const needsDeferred = Boolean(state.settingsDeferredRefresh)
    state.settingsDeferredRefresh = false
    renderSettingsDshSlotFn = null
    disposePickers()
    state.modal = null
    lastModalViewKey = ''
    overlayEl.hidden = true
    overlayEl.replaceChildren()
    if (wasSettings && needsDeferred && !state.disposed) {
      renderAll({ reason: 'background' })
    }
  }

  const SPEECH_MCP_ID_RE = /(?:^|[-_.:/])(ear|asr|speech|voice|audio|whisper|funasr|sensevoice|stt|transcrib)/i
  const SPEECH_MCP_NAME_RE = /语音|听觉|耳朵|转写|声纹|ear[-_]?asr|speech|whisper|funasr|asr/iu

  function isLikelySpeechMcpService(svc) {
    if (!svc) return false
    if (SPEECH_MCP_ID_RE.test(svc.id || '') || SPEECH_MCP_NAME_RE.test(svc.name || '')) return true
    return arr(svc.toolNames).some((n) => /^ear_|asr|transcrib|voiceprint|diariz/i.test(String(n || '')))
  }

  function summarizeDshMcpServices(cards, preferredIntegrationId = '') {
    const groups = new Map()
    const wantIntegrationId = textOf(preferredIntegrationId)
    for (const card of arr(cards)) {
      const id = textOf(card?.id || card?.serviceId)
      const supplyId = textOf(card?.supplyId)
      if (!id || !supplyId) continue
      const key = `${supplyId}::${id}`
      const prev = groups.get(key)
      const integrationId = textOf(card?.integrationId)
      const defaultEnabled = card?.defaultEnabled === true
      const online = card?.online !== false && card?.unavailable !== true
      const unavailable = card?.unavailable === true || !online
      const error = textOf(card?.error)
      const toolNames = Array.isArray(card?.tools)
        ? card.tools.map((t) => (typeof t === 'string' ? t : textOf(t?.name))).filter(Boolean)
        : []
      const toolCount = Number.isFinite(Number(card?.toolCount))
        ? Number(card.toolCount)
        : (Array.isArray(card?.tools) ? card.tools.length : undefined)
      if (!prev) {
        groups.set(key, {
          key,
          id,
          supplyId,
          name: textOf(card?.name) || id,
          supplierName: textOf(card?.supplierName),
          visibility: textOf(card?.visibility) || 'public',
          online,
          unavailable,
          error,
          integrationId,
          defaultEnabled,
          toolCount,
          toolNames,
        })
      } else {
        if (wantIntegrationId && integrationId === wantIntegrationId) {
          prev.integrationId = integrationId
          prev.defaultEnabled = defaultEnabled
        } else if (!prev.integrationId && integrationId) {
          prev.integrationId = integrationId
          prev.defaultEnabled = defaultEnabled
        } else if (defaultEnabled && (!wantIntegrationId || prev.integrationId !== wantIntegrationId)) {
          prev.defaultEnabled = true
          if (integrationId && !prev.integrationId) prev.integrationId = integrationId
        }
        if (online) {
          prev.online = true
          prev.unavailable = false
          prev.error = ''
        } else if (!prev.error && error) {
          prev.error = error
        }
        if (prev.toolCount == null && toolCount != null) prev.toolCount = toolCount
        if (toolNames.length && !prev.toolNames.length) prev.toolNames = toolNames
      }
    }
    return [...groups.values()]
  }

  function findMatchedDshService(services, preferredServiceId = 'h20-ear-asr', preferredSupplyId = '', preferredIntegrationId = '') {
    const list = arr(services)
    const wantIntegrationId = textOf(preferredIntegrationId)
    const wantId = textOf(preferredServiceId) || 'h20-ear-asr'
    const wantSupply = textOf(preferredSupplyId)
    const pickBest = (cands) => {
      if (!cands.length) return null
      return [...cands].sort((a, b) => {
        const aScore = (a.online ? 4 : 0) + (a.integrationId ? 2 : 0) + (wantIntegrationId && a.integrationId === wantIntegrationId ? 1 : 0)
        const bScore = (b.online ? 4 : 0) + (b.integrationId ? 2 : 0) + (wantIntegrationId && b.integrationId === wantIntegrationId ? 1 : 0)
        return bScore - aScore
      })[0] ?? null
    }
    if (wantIntegrationId) {
      const byInt = list.find((s) => s.integrationId === wantIntegrationId)
      if (byInt) {
        if (byInt.online) return byInt
        const onlineSameId = pickBest(list.filter((s) => s.id === wantId && s.online))
        if (onlineSameId) return onlineSameId
        return byInt
      }
    }
    if (wantSupply) {
      const exact = pickBest(list.filter((s) => s.id === wantId && s.supplyId === wantSupply))
      if (exact) {
        if (exact.online) return exact
        const onlineSameId = pickBest(list.filter((s) => s.id === wantId && s.online))
        if (onlineSameId) return onlineSameId
        return exact
      }
    }
    const byId = pickBest(list.filter((s) => s.id === wantId))
    if (byId) return byId
    return pickBest(list.filter((s) => isLikelySpeechMcpService(s)))
  }

  let renderSettingsMeshSlotFn = null
  function refreshSettingsMeshUi() {
    if (typeof renderSettingsMeshSlotFn === 'function') {
      renderSettingsMeshSlotFn()
    }
  }

  async function refreshMeshSpeechPool({ force = false, silent = false } = {}) {
    const d = state.settingsDraft
    if (!d) return null
    d.speechMeshPoolLoading = true
    if (!silent) d.speechMeshPoolError = ''
    refreshSettingsMeshUi()
    try {
      const res = await api(`/audio/speech/mesh/pool${force ? '?force=1' : ''}`)
      d.speechMeshPoolLoaded = true
      d.speechMeshPool = res ?? null
      d.speechMeshPoolError = res?.error ? String(res.error) : ''
      return res
    } catch (err) {
      d.speechMeshPoolLoaded = true
      d.speechMeshPoolError = err?.message ?? String(err)
      return null
    } finally {
      d.speechMeshPoolLoading = false
      refreshSettingsMeshUi()
    }
  }

  function parseDshMcpToolPayload(raw) {
    if (!raw || typeof raw !== 'object') return {}
    if (raw.structuredContent && typeof raw.structuredContent === 'object') return raw.structuredContent
    if (Array.isArray(raw.content)) {
      for (const blk of raw.content) {
        if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
          try { return JSON.parse(blk.text) } catch (err) { void err }
        }
      }
    }
    return raw
  }

  let renderSettingsDshSlotFn = null

  function normalizeSettingsTab(tab) {
    if (tab === 'model') return 'model'
    if (tab === 'voice' || tab === 'audio') return 'voice'
    return 'workspace'
  }

  function refreshSettingsDshUi() {
    if (state.modal?.kind !== 'settings') return
    if (state.settingsTab === 'voice' && typeof renderSettingsDshSlotFn === 'function') {
      renderSettingsDshSlotFn()
    }
  }

  function hasHostDshMcpChannel() {
    return Boolean(state.snapshot?.connectionStatus?.audio?.asrWorker?.remote?.dshHostMcp?.deepshareMcpAvailable)
  }

  function hasDshMcpChannel() {
    return Boolean(deepshareRpc || hasHostDshMcpChannel())
  }

  async function invokeDshMcp(action, payload = {}) {
    const runHostApi = async () => {
      if (action === 'mcp/list') {
        const q = payload?.force ? '?force=1' : ''
        return api(`/audio/dsh-mcp/services${q}`)
      }
      if (action === 'mcp/connect') {
        return api('/audio/dsh-mcp/connect', { method: 'POST', body: payload })
      }
      if (action === 'mcp/pair') {
        return api('/audio/dsh-mcp/pair', { method: 'POST', body: payload })
      }
      throw new Error(`后端直调通道暂不支持 ${action}`)
    }
    if (deepshareRpc) {
      try {
        return await deepshareRpc(action, payload)
      } catch (err) {
        if (hasHostDshMcpChannel() && ['mcp/list', 'mcp/connect', 'mcp/pair'].includes(action)) {
          return runHostApi()
        }
        throw err
      }
    }
    if (hasHostDshMcpChannel()) {
      return runHostApi()
    }
    throw new Error('当前宿主未检测到 DeepShare MCP 通道')
  }

  async function refreshDshMcpServices({ silent = false } = {}) {
    const d = state.settingsDraft
    if (!d || !hasDshMcpChannel()) return []
    d.remoteAsrDshLoading = true
    if (!silent) {
      d.remoteAsrDshError = ''
      d.remoteAsrDshNotice = ''
      d.remoteAsrProbeResult = null
    }
    refreshSettingsDshUi()
    try {
      const res = await invokeDshMcp('mcp/list', silent ? {} : { force: true })
      const services = summarizeDshMcpServices(res?.services, d.remoteAsrDstnIntegrationId)
      d.remoteAsrDshServices = services
      d.remoteAsrDshLoaded = true
      d.remoteAsrDshError = ''
      const matched = findMatchedDshService(services, d.remoteAsrDstnServiceId, d.remoteAsrDstnSupplyId, d.remoteAsrDstnIntegrationId)
      if (matched) {
        d.remoteAsrDstnServiceId = matched.id
        d.remoteAsrDstnSupplyId = matched.supplyId
        if (matched.integrationId) d.remoteAsrDstnIntegrationId = matched.integrationId
      }
      // 手动点击「刷新匹配」且远端供给刚恢复在线时，自动复测后端健康以立即消除顶部旧断连横幅
      const remoteRt = state.snapshot?.connectionStatus?.audio?.asrWorker?.remote
      if (!silent && matched?.integrationId && matched.online && remoteRt?.enabled && remoteRt?.lastHealthOk !== true) {
        await api('/audio/asr/health?force=1').catch(() => null)
        await loadState({ silent: true }).catch(() => {})
      }
      return services
    } catch (err) {
      d.remoteAsrDshLoaded = true
      d.remoteAsrDshError = err?.message ?? String(err)
      return []
    } finally {
      d.remoteAsrDshLoading = false
      refreshSettingsDshUi()
      refreshSettingsMeshUi()
    }
  }

  function openSettingsModal(initialTab = 'workspace') {
    const cur = settings()
    const audioCfg = cur.audioSources ?? {}
    const a1Cfg = audioCfg.a1Ble ?? {}
    const remoteAsrCfg = audioCfg.remoteAsr ?? {}
    const speechCfg = audioCfg.speech ?? {}
    const meshCfg = speechCfg.computeMesh ?? {}
    const meshReq = meshCfg.requirements ?? {}
    const remoteAsrRuntime = state.snapshot?.connectionStatus?.audio?.asrWorker?.remote ?? {}
    const meshRuntime = state.snapshot?.connectionStatus?.audio?.asrWorker?.computeMesh ?? {}
    const rawCfgTransport = textOf(remoteAsrCfg.transport)
    let initialTransport = ['dsh_host_mcp', 'mcp_http', 'direct_http', 'dstn_mcp'].includes(rawCfgTransport)
      ? rawCfgTransport
      : ''
    if (!initialTransport) {
      const resolvedRt = textOf(remoteAsrRuntime.effectiveTransport || remoteAsrRuntime.resolvedTransport)
      const hasLegacyTunnel = Boolean(
        remoteAsrCfg.mcpUrl
        || remoteAsrRuntime.hasToken
        || remoteAsrRuntime.hasDstnToken
        || (remoteAsrCfg.baseUrl && remoteAsrCfg.baseUrl !== 'http://127.0.0.1:18100'),
      )
      if (hasDshMcpChannel() && !hasLegacyTunnel) {
        initialTransport = 'dsh_host_mcp'
      } else if (['dsh_host_mcp', 'mcp_http', 'direct_http', 'dstn_mcp'].includes(resolvedRt)) {
        initialTransport = resolvedRt
      } else {
        initialTransport = hasDshMcpChannel() ? 'dsh_host_mcp' : 'direct_http'
      }
    }
    const mappedTab = normalizeSettingsTab(initialTab)
    state.settingsTab = mappedTab
    state.settingsAdvancedOpen = false
    state.settingsDeferredRefresh = false
    state.settingsDraft = {
      provider: textOf(cur.provider),
      model: textOf(cur.model),
      reasoningEffort: textOf(cur.reasoningEffort) || 'max',
      sessionEnabled: cur.sessionEnabled === true,
      workspacePaths: arr(cur.workspacePaths).join('\n'),
      recordingEnabled: cur.recordingEnabled === true,
      dwsProfile: textOf(cur.dwsProfile) || 'default',
      recordingTranscriptMode: cur.recordingTranscriptMode === 'cloud' ? 'cloud' : 'local_asr',
      localAsrModel: textOf(cur.localAsrModel) || 'mlx-community/Fun-ASR-Nano-2512',
      archiveAudio: cur.archiveAudio !== false,
      a1BleEnabled: a1Cfg.enabled !== false,
      a1AutoDiscover: a1Cfg.autoDiscoverDefaultConfig !== false,
      a1SyncOffline: a1Cfg.syncOfflineOnConnect !== false,
      a1DevicePaths: arr(a1Cfg.devices).map((d) => textOf(d?.configPath)).filter(Boolean).join('\n'),
      pushIngestEnabled: audioCfg.pushIngest?.enabled !== false,
      asrIdleUnloadSeconds: Number(audioCfg.asrIdleUnloadSeconds ?? 180),
      remoteAsrEnabled: remoteAsrCfg.enabled === true,
      remoteAsrDisplayName: textOf(remoteAsrCfg.displayName || speechCfg.remoteServiceLabel) || '',
      remoteAsrMode: textOf(remoteAsrCfg.mode) || 'auto',
      remoteAsrTransport: initialTransport,
      remoteAsrBaseUrl: textOf(remoteAsrCfg.baseUrl) || 'http://127.0.0.1:18100',
      remoteAsrMcpUrl: textOf(remoteAsrCfg.mcpUrl) || '',
      remoteAsrDstnPlatformUrl: textOf(remoteAsrCfg.dstnPlatformUrl),
      remoteAsrDstnIntegrationId: textOf(remoteAsrCfg.dstnIntegrationId) || '',
      remoteAsrDstnSupplyId: textOf(remoteAsrCfg.dstnSupplyId) || '',
      remoteAsrDstnServiceId: textOf(remoteAsrCfg.dstnServiceId) || 'h20-ear-asr',
      remoteAsrFastTimeoutMs: Number(remoteAsrCfg.fastTimeoutMs ?? 1500),
      remoteAsrSlowRefineEnabled: remoteAsrCfg.slowRefineEnabled !== false,
      speechMeshEnabled: meshCfg.enabled === true,
      speechMeshPreferBatch: meshCfg.preferForBatchRefine !== false,
      speechMeshPreferVoiceprint: meshCfg.preferForVoiceprintMigration === true,
      speechMeshRequireGpu: (meshReq.requireGpu ?? meshCfg.requireGpu) !== false,
      speechMeshMinGpuMemMb: Number(meshReq.minGpuMemoryMb ?? meshCfg.minGpuMemoryMb ?? 12000),
      speechMeshPreferredMachineId: textOf(meshReq.preferredMachineId ?? meshCfg.preferredMachineId),
      speechMeshWorkerMode: textOf(meshCfg.workerMode) || 'auto',
      speechMeshWorkerEndpointUrl: textOf(meshCfg.workerEndpointUrl),
      speechMeshWorkerEnvFile: textOf(meshCfg.workerEnvFile),
      speechMeshWorkerCommand: textOf(meshCfg.workerCommand),
      speechMeshHostSupported: Boolean(meshRuntime.hostSupported),
      speechMeshPoolLoading: false,
      speechMeshPoolLoaded: false,
      speechMeshPoolError: '',
      speechMeshPool: meshRuntime.pool ? { hostSupported: Boolean(meshRuntime.hostSupported), ...meshRuntime.pool } : null,
      remoteAsrTokenInput: '',
      remoteAsrHmacInput: '',
      remoteAsrDstnTokenInput: '',
      remoteAsrDstnEmailInput: textOf(remoteAsrRuntime.dstnEmail) || '',
      remoteAsrDstnCodeInput: '',
      remoteAsrDstnPairInput: '',
      remoteAsrDstnNotice: '',
      remoteAsrDshLoading: false,
      remoteAsrDshLoaded: false,
      remoteAsrDshError: '',
      remoteAsrDshServices: [],
      remoteAsrDshBusy: false,
      remoteAsrDshPairInput: '',
      remoteAsrDshNotice: '',
      remoteAsrHasToken: Boolean(remoteAsrRuntime.hasToken),
      remoteAsrTokenFingerprint: textOf(remoteAsrRuntime.tokenFingerprint),
      remoteAsrHasHmacSecret: Boolean(remoteAsrRuntime.hasHmacSecret),
      remoteAsrHasDstnToken: Boolean(remoteAsrRuntime.hasDstnToken),
      remoteAsrDstnTokenFingerprint: textOf(remoteAsrRuntime.dstnTokenFingerprint),
      remoteAsrProbeResult: null,
      remoteAsrProbing: false,
    }
    state.modal = { kind: 'settings', saving: false, error: '' }
    renderModal({ resetScroll: true })
    if (state.settingsDraft.remoteAsrEnabled && state.settingsDraft.remoteAsrTransport === 'dsh_host_mcp' && hasDshMcpChannel()) {
      void refreshDshMcpServices({ silent: true })
    }
    if (mappedTab === 'voice') {
      void refreshMeshSpeechPool({ silent: true })
    }
  }

  function openOpsModal() {
    const cur = settings()
    const dt = cur.dailyTodo ?? {}
    state.opsDraft = {
      dailyTokenBudget: Number(cur.dailyTokenBudget ?? 0),
      sessionIdleMinutes: Number(cur.sessionIdleMinutes ?? 15),
      localAsrGapSplitMinutes: Number(cur.localAsrGapSplitMinutes ?? 10),
      sessionInterval: Number(cur.syncPolicies?.sessions?.intervalMinutes ?? 30),
      recordingInterval: Number(cur.syncPolicies?.recordings?.intervalMinutes ?? 20),
      dailyTodoEnabled: dt.enabled !== false,
      dailyTodoInterval: Number(dt.intervalMinutes ?? 60),
      dailyTodoQuietStart: dt.quietHoursStart === null || dt.quietHoursStart === undefined ? '' : String(dt.quietHoursStart),
      dailyTodoQuietEnd: dt.quietHoursEnd === null || dt.quietHoursEnd === undefined ? '' : String(dt.quietHoursEnd),
      dailyTodoCarryOver: dt.carryOverManual !== false,
      dailyTodoTrackSessions: dt.trackActiveSessions !== false,
    }
    state.modal = { kind: 'ops', saving: false, error: '' }
    renderModal()
  }

  function openTodoTemplatesModal(tab = 'user') {
    state.modal = {
      kind: 'todo_templates',
      tab: tab === 'assistant' ? 'assistant' : 'user',
      generationMode: 'static',
      title: '',
      notes: '',
      planGoal: '',
      cycleDays: 30,
      itemsPerDay: 2,
      executionPrompt: '',
      scheduleTime: '09:00',
      schedulePreset: 'daily',
      notifyPolicy: 'only_on_new_findings',
      priority: tab === 'assistant' ? 2 : 1,
      historyTemplateId: null,
      historyRuns: [],
      historyLoading: false,
      saving: false,
      error: '',
    }
    renderModal()
  }

  function openBindingModal() {
    state.modal = { kind: 'binding', error: '' }
    state.sessionsLoading = true
    renderModal()
    void api('/sessions').then((list) => {
      if (state.disposed) return
      state.sessionsList = arr(list)
      state.sessionsLoading = false
      if (state.modal?.kind === 'binding') renderModal()
    }).catch((err) => {
      if (state.disposed) return
      state.sessionsLoading = false
      if (state.modal?.kind === 'binding') {
        state.modal.error = err.message
        renderModal()
      }
    })
  }

  function openEditorModal(mode, obj = {}) {
    state.modal = {
      kind: 'editor',
      mode,
      object: obj,
      draft: mode === 'stance'
        ? { statement: textOf(obj.statement) }
        : mode === 'matter'
          ? { title: textOf(obj.title), summary: textOf(obj.summary) }
          : materialDraft(obj),
      saving: false,
      error: '',
    }
    renderModal()
  }

  async function openGraphModal(matterId, title) {
    state.modal = { kind: 'graph', title, loading: true, data: null, error: '' }
    renderModal()
    try {
      const data = await api(`/focuses/${encodeURIComponent(matterId)}/graph`)
      if (state.disposed || state.modal?.kind !== 'graph') return
      state.modal.loading = false
      state.modal.data = data
      renderModal()
    } catch (err) {
      if (state.disposed || state.modal?.kind !== 'graph') return
      state.modal.loading = false
      state.modal.error = err.message
      renderModal()
    }
  }

  function openOnboardingModal({ fromSettings = false } = {}) {
    const cur = settings()
    state.onboardingDraft = {
      provider: textOf(cur.provider),
      model: textOf(cur.model),
      reasoningEffort: textOf(cur.reasoningEffort) || 'max',
      workspacePaths: arr(cur.workspacePaths).join('\n'),
      recordingEnabled: cur.recordingEnabled === true,
    }
    state.modal = { kind: 'onboarding', fromSettings, saving: false, error: '' }
    renderModal()
  }

  function dismissOnboarding() {
    const wasFromSettings = Boolean(state.modal?.fromSettings)
    closeModal()
    if (!wasFromSettings && settings().onboardingCompleted !== true) {
      void api('/settings', {
        method: 'PATCH',
        body: { onboardingCompleted: true },
      }).then(() => loadState({ silent: true })).catch((err) => { void err })
    }
  }

  function mountModelSlot(dialog, draft) {
    const slotContainer = dialog.querySelector('[data-model-slot="true"]')
    if (!mountModelSelector || !slotContainer) return
    pendingModalMounts.push(() => {
      try {
        const handle = mountModelSelector(slotContainer, {
          value: { provider: draft.provider, model: draft.model, reasoningEffort: draft.reasoningEffort },
          onChange: (next) => {
            draft.provider = textOf(next?.provider)
            draft.model = textOf(next?.model)
            if (next?.reasoningEffort) draft.reasoningEffort = textOf(next.reasoningEffort)
          },
        })
        if (handle) mountedPickers.push(handle)
      } catch (err) {
        slotContainer.append(el('p', { class: 'wb-hint', text: err.message }))
      }
    })
  }

  function renderOnboardingDialog() {
    const snap = state.snapshot
    const m = state.modal
    const draft = state.onboardingDraft
    const hasBinding = Boolean(snap?.binding?.sessionId)

    const completeOnboarding = async ({ createAssistantSession = false, useDefault = false } = {}) => {
      m.saving = true
      m.error = ''
      renderModal()
      try {
        const bizDirs = textOf(draft.workspacePaths).split('\n').map((s) => s.trim()).filter(Boolean)
        const patch = {
          onboardingCompleted: true,
        }
        if (!useDefault) {
          if (draft.provider.trim() && draft.model.trim()) {
            patch.provider = draft.provider.trim()
            patch.model = draft.model.trim()
            patch.reasoningEffort = draft.reasoningEffort || 'max'
          }
          patch.workspacePaths = bizDirs
          if (bizDirs.length) patch.sessionEnabled = true
          patch.recordingEnabled = Boolean(draft.recordingEnabled)
        }
        await api('/settings', { method: 'PATCH', body: patch })
        if (createAssistantSession && !hasBinding) {
          const created = await api('/sessions', {
            method: 'POST',
            body: { title: '小助理' },
          })
          if (created?.sessionId) {
            await api('/binding', {
              method: 'PUT',
              body: { sessionId: created.sessionId, expectedRevision: snap?.binding?.revision ?? 0 },
            })
          }
        }
        closeModal()
        await loadState({ silent: true })
        toast('已启用工作台')
      } catch (err) {
        if (state.modal?.kind === 'onboarding') {
          state.modal.saving = false
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const dialog = el('div', { class: 'wb-dialog is-wide', attrs: { role: 'dialog', 'aria-label': '初始配置' } },
      el('div', { class: 'wb-dialog-head' },
        el('div', { class: 'wb-meta-row' },
          svgIcon(ICONS.sparkle, 15),
          el('h2', { class: 'wb-dialog-title', text: '开始使用小助理' }),
        ),
        el('button', {
          class: 'wb-icon-btn is-sm',
          type: 'button',
          disabled: m.saving,
          attrs: { 'aria-label': '关闭' },
          onClick: () => dismissOnboarding(),
        }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' },
        el('div', { class: 'wb-setup-zones' },
          el('div', { class: 'wb-setup-zone' },
            el('div', { class: 'wb-setup-zone-head' },
              el('span', { class: 'wb-toggle-label' }, svgIcon(ICONS.sparkle, 14), '① 分析模型'),
              el('span', { class: 'wb-pill is-brand', text: '含思考强度' }),
            ),
            el('div', { class: 'wb-field' },
              el('div', { dataset: { modelSlot: 'true' } }),
            ),
            !mountModelSelector ? el('div', { class: 'wb-form-row-2' },
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: 'Provider' }),
                el('input', { class: 'wb-input', value: draft.provider, placeholder: 'deepseek-official', onInput: (e) => { draft.provider = e.target.value } }),
              ),
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: 'Model' }),
                el('input', { class: 'wb-input', value: draft.model, placeholder: 'deepseek-flash', onInput: (e) => { draft.model = e.target.value } }),
              ),
            ) : null,
            el('p', { class: 'wb-hint', text: '小助理专属空间由系统自动维护并永久隔离，不参与业务采集。' }),
          ),
          el('div', { class: 'wb-setup-divider', text: '→' }),
          el('div', { class: 'wb-setup-zone' },
            el('div', { class: 'wb-setup-zone-head' },
              el('span', { class: 'wb-toggle-label' }, svgIcon(ICONS.folder, 14), '② 接入数据源'),
              el('span', { class: 'wb-pill is-verified', text: '白名单制' }),
            ),
            renderMultiDirectoryField({
              textValue: draft.workspacePaths,
              placeholder: '选择业务项目',
              ariaLabel: '选择业务项目目录',
              onChangeText: (nextText) => { draft.workspacePaths = nextText },
            }),
            toggleRow('钉钉 A1 录音转写', Boolean(draft.recordingEnabled), (v) => { draft.recordingEnabled = v }, { icon: ICONS.mic }),
          ),
        ),
      ),
      el('div', { class: 'wb-dialog-foot' },
        m.error
          ? el('span', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: m.error })
          : el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            disabled: m.saving,
            text: m.fromSettings ? '返回设置' : '稍后配置',
            onClick: () => (m.fromSettings ? openSettingsModal('sources') : void completeOnboarding({ useDefault: true })),
          }),
        el('div', { class: 'wb-action-row' },
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            disabled: m.saving,
            text: m.saving ? '启动中…' : '完成并启用',
            onClick: () => void completeOnboarding({ createAssistantSession: !hasBinding }),
          }),
        ),
      ),
    )

    mountModelSlot(dialog, draft)
    return dialog
  }

  function openPreviewModal() {
    state.modal = { kind: 'preview' }
    renderModal()
  }

  function renderSettingsDialog() {
    const d = state.settingsDraft
    const tab = normalizeSettingsTab(state.settingsTab)
    state.settingsTab = tab
    renderSettingsDshSlotFn = null
    renderSettingsMeshSlotFn = null

    const tabBar = el('div', { class: 'wb-dialog-tabs', dataset: { settingsTabs: 'true' } },
      ...[
        ['workspace', '工作区'],
        ['voice', '语音与设备'],
        ['model', '分析模型'],
      ].map(([id, label]) => el('button', {
        type: 'button',
        class: 'wb-nav-tab',
        dataset: { settingsTab: id },
        attrs: { 'aria-current': tab === id ? 'page' : null },
        text: label,
        onClick: () => {
          if (state.settingsTab === id) return
          state.settingsTab = id
          renderModal({ resetScroll: true })
          if (id === 'voice' && d.remoteAsrEnabled && d.remoteAsrTransport === 'dsh_host_mcp' && hasDshMcpChannel() && !d.remoteAsrDshLoaded && !d.remoteAsrDshLoading) {
            void refreshDshMcpServices({ silent: true })
          }
          if (id === 'voice' && !d.speechMeshPoolLoaded && !d.speechMeshPoolLoading) {
            void refreshMeshSpeechPool({ silent: true })
          }
        },
      })),
    )

    let tabBody = []

    if (tab === 'workspace') {
      tabBody = [
        el('div', { class: 'wb-form-group', dataset: { settingsSection: 'workspace' } },
          el('div', { class: 'wb-settings-section-title', text: '工作区会话' }),
          toggleRow('采集工作区会话', d.sessionEnabled, (v) => { d.sessionEnabled = v }, { focusKey: 'set-session-enabled' }),
          el('div', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '业务工作区（白名单）' }),
            renderMultiDirectoryField({
              textValue: d.workspacePaths,
              placeholder: '添加业务项目',
              ariaLabel: '添加业务目录',
              rows: '3',
              onChangeText: (nextText) => { d.workspacePaths = nextText },
            }),
          ),
          el('p', { class: 'wb-hint', text: '仅自动整理白名单目录内的开发与讨论会话，其他目录不会采集。' }),
        ),
      ]
    } else if (tab === 'voice') {
      const isDshDstn = d.remoteAsrTransport === 'dsh_host_mcp'
      const isMcpHttp = d.remoteAsrTransport === 'mcp_http'
      const isDirectHttp = d.remoteAsrTransport === 'direct_http'
      const isStandaloneDstn = d.remoteAsrTransport === 'dstn_mcp'

      // 钉钉云端转写方式分段切换（就地切换 aria-pressed，无需全弹窗重绘）
      let localModeBtn = null
      let cloudModeBtn = null
      const syncTranscriptModeButtons = () => {
        if (localModeBtn) localModeBtn.setAttribute('aria-pressed', String(d.recordingTranscriptMode !== 'cloud'))
        if (cloudModeBtn) cloudModeBtn.setAttribute('aria-pressed', String(d.recordingTranscriptMode === 'cloud'))
      }
      localModeBtn = el('button', {
        type: 'button',
        text: '本地转写',
        attrs: { 'aria-pressed': String(d.recordingTranscriptMode !== 'cloud') },
        onClick: () => { d.recordingTranscriptMode = 'local_asr'; syncTranscriptModeButtons() },
      })
      cloudModeBtn = el('button', {
        type: 'button',
        text: '云端转写',
        attrs: { 'aria-pressed': String(d.recordingTranscriptMode === 'cloud') },
        onClick: () => { d.recordingTranscriptMode = 'cloud'; syncTranscriptModeButtons() },
      })

      const captureDevicesGroup = el('div', { class: 'wb-form-group', dataset: { settingsSection: 'capture-devices' } },
        el('div', { class: 'wb-settings-section-title', text: '① 采集设备' }),
        toggleRow('钉钉 A1 蓝牙收音', d.a1BleEnabled, (v) => { d.a1BleEnabled = v; renderModal() }, {
          icon: ICONS.mic,
          title: '实时收音与离线录音补同步',
          focusKey: 'set-a1-enabled',
        }),
        d.a1BleEnabled ? el('div', { class: 'wb-settings-subrows' },
          toggleRow('自动发现默认设备配置', d.a1AutoDiscover, (v) => { d.a1AutoDiscover = v }, {
            title: '自动读取 ~/.config/a1sync/device.json',
            focusKey: 'set-a1-autodiscover',
          }),
          toggleRow('蓝牙连上后自动同步离线录音', d.a1SyncOffline, (v) => { d.a1SyncOffline = v }, {
            focusKey: 'set-a1-sync-offline',
          }),
        ) : null,
        el('div', { class: 'wb-settings-divider' }),
        toggleRow('钉钉云端听记同步（DWS）', d.recordingEnabled, (v) => { d.recordingEnabled = v; renderModal() }, {
          icon: ICONS.mic,
          focusKey: 'set-dws-enabled',
        }),
        d.recordingEnabled ? el('div', { class: 'wb-settings-inline-row' },
          el('span', { class: 'wb-field-label', text: '转写方式' }),
          el('div', { class: 'wb-segmented' }, localModeBtn, cloudModeBtn),
        ) : null,
      )

      // ② 语音识别（H20 远端语音中枢 + 本地 MLX 兜底 + 统一折叠高级选项）
      const dshSlotEl = el('div', { class: 'wb-field', dataset: { remoteAsrDshSlot: 'true' } })
      // 远端语音连通性测试结果槽位（提前声明以便刷新匹配或切换服务时同步清理旧探测结果）
      const probeResultEl = el('span', {
        class: 'wb-hint',
        hidden: !d.remoteAsrProbeResult,
        dataset: { remoteAsrProbeResult: 'true' },
        text: d.remoteAsrProbeResult || '',
      })
      const syncProbeResultUi = () => {
        probeResultEl.textContent = d.remoteAsrProbeResult || ''
        probeResultEl.hidden = !d.remoteAsrProbeResult
      }

      const fillDshSlot = () => {
        if (!d.remoteAsrEnabled || d.remoteAsrTransport !== 'dsh_host_mcp') {
          dshSlotEl.replaceChildren()
          return
        }
        const matchedDshSvc = findMatchedDshService(
          d.remoteAsrDshServices,
          d.remoteAsrDstnServiceId,
          d.remoteAsrDstnSupplyId,
          d.remoteAsrDstnIntegrationId,
        )
        const slotFocus = captureFocusSnapshot(dshSlotEl)

        const connectAndEnableDshService = async (svc) => {
          if (!hasDshMcpChannel() || !svc) return
          d.remoteAsrDshBusy = true
          d.remoteAsrDshError = ''
          d.remoteAsrDshNotice = ''
          fillDshSlot()
          try {
            let integrationId = textOf(svc.integrationId)
            if (!integrationId) {
              const connected = await invokeDshMcp('mcp/connect', {
                supplyId: svc.supplyId,
                serviceId: svc.id,
                values: {},
              })
              integrationId = textOf(connected?.integrationId)
            }
            d.remoteAsrEnabled = true
            d.remoteAsrTransport = 'dsh_host_mcp'
            d.remoteAsrDstnIntegrationId = integrationId
            d.remoteAsrDstnSupplyId = svc.supplyId
            d.remoteAsrDstnServiceId = svc.id
            await api('/settings', {
              method: 'PATCH',
              body: {
                audioSources: {
                  remoteAsr: {
                    enabled: true,
                    mode: d.remoteAsrMode || 'auto',
                    transport: 'dsh_host_mcp',
                    dstnIntegrationId: integrationId,
                    dstnSupplyId: svc.supplyId,
                    dstnServiceId: svc.id,
                    fastTimeoutMs: Math.max(300, Number(d.remoteAsrFastTimeoutMs) || 1500),
                    slowRefineEnabled: d.remoteAsrSlowRefineEnabled,
                  },
                },
              },
            })
            await refreshDshMcpServices({ silent: true })
            await loadState({ silent: true }).catch(() => {})
            d.remoteAsrDshNotice = `已通过小助理后台专用通道接入：${svc.name || svc.id}（免重登、不污染日常聊天）`
          } catch (err) {
            d.remoteAsrDshError = err?.message ?? String(err)
          } finally {
            d.remoteAsrDshBusy = false
            fillDshSlot()
          }
        }

        const disableChatGlobalDefault = async (svc) => {
          if (!deepshareRpc || !svc?.integrationId) return
          d.remoteAsrDshBusy = true
          d.remoteAsrDshError = ''
          d.remoteAsrDshNotice = ''
          fillDshSlot()
          try {
            await deepshareRpc('mcp/default', {
              supplyId: svc.supplyId,
              integrationId: svc.integrationId,
              enabled: false,
            })
            await refreshDshMcpServices({ silent: true })
            d.remoteAsrDshNotice = `已关闭聊天全局开关；小助理将继续通过后台专用通道使用 ${svc.name || svc.id}`
          } catch (err) {
            d.remoteAsrDshError = err?.message ?? String(err)
          } finally {
            d.remoteAsrDshBusy = false
            fillDshSlot()
          }
        }

        const pairAndEnableDshService = async () => {
          const code = textOf(d.remoteAsrDshPairInput)
          if (!hasDshMcpChannel()) return
          if (!code) {
            d.remoteAsrDshError = '请先粘贴远端语音私有配对码'
            fillDshSlot()
            return
          }
          d.remoteAsrDshBusy = true
          d.remoteAsrDshError = ''
          d.remoteAsrDshNotice = ''
          fillDshSlot()
          try {
            const paired = await invokeDshMcp('mcp/pair', { code })
            d.remoteAsrDshPairInput = ''
            const services = await refreshDshMcpServices({ silent: true })
            const wantId = textOf(paired?.serviceId || paired?.id || d.remoteAsrDstnServiceId) || 'h20-ear-asr'
            const wantSupply = textOf(paired?.supplyId || d.remoteAsrDstnSupplyId)
            const target = findMatchedDshService(services, wantId, wantSupply)
            if (target) {
              await connectAndEnableDshService(target)
            } else if (wantSupply) {
              await connectAndEnableDshService({ id: wantId, supplyId: wantSupply, name: wantId })
            } else {
              d.remoteAsrDshNotice = '配对码已兑换，点击「刷新匹配」查看可用服务'
            }
          } catch (err) {
            d.remoteAsrDshError = err?.message ?? String(err)
          } finally {
            d.remoteAsrDshBusy = false
            fillDshSlot()
          }
        }

        const canUseDshChannel = hasDshMcpChannel()
        const savedServiceId = textOf(d.remoteAsrDstnServiceId) || 'remote-speech'
        const speechDshServices = d.remoteAsrDshServices.filter((s) =>
          isLikelySpeechMcpService(s)
          || (matchedDshSvc && s.key === matchedDshSvc.key),
        )
        const matchedOffline = Boolean(matchedDshSvc && !matchedDshSvc.online)
        const matchedStatusText = matchedDshSvc
          ? (matchedDshSvc.integrationId
            ? (matchedDshSvc.online
              ? `已通过小助理后台专用通道接入：${matchedDshSvc.name}（在线${matchedDshSvc.toolCount ? ` · ${matchedDshSvc.toolCount} 项能力` : ''}）`
              : `已配对但供给方当前离线：${matchedDshSvc.name}（无需重新配对；请先在远端启动语音服务与 DeepShare 桥后点击「刷新匹配」）`)
            : (matchedDshSvc.online
              ? `已发现远端语音服务：${matchedDshSvc.name}（复用 DSH 宿主账号，免重登免密钥）`
              : `已发现远端语音服务（当前离线）：${matchedDshSvc.name}（请先在远端启动后再接入）`))
          : ''
        const panelNode = el('div', { class: 'wb-field', dataset: { remoteAsrDshPanel: 'true' } },
          !canUseDshChannel
            ? el('p', { class: 'wb-hint', text: '未检测到 DSH DeepShare 通道，可在下方「高级选项」切换其他连接方式。' })
            : el('div', { class: 'wb-field' },
              d.remoteAsrDshLoading
                ? el('p', { class: 'wb-hint', text: '正在复用 DSH 宿主账号自动匹配远端语音服务…' })
                : matchedDshSvc
                  ? el('div', { class: 'wb-field' },
                    el('div', { class: 'wb-hint-row' },
                      el('span', {
                        class: 'wb-hint',
                        ...(matchedOffline ? { style: { color: 'var(--wb-warn, #f59e0b)' }, dataset: { remoteAsrDshOffline: 'true' } } : {}),
                        text: matchedStatusText,
                      }),
                      el('div', { class: 'wb-action-row' },
                        !matchedDshSvc.integrationId
                          ? el('button', {
                            class: 'wb-btn is-primary is-sm',
                            type: 'button',
                            disabled: Boolean(d.remoteAsrDshBusy),
                            dataset: { remoteAsrDshConnectBtn: 'true' },
                            text: d.remoteAsrDshBusy ? '接入中…' : '一键接入',
                            onClick: () => void connectAndEnableDshService(matchedDshSvc),
                          })
                          : null,
                        el('button', {
                          class: 'wb-btn is-subtle is-sm',
                          type: 'button',
                          disabled: Boolean(d.remoteAsrDshLoading || d.remoteAsrDshBusy),
                          text: '刷新匹配',
                          onClick: () => void refreshDshMcpServices(),
                        }),
                      ),
                    ),
                    matchedDshSvc.integrationId && matchedDshSvc.defaultEnabled && deepshareRpc
                      ? el('div', { class: 'wb-hint-row', dataset: { remoteAsrDshChatDefaultWarn: 'true' } },
                        el('span', {
                          class: 'wb-hint',
                          text: '提示：已在小助理后台专用通道接入，可在 DSTN 聊天配置中关闭全局开关以免污染日常聊天。',
                        }),
                        el('button', {
                          class: 'wb-btn is-subtle is-sm',
                          type: 'button',
                          disabled: Boolean(d.remoteAsrDshBusy),
                          dataset: { remoteAsrDshDisableChatDefaultBtn: 'true' },
                          text: d.remoteAsrDshBusy ? '处理中…' : '关闭聊天全局开关',
                          onClick: () => void disableChatGlobalDefault(matchedDshSvc),
                        }),
                      )
                      : null,
                  )
                  : el('div', { class: 'wb-field' },
                    el('span', {
                      class: 'wb-field-label',
                      text: `已复用 DSH 宿主账号 · 当前账号尚未配对私有服务「${savedServiceId}」`,
                    }),
                    el('p', {
                      class: 'wb-hint',
                      text: d.remoteAsrDshLoaded
                        ? '该服务为私有 MCP，需在当前客户端粘贴私有配对码（mcp_pair_...）完成首次配对并自动接入。'
                        : '正在检测宿主 DeepShare 目录；也可直接粘贴私有配对码（mcp_pair_...）配对并接入。',
                    }),
                    el('div', { class: 'wb-action-row' },
                      el('input', {
                        class: 'wb-input',
                        value: d.remoteAsrDshPairInput,
                        dataset: { remoteAsrDshPairInput: 'true', focusKey: 'set-dsh-pair-input' },
                        placeholder: '粘贴私有配对码（mcp_pair_...）',
                        onInput: (e) => { d.remoteAsrDshPairInput = e.target.value },
                      }),
                      el('button', {
                        class: 'wb-btn is-primary is-sm',
                        type: 'button',
                        disabled: Boolean(d.remoteAsrDshBusy),
                        dataset: { remoteAsrDshPairBtn: 'true' },
                        text: d.remoteAsrDshBusy ? '匹配中…' : '匹配并接入',
                        onClick: () => void pairAndEnableDshService(),
                      }),
                      el('button', {
                        class: 'wb-btn is-subtle is-sm',
                        type: 'button',
                        disabled: Boolean(d.remoteAsrDshLoading || d.remoteAsrDshBusy),
                        text: '刷新匹配',
                        onClick: () => void refreshDshMcpServices(),
                      }),
                    ),
                  ),
              speechDshServices.length > 1
                ? el('label', { class: 'wb-field' },
                  el('span', { class: 'wb-field-label', text: '切换已发现的语音服务' }),
                  el('select', {
                    class: 'wb-select',
                    dataset: { focusKey: 'set-dsh-service-select' },
                    onChange: (e) => {
                      const picked = speechDshServices.find((s) => s.key === e.target.value)
                      if (picked) {
                        d.remoteAsrDstnServiceId = picked.id
                        d.remoteAsrDstnSupplyId = picked.supplyId
                        d.remoteAsrDstnIntegrationId = picked.integrationId || ''
                        d.remoteAsrProbeResult = null
                        const curRemote = settings()?.audioSources?.remoteAsr ?? {}
                        const changedFromSaved = (
                          textOf(curRemote.dstnServiceId) !== textOf(picked.id)
                          || textOf(curRemote.dstnSupplyId) !== textOf(picked.supplyId)
                          || textOf(curRemote.dstnIntegrationId) !== textOf(picked.integrationId)
                        )
                        d.remoteAsrDshNotice = changedFromSaved ? '已切换候选语音服务，点击下方「保存」后生效' : ''
                        syncProbeResultUi()
                        fillDshSlot()
                      }
                    },
                  },
                    ...speechDshServices.map((s) => el('option', {
                      value: s.key,
                      selected: matchedDshSvc?.key === s.key,
                      text: `${s.name}（${s.id} · ${s.online ? '在线' : '离线'}）`,
                    })),
                  ),
                )
                : null,
              d.remoteAsrDshError ? el('p', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: `匹配提示：${d.remoteAsrDshError}` }) : null,
              d.remoteAsrDshNotice ? el('p', { class: 'wb-hint', text: d.remoteAsrDshNotice }) : null,
            ),
        )

        dshSlotEl.replaceChildren(panelNode)
        if (slotFocus) restoreFocusSnapshot(dshSlotEl, slotFocus)
        syncProbeResultUi()
        syncSettingsRemoteAsrAlert()
      }

      const remoteAsrAlertSlotEl = el('div', { dataset: { remoteAsrSettingsAlertSlot: 'true' } })
      const syncSettingsRemoteAsrAlert = () => {
        const banner = renderRemoteAsrAlertBanner(state.snapshot, { surface: 'settings' })
        remoteAsrAlertSlotEl.hidden = !banner
        remoteAsrAlertSlotEl.replaceChildren(...(banner ? [banner] : []))
      }

      fillDshSlot()
      renderSettingsDshSlotFn = fillDshSlot

      // 远端语音连通性测试（就地更新状态文案，不触发表单重绘与滚动回弹）
      let probeBtnEl = null
      probeBtnEl = el('button', {
        class: 'wb-btn is-subtle is-sm',
        type: 'button',
        disabled: Boolean(d.remoteAsrProbing),
        dataset: { remoteAsrProbeBtn: 'true', focusKey: 'set-remote-probe-btn' },
        text: d.remoteAsrProbing ? '探测中…' : '测试远端连接',
        onClick: async () => {
          d.remoteAsrProbing = true
          d.remoteAsrProbeResult = null
          probeBtnEl.disabled = true
          probeBtnEl.textContent = '探测中…'
          syncProbeResultUi()
          try {
            const matchedDshSvc = isDshDstn
              ? findMatchedDshService(d.remoteAsrDshServices, d.remoteAsrDstnServiceId, d.remoteAsrDstnSupplyId, d.remoteAsrDstnIntegrationId)
              : null
            const savedRemote = settings()?.audioSources?.remoteAsr ?? {}
            const draftDiffersFromSaved = Boolean(
              isDshDstn
              && matchedDshSvc
              && (
                (textOf(savedRemote.dstnSupplyId) && textOf(savedRemote.dstnSupplyId) !== textOf(matchedDshSvc.supplyId))
                || (textOf(savedRemote.dstnServiceId) && textOf(savedRemote.dstnServiceId) !== textOf(matchedDshSvc.id))
                || (textOf(savedRemote.dstnIntegrationId) && textOf(savedRemote.dstnIntegrationId) !== textOf(matchedDshSvc.integrationId))
              ),
            )
            const res = draftDiffersFromSaved ? {} : await api('/audio/asr/health?force=1')
            const rh = res?.remoteHealth ?? {}
            const isSupplierOfflineErr = (msg) => /没有在线连接|供给方.*离线|supplier.*offline|not\s+online/iu.test(String(msg || ''))
            if (rh.ok) {
              const channelNote = rh.dshChannel === 'deepshare_mcp' ? ' · 后台专用通道' : ''
              d.remoteAsrProbeResult = `已连通（显存 ${rh.gpuMemUsedGb ?? '?'}/${rh.gpuMemTotalGb ?? '?'} GB · 快轨=${rh.fastReady ? 'OK' : 'NO'} · 慢轨=${rh.slowReady ? 'OK' : 'NO'} · 纠错=${rh.refineReady ? 'OK' : 'NO'} · ${rh.latencyMs ?? '?'}ms${channelNote}）`
              if (isDshDstn && hasDshMcpChannel() && (!matchedDshSvc || !matchedDshSvc.online)) {
                void refreshDshMcpServices({ silent: true })
              }
            } else if (isDshDstn && !draftDiffersFromSaved && isSupplierOfflineErr(rh.error)) {
              d.remoteAsrProbeResult = '未连通：远端供给方当前离线（请先在服务端启动语音服务与 DeepShare 桥后再试）'
              if (hasDshMcpChannel() && matchedDshSvc?.online) {
                void refreshDshMcpServices({ silent: true })
              }
            } else if (isDshDstn && deepshareRpc && matchedDshSvc) {
              const raw = await deepshareRpc('mcp/call', {
                supplyId: matchedDshSvc.supplyId,
                serviceId: matchedDshSvc.id,
                ...(matchedDshSvc.integrationId ? { integrationId: matchedDshSvc.integrationId } : {}),
                name: 'ear_health',
                arguments: {},
              })
              const h = parseDshMcpToolPayload(raw)
              if (h?.ok) {
                const tail = !matchedDshSvc.integrationId
                  ? ' · 请先点击上方「一键接入」建立小助理后台专用通道'
                  : (draftDiffersFromSaved || rh.transport !== 'dsh_host_mcp'
                    ? ' · 请点击下方「保存」以启用所选后台专用通道'
                    : ` · 后端直调未就绪（${rh.error || rh.reason || '请升级 DeepShare 插件'}）`)
                d.remoteAsrProbeResult = `远端服务在线（显存 ${h.gpuMemUsedGb ?? '?'}/${h.gpuMemTotalGb ?? '?'} GB · 快轨=${h.fastReady ? 'OK' : 'NO'} · 慢轨=${h.slowReady ? 'OK' : 'NO'} · 纠错=${h.refineReady ? 'OK' : 'NO'}）${tail}`
              } else {
                d.remoteAsrProbeResult = `未连通（${rh.error || rh.reason || 'unreachable'}）`
              }
            } else {
              d.remoteAsrProbeResult = `未连通（${rh.error || rh.reason || 'unreachable'}）`
            }
          } catch (err) {
            const msg = String(err?.message ?? err)
            d.remoteAsrProbeResult = /没有在线连接|供给方.*离线|supplier.*offline|not\s+online/iu.test(msg)
              ? '未连通：远端供给方当前离线（请先在服务端启动语音服务与 DeepShare 桥后再试）'
              : `探测失败：${msg}`
          } finally {
            d.remoteAsrProbing = false
            probeBtnEl.disabled = false
            probeBtnEl.textContent = '测试远端连接'
            syncProbeResultUi()
            void loadState({ silent: true }).then(() => syncSettingsRemoteAsrAlert()).catch(() => {})
          }
        },
      })

      // 统一低频参数折叠区（多卡路径、DWS Profile、超时、空闲卸载、回环导入、本地音频归档、旧版 HTTP/直连隧道切换等）
      const advancedDisclosure = el('details', {
        class: 'wb-disclosure wb-settings-advanced',
        open: Boolean(state.settingsAdvancedOpen),
        dataset: { settingsAdvanced: 'true' },
        onToggle: (e) => {
          state.settingsAdvancedOpen = Boolean(e.target?.open)
        },
      },
        el('summary', { class: 'wb-settings-advanced-summary' },
          el('span', { text: '高级选项' }),
          svgIcon(ICONS.chevronRight, 13),
        ),
        el('div', { class: 'wb-disclosure-body' },
          toggleRow('允许本机回环推流与音频导入', d.pushIngestEnabled, (v) => { d.pushIngestEnabled = v }, { focusKey: 'set-push-ingest' }),
          toggleRow('保留本地音频', d.archiveAudio, (v) => { d.archiveAudio = v }, { focusKey: 'set-archive-audio' }),
          el('div', { class: 'wb-form-row-2' },
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: 'DWS Profile' }),
              el('input', {
                class: 'wb-input',
                value: d.dwsProfile,
                dataset: { focusKey: 'set-dws-profile' },
                onInput: (e) => { d.dwsProfile = e.target.value },
              }),
            ),
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: '本地模型空闲卸载（秒）' }),
              el('input', {
                class: 'wb-input',
                type: 'number',
                min: '30',
                max: '3600',
                value: String(d.asrIdleUnloadSeconds),
                dataset: { focusKey: 'set-idle-unload' },
                onInput: (e) => { d.asrIdleUnloadSeconds = Math.max(30, Number(e.target.value) || 180) },
              }),
            ),
          ),
          d.a1BleEnabled ? el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '多卡 A1 附加配置路径（每行一个，仅路径）' }),
            el('textarea', {
              class: 'wb-textarea',
              rows: '2',
              placeholder: '~/.config/a1sync/device-2.json',
              value: d.a1DevicePaths,
              dataset: { focusKey: 'set-a1-paths' },
              onInput: (e) => { d.a1DevicePaths = e.target.value },
            }),
          ) : null,
          d.remoteAsrEnabled ? el('div', { class: 'wb-settings-divider' }) : null,
          d.remoteAsrEnabled ? el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '远端服务显示名称（可选，如「我的 GPU 语音服务」）' }),
            el('input', {
              class: 'wb-input',
              value: d.remoteAsrDisplayName,
              placeholder: '远端语音服务',
              dataset: { focusKey: 'set-remote-display-name' },
              onInput: (e) => { d.remoteAsrDisplayName = e.target.value },
            }),
          ) : null,
          d.remoteAsrEnabled ? el('div', { class: 'wb-form-row-2' },
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: '远端连接方式' }),
              el('select', {
                class: 'wb-select',
                dataset: { remoteAsrTransportSelect: 'true', focusKey: 'set-remote-transport' },
                onChange: (e) => {
                  d.remoteAsrTransport = e.target.value
                  d.remoteAsrProbeResult = null
                  state.settingsAdvancedOpen = true
                  renderModal()
                  if (d.remoteAsrTransport === 'dsh_host_mcp' && hasDshMcpChannel() && !d.remoteAsrDshLoaded && !d.remoteAsrDshLoading) {
                    void refreshDshMcpServices({ silent: true })
                  }
                },
              },
                el('option', { value: 'dsh_host_mcp', selected: isDshDstn, text: 'DSTN 共享网络（复用 DSH 宿主账号 · 推荐）' }),
                el('option', { value: 'mcp_http', selected: isMcpHttp, text: '标准 MCP HTTP（POST /mcp）' }),
                el('option', { value: 'direct_http', selected: isDirectHttp, text: '直连隧道（HTTP + WS）' }),
                isStandaloneDstn ? el('option', { value: 'dstn_mcp', selected: true, text: '独立 DSTN 消费端（无宿主模式）' }) : null,
              ),
            ),
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: '快轨熔断超时（ms）' }),
              el('input', {
                class: 'wb-input',
                type: 'number',
                min: '300',
                max: '10000',
                value: String(d.remoteAsrFastTimeoutMs),
                dataset: { focusKey: 'set-fast-timeout' },
                onInput: (e) => { d.remoteAsrFastTimeoutMs = Math.max(300, Number(e.target.value) || 1500) },
              }),
            ),
          ) : null,
          d.remoteAsrEnabled && (isDshDstn || isStandaloneDstn) ? el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '目标 MCP 服务 ID' }),
            el('input', {
              class: 'wb-input',
              value: d.remoteAsrDstnServiceId,
              placeholder: '例如 ear-asr',
              dataset: { focusKey: 'set-dstn-service-id' },
              onInput: (e) => {
                const nextId = e.target.value
                if (nextId.trim() !== textOf(d.remoteAsrDstnServiceId)) {
                  d.remoteAsrDstnIntegrationId = ''
                }
                d.remoteAsrDstnServiceId = nextId
              },
            }),
          ) : null,
          // 模式 B：标准 MCP Streamable HTTP（仅在手动切换时展示）
          d.remoteAsrEnabled && isMcpHttp ? el('div', { class: 'wb-form-row-2', dataset: { remoteAsrMcpHttpPanel: 'true' } },
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: 'MCP HTTP 端点地址' }),
              el('input', {
                class: 'wb-input',
                value: d.remoteAsrMcpUrl || d.remoteAsrBaseUrl,
                placeholder: 'http://127.0.0.1:18110/mcp',
                dataset: { focusKey: 'set-mcp-url' },
                onInput: (e) => { d.remoteAsrMcpUrl = e.target.value },
              }),
            ),
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: `Bearer Token（可选${d.remoteAsrHasToken ? ` · 已配置 ${d.remoteAsrTokenFingerprint}` : ''}）` }),
              el('input', {
                class: 'wb-input',
                type: 'password',
                value: d.remoteAsrTokenInput,
                placeholder: d.remoteAsrHasToken ? '留空保持已存密钥' : '可选 EAR_API_TOKEN',
                dataset: { focusKey: 'set-mcp-token' },
                onInput: (e) => { d.remoteAsrTokenInput = e.target.value },
              }),
            ),
          ) : null,
          // 模式 C：直连隧道（仅在手动切换时展示）
          d.remoteAsrEnabled && isDirectHttp ? el('div', { class: 'wb-field', dataset: { remoteAsrDirectPanel: 'true' } },
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: '远端语音隧道网关地址' }),
              el('input', {
                class: 'wb-input',
                value: d.remoteAsrBaseUrl,
                placeholder: 'http://127.0.0.1:18100',
                dataset: { focusKey: 'set-direct-url' },
                onInput: (e) => { d.remoteAsrBaseUrl = e.target.value },
              }),
            ),
            el('div', { class: 'wb-form-row-2' },
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: `Bearer Token（0600 隔离存储${d.remoteAsrHasToken ? ` · 已配置 ${d.remoteAsrTokenFingerprint}` : ''}）` }),
                el('input', {
                  class: 'wb-input',
                  type: 'password',
                  value: d.remoteAsrTokenInput,
                  placeholder: d.remoteAsrHasToken ? '留空保持已存密钥' : '粘贴 EAR_API_TOKEN',
                  dataset: { focusKey: 'set-direct-token' },
                  onInput: (e) => { d.remoteAsrTokenInput = e.target.value },
                }),
              ),
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: `HMAC Secret（可选验签${d.remoteAsrHasHmacSecret ? ' · 已配置' : ''}）` }),
                el('input', {
                  class: 'wb-input',
                  type: 'password',
                  value: d.remoteAsrHmacInput,
                  placeholder: d.remoteAsrHasHmacSecret ? '留空保持已存密钥' : '可选 EAR_HMAC_SECRET',
                  dataset: { focusKey: 'set-direct-hmac' },
                  onInput: (e) => { d.remoteAsrHmacInput = e.target.value },
                }),
              ),
            ),
          ) : null,
          // 模式 D：历史独立无宿主 DSTN
          d.remoteAsrEnabled && isStandaloneDstn ? el('div', { class: 'wb-field', dataset: { remoteAsrStandaloneDstnPanel: 'true' } },
            hasDshMcpChannel() ? el('div', { class: 'wb-hint-row' },
              el('span', { class: 'wb-hint', text: '检测到运行在 DSH 宿主中，推荐切回复用已登录账号，免重登。' }),
              el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                text: '切回复用 DSH 宿主账号',
                onClick: () => {
                  d.remoteAsrTransport = 'dsh_host_mcp'
                  renderModal()
                  void refreshDshMcpServices({ silent: true })
                },
              }),
            ) : null,
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: 'DSTN 平台地址（wss://.../v2/ws）' }),
              el('input', {
                class: 'wb-input',
                value: d.remoteAsrDstnPlatformUrl,
                placeholder: 'wss://dstn.example.com/deepshare/v2/ws',
                onInput: (e) => { d.remoteAsrDstnPlatformUrl = e.target.value },
              }),
            ),
            el('div', { class: 'wb-form-row-2' },
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: 'DSTN 邮箱验证码登录（无宿主模式）' }),
                el('div', { class: 'wb-action-row' },
                  el('input', {
                    class: 'wb-input',
                    value: d.remoteAsrDstnEmailInput,
                    placeholder: 'you@example.com',
                    onInput: (e) => { d.remoteAsrDstnEmailInput = e.target.value },
                  }),
                  el('button', {
                    class: 'wb-btn is-subtle is-sm',
                    type: 'button',
                    text: '发验证码',
                    onClick: async () => {
                      try {
                        await api('/audio/dstn/send-code', { method: 'POST', body: { email: d.remoteAsrDstnEmailInput.trim() } })
                        d.remoteAsrDstnNotice = '验证码已发送到邮箱'
                      } catch (err) {
                        d.remoteAsrDstnNotice = `发送失败：${err?.message ?? err}`
                      }
                      renderModal()
                    },
                  }),
                  el('input', {
                    class: 'wb-input',
                    value: d.remoteAsrDstnCodeInput,
                    placeholder: '6位码',
                    onInput: (e) => { d.remoteAsrDstnCodeInput = e.target.value },
                  }),
                  el('button', {
                    class: 'wb-btn is-subtle is-sm',
                    type: 'button',
                    text: '登录',
                    onClick: async () => {
                      try {
                        await api('/audio/dstn/verify-code', { method: 'POST', body: { email: d.remoteAsrDstnEmailInput.trim(), code: d.remoteAsrDstnCodeInput.trim() } })
                        d.remoteAsrHasDstnToken = true
                        d.remoteAsrDstnNotice = 'DSTN 登录成功（已存 0600 密钥文件）'
                      } catch (err) {
                        d.remoteAsrDstnNotice = `登录失败：${err?.message ?? err}`
                      }
                      renderModal()
                    },
                  }),
                ),
              ),
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: '兑换远端私有 MCP 配对码' }),
                el('div', { class: 'wb-action-row' },
                  el('input', {
                    class: 'wb-input',
                    value: d.remoteAsrDstnPairInput,
                    placeholder: '粘贴 mcp_pair_... 配对码',
                    onInput: (e) => { d.remoteAsrDstnPairInput = e.target.value },
                  }),
                  el('button', {
                    class: 'wb-btn is-subtle is-sm',
                    type: 'button',
                    text: '兑换配对',
                    onClick: async () => {
                      try {
                        const res = await api('/audio/dstn/pair', { method: 'POST', body: { code: d.remoteAsrDstnPairInput.trim() } })
                        d.remoteAsrDstnSupplyId = res?.supplyId || d.remoteAsrDstnSupplyId
                        d.remoteAsrDstnServiceId = res?.serviceId || d.remoteAsrDstnServiceId
                        d.remoteAsrDstnNotice = `配对成功：${d.remoteAsrDstnSupplyId}/${d.remoteAsrDstnServiceId}`
                      } catch (err) {
                        d.remoteAsrDstnNotice = `配对失败：${err?.message ?? err}`
                      }
                      renderModal()
                    },
                  }),
                ),
              ),
            ),
            d.remoteAsrDstnNotice ? el('p', { class: 'wb-hint', text: d.remoteAsrDstnNotice }) : null,
          ) : null,
          d.speechMeshEnabled ? el('div', { class: 'wb-settings-divider' }) : null,
          d.speechMeshEnabled ? el('div', { class: 'wb-field', dataset: { speechMeshAdvancedPanel: 'true' } },
            el('span', { class: 'wb-field-label', text: '算力网批处理节点执行器（高级）' }),
            el('div', { class: 'wb-form-row-2' },
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: '节点执行模式' }),
                el('select', {
                  class: 'wb-select',
                  dataset: { speechMeshWorkerMode: 'true', focusKey: 'set-mesh-worker-mode' },
                  onChange: (e) => { d.speechMeshWorkerMode = e.target.value },
                },
                  el('option', { value: 'auto', selected: d.speechMeshWorkerMode === 'auto', text: '自动探测（本地服务 / Python ASR）' }),
                  el('option', { value: 'loopback_service', selected: d.speechMeshWorkerMode === 'loopback_service', text: '节点本地语音服务（127.0.0.1 HTTP）' }),
                  el('option', { value: 'openai_asr_api', selected: d.speechMeshWorkerMode === 'openai_asr_api', text: 'OpenAI 兼容 ASR API' }),
                  el('option', { value: 'local_python_asr', selected: d.speechMeshWorkerMode === 'local_python_asr', text: '节点本地 Python ASR（faster-whisper）' }),
                  el('option', { value: 'custom_command', selected: d.speechMeshWorkerMode === 'custom_command', text: '自定义节点命令模板' }),
                ),
              ),
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: '最低可用显存（MB，0 表示不限）' }),
                el('input', {
                  class: 'wb-input',
                  type: 'number',
                  min: '0',
                  max: '196608',
                  value: String(d.speechMeshMinGpuMemMb),
                  dataset: { focusKey: 'set-mesh-min-gpu' },
                  onInput: (e) => { d.speechMeshMinGpuMemMb = Math.max(0, Number(e.target.value) || 0) },
                }),
              ),
            ),
            el('div', { class: 'wb-form-row-2' },
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: '节点本地语音接口（可选）' }),
                el('input', {
                  class: 'wb-input',
                  value: d.speechMeshWorkerEndpointUrl,
                  placeholder: '默认 http://127.0.0.1:8100',
                  dataset: { focusKey: 'set-mesh-endpoint' },
                  onInput: (e) => { d.speechMeshWorkerEndpointUrl = e.target.value },
                }),
              ),
              el('label', { class: 'wb-field' },
                el('span', { class: 'wb-field-label', text: '节点本地凭据路径（仅节点侧读取，不跨网）' }),
                el('input', {
                  class: 'wb-input',
                  value: d.speechMeshWorkerEnvFile,
                  placeholder: '例如 ~/.config/dsh-assistant/ear-worker.env',
                  dataset: { focusKey: 'set-mesh-env-file' },
                  onInput: (e) => { d.speechMeshWorkerEnvFile = e.target.value },
                }),
              ),
            ),
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: '自定义节点命令模板（可选，支持 {{manifest}} {{audio}} {{output}}）' }),
              el('input', {
                class: 'wb-input',
                value: d.speechMeshWorkerCommand,
                placeholder: '留空使用内置通用执行器',
                dataset: { focusKey: 'set-mesh-custom-cmd' },
                onInput: (e) => { d.speechMeshWorkerCommand = e.target.value },
              }),
            ),
          ) : null,
        ),
      )

      // 个人算力网批处理路线实时节点池槽位（就地刷新，避免表单重绘回弹）
      const meshSlotEl = el('div', { dataset: { speechMeshPoolSlot: 'true' } })
      const fillMeshSlot = () => {
        const pool = d.speechMeshPool
        const hostSupported = Boolean(pool?.hostSupported ?? d.speechMeshHostSupported)
        const nodes = arr(pool?.allNodes)
        const eligible = arr(pool?.eligibleNodes)
        const summaryText = d.speechMeshPoolLoading
          ? '正在探测星河启智个人算力网节点池…'
          : !hostSupported && d.speechMeshPoolLoaded
            ? '当前宿主环境未提供个人算力网服务（sciverseDispatch）；在星河启智客户端中可用。'
            : d.speechMeshPoolError
              ? `算力网探测异常：${d.speechMeshPoolError}`
              : eligible.length
                ? `已就绪 · 匹配 ${eligible.length} 个在线节点（最优：${eligible[0].name}${eligible[0].freeGpuMemoryMb ? ` · 空闲显存 ${Math.round(eligible[0].freeGpuMemoryMb / 1024)}GB` : ''}）`
                : pool
                  ? `在线节点 ${pool.onlineNodes ?? 0} 个，暂无满足当前 GPU/显存约束的节点`
                  : '点击「刷新算力池」查看可用节点'

        const nodeSelect = nodes.length
          ? el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '优先调度节点（可选）' }),
            el('select', {
              class: 'wb-select',
              dataset: { speechMeshPreferredMachine: 'true', focusKey: 'set-mesh-preferred-node' },
              onChange: (e) => { d.speechMeshPreferredMachineId = e.target.value },
            },
              el('option', { value: '', selected: !d.speechMeshPreferredMachineId, text: '自动按硬件与显存余量择优' }),
              ...nodes.map((n) => el('option', {
                value: String(n.id),
                selected: String(d.speechMeshPreferredMachineId) === String(n.id),
                text: `${n.name} (${n.online ? '在线' : '离线'}${n.resourceSummary ? ` · ${n.resourceSummary}` : ''})`,
              })),
            ),
          )
          : null

        const matchedRemoteForMeshHint = d.remoteAsrEnabled && d.remoteAsrTransport === 'dsh_host_mcp'
          ? findMatchedDshService(d.remoteAsrDshServices, d.remoteAsrDstnServiceId, d.remoteAsrDstnSupplyId, d.remoteAsrDstnIntegrationId)
          : null
        const showMeshChannelNote = Boolean(eligible.length && matchedRemoteForMeshHint && !matchedRemoteForMeshHint.online)

        meshSlotEl.replaceChildren(
          el('div', { class: 'wb-field', dataset: { speechMeshPoolSummary: 'true' } },
            el('div', { class: 'wb-hint-row' },
              el('span', { class: 'wb-hint', text: summaryText }),
              el('button', {
                class: 'wb-btn is-subtle is-sm',
                type: 'button',
                disabled: Boolean(d.speechMeshPoolLoading),
                dataset: { speechMeshRefreshPoolBtn: 'true' },
                text: d.speechMeshPoolLoading ? '探测中…' : '刷新算力池',
                onClick: () => void refreshMeshSpeechPool({ force: true }),
              }),
            ),
            showMeshChannelNote
              ? el('p', {
                class: 'wb-hint',
                text: '说明：此处仅检测星河启智算力节点在线与显存余量，与上方「常驻远端语音服务」通道独立；节点上未启动语音服务时，批处理也会失败。',
              })
              : null,
            nodeSelect,
          ),
        )
      }
      renderSettingsMeshSlotFn = fillMeshSlot
      if (d.speechMeshEnabled) fillMeshSlot()

      const speechAsrGroup = el('div', {
        class: 'wb-form-group',
        dataset: { settingsSection: 'speech-asr', remoteAsrSettings: 'true' },
      },
        el('div', { class: 'wb-settings-section-title', text: '② 听觉处理路线（语音识别与精修）' }),
        toggleRow('常驻远端语音服务（可选）', d.remoteAsrEnabled, (v) => {
          d.remoteAsrEnabled = v
          renderModal()
          if (v && d.remoteAsrTransport === 'dsh_host_mcp' && hasDshMcpChannel() && !d.remoteAsrDshLoaded && !d.remoteAsrDshLoading) {
            void refreshDshMcpServices({ silent: true })
          }
        }, {
          icon: ICONS.mic,
          title: '连接你的远端语音服务（DeepShare MCP / HTTP），提供低延迟实时流、会后慢轨精修与声纹提取',
          focusKey: 'set-remote-asr-enabled',
        }),
        d.remoteAsrEnabled ? el('div', { class: 'wb-settings-subrows' },
          remoteAsrAlertSlotEl,
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '实时与离线策略' }),
            el('select', {
              class: 'wb-select',
              dataset: { focusKey: 'set-remote-mode' },
              onChange: (e) => { d.remoteAsrMode = e.target.value },
            },
              el('option', { value: 'auto', selected: d.remoteAsrMode === 'auto', text: '自动（远端优先 · 断网回落本机 MLX）' }),
              el('option', { value: 'remote_h20', selected: d.remoteAsrMode === 'remote_h20' || d.remoteAsrMode === 'remote_service', text: '仅常驻远端服务' }),
              el('option', { value: 'local_mlx', selected: d.remoteAsrMode === 'local_mlx' || d.remoteAsrMode === 'local_edge', text: '仅本机端侧 MLX' }),
            ),
          ),
          toggleRow('会后自动慢轨精修与声纹归并', d.remoteAsrSlowRefineEnabled, (v) => { d.remoteAsrSlowRefineEnabled = v }, {
            title: '录音结束后自动使用高精度离线精修与说话人聚类',
            focusKey: 'set-remote-slow-refine',
          }),
          isDshDstn ? dshSlotEl : el('p', {
            class: 'wb-hint',
            text: isMcpHttp
              ? '当前连接方式：标准 MCP HTTP（可在下方「高级选项」修改地址与密钥）'
              : isDirectHttp
                ? '当前连接方式：直连隧道（可在下方「高级选项」修改地址与密钥）'
                : '当前连接方式：独立 DSTN（可在下方「高级选项」切换回宿主账号）',
          }),
          el('div', { class: 'wb-action-row' }, probeBtnEl, probeResultEl),
        ) : null,
        el('div', { class: 'wb-settings-divider' }),
        el('div', { dataset: { speechMeshSettings: 'true' } },
          toggleRow('个人算力网批处理路线（星河启智）', d.speechMeshEnabled, (v) => {
            d.speechMeshEnabled = v
            renderModal()
            if (v && !d.speechMeshPoolLoaded && !d.speechMeshPoolLoading) {
              void refreshMeshSpeechPool({ force: true })
            }
          }, {
            title: '复用星河启智个人算力网，将历史批量精修、长录音分窗与声纹迁移按需派发至任意在线 GPU 节点',
            focusKey: 'set-speech-mesh-enabled',
          }),
          d.speechMeshEnabled ? el('div', { class: 'wb-settings-subrows' },
            meshSlotEl,
            toggleRow('历史批量精修优先走算力网并行分片', d.speechMeshPreferBatch, (v) => { d.speechMeshPreferBatch = v }, {
              title: '批量回刷历史录音时自动打包并行派发，释放常驻实时流通道',
              focusKey: 'set-speech-mesh-prefer-batch',
            }),
            toggleRow('声纹库批量迁移优先走算力网', d.speechMeshPreferVoiceprint, (v) => { d.speechMeshPreferVoiceprint = v }, {
              title: '迁移存量声纹档案时优先通过算力网 GPU 节点提取向量',
              focusKey: 'set-speech-mesh-prefer-vp',
            }),
            toggleRow('仅调度带 GPU 的算力节点', d.speechMeshRequireGpu, (v) => { d.speechMeshRequireGpu = v }, {
              focusKey: 'set-speech-mesh-require-gpu',
            }),
          ) : null,
        ),
        el('div', { class: 'wb-settings-divider' }),
        el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: '本机端侧 MLX 兜底模型' }),
          el('select', {
            class: 'wb-select',
            dataset: { focusKey: 'set-local-asr-model' },
            onChange: (e) => { d.localAsrModel = e.target.value },
          },
            el('option', { value: 'mlx-community/Fun-ASR-Nano-2512', selected: d.localAsrModel === 'mlx-community/Fun-ASR-Nano-2512', text: 'Fun-ASR-Nano-2512（轻量默认）' }),
            el('option', { value: 'mlx-community/Qwen3-ASR-0.6B-bf16', selected: d.localAsrModel === 'mlx-community/Qwen3-ASR-0.6B-bf16', text: 'Qwen3-ASR-0.6B' }),
            el('option', { value: 'mlx-community/Qwen3-ASR-1.7B-8bit', selected: d.localAsrModel === 'mlx-community/Qwen3-ASR-1.7B-8bit', text: 'Qwen3-ASR-1.7B-8bit（高精度）' }),
          ),
        ),
        advancedDisclosure,
      )

      tabBody = [captureDevicesGroup, speechAsrGroup]
    } else {
      tabBody = [
        el('div', { class: 'wb-form-group', dataset: { settingsSection: 'model' } },
          el('div', { class: 'wb-settings-section-title', text: '后台分析模型' }),
          el('div', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '后台分析模型（含思考强度）' }),
            el('div', { dataset: { modelSlot: 'true' } }),
          ),
          !mountModelSelector ? el('div', { class: 'wb-form-row-2' },
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: 'Provider' }),
              el('input', {
                class: 'wb-input',
                value: d.provider,
                placeholder: 'deepseek-official',
                dataset: { focusKey: 'set-model-provider' },
                onInput: (e) => { d.provider = e.target.value },
              }),
            ),
            el('label', { class: 'wb-field' },
              el('span', { class: 'wb-field-label', text: 'Model' }),
              el('input', {
                class: 'wb-input',
                value: d.model,
                placeholder: 'deepseek-flash',
                dataset: { focusKey: 'set-model-name' },
                onInput: (e) => { d.model = e.target.value },
              }),
            ),
          ) : null,
          el('p', { class: 'wb-hint', text: '预算控制、调用账本与重建脉络位于顶栏「用量与运维」。' }),
        ),
      ]
    }

    const save = async () => {
      state.modal.saving = true
      state.modal.error = ''
      renderModal()
      try {
        const a1Devices = String(d.a1DevicePaths || '')
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((configPath, idx) => ({ id: `a1-custom-${idx + 1}`, configPath, enabled: true }))
        const patch = {
          provider: d.provider.trim(),
          model: d.model.trim(),
          reasoningEffort: d.reasoningEffort || 'max',
          sessionEnabled: d.sessionEnabled,
          workspacePaths: d.workspacePaths.split('\n').map((s) => s.trim()).filter(Boolean),
          recordingEnabled: d.recordingEnabled,
          dwsProfile: d.dwsProfile.trim() || 'default',
          recordingTranscriptMode: d.recordingTranscriptMode,
          localAsrModel: d.localAsrModel,
          archiveAudio: d.archiveAudio,
          audioSources: {
            a1Ble: {
              enabled: d.a1BleEnabled,
              autoDiscoverDefaultConfig: d.a1AutoDiscover,
              syncOfflineOnConnect: d.a1SyncOffline,
              devices: a1Devices,
            },
            dingtalkDws: {
              enabled: d.recordingEnabled,
            },
            pushIngest: {
              enabled: d.pushIngestEnabled,
            },
            remoteAsr: {
              enabled: d.remoteAsrEnabled,
              ...(d.remoteAsrDisplayName.trim() ? { displayName: d.remoteAsrDisplayName.trim() } : {}),
              mode: d.remoteAsrMode || 'auto',
              transport: d.remoteAsrTransport || (hasDshMcpChannel() ? 'dsh_host_mcp' : 'direct_http'),
              baseUrl: d.remoteAsrBaseUrl.trim() || 'http://127.0.0.1:18100',
              mcpUrl: d.remoteAsrMcpUrl.trim(),
              dstnPlatformUrl: d.remoteAsrDstnPlatformUrl.trim(),
              dstnIntegrationId: textOf(d.remoteAsrDstnIntegrationId),
              dstnSupplyId: d.remoteAsrDstnSupplyId.trim(),
              dstnServiceId: d.remoteAsrDstnServiceId.trim() || 'h20-ear-asr',
              fastTimeoutMs: Math.max(300, Number(d.remoteAsrFastTimeoutMs) || 1500),
              slowRefineEnabled: d.remoteAsrSlowRefineEnabled,
            },
            speech: {
              ...(d.remoteAsrDisplayName.trim() ? { remoteServiceLabel: d.remoteAsrDisplayName.trim() } : {}),
              computeMesh: {
                enabled: d.speechMeshEnabled,
                preferForBatchRefine: d.speechMeshPreferBatch,
                preferForVoiceprintMigration: d.speechMeshPreferVoiceprint,
                workerMode: d.speechMeshWorkerMode || 'auto',
                workerEndpointUrl: d.speechMeshWorkerEndpointUrl.trim(),
                workerEnvFile: d.speechMeshWorkerEnvFile.trim(),
                workerCommand: d.speechMeshWorkerCommand.trim(),
                requirements: {
                  requireGpu: d.speechMeshRequireGpu,
                  minGpuMemoryMb: Math.max(0, Number(d.speechMeshMinGpuMemMb) || 0),
                  ...(d.speechMeshPreferredMachineId.trim() ? { preferredMachineId: d.speechMeshPreferredMachineId.trim() } : {}),
                },
              },
            },
            asrIdleUnloadSeconds: Math.max(30, Number(d.asrIdleUnloadSeconds) || 180),
          },
          ...((d.remoteAsrTransport === 'mcp_http' || d.remoteAsrTransport === 'direct_http') && d.remoteAsrTokenInput.trim() ? { remoteAsrToken: d.remoteAsrTokenInput.trim() } : {}),
          ...(d.remoteAsrTransport === 'direct_http' && d.remoteAsrHmacInput.trim() ? { remoteAsrHmacSecret: d.remoteAsrHmacInput.trim() } : {}),
          ...(d.remoteAsrTransport === 'dstn_mcp' && d.remoteAsrDstnTokenInput.trim() ? { remoteAsrDstnToken: d.remoteAsrDstnTokenInput.trim() } : {}),
          onboardingCompleted: true,
        }
        await api('/settings', { method: 'PATCH', body: patch })
        closeModal()
        await loadState({ silent: true })
        toast('已保存')
      } catch (err) {
        if (state.modal?.kind === 'settings') {
          state.modal.saving = false
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const dialog = el('div', { class: 'wb-dialog is-settings', attrs: { role: 'dialog', 'aria-label': '设置' } },
      el('div', { class: 'wb-dialog-head' },
        el('h2', { class: 'wb-dialog-title', text: '设置' }),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      tabBar,
      el('div', { class: 'wb-dialog-body', dataset: { scrollKey: 'settings-body' } }, ...tabBody.filter(Boolean)),
      el('div', { class: 'wb-dialog-foot' },
        state.modal.error
          ? el('span', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: state.modal.error })
          : el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: '配置向导',
            onClick: () => openOnboardingModal({ fromSettings: true }),
          }),
        el('div', { class: 'wb-action-row' },
          el('button', { class: 'wb-btn', type: 'button', text: '取消', onClick: closeModal }),
          el('button', { class: 'wb-btn is-primary', type: 'button', disabled: state.modal.saving, text: state.modal.saving ? '保存中…' : '保存', onClick: () => void save() }),
        ),
      ),
    )

    mountModelSlot(dialog, d)
    return dialog
  }

  function renderOpsDialog() {
    const snap = state.snapshot
    const tel = snap?.telemetry ?? snap?.efficiency ?? {}
    const cov = snap?.coverage ?? {}
    const breaker = tel.circuitBreaker ?? { tripped: false }
    const health = snap?.capabilities?.assistantWorkspaceHealth ?? {}
    const d = state.opsDraft
    const cfg = settings()

    const saveOps = async () => {
      state.modal.saving = true
      state.modal.error = ''
      renderModal()
      try {
        await api('/settings', {
          method: 'PATCH',
          body: {
            dailyTokenBudget: Math.max(0, Number(d.dailyTokenBudget) || 0),
            sessionIdleMinutes: Math.max(1, Number(d.sessionIdleMinutes) || 15),
            localAsrGapSplitMinutes: Math.max(1, Number(d.localAsrGapSplitMinutes) || 10),
            syncPolicies: {
              sessions: { mode: 'hybrid', intervalMinutes: Math.max(5, Number(d.sessionInterval) || 30) },
              recordings: { mode: 'poll', intervalMinutes: Math.max(5, Number(d.recordingInterval) || 20) },
            },
            dailyTodo: {
              enabled: d.dailyTodoEnabled !== false,
              intervalMinutes: Math.max(5, Math.min(360, Number(d.dailyTodoInterval) || 60)),
              quietHoursStart: d.dailyTodoQuietStart === '' ? null : Number(d.dailyTodoQuietStart),
              quietHoursEnd: d.dailyTodoQuietEnd === '' ? null : Number(d.dailyTodoQuietEnd),
              carryOverManual: d.dailyTodoCarryOver !== false,
              trackActiveSessions: d.dailyTodoTrackSessions !== false,
            },
          },
        })
        await loadState({ silent: true })
        state.modal.saving = false
        toast('运维参数已保存')
        renderModal()
      } catch (err) {
        if (state.modal?.kind === 'ops') {
          state.modal.saving = false
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const kpis = el('div', { class: 'wb-kpi-grid' },
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: '今日 Token' }),
        el('span', { class: 'wb-kpi-value wb-num', text: formatTokens(tel.totalTokens) }),
        el('span', { class: 'wb-kpi-sub wb-num', text: `入 ${formatTokens(tel.inputTokens)} · 出 ${formatTokens(tel.outputTokens)}` }),
      ),
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: '缓存命中' }),
        el('span', { class: 'wb-kpi-value wb-num', style: { color: 'var(--wb-brand-text)' }, text: formatPercent(tel.providerCacheHitRate) }),
        el('span', { class: 'wb-kpi-sub wb-num', text: `复用 ${formatTokens(tel.cacheReadTokens)}` }),
      ),
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: '调用次数' }),
        el('span', { class: 'wb-kpi-value wb-num', text: `${tel.calls ?? 0}` }),
        el('span', { class: 'wb-kpi-sub', text: `模型 ${cfg.model || '未配置'} · ${cfg.reasoningEffort || 'max'}` }),
      ),
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: '后台状态' }),
        el('span', {
          class: 'wb-kpi-value',
          style: { color: breaker.tripped ? 'var(--wb-danger)' : 'var(--wb-verified)' },
          text: breaker.tripped ? '已暂停' : '正常',
        }),
        el('span', {
          class: 'wb-kpi-sub wb-num',
          attrs: breaker.tripped ? { title: formatBreakerSummary(breaker) } : {},
          text: breaker.tripped
            ? formatBreakerSummary(breaker)
            : (tel.analysisSession?.sessionId
              ? `待处理 ${cov.queue?.queued ?? 0} · 轮次 ${tel.analysisSession.turnCount ?? 0}/${tel.analysisSession.maxTurnsPerSession ?? 24}`
              : `待处理 ${cov.queue?.queued ?? 0}`),
        }),
      ),
    )

    const byRoleEntries = Object.entries(tel.byRole ?? {})
    const roleTable = el('section', { class: 'wb-form-group' },
      el('div', { class: 'wb-section-head' },
        el('span', { class: 'wb-field-label', text: '今日按任务用量明细' }),
        breaker.tripped ? el('button', {
          class: 'wb-btn is-danger is-sm',
          type: 'button',
          text: '重置熔断器',
          onClick: () => void runBusy('resetBreaker', async () => {
            await api('/telemetry/reset-breaker', { method: 'POST' })
            await loadState({ silent: true })
            toast('熔断器已重置')
            if (state.modal?.kind === 'ops') renderModal()
          }),
        }) : null,
      ),
      byRoleEntries.length
        ? el('div', { class: 'wb-table-wrap' },
          el('table', { class: 'wb-table' },
            el('thead', {}, el('tr', {},
              el('th', { text: '任务' }),
              el('th', { class: 'is-num', text: '次数' }),
              el('th', { class: 'is-num', text: '输入' }),
              el('th', { class: 'is-num', text: '缓存复用' }),
              el('th', { class: 'is-num', text: '输出' }),
              el('th', { class: 'is-num', text: '总计' }),
              el('th', { class: 'is-num', text: '耗时' }),
              el('th', { class: 'is-num', text: '产出' }),
            )),
            el('tbody', {}, ...byRoleEntries.map(([role, r]) => el('tr', {},
              el('td', { text: ROLE_LABELS[role] ?? role }),
              el('td', { class: 'is-num', text: String(r.calls ?? 0) }),
              el('td', { class: 'is-num', text: formatTokens(r.inputTokens) }),
              el('td', { class: 'is-num', text: formatTokens(r.cacheReadTokens) }),
              el('td', { class: 'is-num', text: formatTokens(r.outputTokens) }),
              el('td', { class: 'is-num', text: formatTokens(r.totalTokens) }),
              el('td', { class: 'is-num', text: formatDuration(r.calls ? r.latencyMs / r.calls : 0) }),
              el('td', {
                class: 'is-num',
                attrs: Number(r.validNoopCalls ?? 0) > 0
                  ? { title: `新增变动 ${r.usefulDeltas ?? 0}（合法无增量 ${r.validNoopCalls} 次）` }
                  : {},
                text: String(r.usefulDeltas ?? 0),
              }),
            ))),
          ),
        )
        : el('p', { class: 'wb-hint', text: '今日暂无调用' }),
    )

    const byTriggerEntries = Object.entries(tel.byTrigger ?? {})
    const triggerSection = byTriggerEntries.length ? el('details', { class: 'wb-disclosure' },
      el('summary', {},
        el('span', { text: `按触发来源 · ${byTriggerEntries.length}` }),
        el('span', { class: 'wb-hint', text: '▾' }),
      ),
      el('div', { class: 'wb-disclosure-body' },
        el('div', { class: 'wb-table-wrap' },
          el('table', { class: 'wb-table' },
            el('thead', {}, el('tr', {},
              el('th', { text: '来源' }),
              el('th', { class: 'is-num', text: '次数' }),
              el('th', { class: 'is-num', text: '缓存复用' }),
              el('th', { class: 'is-num', text: '输出' }),
              el('th', { class: 'is-num', text: '总计' }),
            )),
            el('tbody', {}, ...byTriggerEntries.map(([trig, r]) => el('tr', {},
              el('td', { text: TRIGGER_LABELS[trig] ?? trig }),
              el('td', { class: 'is-num', text: String(r.calls ?? 0) }),
              el('td', { class: 'is-num', text: formatTokens(r.cacheReadTokens) }),
              el('td', { class: 'is-num', text: formatTokens(r.outputTokens) }),
              el('td', { class: 'is-num', text: formatTokens(r.totalTokens) }),
            ))),
          ),
        ),
      ),
    ) : null

    const budgetAndActions = el('div', { class: 'wb-form-group' },
      el('label', { class: 'wb-field' },
        el('span', { class: 'wb-field-label', text: '每日 Token 预算上限（0 = 不限）' }),
        el('input', {
          class: 'wb-input',
          type: 'number',
          min: '0',
          step: '10000',
          value: String(d.dailyTokenBudget),
          onInput: (e) => { d.dailyTokenBudget = Math.max(0, Number(e.target.value) || 0) },
        }),
      ),
      el('div', { class: 'wb-section-head', style: { paddingTop: '6px', borderTop: '1px solid var(--wb-border)' } },
        el('div', {},
          el('span', { class: 'wb-field-label', text: '全量重建事件脉络' }),
          el('p', { class: 'wb-hint', text: '保留 L1 原文与用户校准，重新切分与整理所有记忆。' }),
        ),
        el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          disabled: Boolean(state.busy.rebuild),
          text: state.busy.rebuild ? '梳理中…' : '重新梳理数据',
          onClick: () => void runBusy('rebuild', async () => {
            try {
              const res = await api('/understanding/rebuild', { method: 'POST', body: { wait: false } })
              closeModal()
              await loadState({ silent: true })
              toast(`已重新切分 ${res?.reset?.queuedForDigest ?? 0} 段经历，正在后台梳理`)
            } catch (err) {
              toast(`操作失败：${err.message}`)
            }
          }),
        }),
      ),
      el('div', { class: 'wb-section-head', style: { paddingTop: '6px', borderTop: '1px solid var(--wb-border)' } },
        el('span', {
          class: 'wb-hint',
          text: snap?.rsi?.latest
            ? `每日自我强化（RSI）：最近复盘 ${snap.rsi.latest.reviewDay}（${snap.rsi.latest.status === 'ready' ? `${arr(snap.rsi.latest.proposals).length} 条建议` : '静默跳过'}）`
            : '每日自我强化（RSI）：每日 09:00 前自动完成，当日首开弹出',
        }),
        el('div', { class: 'wb-action-row' },
          snap?.rsi?.latest ? el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            text: '查看复盘',
            onClick: () => openRsiModal(snap.rsi.latest, { autoPopup: false }),
          }) : null,
          el('button', {
            class: 'wb-btn is-sm',
            type: 'button',
            disabled: Boolean(state.busy.rsiRun),
            text: state.busy.rsiRun ? '复盘中…' : '立即复盘',
            onClick: () => void runBusy('rsiRun', async () => {
              try {
                const res = await api('/rsi/run', { method: 'POST', body: { force: true } })
                await loadState({ silent: true })
                openRsiModal(res?.review ?? state.snapshot?.rsi?.latest, { autoPopup: false })
                toast('自我强化复盘已更新')
              } catch (err) {
                toast(`复盘失败：${err.message}`)
              }
            }),
          }),
        ),
      ),
      el('div', { class: 'wb-section-head', style: { paddingTop: '6px', borderTop: '1px solid var(--wb-border)' } },
        el('span', { class: 'wb-hint', text: `隐藏专属空间：${health.dir || snap?.capabilities?.assistantWorkspacePath || '默认'}` }),
        el('span', { class: `wb-pill${health.ok === false ? ' is-contested' : ' is-verified'}`, text: health.ok === false ? '不可写' : '已隔离 · 正常' }),
      ),
    )

    const advancedSection = el('details', { class: 'wb-disclosure' },
      el('summary', {},
        el('span', { text: '高级通道策略参数' }),
        el('span', { class: 'wb-hint', text: '▾' }),
      ),
      el('div', { class: 'wb-disclosure-body' },
        el('div', { class: 'wb-form-row-2' },
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '会话静默切块（分）' }),
            el('input', { class: 'wb-input', type: 'number', min: '1', max: '240', value: String(d.sessionIdleMinutes), onInput: (e) => { d.sessionIdleMinutes = Math.max(1, Number(e.target.value) || 15) } }),
          ),
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '录音静音切段（分）' }),
            el('input', { class: 'wb-input', type: 'number', min: '1', max: '120', value: String(d.localAsrGapSplitMinutes), onInput: (e) => { d.localAsrGapSplitMinutes = Math.max(1, Number(e.target.value) || 10) } }),
          ),
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '会话轮询（分）' }),
            el('input', { class: 'wb-input', type: 'number', min: '5', max: '1440', value: String(d.sessionInterval), onInput: (e) => { d.sessionInterval = Math.max(5, Number(e.target.value) || 30) } }),
          ),
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '录音轮询（分）' }),
            el('input', { class: 'wb-input', type: 'number', min: '5', max: '1440', value: String(d.recordingInterval), onInput: (e) => { d.recordingInterval = Math.max(5, Number(e.target.value) || 20) } }),
          ),
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '今日待办整理周期（分）' }),
            el('input', { class: 'wb-input', type: 'number', min: '5', max: '360', value: String(d.dailyTodoInterval), onInput: (e) => { d.dailyTodoInterval = Math.max(5, Math.min(360, Number(e.target.value) || 60)) } }),
          ),
          el('div', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '今日待办静默时段（可选）' }),
            el('div', { class: 'wb-meta-row' },
              el('select', { class: 'wb-select', attrs: { 'aria-label': '静默起始小时' }, onChange: (e) => { d.dailyTodoQuietStart = e.target.value } },
                el('option', { value: '', selected: d.dailyTodoQuietStart === '', text: '关闭' }),
                ...Array.from({ length: 24 }, (_, h) => el('option', { value: String(h), selected: d.dailyTodoQuietStart === String(h), text: `${String(h).padStart(2, '0')}:00` })),
              ),
              el('span', { class: 'wb-hint', text: '至' }),
              el('select', { class: 'wb-select', attrs: { 'aria-label': '静默结束小时' }, onChange: (e) => { d.dailyTodoQuietEnd = e.target.value } },
                el('option', { value: '', selected: d.dailyTodoQuietEnd === '', text: '关闭' }),
                ...Array.from({ length: 24 }, (_, h) => el('option', { value: String(h), selected: d.dailyTodoQuietEnd === String(h), text: `${String(h).padStart(2, '0')}:00` })),
              ),
            ),
          ),
        ),
        toggleRow('每小时自动整理今日待办', d.dailyTodoEnabled, (v) => { d.dailyTodoEnabled = v }),
        toggleRow('未完成手动任务跨日滚存', d.dailyTodoCarryOver, (v) => { d.dailyTodoCarryOver = v }),
        toggleRow('实时追踪活跃工作会话', d.dailyTodoTrackSessions, (v) => { d.dailyTodoTrackSessions = v }),
      ),
    )

    return el('div', { class: 'wb-dialog is-wide', attrs: { role: 'dialog', 'aria-label': '用量与运维' } },
      el('div', { class: 'wb-dialog-head' },
        el('div', { class: 'wb-meta-row' },
          svgIcon(ICONS.activity, 15),
          el('h2', { class: 'wb-dialog-title', text: '用量与运维' }),
        ),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' }, kpis, roleTable, triggerSection, budgetAndActions, advancedSection),
      el('div', { class: 'wb-dialog-foot' },
        state.modal.error ? el('span', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: state.modal.error }) : el('span', { class: 'wb-hint', text: '仅面向成本与运维诊断，不影响日常使用' }),
        el('div', { class: 'wb-action-row' },
          el('button', { class: 'wb-btn', type: 'button', text: '关闭', onClick: closeModal }),
          el('button', { class: 'wb-btn is-primary', type: 'button', disabled: state.modal.saving, text: state.modal.saving ? '保存中…' : '保存参数', onClick: () => void saveOps() }),
        ),
      ),
    )
  }

  function renderRsiDialog() {
    const m = state.modal
    const rsiSnap = state.snapshot?.rsi
    const review = m.review ?? rsiSnap?.latest ?? null
    const todayMetrics = review?.metrics?.today ?? rsiSnap?.metrics7d ?? {}
    const baseMetrics = review?.metrics?.baseline7d ?? rsiSnap?.metrics7d ?? {}
    const c = todayMetrics.counts ?? {}
    const fmtPct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`)
    const fmtFriction = (v) => (v === null || v === undefined ? '—' : String(v))

    const dismissRsi = () => {
      if (review?.reviewId && !review.dismissedAt) {
        void api(`/rsi/reviews/${encodeURIComponent(review.reviewId)}/ack`, { method: 'POST', body: { action: 'dismissed' } })
          .catch((err) => { void err })
      }
      closeModal()
    }

    const triggerManualRun = async () => {
      m.running = true
      m.error = ''
      renderModal()
      try {
        const res = await api('/rsi/run', { method: 'POST', body: { force: true } })
        await loadState({ silent: true })
        if (state.modal?.kind === 'rsi') {
          state.modal.review = res?.review ?? state.snapshot?.rsi?.latest ?? null
          state.modal.running = false
          renderModal()
        }
        toast('今日自我强化复盘已刷新')
      } catch (err) {
        if (state.modal?.kind === 'rsi') {
          state.modal.running = false
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const runProposalAction = async (proposal, action, extraBody = {}) => {
      m.busyId = proposal.proposalId
      m.error = ''
      renderModal()
      try {
        const res = await api(`/rsi/proposals/${encodeURIComponent(proposal.proposalId)}/${action}`, {
          method: 'POST',
          body: extraBody,
        })
        await loadState({ silent: true })
        if (state.modal?.kind === 'rsi') {
          state.modal.busyId = ''
          state.modal.rejectOpenId = null
          state.modal.review = state.snapshot?.rsi?.latest ?? state.modal.review
          renderModal()
        }
        if (action === 'approve') {
          if (proposal.tier === 'C') toast(`设计文档已落盘：${res?.relativePath || 'docs/rsi-proposals/'}`)
          else if (proposal.tier === 'B') toast('已开启 7 日试运行（撤销即自动熔断）')
          else toast('A 类规则已热生效并同步至小助理 AGENTS.md')
        } else if (action === 'revert') {
          toast('已按系统快照回滚该项强化变更')
        } else if (action === 'reject') {
          toast('已记录拒绝原因，后续不再重复推荐')
        }
      } catch (err) {
        if (state.modal?.kind === 'rsi') {
          state.modal.busyId = ''
          state.modal.error = err.message
          renderModal()
        }
      }
    }

    const kpis = el('div', { class: 'wb-kpi-grid' },
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: 'NSM-1 有效代理率' }),
        el('span', { class: 'wb-kpi-val wb-num', text: fmtPct(todayMetrics.nsm1_effectiveDelegationShare) }),
        el('span', { class: 'wb-hint wb-num', text: `今日 ${c.effectiveAssistant ?? 0}/${c.totalDelegable ?? 0} · 7日 ${fmtPct(baseMetrics.nsm1_effectiveDelegationShare)}` }),
      ),
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: 'G1 一次通过率' }),
        el('span', { class: 'wb-kpi-val wb-num', text: fmtPct(todayMetrics.g1_firstPassAcceptance) }),
        el('span', { class: 'wb-hint wb-num', text: `直办 ${c.effectiveDirect ?? 0} / 派发 ${c.effectiveHandoff ?? 0} · 7日 ${fmtPct(baseMetrics.g1_firstPassAcceptance)}` }),
      ),
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: 'G2 单位摩擦密度' }),
        el('span', { class: 'wb-kpi-val wb-num', text: fmtFriction(todayMetrics.g2_frictionPerUnit) }),
        el('span', { class: 'wb-hint wb-num', text: `修补 ${c.manualEdits ?? 0} · 撤销 ${c.revertsAndRejects ?? 0} · 纠偏 ${c.chatFriction ?? 0}` }),
      ),
      el('div', { class: 'wb-kpi' },
        el('span', { class: 'wb-kpi-label', text: 'G3 简报有效触发' }),
        el('span', { class: 'wb-kpi-val wb-num', text: fmtPct(todayMetrics.g3_briefingSignalRatio) }),
        el('span', { class: 'wb-hint wb-num', text: `互动 ${c.briefingActioned ?? 0}/${c.briefingImpressed ?? 0} · 7日 ${fmtPct(baseMetrics.g3_briefingSignalRatio)}` }),
      ),
    )

    const missed = arr(review?.missedDelegations)
    const missedBlock = missed.length ? el('div', { class: 'wb-rsi-section' },
      el('div', { class: 'wb-section-head' },
        el('strong', { text: `昨日漏接任务（本可由小助理承接/派发 · ${missed.length}）` }),
      ),
      ...missed.slice(0, 8).map((item) => el('div', { class: 'wb-rsi-missed-row' },
        el('span', { text: item.summary || item.unitKey }),
        el('span', { class: 'wb-hint', text: item.sourceTitle || pathBase(item.cwd) || '手动会话' }),
      )),
    ) : null

    const tierLabel = (tier) => (tier === 'A' ? 'A类 · 软策略热生效' : (tier === 'B' ? 'B类 · 试运行 7 天' : 'C类 · 先出设计文档研讨'))
    const tierClass = (tier) => (tier === 'A' ? 'is-verified' : (tier === 'B' ? 'is-waiting' : 'is-brand'))
    const statusLabel = (s) => ({
      pending: '待审核',
      approved: '已热生效',
      trial: '试运行中',
      doc_created: '已落盘待研讨',
      rejected: '已跳过',
      reverted: '已回滚',
    }[s] || s)

    const proposals = arr(review?.proposals)
    const proposalsBlock = el('div', { class: 'wb-rsi-section' },
      el('div', { class: 'wb-section-head' },
        el('strong', { text: `自我强化设计提案（${proposals.length}）` }),
      ),
      proposals.length
        ? el('div', { class: 'wb-rsi-list' },
          ...proposals.map((prop) => {
            const busyThis = m.busyId === prop.proposalId
            const rejectOpen = m.rejectOpenId === prop.proposalId
            const approveText = prop.tier === 'C'
              ? '生成设计文档并开研讨会话 ↗'
              : (prop.tier === 'B' ? '批准并试运行 7 天' : '批准生效')
            return el('article', { class: 'wb-rsi-card', dataset: { rsiProposalId: prop.proposalId, rsiTier: prop.tier, rsiStatus: prop.status } },
              el('div', { class: 'wb-section-head' },
                el('div', { class: 'wb-meta-row' },
                  el('span', { class: `wb-pill ${tierClass(prop.tier)}`, text: tierLabel(prop.tier) }),
                  ...arr(prop.targetMetrics).map((tm) => el('span', { class: 'wb-pill', text: tm })),
                ),
                el('span', { class: `wb-pill${prop.status === 'approved' || prop.status === 'doc_created' ? ' is-verified' : ''}`, text: statusLabel(prop.status) }),
              ),
              el('h3', { class: 'wb-rsi-title', text: prop.title }),
              el('p', { class: 'wb-rsi-desc', text: `根因归因：${prop.rootCause}` }),
              prop.designPlan?.summary ? el('p', { class: 'wb-rsi-desc', text: `强化设计：${prop.designPlan.summary}` }) : null,
              prop.verificationCriteria ? el('p', { class: 'wb-hint', text: `验证标准：${prop.verificationCriteria}` }) : null,
              arr(prop.evidence).length ? el('div', { class: 'wb-rsi-evidence' },
                ...arr(prop.evidence).slice(0, 3).map((ev) => el('span', { class: 'wb-hint', text: `证据 [${ev.refId}]：${ev.excerpt || ev.kind}` })),
              ) : null,
              prop.artifactPath ? el('p', { class: 'wb-hint', text: `设计文档：${prop.artifactPath}` }) : null,
              rejectOpen ? el('div', { class: 'wb-inline-stance' },
                el('input', {
                  class: 'wb-input',
                  type: 'text',
                  placeholder: '简述暂不需要的原因（写入排除记忆，防止明天重提）…',
                  value: m.rejectDrafts[prop.proposalId] ?? '',
                  onInput: (e) => { m.rejectDrafts[prop.proposalId] = e.target.value },
                }),
                el('button', {
                  class: 'wb-btn is-danger is-sm',
                  type: 'button',
                  disabled: busyThis,
                  text: '确认不需要',
                  onClick: () => void runProposalAction(prop, 'reject', { reason: m.rejectDrafts[prop.proposalId] ?? '' }),
                }),
              ) : null,
              el('div', { class: 'wb-card-foot' },
                el('div', { class: 'wb-action-row' },
                  el('button', {
                    class: 'wb-btn is-ghost is-sm',
                    type: 'button',
                    onClick: () => {
                      addReference({
                        id: `rsi:${prop.proposalId}`,
                        kind: 'rsi_proposal',
                        type: 'rsi_proposal',
                        surfaceId: `rsi:${prop.proposalId}`,
                        title: `RSI 提案：${prop.title}`,
                        text: `分级：${prop.tier}类\n根因：${prop.rootCause}\n设计方案：${prop.designPlan?.summary || ''}\n验证标准：${prop.verificationCriteria || ''}`,
                        location: { path: ['每日自我强化', prop.title] },
                      })
                      closeModal()
                    },
                  }, svgIcon(ICONS.chat, 13), '和助理聊聊'),
                ),
                el('div', { class: 'wb-action-row' },
                  prop.status === 'pending' ? el('button', {
                    class: 'wb-btn is-ghost is-sm',
                    type: 'button',
                    disabled: busyThis,
                    text: rejectOpen ? '取消' : '暂不需要',
                    onClick: () => { m.rejectOpenId = rejectOpen ? null : prop.proposalId; renderModal() },
                  }) : null,
                  prop.status === 'pending' ? el('button', {
                    class: 'wb-btn is-primary is-sm',
                    type: 'button',
                    disabled: busyThis,
                    text: busyThis ? '处理中…' : approveText,
                    onClick: () => void runProposalAction(prop, 'approve'),
                  }) : null,
                  (prop.status === 'approved' || prop.status === 'trial') ? el('button', {
                    class: 'wb-btn is-danger is-sm',
                    type: 'button',
                    disabled: busyThis,
                    text: busyThis ? '回滚中…' : '一键回滚',
                    onClick: () => void runProposalAction(prop, 'revert'),
                  }) : null,
                  prop.status === 'doc_created' && prop.discussionSessionId && openSession ? el('button', {
                    class: 'wb-btn is-primary is-sm',
                    type: 'button',
                    text: '打开研讨会话 ↗',
                    onClick: () => { openSession(prop.discussionSessionId); closeModal() },
                  }) : null,
                ),
              ),
            )
          }),
        )
        : el('p', { class: 'wb-hint', text: '过去 24 小时未发现需要立刻重构的显著摩擦或规则缺口。' }),
    )

    return el('div', { class: 'wb-dialog is-wide', attrs: { role: 'dialog', 'aria-label': '每日自我强化复盘' }, dataset: { wbRsiModal: 'true' } },
      el('div', { class: 'wb-dialog-head' },
        el('div', { class: 'wb-meta-row' },
          svgIcon(ICONS.sparkle, 15),
          el('h2', { class: 'wb-dialog-title', text: review ? `每日自我强化复盘 · ${review.reviewDay}` : '每日自我强化复盘' }),
        ),
        el('div', { class: 'wb-action-row' },
          el('button', {
            class: 'wb-btn is-subtle is-sm',
            type: 'button',
            disabled: m.running,
            text: m.running ? '复盘中…' : '重新复盘',
            onClick: () => void triggerManualRun(),
          }),
          el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: dismissRsi }, svgIcon(ICONS.close, 14)),
        ),
      ),
      el('div', { class: 'wb-dialog-body' },
        review?.summary ? el('p', { class: 'wb-one-line', text: review.summary }) : null,
        kpis,
        missedBlock,
        proposalsBlock,
      ),
      el('div', { class: 'wb-dialog-foot' },
        m.error
          ? el('span', { class: 'wb-hint', style: { color: 'var(--wb-danger)' }, text: m.error })
          : el('span', { class: 'wb-hint', text: 'A类热生效可一键回滚 · C类仅落盘设计文档并新开独立研讨会话，绝不静默改代码' }),
        el('button', { class: 'wb-btn', type: 'button', text: '关闭', onClick: dismissRsi }),
      ),
    )
  }

  function renderBindingDialog() {
    const binding = state.snapshot?.binding
    const list = arr(state.sessionsList)

    const bindSession = (sessionId) => {
      void api('/binding', {
        method: 'PUT',
        body: { sessionId, expectedRevision: binding?.revision ?? 0 },
      }).then(async () => {
        closeModal()
        await loadState({ silent: true })
        toast(sessionId ? '已绑定' : '已解绑')
      }).catch((err) => {
        if (state.modal?.kind === 'binding') { state.modal.error = err.message; renderModal() }
      })
    }

    const createAndBind = () => {
      void api('/sessions', { method: 'POST', body: { title: '我的工作助理' } })
        .then((res) => bindSession(res.sessionId))
        .catch((err) => {
          if (state.modal?.kind === 'binding') { state.modal.error = err.message; renderModal() }
        })
    }

    const assistantDir = textOf(settings().assistantWorkspacePath || state.snapshot?.capabilities?.assistantWorkspacePath)
    return el('div', { class: 'wb-dialog', attrs: { role: 'dialog', 'aria-label': '绑定主对话' } },
      el('div', { class: 'wb-dialog-head' },
        el('h2', { class: 'wb-dialog-title', text: '主对话' }),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' },
        binding ? el('div', { class: 'wb-banner is-info' },
          el('span', { text: binding.title || binding.sessionId }),
          el('div', { class: 'wb-action-row' },
            openSession ? el('button', { class: 'wb-btn is-sm', type: 'button', text: '打开', onClick: () => { openSession(binding.sessionId); closeModal() } }) : null,
            el('button', { class: 'wb-btn is-danger is-sm', type: 'button', text: '解绑', onClick: () => bindSession(null) }),
          ),
        ) : null,
        el('div', { class: 'wb-section-head' },
          el('button', { class: 'wb-btn is-primary is-sm', type: 'button', onClick: createAndBind }, svgIcon(ICONS.plus, 13), '新建「我的工作助理」'),
          assistantDir ? el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            attrs: { title: assistantDir },
            onClick: () => openSettingsModal('workspace'),
          }, svgIcon(ICONS.shield, 12), assistantDir.split('/').pop() || '专属目录') : null,
        ),
        state.sessionsLoading
          ? el('p', { class: 'wb-hint', text: '加载中…' })
          : list.length
            ? el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              ...list.slice(0, 20).map((s) => el('div', { class: 'wb-claim-item' },
                el('div', { class: 'wb-section-head' },
                  el('div', {},
                    el('strong', { text: s.cwd?.split('/').pop() || s.id }),
                    el('p', { class: 'wb-hint wb-num', text: `${s.id.slice(0, 22)} · ${formatDateTime(s.updatedAt || s.createdAt, tz())}` }),
                  ),
                  el('button', {
                    class: 'wb-btn is-subtle is-sm',
                    type: 'button',
                    disabled: binding?.sessionId === s.id,
                    text: binding?.sessionId === s.id ? '已绑定' : '绑定',
                    onClick: () => bindSession(s.id),
                  }),
                ),
              )),
            )
            : el('p', { class: 'wb-hint', text: '暂无会话' }),
      ),
      el('div', { class: 'wb-dialog-foot' },
        el('span', { class: 'wb-hint', style: { color: state.modal.error ? 'var(--wb-danger)' : undefined }, text: state.modal.error || '' }),
        el('button', { class: 'wb-btn', type: 'button', text: '关闭', onClick: closeModal }),
      ),
    )
  }

  function renderEditorDialog() {
    const m = state.modal
    const d = m.draft
    const isNew = m.mode === 'new-material'
    const isStance = m.mode === 'stance'
    const isMatter = m.mode === 'matter'
    const targetType = isNew ? d.kind : m.object?.targetType

    const titleText = isStance ? '修改看法'
      : isMatter ? '编辑事情'
      : isNew ? `新增${MATERIAL_KINDS[d.kind] ?? '资料'}`
      : `编辑${MATERIAL_KINDS[m.object?.kind] ?? '资料'}`

    const fields = []
    if (isStance) {
      fields.push(el('label', { class: 'wb-field' },
        el('span', { class: 'wb-field-label', text: '看法' }),
        el('textarea', { class: 'wb-textarea', rows: '4', value: d.statement, onInput: (e) => { d.statement = e.target.value } }),
      ))
    } else if (isMatter) {
      fields.push(
        el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: '标题' }),
          el('input', { class: 'wb-input', value: d.title, onInput: (e) => { d.title = e.target.value } }),
        ),
        el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: '摘要' }),
          el('textarea', { class: 'wb-textarea', rows: '4', value: d.summary, onInput: (e) => { d.summary = e.target.value } }),
        ),
      )
    } else {
      if (isNew) {
        fields.push(el('div', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: '类型' }),
          el('div', { class: 'wb-segmented' },
            ...Object.entries(CREATE_MATERIAL_KINDS).map(([k, label]) => el('button', {
              type: 'button',
              text: label,
              attrs: { 'aria-pressed': String(d.kind === k) },
              onClick: () => { d.kind = k; renderModal() },
            })),
          ),
        ))
      }
      const isDirectiveTarget = ['directive', 'rule', 'background', 'material'].includes(targetType)
      const scopeDomains = arr(state.snapshot?.board?.projects)
      const scopeMatters = arr(state.snapshot?.matters).filter((mt) => mt.status !== 'archived')
      const curScope = d.scope === 'global' ? '' : (d.scope || '')
      const knownScopes = new Set(['', ...scopeDomains.map((x) => x.id), ...scopeMatters.map((x) => x.id)])
      fields.push(
        el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: targetType === 'person' ? '姓名' : targetType === 'project' ? '名称' : '标题' }),
          el('input', { class: 'wb-input', value: d.title, onInput: (e) => { d.title = e.target.value } }),
        ),
        targetType === 'person' ? el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: '别名' }),
          el('input', { class: 'wb-input', value: d.aliases, placeholder: '顿号或逗号分隔', onInput: (e) => { d.aliases = e.target.value } }),
        ) : null,
        el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: targetType === 'person' ? '角色' : targetType === 'project' ? '简介' : '内容' }),
          el('textarea', { class: 'wb-textarea', rows: '3', value: d.body, onInput: (e) => { d.body = e.target.value } }),
        ),
        isDirectiveTarget ? el('label', { class: 'wb-field' },
          el('span', { class: 'wb-field-label', text: '适用范围' }),
          el('select', {
            class: 'wb-select',
            attrs: { 'aria-label': '适用范围' },
            onChange: (e) => { d.scope = e.target.value },
          },
            el('option', { value: '', selected: curScope === '', text: '全局适用' }),
            ...scopeDomains.map((dom) => el('option', { value: dom.id, selected: curScope === dom.id, text: `项目：${dom.label}` })),
            ...scopeMatters.map((mt) => el('option', { value: mt.id, selected: curScope === mt.id, text: `事情：${mt.title}` })),
            !knownScopes.has(curScope) ? el('option', { value: curScope, selected: true, text: curScope }) : null,
          ),
        ) : null,
        isDirectiveTarget ? el('div', { class: 'wb-form-row-2' },
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '生效日期（可选）' }),
            el('input', { class: 'wb-input', type: 'date', value: d.validFrom ? d.validFrom.slice(0, 10) : '', onInput: (e) => { d.validFrom = e.target.value } }),
          ),
          el('label', { class: 'wb-field' },
            el('span', { class: 'wb-field-label', text: '失效日期（可选）' }),
            el('input', { class: 'wb-input', type: 'date', value: d.validTo ? d.validTo.slice(0, 10) : '', onInput: (e) => { d.validTo = e.target.value } }),
          ),
        ) : null,
      )
    }

    const save = async () => {
      m.saving = true
      m.error = ''
      renderModal()
      try {
        if (isStance) {
          await api(`/stances/${encodeURIComponent(m.object.id)}`, {
            method: 'PATCH',
            body: { expectedVersion: m.object.version, operationId: opId('st'), statement: d.statement.trim() },
          })
        } else if (isMatter) {
          await api(`/materials/${encodeURIComponent(m.object.id)}`, {
            method: 'PATCH',
            body: { targetType: 'matter', expectedVersion: m.object.version, operationId: opId('mat'), patch: { title: d.title.trim(), summary: d.summary.trim() } },
          })
        } else if (isNew) {
          await api('/materials', {
            method: 'POST',
            body: {
              operationId: opId('new'),
              kind: d.kind,
              title: d.title.trim(),
              body: d.body.trim(),
              scope: d.scope.trim(),
              ...(d.validFrom?.trim() ? { validFrom: d.validFrom.trim() } : {}),
              ...(d.validTo?.trim() ? { validTo: d.validTo.trim() } : {}),
            },
          })
        } else {
          await api(`/materials/${encodeURIComponent(m.object.id)}`, {
            method: 'PATCH',
            body: { targetType: m.object.targetType, expectedVersion: m.object.version, operationId: opId('upd'), patch: materialPatch(m.object, d) },
          })
        }
        const editedMatterId = isMatter ? m.object.id : null
        closeModal()
        await loadState({ silent: true })
        if (state.page === 'memory') await loadGraph({ silent: true })
        if (editedMatterId && state.page === 'matter') await loadMatter(editedMatterId, { silent: true })
        toast('已保存')
      } catch (err) {
        m.saving = false
        m.error = err.message
        renderModal()
      }
    }

    return el('div', { class: 'wb-dialog', attrs: { role: 'dialog', 'aria-label': titleText } },
      el('div', { class: 'wb-dialog-head' },
        el('h2', { class: 'wb-dialog-title', text: titleText }),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' }, ...fields.filter(Boolean)),
      el('div', { class: 'wb-dialog-foot' },
        el('span', { class: 'wb-hint', style: { color: m.error ? 'var(--wb-danger)' : undefined }, text: m.error || '' }),
        el('div', { class: 'wb-action-row' },
          el('button', { class: 'wb-btn', type: 'button', text: '取消', onClick: closeModal }),
          el('button', { class: 'wb-btn is-primary', type: 'button', disabled: m.saving, text: m.saving ? '保存中…' : '保存', onClick: () => void save() }),
        ),
      ),
    )
  }

  function renderGraphDialog() {
    const m = state.modal
    let bodyContent
    if (m.loading) bodyContent = el('p', { class: 'wb-hint', text: '加载中…' })
    else if (m.error) bodyContent = el('p', { class: 'wb-hint', text: m.error })
    else {
      const nodes = arr(m.data?.nodes)
      const edges = arr(m.data?.edges)
      const ns = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(ns, 'svg')
      svg.setAttribute('class', 'wb-graph-svg')
      svg.setAttribute('viewBox', '0 0 560 280')
      const pos = new Map()
      const cx = 280
      const cy = 140
      if (nodes[0]) pos.set(nodes[0].id, { x: cx, y: cy })
      const others = nodes.slice(1)
      others.forEach((n, idx) => {
        const angle = (2 * Math.PI * idx) / Math.max(1, others.length) - Math.PI / 2
        pos.set(n.id, { x: cx + Math.cos(angle) * 165, y: cy + Math.sin(angle) * 95 })
      })
      for (const e of edges) {
        const a = pos.get(e.from)
        const b = pos.get(e.to)
        if (!a || !b) continue
        const line = document.createElementNS(ns, 'line')
        line.setAttribute('x1', String(a.x)); line.setAttribute('y1', String(a.y))
        line.setAttribute('x2', String(b.x)); line.setAttribute('y2', String(b.y))
        line.setAttribute('stroke', 'var(--wb-border-strong)'); line.setAttribute('stroke-width', '1.5')
        svg.append(line)
        const lbl = document.createElementNS(ns, 'text')
        lbl.setAttribute('x', String((a.x + b.x) / 2))
        lbl.setAttribute('y', String((a.y + b.y) / 2 - 4))
        lbl.setAttribute('text-anchor', 'middle')
        lbl.setAttribute('fill', 'var(--wb-ink-3)')
        lbl.setAttribute('font-size', '10')
        lbl.textContent = relationKindLabel(e.kind, 'outgoing')
        svg.append(lbl)
      }
      for (const n of nodes) {
        const p = pos.get(n.id)
        if (!p) continue
        const g = document.createElementNS(ns, 'g')
        const circle = document.createElementNS(ns, 'circle')
        circle.setAttribute('cx', String(p.x)); circle.setAttribute('cy', String(p.y))
        circle.setAttribute('r', n.kind === 'matter' ? '22' : '16')
        circle.setAttribute('fill', n.kind === 'matter' ? 'var(--wb-brand)' : n.kind === 'domain' ? 'var(--wb-auth-meet-fg)' : 'var(--wb-auth-user-fg)')
        circle.setAttribute('opacity', '0.92')
        const label = document.createElementNS(ns, 'text')
        label.setAttribute('x', String(p.x))
        label.setAttribute('y', String(p.y + (n.kind === 'matter' ? 35 : 29)))
        label.setAttribute('text-anchor', 'middle')
        label.setAttribute('fill', 'var(--wb-ink)')
        label.setAttribute('font-size', '11')
        label.setAttribute('font-weight', n.kind === 'matter' ? '600' : '500')
        label.textContent = String(n.label ?? n.id).slice(0, 16)
        g.append(circle, label)
        svg.append(g)
      }
      bodyContent = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        svg,
        el('div', { class: 'wb-section-head' },
          el('div', { class: 'wb-legend' },
            el('span', { class: 'wb-legend-item' }, el('span', { class: 'wb-dot', style: { background: 'var(--wb-brand)' } }), '事情'),
            el('span', { class: 'wb-legend-item' }, el('span', { class: 'wb-dot', style: { background: 'var(--wb-auth-meet-fg)' } }), '项目'),
            el('span', { class: 'wb-legend-item' }, el('span', { class: 'wb-dot', style: { background: 'var(--wb-auth-user-fg)' } }), '人物'),
          ),
          el('span', { class: 'wb-hint wb-num', text: `${nodes.length} 节点 · ${edges.length} 关系` }),
        ),
      )
    }

    return el('div', { class: 'wb-dialog', attrs: { role: 'dialog', 'aria-label': '关系图谱' } },
      el('div', { class: 'wb-dialog-head' },
        el('h2', { class: 'wb-dialog-title', text: m.title || '关系图谱' }),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' }, bodyContent),
      el('div', { class: 'wb-dialog-foot' },
        el('span', {}),
        el('button', { class: 'wb-btn', type: 'button', text: '关闭', onClick: closeModal }),
      ),
    )
  }

  function renderPreviewDialog() {
    const text = bundleText(state.references, { includeMarkers: false })
    return el('div', { class: 'wb-dialog', attrs: { role: 'dialog', 'aria-label': '引用预览' } },
      el('div', { class: 'wb-dialog-head' },
        el('h2', { class: 'wb-dialog-title', text: `引用 · ${state.references.length}` }),
        el('button', { class: 'wb-icon-btn is-sm', type: 'button', attrs: { 'aria-label': '关闭' }, onClick: closeModal }, svgIcon(ICONS.close, 14)),
      ),
      el('div', { class: 'wb-dialog-body' },
        el('pre', { class: 'wb-brief-body', text: text || '' }),
      ),
      el('div', { class: 'wb-dialog-foot' },
        el('button', {
          class: 'wb-btn is-subtle is-sm',
          type: 'button',
          text: '复制',
          onClick: () => navigator.clipboard?.writeText(text).then(() => toast('已复制')).catch(() => toast('复制失败')),
        }),
        el('button', { class: 'wb-btn', type: 'button', text: '关闭', onClick: closeModal }),
      ),
    )
  }

  function renderModal({ resetScroll = false } = {}) {
    if (state.disposed) return
    const nextModalViewKey = state.modal
      ? `${state.modal.kind}:${state.modal.kind === 'settings' ? state.settingsTab : ''}`
      : ''
    const preserveScrollAndFocus = Boolean(
      state.modal
      && !resetScroll
      && lastModalViewKey
      && lastModalViewKey === nextModalViewKey
      && !overlayEl.hidden,
    )
    const savedScrolls = preserveScrollAndFocus ? captureScrollPositions(overlayEl) : []
    const savedFocus = preserveScrollAndFocus ? captureFocusSnapshot(overlayEl) : null

    disposePickers()
    pendingModalMounts = []
    if (!state.modal) {
      lastModalViewKey = ''
      overlayEl.hidden = true
      overlayEl.replaceChildren()
      return
    }
    lastModalViewKey = nextModalViewKey
    overlayEl.hidden = false
    let dialog
    if (state.modal.kind === 'onboarding') dialog = renderOnboardingDialog()
    else if (state.modal.kind === 'settings') dialog = renderSettingsDialog()
    else if (state.modal.kind === 'ops') dialog = renderOpsDialog()
    else if (state.modal.kind === 'rsi') dialog = renderRsiDialog()
    else if (state.modal.kind === 'todo_templates') dialog = renderTodoTemplatesDialog()
    else if (state.modal.kind === 'binding') dialog = renderBindingDialog()
    else if (state.modal.kind === 'editor') dialog = renderEditorDialog()
    else if (state.modal.kind === 'graph') dialog = renderGraphDialog()
    else dialog = renderPreviewDialog()
    overlayEl.replaceChildren(dialog)
    const mounts = pendingModalMounts
    pendingModalMounts = []
    for (const runMount of mounts) runMount()

    if (preserveScrollAndFocus) {
      restoreScrollPositions(overlayEl, savedScrolls)
      if (savedFocus) restoreFocusSnapshot(overlayEl, savedFocus)
      // 二次确认滚动位置，避免子组件挂载或聚焦回流造成回弹
      restoreScrollPositions(overlayEl, savedScrolls)
    }
  }

  // ── 原文划词精确引用 ──

  function onSelectionChange() {
    if (state.disposed) return
    const sel = (typeof shadow.getSelection === 'function' ? shadow.getSelection() : null) ?? document.getSelection?.()
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      pendingSelectionRef = null
      selPopEl.hidden = true
      return
    }
    const text = sel.toString().trim()
    if (text.length < 3 || text.length > 600) {
      pendingSelectionRef = null
      selPopEl.hidden = true
      return
    }
    const anchor = sel.anchorNode
    const baseEl = anchor?.nodeType === 1 ? anchor : anchor?.parentElement
    const fieldNode = baseEl?.closest?.('[data-wb-field]')
    const surfaceNode = (fieldNode ?? baseEl)?.closest?.('[data-wb-surface], [data-wb-region]')
    const targetNode = fieldNode ?? surfaceNode
    if (!targetNode || !surfaceNode || !root.contains(surfaceNode)) {
      pendingSelectionRef = null
      selPopEl.hidden = true
      return
    }
    const fullText = targetNode.textContent ?? ''
    const start = fullText.indexOf(text)
    if (start < 0) { selPopEl.hidden = true; return }
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    const rootRect = root.getBoundingClientRect()
    selPopEl.style.left = `${Math.max(12, Math.min(rootRect.width - 140, rect.left - rootRect.left))}px`
    selPopEl.style.top = `${Math.max(8, rect.top - rootRect.top - 34)}px`
    selPopEl.hidden = false
    const surfaceId = surfaceNode.dataset.wbSurface || surfaceNode.dataset.wbRegion || 'workbench'
    const evId = surfaceNode.dataset.wbEvId || null
    const srcId = surfaceNode.dataset.wbSourceId || null
    const fieldLabel = fieldNode?.dataset?.wbLabel || surfaceNode.dataset.wbLabel || '页面内容'
    const end = start + text.length
    pendingSelectionRef = makeSelectionReference({
      surfaceId,
      title: fieldLabel,
      path: ['工作台', fieldLabel],
      evidenceIds: evId ? [evId] : [],
      sourceId: srcId,
    }, [{
      field: fieldNode?.dataset?.wbField || 'content',
      label: fieldLabel,
      start,
      end,
      exact: text,
      prefix: fullText.slice(Math.max(0, start - 24), start),
      suffix: fullText.slice(end, end + 24),
      before: fullText.slice(Math.max(0, start - 60), start),
      after: fullText.slice(end, end + 60),
    }])
  }

  selPopEl.addEventListener('mousedown', (e) => e.preventDefault())
  selPopEl.addEventListener('click', () => {
    if (pendingSelectionRef) {
      addReference(pendingSelectionRef)
      pendingSelectionRef = null
    }
    selPopEl.hidden = true
    ;(typeof shadow.getSelection === 'function' ? shadow.getSelection() : null)?.removeAllRanges?.()
    document.getSelection?.()?.removeAllRanges?.()
  })

  let pendingOpenSettingsTab = null

  const bridgeUnsubs = bridge ? [
    bridge.subscribe?.('rail', (open) => {
      state.railOpen = Boolean(open)
      renderHeader()
    }),
    bridge.subscribe?.('locate', (ref) => { void locateReference(ref) }),
    bridge.subscribe?.('navigate', (target) => {
      if (!target || typeof target !== 'object') return
      if (target.page === 'today') {
        navigateTo('today', {
          todaySection: target.section || null,
          todayProgressFilter: target.filter || null,
          todoId: target.todoId || null,
          ticketId: target.ticketId || null,
        })
      } else if (target.page === 'tickets') {
        navigateTo('tickets', {
          ticketFilter: target.filter || null,
          ticketWorkspace: target.workspace || null,
          ticketId: target.ticketId || null,
        })
      } else if (target.page) {
        navigateTo(target.page, target)
      }
      if (typeof target.openSettingsTab === 'string' && target.openSettingsTab.trim()) {
        const wantTab = target.openSettingsTab.trim()
        if (state.snapshot) openSettingsModal(wantTab)
        else pendingOpenSettingsTab = wantTab
      }
    }),
    bridge.subscribe?.('memoryChanged', () => {
      void loadState({ silent: true })
      if (state.page === 'memory') void loadGraph({ silent: true })
      if (state.page === 'matter' && state.matterId) void loadMatter(state.matterId, { silent: true })
    }),
  ].filter((fn) => typeof fn === 'function') : []

  overlayEl.addEventListener('click', (e) => {
    if (e.target === overlayEl) {
      if (state.modal?.kind === 'onboarding') dismissOnboarding()
      else closeModal()
    }
  })

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      if (hasOpenNativeMenu()) return
      if (state.modal?.kind === 'onboarding') dismissOnboarding()
      else if (state.modal) closeModal()
      else if (state.liveTranscriptOpen) toggleLiveTranscriptDrawer(false)
      else if (state.searchOpen) { state.searchOpen = false; searchPanelEl.hidden = true }
    } else if ((e.metaKey || e.ctrlKey) && e.key?.toLowerCase() === 'k') {
      e.preventDefault?.()
      headerEl.querySelector?.('.wb-search-input')?.focus?.()
    } else if (state.page === 'tickets' && !state.modal && !['INPUT', 'TEXTAREA', 'SELECT'].includes(String(e.target?.tagName ?? '').toUpperCase())) {
      const k = String(e.key ?? '').toLowerCase()
      const list = ticketItems().filter((t) => (
        state.ticketFilter === 'triage' ? ['waiting_human', 'failed', 'reviewable'].includes(t.status)
          : state.ticketFilter === 'healthy' ? ['working', 'queued'].includes(t.status)
          : state.ticketFilter === 'archived' ? ['done', 'cancelled'].includes(t.status)
          : true
      ))
      if (!list.length) return
      const curIdx = list.findIndex((t) => t.ticketId === state.focusedTicketId)
      if (k === 'j' || k === 'k') {
        e.preventDefault?.()
        const nextIdx = k === 'j'
          ? (curIdx < 0 ? 0 : Math.min(list.length - 1, curIdx + 1))
          : (curIdx <= 0 ? 0 : curIdx - 1)
        state.focusedTicketId = list[nextIdx].ticketId
        renderMain()
      } else if (k === 'x' && curIdx >= 0) {
        e.preventDefault?.()
        const id = list[curIdx].ticketId
        if (state.selectedTickets.has(id)) state.selectedTickets.delete(id)
        else state.selectedTickets.add(id)
        renderMain()
      } else if (k === 'a' && curIdx >= 0 && list[curIdx].status === 'reviewable') {
        e.preventDefault?.()
        void runTicketCommand(list[curIdx].ticketId, { action: 'accept' }, `已验收闭环「${list[curIdx].title}」`)
      } else if (k === 'o' && curIdx >= 0 && list[curIdx].activeSessionId && openSession) {
        e.preventDefault?.()
        openSession(list[curIdx].activeSessionId)
      }
    }
  }
  root.addEventListener('keydown', onKeyDown)
  root.addEventListener('mouseup', (e) => {
    if (e.target === selPopEl) return
    setTimeout(onSelectionChange, 15)
  })

  function renderAll({ reason = 'user' } = {}) {
    renderHeader()
    renderMain({ reason })
  }

  renderAll()
  void loadState().then(() => {
    if (state.disposed) return
    if (pendingOpenSettingsTab) {
      const tab = pendingOpenSettingsTab
      pendingOpenSettingsTab = null
      openSettingsModal(tab)
    }
    void startEventLoop()
  })

  return function dispose() {
    state.disposed = true
    eventAbort?.abort()
    if (searchTimer) clearTimeout(searchTimer)
    if (refSaveTimer) clearTimeout(refSaveTimer)
    if (interactionTimer) clearTimeout(interactionTimer)
    if (toastTimer) clearTimeout(toastTimer)
    if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null }
    for (const u of bridgeUnsubs) { try { u() } catch (err) { void err } }
    try { themeObserver?.disconnect?.() } catch (err) { void err }
    try { themeMediaQuery?.removeEventListener?.('change', syncHostTheme) } catch (err) { void err }
    disposePickers()
    disposeMemoryGraph()
    root.removeEventListener('keydown', onKeyDown)
    host.remove()
  }
}
