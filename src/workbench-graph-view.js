/**
 * workbench-graph-view —— 记忆页全画布交互图谱（Cytoscape.js + dagre / fcose + 滑动 Inspector）。
 *
 * 设计要点：
 *  - 全画布沉浸模式：顶部悬浮控制岛 + 底部轻量时间轴 + 右侧默认折叠的滑动 Inspector 抽屉。
 *  - 多对多关系可视化：项目（Domain）以复合框包裹旗下事情（Matter），人物（Person）与用户设定（Directive）自由连线。
 *  - Focus & Fade：悬停/选中高亮 1-hop 邻域并淡出其余节点至 ~16% 不透明度；双击事情节点直达时间线详情。
 *  - 疑似重复实体对照预览与合并 + 保留手动合并入口（项目/人物）。
 *  - 浏览器内懒加载自包含 vendor bundle（Cytoscape + dagre + fcose）；无 Canvas 的单测环境自动降级为可交互语义画布。
 */

import { formatDateTime, textOf } from './workbench-references.js?v=0.7.4-v2'
import {
  MATERIAL_KINDS,
  claimKindLabel,
  humanizeClaim,
  matterStatusMeta,
  relationKindLabel,
  verificationStateOf,
  workspaceReference,
} from './workbench-workspace-view.js?v=0.8.0-v4'

const arr = (v) => (Array.isArray(v) ? v : [])

function el(tag, opts = {}, ...children) {
  const node = document.createElement(tag)
  if (opts.class) node.className = opts.class
  if (opts.text !== undefined && opts.text !== null) node.textContent = String(opts.text)
  if (opts.type) node.type = opts.type
  if (opts.value !== undefined) node.value = String(opts.value)
  if (opts.placeholder) node.placeholder = opts.placeholder
  if (opts.disabled !== undefined) node.disabled = Boolean(opts.disabled)
  if (opts.selected !== undefined) node.selected = Boolean(opts.selected)
  if (opts.min !== undefined) node.min = String(opts.min)
  if (opts.max !== undefined) node.max = String(opts.max)
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v))
  if (opts.dataset) for (const [k, v] of Object.entries(opts.dataset)) if (v !== undefined && v !== null) node.dataset[k] = String(v)
  if (opts.style) Object.assign(node.style, opts.style)
  if (opts.onClick) node.addEventListener('click', opts.onClick)
  if (opts.onChange) node.addEventListener('change', opts.onChange)
  if (opts.onInput) node.addEventListener('input', opts.onInput)
  if (opts.onKeydown) node.addEventListener('keydown', opts.onKeydown)
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue
    node.append(typeof ch === 'string' ? document.createTextNode(ch) : ch)
  }
  return node
}

const EDGE_LABELS = Object.freeze({
  depends_on: '依赖',
  blocks: '阻塞',
  part_of: '归属',
  participates: '参与',
  responsible_for: '负责',
  causal_outcome: '引发',
  applies_to: '作用于',
})

function canUseCytoscapeCanvas() {
  return typeof window !== 'undefined'
    && typeof HTMLCanvasElement !== 'undefined'
    && typeof getComputedStyle === 'function'
}

let vendorLoaderPromise = null
async function loadGraphLibs() {
  if (!vendorLoaderPromise) {
    vendorLoaderPromise = import('./vendor/workbench-graph-libs.mjs?v=0.7.5-v3')
  }
  return vendorLoaderPromise
}

function normalizeCyColor(raw, fallback) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return fallback
  // Cytoscape 仅接受 #rgb/#rrggbb/rgb()/rgba()，遇到 8 位或 4 位十六进制（如 DSH 透明边框）会判为 invalid 并退回黑/灰
  const hex8 = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(s)
  if (hex8) {
    const a = Number((parseInt(hex8[4], 16) / 255).toFixed(3))
    return `rgba(${parseInt(hex8[1], 16)}, ${parseInt(hex8[2], 16)}, ${parseInt(hex8[3], 16)}, ${a})`
  }
  const hex4 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(s)
  if (hex4) {
    const a = Number((parseInt(hex4[4] + hex4[4], 16) / 255).toFixed(3))
    return `rgba(${parseInt(hex4[1] + hex4[1], 16)}, ${parseInt(hex4[2] + hex4[2], 16)}, ${parseInt(hex4[3] + hex4[3], 16)}, ${a})`
  }
  if (/^(?:#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|rgba?\(.+\))$/u.test(s)) return s
  return fallback
}

function isDarkGraphHost(hostEl) {
  try {
    const shadowHost = hostEl?.getRootNode?.()?.host
    if (shadowHost?.dataset?.theme === 'dark') return true
    if (shadowHost?.dataset?.theme === 'light') return false
    if (typeof document !== 'undefined') {
      if (document.body?.hasAttribute?.('data-ds-dark-theme') || document.documentElement?.hasAttribute?.('data-ds-dark-theme')) return true
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return Boolean(window.matchMedia('(prefers-color-scheme: dark)').matches)
    }
  } catch (err) { void err }
  return false
}

function readThemeTokens(hostEl) {
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle(hostEl) : null
  const dark = isDarkGraphHost(hostEl)
  const pick = (name, lightFallback, darkFallback = lightFallback) =>
    normalizeCyColor(cs?.getPropertyValue?.(name)?.trim(), dark ? darkFallback : lightFallback)
  return {
    bg: pick('--wb-bg', '#f6f7f9', '#151517'),
    surface: pick('--wb-surface', '#ffffff', '#212123'),
    ink: pick('--wb-ink', '#0f1115', '#f9fafb'),
    ink2: pick('--wb-ink-2', '#525866', '#cfd3d6'),
    ink3: pick('--wb-ink-3', '#626976', '#adb2b8'),
    border: pick('--wb-border', '#e2e5ec', 'rgba(255, 255, 255, 0.12)'),
    borderStrong: pick('--wb-border-strong', '#cbd0db', 'rgba(255, 255, 255, 0.18)'),
    brand: pick('--wb-brand', '#2f54eb', '#3563e8'),
    brandSoft: pick('--wb-brand-soft', 'rgba(47, 84, 235, 0.09)', 'rgba(79, 127, 255, 0.16)'),
    contested: pick('--wb-contested', '#c2410c', '#ffa657'),
    contestedBg: pick('--wb-contested-bg', '#fff5ee', 'rgba(234, 88, 12, 0.14)'),
    waiting: pick('--wb-waiting', '#9a4b06', '#fbbf24'),
    waitingBg: pick('--wb-waiting-bg', '#fef7e6', 'rgba(245, 158, 11, 0.14)'),
    verified: pick('--wb-verified', '#157a4c', '#4ade80'),
    personFg: pick('--wb-auth-user-fg', '#0d705c', '#5eead4'),
    personBg: pick('--wb-auth-user-bg', '#e7f6f2', 'rgba(20, 184, 166, 0.16)'),
    directiveFg: pick('--wb-auth-cal-fg', '#2646c7', '#9bb8ff'),
    directiveBg: pick('--wb-auth-cal-bg', '#edf1ff', 'rgba(108, 140, 255, 0.18)'),
  }
}

function buildCytoscapeStyle(t) {
  return [
    {
      selector: 'node[kind = "domain"]',
      style: {
        shape: 'round-rectangle',
        'background-color': t.brand,
        'background-opacity': 0.06,
        'border-color': t.borderStrong,
        'border-width': 1.5,
        'border-style': 'dashed',
        label: 'data(displayLabel)',
        'text-valign': 'top',
        'text-halign': 'center',
        'text-margin-y': -6,
        'font-size': 12,
        'font-weight': 600,
        color: t.ink2,
        padding: '18px',
        'min-width': 110,
        'min-height': 64,
        'text-background-color': t.surface,
        'text-background-opacity': 0.88,
        'text-background-padding': '3px',
        'text-background-shape': 'roundrectangle',
      },
    },
    {
      selector: 'node[kind = "matter"]',
      style: {
        shape: 'round-rectangle',
        width: 'label',
        height: 'label',
        padding: '10px',
        'background-color': t.surface,
        'border-color': t.brand,
        'border-width': 1.8,
        label: 'data(displayLabel)',
        'text-valign': 'center',
        'text-halign': 'center',
        'text-wrap': 'wrap',
        'text-max-width': '164px',
        'font-size': 12,
        'font-weight': 600,
        color: t.ink,
      },
    },
    {
      selector: 'node[kind = "matter"][status = "resolved"]',
      style: {
        'border-color': t.verified,
        'background-opacity': 0.85,
        color: t.ink2,
      },
    },
    {
      selector: 'node[kind = "matter"][status = "waiting"]',
      style: {
        'border-color': t.waiting,
      },
    },
    {
      selector: 'node[kind = "matter"][hasPending = 1]',
      style: {
        'border-style': 'dashed',
        'border-color': t.waiting,
      },
    },
    {
      selector: 'node[kind = "matter"][hasContested = 1]',
      style: {
        'border-color': t.contested,
        'border-width': 2.5,
        'background-color': t.contestedBg,
      },
    },
    {
      selector: 'node[kind = "person"]',
      style: {
        shape: 'ellipse',
        width: 48,
        height: 48,
        'background-color': t.personBg,
        'border-color': t.personFg,
        'border-width': 1.8,
        label: 'data(displayLabel)',
        'text-valign': 'bottom',
        'text-halign': 'center',
        'text-margin-y': 5,
        'font-size': 11.5,
        'font-weight': 600,
        color: t.ink,
        'text-background-color': t.surface,
        'text-background-opacity': 0.85,
        'text-background-padding': '2px',
      },
    },
    {
      selector: 'node[kind = "directive"]',
      style: {
        shape: 'round-tag',
        width: 'label',
        height: 'label',
        padding: '8px',
        'background-color': t.directiveBg,
        'border-color': t.directiveFg,
        'border-width': 1.5,
        label: 'data(displayLabel)',
        'text-valign': 'center',
        'text-halign': 'center',
        'text-wrap': 'wrap',
        'text-max-width': '140px',
        'font-size': 11,
        'font-weight': 600,
        color: t.directiveFg,
      },
    },
    {
      selector: 'edge',
      style: {
        width: 1.5,
        'line-color': t.borderStrong,
        'target-arrow-color': t.borderStrong,
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.8,
        'curve-style': 'bezier',
        label: 'data(displayLabel)',
        'font-size': 10,
        color: t.ink3,
        'text-background-color': t.surface,
        'text-background-opacity': 0.88,
        'text-background-padding': '2px',
        'text-rotation': 'autorotate',
      },
    },
    {
      selector: 'edge[explicit = 0]',
      style: {
        'line-style': 'dashed',
        width: 1.2,
        opacity: 0.72,
      },
    },
    {
      selector: 'edge[kind = "blocks"]',
      style: {
        'line-color': t.contested,
        'target-arrow-color': t.contested,
      },
    },
    {
      selector: 'edge[kind = "applies_to"]',
      style: {
        'line-color': t.directiveFg,
        'target-arrow-color': t.directiveFg,
        'line-style': 'dotted',
      },
    },
    {
      selector: '.wb-dimmed',
      style: {
        opacity: 0.16,
      },
    },
    {
      selector: '.wb-highlighted',
      style: {
        opacity: 1,
        'z-index': 20,
      },
    },
    {
      selector: 'node:selected',
      style: {
        'border-width': 3,
        'border-color': t.brand,
        'overlay-color': t.brand,
        'overlay-opacity': 0.12,
        'overlay-padding': 5,
      },
    },
  ]
}

export function createMemoryGraphView(hostEl, {
  tz = () => 'Asia/Shanghai',
  onOpenMatter = () => {},
  onEditMaterial = () => {},
  onNewMaterial = () => {},
  onArchiveDirective = async () => {},
  onVerdictClaim = async () => {},
  onTogglePin = async () => {},
  onMergeMatters = async () => {},
  onMergeDomains = async () => {},
  onCalibratePerson = async () => {},
  onRemoveRelation = async () => {},
  onAddReference = () => {},
} = {}) {
  const local = {
    graph: null,
    snapshot: null,
    layout: 'dagre', // 'dagre' | 'fcose'
    showKinds: { domain: true, matter: true, person: true, directive: true },
    domainFilter: 'all',
    onlyAttentionIssues: false, // 仅看冲突/待核实
    timePreset: 'all', // 'all' | '7d' | '30d' | 'custom'
    timeSliderRatio: 100, // 0..100 (100 = 全部，越小越靠近最近)
    searchText: '',
    inspector: null, // null | { kind: 'node', id } | { kind: 'edge', id } | { kind: 'duplicates' }
    dismissedDupIds: new Set(),
    manualMergeKind: 'domain', // 'domain' | 'person'
    manualTargetId: '',
    manualSourceId: '',
    pendingFocusNodeId: null,
    disposed: false,
  }

  let cy = null
  let lastElementsSig = ''

  const root = el('div', { class: 'wb-graph-stage', dataset: { wbRegion: 'memory-graph', wbLabel: '记忆关系图谱' } })
  const toolbarHost = el('div', { class: 'wb-graph-island-wrap' })
  const canvasHost = el('div', { class: 'wb-graph-canvas' })
  const fallbackHost = el('div', { class: 'wb-graph-fallback' })
  const timelineHost = el('div', { class: 'wb-graph-timeline-wrap' })
  const inspectorHost = el('aside', { class: 'wb-graph-inspector', attrs: { 'aria-label': '图谱详情检查器' } })
  inspectorHost.hidden = true

  root.append(canvasHost, fallbackHost, toolbarHost, timelineHost, inspectorHost)
  hostEl.replaceChildren(root)

  function nodeById(id) {
    return arr(local.graph?.nodes).find((n) => n.id === id) ?? null
  }

  function edgeById(id) {
    return arr(local.graph?.edges).find((e) => e.id === id) ?? null
  }

  function activeDuplicates() {
    return arr(local.graph?.duplicateCandidates).filter((d) => !local.dismissedDupIds.has(d.id))
  }

  function computeTimeCutoffMs() {
    const nowMs = Date.now()
    if (local.timePreset === '7d') return nowMs - 7 * 86400_000
    if (local.timePreset === '30d') return nowMs - 30 * 86400_000
    if (local.timePreset === 'custom' && local.timeSliderRatio < 100) {
      const times = arr(local.graph?.nodes)
        .map((n) => Date.parse(n.lastActivityAt || n.updatedAt || ''))
        .filter(Number.isFinite)
      if (times.length >= 2) {
        const minT = Math.min(...times)
        const maxT = Math.max(...times)
        const span = Math.max(1, maxT - minT)
        // slider 100 = minT (全部), slider 0 = maxT (仅最新)
        return maxT - (span * local.timeSliderRatio) / 100
      }
    }
    return null
  }

  function computeVisibleSubgraph() {
    const allNodes = arr(local.graph?.nodes)
    const allEdges = arr(local.graph?.edges)
    const cutoff = computeTimeCutoffMs()

    const matchesFilter = (n) => {
      if (!local.showKinds[n.kind]) return false
      if (local.domainFilter !== 'all') {
        if (n.kind === 'domain' && n.id !== local.domainFilter) return false
        if (n.kind === 'matter' && n.domainId !== local.domainFilter) return false
        if (n.kind === 'directive' && n.scopeKind === 'domain' && n.scopeId !== local.domainFilter) return false
      }
      if (local.onlyAttentionIssues) {
        if (n.kind === 'matter') {
          if (!(n.contestedCount > 0 || n.pendingCount > 0)) return false
        } else if (n.kind === 'directive') {
          return false
        }
      }
      if (cutoff !== null && n.kind !== 'domain') {
        const ms = Date.parse(n.lastActivityAt || n.updatedAt || '')
        if (Number.isFinite(ms) && ms < cutoff) return false
      }
      return true
    }

    const keptNodes = allNodes.filter(matchesFilter)
    const keptIds = new Set(keptNodes.map((n) => n.id))

    // 当按 domainFilter 或 onlyAttentionIssues 过滤时，剔除孤立无连接的人物节点与空项目节点
    const visibleEdges = allEdges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target))
    const connectedIds = new Set()
    for (const e of visibleEdges) { connectedIds.add(e.source); connectedIds.add(e.target) }
    const populatedDomainIds = new Set(keptNodes.filter((n) => n.kind === 'matter' && n.parent).map((n) => n.parent))

    const finalNodes = keptNodes.filter((n) => {
      if ((local.domainFilter !== 'all' || local.onlyAttentionIssues) && n.kind === 'person' && !connectedIds.has(n.id)) return false
      if (local.onlyAttentionIssues && n.kind === 'domain' && !populatedDomainIds.has(n.id)) return false
      return true
    })
    const finalIds = new Set(finalNodes.map((n) => n.id))
    const finalEdges = visibleEdges.filter((e) => finalIds.has(e.source) && finalIds.has(e.target))
    return { nodes: finalNodes, edges: finalEdges }
  }

  function applyHighlight(targetEle) {
    if (!cy) return
    cy.batch(() => {
      cy.elements().removeClass('wb-dimmed wb-highlighted')
      if (!targetEle || targetEle.empty?.()) return
      const hood = targetEle.closedNeighborhood ? targetEle.closedNeighborhood() : targetEle
      const parents = hood.parents ? hood.parents() : cy.collection()
      const children = targetEle.isParent?.() ? targetEle.descendants() : cy.collection()
      const focusSet = hood.union(parents).union(children)
      cy.elements().difference(focusSet).addClass('wb-dimmed')
      focusSet.addClass('wb-highlighted')
    })
  }

  function clearHighlight() {
    if (!cy) return
    cy.batch(() => cy.elements().removeClass('wb-dimmed wb-highlighted'))
  }

  function focusNode(nodeId) {
    if (!nodeId) return
    const n = nodeById(nodeId)
    if (!n) {
      local.pendingFocusNodeId = nodeId
      return
    }
    local.pendingFocusNodeId = null
    local.inspector = { kind: 'node', id: nodeId }
    renderInspector()
    if (cy) {
      const ele = cy.getElementById(nodeId)
      if (ele && !ele.empty()) {
        cy.elements().unselect()
        ele.select()
        applyHighlight(ele)
        try {
          cy.animate({ center: { eles: ele }, zoom: Math.max(cy.zoom(), 1.15) }, { duration: 240 })
        } catch (err) { void err }
      }
    }
  }

  function runLayout(name = local.layout) {
    if (!cy) return
    const opts = name === 'fcose'
      ? {
        name: 'fcose',
        quality: 'default',
        randomize: false,
        animate: true,
        animationDuration: 260,
        fit: true,
        padding: 36,
        nodeRepulsion: 5500,
        idealEdgeLength: 105,
        nestingFactor: 0.15,
      }
      : {
        name: 'dagre',
        rankDir: 'LR',
        nodeSep: 42,
        rankSep: 68,
        edgeSep: 18,
        padding: 36,
        animate: true,
        animationDuration: 220,
        fit: true,
      }
    try {
      cy.layout(opts).run()
    } catch (err) {
      void err
      try { cy.layout({ name: 'cose', animate: false, fit: true, padding: 36 }).run() } catch (e2) { void e2 }
    }
  }

  function toCytoscapeElements(sub) {
    const nodeIds = new Set(sub.nodes.map((n) => n.id))
    const eles = []
    for (const n of sub.nodes) {
      const shortLabel = textOf(n.label).length > 26 ? `${textOf(n.label).slice(0, 25)}…` : textOf(n.label)
      const prefix = n.kind === 'matter' && n.pinned ? '★ '
        : n.kind === 'matter' && n.contestedCount > 0 ? '⚡ '
        : ''
      const data = {
        id: n.id,
        kind: n.kind,
        displayLabel: `${prefix}${shortLabel}`,
        status: n.status || 'active',
        hasContested: n.contestedCount > 0 ? 1 : 0,
        hasPending: n.pendingCount > 0 ? 1 : 0,
      }
      if (n.kind === 'matter' && n.parent && nodeIds.has(n.parent)) {
        data.parent = n.parent
      }
      eles.push({ data })
    }
    for (const e of sub.edges) {
      eles.push({
        data: {
          id: e.id,
          source: e.source,
          target: e.target,
          kind: e.kind,
          explicit: e.explicit ? 1 : 0,
          displayLabel: EDGE_LABELS[e.kind] ?? relationKindLabel(e.kind, 'outgoing'),
        },
      })
    }
    return eles
  }

  async function syncCanvas(sub) {
    if (!canUseCytoscapeCanvas()) {
      canvasHost.hidden = true
      fallbackHost.hidden = false
      renderFallbackCanvas(sub)
      return
    }
    canvasHost.hidden = false
    fallbackHost.hidden = true

    const sig = JSON.stringify({
      l: local.layout,
      n: sub.nodes.map((n) => [n.id, n.parent ?? '', n.label, n.status, n.contestedCount ?? 0, n.pendingCount ?? 0, n.pinned ? 1 : 0]),
      e: sub.edges.map((e) => [e.id, e.source, e.target, e.kind]),
    })
    if (cy && sig === lastElementsSig) {
      if (local.pendingFocusNodeId) focusNode(local.pendingFocusNodeId)
      return
    }
    lastElementsSig = sig

    try {
      const { createCytoscape } = await loadGraphLibs()
      if (local.disposed) return
      const elements = toCytoscapeElements(sub)
      const style = buildCytoscapeStyle(readThemeTokens(root))
      if (!cy) {
        cy = createCytoscape({
          container: canvasHost,
          elements,
          style,
          wheelSensitivity: 0.25,
          minZoom: 0.25,
          maxZoom: 2.5,
        })
        cy.on('tap', 'node', (evt) => {
          const id = evt.target.id()
          local.inspector = { kind: 'node', id }
          applyHighlight(evt.target)
          renderInspector()
        })
        cy.on('dbltap', 'node[kind = "matter"]', (evt) => {
          onOpenMatter(evt.target.id())
        })
        cy.on('tap', 'edge', (evt) => {
          const id = evt.target.id()
          local.inspector = { kind: 'edge', id }
          applyHighlight(evt.target)
          renderInspector()
        })
        cy.on('tap', (evt) => {
          if (evt.target === cy) {
            clearHighlight()
            local.inspector = null
            renderInspector()
          }
        })
        cy.on('mouseover', 'node', (evt) => {
          if (!local.inspector || local.inspector.kind === 'duplicates') applyHighlight(evt.target)
        })
        cy.on('mouseout', 'node', () => {
          if (!local.inspector || local.inspector.kind === 'duplicates') clearHighlight()
        })
      } else {
        cy.json({ elements, style })
      }
      runLayout(local.layout)
      if (local.pendingFocusNodeId) {
        setTimeout(() => { if (!local.disposed && local.pendingFocusNodeId) focusNode(local.pendingFocusNodeId) }, 120)
      }
    } catch (err) {
      void err
      canvasHost.hidden = true
      fallbackHost.hidden = false
      renderFallbackCanvas(sub)
    }
  }

  /** 无 Canvas 环境（单测 mini-DOM 或极端受限环境）的可交互语义画布降级。 */
  function renderFallbackCanvas(sub) {
    if (!sub.nodes.length) {
      fallbackHost.replaceChildren(el('div', { class: 'wb-empty', style: { margin: '84px auto', maxWidth: '360px' } },
        el('strong', { text: '当前筛选下暂无图谱节点' }),
        el('span', { class: 'wb-hint', text: '同步会话/录音或点击右上角「新增」补充记忆实体' }),
      ))
      return
    }
    const domains = sub.nodes.filter((n) => n.kind === 'domain')
    const matters = sub.nodes.filter((n) => n.kind === 'matter')
    const people = sub.nodes.filter((n) => n.kind === 'person')
    const directives = sub.nodes.filter((n) => n.kind === 'directive')

    const makeNodePill = (n) => el('button', {
      class: `wb-graph-pill is-${n.kind}${local.inspector?.id === n.id ? ' is-selected' : ''}${n.contestedCount > 0 ? ' is-contested' : ''}`,
      type: 'button',
      dataset: { graphNodeId: n.id, graphNodeKind: n.kind },
      onClick: () => focusNode(n.id),
    },
      el('span', { class: 'wb-graph-pill-title', text: n.label }),
      n.kind === 'matter' && n.contestedCount > 0 ? el('span', { class: 'wb-pill is-contested', text: `${n.contestedCount} 冲突` }) : null,
      n.kind === 'matter' && n.pendingCount > 0 ? el('span', { class: 'wb-pill is-waiting', text: `${n.pendingCount} 待核实` }) : null,
    )

    const groups = []
    for (const dom of domains) {
      const children = matters.filter((m) => m.parent === dom.id)
      groups.push(el('div', { class: 'wb-graph-compound-box', dataset: { graphNodeId: dom.id } },
        el('div', { class: 'wb-graph-compound-head' },
          makeNodePill(dom),
          el('span', { class: 'wb-hint wb-num', text: `${children.length} 件事情` }),
        ),
        children.length ? el('div', { class: 'wb-graph-pill-wrap' }, ...children.map(makeNodePill)) : null,
      ))
    }
    const orphanMatters = matters.filter((m) => !m.parent)
    if (orphanMatters.length) {
      groups.push(el('div', { class: 'wb-graph-compound-box' },
        el('span', { class: 'wb-hint', text: '未归类事情' }),
        el('div', { class: 'wb-graph-pill-wrap' }, ...orphanMatters.map(makeNodePill)),
      ))
    }
    if (people.length) {
      groups.push(el('div', { class: 'wb-graph-compound-box' },
        el('span', { class: 'wb-hint', text: `人物 · ${people.length}` }),
        el('div', { class: 'wb-graph-pill-wrap' }, ...people.map(makeNodePill)),
      ))
    }
    if (directives.length) {
      groups.push(el('div', { class: 'wb-graph-compound-box' },
        el('span', { class: 'wb-hint', text: `用户设定 · ${directives.length}` }),
        el('div', { class: 'wb-graph-pill-wrap' }, ...directives.map(makeNodePill)),
      ))
    }

    fallbackHost.replaceChildren(el('div', { class: 'wb-graph-fallback-inner' }, ...groups))
  }

  function renderToolbar() {
    const g = local.graph
    const stats = g?.stats ?? { domains: 0, matters: 0, people: 0, directives: 0, edges: 0, duplicates: 0 }
    const domains = arr(g?.nodes).filter((n) => n.kind === 'domain')
    const dups = activeDuplicates()
    const q = local.searchText.trim().toLowerCase()
    const matches = q
      ? arr(g?.nodes).filter((n) => `${n.label} ${(n.aliases ?? []).join(' ')} ${n.summary ?? ''} ${n.body ?? ''}`.toLowerCase().includes(q)).slice(0, 8)
      : []

    const searchBox = el('div', { class: 'wb-graph-search-box' },
      el('input', {
        class: 'wb-input wb-graph-search-input',
        type: 'search',
        value: local.searchText,
        placeholder: '搜索节点…',
        attrs: { 'aria-label': '搜索记忆图谱节点' },
        onInput: (e) => { local.searchText = e.target.value; renderToolbar() },
        onKeydown: (e) => {
          if (e.key === 'Enter' && matches[0]) {
            local.searchText = ''
            renderToolbar()
            focusNode(matches[0].id)
          }
        },
      }),
      matches.length ? el('div', { class: 'wb-graph-search-pop' },
        ...matches.map((n) => el('button', {
          class: 'wb-graph-search-hit',
          type: 'button',
          onClick: () => {
            local.searchText = ''
            renderToolbar()
            focusNode(n.id)
          },
        },
          el('span', { class: 'wb-pill', text: n.kind === 'domain' ? '项目' : n.kind === 'matter' ? '事情' : n.kind === 'person' ? '人物' : '设定' }),
          el('span', { text: n.label }),
        )),
      ) : null,
    )

    const island = el('div', { class: 'wb-graph-island' },
      el('div', { class: 'wb-graph-island-group' },
        ...[
          ['domain', `项目 ${stats.domains}`],
          ['matter', `事情 ${stats.matters}`],
          ['person', `人物 ${stats.people}`],
          ['directive', `设定 ${stats.directives}`],
        ].map(([k, label]) => el('button', {
          class: 'wb-chip',
          type: 'button',
          text: label,
          attrs: { 'aria-pressed': String(Boolean(local.showKinds[k])) },
          onClick: () => { local.showKinds[k] = !local.showKinds[k]; renderAll() },
        })),
        domains.length ? el('select', {
          class: `wb-select-pill${local.domainFilter !== 'all' ? ' is-filtered' : ''}`,
          attrs: { 'aria-label': '按项目筛选图谱' },
          onChange: (e) => { local.domainFilter = e.target.value; renderAll() },
        },
          el('option', { value: 'all', selected: local.domainFilter === 'all', text: '全部项目' }),
          ...domains.map((d) => el('option', { value: d.id, selected: local.domainFilter === d.id, text: d.label })),
        ) : null,
        el('button', {
          class: 'wb-chip is-conflict',
          type: 'button',
          text: '冲突/待核实',
          attrs: { 'aria-pressed': String(local.onlyAttentionIssues) },
          onClick: () => { local.onlyAttentionIssues = !local.onlyAttentionIssues; renderAll() },
        }),
      ),
      el('div', { class: 'wb-graph-island-group' },
        searchBox,
        el('div', { class: 'wb-segmented' },
          el('button', {
            type: 'button',
            text: '层级',
            attrs: { 'aria-pressed': String(local.layout === 'dagre') },
            onClick: () => { local.layout = 'dagre'; renderToolbar(); runLayout('dagre') },
          }),
          el('button', {
            type: 'button',
            text: '聚簇',
            attrs: { 'aria-pressed': String(local.layout === 'fcose') },
            onClick: () => { local.layout = 'fcose'; renderToolbar(); runLayout('fcose') },
          }),
        ),
        el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          text: '适应',
          attrs: { title: '缩放适应全部节点' },
          onClick: () => { try { cy?.fit?.(undefined, 36) } catch (err) { void err } },
        }),
        el('button', {
          class: `wb-btn is-sm${dups.length ? ' is-warn' : ''}`,
          type: 'button',
          text: dups.length ? `疑似重复 ${dups.length}` : '合并实体',
          attrs: { 'aria-pressed': String(local.inspector?.kind === 'duplicates') },
          onClick: () => {
            local.inspector = local.inspector?.kind === 'duplicates' ? null : { kind: 'duplicates' }
            renderToolbar()
            renderInspector()
          },
        }),
        el('button', {
          class: 'wb-btn is-primary is-sm',
          type: 'button',
          text: '+ 新增',
          onClick: () => onNewMaterial('directive'),
        }),
      ),
    )

    toolbarHost.replaceChildren(island)
  }

  function renderTimeline() {
    const bar = el('div', { class: 'wb-graph-timeline' },
      el('div', { class: 'wb-segmented' },
        ...[
          ['all', '全部时间'],
          ['7d', '近 7 天'],
          ['30d', '近 30 天'],
        ].map(([id, label]) => el('button', {
          type: 'button',
          text: label,
          attrs: { 'aria-pressed': String(local.timePreset === id) },
          onClick: () => {
            local.timePreset = id
            if (id === 'all') local.timeSliderRatio = 100
            renderAll()
          },
        })),
      ),
      el('label', { class: 'wb-graph-slider-wrap' },
        el('span', { class: 'wb-hint', text: '时间滑块' }),
        el('input', {
          type: 'range',
          min: '5',
          max: '100',
          value: String(local.timeSliderRatio),
          attrs: { 'aria-label': '按最近活跃时间过滤图谱节点' },
          onInput: (e) => {
            local.timePreset = Number(e.target.value) >= 100 ? 'all' : 'custom'
            local.timeSliderRatio = Number(e.target.value)
            renderAll()
          },
        }),
      ),
      el('span', {
        class: 'wb-hint wb-num',
        text: `${arr(local.graph?.nodes).length} 节点 · ${arr(local.graph?.edges).length} 关系`,
      }),
    )
    timelineHost.replaceChildren(bar)
  }

  function renderQuotes(quotes) {
    const list = arr(quotes).filter((q) => textOf(q?.quote))
    if (!list.length) return null
    return el('div', { class: 'wb-inspector-section' },
      el('span', { class: 'wb-entity-heading', text: `原始依据 · ${list.length}` }),
      ...list.slice(0, 4).map((q) => el('blockquote', { class: 'wb-quote' },
        el('span', { text: q.quote }),
        q.occurredAt ? el('span', { class: 'wb-hint wb-num', style: { display: 'block', marginTop: '3px' }, text: formatDateTime(q.occurredAt, tz()) }) : null,
      )),
    )
  }

  function renderNodeInspector(node) {
    const kindLabel = node.kind === 'domain' ? '项目'
      : node.kind === 'matter' ? '事情'
      : node.kind === 'person' ? '人物'
      : (MATERIAL_KINDS[node.claimKind] ?? '设定')

    const refPayload = () => workspaceReference(
      node.kind === 'domain' ? 'project' : node.kind === 'directive' ? 'material' : node.kind,
      {
        id: node.id,
        title: node.label,
        summary: node.summary || node.definition || node.body || '',
        version: node.version,
        evidenceIds: arr(node.sampleQuotes).map((q) => q.eventId).filter(Boolean),
      },
      { path: ['记忆图谱'] },
    )

    const head = el('div', { class: 'wb-inspector-head' },
      el('div', { class: 'wb-meta-row' },
        el('span', { class: 'wb-pill is-brand', text: kindLabel }),
        node.kind === 'matter' ? el('span', { class: 'wb-pill', text: matterStatusMeta(node.status).label }) : null,
      ),
      el('button', {
        class: 'wb-icon-btn is-sm',
        type: 'button',
        text: '✕',
        attrs: { 'aria-label': '关闭详情' },
        onClick: () => { local.inspector = null; clearHighlight(); renderInspector() },
      }),
    )

    const body = [
      el('h3', { class: 'wb-inspector-title', text: node.label }),
    ]

    if (node.kind === 'matter') {
      if (node.domainName) body.push(el('p', { class: 'wb-hint', text: `所属项目：${node.domainName}` }))
      if (node.oneLine || node.summary) body.push(el('p', { class: 'wb-one-line', text: node.oneLine || node.summary }))
      body.push(el('div', { class: 'wb-action-row' },
        el('button', { class: 'wb-btn is-primary is-sm', type: 'button', text: '打开事情详情', onClick: () => onOpenMatter(node.id) }),
        el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          text: node.pinned ? '取消置顶' : '置顶关注',
          onClick: () => void onTogglePin(node.id, !node.pinned),
        }),
        el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '引用', onClick: () => onAddReference(refPayload()) }),
      ))

      const claims = arr(node.claims)
      if (claims.length) {
        body.push(el('div', { class: 'wb-inspector-section' },
          el('span', { class: 'wb-entity-heading', text: `关键断言 · ${claims.length}` }),
          ...claims.slice(0, 8).map((c) => {
            const h = humanizeClaim(c)
            const v = verificationStateOf(c)
            return el('div', { class: `wb-claim-item${v.state === 'pending_verify' ? ' is-pending-verify' : ''}` },
              el('div', { class: 'wb-meta-row' },
                el('span', { class: 'wb-pill', text: claimKindLabel(c.claimKind) }),
                el('span', { class: `wb-pill is-${v.tone === 'verified' ? 'verified' : v.tone === 'contested' ? 'contested' : 'waiting'}`, text: v.label }),
              ),
              el('div', { text: h.label ? `${h.label}：${h.text}` : h.text }),
              v.state === 'pending_verify' ? el('div', { class: 'wb-action-row' },
                el('button', { class: 'wb-btn is-subtle is-sm', type: 'button', text: '确认', onClick: () => void onVerdictClaim(c.claimId, 'verify', node.id) }),
                el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '否定', onClick: () => void onVerdictClaim(c.claimId, 'negate', node.id) }),
              ) : null,
            )
          }),
        ))
      }
      body.push(renderQuotes(node.sampleQuotes))
    } else if (node.kind === 'person') {
      if (arr(node.aliases).length) {
        body.push(el('div', { class: 'wb-meta-row' },
          el('span', { class: 'wb-hint', text: '别名：' }),
          ...arr(node.aliases).map((a) => el('span', { class: 'wb-pill', text: a })),
        ))
      }
      if (node.summary) body.push(el('p', { class: 'wb-one-line', text: node.summary }))
      body.push(el('div', { class: 'wb-action-row' },
        el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          text: '编辑',
          onClick: () => onEditMaterial({ id: node.id, targetType: 'person', kind: 'person', title: node.label, body: node.summary || '', aliases: node.aliases, version: node.version }),
        }),
        el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '引用', onClick: () => onAddReference(refPayload()) }),
      ))
      const linkedMatters = arr(node.matterIds).map((id) => nodeById(id)).filter(Boolean)
      if (linkedMatters.length) {
        body.push(el('div', { class: 'wb-inspector-section' },
          el('span', { class: 'wb-entity-heading', text: `参与事情 · ${linkedMatters.length}` }),
          ...linkedMatters.map((m) => el('button', {
            class: 'wb-related-row is-clickable',
            type: 'button',
            onClick: () => onOpenMatter(m.id),
          }, el('span', { class: 'wb-related-title', text: m.label }))),
        ))
      }
      body.push(renderQuotes(node.sampleQuotes))
    } else if (node.kind === 'domain') {
      if (node.definition) body.push(el('p', { class: 'wb-one-line', text: node.definition }))
      body.push(el('div', { class: 'wb-action-row' },
        el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          text: '编辑',
          onClick: () => onEditMaterial({ id: node.id, targetType: 'project', kind: 'project', title: node.label, body: node.definition || '', version: node.version }),
        }),
        el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '引用', onClick: () => onAddReference(refPayload()) }),
      ))
      const children = arr(local.graph?.nodes).filter((n) => n.kind === 'matter' && n.domainId === node.id)
      if (children.length) {
        body.push(el('div', { class: 'wb-inspector-section' },
          el('span', { class: 'wb-entity-heading', text: `旗下事情 · ${children.length}` }),
          ...children.map((m) => el('button', {
            class: 'wb-related-row is-clickable',
            type: 'button',
            onClick: () => onOpenMatter(m.id),
          }, el('span', { class: 'wb-related-title', text: m.label }))),
        ))
      }
      body.push(renderQuotes(node.sampleQuotes))
    } else if (node.kind === 'directive') {
      body.push(el('div', { class: 'wb-meta-row' },
        el('span', { class: 'wb-pill', text: node.conditionText || (node.scopeKind === 'global' ? '全局适用' : node.scopeId) }),
        (node.validFrom || node.validTo) ? el('span', { class: 'wb-pill wb-num', text: `${node.validFrom ? node.validFrom.slice(0, 10) : '不限'} ~ ${node.validTo ? node.validTo.slice(0, 10) : '长期'}` }) : null,
      ))
      body.push(el('p', { class: 'wb-one-line', text: node.body }))
      body.push(el('div', { class: 'wb-action-row' },
        el('button', {
          class: 'wb-btn is-sm',
          type: 'button',
          text: '编辑',
          onClick: () => onEditMaterial({
            id: node.id,
            targetType: 'material',
            kind: node.claimKind,
            title: node.label,
            body: node.body,
            scope: node.scopeKind === 'global' ? '' : node.scopeId,
            validFrom: node.validFrom || '',
            validTo: node.validTo || '',
            version: node.version,
          }),
        }),
        el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '归档', onClick: () => void onArchiveDirective(node) }),
        el('button', { class: 'wb-btn is-ghost is-sm', type: 'button', text: '引用', onClick: () => onAddReference(refPayload()) }),
      ))
    }

    return [head, el('div', { class: 'wb-inspector-body' }, ...body.filter(Boolean))]
  }

  function renderEdgeInspector(edge) {
    const src = nodeById(edge.source)
    const tgt = nodeById(edge.target)
    const relLabel = EDGE_LABELS[edge.kind] ?? relationKindLabel(edge.kind, 'outgoing')
    const head = el('div', { class: 'wb-inspector-head' },
      el('span', { class: 'wb-pill is-brand', text: `关系 · ${relLabel}` }),
      el('button', {
        class: 'wb-icon-btn is-sm',
        type: 'button',
        text: '✕',
        attrs: { 'aria-label': '关闭详情' },
        onClick: () => { local.inspector = null; clearHighlight(); renderInspector() },
      }),
    )
    const body = el('div', { class: 'wb-inspector-body' },
      el('div', { class: 'wb-meta-row' },
        src ? el('button', { class: 'wb-btn is-subtle is-sm', type: 'button', text: src.label, onClick: () => focusNode(src.id) }) : null,
        el('span', { class: 'wb-hint', text: `— ${relLabel} →` }),
        tgt ? el('button', { class: 'wb-btn is-subtle is-sm', type: 'button', text: tgt.label, onClick: () => focusNode(tgt.id) }) : null,
      ),
      edge.explicit ? null : el('p', { class: 'wb-hint', text: '此连线基于共同来源自动推导' }),
      renderQuotes(edge.evidence),
      edge.explicit ? el('div', { class: 'wb-action-row' },
        el('button', {
          class: 'wb-btn is-danger is-sm',
          type: 'button',
          text: '移除此关系',
          onClick: () => void onRemoveRelation(edge.id).then(() => { local.inspector = null; renderInspector() }),
        }),
      ) : null,
    )
    return [head, body]
  }

  function renderDuplicatesInspector() {
    const dups = activeDuplicates()
    const domains = arr(local.graph?.nodes).filter((n) => n.kind === 'domain')
    const people = arr(local.graph?.nodes).filter((n) => n.kind === 'person')

    const head = el('div', { class: 'wb-inspector-head' },
      el('span', { class: 'wb-section-title', text: `重复实体整理 · ${dups.length}` }),
      el('button', {
        class: 'wb-icon-btn is-sm',
        type: 'button',
        text: '✕',
        attrs: { 'aria-label': '关闭重复检查器' },
        onClick: () => { local.inspector = null; renderToolbar(); renderInspector() },
      }),
    )

    const cards = dups.length
      ? dups.map((cand) => el('div', { class: 'wb-dup-card' },
        el('div', { class: 'wb-meta-row' },
          el('span', { class: 'wb-pill is-waiting', text: cand.entityKind === 'person' ? '人物' : cand.entityKind === 'domain' ? '项目' : '事情' }),
          el('span', { class: 'wb-hint', text: cand.reason }),
        ),
        el('div', { class: 'wb-dup-compare' },
          el('div', { class: 'wb-dup-side' },
            el('strong', { text: cand.left.label }),
            cand.left.aliases?.length ? el('span', { class: 'wb-hint', text: `别名：${cand.left.aliases.join('、')}` }) : null,
            cand.left.summary ? el('span', { class: 'wb-hint wb-clamp-2', text: cand.left.summary }) : null,
            cand.left.sampleQuote ? el('span', { class: 'wb-hint wb-clamp-2', text: `“${cand.left.sampleQuote}”` }) : null,
          ),
          el('div', { class: 'wb-dup-side' },
            el('strong', { text: cand.right.label }),
            cand.right.aliases?.length ? el('span', { class: 'wb-hint', text: `别名：${cand.right.aliases.join('、')}` }) : null,
            cand.right.summary ? el('span', { class: 'wb-hint wb-clamp-2', text: cand.right.summary }) : null,
            cand.right.sampleQuote ? el('span', { class: 'wb-hint wb-clamp-2', text: `“${cand.right.sampleQuote}”` }) : null,
          ),
        ),
        el('div', { class: 'wb-action-row' },
          el('button', {
            class: 'wb-btn is-primary is-sm',
            type: 'button',
            text: '合并',
            onClick: () => {
              if (cand.entityKind === 'matter') void onMergeMatters(cand.left.id, [cand.right.id])
              else if (cand.entityKind === 'domain') void onMergeDomains(cand.left.id, [cand.right.id])
              else void onCalibratePerson(cand.left, cand.right, 'same')
            },
          }),
          el('button', {
            class: 'wb-btn is-ghost is-sm',
            type: 'button',
            text: '不是同一个',
            onClick: () => {
              if (cand.entityKind === 'person') {
                void onCalibratePerson(cand.left, cand.right, 'different')
              } else {
                local.dismissedDupIds.add(cand.id)
                renderToolbar()
                renderInspector()
              }
            },
          }),
        ),
      ))
      : [el('p', { class: 'wb-hint', text: '暂未发现高置信度重复实体，可在下方手动合并。' })]

    // 手动合并任意两个项目 / 人物（保持向后兼容与高级整理能力）
    const pool = local.manualMergeKind === 'person' ? people : domains
    const targetSel = el('select', {
      class: 'wb-select',
      attrs: { 'aria-label': local.manualMergeKind === 'person' ? '保留主人物' : '合并后保留的主领域' },
      onChange: (e) => { local.manualTargetId = e.target.value },
    },
      el('option', { value: '', text: local.manualMergeKind === 'person' ? '保留主人物…' : '保留主项目…' }),
      ...pool.map((x) => el('option', { value: x.id, selected: local.manualTargetId === x.id, text: x.label })),
    )
    const sourceSel = el('select', {
      class: 'wb-select',
      attrs: { 'aria-label': local.manualMergeKind === 'person' ? '并入人物' : '并入并归档的重复领域' },
      onChange: (e) => { local.manualSourceId = e.target.value },
    },
      el('option', { value: '', text: local.manualMergeKind === 'person' ? '并入人物…' : '并入项目…' }),
      ...pool.map((x) => el('option', { value: x.id, selected: local.manualSourceId === x.id, text: x.label })),
    )

    const manualBox = el('div', { class: 'wb-inspector-section' },
      el('div', { class: 'wb-section-head' },
        el('span', { class: 'wb-entity-heading', text: '手动合并实体' }),
        el('div', { class: 'wb-segmented' },
          el('button', {
            type: 'button',
            text: '项目',
            attrs: { 'aria-pressed': String(local.manualMergeKind === 'domain') },
            onClick: () => { local.manualMergeKind = 'domain'; local.manualTargetId = ''; local.manualSourceId = ''; renderInspector() },
          }),
          el('button', {
            type: 'button',
            text: '人物',
            attrs: { 'aria-pressed': String(local.manualMergeKind === 'person') },
            onClick: () => { local.manualMergeKind = 'person'; local.manualTargetId = ''; local.manualSourceId = ''; renderInspector() },
          }),
        ),
      ),
      targetSel,
      sourceSel,
      el('button', {
        class: 'wb-btn is-primary is-sm',
        type: 'button',
        text: '确认合并',
        onClick: () => {
          if (!local.manualTargetId || !local.manualSourceId || local.manualTargetId === local.manualSourceId) return
          if (local.manualMergeKind === 'domain') {
            void onMergeDomains(local.manualTargetId, [local.manualSourceId]).then(() => {
              local.manualTargetId = ''
              local.manualSourceId = ''
            })
          } else {
            const left = people.find((p) => p.id === local.manualTargetId)
            const right = people.find((p) => p.id === local.manualSourceId)
            if (left && right) {
              void onCalibratePerson(left, right, 'same').then(() => {
                local.manualTargetId = ''
                local.manualSourceId = ''
              })
            }
          }
        },
      }),
    )

    return [head, el('div', { class: 'wb-inspector-body' }, ...cards, manualBox)]
  }

  function renderInspector() {
    if (!local.inspector) {
      inspectorHost.hidden = true
      inspectorHost.replaceChildren()
      return
    }
    let content = null
    if (local.inspector.kind === 'duplicates') {
      content = renderDuplicatesInspector()
    } else if (local.inspector.kind === 'node') {
      const n = nodeById(local.inspector.id)
      content = n ? renderNodeInspector(n) : null
    } else if (local.inspector.kind === 'edge') {
      const e = edgeById(local.inspector.id)
      content = e ? renderEdgeInspector(e) : null
    }
    if (!content) {
      local.inspector = null
      inspectorHost.hidden = true
      inspectorHost.replaceChildren()
      return
    }
    inspectorHost.hidden = false
    inspectorHost.replaceChildren(...content)
  }

  function renderAll() {
    if (local.disposed) return
    renderToolbar()
    renderTimeline()
    const sub = computeVisibleSubgraph()
    void syncCanvas(sub)
    renderInspector()
  }

  return {
    update({ graph, snapshot, focusNodeId = null } = {}) {
      local.graph = graph ?? local.graph
      local.snapshot = snapshot ?? local.snapshot
      if (focusNodeId) local.pendingFocusNodeId = focusNodeId
      renderAll()
      if (local.pendingFocusNodeId && nodeById(local.pendingFocusNodeId)) {
        focusNode(local.pendingFocusNodeId)
      }
    },
    focusNode,
    refreshTheme() {
      if (cy) {
        try { cy.style(buildCytoscapeStyle(readThemeTokens(root))) } catch (err) { void err }
      }
    },
    dispose() {
      local.disposed = true
      try { cy?.destroy?.() } catch (err) { void err }
      cy = null
      root.remove()
    },
  }
}
