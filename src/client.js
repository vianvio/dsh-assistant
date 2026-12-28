/**
 * dsh-assistant 客户端：注册独立工作台、宠物设置与会话导航。
 * 工作台业务视图按需从同源资源加载，使用隔离样式与容器尺寸布局。
 * 原生宠物仍通过已有命令/可见性通道与 DSH 对接。
 */

window.__ModuleLoader__.load({
  id: 'dsh-assistant',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { useEffect, useRef, useState } = React
    let createPortal = null
    try { createPortal = require('react-dom')?.createPortal ?? null } catch (err) { void err }
    let UIPrimitives = null
    try { UIPrimitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch (err) { void err }
    if (!UIPrimitives) {
      try { UIPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client') } catch (err) { void err }
    }

    /**
     * Cordis 4.2（DSH 0.3.0）禁止通过字符串属性代理读取未在 `inject` 中声明的服务：
     * 只要 `ctx.get` 是函数，仅通过 `ctx.get(name)` 安全探测，绝不回落到 `ctx[name]`。
     * 同时配合非阻塞的 `ctx.inject(['sessions' | 'workspaces' | 'layout'])` 缓存真实服务实例。
     */
    const injectedClientServices = new Map()
    function readClientService(ctx, name) {
      if (typeof name !== 'string' || !name) return undefined
      if (ctx) {
        const direct = typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
        if (direct !== undefined) return direct
      }
      return injectedClientServices.get(name)
    }

    function resolveSciverseHostWindow() {
      const candidates = []
      if (typeof window !== 'undefined' && window) candidates.push(window)
      try {
        if (typeof window !== 'undefined' && window.parent && window.parent !== window) candidates.push(window.parent)
      } catch (err) { void err }
      try {
        if (typeof window !== 'undefined' && window.top && !candidates.includes(window.top)) candidates.push(window.top)
      } catch (err) { void err }
      for (const win of candidates) {
        try {
          if (win && (win.sciverseNativeMesh || typeof win.sciverseMeshRequest === 'function' || win.sciverseSessions || win.sciverseProduct || typeof win.__SCIVERSE_OPEN_SESSION__ === 'function')) {
            return win
          }
        } catch (err) { void err }
      }
      return candidates[0] ?? null
    }

    function detectCurrentBrowserOs() {
      try {
        const p = String(typeof navigator !== 'undefined' ? (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '') : '').toLowerCase()
        if (!p) return ''
        if (p.includes('win')) return 'Windows'
        if (p.includes('mac') || p.includes('darwin')) return 'macOS'
        if (p.includes('linux')) return 'Linux'
      } catch (err) { void err }
      return ''
    }

    const WORKBENCH_API = '/plugins/dsh-assistant/workbench'
    const PET_REMOTE_TASKS_API = '/plugins/dsh-assistant/config/remote-tasks'
    const RAIL_WIDTH_KEY = 'dsh-assistant.railWidth'
    const WB_REF_RE = /@wb\[([a-zA-Z0-9_-]+)\|([^|\]]+)\|([^\]]+)\]/gu

    function createWorkbenchBridge() {
      let sessionId = null
      let sessionCwd = null
      let assistantSessions = []
      let remoteAssistantSessions = []
      let remoteHiddenProjectIds = []
      let remoteHiddenSessionIds = []
      const remoteTaskSessions = new Map()
      let remoteSyncSig = ''
      let references = []
      let pickerActive = false
      let railOpen = true
      let ticketsSnapshot = null
      let pendingNavigate = null
      let hiddenWorkspacePolicy = null
      let hiddenWorkspacePolicySig = ''
      const pendingTokens = []
      const listeners = {
        session: new Set(),
        sessionCwd: new Set(),
        assistantSessions: new Set(),
        hiddenWorkspacePolicy: new Set(),
        refs: new Set(),
        picker: new Set(),
        rail: new Set(),
        locate: new Set(),
        memoryChanged: new Set(),
        tickets: new Set(),
        navigate: new Set(),
      }
      const emit = (kind, payload) => {
        for (const fn of [...(listeners[kind] ?? [])]) {
          try { fn(payload) } catch (err) { console.warn('[dsh-assistant] bridge listener error:', err) }
        }
      }
      const mergeUnifiedAssistantSessions = () => {
        const keep = (item) => Boolean(item?.sessionId) && !isExcludedAssistantSessionItem(item, hiddenWorkspacePolicy)
        const baseList = assistantSessions.filter(keep)
        const remoteList = remoteAssistantSessions.filter(keep)
        if (!remoteList.length) return baseList
        const byId = new Map()
        const out = []
        for (const item of baseList) {
          if (!item?.sessionId) continue
          const remoteMatch = remoteList.find((r) => r.sessionId === item.sessionId)
          const merged = remoteMatch && item.remoteMachine
            ? { ...remoteMatch, ...item, sciverseSession: item.sciverseSession ?? remoteMatch.sciverseSession }
            : item
          byId.set(item.sessionId, merged)
          out.push(merged)
        }
        for (const remote of remoteList) {
          if (!remote?.sessionId || byId.has(remote.sessionId)) continue
          byId.set(remote.sessionId, remote)
          out.push(remote)
        }
        return out
      }
      return {
        getSessionId: () => sessionId,
        setSessionId(next) {
          const val = next ? String(next) : null
          if (sessionId === val) return
          sessionId = val
          emit('session', sessionId)
        },
        getSessionCwd: () => sessionCwd,
        setSessionCwd(next) {
          const val = next ? String(next).trim() : null
          if (sessionCwd === val) return
          sessionCwd = val
          emit('sessionCwd', sessionCwd)
        },
        getAssistantSessions: () => mergeUnifiedAssistantSessions(),
        setAssistantSessions(next) {
          assistantSessions = Array.isArray(next) ? next : []
          emit('assistantSessions', mergeUnifiedAssistantSessions())
        },
        getRemoteAssistantSessions: () => remoteAssistantSessions,
        getRemoteAssistantSession(sid) {
          if (!sid) return null
          const clean = String(sid)
          return remoteAssistantSessions.find((item) => item?.sessionId === clean)
            ?? assistantSessions.find((item) => item?.sessionId === clean && item?.remoteMachine)
            ?? remoteTaskSessions.get(clean)
            ?? null
        },
        rememberRemoteTaskSessions(tasks = []) {
          if (!Array.isArray(tasks)) return
          for (const item of tasks) {
            const sid = String(item?.sessionId ?? '').trim()
            if (!sid || !item?.sciverseSession) continue
            if (remoteTaskSessions.has(sid)) remoteTaskSessions.delete(sid)
            remoteTaskSessions.set(sid, { ...item, remoteMachine: true })
            if (remoteTaskSessions.size > 120) {
              const oldest = remoteTaskSessions.keys().next().value
              if (oldest) remoteTaskSessions.delete(oldest)
            }
          }
        },
        getRemoteHiddenProjectIds: () => remoteHiddenProjectIds,
        getRemoteHiddenSessionIds: () => remoteHiddenSessionIds,
        setRemoteAssistantSessions(nextSessions, nextHiddenProjectIds = [], nextHiddenSessionIds = []) {
          const sessionsList = Array.isArray(nextSessions) ? nextSessions : []
          const hiddenList = Array.isArray(nextHiddenProjectIds) ? nextHiddenProjectIds : []
          const hiddenSessionsList = Array.isArray(nextHiddenSessionIds) ? nextHiddenSessionIds : []
          let sig = ''
          try {
            sig = JSON.stringify({
              s: sessionsList.map((x) => [x.sessionId, x.title, x.status, x.busy, x.blank, x.updatedAt, x.machineId]),
              h: hiddenList,
              hs: hiddenSessionsList,
            })
          } catch (err) { void err }
          if (sig && sig === remoteSyncSig) return false
          remoteSyncSig = sig
          remoteAssistantSessions = sessionsList
          remoteHiddenProjectIds = hiddenList
          remoteHiddenSessionIds = hiddenSessionsList
          emit('assistantSessions', mergeUnifiedAssistantSessions())
          emit('hiddenWorkspacePolicy', hiddenWorkspacePolicy)
          return true
        },
        getHiddenWorkspacePolicy: () => hiddenWorkspacePolicy,
        setHiddenWorkspacePolicy(next) {
          const val = next && typeof next === 'object' ? next : null
          let sig = ''
          try { sig = val ? JSON.stringify(val) : '' } catch (err) { void err }
          if (sig === hiddenWorkspacePolicySig && Boolean(val) === Boolean(hiddenWorkspacePolicy)) return
          hiddenWorkspacePolicy = val
          hiddenWorkspacePolicySig = sig
          emit('hiddenWorkspacePolicy', hiddenWorkspacePolicy)
        },
        getReferences: () => references,
        pushReference(ref) {
          if (!ref) return
          const key = ref.refId || ref.id || ref.surfaceId
          if (!references.some((r) => (r.refId || r.id || r.surfaceId) === key)) {
            references = [...references, ref].slice(-20)
          }
          if (ref.token) pendingTokens.push(ref.token)
          if (!railOpen) { railOpen = true; emit('rail', true) }
          emit('refs', references)
        },
        removeReference(refIdOrKey) {
          references = references.filter((r) => (r.refId || r.id || r.surfaceId) !== refIdOrKey)
          emit('refs', references)
        },
        clearReferences() {
          references = []
          pendingTokens.length = 0
          emit('refs', references)
        },
        peekPendingTokens() {
          return [...pendingTokens]
        },
        consumePendingTokens(count = pendingTokens.length) {
          const n = Math.max(0, Math.min(Number(count) || 0, pendingTokens.length))
          return pendingTokens.splice(0, n)
        },
        isPickerActive: () => pickerActive,
        setPickerActive(active) {
          const next = Boolean(active)
          if (pickerActive === next) return
          pickerActive = next
          emit('picker', pickerActive)
        },
        togglePicker() {
          pickerActive = !pickerActive
          emit('picker', pickerActive)
          return pickerActive
        },
        isRailOpen: () => railOpen,
        setRailOpen(open) {
          const next = Boolean(open)
          if (railOpen === next) return
          railOpen = next
          emit('rail', railOpen)
        },
        toggleRail() {
          railOpen = !railOpen
          emit('rail', railOpen)
          return railOpen
        },
        locate(ref) {
          emit('locate', ref)
        },
        notifyMemoryChanged() {
          emit('memoryChanged', Date.now())
        },
        getTicketsSnapshot: () => ticketsSnapshot,
        setTicketsSnapshot(next) {
          ticketsSnapshot = next && typeof next === 'object' ? next : null
          emit('tickets', ticketsSnapshot)
        },
        navigate(target) {
          if (!target || typeof target !== 'object') return
          if (listeners.navigate.size === 0) {
            pendingNavigate = target
            return
          }
          emit('navigate', target)
        },
        subscribe(kind, fn) {
          const set = listeners[kind]
          if (!set || typeof fn !== 'function') return () => {}
          set.add(fn)
          if (kind === 'navigate' && pendingNavigate) {
            const queued = pendingNavigate
            pendingNavigate = null
            try { fn(queued) } catch (err) { console.warn('[dsh-assistant] bridge pending navigate error:', err) }
          }
          return () => set.delete(fn)
        },
      }
    }

    const workbenchBridge = createWorkbenchBridge()

    function matchWorkbenchRef(text, from) {
      WB_REF_RE.lastIndex = from
      const m = WB_REF_RE.exec(text)
      if (!m) return undefined
      return {
        id: 'wbref',
        start: m.index,
        end: m.index + m[0].length,
        data: { refId: m[1], type: m[2], label: m[3], raw: m[0] },
      }
    }

    const wbRefRule = {
      id: 'wbref',
      order: 25,
      match: matchWorkbenchRef,
    }

    function parseProposalReceipt(block) {
      if (!block) return null
      const texts = Array.isArray(block.content)
        ? block.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text)
        : (typeof block.result === 'string' ? [block.result] : [])
      for (const raw of texts) {
        const m = /<dsh-assistant:workbench-receipt>\s*([\s\S]*?)\s*<\/dsh-assistant:workbench-receipt>/.exec(raw)
        const candidate = m ? m[1] : raw
        try {
          const parsed = JSON.parse(candidate)
          if (parsed?.proposalId) return parsed
        } catch (err) { void err }
      }
      return null
    }

    function readHostDarkTheme() {
      try {
        const body = typeof document !== 'undefined' ? document.body : null
        const docEl = typeof document !== 'undefined' ? document.documentElement : null
        if (body?.hasAttribute?.('data-ds-dark-theme') || docEl?.hasAttribute?.('data-ds-dark-theme')) return true
        if (body && typeof getComputedStyle === 'function' && getComputedStyle(body).getPropertyValue('--dsw-alias-bg-base')?.trim()) {
          return false
        }
        if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
          return Boolean(window.matchMedia('(prefers-color-scheme: dark)').matches)
        }
      } catch (err) { void err }
      return false
    }

    function useHostDarkTheme() {
      const [dark, setDark] = useState(readHostDarkTheme)
      useEffect(() => {
        const sync = () => setDark(readHostDarkTheme())
        sync()
        let observer = null
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
          try {
            observer = new MutationObserver(sync)
            observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
            if (document.documentElement) {
              observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
            }
          } catch (err) { void err }
        }
        let mql = null
        if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
          try {
            mql = window.matchMedia('(prefers-color-scheme: dark)')
            mql.addEventListener?.('change', sync)
          } catch (err) { void err }
        }
        return () => {
          try { observer?.disconnect?.() } catch (err) { void err }
          try { mql?.removeEventListener?.('change', sync) } catch (err) { void err }
        }
      }, [])
      return dark
    }

    function hostAccentPalette(dark) {
      return dark ? {
        brandFg: '#8ab0ff',
        brandBg: 'rgba(79, 127, 255, 0.18)',
        brandBorder: 'rgba(110, 152, 255, 0.44)',
        okFg: '#4ade80',
        okBg: 'rgba(34, 197, 94, 0.16)',
        warnFg: '#fbbf24',
        warnBg: 'rgba(245, 158, 11, 0.16)',
        dangerFg: '#fca5a5',
        subtleBg: 'rgba(255, 255, 255, 0.08)',
      } : {
        brandFg: '#2646c7',
        brandBg: 'rgba(47, 84, 235, 0.10)',
        brandBorder: 'rgba(47, 84, 235, 0.34)',
        okFg: '#157a4c',
        okBg: 'rgba(21, 122, 76, 0.11)',
        warnFg: '#9a4b06',
        warnBg: 'rgba(180, 83, 9, 0.11)',
        dangerFg: '#c42b2b',
        subtleBg: 'rgba(15, 17, 21, 0.06)',
      }
    }

    function proposalStatusMeta(status, palette) {
      const map = {
        pending: { label: '待确认', bg: palette.warnBg, fg: palette.warnFg },
        applied: { label: '已生效', bg: palette.okBg, fg: palette.okFg },
        partially_applied: { label: '部分生效', bg: palette.brandBg, fg: palette.brandFg },
        rejected: { label: '已驳回', bg: palette.subtleBg, fg: 'var(--dsw-alias-label-secondary, inherit)' },
        reverted: { label: '已撤销', bg: palette.subtleBg, fg: 'var(--dsw-alias-label-secondary, inherit)' },
      }
      return map[status] ?? map.pending
    }

    const PROPOSAL_OP_LABELS = {
      verify_claim: '核实断言',
      negate_claim: '否定断言',
      resolve_conflict: '裁决冲突',
      update_matter: '更新事情',
      update_entity: '更新实体',
      merge_entities: '合并实体',
      mark_not_same: '标记不同人',
      upsert_relation: '新增关系',
      remove_relation: '移除关系',
      upsert_directive: '写入设定',
    }

    function ProposalCard(props) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const receipt = parseProposalReceipt(props?.block)
      const proposalId = receipt?.proposalId ?? props?.proposalId ?? null
      const initial = receipt?.proposal ?? null
      const [proposal, setProposal] = useState(initial)
      const [selectedIds, setSelectedIds] = useState(() => (initial?.changes ?? []).map((c) => c.id))
      const [expandedQuotes, setExpandedQuotes] = useState({})
      const [busy, setBusy] = useState(false)
      const [errMsg, setErrMsg] = useState('')

      useEffect(() => {
        if (!proposalId) return
        let alive = true
        fetch(`${WORKBENCH_API}/proposals/${encodeURIComponent(proposalId)}`, { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!alive || !data) return
            setProposal(data)
            setSelectedIds((prev) => (prev.length ? prev : (data.changes ?? []).map((c) => c.id)))
          })
          .catch(() => {})
        return () => { alive = false }
      }, [proposalId])

      const notifiedStatusRef = useRef('')
      useEffect(() => {
        if (!proposal?.proposalId) return
        if (proposal.status !== 'applied' && proposal.status !== 'partially_applied') return
        const sig = `${proposal.proposalId}:${proposal.status}`
        if (notifiedStatusRef.current === sig) return
        notifiedStatusRef.current = sig
        workbenchBridge.notifyMemoryChanged()
      }, [proposal?.proposalId, proposal?.status])

      const isApplyTool = props?.toolName === 'dsh_assistant_apply_changes' || props?.block?.toolName === 'dsh_assistant_apply_changes'
      const fallbackTitle = props?.block?.args?.text?.('title') ?? props?.block?.args?.title ?? (isApplyTool ? '工作台记忆变更' : '记忆变更提案')
      if (!proposal) {
        return React.createElement('div', {
          'data-tool': isApplyTool ? 'dsh_assistant_apply_changes' : 'dsh_assistant_propose_changes',
          style: {
            border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
            borderRadius: 10,
            padding: '10px 12px',
            background: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, transparent))',
            color: 'var(--dsw-alias-label-primary, inherit)',
            fontSize: 12.5,
          },
        }, React.createElement('strong', null, fallbackTitle), React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.78, marginLeft: 8 } }, props?.phase === 'result' ? (isApplyTool ? '已处理完成' : '已生成提案') : (isApplyTool ? '正在执行工作台变更…' : '正在整理变更提案…')))
      }

      const stMeta = proposalStatusMeta(proposal.status, palette)
      const isPending = proposal.status === 'pending'
      const isApplied = proposal.status === 'applied' || proposal.status === 'partially_applied'
      const changes = Array.isArray(proposal.changes) ? proposal.changes : []
      const appliedSet = new Set(proposal.appliedChangeIds ?? [])
      const selectedSet = new Set(selectedIds)

      const toggleChange = (id) => {
        if (!isPending) return
        setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
      }

      const runAction = async (endpoint, body) => {
        setBusy(true)
        setErrMsg('')
        try {
          const res = await fetch(`${WORKBENCH_API}/proposals/${encodeURIComponent(proposal.proposalId)}/${endpoint}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`)
          if (data?.proposal) setProposal(data.proposal)
          if (endpoint === 'apply' || endpoint === 'revert') workbenchBridge.notifyMemoryChanged()
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      return React.createElement('div', {
        'data-tool': 'dsh_assistant_propose_changes',
        'data-proposal-id': proposal.proposalId,
        'data-status': proposal.status,
        style: {
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
          borderRadius: 12,
          padding: 12,
          background: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, transparent))',
          color: 'var(--dsw-alias-label-primary, inherit)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          fontSize: 12.5,
        },
      },
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          React.createElement('strong', { style: { fontSize: 13.5, color: 'var(--dsw-alias-label-primary, inherit)' } }, proposal.title),
          React.createElement('span', {
            style: { padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 600, background: stMeta.bg, color: stMeta.fg },
          }, stMeta.label),
        ),
        proposal.rationale ? React.createElement('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary, inherit)', lineHeight: 1.45 } }, proposal.rationale) : null,
        React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 7 } },
          changes.map((chg) => {
            const checked = isPending ? selectedSet.has(chg.id) : appliedSet.has(chg.id)
            const quotesOpen = Boolean(expandedQuotes[chg.id])
            const quotes = Array.isArray(chg.quotes) ? chg.quotes : []
            return React.createElement('div', {
              key: chg.id,
              style: {
                border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
                background: palette.subtleBg,
                borderRadius: 8,
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
                opacity: !isPending && !checked ? 0.55 : 1,
              },
            },
              React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
                isPending
                  ? React.createElement('input', {
                    type: 'checkbox',
                    checked,
                    disabled: busy,
                    onChange: () => toggleChange(chg.id),
                  })
                  : React.createElement('span', {
                    'aria-hidden': true,
                    style: {
                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                      width: 15, height: 15, borderRadius: 999, fontSize: 10.5, fontWeight: 700,
                      background: checked && isApplied ? palette.okBg : palette.subtleBg,
                      color: checked && isApplied ? palette.okFg : 'var(--dsw-alias-label-secondary, inherit)',
                    },
                  }, checked && isApplied ? '✓' : '·'),
                React.createElement('span', {
                  style: {
                    padding: '1px 6px', borderRadius: 6, fontSize: 11, fontWeight: 600,
                    background: palette.brandBg,
                    color: palette.brandFg,
                  },
                }, PROPOSAL_OP_LABELS[chg.op] ?? chg.op),
                React.createElement('button', {
                  type: 'button',
                  style: { background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)', textDecoration: 'underline' },
                  onClick: () => workbenchBridge.locate({ type: chg.targetKind, id: chg.targetId, label: chg.label }),
                }, chg.label || chg.targetId),
                isPending && chg.stale ? React.createElement('span', {
                  style: {
                    padding: '1px 6px', borderRadius: 6, fontSize: 11,
                    background: palette.warnBg,
                    color: palette.warnFg,
                  },
                }, '目标已更新') : null,
              ),
              React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 20, fontSize: 12 } },
                chg.beforeSummary ? React.createElement('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', textDecoration: 'line-through' } }, `原：${chg.beforeSummary}`) : null,
                React.createElement('span', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' } }, `改：${chg.afterSummary}`),
              ),
              quotes.length ? React.createElement('div', { style: { paddingLeft: 20 } },
                React.createElement('button', {
                  type: 'button',
                  style: { background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontSize: 11, color: palette.brandFg },
                  onClick: () => setExpandedQuotes((prev) => ({ ...prev, [chg.id]: !prev[chg.id] })),
                }, quotesOpen ? '收起原始依据' : `查看原始依据 (${quotes.length})`),
                quotesOpen ? React.createElement('div', { style: { marginTop: 4, display: 'flex', flexDirection: 'column', gap: 4 } },
                  quotes.map((q) => React.createElement('blockquote', {
                    key: q.eventId,
                    style: { margin: 0, padding: '4px 8px', borderLeft: '2px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.4))', fontSize: 11.5, color: 'var(--dsw-alias-label-secondary, inherit)' },
                  }, q.text)),
                ) : null,
              ) : null,
            )
          }),
        ),
        errMsg ? React.createElement('p', { role: 'alert', style: { margin: 0, fontSize: 12, color: palette.dangerFg } }, errMsg) : null,
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 } },
          isPending ? React.createElement(React.Fragment, null,
            React.createElement('button', {
              type: 'button',
              disabled: busy,
              style: {
                padding: '5px 10px', borderRadius: 7,
                border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32))',
                background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)',
                cursor: 'pointer', fontSize: 12,
              },
              onClick: () => void runAction('reject', {}),
            }, '驳回'),
            React.createElement('button', {
              type: 'button',
              disabled: busy || selectedIds.length === 0,
              style: {
                padding: '5px 12px', borderRadius: 7, border: 'none',
                background: 'var(--dsw-alias-button-primary-fill, #0f1115)',
                color: 'var(--dsw-alias-label-primary-inverted, #ffffff)',
                cursor: 'pointer', fontSize: 12, fontWeight: 600,
              },
              onClick: () => void runAction('apply', { changeIds: selectedIds }),
            }, busy ? '应用中…' : `确认应用 (${selectedIds.length})`),
          ) : null,
          isApplied ? React.createElement('button', {
            type: 'button',
            disabled: busy,
            style: {
              padding: '5px 10px', borderRadius: 7,
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32))',
              background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)',
              cursor: 'pointer', fontSize: 12,
            },
            onClick: () => void runAction('revert', {}),
          }, busy ? '撤销中…' : '撤销本次变更') : null,
        ),
      )
    }

    function parseHandoffReceipt(block) {
      if (!block) return null
      const texts = Array.isArray(block.content)
        ? block.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text)
        : (typeof block.result === 'string' ? [block.result] : [])
      for (const raw of texts) {
        const m = /<dsh-assistant:workbench-receipt>\s*([\s\S]*?)\s*<\/dsh-assistant:workbench-receipt>/.exec(raw)
        const candidate = m ? m[1] : raw
        try {
          const parsed = JSON.parse(candidate)
          if (parsed?.kind === 'handoff_session' && parsed?.sessionId) return parsed
        } catch (err) { void err }
      }
      return null
    }

    function ticketStatusBadgeMeta(status, waitReason, palette) {
      if (status === 'waiting_human') {
        const label = waitReason === 'approval' ? '需批复'
          : waitReason === 'question' ? '需回答'
          : waitReason === 'stalled' ? '疑似卡死'
          : '需拍板'
        return { label, bg: palette.warnBg, fg: palette.warnFg }
      }
      if (status === 'failed') return { label: '异常', bg: palette.errBg, fg: palette.errFg }
      if (status === 'reviewable') return { label: '可验收', bg: palette.okBg, fg: palette.okFg }
      if (status === 'done') return { label: '已闭环', bg: palette.subtleBg, fg: palette.mutedFg }
      if (status === 'cancelled') return { label: '已取消', bg: palette.subtleBg, fg: palette.mutedFg }
      if (status === 'queued') return { label: '排队中', bg: palette.brandBg, fg: palette.brandFg }
      return { label: '进行中', bg: palette.brandBg, fg: palette.brandFg }
    }

    function findLiveTicket(snap, receipt) {
      const items = Array.isArray(snap?.items) ? snap.items : []
      if (!items.length || !receipt) return null
      return items.find((t) => (
        (receipt.ticketId && t.ticketId === receipt.ticketId)
        || (receipt.handoffId && t.handoffId === receipt.handoffId)
        || (receipt.sessionId && t.activeSessionId === receipt.sessionId)
      )) ?? null
    }

    function HandoffCard(props) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const receipt = parseHandoffReceipt(props?.block)
      const openSession = props?.openSession
      const fallbackTitle = props?.block?.args?.text?.('title') ?? props?.block?.args?.title ?? '转交工作会话'
      const [ticketsSnap, setTicketsSnap] = useState(() => workbenchBridge.getTicketsSnapshot())
      const [busy, setBusy] = useState(false)

      useEffect(() => workbenchBridge.subscribe('tickets', (next) => setTicketsSnap(next)), [])

      if (!receipt) {
        return React.createElement('div', {
          'data-tool': 'dsh_assistant_handoff_session',
          style: {
            border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
            borderRadius: 10,
            padding: '10px 12px',
            background: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, transparent))',
            color: 'var(--dsw-alias-label-primary, inherit)',
            fontSize: 12.5,
          },
        }, React.createElement('strong', null, fallbackTitle), React.createElement('span', { style: { color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.78, marginLeft: 8 } }, '正在目标工作区建单派发…'))
      }

      const live = findLiveTicket(ticketsSnap, receipt)
      const status = live?.status ?? receipt.status ?? (receipt.dispatched ? 'working' : 'queued')
      const waitReason = live?.waitReason ?? null
      const badge = ticketStatusBadgeMeta(status, waitReason, palette)
      const sessionId = live?.activeSessionId || receipt.sessionId
      const ticketId = live?.ticketId || receipt.ticketId || null
      const headline = live?.lastReport?.headline || null
      const isolationMode = live?.isolationMode || receipt.isolationMode || 'shared'
      const worktreeBranch = live?.worktreeBranch || receipt.worktreeBranch || null

      const quickAccept = async () => {
        if (!ticketId || busy) return
        setBusy(true)
        try {
          const res = await fetch(`${WORKBENCH_API}/tickets/${encodeURIComponent(ticketId)}/command`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'accept' }),
          })
          if (res.ok) workbenchBridge.notifyMemoryChanged()
        } catch (err) { void err }
        finally { setBusy(false) }
      }

      return React.createElement('div', {
        'data-tool': 'dsh_assistant_handoff_session',
        'data-session-id': sessionId || '',
        'data-ticket-id': ticketId || '',
        'data-ticket-status': status,
        style: {
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
          borderRadius: 12,
          padding: 12,
          background: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, transparent))',
          color: 'var(--dsw-alias-label-primary, inherit)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          fontSize: 12.5,
        },
      },
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          React.createElement('strong', { style: { fontSize: 13.5, color: 'var(--dsw-alias-label-primary, inherit)' } }, live?.title || receipt.title || fallbackTitle),
          React.createElement('span', {
            style: { padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 600, background: badge.bg, color: badge.fg, flex: 'none' },
          }, badge.label),
        ),
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--dsw-alias-label-secondary, inherit)' } },
          receipt.workspaceName ? React.createElement('span', {
            style: { padding: '1px 7px', borderRadius: 6, background: palette.subtleBg, color: 'var(--dsw-alias-label-primary, inherit)' },
          }, receipt.workspaceName) : null,
          isolationMode === 'worktree' ? React.createElement('span', {
            title: worktreeBranch || '独立 git worktree 隔离',
            style: { padding: '1px 7px', borderRadius: 6, background: palette.brandBg, color: palette.brandFg, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10.5 },
          }, `⎇ ${worktreeBranch || 'worktree'}`) : null,
          receipt.matterTitle ? React.createElement('button', {
            type: 'button',
            onClick: () => workbenchBridge.locate({ type: 'matter', id: receipt.matterId, label: receipt.matterTitle }),
            style: { background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: palette.brandFg, fontSize: 11.5 },
          }, `关联：${receipt.matterTitle}`) : null,
        ),
        headline ? React.createElement('p', {
          style: { margin: 0, color: 'var(--dsw-alias-label-primary, inherit)', lineHeight: 1.45, fontWeight: 500 },
        }, headline) : (receipt.objective ? React.createElement('p', {
          style: { margin: 0, color: 'var(--dsw-alias-label-secondary, inherit)', lineHeight: 1.48 },
        }, receipt.objective.length > 160 ? `${receipt.objective.slice(0, 159)}…` : receipt.objective) : null),
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' } },
          ticketId ? React.createElement('button', {
            type: 'button',
            onClick: () => workbenchBridge.navigate({ page: 'tickets', ticketId }),
            style: {
              padding: '4px 9px', borderRadius: 7,
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
              background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)',
              cursor: 'pointer', fontSize: 11.5,
            },
          }, '查看工单') : null,
          ticketId && status === 'reviewable' ? React.createElement('button', {
            type: 'button',
            disabled: busy,
            onClick: () => { void quickAccept() },
            style: {
              padding: '4px 10px', borderRadius: 7, border: 'none',
              background: palette.okBg, color: palette.okFg,
              cursor: busy ? 'wait' : 'pointer', fontSize: 11.5, fontWeight: 600,
            },
          }, busy ? '处理中…' : '验收闭环') : null,
          typeof openSession === 'function' && sessionId ? React.createElement('button', {
            type: 'button',
            onClick: () => {
              void fetch(`${WORKBENCH_API}/interactions`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  events: [{
                    kind: 'handoff_opened',
                    targetType: 'handoff',
                    targetId: receipt.handoffId || sessionId,
                    sessionId,
                  }],
                }),
                keepalive: true,
              }).catch((err) => { void err })
              openSession(sessionId)
            },
            style: {
              padding: '5px 12px', borderRadius: 7, border: 'none',
              background: 'var(--dsw-alias-button-primary-fill, #0f1115)',
              color: 'var(--dsw-alias-label-primary-inverted, #ffffff)',
              cursor: 'pointer', fontSize: 12, fontWeight: 600,
            },
          }, '打开会话 ↗') : null,
        ),
      )
    }

    function RailTicketBanner({ palette }) {
      const [snap, setSnap] = useState(() => workbenchBridge.getTicketsSnapshot())
      useEffect(() => workbenchBridge.subscribe('tickets', (next) => setSnap(next)), [])
      const c = snap?.counts
      if (!c) return null
      const waiting = Number(c.waiting_human ?? 0)
      const failed = Number(c.failed ?? 0)
      const healthy = Number(c.healthy ?? 0)
      const urgent = waiting + failed
      if (urgent + healthy <= 0) return null
      const parts = []
      if (waiting > 0) parts.push(`⏸ ${waiting} 需拍板`)
      if (failed > 0) parts.push(`! ${failed} 异常`)
      if (healthy > 0) parts.push(`● ${healthy} 进行中`)
      const bg = failed > 0 ? palette.errBg
        : waiting > 0 ? palette.warnBg
        : palette.subtleBg
      const fg = failed > 0 ? palette.errFg
        : waiting > 0 ? palette.warnFg
        : palette.mutedFg

      return React.createElement('button', {
        type: 'button',
        'data-wb-rail-ticket-banner': 'true',
        onClick: () => workbenchBridge.navigate({ page: 'today', section: 'in_progress', filter: urgent > 0 ? 'triage' : 'healthy' }),
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          width: '100%',
          padding: '6px 12px',
          border: 'none',
          borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))',
          background: bg,
          color: fg,
          fontSize: 11.5,
          fontWeight: urgent > 0 ? 600 : 500,
          cursor: 'pointer',
          textAlign: 'left',
          flex: 'none',
        },
      },
        React.createElement('span', {
          style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, parts.join(' · ')),
        React.createElement('span', { style: { flex: 'none', opacity: 0.85 } }, urgent > 0 ? '去处理 →' : '推进区 →'),
      )
    }

    function workspaceListStore(workspaces) {
      if (!workspaces) return null
      if (workspaces.list && typeof workspaces.list.getSnapshot === 'function') return workspaces.list
      return workspaces
    }

    function isSessionArchivedInWorkspaces(workspaces, sessionId) {
      if (!workspaces || !sessionId) return false
      try {
        const store = workspaceListStore(workspaces)
        const snap = typeof store?.getSnapshot === 'function' ? store.getSnapshot() : store
        const ids = snap?.archivedSessionIds
        return Array.isArray(ids) && ids.includes(sessionId)
      } catch (err) {
        void err
        return false
      }
    }

    function RailArchivedBanner({ palette, recovering = false, onRecover }) {
      return React.createElement('div', {
        role: 'alert',
        'data-wb-rail-archived-banner': 'true',
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '7px 12px',
          borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))',
          background: palette.warnBg,
          color: palette.warnFg,
          fontSize: 11.5,
          flex: 'none',
        },
      },
        React.createElement('span', { style: { lineHeight: 1.4 } }, '当前小助理会话已归档，发送的消息会被系统拦截'),
        React.createElement('button', {
          type: 'button',
          disabled: recovering,
          onClick: onRecover,
          style: {
            flex: 'none',
            padding: '2px 8px',
            borderRadius: 6,
            border: `1px solid ${palette.warnFg}`,
            background: 'transparent',
            color: palette.warnFg,
            fontSize: 11,
            fontWeight: 600,
            cursor: recovering ? 'default' : 'pointer',
            opacity: recovering ? 0.6 : 1,
          },
        }, recovering ? '恢复中…' : '立即恢复'),
      )
    }

    function WorkbenchRefChipNode({ node, raw, interactive }) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const data = node?.data ?? {}
      const label = data.label || data.refId || '工作台引用'
      const activate = () => workbenchBridge.locate({ refId: data.refId, type: data.type, label })
      if (UIPrimitives?.ReferenceChip) {
        return React.createElement(UIPrimitives.ReferenceChip, {
          appearance: 'file',
          label,
          title: raw || label,
          ...(interactive !== false ? { onActivate: activate } : {}),
        })
      }
      return React.createElement('button', {
        type: 'button',
        title: raw || label,
        onClick: interactive !== false ? activate : undefined,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 7px', borderRadius: 6,
          border: `1px solid ${palette.brandBorder}`,
          background: palette.brandBg,
          color: palette.brandFg, fontSize: 12, cursor: 'pointer',
        },
      }, `@${label}`)
    }

    function WorkbenchReferenceDock({ sessionId, inputActions }) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const [refs, setRefs] = useState(() => workbenchBridge.getReferences())
      const [activeSid, setActiveSid] = useState(() => workbenchBridge.getSessionId())

      useEffect(() => {
        const flushTokens = () => {
          if (!inputActions) return
          const tokens = workbenchBridge.peekPendingTokens()
          if (!tokens.length) return
          const text = tokens.join(' ') + ' '
          try {
            if (typeof inputActions.captureInsertion === 'function' && typeof inputActions.insertText === 'function') {
              const ok = inputActions.insertText(text, inputActions.captureInsertion())
              if (ok !== false) {
                workbenchBridge.consumePendingTokens(tokens.length)
                return
              }
            }
            if (typeof inputActions.insertQuote === 'function') {
              const ok = inputActions.insertQuote(text, '工作台区域引用')
              if (ok !== false) workbenchBridge.consumePendingTokens(tokens.length)
            }
          } catch (err) { void err }
        }
        flushTokens()
        const u1 = workbenchBridge.subscribe('refs', (next) => { setRefs([...next]); flushTokens() })
        const u3 = workbenchBridge.subscribe('session', (next) => setActiveSid(next))
        return () => { u1(); u3() }
      }, [inputActions])

      if (!activeSid || sessionId !== activeSid || !refs.length) return null

      return React.createElement('div', {
        'data-wb-input-dock': 'true',
        style: {
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6,
          padding: '6px 10px', margin: '0 8px 6px',
          borderRadius: 'var(--dsw-radius-md, 10px)',
          border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          color: 'var(--dsw-alias-label-secondary, inherit)',
          fontSize: 12,
        },
      },
        React.createElement('span', {
          style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, inherit)' },
        }, '已附上下文'),
        refs.map((r) => {
          const key = r.refId || r.id || r.surfaceId
          return React.createElement('span', {
            key,
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 7px', borderRadius: 6,
              background: palette.brandBg,
              border: `1px solid ${palette.brandBorder}`,
              color: palette.brandFg,
              fontSize: 11.5,
            },
          },
            React.createElement('button', {
              type: 'button',
              title: r.text || r.title,
              onClick: () => workbenchBridge.locate(r),
              style: { background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, r.label || r.title),
            React.createElement('button', {
              type: 'button',
              'aria-label': '移除引用',
              onClick: () => workbenchBridge.removeReference(key),
              style: { background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary, inherit)' },
            }, '×'),
          )
        }),
        refs.length ? React.createElement('button', {
          type: 'button',
          onClick: () => workbenchBridge.clearReferences(),
          style: { background: 'none', border: 'none', cursor: 'pointer', fontSize: 11, color: 'var(--dsw-alias-label-tertiary, inherit)', marginLeft: 'auto' },
        }, '清空') : null,
      )
    }

    function formatAssistantSpaceLabel(cwd) {
      const raw = String(cwd || '').trim().replace(/[\\/]+$/u, '')
      if (!raw) return '.assistant-workspace'
      const parts = raw.split(/[\\/]/u).filter(Boolean)
      return parts[parts.length - 1] || raw
    }

    function resolveEmbeddedChatContentProps({ session, conversation, summaryBlank } = {}) {
      const activeTargets = conversation?.activeTargets?.size ?? 0
      const shellPhase = activeTargets > 0 || (session && !session.blank && !session.awaitingFirstTurn) || session?.running
        ? 'active'
        : session?.promptAttempted ? 'engaging' : 'blank'
      // 专属小助理会话固定绑定在隐藏目录（.assistant-workspace），不注册进侧栏公开工作区列表；
      // DSH 0.2.2 的 ConversationContent 在 hero=true 且未归属公开工作区时会渲染「选择工作区」并锁死输入框（inert=true）。
      // 嵌入式小助理对话始终关闭 hero（hero: false），进入即默认就绪、直接可输入，绝不要求重选工作区。
      const settling = shellPhase === 'blank' && session?.openState === 'loading' && summaryBlank !== true
      return {
        variant: 'embedded',
        phase: settling ? 'settling' : 'active',
        hero: false,
      }
    }

    function FixedChatConversationView(props) {
      const session = props.useSession ? props.useSession((v) => v) : null
      const conv = props.useConversation ? props.useConversation((v) => v) : null
      const sessionCwd = props.useSessions && props.sessionId
        ? props.useSessions((s) => s?.byId?.[props.sessionId]?.cwd)
        : undefined
      const [bridgeCwd, setBridgeCwd] = useState(() => workbenchBridge.getSessionCwd())
      useEffect(() => workbenchBridge.subscribe('sessionCwd', (next) => setBridgeCwd(next)), [])

      const activeTargets = conv?.activeTargets?.size ?? 0
      const isBlank = Boolean(session && session.blank && !session.running && !session.promptAttempted && activeTargets === 0)
      const boundCwd = sessionCwd || bridgeCwd || ''
      const spaceLabel = formatAssistantSpaceLabel(boundCwd)

      const welcome = isBlank ? React.createElement('div', {
        'data-wb-assistant-welcome': 'true',
        style: {
          margin: 'auto 16px',
          padding: '16px',
          borderRadius: 12,
          border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22))',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          color: 'var(--dsw-alias-label-primary, inherit)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        },
      },
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
          React.createElement('strong', { style: { fontSize: 13.5, fontWeight: 600 } }, '小助理已就绪'),
          React.createElement('span', {
            'data-wb-assistant-space': 'true',
            title: boundCwd ? `小助理会话目录：${boundCwd}` : '默认专属隐藏目录（.assistant-workspace）',
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 4,
              padding: '2px 8px', borderRadius: 999,
              fontSize: 11, fontWeight: 500,
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26))',
              color: 'var(--dsw-alias-label-secondary, inherit)',
              maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            },
          }, `默认空间 · ${spaceLabel}`),
        ),
        React.createElement('p', {
          style: { margin: 0, fontSize: 12.5, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary, inherit)' },
        }, '直接发消息，或点左侧卡片「交给助理处理 / 和助理聊」。工作台事务会直接办完落库，涉及改代码会自动转交对应业务工作区。'),
      ) : null

      return React.createElement(React.Fragment, null,
        welcome,
        props.renderSlot('conversation.session', { view: 'chat' }),
      )
    }

    function AssistantSessionTabs({
      sessions = [],
      activeId = null,
      palette,
      busyAction = false,
      onSelect,
      onRemove,
      onRename,
    }) {
      const [editingId, setEditingId] = useState(null)
      const [draft, setDraft] = useState('')
      if (!Array.isArray(sessions) || sessions.length === 0) return null

      const commitRename = (sessionId) => {
        const nextTitle = draft.trim()
        setEditingId(null)
        setDraft('')
        if (nextTitle && typeof onRename === 'function') onRename(sessionId, nextTitle)
      }

      return React.createElement('div', {
        'data-wb-assistant-tabs': 'true',
        role: 'tablist',
        'aria-label': '小助理多对话切换',
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '6px 10px',
          overflowX: 'auto',
          flex: 'none',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          borderBottom: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, rgba(128,128,128,0.2)))',
        },
      },
        sessions.map((item) => {
          const isActive = Boolean(activeId && item.sessionId === activeId)
          const isWaiting = item.status === 'waiting'
          const isError = item.status === 'error'
          const isBusy = Boolean(item.busy || item.status === 'working' || item.status === 'thinking')
          const dotColor = isWaiting
            ? palette.warnFg
            : isError
              ? palette.errFg
              : isBusy
                ? palette.brandFg
                : isActive
                  ? palette.okFg
                  : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.45))'
          const statusTag = isWaiting ? '待确认' : isBusy ? '忙' : ''
          const isEditing = editingId === item.sessionId

          return React.createElement('div', {
            key: item.sessionId,
            role: 'tab',
            'aria-selected': isActive,
            'data-wb-assistant-tab': item.sessionId,
            'data-active': isActive ? 'true' : 'false',
            'data-busy': isBusy ? 'true' : 'false',
            title: `${item.title || '小助理'}${isWaiting ? ' · 等你确认' : isBusy ? ' · 处理中' : ' · 空闲'}（双击重命名）`,
            onClick: () => {
              if (!isEditing && !isActive && !busyAction && typeof onSelect === 'function') {
                onSelect(item.sessionId)
              }
            },
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 8px',
              borderRadius: 999,
              flex: 'none',
              maxWidth: 168,
              cursor: isActive ? 'default' : 'pointer',
              fontSize: 11.5,
              fontWeight: isActive ? 600 : 400,
              border: `1px solid ${isActive ? palette.brandBorder : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.24))'}`,
              background: isActive ? palette.brandBg : 'transparent',
              color: isActive ? palette.brandFg : 'var(--dsw-alias-label-secondary, inherit)',
            },
          },
            React.createElement('span', {
              'aria-hidden': true,
              style: {
                width: 6,
                height: 6,
                borderRadius: 999,
                flex: 'none',
                background: dotColor,
              },
            }),
            isEditing
              ? React.createElement('input', {
                type: 'text',
                value: draft,
                autoFocus: true,
                maxLength: 40,
                onClick: (e) => e.stopPropagation(),
                onChange: (e) => setDraft(e.target.value),
                onBlur: () => commitRename(item.sessionId),
                onKeyDown: (e) => {
                  if (e.key === 'Enter') commitRename(item.sessionId)
                  else if (e.key === 'Escape') { setEditingId(null); setDraft('') }
                },
                style: {
                  width: 84,
                  fontSize: 11.5,
                  padding: '0 3px',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.4))',
                  borderRadius: 4,
                  background: 'var(--dsw-alias-bg-base, transparent)',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                },
              })
              : React.createElement('span', {
                onDoubleClick: (e) => {
                  e.stopPropagation()
                  if (busyAction || typeof onRename !== 'function') return
                  setEditingId(item.sessionId)
                  setDraft(item.title || '小助理')
                },
                style: {
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                },
              }, item.title || '小助理'),
            statusTag ? React.createElement('span', {
              style: {
                fontSize: 10,
                padding: '0 4px',
                borderRadius: 4,
                background: isWaiting ? palette.warnBg : palette.subtleBg,
                color: isWaiting ? palette.warnFg : palette.brandFg,
                flex: 'none',
              },
            }, statusTag) : null,
            item.remoteMachine && item.platformLabel ? React.createElement('span', {
              title: item.machineName ? `${item.platformLabel} · ${item.machineName}` : (item.cwd || item.platformLabel),
              style: {
                fontSize: 9.5,
                padding: '0 4px',
                borderRadius: 4,
                background: palette.subtleBg,
                color: 'var(--dsw-alias-label-tertiary, inherit)',
                flex: 'none',
              },
            }, item.platformLabel) : null,
            sessions.length > 1 && typeof onRemove === 'function' ? React.createElement('button', {
              type: 'button',
              'data-wb-assistant-close': item.sessionId,
              'aria-label': `关闭 ${item.title || '小助理'} 对话`,
              title: '移出小助理列表',
              disabled: busyAction,
              onClick: (e) => {
                e.stopPropagation()
                onRemove(item.sessionId)
              },
              style: {
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-tertiary, inherit)',
                cursor: 'pointer',
                padding: '0 2px',
                fontSize: 11,
                lineHeight: 1,
                flex: 'none',
              },
            }, '×') : null,
          )
        }),
      )
    }

    function normalizeClientPath(raw) {
      let s = String(raw || '').trim()
      if (!s) return ''
      s = s.replace(/\\/g, '/').replace(/\/+/g, '/')
      if (/^[a-zA-Z]:\/?$/u.test(s)) return `${s[0].toLowerCase()}:/`
      if (s.length > 1) s = s.replace(/\/+$/u, '')
      return /^[a-zA-Z]:/u.test(s) ? s.toLowerCase() : s
    }

    function isClientPathInside(candidate, root) {
      const c = normalizeClientPath(candidate)
      const r = normalizeClientPath(root)
      if (!c || !r) return false
      if (c === r) return true
      return r.endsWith('/') ? c.startsWith(r) : c.startsWith(`${r}/`)
    }

    function isClientHiddenWorktreePath(rawPath, worktreeBaseDir = '') {
      const c = normalizeClientPath(rawPath)
      if (!c) return false
      if (worktreeBaseDir && isClientPathInside(c, worktreeBaseDir)) return true
      return /(?:^|\/)(?:\.dsh-worktrees|dsh-assistant\/worktrees)(?:\/|$)/i.test(c)
    }

    function isPathHiddenByPolicy(rawPath, policy = null) {
      const raw = String(rawPath || '').trim()
      if (!raw) return false
      const norm = normalizeClientPath(raw)
      if (!norm) return false
      if (/(?:^|\/)\.(?:assistant-workspace|analysis-workspace|routine-workspace)(?:\/|$)/i.test(norm)) return true
      if (isClientHiddenWorktreePath(norm, policy?.worktreeBaseDir || '')) return true
      const hiddenPaths = Array.isArray(policy?.hiddenPaths) ? policy.hiddenPaths : []
      for (const hp of hiddenPaths) {
        if (hp && isClientPathInside(norm, hp)) return true
      }
      const activeCwd = workbenchBridge.getSessionCwd()
      if (activeCwd && isClientPathInside(norm, activeCwd)) return true
      return false
    }

    function isWorkspaceHiddenByPolicy(ws, policy = null) {
      if (!ws || typeof ws !== 'object') return false
      if (ws.path && isPathHiddenByPolicy(ws.path, policy)) return true
      const hiddenProjectIds = Array.isArray(policy?.hiddenProjectIds) ? policy.hiddenProjectIds : []
      if (hiddenProjectIds.length > 0) {
        const idSet = new Set(hiddenProjectIds.map((x) => String(x)))
        const candidates = [ws.workspaceId, ws.id, ws.projectId, ws.cloudProjectId, ws.cloud?.projectId]
        for (const id of candidates) {
          if (id && idSet.has(String(id))) return true
        }
      }
      return false
    }

    function isUnambiguousHiddenWorkspaceLabel(label, policy = null) {
      const clean = String(label || '').trim()
      if (!clean) return false
      const lower = clean.toLowerCase()
      if (lower === '.assistant-workspace' || lower === '.analysis-workspace' || lower === '.routine-workspace') return true
      if (/^tk_[a-f0-9]{8,24}$/i.test(clean)) return true
      const ticketIds = Array.isArray(policy?.hiddenTicketIds) ? policy.hiddenTicketIds : []
      if (ticketIds.some((id) => String(id || '').trim().toLowerCase() === lower)) return true
      return false
    }

    function isInternalBackgroundWorkspace(nameOrKey = '', pathStr = '') {
      const label = String(nameOrKey || '').trim().toLowerCase()
      if (label === '.analysis-workspace' || label === '.routine-workspace') return true
      const rawPath = String(pathStr || '').trim()
      if (rawPath && /(?:^|[\\/])\.(?:analysis-workspace|routine-workspace)(?:[\\/]|$)/i.test(rawPath)) return true
      return false
    }

    function isWorktreeWorkspace(nameOrKey = '', pathStr = '', policy = null) {
      const label = String(nameOrKey || '').trim()
      if (label) {
        if (/^tk_[a-f0-9]{8,24}$/i.test(label)) return true
        const lower = label.toLowerCase()
        const ticketIds = Array.isArray(policy?.hiddenTicketIds) ? policy.hiddenTicketIds : []
        if (ticketIds.some((id) => String(id || '').trim().toLowerCase() === lower)) return true
      }
      const rawPath = String(pathStr || '').trim()
      if (rawPath && isClientHiddenWorktreePath(rawPath, policy?.worktreeBaseDir || '')) return true
      return false
    }

    function isInternalBackgroundSessionTitle(rawTitle = '') {
      const t = String(rawTitle || '').trim()
      if (!t) return false
      if (t === '小助理后台分析') return true
      if (/^(?:小助理后台分析|小助理自动总结)(?:\s|[（(·—:-]|$)/u.test(t)) return true
      if (/^\[每日代办\]\s*/u.test(t)) return true
      if (/^\[dsh-assistant-routine:/iu.test(t)) return true
      return false
    }

    function isExcludedAssistantSessionItem(item, policy = null) {
      if (!item || typeof item !== 'object') return false
      const sid = String(item.sessionId || item.id || '').trim()
      const internalIds = Array.isArray(policy?.internalSessionIds) ? policy.internalSessionIds : []
      if (sid && internalIds.some((id) => String(id) === sid)) return true
      const wsKey = String(item.workspaceKey || '').trim()
      const cwd = String(item.cwd || '').trim()
      if (isInternalBackgroundWorkspace(wsKey, cwd)) return true
      if (isWorktreeWorkspace(wsKey, cwd, policy)) return true
      return isInternalBackgroundSessionTitle(item.title)
    }

    function escapeCssAttrValue(raw) {
      return String(raw ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    }

    function computeHiddenSidebarRules({ workspaces = [], sessionsById = null, policy = null, domHiddenWorkspaceKeys = [], domHiddenSessionIds = [] } = {}) {
      const wsItems = Array.isArray(workspaces) ? workspaces : []
      const byId = sessionsById && typeof sessionsById === 'object' ? sessionsById : {}
      const hiddenWorkspaceIds = new Set()
      const hiddenSessionIds = new Set()
      const attachedSessionIds = new Set()
      const hiddenAttachedSessionIds = new Set()

      for (const pid of (Array.isArray(policy?.hiddenProjectIds) ? policy.hiddenProjectIds : [])) {
        if (pid) hiddenWorkspaceIds.add(String(pid))
      }
      for (const key of (Array.isArray(domHiddenWorkspaceKeys) ? domHiddenWorkspaceKeys : [])) {
        if (key) hiddenWorkspaceIds.add(String(key))
      }
      for (const sid of (Array.isArray(domHiddenSessionIds) ? domHiddenSessionIds : [])) {
        if (sid) hiddenSessionIds.add(String(sid))
      }
      for (const sid of (Array.isArray(policy?.hiddenSessionIds) ? policy.hiddenSessionIds : [])) {
        if (sid) hiddenSessionIds.add(String(sid))
      }

      for (const ws of wsItems) {
        const sids = Array.isArray(ws?.sessionIds) ? ws.sessionIds : []
        for (const sid of sids) {
          if (sid) attachedSessionIds.add(String(sid))
        }
        if (isWorkspaceHiddenByPolicy(ws, policy)) {
          if (ws?.workspaceId) hiddenWorkspaceIds.add(String(ws.workspaceId))
          if (ws?.id) hiddenWorkspaceIds.add(String(ws.id))
          if (ws?.cloudProjectId) hiddenWorkspaceIds.add(String(ws.cloudProjectId))
          for (const sid of sids) {
            if (sid) {
              hiddenSessionIds.add(String(sid))
              hiddenAttachedSessionIds.add(String(sid))
            }
          }
        }
      }

      for (const [sid, summary] of Object.entries(byId)) {
        if (!sid) continue
        if (hiddenAttachedSessionIds.has(sid) || hiddenSessionIds.has(sid)) {
          hiddenSessionIds.add(sid)
          continue
        }
        if (summary?.cwd && isPathHiddenByPolicy(summary.cwd, policy)) {
          hiddenSessionIds.add(sid)
        }
      }

      const ungroupedIds = Object.keys(byId).filter((sid) => !attachedSessionIds.has(sid))
      const hideUngrouped = ungroupedIds.length > 0 && ungroupedIds.every((sid) => hiddenSessionIds.has(sid))

      const selectors = []
      for (const wsId of hiddenWorkspaceIds) {
        const esc = escapeCssAttrValue(wsId)
        selectors.push(`[data-row-key="workspace:${esc}"]`)
        selectors.push(`[data-row-key="overflow:${esc}"]`)
      }
      if (hideUngrouped) {
        selectors.push('[data-row-key="workspace:"]')
        selectors.push('[data-row-key="overflow:"]')
      }
      for (const sid of hiddenSessionIds) {
        const esc = escapeCssAttrValue(sid)
        selectors.push(`[data-row-key="session:${esc}"]`)
      }

      const css = selectors.length > 0 ? `${selectors.join(',\n')} {\n  display: none !important;\n}` : ''
      return {
        selectors,
        hiddenWorkspaceIds: [...hiddenWorkspaceIds],
        hiddenSessionIds: [...hiddenSessionIds],
        hideUngrouped,
        css,
      }
    }

    function isAssistantWorkspaceCwd(cwd) {
      const raw = String(cwd || '').trim()
      if (!raw) return false
      const policy = workbenchBridge.getHiddenWorkspacePolicy()
      if (isInternalBackgroundWorkspace('', raw) || isWorktreeWorkspace('', raw, policy)) return false
      if (policy?.unifyDefaultAssistantPaths !== false && /(?:^|[\\/])\.assistant-workspace(?:[\\/]|$)/i.test(raw)) return true
      const activeCwd = workbenchBridge.getSessionCwd()
      if (activeCwd && isClientPathInside(raw, activeCwd)) return true
      const assistantPaths = Array.isArray(policy?.assistantPaths) ? policy.assistantPaths : []
      for (const ap of assistantPaths) {
        if (ap && isClientPathInside(raw, ap)) return true
      }
      return false
    }

    function pathBasenameClient(raw) {
      const s = String(raw || '').trim().replace(/[\\/]+$/u, '')
      if (!s) return ''
      const parts = s.split(/[\\/]/u).filter(Boolean)
      return parts[parts.length - 1] || ''
    }

    function detectClientPathOs(raw) {
      const s = String(raw || '').trim()
      if (!s) return ''
      if (/^[a-zA-Z]:[\\/]|^\\\\|^\/\//u.test(s)) return 'Windows'
      if (/^\/Users\//u.test(s)) return 'macOS'
      if (/^\/(?:home|root)\//u.test(s)) return 'Linux'
      return s.startsWith('/') ? 'POSIX' : ''
    }

    function platformLabelFromMachine(machine, fallbackPath = '') {
      const os = String(machine?.os || '').trim().toLowerCase()
      if (os.includes('darwin') || os.includes('mac')) return 'macOS'
      if (/^win(?:32|64|dows|$|[_\s-])/u.test(os)) return 'Windows'
      if (os.includes('linux')) return 'Linux'
      const name = String(machine?.name || '').toLowerCase()
      if (name.includes('macbook') || name.includes('imac') || name.endsWith('.local')) return 'macOS'
      if (name.startsWith('win-')) return 'Windows'
      return detectClientPathOs(fallbackPath)
    }

    function toClientIso(val) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) return new Date(val).toISOString()
      if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim()
        const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(trimmed)
          ? `${trimmed.replace(' ', 'T')}+08:00`
          : trimmed
        const ms = Date.parse(normalized)
        if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString()
      }
      return null
    }

    function matchSciverseUnifiedCatalog({ machines = [], projects = [], sessions = [], localMachineId = '', localMachineName = '', localSessionIds = null, policy = null, currentOs = '' } = {}) {
      const machineList = Array.isArray(machines) ? machines : []
      const projectList = Array.isArray(projects) ? projects : []
      const sessionList = Array.isArray(sessions) ? sessions : []
      const localSidSet = localSessionIds instanceof Set
        ? localSessionIds
        : (Array.isArray(localSessionIds) ? new Set(localSessionIds.map((x) => String(x))) : null)
      const machineById = new Map()
      let resolvedLocalId = String(localMachineId || '').trim()
      const targetMachineName = String(localMachineName || '').trim().toLowerCase()
      for (const m of machineList) {
        if (!m || m.id === undefined || m.id === null) continue
        const id = String(m.id)
        machineById.set(id, m)
        if (!resolvedLocalId && (m.currentDevice === true || m.isCurrent === true)) resolvedLocalId = id
      }
      if (!resolvedLocalId && targetMachineName) {
        const byName = machineList.find((m) => String(m?.name || '').trim().toLowerCase() === targetMachineName)
        if (byName && byName.id !== undefined && byName.id !== null) resolvedLocalId = String(byName.id)
      }
      const browserOs = String(currentOs || detectCurrentBrowserOs() || '').trim()

      const unifyDefaults = policy?.unifyDefaultAssistantPaths !== false
      const assistantPaths = Array.isArray(policy?.assistantPaths) ? policy.assistantPaths : []
      const explicitAliases = Array.isArray(policy?.explicitAliasPaths) ? policy.explicitAliasPaths : []
      const assistantProjectIdSet = new Set((Array.isArray(policy?.assistantProjectIds) ? policy.assistantProjectIds : []).map((x) => String(x)))
      const internalSessionIdSet = new Set((Array.isArray(policy?.internalSessionIds) ? policy.internalSessionIds : []).map((x) => String(x)))
      const parsedAliases = explicitAliases
        .map((raw) => {
          const base = pathBasenameClient(raw)
          if (!base) return null
          return {
            raw,
            isWin: detectClientPathOs(raw) === 'Windows',
            base,
            baseLower: base.toLowerCase(),
          }
        })
        .filter(Boolean)

      const projectById = new Map()
      const matchedAssistantProjectIds = new Set()
      const hiddenProjectIds = new Set()

      for (const proj of projectList) {
        if (!proj || proj.id === undefined || proj.id === null) continue
        const pid = String(proj.id)
        projectById.set(pid, proj)
        if (proj.cloudProjectId) projectById.set(String(proj.cloudProjectId), proj)

        const projPath = String(proj.path || proj.localPath || proj.directory || '').trim()
        const projName = String(proj.name || '').trim()
        const projNameLower = projName.toLowerCase()
        const projMachineId = proj.machineId !== undefined && proj.machineId !== null ? String(proj.machineId) : ''
        const machine = projMachineId ? machineById.get(projMachineId) : null
        const machineOs = String(machine?.os || '').toLowerCase()

        // 后台分析（自动总结）、每日代办与工单 worktree 目录绝不可被识别为小助理对话项目，仅加入侧边栏隐藏列表
        const isInternalBgProj = isInternalBackgroundWorkspace(projName, projPath)
        const isWorktreeProj = isWorktreeWorkspace(projName, projPath, policy)
        const isExcludedFromAssistantProj = isInternalBgProj || isWorktreeProj

        let isAssistantProj = false
        if (!isExcludedFromAssistantProj) {
          if (projPath) {
            if (unifyDefaults && /(?:^|[\\/])\.assistant-workspace(?:[\\/]|$)/i.test(projPath)) isAssistantProj = true
            else if (assistantPaths.some((ap) => ap && isClientPathInside(projPath, ap))) isAssistantProj = true
          }
          if (!isAssistantProj && unifyDefaults && projNameLower === '.assistant-workspace') {
            isAssistantProj = true
          }
          if (!isAssistantProj && (assistantProjectIdSet.has(pid) || (proj.cloudProjectId && assistantProjectIdSet.has(String(proj.cloudProjectId))))) {
            isAssistantProj = true
          }
          if (!isAssistantProj && projName && parsedAliases.length > 0 && (!resolvedLocalId || !projMachineId || projMachineId !== resolvedLocalId)) {
            for (const alias of parsedAliases) {
              if (machineOs) {
                const machineIsWin = !machineOs.includes('darwin') && /^win(?:32|64|dows|$|[_\s-])/u.test(machineOs)
                if (alias.isWin !== machineIsWin) continue
              }
              if (alias.isWin ? projNameLower === alias.baseLower : projName === alias.base) {
                isAssistantProj = true
                break
              }
            }
          }
        }

        if (isAssistantProj) {
          matchedAssistantProjectIds.add(pid)
          if (proj.cloudProjectId) matchedAssistantProjectIds.add(String(proj.cloudProjectId))
          hiddenProjectIds.add(pid)
          if (proj.cloudProjectId) hiddenProjectIds.add(String(proj.cloudProjectId))
        } else if (
          isExcludedFromAssistantProj
          || isUnambiguousHiddenWorkspaceLabel(projName, policy)
          || (projPath && isPathHiddenByPolicy(projPath, policy))
        ) {
          hiddenProjectIds.add(pid)
          if (proj.cloudProjectId) hiddenProjectIds.add(String(proj.cloudProjectId))
        }
      }

      const remoteSessions = []
      const remoteActiveTasks = []
      const hiddenSessionIds = new Set()
      const seenSessionIds = new Set()
      const seenActiveTaskIds = new Set()
      for (const s of sessionList) {
        if (!s || typeof s.id !== 'string' || !s.id.trim()) continue
        const sid = s.id.trim()
        const pid = s.projectId !== undefined && s.projectId !== null ? String(s.projectId) : ''
        const wid = s.workspaceId !== undefined && s.workspaceId !== null ? String(s.workspaceId) : ''
        const proj = (pid && projectById.get(pid)) || (wid && projectById.get(wid)) || null
        const machineId = String(s.machineId || s.activeMachineId || proj?.machineId || '').trim()
        const projType = String(s.projectType || proj?.projectType || '').toUpperCase()
        const explicitRemoteByMachine = Boolean(resolvedLocalId && machineId && machineId !== resolvedLocalId)
        const explicitLocalByMachine = Boolean(resolvedLocalId && machineId && machineId === resolvedLocalId)
        const isCloudSession = projType === 'CLOUD'
        const isKnownLocalSession = !explicitRemoteByMachine && !isCloudSession && Boolean(
          s.local === true
          || explicitLocalByMachine
          || (localSidSet && localSidSet.has(sid)),
        )
        const isRemoteMachine = !isKnownLocalSession && Boolean(
          explicitRemoteByMachine
          || isCloudSession
          || s.local === false
          || (localSidSet && !localSidSet.has(sid) && Boolean(machineId)),
        )
        const wsKey = String(s.workspaceKey || proj?.name || '').trim()
        const cwd = String(s.cwd || proj?.path || proj?.localPath || '').trim()
        const wsKeyLower = wsKey.toLowerCase()
        const rawSessionTitle = (!s.untitled && typeof s.title === 'string' && s.title.trim() && s.title.trim() !== sid)
          ? s.title.trim()
          : ''
        const projNameForCheck = String(proj?.name || '').trim()
        const projPathForCheck = String(proj?.path || proj?.localPath || proj?.directory || '').trim()
        const isInternalBgTask = isInternalBackgroundWorkspace(wsKey, cwd)
          || (proj ? isInternalBackgroundWorkspace(projNameForCheck, projPathForCheck) : false)
          || isInternalBackgroundSessionTitle(rawSessionTitle)
        const isWorktreeTask = isWorktreeWorkspace(wsKey, cwd, policy)
          || (proj ? isWorktreeWorkspace(projNameForCheck, projPathForCheck, policy) : false)
        const isExcludedAssistantSession = isInternalBgTask
          || isWorktreeTask
          || internalSessionIdSet.has(sid)

        const isAssistantMatch = !isExcludedAssistantSession && Boolean(
          (pid && matchedAssistantProjectIds.has(pid))
          || (wid && matchedAssistantProjectIds.has(wid))
          || (unifyDefaults && wsKeyLower === '.assistant-workspace')
          || (cwd && isAssistantWorkspaceCwd(cwd)),
        )
        // 任何归属于隐藏工作区（含 .assistant-workspace、.analysis-workspace、.routine-workspace、工单 worktree 与别名目录）
        // 的本机或跨端会话 ID 一并纳入 hiddenSessionIds，避免工作区头隐藏后仍有单个未登记空白会话滞留在侧边栏。
        if (
          (pid && hiddenProjectIds.has(pid))
          || (wid && hiddenProjectIds.has(wid))
          || isAssistantMatch
          || isExcludedAssistantSession
          || (cwd && isPathHiddenByPolicy(cwd, policy))
        ) {
          hiddenSessionIds.add(sid)
        }
        const machine = machineId ? machineById.get(machineId) : null
        const platformLabel = platformLabelFromMachine(machine, cwd)
        // 若 localMachineId 与 localSessionIds 均暂未就绪，按平台差异兜底判定跨端，避免全部被误判为本机
        const inferredRemoteByOs = !isKnownLocalSession && !resolvedLocalId && Boolean(
          browserOs && platformLabel && platformLabel !== browserOs,
        )
        const effectiveRemoteMachine = isRemoteMachine || inferredRemoteByOs
        const stateStr = String(s.state || 'IDLE').toUpperCase()
        const isWaiting = stateStr === 'WAITING'
          || stateStr === 'WAITING_APPROVAL'
          || stateStr === 'WAITING_INPUT'
          || Boolean(s.pendingInteraction)
        const isRunning = stateStr === 'RUNNING' || s.running === true
        const sciverseSessionPayload = {
          ...s,
          id: sid,
          local: false,
          ...(pid || proj?.id ? { projectId: pid || String(proj.id) } : {}),
          ...(machineId ? { machineId } : {}),
          ...(wsKey ? { workspaceKey: wsKey } : {}),
        }

        // 正在执行的任务：远端任务直接纳入；若 localMachineId 暂未解析且不在本机会话表，也交给宿主 PetReducer 兜底（宿主会自动跳过本机实时事件流已托管的会话）
        const includeActiveTask = effectiveRemoteMachine || (!isKnownLocalSession && !resolvedLocalId)
        if (includeActiveTask && !isInternalBgTask && (isRunning || isWaiting) && !seenActiveTaskIds.has(sid)) {
          seenActiveTaskIds.add(sid)
          const rawTaskTitle = (!s.untitled && typeof s.title === 'string' && s.title.trim() && s.title.trim() !== sid)
            ? s.title.trim()
            : ''
          const rawProjLabel = String(proj?.name || wsKey || '').trim()
          const isWorktreeLabel = /^tk_[a-f0-9]{8,24}$/i.test(rawProjLabel)
          const displayProject = isAssistantMatch
            ? (rawTaskTitle || '小助理')
            : ((!rawProjLabel || isWorktreeLabel) ? (rawTaskTitle || '跨端任务') : rawProjLabel)
          remoteActiveTasks.push({
            sessionId: sid,
            project: displayProject.slice(0, 48),
            title: (rawTaskTitle || displayProject).slice(0, 80),
            state: isWaiting ? 'WAITING' : 'RUNNING',
            machineId,
            machineName: String(machine?.name || '').trim(),
            platformLabel,
            sciverseSession: sciverseSessionPayload,
          })
        }

        if (!isAssistantMatch || isExcludedAssistantSession || !effectiveRemoteMachine || seenSessionIds.has(sid)) continue

        seenSessionIds.add(sid)
        const createdAt = toClientIso(s.createdAt) || toClientIso(s.updatedAt) || new Date().toISOString()
        const updatedAt = toClientIso(s.updatedAt) || createdAt
        const blank = s.blank === true
        const busy = isRunning || isWaiting
        const rawTitle = rawSessionTitle || '小助理'
        remoteSessions.push({
          sessionId: sid,
          title: rawTitle,
          cwd: cwd || wsKey || '.assistant-workspace',
          machineId,
          machineName: String(machine?.name || '').trim(),
          platformLabel,
          projectId: pid || (proj?.id ? String(proj.id) : ''),
          projectType: String(s.projectType || proj?.projectType || 'LOCAL'),
          workspaceKey: wsKey || '.assistant-workspace',
          remotePath: true,
          remoteMachine: true,
          dedicated: true,
          createdAt,
          updatedAt,
          lastMessageAt: blank ? null : updatedAt,
          state: stateStr,
          status: isWaiting ? 'waiting' : (isRunning ? 'working' : 'idle'),
          busy,
          blank,
          sciverseSession: sciverseSessionPayload,
        })
      }

      remoteSessions.sort((a, b) => (Date.parse(b.lastMessageAt || b.updatedAt || '') || 0) - (Date.parse(a.lastMessageAt || a.updatedAt || '') || 0))
      return {
        localMachineId: resolvedLocalId,
        remoteSessions,
        remoteActiveTasks,
        hiddenProjectIds: [...hiddenProjectIds],
        hiddenSessionIds: [...hiddenSessionIds],
      }
    }

    async function readSciverseNativeMeshJson(mesh, invokePromise, { timeoutMs = 12_000 } = {}) {
      let reqId = null
      let done = false
      let timer = null
      try {
        const head = await Promise.race([
          Promise.resolve(invokePromise),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('sciverse native mesh timeout')), timeoutMs)
          }),
        ])
        if (!head || typeof head !== 'object') return null
        reqId = head.requestId ?? null
        if (typeof head.status === 'number' && (head.status < 200 || head.status >= 300)) {
          return null
        }
        if (!reqId || typeof mesh?.read !== 'function') return null
        const chunks = []
        let totalBytes = 0
        for (let i = 0; i < 2000; i += 1) {
          const chunk = await mesh.read(reqId)
          if (!chunk || chunk.error) return null
          if (chunk.done) {
            done = true
            break
          }
          if (chunk.bytes) {
            const arr = chunk.bytes instanceof Uint8Array ? chunk.bytes : new Uint8Array(chunk.bytes)
            totalBytes += arr.byteLength
            if (totalBytes > 4 * 1024 * 1024) return null
            chunks.push(arr)
          }
        }
        const merged = new Uint8Array(totalBytes)
        let offset = 0
        for (const c of chunks) {
          merged.set(c, offset)
          offset += c.byteLength
        }
        const text = typeof TextDecoder === 'function' ? new TextDecoder('utf-8').decode(merged) : ''
        return text ? JSON.parse(text) : null
      } catch (err) {
        void err
        return null
      } finally {
        if (timer) clearTimeout(timer)
        if (reqId && !done && typeof mesh?.cancel === 'function') {
          try { void Promise.resolve(mesh.cancel(reqId)).catch(() => {}) } catch (err) { void err }
        }
      }
    }

    async function collectSciversePagedItems(fetchPage, maxPages = 8) {
      const out = []
      const seenCursors = new Set()
      let after
      for (let i = 0; i < maxPages; i += 1) {
        const page = await fetchPage(after)
        if (!page || !Array.isArray(page.items)) break
        out.push(...page.items)
        const next = page.nextCursor
        if (next === undefined || next === null || next === '') break
        const key = String(next)
        if (seenCursors.has(key)) break
        seenCursors.add(key)
        after = key
      }
      return out
    }

    async function fetchSciverseMeshCatalog(env = resolveSciverseHostWindow(), { cachedMeta = null, refreshMeta = true } = {}) {
      if (!env || typeof env !== 'object') return null
      const mesh = env.sciverseNativeMesh
      const meshReq = typeof env.sciverseMeshRequest === 'function' ? env.sciverseMeshRequest : null
      const scvSessions = env.sciverseSessions
      const canReuseMeta = Boolean(
        !refreshMeta
        && cachedMeta
        && cachedMeta.localMachineId
        && Array.isArray(cachedMeta.projects)
        && cachedMeta.projects.length > 0,
      )
      const readLocalIdentity = async () => {
        let machineId = cachedMeta?.localMachineId || ''
        let machineName = cachedMeta?.localMachineName || ''
        if (canReuseMeta && machineId) return { machineId, machineName }
        if (typeof env.sciverseProduct?.meshMembershipStatus === 'function') {
          try {
            const membership = await Promise.resolve(env.sciverseProduct.meshMembershipStatus())
            if (membership && !membership.leftMesh && membership.machineId != null && String(membership.machineId).trim()) {
              machineId = String(membership.machineId).trim()
            }
          } catch (err) { void err }
        }
        if ((!machineId || !machineName) && typeof env.sciverseProduct?.localWorkspaceStatus === 'function') {
          try {
            const wsStatus = await Promise.resolve(env.sciverseProduct.localWorkspaceStatus())
            if (!machineId && wsStatus && !wsStatus.leftMesh && wsStatus.machineId != null && String(wsStatus.machineId).trim()) {
              machineId = String(wsStatus.machineId).trim()
            }
            if (!machineName && typeof wsStatus?.machineName === 'string' && wsStatus.machineName.trim()) {
              machineName = wsStatus.machineName.trim()
            }
          } catch (err) { void err }
        }
        return { machineId, machineName }
      }

      if (mesh && typeof mesh.listSessions === 'function' && typeof mesh.read === 'function') {
        const [machines, projects, sessionsPayload, identity] = await Promise.all([
          canReuseMeta
            ? Promise.resolve(cachedMeta.machines)
            : (typeof mesh.listMachines === 'function'
              ? collectSciversePagedItems((after) => readSciverseNativeMeshJson(mesh, mesh.listMachines(after)))
              : Promise.resolve([])),
          canReuseMeta
            ? Promise.resolve(cachedMeta.projects)
            : (typeof mesh.listProjects === 'function'
              ? collectSciversePagedItems((after) => readSciverseNativeMeshJson(mesh, mesh.listProjects(undefined, after)))
              : Promise.resolve([])),
          readSciverseNativeMeshJson(mesh, mesh.listSessions()),
          readLocalIdentity(),
        ])
        const sessions = Array.isArray(sessionsPayload?.items) ? sessionsPayload.items : []
        return {
          machines,
          projects,
          sessions,
          localMachineId: identity.machineId,
          localMachineName: identity.machineName,
          source: 'native-mesh',
        }
      }

      if (meshReq) {
        const readReqJson = async (path) => {
          try {
            const res = await meshReq(path, { method: 'GET' })
            if (!res?.ok) return null
            return await res.json().catch(() => null)
          } catch (err) {
            void err
            return null
          }
        }
        const [machines, projects, sessionsPayload, identity] = await Promise.all([
          collectSciversePagedItems((after) => readReqJson('/v1/machines?limit=100' + (after ? '&after=' + encodeURIComponent(after) : ''))),
          collectSciversePagedItems((after) => readReqJson('/v1/projects?limit=100' + (after ? '&after=' + encodeURIComponent(after) : ''))),
          readReqJson('/v1/sessions'),
          readLocalIdentity(),
        ])
        const sessions = Array.isArray(sessionsPayload?.items) ? sessionsPayload.items : []
        return {
          machines,
          projects,
          sessions,
          localMachineId: identity.machineId,
          localMachineName: identity.machineName,
          source: 'mesh-request',
        }
      }

      if (scvSessions && typeof scvSessions.list === 'function') {
        const readResJson = async (promise) => {
          try {
            const res = await promise
            if (!res?.ok) return null
            return await res.json().catch(() => null)
          } catch (err) {
            void err
            return null
          }
        }
        const [machines, projects, listed, identity] = await Promise.all([
          typeof scvSessions.listMachines === 'function'
            ? collectSciversePagedItems((after) => readResJson(scvSessions.listMachines(after)))
            : Promise.resolve([]),
          typeof scvSessions.listProjects === 'function'
            ? collectSciversePagedItems((after) => readResJson(scvSessions.listProjects(undefined, after)))
            : Promise.resolve([]),
          Promise.resolve(scvSessions.list()).catch(() => null),
          readLocalIdentity(),
        ])
        const sessions = Array.isArray(listed?.items) ? listed.items : []
        return {
          machines,
          projects,
          sessions,
          localMachineId: identity.machineId,
          localMachineName: identity.machineName,
          source: 'sciverse-sessions',
        }
      }

      return null
    }

    /**
     * 直接扫描星河启智/DSH 侧边栏 DOM 中真实渲染的运行中（data-state="ongoing"）
     * 与等待拍板（data-state="warning"）会话行，作为跨设备任务同步的零延迟实时源。
     */
    function scanSidebarActiveTasks(doc = typeof document !== 'undefined' ? document : null) {
      const activeTasks = []
      const idleSessionIds = new Set()
      if (!doc || typeof doc.querySelectorAll !== 'function') {
        return { activeTasks, idleSessionIds }
      }
      try {
        const rows = doc.querySelectorAll('[data-row-key]')
        let currentWorkspaceLabel = ''
        let currentWorkspaceInternal = false
        let currentWorkspaceAssistant = false
        const seen = new Set()
        for (const row of rows) {
          const key = String(row.getAttribute?.('data-row-key') || '')
          if (key.startsWith('workspace:')) {
            const label = String(row.querySelector?.('[class*="title"]')?.textContent ?? row.textContent ?? '').trim()
            const lower = label.toLowerCase()
            currentWorkspaceLabel = label
            currentWorkspaceInternal = lower === '.analysis-workspace' || lower === '.routine-workspace'
            currentWorkspaceAssistant = lower === '.assistant-workspace'
            continue
          }
          if (!key.startsWith('session:')) continue
          const sid = key.slice('session:'.length).trim()
          if (!sid || seen.has(sid)) continue
          seen.add(sid)
          const className = String(row.className || '').toLowerCase()
          if (className.includes('archived') || row.getAttribute?.('aria-description')) {
            idleSessionIds.add(sid)
            continue
          }
          if (currentWorkspaceInternal) continue
          const hasWaiting = Boolean(row.querySelector?.('[data-state="warning"]'))
          const hasOngoing = Boolean(row.querySelector?.('[data-state="ongoing"]'))
          if (!hasWaiting && !hasOngoing) {
            idleSessionIds.add(sid)
            continue
          }
          const rawTitle = String(row.querySelector?.('[class*="title"]')?.textContent ?? '').trim()
          if (isInternalBackgroundSessionTitle(rawTitle)) continue
          const isWorktreeLabel = /^tk_[a-f0-9]{8,24}$/i.test(currentWorkspaceLabel)
          const displayProject = currentWorkspaceAssistant
            ? (rawTitle || '小助理')
            : ((!currentWorkspaceLabel || isWorktreeLabel) ? (rawTitle || '运行中任务') : currentWorkspaceLabel)
          activeTasks.push({
            sessionId: sid,
            project: displayProject.slice(0, 48),
            title: (rawTitle || displayProject).slice(0, 80),
            state: hasWaiting ? 'WAITING' : 'RUNNING',
            source: 'dom',
          })
        }
      } catch (err) {
        void err
      }
      return { activeTasks, idleSessionIds }
    }

    function fuseActiveTasks({ meshTasks = [], domScan = null, injectedSessionsById = null } = {}) {
      const byId = new Map()
      const domIdle = domScan?.idleSessionIds instanceof Set ? domScan.idleSessionIds : new Set()
      const domActive = Array.isArray(domScan?.activeTasks) ? domScan.activeTasks : []
      const domActiveIds = new Set(domActive.map((t) => t.sessionId))

      for (const task of Array.isArray(meshTasks) ? meshTasks : []) {
        const sid = String(task?.sessionId || '').trim()
        if (!sid) continue
        // 若侧边栏 DOM 明确正在展示该会话且已无 ongoing/warning 标记，说明已结束，立即收口
        if (domIdle.has(sid) && !domActiveIds.has(sid)) continue
        byId.set(sid, task)
      }
      for (const domTask of domActive) {
        const sid = String(domTask?.sessionId || '').trim()
        if (!sid) continue
        const prev = byId.get(sid)
        if (prev) {
          if (domTask.state === 'WAITING' && prev.state !== 'WAITING') {
            byId.set(sid, { ...prev, state: 'WAITING' })
          }
        } else {
          byId.set(sid, domTask)
        }
      }
      if (injectedSessionsById && typeof injectedSessionsById === 'object') {
        for (const [rawId, row] of Object.entries(injectedSessionsById)) {
          const sid = String(row?.id || rawId || '').trim()
          if (!sid || byId.has(sid) || row?.archived) continue
          const isWaiting = Boolean(row?.pendingInteraction)
          const isRunning = row?.running === true || String(row?.state || '').toUpperCase() === 'RUNNING'
          if (!isWaiting && !isRunning) continue
          const cwd = String(row?.cwd || '').trim()
          if (/(?:^|[\\/])\.(?:analysis-workspace|routine-workspace)(?:[\\/]|$)/i.test(cwd)) continue
          const title = String(row?.displayTitle || row?.title || '').trim()
          if (isInternalBackgroundSessionTitle(title)) continue
          const projBase = cwd ? pathBasenameClient(cwd) : ''
          const proj = (projBase && projBase.toLowerCase() !== '.assistant-workspace' && !/^tk_[a-f0-9]{8,24}$/i.test(projBase))
            ? projBase
            : (title || '运行中任务')
          byId.set(sid, {
            sessionId: sid,
            project: proj.slice(0, 48),
            title: (title || proj).slice(0, 80),
            state: isWaiting ? 'WAITING' : 'RUNNING',
            source: 'sessions-store',
          })
        }
      }
      return [...byId.values()]
    }

    let pendingSciverseRemoteRefresh = null
    let lastSciverseRemoteRefreshAt = 0
    let cachedSciverseMeta = null
    let lastSciverseMetaRefreshAt = 0
    let lastMeshActiveTasks = []
    let lastMeshCatalogStats = {
      meshAvailable: false,
      localMachineId: '',
      totalMeshSessions: 0,
      remoteAssistantCount: 0,
      lastError: '',
    }
    let lastRemoteTasksSig = ''
    let lastRemoteTasksPostAt = 0
    let activeClientCtx = null
    function syncFusedActiveTasksToPet({ force = false, source = 'mesh', ctx = activeClientCtx } = {}) {
      const hostWin = resolveSciverseHostWindow()
      const doc = (typeof document !== 'undefined' && document) || hostWin?.document || null
      const domScan = scanSidebarActiveTasks(doc)
      const localById = readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null
      const fused = fuseActiveTasks({
        meshTasks: lastMeshActiveTasks,
        domScan,
        injectedSessionsById: localById,
      })
      const tasksSig = JSON.stringify(fused.map((t) => [t.sessionId, t.state, t.project]))
      const nowPost = Date.now()
      // 非星河启智（无 Mesh）环境下若既无活跃任务也从未上报过活跃任务，跳过空白启动上报，避免污染纯 DSH 请求流
      if (!lastMeshCatalogStats.meshAvailable && fused.length === 0 && !lastRemoteTasksSig) {
        return { fused, domScan }
      }
      const needTaskPost = force
        || tasksSig !== lastRemoteTasksSig
        || (fused.length > 0 && nowPost - lastRemoteTasksPostAt >= 45_000)
      if (needTaskPost) {
        lastRemoteTasksSig = tasksSig
        lastRemoteTasksPostAt = nowPost
        void fetch(PET_REMOTE_TASKS_API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tasks: fused.map((t) => ({
              sessionId: t.sessionId,
              project: t.project,
              title: t.title,
              state: t.state,
              machineId: t.machineId,
              machineName: t.machineName,
            })),
            meta: {
              source,
              meshAvailable: lastMeshCatalogStats.meshAvailable,
              localMachineId: lastMeshCatalogStats.localMachineId,
              totalMeshSessions: lastMeshCatalogStats.totalMeshSessions,
              meshActiveCount: lastMeshActiveTasks.length,
              domActiveCount: domScan.activeTasks.length,
              remoteAssistantCount: lastMeshCatalogStats.remoteAssistantCount,
              lastError: lastMeshCatalogStats.lastError,
            },
          }),
          cache: 'no-store',
        }).then((res) => {
          if (!res?.ok) lastRemoteTasksSig = ''
        }).catch((err) => {
          void err
          lastRemoteTasksSig = ''
        })
      }
      return { fused, domScan }
    }

    function refreshSciverseRemoteSessions({ force = false, fastOnly = false, ctx = activeClientCtx } = {}) {
      const env = resolveSciverseHostWindow()
      const hasMesh = Boolean(env && (env.sciverseNativeMesh || typeof env.sciverseMeshRequest === 'function' || env.sciverseSessions))
      lastMeshCatalogStats.meshAvailable = hasMesh
      if (!hasMesh) {
        syncFusedActiveTasksToPet({ force, source: 'dom-only', ctx })
        return Promise.resolve(null)
      }
      const nowMs = Date.now()
      const minGapMs = fastOnly ? 3_500 : 10_000
      if (!force && nowMs - lastSciverseRemoteRefreshAt < minGapMs && pendingSciverseRemoteRefresh === null) {
        return Promise.resolve(null)
      }
      if (pendingSciverseRemoteRefresh) return pendingSciverseRemoteRefresh
      pendingSciverseRemoteRefresh = (async () => {
        try {
          const needMeta = force || !cachedSciverseMeta || !cachedSciverseMeta.localMachineId || (Date.now() - lastSciverseMetaRefreshAt >= 45_000)
          let catalog = await fetchSciverseMeshCatalog(env, { cachedMeta: cachedSciverseMeta, refreshMeta: needMeta })
          if (!catalog) {
            lastMeshCatalogStats.lastError = 'catalog-null'
            syncFusedActiveTasksToPet({ force, source: 'dom-fallback', ctx })
            return null
          }
          if (!needMeta && cachedSciverseMeta) {
            const knownPids = new Set(cachedSciverseMeta.projects.map((p) => String(p?.id ?? '')))
            const hasUnknownProject = catalog.sessions.some((s) => s?.projectId && !knownPids.has(String(s.projectId)))
            if (hasUnknownProject) {
              const fullCatalog = await fetchSciverseMeshCatalog(env, { cachedMeta: null, refreshMeta: true })
              if (fullCatalog) catalog = fullCatalog
            }
          }
          if (needMeta || !cachedSciverseMeta || catalog.projects.length > (cachedSciverseMeta.projects?.length ?? 0)) {
            cachedSciverseMeta = {
              machines: catalog.machines,
              projects: catalog.projects,
              localMachineId: catalog.localMachineId || '',
              localMachineName: catalog.localMachineName || '',
            }
            lastSciverseMetaRefreshAt = Date.now()
          }
          lastSciverseRemoteRefreshAt = Date.now()
          const policy = workbenchBridge.getHiddenWorkspacePolicy()
          const localById = readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null
          const localSessionIds = localById && typeof localById === 'object' ? new Set(Object.keys(localById)) : null
          const matched = matchSciverseUnifiedCatalog({
            machines: catalog.machines,
            projects: catalog.projects,
            sessions: catalog.sessions,
            localMachineId: catalog.localMachineId || '',
            localMachineName: catalog.localMachineName || '',
            localSessionIds,
            policy,
          })
          lastMeshActiveTasks = matched.remoteActiveTasks
          lastMeshCatalogStats = {
            meshAvailable: true,
            localMachineId: matched.localMachineId || catalog.localMachineId || '',
            totalMeshSessions: catalog.sessions.length,
            remoteAssistantCount: matched.remoteSessions.length,
            lastError: '',
          }
          workbenchBridge.rememberRemoteTaskSessions(matched.remoteActiveTasks)
          const { fused } = syncFusedActiveTasksToPet({ force, source: catalog.source || 'mesh', ctx })
          const changed = workbenchBridge.setRemoteAssistantSessions(
            matched.remoteSessions,
            matched.hiddenProjectIds,
            matched.hiddenSessionIds,
          )
          if (changed || force) {
            const res = await fetch(`${WORKBENCH_API}/assistant-sessions/remote-sync`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                sessions: matched.remoteSessions,
                hiddenProjectIds: matched.hiddenProjectIds,
                hiddenSessionIds: matched.hiddenSessionIds,
              }),
              cache: 'no-store',
            }).catch(() => null)
            if (res?.ok) {
              const data = await res.json().catch(() => null)
              if (data) applyAssistantSessionsPayload(data)
            }
          }
          return { ...matched, fusedActiveTasks: fused }
        } catch (err) {
          lastMeshCatalogStats.lastError = err instanceof Error ? err.message : String(err)
          syncFusedActiveTasksToPet({ force: false, source: 'dom-on-err', ctx })
          return null
        } finally {
          pendingSciverseRemoteRefresh = null
        }
      })()
      return pendingSciverseRemoteRefresh
    }

    function mergeLiveAssistantSessions(sessions, liveById, fallbackId = null, fallbackBlank = false) {
      const policy = workbenchBridge.getHiddenWorkspacePolicy()
      const list = Array.isArray(sessions) && sessions.length > 0
        ? sessions.filter((item) => !isExcludedAssistantSessionItem(item, policy))
        : (fallbackId ? [{ sessionId: fallbackId, title: '小助理', status: 'idle', busy: false, blank: fallbackBlank, active: true }] : [])
      return list.reduce((acc, item) => {
        const live = liveById?.[item.sessionId]
        if (!live) {
          acc.push(item)
          return acc
        }
        const liveTitle = (typeof live.title === 'string' && live.title.trim()) ? live.title.trim() : item.title
        const liveCwd = (typeof live.cwd === 'string' && live.cwd.trim()) ? live.cwd.trim() : item.cwd
        if (isExcludedAssistantSessionItem({ ...item, title: liveTitle, cwd: liveCwd }, policy)) {
          return acc
        }
        const liveRunning = Boolean(live.running || live.busy || live.status === 'running' || live.status === 'working')
        const liveWaiting = live.status === 'waiting'
        acc.push({
          ...item,
          title: liveTitle,
          blank: typeof live.blank === 'boolean' ? live.blank : item.blank,
          busy: Boolean(item.busy || liveRunning || liveWaiting),
          status: liveWaiting ? 'waiting' : (liveRunning ? 'working' : item.status),
        })
        return acc
      }, [])
    }

    function formatRelativeBrief(isoStr) {
      if (!isoStr) return ''
      const ms = Date.parse(String(isoStr))
      if (!Number.isFinite(ms)) return ''
      const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
      if (diffSec < 60) return '刚刚'
      const diffMin = Math.floor(diffSec / 60)
      if (diffMin < 60) return `${diffMin}分钟前`
      const diffHour = Math.floor(diffMin / 60)
      if (diffHour < 24) return `${diffHour}小时前`
      const diffDay = Math.floor(diffHour / 24)
      return diffDay === 1 ? '昨天' : `${diffDay}天前`
    }

    let pendingAssistantSessionsRefresh = null
    function applyAssistantSessionsPayload(data) {
      if (!data || typeof data !== 'object') return data
      if (Array.isArray(data.sessions)) {
        workbenchBridge.setAssistantSessions(data.sessions)
      }
      if (data.hiddenWorkspacePolicy && typeof data.hiddenWorkspacePolicy === 'object') {
        workbenchBridge.setHiddenWorkspacePolicy(data.hiddenWorkspacePolicy)
      }
      const sid = data?.binding?.sessionId ?? data?.activeSessionId ?? null
      const cwd = data?.binding?.cwd ?? null
      if (cwd) workbenchBridge.setSessionCwd(cwd)
      if (sid) workbenchBridge.setSessionId(sid)
      return data
    }

    function refreshAssistantSessions({ refresh = false } = {}) {
      if (pendingAssistantSessionsRefresh) return pendingAssistantSessionsRefresh
      const url = `${WORKBENCH_API}/assistant-sessions${refresh ? '?refresh=1' : ''}`
      pendingAssistantSessionsRefresh = fetch(url, { cache: 'no-store' })
        .then(async (res) => {
          if (!res.ok) return null
          const data = await res.json().catch(() => null)
          const applied = applyAssistantSessionsPayload(data)
          if (refresh) void refreshSciverseRemoteSessions({ force: true })
          return applied
        })
        .catch(() => null)
        .finally(() => { pendingAssistantSessionsRefresh = null })
      return pendingAssistantSessionsRefresh
    }

    async function createAssistantSessionApi({ select = true, title } = {}) {
      const res = await fetch(`${WORKBENCH_API}/assistant-sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ select, ...(title ? { title } : {}) }),
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`)
      return applyAssistantSessionsPayload(data)
    }

    async function selectAssistantSessionApi(targetSessionId) {
      const res = await fetch(`${WORKBENCH_API}/assistant-session/select`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: targetSessionId }),
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`)
      return applyAssistantSessionsPayload(data)
    }

    async function renameAssistantSessionApi(targetSessionId, title) {
      const res = await fetch(`${WORKBENCH_API}/assistant-sessions/${encodeURIComponent(targetSessionId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`)
      return applyAssistantSessionsPayload(data)
    }

    async function removeAssistantSessionApi(targetSessionId) {
      const res = await fetch(`${WORKBENCH_API}/assistant-sessions/${encodeURIComponent(targetSessionId)}`, {
        method: 'DELETE',
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`)
      return applyAssistantSessionsPayload(data)
    }

    function openSciverseOrLocalSession(ctx, itemOrId, { allowWorkbenchFallback = false } = {}) {
      const sid = typeof itemOrId === 'string' ? itemOrId : itemOrId?.sessionId
      if (!sid) return false
      const openSession = resolveSessionOpener(ctx)
      const layout = readClientService(ctx, 'layout')
      const liveById = readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null
      const live = liveById?.[sid]
      const knownItem = (typeof itemOrId === 'object' && itemOrId?.sciverseSession ? itemOrId : null)
        ?? workbenchBridge.getRemoteAssistantSession(sid)
        ?? workbenchBridge.getAssistantSessions().find((s) => s?.sessionId === sid)
        ?? (typeof itemOrId === 'object' ? itemOrId : null)
      const isRemote = Boolean(
        knownItem?.remoteMachine
        || (typeof itemOrId === 'object' && itemOrId?.remoteMachine === true)
        || (knownItem?.sciverseSession && !live),
      )

      if (isRemote) {
        const hostWin = resolveSciverseHostWindow()
        const scvOpen = hostWin?.__SCIVERSE_OPEN_SESSION__ ?? null
        if (typeof scvOpen === 'function') {
          const payload = knownItem?.sciverseSession ?? sid
          try { layout?.selectPanel?.(null) } catch (err) { void err }
          void Promise.resolve(scvOpen(payload)).catch((err) => {
            console.warn('[dsh-assistant] 通过星河启智打开跨端会话失败:', sid, err)
          })
          hostWin?.focus?.()
          return true
        }
      }

      const isBlank = live ? live.blank === true : Boolean(knownItem?.blank === true)
      if (allowWorkbenchFallback && isBlank && typeof layout?.selectPanel === 'function') {
        workbenchBridge.setSessionId(sid)
        workbenchBridge.setRailOpen(true)
        layout.selectPanel('dsh-assistant')
        void selectAssistantSessionApi(sid).catch(() => {})
        window.focus?.()
        return true
      }
      const hostWinLocal = resolveSciverseHostWindow()
      const scvOpenLocal = hostWinLocal?.__SCIVERSE_OPEN_SESSION__ ?? null
      if (typeof scvOpenLocal === 'function') {
        try { layout?.selectPanel?.(null) } catch (err) { void err }
        void Promise.resolve(scvOpenLocal(live ? { id: sid, local: true } : sid)).catch((err) => {
          console.warn('[dsh-assistant] 通过星河启智打开会话失败，回退原生打开:', sid, err)
          if (typeof openSession === 'function') openSession(sid)
        })
        hostWinLocal?.focus?.()
        return true
      }
      if (typeof openSession === 'function') {
        openSession(sid)
        window.focus?.()
        return true
      }
      if (typeof layout?.selectPanel === 'function') {
        workbenchBridge.setSessionId(sid)
        workbenchBridge.setRailOpen(true)
        layout.selectPanel('dsh-assistant')
        window.focus?.()
        return true
      }
      return false
    }

    function openAssistantSessionTarget(ctx, item, { preferStandalone = true } = {}) {
      const sid = typeof item === 'string' ? item : item?.sessionId
      if (!sid) return
      const liveById = readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null
      const live = liveById?.[sid]
      const remoteMeta = (typeof item === 'object' && item?.remoteMachine ? item : null)
        ?? workbenchBridge.getRemoteAssistantSession(sid)
      if (remoteMeta?.remoteMachine || (remoteMeta?.sciverseSession && !live)) {
        openSciverseOrLocalSession(ctx, remoteMeta, { allowWorkbenchFallback: false })
        return
      }
      workbenchBridge.setSessionId(sid)
      void selectAssistantSessionApi(sid).catch(() => {})
      openSciverseOrLocalSession(ctx, item, { allowWorkbenchFallback: !preferStandalone || Boolean(live ? live.blank === true : item?.blank === true) })
    }

    function AssistantSessionsPopover({
      anchorRect,
      placement = 'bottom',
      sessions = [],
      currentSessionId = null,
      activeSessionId = null,
      palette,
      busyAction = false,
      onSelect,
      onCreate,
      onRename,
      onRemove,
      onOpenWorkbench,
      onClose,
    }) {
      const popRef = useRef(null)
      const [editingId, setEditingId] = useState(null)
      const [draft, setDraft] = useState('')

      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const onMouseDown = (event) => {
          if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(event.target)) return
          onClose?.()
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            if (editingId) { setEditingId(null); setDraft('') }
            else onClose?.()
          }
        }
        document.addEventListener('mousedown', onMouseDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onMouseDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [onClose, editingId])

      const width = 288
      const viewportW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280
      const viewportH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 800
      const leftRaw = anchorRect ? anchorRect.left : 16
      const left = Math.max(8, Math.min(leftRaw, viewportW - width - 8))
      const posStyle = placement === 'top' && anchorRect
        ? { left, bottom: Math.max(8, viewportH - anchorRect.top + 6) }
        : { left, top: Math.min(viewportH - 120, Math.max(8, (anchorRect ? anchorRect.bottom : 48) + 6)) }

      const commitRename = (sessionId) => {
        const nextTitle = draft.trim()
        setEditingId(null)
        setDraft('')
        if (nextTitle && typeof onRename === 'function') onRename(sessionId, nextTitle)
      }

      const content = React.createElement('div', {
        ref: popRef,
        'data-wb-assistant-popover': 'true',
        role: 'dialog',
        'aria-label': '切换小助理会话',
        style: {
          position: 'fixed',
          zIndex: 9999,
          width,
          ...posStyle,
          borderRadius: 'var(--dsw-radius-lg, 12px)',
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
          background: 'var(--dsw-menu-surface-fill, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #ffffff)))',
          color: 'var(--dsw-alias-label-primary, inherit)',
          boxShadow: '0 12px 32px rgba(0, 0, 0, 0.24)',
          overflow: 'hidden',
          fontSize: 12.5,
        },
      },
        React.createElement('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 10px',
            borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
          },
        },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            React.createElement('strong', { style: { fontSize: 12.5, fontWeight: 600 } }, '小助理会话'),
            React.createElement('span', {
              style: {
                fontSize: 10.5,
                padding: '1px 6px',
                borderRadius: 999,
                background: palette.subtleBg,
                color: 'var(--dsw-alias-label-secondary, inherit)',
              },
            }, `${sessions.length}`),
          ),
          typeof onOpenWorkbench === 'function' ? React.createElement('button', {
            type: 'button',
            'data-wb-switcher-workbench': 'true',
            onClick: () => { onOpenWorkbench(); onClose?.() },
            style: {
              border: 'none',
              background: 'transparent',
              color: palette.brandFg,
              fontSize: 11.5,
              cursor: 'pointer',
              padding: '2px 4px',
            },
          }, '工作台 ↗') : null,
        ),
        React.createElement('div', {
          style: {
            maxHeight: 280,
            overflowY: 'auto',
            padding: '6px',
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
          },
        },
          sessions.length === 0
            ? React.createElement('div', {
              style: { padding: '14px 8px', textAlign: 'center', fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' },
            }, '暂无小助理会话，点下方即可新建')
            : sessions.map((item) => {
              const isCurrent = Boolean(currentSessionId ? item.sessionId === currentSessionId : item.sessionId === activeSessionId)
              const isWaiting = item.status === 'waiting'
              const isError = item.status === 'error'
              const isBusy = Boolean(item.busy || item.status === 'working' || item.status === 'thinking')
              const dotColor = isWaiting
                ? palette.warnFg
                : isError
                  ? palette.errFg
                  : isBusy
                    ? palette.brandFg
                    : isCurrent
                      ? palette.okFg
                      : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.45))'
              const statusText = isWaiting ? '待确认' : isBusy ? '忙碌' : isError ? '出错' : (item.blank ? '新对话' : '')
              const timeText = formatRelativeBrief(item.lastMessageAt || item.updatedAt)
              const isEditing = editingId === item.sessionId

              return React.createElement('div', {
                key: item.sessionId,
                'data-wb-switcher-item': item.sessionId,
                'data-current': isCurrent ? 'true' : 'false',
                'data-busy': isBusy ? 'true' : 'false',
                onClick: () => {
                  if (isEditing || busyAction) return
                  onSelect?.(item)
                  onClose?.()
                },
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '7px 8px',
                  borderRadius: 'var(--dsw-radius-md, 8px)',
                  cursor: busyAction ? 'wait' : 'pointer',
                  background: isCurrent ? 'var(--dsw-specific-sidebar-nav-item-active, rgba(47,84,235,0.10))' : 'transparent',
                  border: `1px solid ${isCurrent ? palette.brandBorder : 'transparent'}`,
                },
              },
                React.createElement('span', {
                  'aria-hidden': true,
                  style: {
                    width: 7,
                    height: 7,
                    borderRadius: 999,
                    flex: 'none',
                    background: dotColor,
                  },
                }),
                React.createElement('div', { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                  isEditing
                    ? React.createElement('input', {
                      type: 'text',
                      value: draft,
                      autoFocus: true,
                      maxLength: 40,
                      onClick: (e) => e.stopPropagation(),
                      onChange: (e) => setDraft(e.target.value),
                      onBlur: () => commitRename(item.sessionId),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter') commitRename(item.sessionId)
                        else if (e.key === 'Escape') { setEditingId(null); setDraft('') }
                      },
                      style: {
                        width: '100%',
                        fontSize: 12,
                        padding: '1px 4px',
                        borderRadius: 4,
                        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.4))',
                        background: 'var(--dsw-alias-bg-base, transparent)',
                        color: 'var(--dsw-alias-label-primary, inherit)',
                      },
                    })
                    : React.createElement('div', {
                      style: { display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 },
                    },
                      React.createElement('span', {
                        onDoubleClick: (e) => {
                          e.stopPropagation()
                          if (busyAction || typeof onRename !== 'function') return
                          setEditingId(item.sessionId)
                          setDraft(item.title || '小助理')
                        },
                        title: `${item.title || '小助理'}（双击重命名）`,
                        style: {
                          fontWeight: isCurrent ? 600 : 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          minWidth: 0,
                        },
                      }, item.title || '小助理'),
                      isCurrent ? React.createElement('span', {
                        style: {
                          fontSize: 10,
                          padding: '0 4px',
                          borderRadius: 4,
                          background: palette.brandBg,
                          color: palette.brandFg,
                          flex: 'none',
                        },
                      }, '当前') : null,
                      item.recent && !isCurrent ? React.createElement('span', {
                        style: {
                          fontSize: 10,
                          padding: '0 4px',
                          borderRadius: 4,
                          background: palette.subtleBg,
                          color: 'var(--dsw-alias-label-secondary, inherit)',
                          flex: 'none',
                        },
                      }, '最近') : null,
                      item.remotePath && item.platformLabel ? React.createElement('span', {
                        title: item.machineName ? `${item.platformLabel} · ${item.machineName}` : (item.cwd || item.platformLabel),
                        style: {
                          fontSize: 10,
                          padding: '0 4px',
                          borderRadius: 4,
                          background: palette.subtleBg,
                          color: 'var(--dsw-alias-label-tertiary, inherit)',
                          flex: 'none',
                        },
                      }, item.platformLabel) : null,
                    ),
                  (statusText || timeText) ? React.createElement('div', {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 10.5,
                      color: isWaiting ? palette.warnFg : isBusy ? palette.brandFg : 'var(--dsw-alias-label-tertiary, inherit)',
                    },
                  },
                    statusText ? React.createElement('span', null, statusText) : null,
                    timeText ? React.createElement('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, timeText) : null,
                  ) : null,
                ),
                sessions.length > 1 && typeof onRemove === 'function' ? React.createElement('button', {
                  type: 'button',
                  'data-wb-switcher-close': item.sessionId,
                  'aria-label': `移出 ${item.title || '小助理'}`,
                  title: '移出小助理列表',
                  disabled: busyAction,
                  onClick: (e) => {
                    e.stopPropagation()
                    onRemove(item.sessionId)
                  },
                  style: {
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-tertiary, inherit)',
                    cursor: 'pointer',
                    padding: '2px 4px',
                    fontSize: 12,
                    lineHeight: 1,
                    flex: 'none',
                  },
                }, '×') : null,
              )
            }),
        ),
        React.createElement('div', {
          style: {
            padding: '6px',
            borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18))',
          },
        },
          React.createElement('button', {
            type: 'button',
            'data-wb-switcher-create': 'true',
            disabled: busyAction,
            onClick: () => {
              onCreate?.()
              onClose?.()
            },
            style: {
              width: '100%',
              padding: '6px 10px',
              borderRadius: 'var(--dsw-radius-md, 8px)',
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
              background: 'transparent',
              color: 'var(--dsw-alias-label-primary, inherit)',
              cursor: busyAction ? 'wait' : 'pointer',
              fontSize: 12,
              fontWeight: 500,
              textAlign: 'center',
            },
          }, '+ 新建小助理对话'),
        ),
      )

      if (typeof createPortal === 'function' && typeof document !== 'undefined' && document.body) {
        return createPortal(content, document.body)
      }
      return content
    }

    function useSyncedAssistantSessions(ctx, useSessionsHook) {
      const [sessions, setSessions] = useState(() => workbenchBridge.getAssistantSessions())
      const [activeId, setActiveId] = useState(() => workbenchBridge.getSessionId())
      const [busyAction, setBusyAction] = useState(false)
      const hookById = typeof useSessionsHook === 'function' ? useSessionsHook((s) => s?.byId) : undefined
      const liveById = hookById ?? readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null

      useEffect(() => {
        const u1 = workbenchBridge.subscribe('assistantSessions', (next) => setSessions(Array.isArray(next) ? [...next] : []))
        const u2 = workbenchBridge.subscribe('session', (next) => setActiveId(next || null))
        if (workbenchBridge.getAssistantSessions().length === 0) {
          void refreshAssistantSessions()
        }
        return () => { u1(); u2() }
      }, [])

      const merged = mergeLiveAssistantSessions(sessions, liveById, activeId, false)

      const handleCreate = async () => {
        if (busyAction) return
        setBusyAction(true)
        try {
          const created = await createAssistantSessionApi({ select: true })
          const target = created?.session ?? (created?.activeSessionId ? { sessionId: created.activeSessionId, blank: true } : null)
          if (target) openAssistantSessionTarget(ctx, target, { preferStandalone: false })
        } catch (err) {
          console.warn('[dsh-assistant] 新建小助理对话失败:', err)
        } finally {
          setBusyAction(false)
        }
      }

      const handleRename = async (sid, title) => {
        if (busyAction) return
        setBusyAction(true)
        try {
          const remoteMeta = workbenchBridge.getRemoteAssistantSession(sid)
          if (remoteMeta?.remoteMachine && typeof window !== 'undefined' && typeof window.__SCIVERSE_TASK_ACTION__ === 'function') {
            await window.__SCIVERSE_TASK_ACTION__(remoteMeta.sciverseSession, 'rename', title)
            await refreshSciverseRemoteSessions({ force: true })
          } else {
            await renameAssistantSessionApi(sid, title)
          }
        }
        catch (err) { console.warn('[dsh-assistant] 重命名小助理对话失败:', err) }
        finally { setBusyAction(false) }
      }

      const handleRemove = async (sid) => {
        if (busyAction) return
        setBusyAction(true)
        try { await removeAssistantSessionApi(sid) }
        catch (err) { console.warn('[dsh-assistant] 移出小助理对话失败:', err) }
        finally { setBusyAction(false) }
      }

      const handleOpenWorkbench = () => {
        const layout = readClientService(ctx, 'layout')
        workbenchBridge.setRailOpen(true)
        layout?.selectPanel?.('dsh-assistant')
      }

      return {
        sessions: merged,
        activeId,
        liveById,
        busyAction,
        handleCreate,
        handleRename,
        handleRemove,
        handleOpenWorkbench,
      }
    }

    /**
     * 独立小助理会话界面的顶部切换器（注册在 conversation.session.header.actions）。
     * 仅在当前打开的是小助理会话时出现，普通业务会话完全隐藏，零干扰。
     */
    function AssistantConversationHeaderSwitcher({ ctx, sessionId, useSessions }) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const btnRef = useRef(null)
      const [open, setOpen] = useState(false)
      const [anchorRect, setAnchorRect] = useState(null)
      const {
        sessions,
        activeId,
        liveById,
        busyAction,
        handleCreate,
        handleRename,
        handleRemove,
        handleOpenWorkbench,
      } = useSyncedAssistantSessions(ctx, useSessions)

      const isAssistant = Boolean(
        sessionId && (
          sessions.some((item) => item.sessionId === sessionId)
          || isAssistantWorkspaceCwd(liveById?.[sessionId]?.cwd)
        ),
      )

      useEffect(() => {
        if (isAssistant) void refreshAssistantSessions()
      }, [sessionId, isAssistant])

      if (!isAssistant) return null

      const anyWaiting = sessions.some((item) => item.status === 'waiting')
      const anyBusy = sessions.some((item) => item.busy || item.status === 'working' || item.status === 'thinking')
      const toggle = () => {
        if (!open) {
          const rect = btnRef.current?.getBoundingClientRect?.() ?? null
          setAnchorRect(rect)
          void refreshAssistantSessions({ refresh: true })
        }
        setOpen((v) => !v)
      }

      return React.createElement(React.Fragment, null,
        React.createElement('button', {
          ref: btnRef,
          type: 'button',
          'data-wb-header-switcher': 'true',
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          title: '查看并切换小助理会话',
          onClick: toggle,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            padding: '3px 9px',
            borderRadius: 999,
            border: `1px solid ${open ? palette.brandBorder : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.28))'}`,
            background: open ? palette.brandBg : 'var(--dsw-alias-bg-layer-1, transparent)',
            color: open ? palette.brandFg : 'var(--dsw-alias-label-primary, inherit)',
            fontSize: 12,
            fontWeight: 500,
            cursor: 'pointer',
            flex: 'none',
            lineHeight: 1.4,
          },
        },
          React.createElement(WorkbenchIcon, { size: 13, active: open }),
          React.createElement('span', null, '小助理会话'),
          React.createElement('span', {
            style: {
              fontSize: 10.5,
              padding: '0 5px',
              borderRadius: 999,
              background: palette.subtleBg,
              color: anyWaiting ? palette.warnFg : anyBusy ? palette.brandFg : 'var(--dsw-alias-label-secondary, inherit)',
              fontWeight: 600,
            },
          }, String(Math.max(1, sessions.length))),
          (anyWaiting || anyBusy) ? React.createElement('span', {
            'aria-hidden': true,
            style: {
              width: 6,
              height: 6,
              borderRadius: 999,
              background: anyWaiting ? palette.warnFg : palette.brandFg,
            },
          }) : null,
          React.createElement('span', { style: { fontSize: 10, opacity: 0.7 } }, '▾'),
        ),
        open ? React.createElement(AssistantSessionsPopover, {
          anchorRect,
          placement: 'bottom',
          sessions,
          currentSessionId: sessionId,
          activeSessionId: activeId,
          palette,
          busyAction,
          onSelect: (item) => openAssistantSessionTarget(ctx, item, { preferStandalone: true }),
          onCreate: () => void handleCreate(),
          onRename: (sid, title) => void handleRename(sid, title),
          onRemove: (sid) => void handleRemove(sid),
          onOpenWorkbench: handleOpenWorkbench,
          onClose: () => setOpen(false),
        }) : null,
      )
    }

    /**
     * 左侧全局导航栏底部「小助理会话」快速切换入口（注册在 sidebar.footer.action）。
     * 无论当前处于哪个项目会话或页面，均可一键查看所有小助理对话状态并切换/新建。
     */
    function AssistantSidebarSessionsTrigger({ ctx, wide = true, useSessions }) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const btnRef = useRef(null)
      const [open, setOpen] = useState(false)
      const [anchorRect, setAnchorRect] = useState(null)
      const {
        sessions,
        activeId,
        busyAction,
        handleCreate,
        handleRename,
        handleRemove,
        handleOpenWorkbench,
      } = useSyncedAssistantSessions(ctx, useSessions)

      const listSnap = typeof useSessions === 'function'
        ? useSessions((s) => s)
        : readClientService(ctx, 'sessions')?.list?.getSnapshot?.()
      const viewedSid = activeSessionId(listSnap) ?? null
      const currentAssistantSid = sessions.some((item) => item.sessionId === viewedSid) ? viewedSid : null

      const anyWaiting = sessions.some((item) => item.status === 'waiting')
      const anyBusy = sessions.some((item) => item.busy || item.status === 'working' || item.status === 'thinking')
      const count = sessions.length

      const toggle = () => {
        if (!open) {
          const rect = btnRef.current?.getBoundingClientRect?.() ?? null
          setAnchorRect(rect)
          void refreshAssistantSessions({ refresh: true })
        }
        setOpen((v) => !v)
      }

      return React.createElement(React.Fragment, null,
        React.createElement('button', {
          ref: btnRef,
          type: 'button',
          'data-wb-sidebar-switcher': 'true',
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          title: count > 0 ? `小助理会话（${count}）` : '小助理会话',
          onClick: toggle,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: wide ? 'flex-start' : 'center',
            gap: 6,
            padding: wide ? '5px 8px' : '6px',
            borderRadius: 'var(--dsw-radius-md, 8px)',
            border: open ? `1px solid ${palette.brandBorder}` : '1px solid transparent',
            background: open ? 'var(--dsw-specific-sidebar-nav-item-active, rgba(47,84,235,0.10))' : 'transparent',
            color: open ? palette.brandFg : 'var(--dsw-alias-label-secondary, inherit)',
            cursor: 'pointer',
            fontSize: 12,
            fontWeight: 500,
            position: 'relative',
          },
        },
          React.createElement(WorkbenchIcon, { size: 15, active: open }),
          wide ? React.createElement('span', { style: { whiteSpace: 'nowrap' } }, '小助理会话') : null,
          wide && count > 0 ? React.createElement('span', {
            style: {
              fontSize: 10.5,
              padding: '0 5px',
              borderRadius: 999,
              background: palette.subtleBg,
              color: anyWaiting ? palette.warnFg : anyBusy ? palette.brandFg : 'var(--dsw-alias-label-secondary, inherit)',
              fontWeight: 600,
            },
          }, String(count)) : null,
          (anyWaiting || anyBusy) ? React.createElement('span', {
            'aria-hidden': true,
            style: {
              width: 6,
              height: 6,
              borderRadius: 999,
              background: anyWaiting ? palette.warnFg : palette.brandFg,
              ...(wide ? {} : { position: 'absolute', top: 4, right: 4 }),
            },
          }) : null,
        ),
        open ? React.createElement(AssistantSessionsPopover, {
          anchorRect,
          placement: 'top',
          sessions,
          currentSessionId: currentAssistantSid,
          activeSessionId: activeId,
          palette,
          busyAction,
          onSelect: (item) => openAssistantSessionTarget(ctx, item, { preferStandalone: true }),
          onCreate: () => void handleCreate(),
          onRename: (sid, title) => void handleRename(sid, title),
          onRemove: (sid) => void handleRemove(sid),
          onOpenWorkbench: handleOpenWorkbench,
          onClose: () => setOpen(false),
        }) : null,
      )
    }

    function EmbeddedAssistantChat({ sessionId, useSession, useConversation, useSessions, renderFactorySlot }) {
      const session = useSession ? useSession((v) => v) : null
      const conv = useConversation ? useConversation((v) => v) : null
      const summaryBlank = useSessions && sessionId
        ? useSessions((s) => s?.byId?.[sessionId]?.blank)
        : undefined
      if (typeof renderFactorySlot !== 'function') return null
      return renderFactorySlot(
        'conversation.content',
        resolveEmbeddedChatContentProps({ session, conversation: conv, summaryBlank }),
        { slots: { views: FixedChatConversationView } },
      )
    }

    const CONFIG_ENDPOINT = '/plugins/dsh-assistant/config'
    // 面板显示名与宿主契约中的 SETTINGS_DISPLAY_NAME 保持一致（由 test/settings.test.mjs 守卫）
    const PLUGIN_LABEL = 'DSH小助手'
    // 配色选项的**值**来自端点的字段元数据（fields.bubbleTheme.values），
    // 这里只留显示用的中文标签（文案属于面板）
    const BUBBLE_THEME_LABELS = { light: '浅色（黑字）', dark: '深色（白字）' }
    const SKIN_STATE_LABELS = [
      ['IDLE', '待机'],
      ['THINKING', '思考'],
      ['WORKING', '干活'],
      ['WAITING', '等你确认'],
      ['SUCCESS', '完成'],
      ['ERROR', '出错'],
    ]
    const SKIN_ACTION_LABELS = [
      ['pat', '摸头'],
      ['poke', '戳一下'],
      ['feed', '投喂'],
      ['praise', '夸夸'],
    ]
    const LOOP_MODE_LABELS = [
      ['loop', '循环'],
      ['pingpong', '往返'],
      ['once', '单次'],
    ]
    const RENDER_MODE_LABELS = [
      ['smooth', '平滑'],
      ['pixel', '像素风'],
    ]
    const ACTIONS = [
      ['pat', '摸摸头'],
      ['poke', '戳一下'],
      ['feed', '投喂'],
      ['praise', '夸夸它'],
      ['home', '回原位'],
      ['hide', '藏起来'],
    ]

    const cardStyle = {
      listStyle: 'none',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
      borderRadius: 12,
      padding: 16,
      background: 'var(--dsw-alias-card-fill, transparent)',
      color: 'var(--dsw-alias-label-primary, inherit)',
      display: 'grid',
      gap: 12,
    }
    const rowStyle = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 }
    const hintStyle = { display: 'block', opacity: 0.65, marginTop: 3, fontSize: 11, lineHeight: '15px' }

    function Field({ label, hint, children }) {
      return React.createElement('label', { style: rowStyle },
        React.createElement('span', null,
          React.createElement('span', { style: { display: 'block' } }, label),
          hint ? React.createElement('small', { style: hintStyle }, hint) : null,
        ),
        children,
      )
    }

    function Toggle({ checked, disabled, onChange }) {
      return React.createElement('input', {
        type: 'checkbox',
        checked,
        disabled,
        // 显式钉死尺寸与对齐：App 的全局 CSS 会按容器给 input[type=checkbox] 不同规则，
        // 结果同一张卡片里"任务后台总结"那行看起来比别的大（实测如此）。
        // 自己在组件里定尺寸，各行的观感就一致了。
        style: {
          width: 17, height: 17, minWidth: 17, minHeight: 17,
          margin: 0, marginLeft: 'auto', flex: '0 0 auto',
          padding: 0, verticalAlign: 'middle', accentColor: 'var(--dsw-alias-state-business-primary, #2f54eb)',
        },
        onChange: (event) => onChange(event.target.checked),
      })
    }

    function readFileAsBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new window.FileReader()
        reader.onload = () => {
          const result = String(reader.result ?? '')
          const comma = result.indexOf(',')
          resolve(comma >= 0 ? result.slice(comma + 1) : result)
        }
        reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`))
        reader.readAsDataURL(file)
      })
    }

    function skinAssetUrl(skinId, file, source) {
      if (!skinId || !file) return ''
      const params = new URLSearchParams({ file })
      if (source === 'builtin') params.set('source', 'builtin')
      return `${CONFIG_ENDPOINT}/skins/${encodeURIComponent(skinId)}/asset?${params.toString()}`
    }

    function PetSkinSection({ value, palette, running, writable, writePatch }) {
      const [skins, setSkins] = useState([])
      const [activeSkin, setActiveSkin] = useState(value.activeSkin ?? null)
      const [skinsDir, setSkinsDir] = useState('')
      const [envOverride, setEnvOverride] = useState(Boolean(value.envOverride))
      const [skinPathInput, setSkinPathInput] = useState(value.skinPath ?? '')
      const [editingId, setEditingId] = useState('')
      const [detail, setDetail] = useState(null)
      const [detailLoading, setDetailLoading] = useState(false)
      const [metaDraft, setMetaDraft] = useState(null)
      const [clipDrafts, setClipDrafts] = useState({})
      const [slotTab, setSlotTab] = useState({ type: 'state', key: 'IDLE' })
      const [panelMode, setPanelMode] = useState('') // '' | 'create' | 'clone' | 'import'
      const [formDraft, setFormDraft] = useState({ id: '', name: '', sourceId: 'builtin', sourcePath: '', extends: 'builtin', renderMode: 'smooth' })
      const [uploadDraft, setUploadDraft] = useState({ clipId: '', fps: 12, loopMode: 'loop', weight: 1 })
      const [bindClipId, setBindClipId] = useState('')
      const [confirmDeleteId, setConfirmDeleteId] = useState('')
      const [sectionBusy, setSectionBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [errMsg, setErrMsg] = useState('')
      const fileInputRef = useRef(null)

      const inputStyle = {
        padding: '4px 8px',
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: 12,
      }
      const btnStyle = {
        padding: '4px 10px',
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        cursor: 'pointer',
        fontSize: 12,
      }
      const primaryBtnStyle = {
        ...btnStyle,
        border: `1px solid ${palette.brandBorder}`,
        background: palette.brandBg,
        color: palette.brandFg,
        fontWeight: 600,
      }

      const syncMetaFromDetail = (skin) => {
        if (!skin) {
          setMetaDraft(null)
          setClipDrafts({})
          return
        }
        setMetaDraft({
          name: skin.name ?? '',
          selfName: skin.selfName ?? '',
          author: skin.author ?? '',
          description: skin.description ?? '',
          extends: skin.extends ?? '',
          renderMode: skin.renderMode ?? 'smooth',
          bubbleBand: skin.bubbleBand ?? 84,
          defaultScale: skin.defaultScale ?? '',
          headRatio: skin.clickZones?.headRatio ?? 0.45,
          tailRatio: skin.clickZones?.tailRatio ?? 0.72,
          linesPat: (skin.lines?.pat ?? []).join('\n'),
          linesPoke: (skin.lines?.poke ?? []).join('\n'),
          linesFeed: (skin.lines?.feed ?? []).join('\n'),
          linesPraise: (skin.lines?.praise ?? []).join('\n'),
        })
        const drafts = {}
        for (const [cid, c] of Object.entries(skin.clips ?? {})) {
          if (c.inherited) continue
          drafts[cid] = {
            fps: c.fps ?? (c.frameMs ? Number((1000 / c.frameMs).toFixed(1)) : 12),
            loopMode: c.loopMode ?? 'loop',
            weight: c.weight ?? 1,
            scale: c.scale ?? 1,
            top: c.top ?? 0,
            enabled: c.enabled !== false,
          }
        }
        setClipDrafts(drafts)
      }

      const loadSkins = async () => {
        try {
          const res = await fetch(`${CONFIG_ENDPOINT}/skins`, { cache: 'no-store' })
          if (!res.ok) return
          const data = await res.json()
          setSkins(Array.isArray(data.skins) ? data.skins : [])
          if (data.activeSkin) setActiveSkin(data.activeSkin)
          if (data.skinsDir) setSkinsDir(data.skinsDir)
          setEnvOverride(Boolean(data.envOverride))
        } catch {
          // 静默跳过，由主卡片负责可用性状态
        }
      }

      const loadDetail = async (id) => {
        if (!id) return
        setDetailLoading(true)
        setErrMsg('')
        try {
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(id)}`, { cache: 'no-store' })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setEditingId(id)
          setDetail(data.skin)
          syncMetaFromDetail(data.skin)
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setDetailLoading(false)
        }
      }

      useEffect(() => {
        void loadSkins()
      }, [value.skin, value.skinPath])

      useEffect(() => {
        setSkinPathInput(value.skinPath ?? '')
      }, [value.skinPath])

      const activateSkin = async (skinId) => {
        setErrMsg('')
        setNotice('')
        await writePatch({ skin: skinId, skinPath: '' })
        await loadSkins()
        setNotice(`已切换为「${skins.find((s) => s.id === skinId)?.name || skinId}」`)
      }

      const applySkinPath = async (nextPath) => {
        setErrMsg('')
        setNotice('')
        await writePatch({ skinPath: nextPath })
        await loadSkins()
        setNotice(nextPath ? '已应用外部形象目录' : '已清除外部目录覆盖')
      }

      const submitManageForm = async () => {
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          let url = `${CONFIG_ENDPOINT}/skins`
          let body = {}
          if (panelMode === 'create') {
            body = {
              id: formDraft.id.trim(),
              name: formDraft.name.trim() || formDraft.id.trim(),
              extends: formDraft.extends,
              renderMode: formDraft.renderMode,
            }
          } else if (panelMode === 'clone') {
            url = `${CONFIG_ENDPOINT}/skins/clone`
            body = {
              sourceId: formDraft.sourceId || 'builtin',
              id: formDraft.id.trim(),
              name: formDraft.name.trim() || `${formDraft.id.trim()}`,
            }
          } else if (panelMode === 'import') {
            url = `${CONFIG_ENDPOINT}/skins/import`
            body = {
              sourcePath: formDraft.sourcePath.trim(),
              id: formDraft.id.trim() || undefined,
              name: formDraft.name.trim() || undefined,
            }
          }
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setPanelMode('')
          if (Array.isArray(data.skins)) setSkins(data.skins)
          if (data.skin) {
            setEditingId(data.skin.id)
            setDetail(data.skin)
            syncMetaFromDetail(data.skin)
            setNotice(`已创建形象「${data.skin.name}」，可立即上传序列帧或点击启用`)
          }
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const deleteSkinItem = async (id) => {
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(id)}`, { method: 'DELETE' })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setConfirmDeleteId('')
          if (editingId === id) {
            setEditingId('')
            setDetail(null)
            setMetaDraft(null)
          }
          if (Array.isArray(data.skins)) setSkins(data.skins)
          if (data.activeSkin) setActiveSkin(data.activeSkin)
          setNotice(`已删除形象「${id}」`)
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const saveMeta = async () => {
        if (!detail || !detail.editable || !metaDraft) return
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          const parseLines = (text) => String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
          const lines = {}
          for (const [k, rawText] of [
            ['pat', metaDraft.linesPat],
            ['poke', metaDraft.linesPoke],
            ['feed', metaDraft.linesFeed],
            ['praise', metaDraft.linesPraise],
          ]) {
            const arr = parseLines(rawText)
            if (arr.length > 0) lines[k] = arr
          }
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(detail.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: metaDraft.name,
              selfName: metaDraft.selfName,
              author: metaDraft.author,
              description: metaDraft.description,
              extends: metaDraft.extends,
              renderMode: metaDraft.renderMode,
              bubbleBand: Number(metaDraft.bubbleBand) || 84,
              defaultScale: metaDraft.defaultScale === '' ? null : Number(metaDraft.defaultScale),
              clickZones: { headRatio: Number(metaDraft.headRatio) || 0.45, tailRatio: Number(metaDraft.tailRatio) || 0.72 },
              lines,
            }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setDetail(data.skin)
          syncMetaFromDetail(data.skin)
          if (Array.isArray(data.skins)) setSkins(data.skins)
          if (data.activeSkin) setActiveSkin(data.activeSkin)
          setNotice('已保存形象配置并热更新')
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const saveClipConfig = async (clipId) => {
        if (!detail || !detail.editable || !clipDrafts[clipId]) return
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          const draft = clipDrafts[clipId]
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(detail.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clips: {
                [clipId]: {
                  fps: Number(draft.fps) || 12,
                  loopMode: draft.loopMode,
                  weight: Number(draft.weight) || 1,
                  scale: Number(draft.scale) || 1,
                  top: Number(draft.top) || 0,
                  enabled: draft.enabled !== false,
                },
              },
            }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setDetail(data.skin)
          syncMetaFromDetail(data.skin)
          setNotice(`已保存动画「${clipId}」参数`)
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const updateSlotBinding = async (nextList) => {
        if (!detail || !detail.editable) return
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          const body = slotTab.type === 'state'
            ? { states: { [slotTab.key]: nextList } }
            : { actions: { [slotTab.key]: nextList } }
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(detail.id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setDetail(data.skin)
          syncMetaFromDetail(data.skin)
          setNotice('已更新绑定并实时生效')
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const handleUploadFiles = async (fileList) => {
        if (!detail || !detail.editable) return
        const files = Array.from(fileList || [])
        if (files.length === 0) return
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          const encoded = []
          for (const file of files) {
            encoded.push({
              filename: file.name,
              data: await readFileAsBase64(file),
            })
          }
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(detail.id)}/clips`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clipId: uploadDraft.clipId.trim() || undefined,
              fps: Number(uploadDraft.fps) || 12,
              loopMode: uploadDraft.loopMode,
              weight: Number(uploadDraft.weight) || 1,
              targetType: slotTab.type,
              targetKey: slotTab.key,
              files: encoded,
            }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setDetail(data.skin)
          syncMetaFromDetail(data.skin)
          if (Array.isArray(data.skins)) setSkins(data.skins)
          setUploadDraft((prev) => ({ ...prev, clipId: '' }))
          if (fileInputRef.current) fileInputRef.current.value = ''
          setNotice(`已上传并绑定「${data.clipId}」（${encoded.length} 帧）`)
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const removeClip = async (clipId) => {
        if (!detail || !detail.editable) return
        setSectionBusy(true)
        setErrMsg('')
        setNotice('')
        try {
          const res = await fetch(`${CONFIG_ENDPOINT}/skins/${encodeURIComponent(detail.id)}/clips/${encodeURIComponent(clipId)}`, {
            method: 'DELETE',
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setDetail(data.skin)
          syncMetaFromDetail(data.skin)
          if (Array.isArray(data.skins)) setSkins(data.skins)
          setNotice(`已删除动画「${clipId}」`)
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        } finally {
          setSectionBusy(false)
        }
      }

      const previewOnPet = async ({ skinId, clip, state, action, label }) => {
        setErrMsg('')
        try {
          const res = await fetch(`${CONFIG_ENDPOINT}/preview`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              skinId,
              clip,
              state,
              action,
              message: label ? `试播：${label}` : undefined,
              ttlMs: 4500,
            }),
          })
          const data = await res.json().catch(() => ({}))
          if (res.status === 409) {
            setErrMsg('桌面宠物当前未运行，无法试播')
            return
          }
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
          setNotice(`已在桌面宠物上试播「${clip || label || skinId}」`)
        } catch (err) {
          setErrMsg(err instanceof Error ? err.message : String(err))
        }
      }

      const activeId = activeSkin?.id || value.skin || 'builtin'
      const currentSlotClips = detail
        ? (slotTab.type === 'state' ? (detail.states?.[slotTab.key] ?? []) : (detail.actions?.[slotTab.key] ?? []))
        : []
      const currentSlotInherited = detail
        ? Boolean(slotTab.type === 'state' ? detail.inheritedStates?.[slotTab.key] : detail.inheritedActions?.[slotTab.key])
        : false
      const allAvailableClips = detail ? Object.keys(detail.clips ?? {}) : []
      const unbindableCandidates = allAvailableClips.filter((cid) => !currentSlotClips.includes(cid))

      return React.createElement('li', {
        style: {
          borderTop: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.22))',
          paddingTop: 12,
          display: 'grid',
          gap: 10,
        },
      },
        React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          React.createElement('div', null,
            React.createElement('strong', { style: { fontSize: 13.5 } }, '宠物形象与动画（序列帧）'),
            React.createElement('small', { style: hintStyle },
              `当前生效：${activeSkin?.name || activeId}（${activeSkin?.renderMode === 'pixel' ? '像素风' : '平滑'}）· 自定义形象目录：${skinsDir || '$DSH_HOME/dsh-assistant/skins'}`),
          ),
          React.createElement('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            React.createElement('button', {
              type: 'button',
              disabled: sectionBusy,
              style: btnStyle,
              onClick: () => {
                setPanelMode(panelMode === 'clone' ? '' : 'clone')
                setFormDraft({ id: `my-pet-${skins.length}`, name: '我的自定义形象', sourceId: activeId === '__external__' || activeId === '__env__' ? 'builtin' : activeId, sourcePath: '', extends: 'builtin', renderMode: 'smooth' })
              },
            }, '克隆形象'),
            React.createElement('button', {
              type: 'button',
              disabled: sectionBusy,
              style: btnStyle,
              onClick: () => {
                setPanelMode(panelMode === 'create' ? '' : 'create')
                setFormDraft({ id: `custom-${skins.length}`, name: '新建形象', sourceId: 'builtin', sourcePath: '', extends: 'builtin', renderMode: 'smooth' })
              },
            }, '新建形象'),
            React.createElement('button', {
              type: 'button',
              disabled: sectionBusy,
              style: btnStyle,
              onClick: () => {
                setPanelMode(panelMode === 'import' ? '' : 'import')
                setFormDraft({ id: '', name: '', sourceId: 'builtin', sourcePath: '', extends: '', renderMode: 'smooth' })
              },
            }, '目录导入'),
          ),
        ),

        envOverride
          ? React.createElement('div', {
            style: { padding: '6px 10px', borderRadius: 8, background: palette.warnBg, color: palette.warnFg, fontSize: 12 },
          }, '当前进程设置了环境变量 DSH_ASSISTANT_ASSET_ROOT（最高优先级），将覆盖下方形象选择。')
          : null,

        activeSkin?.fellBack
          ? React.createElement('div', {
            style: { padding: '6px 10px', borderRadius: 8, background: palette.warnBg, color: palette.warnFg, fontSize: 12 },
          }, `形象回退提示：${(activeSkin.diagnostics ?? []).join('；') || '已自动回退到内置形象'}`)
          : null,

        // 外部目录快捷指定（对应 settings.skinPath）
        React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          React.createElement('span', { style: { fontSize: 12, opacity: 0.78 } }, '外部目录 (skinPath)：'),
          React.createElement('input', {
            type: 'text',
            value: skinPathInput,
            placeholder: '可选：本机序列帧形象包目录绝对路径',
            disabled: !writable || sectionBusy,
            style: { ...inputStyle, flex: '1 1 220px' },
            onChange: (event) => setSkinPathInput(event.target.value),
          }),
          React.createElement('button', {
            type: 'button',
            disabled: !writable || sectionBusy,
            style: btnStyle,
            onClick: () => void applySkinPath(skinPathInput.trim()),
          }, '应用目录'),
          value.skinPath
            ? React.createElement('button', {
              type: 'button',
              disabled: !writable || sectionBusy,
              style: btnStyle,
              onClick: () => void applySkinPath(''),
            }, '清除')
            : null,
        ),

        // 新建 / 克隆 / 目录导入内联表单
        panelMode
          ? React.createElement('div', {
            style: {
              padding: 10,
              borderRadius: 9,
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
              background: palette.subtleBg,
              display: 'grid',
              gap: 8,
            },
          },
            React.createElement('strong', { style: { fontSize: 12.5 } },
              panelMode === 'create' ? '新建自定义形象包' : panelMode === 'clone' ? '克隆形象包' : '从本地序列帧目录导入'),
            panelMode === 'clone'
              ? React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                React.createElement('span', { style: { fontSize: 12 } }, '源形象：'),
                React.createElement('select', {
                  value: formDraft.sourceId,
                  style: inputStyle,
                  onChange: (e) => setFormDraft((p) => ({ ...p, sourceId: e.target.value })),
                }, ...skins.map((s) => React.createElement('option', { key: s.id, value: s.id }, `${s.name} (${s.id})`))),
              )
              : null,
            panelMode === 'import'
              ? React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                React.createElement('span', { style: { fontSize: 12 } }, '源目录路径：'),
                React.createElement('input', {
                  type: 'text',
                  value: formDraft.sourcePath,
                  placeholder: '例如 /Users/you/my-pet-frames（支持含 pet-skin.json 或按状态子目录自动扫描）',
                  style: { ...inputStyle, flex: '1 1 260px' },
                  onChange: (e) => setFormDraft((p) => ({ ...p, sourcePath: e.target.value })),
                }),
              )
              : null,
            React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              React.createElement('input', {
                type: 'text',
                value: formDraft.id,
                placeholder: panelMode === 'import' ? '目标 ID（留空按目录名生成）' : '形象 ID（英文/数字/-/_）',
                style: { ...inputStyle, width: 170 },
                onChange: (e) => setFormDraft((p) => ({ ...p, id: e.target.value })),
              }),
              React.createElement('input', {
                type: 'text',
                value: formDraft.name,
                placeholder: '显示名称（例如 像素小猫）',
                style: { ...inputStyle, width: 170 },
                onChange: (e) => setFormDraft((p) => ({ ...p, name: e.target.value })),
              }),
              panelMode === 'create'
                ? React.createElement('select', {
                  value: formDraft.extends,
                  style: inputStyle,
                  onChange: (e) => setFormDraft((p) => ({ ...p, extends: e.target.value })),
                },
                  React.createElement('option', { value: 'builtin' }, '继承内置形象兜底（推荐）'),
                  React.createElement('option', { value: '' }, '纯空白形象（不继承）'),
                )
                : null,
              panelMode === 'create'
                ? React.createElement('select', {
                  value: formDraft.renderMode,
                  style: inputStyle,
                  onChange: (e) => setFormDraft((p) => ({ ...p, renderMode: e.target.value })),
                }, ...RENDER_MODE_LABELS.map(([k, l]) => React.createElement('option', { key: k, value: k }, `渲染：${l}`)))
                : null,
            ),
            React.createElement('div', { style: { display: 'flex', gap: 8 } },
              React.createElement('button', {
                type: 'button',
                disabled: sectionBusy,
                style: primaryBtnStyle,
                onClick: () => void submitManageForm(),
              }, sectionBusy ? '处理中…' : '确认'),
              React.createElement('button', {
                type: 'button',
                style: btnStyle,
                onClick: () => setPanelMode(''),
              }, '取消'),
            ),
          )
          : null,

        // 形象包卡片列表
        React.createElement('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 8 },
        },
          ...skins.map((skin) => {
            const isActive = activeId === skin.id && !value.skinPath
            const isEditing = editingId === skin.id
            const thumb = skin.previewClip
              ? skinAssetUrl(skin.id, skin.previewClip.file, skin.previewClip.source)
              : ''
            return React.createElement('div', {
              key: skin.id,
              style: {
                border: `1px solid ${isActive ? palette.brandBorder : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.26))'}`,
                borderRadius: 10,
                padding: 10,
                background: isActive ? palette.brandBg : 'var(--dsw-alias-bg-layer-1, transparent)',
                display: 'grid',
                gap: 6,
              },
            },
              React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                thumb
                  ? React.createElement('img', {
                    src: thumb,
                    alt: skin.name,
                    style: {
                      width: 44,
                      height: 44,
                      objectFit: 'contain',
                      borderRadius: 6,
                      background: palette.subtleBg,
                      imageRendering: skin.renderMode === 'pixel' ? 'pixelated' : 'auto',
                      flex: '0 0 auto',
                    },
                  })
                  : React.createElement('div', {
                    style: {
                      width: 44, height: 44, borderRadius: 6, background: palette.subtleBg,
                      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, opacity: 0.65,
                    },
                  }, '无图'),
                React.createElement('div', { style: { minWidth: 0, flex: 1 } },
                  React.createElement('div', { style: { fontWeight: 600, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, skin.name),
                  React.createElement('div', { style: { fontSize: 11, opacity: 0.72 } },
                    `${skin.id} · ${skin.clipCount} 段 · ${skin.renderMode === 'pixel' ? '像素风' : '平滑'}${skin.builtin ? ' · 内置' : ''}`),
                ),
              ),
              React.createElement('div', { style: { display: 'flex', gap: 5, flexWrap: 'wrap' } },
                React.createElement('button', {
                  type: 'button',
                  disabled: !writable || sectionBusy || isActive || !skin.valid,
                  style: isActive ? { ...btnStyle, opacity: 0.7, cursor: 'default' } : primaryBtnStyle,
                  onClick: () => void activateSkin(skin.id),
                }, isActive ? '已启用' : '启用'),
                React.createElement('button', {
                  type: 'button',
                  disabled: sectionBusy,
                  style: isEditing ? { ...btnStyle, borderColor: palette.brandBorder } : btnStyle,
                  onClick: () => {
                    if (isEditing) { setEditingId(''); setDetail(null); setMetaDraft(null) }
                    else void loadDetail(skin.id)
                  },
                }, isEditing ? '收起配置' : '配置动画'),
                !skin.builtin
                  ? (confirmDeleteId === skin.id
                    ? React.createElement('button', {
                      type: 'button',
                      disabled: sectionBusy,
                      style: { ...btnStyle, color: palette.dangerFg, borderColor: palette.dangerFg },
                      onClick: () => void deleteSkinItem(skin.id),
                    }, '确认删除')
                    : React.createElement('button', {
                      type: 'button',
                      disabled: sectionBusy,
                      style: { ...btnStyle, color: palette.dangerFg },
                      onClick: () => setConfirmDeleteId(skin.id),
                    }, '删除'))
                  : null,
              ),
            )
          }),
        ),

        // 选中形象的详细配置与动画编辑器
        detailLoading
          ? React.createElement('div', { style: hintStyle }, '正在读取形象配置…')
          : null,

        detail && metaDraft
          ? React.createElement('div', {
            style: {
              border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
              borderRadius: 10,
              padding: 12,
              display: 'grid',
              gap: 12,
            },
          },
            React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              React.createElement('strong', { style: { fontSize: 13 } },
                `形象编辑器：${detail.name} (${detail.id})${detail.builtin ? ' · 内置只读' : ''}`),
              detail.builtin
                ? React.createElement('button', {
                  type: 'button',
                  style: primaryBtnStyle,
                  onClick: () => {
                    setPanelMode('clone')
                    setFormDraft({ id: `custom-${skins.length}`, name: '基于内置自定义', sourceId: 'builtin', sourcePath: '', extends: 'builtin', renderMode: 'smooth' })
                  },
                }, '克隆后自定义')
                : React.createElement('button', {
                  type: 'button',
                  disabled: sectionBusy,
                  style: primaryBtnStyle,
                  onClick: () => void saveMeta(),
                }, sectionBusy ? '保存中…' : '保存形象设置'),
            ),

            // 元信息、渲染风格、称呼与互动台词
            detail.editable
              ? React.createElement('div', { style: { display: 'grid', gap: 8 } },
                React.createElement('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                    '显示名称',
                    React.createElement('input', {
                      type: 'text',
                      value: metaDraft.name,
                      style: { ...inputStyle, width: 140 },
                      onChange: (e) => setMetaDraft((p) => ({ ...p, name: e.target.value })),
                    }),
                  ),
                  React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                    '宠物称呼 (selfName)',
                    React.createElement('input', {
                      type: 'text',
                      value: metaDraft.selfName,
                      placeholder: '默认使用宿主称呼',
                      style: { ...inputStyle, width: 130 },
                      onChange: (e) => setMetaDraft((p) => ({ ...p, selfName: e.target.value })),
                    }),
                  ),
                  React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                    '渲染风格',
                    React.createElement('select', {
                      value: metaDraft.renderMode,
                      style: inputStyle,
                      onChange: (e) => setMetaDraft((p) => ({ ...p, renderMode: e.target.value })),
                    }, ...RENDER_MODE_LABELS.map(([k, l]) => React.createElement('option', { key: k, value: k }, l))),
                  ),
                  React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                    '兜底继承',
                    React.createElement('select', {
                      value: metaDraft.extends,
                      style: inputStyle,
                      onChange: (e) => setMetaDraft((p) => ({ ...p, extends: e.target.value })),
                    },
                      React.createElement('option', { value: 'builtin' }, '继承内置 (builtin)'),
                      React.createElement('option', { value: '' }, '不继承（纯独立）'),
                    ),
                  ),
                  React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                    '推荐缩放',
                    React.createElement('input', {
                      type: 'number',
                      step: 0.05,
                      min: 0.15,
                      max: 2,
                      value: metaDraft.defaultScale,
                      placeholder: '自动',
                      style: { ...inputStyle, width: 76 },
                      onChange: (e) => setMetaDraft((p) => ({ ...p, defaultScale: e.target.value })),
                    }),
                  ),
                  React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                    '气泡带高度',
                    React.createElement('input', {
                      type: 'number',
                      min: 34,
                      max: 200,
                      value: metaDraft.bubbleBand,
                      style: { ...inputStyle, width: 76 },
                      onChange: (e) => setMetaDraft((p) => ({ ...p, bubbleBand: e.target.value })),
                    }),
                  ),
                ),
                React.createElement('details', { style: { fontSize: 12 } },
                  React.createElement('summary', { style: { cursor: 'pointer', opacity: 0.85 } }, '自定义互动台词与点击分区（可选）'),
                  React.createElement('div', { style: { display: 'grid', gap: 8, marginTop: 8 } },
                    React.createElement('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                      React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                        '头部占比 (0.05-0.95)',
                        React.createElement('input', {
                          type: 'number', step: 0.05, min: 0.05, max: 0.95,
                          value: metaDraft.headRatio,
                          style: { ...inputStyle, width: 100 },
                          onChange: (e) => setMetaDraft((p) => ({ ...p, headRatio: e.target.value })),
                        }),
                      ),
                      React.createElement('label', { style: { display: 'grid', gap: 3, fontSize: 11.5 } },
                        '尾巴起点占比 (0.05-0.95)',
                        React.createElement('input', {
                          type: 'number', step: 0.05, min: 0.05, max: 0.95,
                          value: metaDraft.tailRatio,
                          style: { ...inputStyle, width: 110 },
                          onChange: (e) => setMetaDraft((p) => ({ ...p, tailRatio: e.target.value })),
                        }),
                      ),
                    ),
                    React.createElement('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 6 } },
                      ...[
                        ['linesPat', '摸头台词（每行一句）'],
                        ['linesPoke', '戳一下台词（每行一句）'],
                        ['linesFeed', '投喂台词（每行一句）'],
                        ['linesPraise', '夸夸台词（每行一句）'],
                      ].map(([fieldKey, labelText]) => React.createElement('label', { key: fieldKey, style: { display: 'grid', gap: 3, fontSize: 11 } },
                        labelText,
                        React.createElement('textarea', {
                          rows: 2,
                          value: metaDraft[fieldKey],
                          placeholder: '留空使用默认台词',
                          style: { ...inputStyle, resize: 'vertical', fontFamily: 'inherit' },
                          onChange: (e) => setMetaDraft((p) => ({ ...p, [fieldKey]: e.target.value })),
                        }),
                      )),
                    ),
                  ),
                ),
              )
              : null,

            // 6 状态 + 4 互动选择器
            React.createElement('div', { style: { display: 'grid', gap: 6 } },
              React.createElement('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } },
                React.createElement('span', { style: { fontSize: 11.5, opacity: 0.72, marginRight: 2 } }, '6 状态：'),
                ...SKIN_STATE_LABELS.map(([key, label]) => {
                  const selected = slotTab.type === 'state' && slotTab.key === key
                  const count = detail.states?.[key]?.length ?? 0
                  const inherited = Boolean(detail.inheritedStates?.[key])
                  return React.createElement('button', {
                    key: `st-${key}`,
                    type: 'button',
                    style: selected ? primaryBtnStyle : btnStyle,
                    onClick: () => setSlotTab({ type: 'state', key }),
                  }, `${label} (${count}${inherited ? '·继承' : ''})`)
                }),
              ),
              React.createElement('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } },
                React.createElement('span', { style: { fontSize: 11.5, opacity: 0.72, marginRight: 2 } }, '4 互动：'),
                ...SKIN_ACTION_LABELS.map(([key, label]) => {
                  const selected = slotTab.type === 'action' && slotTab.key === key
                  const count = detail.actions?.[key]?.length ?? 0
                  const inherited = Boolean(detail.inheritedActions?.[key])
                  return React.createElement('button', {
                    key: `act-${key}`,
                    type: 'button',
                    style: selected ? primaryBtnStyle : btnStyle,
                    onClick: () => setSlotTab({ type: 'action', key }),
                  }, `${label} (${count}${inherited ? '·继承' : ''})`)
                }),
              ),
            ),

            // 当前槽位说明 & 恢复继承按钮
            React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              React.createElement('span', { style: { fontSize: 12, opacity: 0.8 } },
                `当前槽位：${slotTab.key}（已绑定 ${currentSlotClips.length} 段${currentSlotInherited ? '，当前继承自内置' : ''}）`),
              detail.editable && detail.extends && !currentSlotInherited
                ? React.createElement('button', {
                  type: 'button',
                  disabled: sectionBusy,
                  style: btnStyle,
                  onClick: () => void updateSlotBinding(null),
                }, '恢复继承内置')
                : null,
            ),

            // 已绑定动画卡片列表
            currentSlotClips.length === 0
              ? React.createElement('div', { style: hintStyle }, '当前槽位未绑定动画（运行时将自动回落到 IDLE 或内置形象）。请在下方上传序列帧或绑定已有动画。')
              : React.createElement('div', { style: { display: 'grid', gap: 6, maxHeight: 320, overflowY: 'auto' } },
                ...currentSlotClips.map((cid) => {
                  const clip = detail.clips?.[cid]
                  if (!clip) return null
                  const draft = clipDrafts[cid]
                  const thumb = skinAssetUrl(detail.id, clip.file, clip.source)
                  return React.createElement('div', {
                    key: cid,
                    style: {
                      border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))',
                      borderRadius: 8,
                      padding: 8,
                      display: 'grid',
                      gap: 6,
                    },
                  },
                    React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      React.createElement('img', {
                        src: thumb,
                        alt: cid,
                        style: {
                          width: 38, height: 38, objectFit: 'contain', borderRadius: 5,
                          background: palette.subtleBg,
                          imageRendering: detail.renderMode === 'pixel' ? 'pixelated' : 'auto',
                        },
                      }),
                      React.createElement('div', { style: { flex: '1 1 140px', minWidth: 0 } },
                        React.createElement('div', { style: { fontWeight: 600, fontSize: 12 } },
                          `${cid}${clip.inherited ? '（继承）' : ''}`),
                        React.createElement('div', { style: { fontSize: 11, opacity: 0.7 } },
                          `${clip.frameCount > 1 ? `序列帧 ${clip.frameCount} 帧` : '静图'} · ${clip.width}×${clip.height}`),
                      ),
                      React.createElement('button', {
                        type: 'button',
                        disabled: !running,
                        style: { ...btnStyle, opacity: running ? 1 : 0.45 },
                        onClick: () => void previewOnPet({ skinId: detail.id, clip: cid, label: cid }),
                      }, '在宠物上试播'),
                      detail.editable && !currentSlotInherited
                        ? React.createElement('button', {
                          type: 'button',
                          disabled: sectionBusy,
                          style: btnStyle,
                          onClick: () => void updateSlotBinding(currentSlotClips.filter((x) => x !== cid)),
                        }, '解绑')
                        : null,
                      detail.editable && !clip.inherited
                        ? React.createElement('button', {
                          type: 'button',
                          disabled: sectionBusy,
                          style: { ...btnStyle, color: palette.dangerFg },
                          onClick: () => void removeClip(cid),
                        }, '删除')
                        : null,
                    ),

                    detail.editable && !clip.inherited && draft
                      ? React.createElement('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 } },
                        React.createElement('label', null, 'FPS ',
                          React.createElement('input', {
                            type: 'number', min: 1, max: 60, step: 1,
                            value: draft.fps,
                            style: { ...inputStyle, width: 56 },
                            onChange: (e) => setClipDrafts((p) => ({ ...p, [cid]: { ...p[cid], fps: e.target.value } })),
                          }),
                        ),
                        React.createElement('label', null, '循环 ',
                          React.createElement('select', {
                            value: draft.loopMode,
                            style: inputStyle,
                            onChange: (e) => setClipDrafts((p) => ({ ...p, [cid]: { ...p[cid], loopMode: e.target.value } })),
                          }, ...LOOP_MODE_LABELS.map(([k, l]) => React.createElement('option', { key: k, value: k }, l))),
                        ),
                        React.createElement('label', null, '权重 ',
                          React.createElement('input', {
                            type: 'number', min: 0.1, max: 100, step: 0.5,
                            value: draft.weight,
                            style: { ...inputStyle, width: 56 },
                            onChange: (e) => setClipDrafts((p) => ({ ...p, [cid]: { ...p[cid], weight: e.target.value } })),
                          }),
                        ),
                        React.createElement('label', null, '缩放 ',
                          React.createElement('input', {
                            type: 'number', min: 0.1, max: 8, step: 0.1,
                            value: draft.scale,
                            style: { ...inputStyle, width: 56 },
                            onChange: (e) => setClipDrafts((p) => ({ ...p, [cid]: { ...p[cid], scale: e.target.value } })),
                          }),
                        ),
                        React.createElement('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                          React.createElement('input', {
                            type: 'checkbox',
                            checked: draft.enabled !== false,
                            onChange: (e) => setClipDrafts((p) => ({ ...p, [cid]: { ...p[cid], enabled: e.target.checked } })),
                          }),
                          '启用',
                        ),
                        React.createElement('button', {
                          type: 'button',
                          disabled: sectionBusy,
                          style: primaryBtnStyle,
                          onClick: () => void saveClipConfig(cid),
                        }, '保存'),
                      )
                      : null,
                  )
                }),
              ),

            // 自定义形象上传序列帧 & 绑定已有动画
            detail.editable
              ? React.createElement('div', {
                style: {
                  borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))',
                  paddingTop: 10,
                  display: 'grid',
                  gap: 8,
                },
              },
                React.createElement('div', { style: { fontSize: 12, fontWeight: 600 } },
                  `上传序列帧或静图到「${slotTab.key}」（支持多选 .webp / .png / .jpg，单次 ≤ 25MB）`),
                React.createElement('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 } },
                  React.createElement('input', {
                    type: 'text',
                    value: uploadDraft.clipId,
                    placeholder: '动画 ID（留空自动生成）',
                    style: { ...inputStyle, width: 150 },
                    onChange: (e) => setUploadDraft((p) => ({ ...p, clipId: e.target.value })),
                  }),
                  React.createElement('label', null, 'FPS ',
                    React.createElement('input', {
                      type: 'number', min: 1, max: 60, step: 1,
                      value: uploadDraft.fps,
                      style: { ...inputStyle, width: 54 },
                      onChange: (e) => setUploadDraft((p) => ({ ...p, fps: e.target.value })),
                    }),
                  ),
                  React.createElement('select', {
                    value: uploadDraft.loopMode,
                    style: inputStyle,
                    onChange: (e) => setUploadDraft((p) => ({ ...p, loopMode: e.target.value })),
                  }, ...LOOP_MODE_LABELS.map(([k, l]) => React.createElement('option', { key: k, value: k }, l))),
                  React.createElement('label', null, '权重 ',
                    React.createElement('input', {
                      type: 'number', min: 0.1, max: 100, step: 0.5,
                      value: uploadDraft.weight,
                      style: { ...inputStyle, width: 54 },
                      onChange: (e) => setUploadDraft((p) => ({ ...p, weight: e.target.value })),
                    }),
                  ),
                  React.createElement('input', {
                    ref: fileInputRef,
                    type: 'file',
                    multiple: true,
                    accept: '.webp,.png,.jpg,.jpeg,image/webp,image/png,image/jpeg',
                    disabled: sectionBusy,
                    style: { fontSize: 11.5 },
                    onChange: (e) => void handleUploadFiles(e.target.files),
                  }),
                ),
                unbindableCandidates.length > 0
                  ? React.createElement('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 } },
                    React.createElement('span', { style: { opacity: 0.75 } }, '或绑定已有动画：'),
                    React.createElement('select', {
                      value: bindClipId,
                      style: inputStyle,
                      onChange: (e) => setBindClipId(e.target.value),
                    },
                      React.createElement('option', { value: '' }, '选择动画…'),
                      ...unbindableCandidates.map((cid) => React.createElement('option', { key: cid, value: cid }, cid)),
                    ),
                    React.createElement('button', {
                      type: 'button',
                      disabled: sectionBusy || !bindClipId,
                      style: btnStyle,
                      onClick: () => {
                        const base = currentSlotInherited ? [] : currentSlotClips
                        void updateSlotBinding([...base, bindClipId])
                        setBindClipId('')
                      },
                    }, '添加到当前槽位'),
                  )
                  : null,
              )
              : null,
          )
          : null,

        notice
          ? React.createElement('div', { style: { color: palette.okFg, fontSize: 12 } }, notice)
          : null,
        errMsg
          ? React.createElement('div', { style: { color: `var(--dsw-alias-state-error-primary, ${palette.dangerFg})`, fontSize: 12 } }, `形象操作失败：${errMsg}`)
          : null,
      )
    }

    function PetCard() {
      const palette = hostAccentPalette(useHostDarkTheme())
      const [status, setStatus] = useState('loading')
      const [value, setValue] = useState({})
      // 字段元数据（边界/默认值/枚举值）由端点下发，见 src/pet-settings.js 的 fieldMetadata()
      const fields = value.fields ?? {}
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [sending, setSending] = useState('')
      const seq = useRef(0)
      const timers = useRef(new Map())

      const load = () => fetch(CONFIG_ENDPOINT, { cache: 'no-store' })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.json()
        })

      useEffect(() => {
        let active = true
        load()
          .then((next) => { if (active) { setValue(next); setStatus('ready') } })
          .catch(() => { if (active) setStatus('unavailable') })
        const timer = window.setInterval(() => {
          load().then((next) => { if (active) setValue((current) => ({ ...current, helperRunning: next.helperRunning })) }).catch(() => {})
        }, 5000)
        return () => {
          active = false
          window.clearInterval(timer)
          for (const handle of timers.current.values()) window.clearTimeout(handle)
          timers.current.clear()
        }
      }, [])

      const writePatch = async (patch) => {
        const ticket = ++seq.current
        setBusy(true)
        setError('')
        try {
          const response = await fetch(CONFIG_ENDPOINT, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const saved = await response.json()
          if (ticket === seq.current) setValue((current) => ({ ...saved, helperRunning: current.helperRunning }))
        } catch (cause) {
          if (ticket === seq.current) setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          if (ticket === seq.current) setBusy(false)
        }
      }

      const write = (field, next) => writePatch({ [field]: next })

      /** 滑块：本地即时反馈，停手 220ms 再落盘，避免把设置服务刷爆。 */
      const writeDebounced = (field, next) => {
        setValue((current) => ({ ...current, [field]: next }))
        const existing = timers.current.get(field)
        if (existing) window.clearTimeout(existing)
        timers.current.set(field, window.setTimeout(() => {
          timers.current.delete(field)
          void write(field, next)
        }, 220))
      }

      const act = async (action) => {
        setSending(action)
        setError('')
        try {
          const response = await fetch(`${CONFIG_ENDPOINT}/action`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action }),
          })
          // 409 = 宠物没在跑 / 总结已经在生成中，属于"这次没做"，不是错误
          if (!response.ok && response.status !== 409) throw new Error(`HTTP ${response.status}`)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setSending('')
        }
      }

      if (status === 'loading') {
        return React.createElement('ul', { style: cardStyle }, React.createElement('li', null, '正在读取 DSH小助手设置…'))
      }
      if (status === 'unavailable') {
        return React.createElement('ul', { style: cardStyle },
          React.createElement('li', null, 'DSH小助手未在当前 profile 启用（宿主端点不可用）。'))
      }

      const writable = !busy
      const running = value.helperRunning === true
      return React.createElement('ul', { style: cardStyle },
        React.createElement('li', { style: { fontWeight: 700 } }, 'DSH小助手 · 原生悬浮窗'),
        React.createElement('li', { style: hintStyle },
          running
            ? '原生进程运行中：切到别的应用也一直待在桌面上。拖动可移动，单击戳一下并打开小助理最近会话，双击触发自动回复并跳转，右键可新建会话与调整设置。'
            : '原生进程未运行。若在 macOS 上首次安装，请在插件目录执行 npm run build:helper 后重启 DSH。'),

        // 配置存在哪儿由端点说了算（0.2 写 profile 补丁 / 0.1 写 settings.yaml / 内存兜底）。
        // 内存兜底时"改了重启就丢"必须写在脸上，否则用户只会觉得"设置坏了"。
        value.storage?.source === 'memory'
          ? React.createElement('li', { style: hintStyle },
            '注意：当前设置只存在内存里（这个 DSH 的设置服务不可用），改动能立刻生效，重启 DSH 后会回到默认值。')
          : null,

        React.createElement('li', null,
          React.createElement(Field, { label: '启用', hint: '关闭后会立即收起桌面窗口' },
            React.createElement(Toggle, {
              checked: value.enabled !== false,
              disabled: !writable,
              onChange: (next) => void write('enabled', next),
            }),
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, {
            label: `宠物大小 ${Math.round((value.scale ?? fields.scale?.default ?? 1) * 100)}%`,
            hint: '100% = 原始尺寸；也可以用悬浮窗右键菜单换挡',
          },
            // 边界/默认值来自契约（端点的 fields），面板里不写数字
            fields.scale
              ? React.createElement('input', {
                type: 'range', min: fields.scale.min, max: fields.scale.max, step: fields.scale.step,
                value: value.scale ?? fields.scale.default, disabled: !writable, style: { width: 160 },
                onChange: (event) => writeDebounced('scale', Number(event.target.value)),
              })
              : null,
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, { label: '显示气泡台词' },
            React.createElement(Toggle, {
              checked: value.bubbleEnabled !== false,
              disabled: !writable,
              onChange: (next) => void write('bubbleEnabled', next),
            }),
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, { label: '气泡配色', hint: '浅色配黑字，深色配白字' },
            React.createElement('select', {
              value: value.bubbleTheme ?? 'light',
              disabled: !writable,
              style: {
                padding: '4px 8px',
                borderRadius: 8,
                minWidth: 110,
                border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
                background: 'var(--dsw-alias-bg-layer-1, transparent)',
                color: 'var(--dsw-alias-label-primary, inherit)',
              },
              onChange: (event) => void write('bubbleTheme', event.target.value),
            },
              ...(fields.bubbleTheme?.values ?? []).map((id) =>
                React.createElement('option', {
                  key: id,
                  value: id,
                  style: {
                    background: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-base, Canvas))',
                    color: 'var(--dsw-alias-label-primary, CanvasText)',
                  },
                }, BUBBLE_THEME_LABELS[id] ?? id)),
            ),
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, { label: '减少动效', hint: '关掉呼吸/摆动/抖动，省电又安静' },
            React.createElement(Toggle, {
              checked: value.reducedMotion === true,
              disabled: !writable,
              onChange: (next) => void write('reducedMotion', next),
            }),
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, {
            label: '自己找点事做',
            hint: '任意状态停留够久就自己掷一次骰子，随机来一次投喂点心 / 夸夸它 / 摸摸头',
          },
            React.createElement(Toggle, {
              checked: value.autoInteract !== false,
              disabled: !writable,
              onChange: (next) => void write('autoInteract', next),
            }),
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, {
            label: `自动互动间隔 ${value.autoInteractSeconds ?? fields.autoInteractSeconds?.default ?? 0} 秒`,
            hint: '每隔这么久掷一次 30% 的骰子；调大更安静（范围 5 – 300 秒）',
          },
            fields.autoInteractSeconds
              ? React.createElement('input', {
                type: 'range',
                min: fields.autoInteractSeconds.min,
                max: fields.autoInteractSeconds.max,
                step: fields.autoInteractSeconds.step,
                value: value.autoInteractSeconds ?? fields.autoInteractSeconds.default,
                disabled: !writable || value.autoInteract === false,
                style: { width: 160 },
                onChange: (event) => writeDebounced('autoInteractSeconds', Number(event.target.value)),
              })
              : null,
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, { label: '提示音' },
            React.createElement(Toggle, {
              checked: value.soundEnabled === true,
              disabled: !writable,
              onChange: (next) => void write('soundEnabled', next),
            }),
          ),
        ),

        React.createElement('li', null,
          React.createElement(Field, { label: '含子 Agent', hint: '允许子 Agent 的任务抢占宠物状态' },
            React.createElement(Toggle, {
              checked: value.includeSubagents === true,
              disabled: !writable,
              onChange: (next) => void write('includeSubagents', next),
            }),
          ),
        ),

        React.createElement('li', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          ...ACTIONS.map(([action, label]) =>
            React.createElement('button', {
              key: action,
              type: 'button',
              disabled: sending !== '' || !running,
              onClick: () => void act(action),
              style: {
                padding: '4px 10px',
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
                background: 'var(--dsw-alias-bg-layer-1, transparent)',
                color: 'var(--dsw-alias-label-primary, inherit)',
                cursor: running ? 'pointer' : 'default',
                opacity: running ? 1 : 0.48,
              },
            }, sending === action ? '…' : label),
          ),
        ),

        React.createElement(PetSkinSection, {
          value,
          palette,
          running,
          writable,
          writePatch,
        }),

        error
          ? React.createElement('li', { style: { color: `var(--dsw-alias-state-error-primary, ${palette.dangerFg})`, fontSize: 12 } }, `操作失败：${error}`)
          : null,
      )
    }

    /**
     * 解析"把某个会话带到主视图"这件事 —— 两代客户端的接口不一样：
     *
     *   · 0.2：`ctx.uiWorkspace.openSession(id)`（workspace 服务 owns 主视图，
     *     DSH 自己的聊天界面点子 Agent 会话走的也是它）；`sessions.open` 已经没了；
     *   · 0.1：`ctx.sessions.open(id)`（侧边栏点会话走的就是它）。
     *
     * **延迟到命令真的到来时才解析**：apply 的时候客户端服务未必就绪（老代码因此用
     * `ctx.inject(['sessions'], …)` 等），而等到用户点了通知，一定已经就绪。
     */
    function resolveSessionOpener(ctx) {
      let warned = false
      return (sessionId) => {
        const workspace = ctx.get?.('uiWorkspace')
        if (typeof workspace?.openSession === 'function') return workspace.openSession(sessionId)
        const sessions = ctx.get?.('sessions')
        if (typeof sessions?.open === 'function') return sessions.open(sessionId)
        // 一条命令都执行不了时必须说话：以前这里静默 return，表现就是
        // "点通知没反应"，而控制台里一个字都没有。
        if (!warned) {
          warned = true
          console.error('[dsh-assistant] 这个 DSH 客户端没有可用的"打开会话"接口（既没有 uiWorkspace.openSession，也没有 sessions.open），点通知无法切会话')
        }
      }
    }

    /**
     * 长轮询宿主的命令并执行 —— 目前只有「打开某个会话」。
     *
     * 为什么是客户端干这件事：宠物（原生）能感知"用户点了通知"，但它打不开 DSH 界面；
     * 能把会话切到主视图的只有客户端这一侧。
     * 空闲时 20 秒一个请求，点通知到界面切换之间几乎没有延迟。
     */
    function runCommands(ctx, openSession) {
      let stopped = false
      let controller
      const dispose = () => {
        stopped = true
        controller?.abort()
      }
      // 两层箭头：ctx.effect(cb) 会立即执行 cb，并把它返回的函数当作回收器
      ctx.effect?.(() => dispose, 'dsh-assistant: 命令通道')

      // 服务端正常是长轮询（20s 一次）；万一它立刻返回（比如端点被换成静态响应），
      // 这里的最小间隔保证不会变成忙轮询。
      const minIntervalMs = 250
      const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

      const loop = async () => {
        while (!stopped) {
          const startedAt = Date.now()
          controller = typeof AbortController === 'function' ? new AbortController() : undefined
          try {
            const response = await fetch(`${CONFIG_ENDPOINT}/pending`, {
              cache: 'no-store',
              ...(controller ? { signal: controller.signal } : {}),
            })
            if (stopped) return
            const body = response.ok ? await response.json() : {}
            const commands = body?.commands ?? []
            for (const command of commands) {
              if (command?.kind === 'open-workbench') {
                try {
                  const layout = readClientService(ctx, 'layout')
                  layout?.selectPanel?.('dsh-assistant')
                  workbenchBridge.navigate({
                    page: typeof command.page === 'string' && command.page ? command.page : 'today',
                    openSettingsTab: typeof command.settingsTab === 'string' && command.settingsTab ? command.settingsTab : null,
                  })
                  window.focus?.()
                } catch (cause) {
                  console.warn('[dsh-assistant] 打开小助理工作台失败:', command, cause)
                }
                continue
              }
              if (command?.kind !== 'open-session' || typeof command.sessionId !== 'string' || typeof openSession !== 'function') continue
              try {
                if (command.assistantSession === true) {
                  void refreshAssistantSessions()
                }
                openSciverseOrLocalSession(ctx, {
                  sessionId: command.sessionId,
                  blank: command.blank === true,
                  remoteMachine: command.remoteMachine === true,
                }, {
                  allowWorkbenchFallback: command.assistantSession === true && command.forceOpenTab !== true && command.remoteMachine !== true,
                })
              } catch (cause) {
                // 会话可能已经没了（比如刚被删/销毁）：记一笔就好，别把它当成通信故障
                console.warn('[dsh-assistant] 打开会话失败:', command.sessionId, cause)
              }
            }
            const elapsed = Date.now() - startedAt
            if (stopped) return
            // 服务端在长轮询（挂了很久才回）→ 立刻再挂上；
            // 立刻返回说明宿主没在长轮询（helper 没起来）→ 放慢，别变成忙轮询
            if (commands.length === 0 && elapsed < 1000) await sleep(2000)
            else if (elapsed < minIntervalMs) await sleep(minIntervalMs - elapsed)
          } catch (cause) {
            if (stopped) return
            // 宿主没起来 / 端点不可用：退一步慢慢重试，别刷屏
            await sleep(2000)
          }
        }
      }
      void loop()
    }

    /**
     * 会话列表快照 → "用户此刻在看哪个会话"。两代客户端的表达不一样：
     *
     *   · 0.2：快照上没有 `current` 这个字段了，主视图那个会话由**保留来源**表达 ——
     *     切过去时 workspace 服务会 `sessions.retain(id, { source: 'mainView' })`，
     *     于是 `byId[id].retainedBy.mainView > 0`。DSH 自己的布局代码就是这么找当前会话的。
     *   · 0.1：快照上的 `current`。
     *
     * 认错了的后果是**静默**的：上报函数直接 return，用户手点侧边栏切过去，
     * 那条完成通知照样挂在宠物上方（2026-10 用户实测）。
     */
    function activeSessionId(snapshot) {
      if (!snapshot) return undefined
      if (typeof snapshot.current === 'string' && snapshot.current !== '') return snapshot.current
      const rows = Object.values(snapshot.byId ?? {})
      const main = rows.find((row) => (row?.retainedBy?.mainView ?? 0) > 0)
      return typeof main?.id === 'string' && main.id !== '' ? main.id : undefined
    }

    /**
     * 上报前台正在查看的会话，让宿主清理已有通知并抑制后续完成提醒。
     * 离开窗口或没有选中会话时上报 null，恢复后台完成提醒。
     *
     * 为什么必须由客户端上报：宿主侧只有 `session/created`（会话**第一次**载入内存
     * 时发一次），而**刚跑完任务的会话本来就在内存里** —— 用户点它不会再有任何事件，
     * 通知就一直挂在宠物上方（用户实测：点了侧边栏对应会话，气泡不消失）。
     * 会话列表里"当前是哪个会话"才是权威来源（见 activeSessionId）。
     *
     * 用 `ctx.inject(['sessions'], …)` 而不是把 sessions 写进 inject 列表：
     * 后者会让整个客户端插件**等**这个服务，缺了就连设置页都不出现；
     * 这里只是锦上添花，拿不到就安静跳过。
     */
    function watchActiveSession(ctx) {
      const attach = (scope) => {
        const list = scope.get?.('sessions')?.list
        if (!list?.subscribe || !list?.getSnapshot) return

        let reported
        let reportedAt = 0
        let focused = typeof document === 'undefined' || document.hasFocus?.() !== false
        /** @param {boolean} force 同一个会话也再报一次（回到 DSH 时用） */
        const report = (force = false) => {
          const visible = typeof document === 'undefined' || document.visibilityState === 'visible'
          let urlSid = null
          try {
            urlSid = typeof location !== 'undefined' && location?.href
              ? (new URL(location.href).searchParams.get('session') || null)
              : null
          } catch (err) {
            void err
          }
          const id = focused && visible ? (activeSessionId(list.getSnapshot()) ?? urlSid ?? null) : null
          const now = Date.now()
          if (!force && id === reported) return
          // focus 与 visibilitychange 回到窗口时几乎同时触发，别发两遍
          if (force && id === reported && now - reportedAt < 200) return
          reported = id
          reportedAt = now
          void fetch(`${CONFIG_ENDPOINT}/viewed`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: id }),
            keepalive: true,
          }).catch(() => { /* 端点不可用不影响界面 */ })
        }

        const onFocus = () => {
          focused = true
          report(true)
        }
        const onBlur = () => {
          focused = false
          report()
        }
        const onVisibility = () => {
          if (typeof document?.hasFocus === 'function') focused = document.hasFocus()
          report(true)
        }

        try {
          const dispose = list.subscribe(() => report())
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
          if (typeof window !== 'undefined') {
            window.addEventListener('focus', onFocus)
            window.addEventListener('blur', onBlur)
            window.addEventListener('pagehide', onBlur)
          }
          report()          // 订阅之前可能已经有选中的会话
          // 注意箭头是**两层**：`ctx.effect(cb)` 会立即执行 cb，并把它**返回**的函数
          // 当作回收器。写成 `() => { dispose() }` 会在订阅的同一瞬间就取消订阅。
          ctx.effect?.(() => () => {
            dispose()
            onBlur()
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
            if (typeof window !== 'undefined') {
              window.removeEventListener('focus', onFocus)
              window.removeEventListener('blur', onBlur)
              window.removeEventListener('pagehide', onBlur)
            }
          }, 'dsh-assistant: 上报当前会话')
        } catch (cause) {
          console.warn('[dsh-assistant] 订阅当前会话失败（不影响设置页）:', cause)
        }
      }

      try {
        if (typeof ctx.inject === 'function') ctx.inject(['sessions'], attach)
        else attach(ctx)  // 老客户端没有 inject 助手：直接试一次
      } catch (cause) {
        console.warn('[dsh-assistant] 会话上报未接线:', cause)
      }
    }

    function WorkbenchPanel({ ctx, SessionProvider, renderSlot, renderFactorySlot, useMobile, useDocumentPortal }) {
      const palette = hostAccentPalette(useHostDarkTheme())
      const element = useRef(null)
      const [error, setError] = useState('')
      const [attempt, setAttempt] = useState(0)
      const [hostPortals, setHostPortals] = useState([])
      const hostPortalSeq = useRef(0)
      const hostPortalsAlive = useRef(true)
      const slotHelpersRef = useRef({ renderFactorySlot, useMobile, useDocumentPortal })
      slotHelpersRef.current = { renderFactorySlot, useMobile, useDocumentPortal }
      useEffect(() => {
        hostPortalsAlive.current = true
        return () => {
          hostPortalsAlive.current = false
          setHostPortals([])
        }
      }, [])
      const [railOpen, setRailOpen] = useState(() => workbenchBridge.isRailOpen())
      const [railWidth, setRailWidth] = useState(() => {
        try {
          const saved = Number(typeof localStorage !== 'undefined' ? localStorage.getItem(RAIL_WIDTH_KEY) : 420)
          return Number.isFinite(saved) && saved >= 320 && saved <= 640 ? saved : 420
        } catch (err) { void err; return 420 }
      })
      const [dedicatedId, setDedicatedId] = useState(() => workbenchBridge.getSessionId())
      const [dedicatedCwd, setDedicatedCwd] = useState(() => workbenchBridge.getSessionCwd())
      const [assistantSessions, setAssistantSessions] = useState(() => workbenchBridge.getAssistantSessions())
      const [sessionListTick, setSessionListTick] = useState(0)
      const [sessionBusyAction, setSessionBusyAction] = useState(false)
      const [dedicatedBlank, setDedicatedBlank] = useState(false)
      const [dedicatedArchived, setDedicatedArchived] = useState(false)
      const [recoveringArchived, setRecoveringArchived] = useState(false)
      const [retainedRef, setRetainedRef] = useState(null)
      const [railError, setRailError] = useState('')
      const [refs, setRefs] = useState(() => workbenchBridge.getReferences())
      const autoHealedArchivedRef = useRef('')

      const applyEnsureResult = (data) => {
        const sid = data?.binding?.sessionId ?? data?.activeSessionId ?? null
        const cwd = data?.binding?.cwd ?? null
        if (Array.isArray(data?.sessions)) {
          setAssistantSessions(data.sessions)
          workbenchBridge.setAssistantSessions(data.sessions)
        }
        if (data?.hiddenWorkspacePolicy && typeof data.hiddenWorkspacePolicy === 'object') {
          workbenchBridge.setHiddenWorkspacePolicy(data.hiddenWorkspacePolicy)
        }
        if (cwd) {
          setDedicatedCwd(cwd)
          workbenchBridge.setSessionCwd(cwd)
        }
        if (sid) {
          setDedicatedId(sid)
          workbenchBridge.setSessionId(sid)
          setRailError('')
        } else if (data?.unavailable) {
          setRailError('当前宿主未提供会话服务')
        }
        return sid
      }

      const runEnsureDedicated = async () => {
        const res = await fetch(`${WORKBENCH_API}/assistant-session/ensure`, { method: 'POST', cache: 'no-store' })
        const data = await res.json().catch(() => ({}))
        return applyEnsureResult(data)
      }

      const createAssistantConversation = async () => {
        if (sessionBusyAction) return
        setSessionBusyAction(true)
        setRailError('')
        try {
          const data = await createAssistantSessionApi({ select: true })
          applyEnsureResult(data)
        } catch (err) {
          setRailError(err instanceof Error ? err.message : String(err))
        } finally {
          setSessionBusyAction(false)
        }
      }

      const selectAssistantConversation = async (targetSessionId) => {
        if (!targetSessionId || targetSessionId === dedicatedId || sessionBusyAction) return
        const remoteMeta = workbenchBridge.getRemoteAssistantSession(targetSessionId)
        if (remoteMeta?.remoteMachine) {
          openSciverseOrLocalSession(ctx, remoteMeta, { allowWorkbenchFallback: false })
          return
        }
        setSessionBusyAction(true)
        setRailError('')
        try {
          const data = await selectAssistantSessionApi(targetSessionId)
          applyEnsureResult(data)
        } catch (err) {
          setRailError(err instanceof Error ? err.message : String(err))
        } finally {
          setSessionBusyAction(false)
        }
      }

      const renameAssistantConversation = async (targetSessionId, title) => {
        if (!targetSessionId || !title || sessionBusyAction) return
        setSessionBusyAction(true)
        setRailError('')
        try {
          const data = await renameAssistantSessionApi(targetSessionId, title)
          applyEnsureResult(data)
        } catch (err) {
          setRailError(err instanceof Error ? err.message : String(err))
        } finally {
          setSessionBusyAction(false)
        }
      }

      const removeAssistantConversation = async (targetSessionId) => {
        if (!targetSessionId || sessionBusyAction) return
        setSessionBusyAction(true)
        setRailError('')
        try {
          const data = await removeAssistantSessionApi(targetSessionId)
          applyEnsureResult(data)
        } catch (err) {
          setRailError(err instanceof Error ? err.message : String(err))
        } finally {
          setSessionBusyAction(false)
        }
      }

      // 1) 自动确保专属持久化单会话「小助理」存在（永不重复新建；若已归档/回退则自动自愈切换）
      useEffect(() => {
        let active = true
        fetch(`${WORKBENCH_API}/assistant-session/ensure`, { method: 'POST', cache: 'no-store' })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}))
            if (!active) return
            applyEnsureResult(data)
            void refreshSciverseRemoteSessions({ force: false })
          })
          .catch((err) => {
            if (active) setRailError(err instanceof Error ? err.message : String(err))
          })
        return () => { active = false }
      }, [attempt])

      // 2) 通过 DSH 原生 sessions.retain 持有专属会话以嵌入真实对话流，并追踪空白态
      useEffect(() => {
        if (!dedicatedId) { setRetainedRef(null); setDedicatedBlank(false); return }
        const sessions = readClientService(ctx, 'sessions')
        if (!sessions || typeof sessions.retain !== 'function') { setRetainedRef(null); return }
        let ref = null
        try {
          ref = sessions.retain(dedicatedId, { source: 'assistantRail' })
          setRetainedRef(ref)
        } catch (err) {
          console.warn('[dsh-assistant] 持有专属会话失败:', err)
          setRetainedRef(null)
        }
        const list = sessions.list
        const syncSummary = () => {
          const summary = list?.getSnapshot?.()?.byId?.[dedicatedId]
          setDedicatedBlank(summary ? summary.blank === true : false)
          setSessionListTick((v) => v + 1)
          if (summary?.cwd) {
            setDedicatedCwd(summary.cwd)
            workbenchBridge.setSessionCwd(summary.cwd)
          }
        }
        syncSummary()
        const unsubList = typeof list?.subscribe === 'function' ? list.subscribe(syncSummary) : null
        return () => {
          try { unsubList?.() } catch (err) { void err }
          try { ref?.release?.() } catch (err) { void err }
          setRetainedRef(null)
        }
      }, [ctx, dedicatedId])

      // 2b) 监听工作区归档态：若专属会话因 rewind 或误操作被归档，立即触发后端自愈切换/取消归档
      useEffect(() => {
        if (!dedicatedId) {
          setDedicatedArchived(false)
          autoHealedArchivedRef.current = ''
          return
        }
        const workspaces = readClientService(ctx, 'workspaces')
        if (!workspaces) {
          setDedicatedArchived(false)
          return
        }
        let active = true
        const syncArchived = () => {
          if (!active) return
          const archived = isSessionArchivedInWorkspaces(workspaces, dedicatedId)
          setDedicatedArchived(archived)
          if (!archived) {
            if (autoHealedArchivedRef.current === dedicatedId) autoHealedArchivedRef.current = ''
            return
          }
          if (autoHealedArchivedRef.current === dedicatedId) return
          autoHealedArchivedRef.current = dedicatedId
          void runEnsureDedicated().catch((err) => {
            if (active) console.warn('[dsh-assistant] 专属会话归档自动恢复失败:', err)
          })
        }
        syncArchived()
        const wsStore = workspaceListStore(workspaces)
        const unsubWs = typeof wsStore?.subscribe === 'function' ? wsStore.subscribe(syncArchived) : null
        return () => {
          active = false
          try { unsubWs?.() } catch (err) { void err }
        }
      }, [ctx, dedicatedId])

      const recoverArchivedSession = async () => {
        if (recoveringArchived) return
        setRecoveringArchived(true)
        try {
          const nextId = await runEnsureDedicated()
          const workspaces = readClientService(ctx, 'workspaces')
          const targetId = nextId || dedicatedId
          if (targetId && isSessionArchivedInWorkspaces(workspaces, targetId) && typeof workspaces?.unarchiveSession === 'function') {
            await workspaces.unarchiveSession(targetId)
            await runEnsureDedicated()
          }
        } catch (err) {
          setRailError(err instanceof Error ? err.message : String(err))
        } finally {
          setRecoveringArchived(false)
        }
      }

      useEffect(() => {
        const u1 = workbenchBridge.subscribe('rail', (open) => setRailOpen(Boolean(open)))
        const u2 = workbenchBridge.subscribe('session', (next) => { if (next) setDedicatedId(next) })
        const u3 = workbenchBridge.subscribe('refs', (next) => setRefs([...next]))
        const u4 = workbenchBridge.subscribe('sessionCwd', (next) => { if (next) setDedicatedCwd(next) })
        const u5 = workbenchBridge.subscribe('assistantSessions', (next) => setAssistantSessions(Array.isArray(next) ? [...next] : []))
        return () => { u1(); u2(); u3(); u4(); u5() }
      }, [])

      // 3) 挂载左侧工作台（ShadowDOM）并接通桥接通道
      useEffect(() => {
        let disposed = false
        let stop
        setError('')
        Promise.all([
          import('/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.5.3-unified-sessions-1&attempt=' + attempt),
          import('/plugins/dsh-assistant/workbench-assets/workbench-model-picker.js?v=0.5.2-win-model-1'),
          import('/plugins/dsh-assistant/workbench-assets/workbench-workspace-picker.js?v=0.5.3-unified-sessions-1'),
        ])
          .then(async ([view, picker, wsPicker]) => {
            if (disposed || !element.current) return
            const { createRoot } = require('react-dom/client')
            const slots = readClientService(ctx, 'slots')
            const locale = readClientService(ctx, 'locale')
            const mountPortal = typeof createPortal === 'function'
              ? (target) => {
                  const id = 'wb-portal-' + (++hostPortalSeq.current)
                  return {
                    render(node) {
                      if (!hostPortalsAlive.current) return
                      setHostPortals((prev) => {
                        const idx = prev.findIndex((entry) => entry.id === id)
                        if (idx >= 0) {
                          const next = [...prev]
                          next[idx] = { id, target, node }
                          return next
                        }
                        return [...prev, { id, target, node }]
                      })
                    },
                    unmount() {
                      if (!hostPortalsAlive.current) return
                      setHostPortals((prev) => prev.filter((entry) => entry.id !== id))
                    },
                  }
                }
              : undefined
            const getMobile = () => (typeof slotHelpersRef.current.useMobile === 'function' ? slotHelpersRef.current.useMobile() : false)
            const FallbackDocumentPortal = function WorkbenchClientFallbackPortal({ children }) {
              return typeof createPortal === 'function' && typeof document !== 'undefined' && document.body
                ? createPortal(children, document.body)
                : React.createElement(React.Fragment, null, children)
            }
            const getDocumentPortal = () => {
              if (typeof slotHelpersRef.current.useDocumentPortal === 'function') {
                return slotHelpersRef.current.useDocumentPortal()
              }
              return FallbackDocumentPortal
            }
            const boundRenderFactorySlot = (...args) => (
              typeof slotHelpersRef.current.renderFactorySlot === 'function'
                ? slotHelpersRef.current.renderFactorySlot(...args)
                : null
            )
            const mountModelSelector = picker.createWorkbenchModelPicker({
              React,
              createRoot,
              mountPortal,
              createPortal,
              slots,
              locale,
              useMobile: getMobile,
              useDocumentPortal: getDocumentPortal,
              async loadCatalog({ signal }) {
                const response = await fetch('/plugins/dsh-assistant/workbench/models', { signal, cache: 'no-store' })
                const result = await response.json()
                if (!response.ok) throw new Error(result.error?.message ?? '读取模型目录失败')
                return result
              },
            })
            const mountWorkspacePicker = wsPicker.createWorkbenchWorkspacePicker({
              React,
              createRoot,
              mountPortal,
              slots,
              locale,
              renderFactorySlot: typeof slotHelpersRef.current.renderFactorySlot === 'function' ? boundRenderFactorySlot : undefined,
              getWorkspaces: () => readClientService(ctx, 'workspaces'),
              excludeWorkspace: (ws) => isWorkspaceHiddenByPolicy(ws, workbenchBridge.getHiddenWorkspacePolicy()),
              subscribeExclude: (fn) => workbenchBridge.subscribe('hiddenWorkspacePolicy', fn),
            })
            const conn = readClientService(ctx, 'connection')
            const rpcTransport = conn?.rpc
            const deepshareRpc = typeof rpcTransport?.call === 'function'
              ? async (endpoint, payload = {}, timeoutMs = 25_000) => {
                  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
                  const res = await rpcTransport.call('/deepshare', endpoint, payload, signal)
                  if (!res?.ok) {
                    const err = new Error(res?.error?.message || `DeepShare ${endpoint} 失败`)
                    if (res?.error?.code) err.code = res.error.code
                    throw err
                  }
                  return res.value
                }
              : null
            const disposer = await view.mountWorkbench(element.current, {
              openSession: resolveSessionOpener(ctx),
              mountModelSelector,
              mountWorkspacePicker,
              bridge: workbenchBridge,
              deepshareRpc,
            })
            if (disposed) disposer?.()
            else stop = disposer
          })
          .catch((cause) => {
            if (disposed) return
            console.error('[dsh-assistant] 工作台加载失败:', cause)
            setError(cause instanceof Error ? cause.message : String(cause))
          })
        return () => { disposed = true; stop?.() }
      }, [ctx, attempt])

      const startResize = (downEvent) => {
        downEvent.preventDefault?.()
        const startX = downEvent.clientX
        const startW = railWidth
        const onMove = (moveEvent) => {
          const next = Math.max(320, Math.min(640, startW + (startX - moveEvent.clientX)))
          setRailWidth(next)
          try { if (typeof localStorage !== 'undefined') localStorage.setItem(RAIL_WIDTH_KEY, String(Math.round(next))) } catch (err) { void err }
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      }

      const openDedicated = resolveSessionOpener(ctx)
      const canEmbedNativeChat = Boolean(SessionProvider && renderSlot && retainedRef)
      const liveById = readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null
      void sessionListTick
      const displayAssistantSessions = mergeLiveAssistantSessions(assistantSessions, liveById, dedicatedId, dedicatedBlank)

      return React.createElement('div', {
        style: {
          display: 'flex', flexDirection: 'row', flex: '1 1 auto', width: '100%', height: '100%',
          minWidth: 0, minHeight: 0, overflow: 'hidden',
          background: 'var(--dsw-alias-bg-base, transparent)',
          color: 'var(--dsw-alias-label-primary, inherit)',
        },
      },
        React.createElement('div', { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 320, height: '100%', minHeight: 0, overflow: 'hidden' } },
          error ? React.createElement('div', { role: 'alert', style: { padding: 24, fontSize: 13 } },
            React.createElement('p', null, '工作台暂不可用：' + error),
            React.createElement('button', {
              type: 'button',
              onClick: () => setAttempt((value) => value + 1),
              style: {
                padding: '5px 12px',
                borderRadius: 7,
                border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
                background: 'var(--dsw-alias-bg-layer-1, transparent)',
                color: 'var(--dsw-alias-label-primary, inherit)',
                cursor: 'pointer',
              },
            }, '重试')) : null,
          React.createElement('div', { ref: element, style: { flex: '1 1 auto', minWidth: 0, minHeight: 0, width: '100%', height: '100%', overflow: 'hidden' } }),
        ),
        railOpen ? React.createElement('div', {
          role: 'separator',
          'aria-orientation': 'vertical',
          'aria-label': '调整小助理对话栏宽度',
          onPointerDown: startResize,
          style: {
            width: 5, flex: 'none', cursor: 'col-resize', background: 'transparent',
            borderLeft: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, rgba(128,128,128,0.24)))',
          },
        }) : null,
        railOpen ? React.createElement('aside', {
          'aria-label': '小助理协作对话',
          style: {
            width: railWidth, flex: 'none', height: '100%', minHeight: 0,
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
            background: 'var(--dsw-alias-bg-base, transparent)',
            color: 'var(--dsw-alias-label-primary, inherit)',
          },
        },
          React.createElement('div', {
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
              padding: '8px 12px',
              background: 'var(--dsw-alias-bg-layer-1, transparent)',
              borderBottom: '1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1, rgba(128,128,128,0.22)))',
              color: 'var(--dsw-alias-label-primary, inherit)',
              fontSize: 12.5, flex: 'none',
            },
          },
            React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              React.createElement('strong', { style: { color: 'var(--dsw-alias-label-primary, inherit)', flex: 'none' } }, '小助理'),
              React.createElement('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none' } }, '私人总助'),
              React.createElement('span', {
                'data-wb-rail-space': 'true',
                title: dedicatedCwd ? `小助理会话目录：${dedicatedCwd}` : '默认专属隐藏目录（.assistant-workspace）',
                style: {
                  fontSize: 10.5,
                  padding: '1px 6px',
                  borderRadius: 999,
                  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.24))',
                  color: 'var(--dsw-alias-label-tertiary, inherit)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                },
              }, formatAssistantSpaceLabel(dedicatedCwd)),
            ),
            React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: 'none' } },
              React.createElement('button', {
                type: 'button',
                'data-wb-assistant-new': 'true',
                disabled: sessionBusyAction,
                title: '新建小助理并行对话（其他对话忙碌时可同时沟通）',
                onClick: () => void createAssistantConversation(),
                style: {
                  padding: '2px 7px', borderRadius: 6, fontSize: 11.5,
                  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
                  background: 'transparent',
                  cursor: sessionBusyAction ? 'not-allowed' : 'pointer',
                  opacity: sessionBusyAction ? 0.5 : 1,
                  color: 'var(--dsw-alias-label-primary, inherit)',
                },
              }, '+ 新对话'),
              dedicatedId && openDedicated ? React.createElement('button', {
                type: 'button',
                disabled: dedicatedBlank,
                title: dedicatedBlank ? '发送首条消息后可在独立标签页打开小助理会话' : '在独立标签页打开小助理会话',
                onClick: () => { if (!dedicatedBlank) openDedicated(dedicatedId) },
                style: {
                  padding: '2px 6px', borderRadius: 6, fontSize: 11.5,
                  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
                  background: 'transparent',
                  cursor: dedicatedBlank ? 'not-allowed' : 'pointer',
                  opacity: dedicatedBlank ? 0.45 : 1,
                  color: 'var(--dsw-alias-label-secondary, inherit)',
                },
              }, '↗') : null,
              React.createElement('button', {
                type: 'button',
                'aria-label': '收起小助理对话',
                onClick: () => workbenchBridge.setRailOpen(false),
                style: {
                  padding: '2px 6px', borderRadius: 6, fontSize: 11.5,
                  border: 'none', background: 'transparent', cursor: 'pointer',
                  color: 'var(--dsw-alias-label-secondary, inherit)',
                },
              }, '✕'),
            ),
          ),
          React.createElement(AssistantSessionTabs, {
            sessions: displayAssistantSessions,
            activeId: dedicatedId,
            palette,
            busyAction: sessionBusyAction,
            onSelect: (sid) => void selectAssistantConversation(sid),
            onRemove: (sid) => void removeAssistantConversation(sid),
            onRename: (sid, title) => void renameAssistantConversation(sid, title),
          }),
          React.createElement(RailTicketBanner, { palette }),
          dedicatedArchived ? React.createElement(RailArchivedBanner, {
            palette,
            recovering: recoveringArchived,
            onRecover: () => void recoverArchivedSession(),
          }) : null,
          React.createElement('div', { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--dsw-alias-bg-base, transparent)' } },
            canEmbedNativeChat
              ? React.createElement(SessionProvider, { key: dedicatedId || 'assistant', session: retainedRef }, renderSlot('dsh-assistant.chat', {}))
              : React.createElement('div', { style: { padding: 14, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12.5, color: 'var(--dsw-alias-label-primary, inherit)' } },
                React.createElement('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary, inherit)' } },
                  railError || (dedicatedId ? `已绑定专属会话（${dedicatedId.slice(0, 12)}）` : '正在连接专属小助理对话…')),
                refs.length ? React.createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                  refs.map((r) => React.createElement('span', {
                    key: r.refId || r.id,
                    style: {
                      padding: '2px 8px', borderRadius: 6,
                      background: palette.brandBg,
                      border: `1px solid ${palette.brandBorder}`,
                      color: palette.brandFg,
                      fontSize: 11.5,
                    },
                  }, r.label || r.title)),
                ) : null,
                dedicatedId && openDedicated ? React.createElement('button', {
                  type: 'button',
                  onClick: () => openDedicated(dedicatedId),
                  style: {
                    alignSelf: 'flex-start', padding: '5px 10px', borderRadius: 7,
                    border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3))',
                    background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', cursor: 'pointer',
                  },
                }, '打开小助理对话') : null,
              ),
          ),
        ) : null,
        typeof createPortal === 'function'
          ? hostPortals.map((entry) => createPortal(entry.node, entry.target, entry.id))
          : null,
      )
    }

    function WorkbenchIcon({ size = 18, active = false }) {
      return React.createElement('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: active ? 1.9 : 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        React.createElement('path', { d: 'M12 3.5l1.5 5 5 1.5-5 1.5-1.5 5-1.5-5-5-1.5 5-1.5 1.5-5Z M18.5 15.5l.7 2.3 2.3.7-2.3.7-.7 2.3-.7-2.3-2.3-.7 2.3-.7.7-2.3Z' }))
    }

    /**
     * 在 DSH 与星河启智左侧工作区列表中精准隐藏小助理会话目录、后台隔离目录与工单 worktree 目录。
     * 仅做视图层非破坏式隐藏，完全保留星河启智跨端同步与底层会话日志。
     */
    function installSidebarWorkspaceFilter(ctx) {
      if (typeof document === 'undefined' || !document.head) return
      const STYLE_ID = 'dsh-assistant-hidden-workspaces'
      let styleEl = document.getElementById(STYLE_ID)
      if (!styleEl) {
        styleEl = document.createElement('style')
        styleEl.id = STYLE_ID
        document.head.appendChild(styleEl)
      }

      let disposed = false
      let lastCss = ''
      let scheduled = false

      const scanRemoteDomHiddenRows = (policy, knownHiddenWsIds) => {
        const keys = []
        const sids = []
        try {
          const rows = document.querySelectorAll('[data-row-key]')
          let inHiddenWorkspace = false
          for (const row of rows) {
            const rowKey = row.getAttribute('data-row-key') || ''
            if (rowKey.startsWith('workspace:')) {
              const wsKey = rowKey.slice('workspace:'.length)
              const labelText = String(row.querySelector?.('[class*="title"]')?.textContent ?? row.textContent ?? '').trim()
              const isHiddenWs = Boolean(
                (wsKey && knownHiddenWsIds.has(wsKey))
                || isUnambiguousHiddenWorkspaceLabel(labelText, policy),
              )
              inHiddenWorkspace = isHiddenWs
              if (isHiddenWs && wsKey) keys.push(wsKey)
              continue
            }
            if (rowKey.startsWith('session:')) {
              const sid = rowKey.slice('session:'.length).trim()
              if (!sid) continue
              if (inHiddenWorkspace) {
                sids.push(sid)
              } else {
                const rawTitle = String(row.querySelector?.('[class*="title"]')?.textContent ?? '').trim()
                if (isInternalBackgroundSessionTitle(rawTitle)) sids.push(sid)
              }
            }
          }
        } catch (err) {
          void err
        }
        return { keys, sids }
      }

      const recompute = () => {
        if (disposed) return
        scheduled = false
        const wsSvc = readClientService(ctx, 'workspaces')
        const wsStore = workspaceListStore(wsSvc)
        const workspaces = wsStore?.getSnapshot?.()?.items ?? []
        const sessionsById = readClientService(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? null
        const policy = workbenchBridge.getHiddenWorkspacePolicy()
        const sciverseHiddenIds = workbenchBridge.getRemoteHiddenProjectIds()
        const sciverseHiddenSessionIds = workbenchBridge.getRemoteHiddenSessionIds()
        const knownHiddenWsIds = new Set([
          ...(Array.isArray(policy?.hiddenProjectIds) ? policy.hiddenProjectIds : []),
          ...sciverseHiddenIds,
        ].map((x) => String(x || '').trim()).filter(Boolean))
        const domHidden = scanRemoteDomHiddenRows(policy, knownHiddenWsIds)
        const rules = computeHiddenSidebarRules({
          workspaces,
          sessionsById,
          policy,
          domHiddenWorkspaceKeys: [...domHidden.keys, ...sciverseHiddenIds],
          domHiddenSessionIds: [...domHidden.sids, ...sciverseHiddenSessionIds],
        })
        if (rules.css !== lastCss) {
          lastCss = rules.css
          styleEl.textContent = lastCss
        }
      }

      const schedule = () => {
        if (disposed || scheduled) return
        scheduled = true
        if (typeof queueMicrotask === 'function') queueMicrotask(recompute)
        else setTimeout(recompute, 0)
      }

      const cleanups = []
      const subscribedStores = new WeakSet()
      const attachStoreSub = (storeObj) => {
        if (!storeObj || typeof storeObj.subscribe !== 'function' || subscribedStores.has(storeObj)) return null
        subscribedStores.add(storeObj)
        try {
          const unsub = storeObj.subscribe(schedule)
          return typeof unsub === 'function' ? unsub : null
        } catch (err) {
          void err
          return null
        }
      }
      const initialWsUnsub = attachStoreSub(workspaceListStore(readClientService(ctx, 'workspaces')))
      if (initialWsUnsub) cleanups.push(initialWsUnsub)
      const initialSessUnsub = attachStoreSub(readClientService(ctx, 'sessions')?.list)
      if (initialSessUnsub) cleanups.push(initialSessUnsub)
      // Cordis 4.2 下 workspaces / sessions 在 apply() 时可能尚未就绪，通过异步 inject 就绪后自动补挂订阅
      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['workspaces'], (scope) => {
            const svc = typeof scope.get === 'function' ? scope.get('workspaces') : scope.workspaces
            const unsub = attachStoreSub(workspaceListStore(svc))
            schedule()
            if (unsub) scope.effect?.(() => unsub, 'dsh-assistant: hide workspaces sub')
          })
        } catch (err) { void err }
        try {
          ctx.inject(['sessions'], (scope) => {
            const svc = typeof scope.get === 'function' ? scope.get('sessions') : scope.sessions
            const unsub = attachStoreSub(svc?.list)
            schedule()
            if (unsub) scope.effect?.(() => unsub, 'dsh-assistant: hide sessions sub')
          })
        } catch (err) { void err }
      }
      cleanups.push(workbenchBridge.subscribe('hiddenWorkspacePolicy', schedule))
      cleanups.push(workbenchBridge.subscribe('sessionCwd', schedule))
      cleanups.push(workbenchBridge.subscribe('assistantSessions', schedule))

      if (typeof MutationObserver === 'function' && document.body) {
        try {
          const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
              if (m.target === styleEl) continue
              if (m.addedNodes?.length) {
                schedule()
                return
              }
            }
          })
          observer.observe(document.body, { childList: true, subtree: true })
          cleanups.push(() => observer.disconnect())
        } catch (err) { void err }
      }

      recompute()
      // 启动时主动拉取一次会话隐藏策略，无需等用户打开小助理面板才生效
      void refreshAssistantSessions().then(() => {
        if (!disposed) void refreshSciverseRemoteSessions({ force: true })
      })

      const dispose = () => {
        disposed = true
        for (const fn of cleanups) {
          try { fn() } catch (err) { void err }
        }
        try { styleEl?.remove?.() } catch (err) { void err }
      }
      ctx.effect?.(() => dispose, 'dsh-assistant: sidebar hidden workspaces')
    }

    /**
     * 在星河启智桌面/Web 宿主中持续发现跨端（Mac / Windows 等）统一小助理会话，
     * 并将结果同步至本地 Bridge 与后端宠物/工作台，实现跨端会话统一展示与一键直开。
     */
    function installSciverseRemoteSessionSync(ctx) {
      const env = resolveSciverseHostWindow()
      const hasMesh = Boolean(env && (env.sciverseNativeMesh || typeof env.sciverseMeshRequest === 'function' || env.sciverseSessions))
      const doc = (typeof document !== 'undefined' && document) || env?.document || null
      const hasSidebarDom = Boolean(doc && typeof doc.querySelectorAll === 'function' && doc.body)
      if (!hasMesh && !hasSidebarDom) return
      let disposed = false
      let lastPolicyKey = ''
      let lastActiveTaskCount = 0
      let pollTimer = null
      let domSyncTimer = null
      const scheduleNextPoll = () => {
        if (disposed) return
        if (pollTimer) clearTimeout(pollTimer)
        const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
        const delayMs = lastActiveTaskCount > 0 ? 5_000 : (hidden ? 15_000 : 10_000)
        pollTimer = setTimeout(() => {
          pollTimer = null
          trigger(false, true)
        }, delayMs)
      }
      const trigger = (force = false, fastOnly = false) => {
        if (disposed) return
        void refreshSciverseRemoteSessions({ force, fastOnly }).then((res) => {
          if (disposed) return
          if (res && Array.isArray(res.fusedActiveTasks)) {
            lastActiveTaskCount = res.fusedActiveTasks.length
          } else if (res && Array.isArray(res.remoteActiveTasks)) {
            lastActiveTaskCount = res.remoteActiveTasks.length
          }
          scheduleNextPoll()
        })
      }
      const scheduleDomSync = () => {
        if (disposed || domSyncTimer) return
        domSyncTimer = setTimeout(() => {
          domSyncTimer = null
          if (disposed) return
          const prevCount = lastActiveTaskCount
          const { fused } = syncFusedActiveTasksToPet({ force: false, source: 'dom-observer', ctx })
          lastActiveTaskCount = fused.length
          if (fused.length !== prevCount && hasMesh) {
            trigger(true, true)
          } else if (fused.length > 0 && prevCount === 0) {
            scheduleNextPoll()
          }
        }, 250)
      }

      // 策略变更（如用户在高级配置中修改了跨端等价路径）时立即重新扫描跨端项目
      const unsubPolicy = workbenchBridge.subscribe('hiddenWorkspacePolicy', (pol) => {
        if (disposed || !pol) return
        const key = JSON.stringify({
          a: pol.explicitAliasPaths ?? [],
          u: pol.unifyDefaultAssistantPaths !== false,
        })
        if (key === lastPolicyKey) return
        lastPolicyKey = key
        trigger(true, false)
      })

      // 监听侧边栏会话行的运行态标记变化（data-state="ongoing" / "warning"），实现毫秒级同步
      let domObserver = null
      if (typeof MutationObserver === 'function' && doc?.body) {
        try {
          const isSidebarStatusMutation = (m) => {
            if (m.type === 'attributes') {
              const t = m.target
              return Boolean(t?.closest?.('[data-row-key^="session:"]'))
            }
            const targetEl = m.target?.nodeType === 1 ? m.target : m.target?.parentElement
            if (targetEl?.closest?.('[data-row-key^="session:"]')) return true
            for (const list of [m.addedNodes, m.removedNodes]) {
              if (!list) continue
              for (const node of list) {
                if (!node || node.nodeType !== 1) continue
                if (
                  node.hasAttribute?.('data-row-key')
                  || node.hasAttribute?.('data-state')
                  || node.querySelector?.('[data-row-key^="session:"], [data-state="ongoing"], [data-state="warning"]')
                ) {
                  return true
                }
              }
            }
            return false
          }
          domObserver = new MutationObserver((mutations) => {
            for (const m of mutations) {
              if (isSidebarStatusMutation(m)) {
                scheduleDomSync()
                return
              }
            }
          })
          domObserver.observe(doc.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-state'],
          })
        } catch (err) { void err }
      }

      // 启动后 4 秒补拉一次（等待星河启智账号/算力网鉴权就绪），运行中有任务时 5 秒轻量轮询，空闲 10-15 秒
      const bootTimer = setTimeout(() => trigger(true, false), 4000)
      const bootRetryTimer = setTimeout(() => {
        if (!disposed && workbenchBridge.getRemoteAssistantSessions().length === 0) trigger(true, false)
      }, 12_000)

      const onFocus = () => {
        scheduleDomSync()
        trigger(false, true)
      }
      const onVisible = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          scheduleDomSync()
          trigger(false, true)
        }
      }
      try { window.addEventListener?.('focus', onFocus) } catch (err) { void err }
      try { document?.addEventListener?.('visibilitychange', onVisible) } catch (err) { void err }

      scheduleDomSync()
      trigger(true, false)

      const dispose = () => {
        disposed = true
        clearTimeout(bootTimer)
        clearTimeout(bootRetryTimer)
        if (pollTimer) clearTimeout(pollTimer)
        if (domSyncTimer) clearTimeout(domSyncTimer)
        try { domObserver?.disconnect?.() } catch (err) { void err }
        try { unsubPolicy?.() } catch (err) { void err }
        try { window.removeEventListener?.('focus', onFocus) } catch (err) { void err }
        try { document?.removeEventListener?.('visibilitychange', onVisible) } catch (err) { void err }
      }
      ctx.effect?.(() => dispose, 'dsh-assistant: sciverse cross-device sessions')
    }

    function installOptionalServiceCache(ctx) {
      const optionalNames = ['sessions', 'workspaces', 'layout']
      for (const svcName of optionalNames) {
        const direct = typeof ctx.get === 'function' ? ctx.get(svcName) : ctx[svcName]
        if (direct !== undefined) injectedClientServices.set(svcName, direct)
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject([svcName], (scope) => {
              const svc = typeof scope.get === 'function' ? scope.get(svcName) : scope[svcName]
              if (svc !== undefined) injectedClientServices.set(svcName, svc)
              scope.effect?.(() => () => {
                if (injectedClientServices.get(svcName) === svc) injectedClientServices.delete(svcName)
              }, `dsh-assistant: optional service ${svcName}`)
            })
          } catch (err) { void err }
        }
      }
      ctx.effect?.(() => () => {
        injectedClientServices.clear()
      }, 'dsh-assistant: optional service cache')
    }

    function apply(ctx) {
      activeClientCtx = ctx
      installOptionalServiceCache(ctx)
      const openSessionFromCard = resolveSessionOpener(ctx)
      // 注册工作台主视图（含嵌入式专属对话子槽位 dsh-assistant.chat）
      const slotRegistrations = [
        ['sidebar.panellist', { id: 'dsh-assistant', order: 25, label: () => '小助理', inject: () => ({}) }, WorkbenchIcon],
        ['sidebar.footer.action', { id: 'dsh-assistant-sessions', order: 10, label: () => '小助理会话', inject: () => ({}) }, (slotProps) => React.createElement(AssistantSidebarSessionsTrigger, { ...slotProps, ctx })],
        ['conversation.session.header.actions', { id: 'dsh-assistant-sessions', order: 5, label: () => '小助理会话', inject: () => ({}) }, (slotProps) => React.createElement(AssistantConversationHeaderSwitcher, { ...slotProps, ctx })],
        ['main', {
          key: 'dsh-assistant',
          children: { 'dsh-assistant.chat': { kind: 'single', scope: 'session' } },
          inject: () => ({}),
        }, (slotProps) => React.createElement(WorkbenchPanel, { ...slotProps, ctx })],
        ['dsh-assistant.chat', {}, EmbeddedAssistantChat],
        ['conversation.input.dock', { id: 'dsh-assistant-refs', order: 5 }, WorkbenchReferenceDock],
        ['conversation.user.text.node', { key: 'wbref', priority: 100 }, WorkbenchRefChipNode],
        ['tool.call.toolview', { key: 'dsh_assistant_apply_changes' }, (slotProps) => React.createElement(ProposalCard, { ...slotProps, toolName: 'dsh_assistant_apply_changes' })],
        ['tool.call.toolview', { key: 'dsh_assistant_handoff_session' }, (slotProps) => React.createElement(HandoffCard, { ...slotProps, openSession: openSessionFromCard })],
        ['tool.call.toolview', { key: 'dsh_assistant_propose_changes' }, (slotProps) => React.createElement(ProposalCard, { ...slotProps, toolName: 'dsh_assistant_propose_changes' })],
      ]
      for (const [slot, options, Component] of slotRegistrations) {
        try { ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, ...options }, Component)) }
        catch (cause) { console.error('[dsh-assistant] 工作台槽位注入失败:', slot, cause) }
      }

      // 注册工作台区域引用解析器（@wb[refId|type|label] -> ReferenceChip）
      try {
        const uiConv = readClientService(ctx, 'uiConversation')
        const disposeRule = uiConv?.userText?.register?.(wbRefRule)
        if (typeof disposeRule === 'function') ctx.effect?.(() => disposeRule, 'dsh-assistant: wbref userText')
      } catch (cause) {
        console.warn('[dsh-assistant] 工作台引用语法注册跳过:', cause)
      }

      // ① **设置页**（settings.section）：左侧导航里一块独立的「DSH小助手」页面。
      //    槽位是"列表"语义，必须有 id。
      const section = () => ctx.slots.register({
        name: 'settings.section',
        id: 'dsh-assistant',
        order: 26,
        label: () => PLUGIN_LABEL,
        inject: () => ({}),
      }, PetCard)
      try {
        // inject 的回调要**返回 register 的 disposer**：槽位声明消失时能一起收掉
        ctx.slots.inject('settings.section', section)
      } catch (cause) {
        console.error('[dsh-assistant] 设置页槽位注入失败:', cause)
      }

      // ② 会话切换与窗口焦点上报（管理完成通知）
      try { watchActiveSession(ctx) } catch (cause) { console.warn('[dsh-assistant] 会话焦点监听跳过:', cause) }
      // ②b 隐藏侧边栏中的小助理会话目录与工单 worktree 目录
      try { installSidebarWorkspaceFilter(ctx) } catch (cause) { console.warn('[dsh-assistant] 侧边栏过滤跳过:', cause) }
      // ②c 同步星河启智跨端小助理会话（Mac / Windows 统一列表与一键打开）
      try { installSciverseRemoteSessionSync(ctx) } catch (cause) { console.warn('[dsh-assistant] 跨端会话与任务同步跳过:', cause) }

      // ③ 命令通道：接收"打开某个会话"（点宠物上的完成通知时由宿主派发）。
      //    不在这里等某个具体的服务：接口两代不同，命令到来时再解析（见 resolveSessionOpener）。
      try {
        runCommands(ctx, resolveSessionOpener(ctx))
      } catch (cause) {
        console.warn('[dsh-assistant] 命令通道未接线:', cause)
      }
    }

    module.exports = {
      name: 'dsh-assistant-client',
      inject: ['slots'],
      apply,
      __test: {
        workbenchBridge,
        matchWorkbenchRef,
        parseProposalReceipt,
        parseHandoffReceipt,
        ProposalCard,
        HandoffCard,
        RailTicketBanner,
        RailArchivedBanner,
        isSessionArchivedInWorkspaces,
        ticketStatusBadgeMeta,
        findLiveTicket,
        resolveEmbeddedChatContentProps,
        formatAssistantSpaceLabel,
        FixedChatConversationView,
        EmbeddedAssistantChat,
        AssistantSessionTabs,
        AssistantSessionsPopover,
        AssistantConversationHeaderSwitcher,
        AssistantSidebarSessionsTrigger,
        mergeLiveAssistantSessions,
        normalizeClientPath,
        isClientPathInside,
        isAssistantWorkspaceCwd,
        isWorkspaceHiddenByPolicy,
        computeHiddenSidebarRules,
        matchSciverseUnifiedCatalog,
        fetchSciverseMeshCatalog,
        scanSidebarActiveTasks,
        fuseActiveTasks,
        openSciverseOrLocalSession,
      },
    }
    return module.exports
  },
})
