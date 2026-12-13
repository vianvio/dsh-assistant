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
     */
    function readClientService(ctx, name) {
      if (!ctx || typeof name !== 'string' || !name) return undefined
      if (typeof ctx.get === 'function') return ctx.get(name)
      return ctx[name]
    }

    const WORKBENCH_API = '/plugins/dsh-assistant/workbench'
    const RAIL_WIDTH_KEY = 'dsh-assistant.railWidth'
    const WB_REF_RE = /@wb\[([a-zA-Z0-9_-]+)\|([^|\]]+)\|([^\]]+)\]/gu

    function createWorkbenchBridge() {
      let sessionId = null
      let sessionCwd = null
      let references = []
      let pickerActive = false
      let railOpen = true
      let ticketsSnapshot = null
      let pendingNavigate = null
      const pendingTokens = []
      const listeners = {
        session: new Set(),
        sessionCwd: new Set(),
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
            title: boundCwd ? `默认专属空间：${boundCwd}` : '默认专属隐藏目录（.assistant-workspace）',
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

      const write = async (field, next) => {
        const ticket = ++seq.current
        setBusy(true)
        setError('')
        try {
          const response = await fetch(CONFIG_ENDPOINT, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ [field]: next }),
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
            ? '原生进程运行中：切到别的应用也一直待在桌面上。拖动可移动，单击互动，右键有菜单。'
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
                openSession(command.sessionId)
                // 顺手把窗口带到前台：用户点宠物的意图就是"我要看它"
                window.focus?.()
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
          const id = focused && visible ? (activeSessionId(list.getSnapshot()) ?? null) : null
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
      const [dedicatedBlank, setDedicatedBlank] = useState(false)
      const [dedicatedArchived, setDedicatedArchived] = useState(false)
      const [recoveringArchived, setRecoveringArchived] = useState(false)
      const [retainedRef, setRetainedRef] = useState(null)
      const [railError, setRailError] = useState('')
      const [refs, setRefs] = useState(() => workbenchBridge.getReferences())
      const autoHealedArchivedRef = useRef('')

      const applyEnsureResult = (data) => {
        const sid = data?.binding?.sessionId ?? null
        const cwd = data?.binding?.cwd ?? null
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

      // 1) 自动确保专属持久化单会话「小助理」存在（永不重复新建；若已归档/回退则自动自愈切换）
      useEffect(() => {
        let active = true
        fetch(`${WORKBENCH_API}/assistant-session/ensure`, { method: 'POST', cache: 'no-store' })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}))
            if (!active) return
            applyEnsureResult(data)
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
          if (summary?.cwd) {
            setDedicatedCwd((prev) => prev || summary.cwd)
            if (!workbenchBridge.getSessionCwd()) workbenchBridge.setSessionCwd(summary.cwd)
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
        return () => { u1(); u2(); u3(); u4() }
      }, [])

      // 3) 挂载左侧工作台（ShadowDOM）并接通桥接通道
      useEffect(() => {
        let disposed = false
        let stop
        setError('')
        import('/plugins/dsh-assistant/workbench-assets/workbench-view.js?v=0.5.1-dsh030&attempt=' + attempt)
          .then(async (view) => {
            if (disposed || !element.current) return
            const { createRoot } = require('react-dom/client')
            const [picker, wsPicker] = await Promise.all([
              import('/plugins/dsh-assistant/workbench-assets/workbench-model-picker.js?v=0.5.1-dsh030'),
              import('/plugins/dsh-assistant/workbench-assets/workbench-workspace-picker.js?v=0.5.1-dsh030'),
            ])
            if (disposed || !element.current) return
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
                title: dedicatedCwd ? `默认专属空间：${dedicatedCwd}` : '默认专属隐藏目录（.assistant-workspace）',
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
          React.createElement(RailTicketBanner, { palette }),
          dedicatedArchived ? React.createElement(RailArchivedBanner, {
            palette,
            recovering: recoveringArchived,
            onRecover: () => void recoverArchivedSession(),
          }) : null,
          React.createElement('div', { style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--dsw-alias-bg-base, transparent)' } },
            canEmbedNativeChat
              ? React.createElement(SessionProvider, { session: retainedRef }, renderSlot('dsh-assistant.chat', {}))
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

    function apply(ctx) {
      const openSessionFromCard = resolveSessionOpener(ctx)
      // 注册工作台主视图（含嵌入式专属对话子槽位 dsh-assistant.chat）
      const slotRegistrations = [
        ['sidebar.panellist', { id: 'dsh-assistant', order: 25, label: () => '小助理', inject: () => ({}) }, WorkbenchIcon],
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
      watchActiveSession(ctx)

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
      },
    }
    return module.exports
  },
})
