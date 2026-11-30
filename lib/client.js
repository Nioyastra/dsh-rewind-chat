// The host supplies React and session-scoped slots to the web and desktop clients.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-chat-rewind',
  factory(require) {
    const React = require('react')
    const { Button, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const namespace = 'chatRewind'
    const copy = {
      en: {
        rewind: 'Rewind', message: 'Edit your last message', submit: 'Send again', cancel: 'Cancel',
        working: 'Sending…', updating: 'Submitted. Waiting for this chat to update.',
        stale: 'Your latest message changed. Cancel this edit and reopen Rewind.',
        unavailable: 'This message cannot be edited.', invalid: 'The host could not confirm this edit.',
        failure: 'Request failed (HTTP {status}).',
        'multipart-prompt': 'This message contains attachments or multiple parts.',
        'previous-turn-running': 'The preceding turn is still running.',
        'earlier-input-pending': 'An earlier message is still pending.',
        'shared-step': 'DSH processed several messages together in one model step.',
        canceled: 'The message was canceled.',
      },
      zh: {
        rewind: '回溯', message: '编辑最后一条消息', submit: '重新发送', cancel: '取消',
        working: '正在发送…', updating: '已提交，正在等待当前对话更新。',
        stale: '最后一条消息已更改。请取消编辑，重新打开回溯。',
        unavailable: '这条消息暂时无法编辑。', invalid: '宿主未能确认这次编辑。',
        failure: '请求失败（HTTP {status}）。',
        'multipart-prompt': '这条消息含有附件或多段内容。',
        'previous-turn-running': '上一轮仍在运行。',
        'earlier-input-pending': '前面还有消息待处理。',
        'shared-step': 'DSH 在同一个模型步骤中处理了多条消息。',
        canceled: '这条消息已取消。',
      },
    }

    const styles = `
      .chat-rewind-action { order: 1; margin-inline-start: auto; flex: none; display: inline-flex;
        align-items: center; justify-content: center; gap: 4px; padding: 3px 6px; min-height: 28px;
        border: 0; border-radius: var(--dsw-radius-sm); background: transparent;
        color: var(--dsw-alias-label-tertiary); font: inherit; font-size: var(--dsh-content-font-size-secondary, 13px);
        white-space: nowrap; cursor: pointer; }
      .chat-rewind-action:hover { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); }
      .chat-rewind-action[aria-disabled="true"] { opacity: .55; cursor: default; }
      .chat-rewind-action svg { width: calc(17px + var(--dsh-content-font-delta, 0px)); height: auto; }
      .chat-rewind-dock-action { display: flex; justify-content: flex-end; }
      .chat-rewind-editor { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; box-sizing: border-box;
        min-width: 0; padding: 12px; border: 1px solid var(--dsw-alias-border-l3);
        border-radius: 12px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
      .chat-rewind-editor label, .chat-rewind-status { font-size: var(--dsh-content-font-size-secondary, 13px); }
      .chat-rewind-editor textarea { box-sizing: border-box; width: 100%; min-height: 4em; max-height: 30vh;
        padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 6px;
        font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-2); resize: vertical; }
      .chat-rewind-editor-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .chat-rewind-editor p, .chat-rewind-status { margin: 0; }
    `

    // A directory-relative request also works on Desktop's authenticated app protocol.
    async function post(action, payload, t, signal) {
      const fetch = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
      const response = await fetch('api/rewind/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : t('failure', { status: response.status }))
      if (body === null || typeof body !== 'object') throw new Error(t('invalid'))
      return body
    }

    function requestId() {
      if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      bytes[6] = (bytes[6] & 0x0f) | 0x40
      bytes[8] = (bytes[8] & 0x3f) | 0x80
      const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
      return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
    }

    function Action({ open, point, t, buttonRef }) {
      const unavailable = Object.hasOwn(copy.en, point.reasonCode) ? t(point.reasonCode) : point.reason || t('unavailable')
      return h(Tooltip, { label: point.editable ? t('message') : unavailable, side: 'bottom' },
        h('button', {
          ref: buttonRef, className: 'chat-rewind-action', type: 'button', 'aria-disabled': point.editable ? undefined : true,
          onClick: point.editable ? event => open(point, event.currentTarget) : undefined,
        }, h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M9 4.5 3.5 10 9 15.5 M4 10h9.5a6.5 6.5 0 0 1 0 13', transform: 'translate(0 -1.5)' })),
        t('rewind')))
    }

    function AssistantAction({ bridge, messageId, t }) {
      const action = React.useSyncExternalStore(bridge.subscribe, () =>
        bridge.action?.assistantId === messageId ? bridge.action : null)
      return action && h(Action, { open: action.open, point: action.point, t })
    }

    function lastHuman(snapshot) {
      for (let index = snapshot.order.length - 1; index >= 0; index--) {
        const node = snapshot.nodes.get(snapshot.order[index])
        if (node?.kind === 'user' || node?.kind === 'steering') return node
      }
      return null
    }

    function assistantRow(snapshot, human) {
      const turn = human?.location.turn?.turn
      if (turn === undefined) return null
      const tail = snapshot.nodes.turnDataSource(turn, 'turn-tail').getSnapshot().at(-1)
      return tail?.closing?.finalNode.messageId ?? null
    }

    function samePoint(a, b) {
      return a != null && b != null && a.turnId === b.turnId && a.revision === b.revision
    }

    function validateLatest(body, t) {
      if (body.supported === false) return null
      const point = body.point
      if (body.supported !== true || (point !== null && (
        typeof point?.turnId !== 'string' || !point.turnId || typeof point.text !== 'string' ||
        !Number.isSafeInteger(point.revision) || point.revision < 0 || typeof point.editable !== 'boolean' ||
        typeof point.phase !== 'string' || (point.assistantMessageId != null && typeof point.assistantMessageId !== 'string')
      ))) throw new Error(t('invalid'))
      return point
    }

    function Editor({ sessionId, original, current, checking, loadError, onClose, onSubmitted, t }) {
      const [text, setText] = React.useState(original.text)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const sending = React.useRef(false)
      const retry = React.useRef(null)
      const textarea = React.useRef(null)
      const label = React.useId()
      React.useLayoutEffect(() => { textarea.current?.focus() }, [])
      const stale = !checking && !loadError && (!samePoint(original, current) || !current.editable)
      const permitted = !checking && !stale && !loadError && text.trim() !== ''
      async function submit(event) {
        event.preventDefault()
        if (!permitted || sending.current) return
        sending.current = true
        setBusy(true)
        setError('')
        try {
          if (retry.current?.text !== text) retry.current = { requestId: requestId(), text }
          const payload = { sessionId, turnId: original.turnId, revision: original.revision, ...retry.current }
          const result = await post('commit', payload, t)
          if (result.sessionId !== sessionId || result.requestId !== payload.requestId) throw new Error(t('invalid'))
          onSubmitted(original)
        } catch (err) {
          setError(err.message)
        } finally {
          sending.current = false
          setBusy(false)
        }
      }
      return h('form', { className: 'chat-rewind-editor', 'aria-labelledby': label, 'aria-busy': busy, onSubmit: submit,
        onKeyDown: event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape' && !sending.current) { event.preventDefault(); event.stopPropagation(); onClose() }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.requestSubmit() }
        } },
      h('label', { id: label, htmlFor: label + '-input' }, t('message')),
      h('textarea', { ref: textarea, id: label + '-input', value: text, readOnly: busy,
        onChange: event => { setText(event.target.value); setError('') } }),
      (error || loadError || stale) && h('p', { role: 'alert' }, error || loadError || t('stale')),
      h('div', { className: 'chat-rewind-editor-actions' },
        h(Button, { type: 'button', disabled: busy, onClick: onClose }, t('cancel')),
        h(Button, { type: 'submit', variant: 'primary', disabled: busy || !permitted }, t(busy ? 'working' : 'submit'))))
    }

    function Dock({ bridge, sessionId, useChat, useSession, useProjection, t }) {
      const human = useChat(lastHuman)
      const humanId = human?.data.messageId
      const tailId = useChat(snapshot => assistantRow(snapshot, human))
      const inbox = useProjection('inbox')
      const running = useSession(s => s.running)
      const openState = useSession(s => s.openState)
      const pending = useSession(s => s.pendingSubmissions.length)
      const [lookup, setLookup] = React.useState(null)
      const [editing, edit] = React.useState(null)
      const [submitted, setSubmitted] = React.useState(null)
      const opener = React.useRef(null)
      const dockButton = React.useRef(null)
      // These dependencies change on admissions, inbox edits and turn boundaries, not token deltas.
      const signal = React.useMemo(() => ({ sessionId, humanId, tailId, inbox, running, pending, openState }),
        [sessionId, humanId, tailId, inbox, running, pending, openState])
      React.useEffect(() => {
        if (openState !== 'open' || pending) return
        let current = true
        const abort = new AbortController()
        post('latest', { sessionId }, t, abort.signal).then(body => validateLatest(body, t))
          .then(point => { if (current) setLookup({ signal, point }) })
          .catch(err => { if (current) setLookup({ signal, point: null, error: err.message }) })
        return () => { current = false; abort.abort() }
      }, [signal, t])
      const point = lookup?.signal === signal ? lookup.point : null
      const queued = point && ['next-turn', 'next-step'].some(lane =>
        inbox?.[lane]?.some(message => message.id === point.turnId && message.source?.kind === 'user'))
      const matching = point && (queued || point.turnId === humanId) ? point : null
      const assistantId = matching && !queued && matching.assistantMessageId === tailId ? tailId : null
      const waiting = submitted && (!matching || samePoint(submitted, matching))
      React.useEffect(() => { if (submitted && matching && !samePoint(submitted, matching)) setSubmitted(null) }, [submitted, matching])
      const open = React.useCallback((target, button) => {
        opener.current = button
        edit(previous => previous ?? target)
      }, [])
      React.useLayoutEffect(() => {
        if (!assistantId || waiting) return
        const action = { assistantId, open, point: matching }
        bridge.set(action)
        return () => { if (bridge.action === action) bridge.set(null) }
      }, [assistantId, matching, open, waiting, bridge])
      if (editing) return h(Editor, { sessionId, original: editing, current: matching, checking: lookup?.signal !== signal,
        loadError: lookup?.signal === signal ? lookup.error : null, t,
        onClose: () => {
          edit(null)
          requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : dockButton.current)?.focus())
        },
        onSubmitted: target => { setSubmitted(target); edit(null) },
      })
      if (waiting) return h('p', { className: 'chat-rewind-status', role: 'status' }, t('updating'))
      if (matching && !assistantId) return h('div', { className: 'chat-rewind-dock-action' }, h(Action, { point: matching, open, t, buttonRef: dockButton }))
      return null
    }

    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, copy))
        ctx.effect(() => {
          const sheet = document.createElement('style')
          sheet.textContent = styles
          document.head.append(sheet)
          return () => sheet.remove()
        })
        // One lookup in the active composer feeds its native footer regardless of transcript length.
        const bridges = new WeakMap()
        function inject(sessionId) {
          const binding = ctx.sessions.binding(sessionId)
          let bridge = bridges.get(binding)
          if (!bridge) {
            const listeners = new Set()
            bridge = { action: null,
              subscribe: notify => { listeners.add(notify); return () => listeners.delete(notify) },
              set(action) { this.action = action; for (const notify of listeners) notify() },
            }
            bridges.set(binding, bridge)
          }
          return { sessionId, bridge }
        }
        for (const [name, component] of [
          ['conversation.chat.assistant-actions', AssistantAction],
          ['conversation.input.dock', props => h(Dock, { ...props, key: props.sessionId })],
        ]) {
          ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'chat-rewind', order: 90, locale: namespace, inject }, component))
        }
      },
    }
  },
})
