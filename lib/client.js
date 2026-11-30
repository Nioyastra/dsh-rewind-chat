// The host supplies React and session-scoped slots to the web and desktop clients.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-chat-rewind',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { Button, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const namespace = 'chatRewind'
    const copy = {
      en: {
        rewind: 'Rewind', message: 'Edit your last message', submit: 'Send again', cancel: 'Cancel',
        working: 'Sending…', refreshFailed: 'Your edit was saved, but this chat could not refresh.', retryRefresh: 'Retry refresh',
        stale: 'Your latest message changed. Cancel this edit and reopen Rewind.',
        unavailable: 'This message cannot be edited.', invalid: 'The host could not confirm this edit.',
        failure: 'Request failed (HTTP {status}).',
        'multipart-prompt': 'This message contains attachments or multiple parts.',
        'previous-turn-running': 'The preceding turn is still running.',
        'earlier-input-pending': 'An earlier message is still pending.',
        'shared-step': 'DSH processed several messages together in one model step.',
        canceled: 'The message was canceled.',
        'stock-child-history': 'DSH cannot determine which work to keep for every agent in this chat.',
        'stock-archived': 'Restore the archived chat to enable Rewind.',
        'stock-independent-change': 'Rewinding would also remove a separate setting or plugin record.',
        'stock-input-pending': 'Wait for queued messages to finish.',
        'stock-activity': 'Wait for this chat to finish its current work.',
        'stock-foreign-agent': 'Reopen DSH to enable Rewind in a chat that was active when the plugin was installed.',
        'stock-other-writer': 'Another DSH process is writing to this chat. Retry after it finishes.',
        'session-changing': 'The chat is being changed. Retry when it is ready.',
        'history-unsupported': 'This chat has an unrecognized history format.',
        'in-place-rewind': 'This chat was already rewritten by another rewind implementation.',
        'missing-admission': 'The original submission boundary is missing.',
        'storage-unsupported': 'The native storage format of this chat does not support this edit.',
        'runtime-unsupported': 'The running DSH version cannot resume this correction.',
        'child-session': 'Open the parent chat to edit its latest message.',
        'session-changed': 'The chat changed before editing finished. Reopen Rewind.',
        'stale-submission': 'The latest submission changed. Reopen Rewind.',
        'stale-revision': 'The queued input changed. Reopen Rewind.',
        'request-id-conflict': 'This request was already used for a different edit. Reopen Rewind.',
        'invalid-cut': 'DSH could not verify the history to retain.',
      },
      zh: {
        rewind: '回溯', message: '编辑最后一条消息', submit: '重新发送', cancel: '取消',
        working: '正在发送…', refreshFailed: '修改已保存，对话刷新失败。', retryRefresh: '重试刷新',
        stale: '最后一条消息已更改。请取消编辑，重新打开回溯。',
        unavailable: '这条消息暂时无法编辑。', invalid: '宿主未能确认这次编辑。',
        failure: '请求失败（HTTP {status}）。',
        'multipart-prompt': '这条消息含有附件或多段内容。',
        'previous-turn-running': '上一轮仍在运行。',
        'earlier-input-pending': '前面还有消息待处理。',
        'shared-step': 'DSH 在同一个模型步骤中处理了多条消息。',
        canceled: '这条消息已取消。',
        'stock-child-history': 'DSH 无法确认这次回溯应为每个助手保留哪些记录。',
        'stock-archived': '恢复这条已归档的对话后即可回溯。',
        'stock-independent-change': '回溯这一轮也会移除独立的设置变更或插件记录。',
        'stock-input-pending': '请等待队列中的消息处理完毕。',
        'stock-activity': '请等待当前对话的任务结束。',
        'stock-foreign-agent': '这条对话在安装插件前已打开；重新启动 DSH 后即可检查回溯。',
        'stock-other-writer': '另一个 DSH 进程正在写入这条对话。请在它完成后重试。',
        'session-changing': '对话正在更新，请稍后重试。',
        'history-unsupported': '无法识别这条对话的历史格式。',
        'in-place-rewind': '这条对话的历史已被其他回溯工具改写。',
        'missing-admission': '缺少原消息的提交记录。',
        'storage-unsupported': '这条对话的原生存储格式暂不支持回溯。',
        'runtime-unsupported': '当前版本的 DSH 无法继续这次修订。',
        'child-session': '请回到主对话编辑最近一次提问。',
        'session-changed': '保存修改前对话已发生变化。请重新打开回溯。',
        'stale-submission': '最近一次提交已发生变化，请重新打开回溯。',
        'stale-revision': '排队的提问已被修改，请重新打开回溯。',
        'request-id-conflict': '本次请求已用于另一份修改，请重新打开回溯。',
        'invalid-cut': 'DSH 无法核实应当保留的历史。',
      },
    }

    const styles = `
      .chat-rewind-action { order: 1; margin-inline-start: auto; flex: none; }
      .chat-rewind-dock { display: flex; flex-direction: column; align-items: center;
        padding-inline: var(--dsh-composer-side-clearance); }
      .chat-rewind-editor, .chat-rewind-refresh { box-sizing: border-box; min-width: 0; width: 100%;
        max-width: var(--dsh-composer-card-max-width); }
      .chat-rewind-editor { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 12px;
        border-radius: var(--dsw-radius-panel); background: var(--dsw-specific-input-major);
        --dsw-elevation-stroke-color: var(--dsw-alias-border-l2); box-shadow: var(--dsw-elevation-soft);
        font-size: var(--dsh-content-font-size, 14px); color: var(--dsw-alias-label-primary); }
      .chat-rewind-editor label { font-size: var(--dsh-content-font-size-secondary, 13px); color: var(--dsw-alias-label-secondary); }
      .chat-rewind-editor textarea { box-sizing: border-box; width: 100%; min-height: 4em; max-height: 30vh;
        padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 6px;
        font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-2); resize: vertical; }
      .chat-rewind-editor-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .chat-rewind-error { margin: 0; overflow-wrap: anywhere; font-size: var(--dsh-content-font-size-secondary, 13px);
        line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); color: var(--dsw-alias-state-error-primary); }
      .chat-rewind-refresh { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px;
        border-radius: var(--dsw-radius-md); background: var(--dsw-specific-input-major); }
    `

    // A directory-relative request also works on Desktop's authenticated app protocol.
    async function post(action, payload, t, signal) {
      const fetch = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
      const response = await fetch('api/rewind/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        if (typeof body?.code === 'string' && Object.hasOwn(copy.en, body.code)) throw new Error(t(body.code))
        throw new Error(typeof body?.error === 'string' ? body.error : t('failure', { status: response.status }))
      }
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

    function Action({ open, point, t, buttonRef, copyClass }) {
      const unavailable = Object.hasOwn(copy.en, point.reasonCode) ? t(point.reasonCode) : point.reason || t('unavailable')
      return h(Tooltip, { label: point.editable ? t('message') : unavailable, side: 'bottom', openOnClick: !point.editable },
        h('button', {
          ref: buttonRef, className: copyClass + ' chat-rewind-action', type: 'button', 'aria-label': t('rewind'),
          'aria-disabled': point.editable ? undefined : true, 'data-unavailable': point.editable ? undefined : true,
          'aria-description': point.editable ? undefined : unavailable, onClick: point.editable ? open : undefined,
        }, h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'm8.5 4-5 5 5 5 M4 9h9a6 6 0 0 1 0 12' }))))
    }

    function lastHuman(snapshot) {
      for (let index = snapshot.order.length - 1; index >= 0; index--) {
        const node = snapshot.nodes.get(snapshot.order[index])
        if (node?.kind === 'user' || node?.kind === 'steering') return node
      }
      return null
    }

    // rc.5 exposes a slot on assistant actions only. Scope the portal to this
    // conversation occurrence and the durable *user* node, including after virtualization.
    function useUserCopyButton(marker, sessionId, nodeKey) {
      const [button, setButton] = React.useState(null)
      React.useLayoutEffect(() => {
        const region = marker.current?.closest('[data-conversation-session]')
        if (!nodeKey || region?.dataset.conversationSession !== sessionId) { setButton(null); return }
        // In MessageIconActions the first direct button is Copy. Reuse its host
        // class so hover, disabled state and icon size follow the user's theme.
        const selector = '[data-chat-node-key="' + CSS.escape(nodeKey) +
          '"]:is([data-chat-flow-kind="user"],[data-chat-flow-kind="steering"]) [data-clock="start"] > button:first-of-type:not(.chat-rewind-action)'
        let current
        const find = () => {
          if (current && region.contains(current) && current.matches(selector)) return
          const candidate = region.querySelector(selector)
          current = candidate?.closest('[data-conversation-session]') === region ? candidate : null
          setButton(current)
        }
        find()
        const observer = new MutationObserver(find)
        observer.observe(region, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-chat-node-key'] })
        return () => observer.disconnect()
      }, [marker, sessionId, nodeKey])
      return button
    }

    // Native control projections and the transcript maintain separate sequence
    // watermarks. The shortened journal may reuse both; reset them together.
    async function synchronize(history, controller, revision) {
      if (revision === undefined) return
      if (revision !== null && typeof revision !== 'string') throw new Error('Invalid rewind revision')
      if (history.refresh) await history.refresh
      if (history.revision === undefined || history.revision === revision) {
        history.revision = revision
        return
      }
      history.refresh = (async () => {
        controller.projections.clear()
        await controller.resync()
        if (controller.getSnapshot().openState !== 'open') throw new Error('The conversation could not be refreshed.')
        history.revision = revision
      })()
      try { await history.refresh } finally { history.refresh = undefined }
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
          onSubmitted(original, result.refreshHistory === true)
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
      !busy && (error || loadError || stale) && h('p', { className: 'chat-rewind-error', role: 'alert' }, error || loadError || t('stale')),
      h('div', { className: 'chat-rewind-editor-actions' },
        h(Button, { type: 'button', disabled: busy, onClick: onClose }, t('cancel')),
        h(Button, { type: 'submit', variant: 'primary', disabled: busy || !permitted }, t(busy ? 'working' : 'submit'))))
    }

    function Dock({ history, controller, sessionId, useChat, useSession, useProjection, t }) {
      const human = useChat(lastHuman)
      const humanId = human?.data.messageId
      const inbox = useProjection('inbox')
      const running = useSession(s => s.running)
      const openState = useSession(s => s.openState)
      const pending = useSession(s => s.pendingSubmissions.length)
      const [counter, recheck] = React.useReducer(n => n + 1, 0)
      const [lookup, setLookup] = React.useState(null)
      const [editing, edit] = React.useState(null)
      const [submitted, setSubmitted] = React.useState(null)
      const marker = React.useRef(null)
      const button = React.useRef(null)
      const channel = React.useRef(null)
      React.useEffect(() => {
        const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('dsh-chat-rewind.v1') : null
        if (bus) bus.onmessage = event => { if (event.data === sessionId) recheck() }
        channel.current = bus
        const onVisible = () => { if (document.visibilityState === 'visible') recheck() }
        const refreshHere = event => { if (event.detail === sessionId) recheck() }
        window.addEventListener('dsh-chat-rewind:committed', refreshHere)
        window.addEventListener('focus', onVisible)
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          bus?.close()
          channel.current = null
          window.removeEventListener('dsh-chat-rewind:committed', refreshHere)
          window.removeEventListener('focus', onVisible)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [sessionId])
      // Recheck on admission/turn boundaries, focus, or another window's
      // commit. Do not re-read storage for each token rendered in the answer.
      const signal = React.useMemo(() => ({ sessionId, humanId, inbox, running, pending, openState, counter }),
        [sessionId, humanId, inbox, running, pending, openState, counter])
      React.useEffect(() => {
        if (openState !== 'open' || pending) return
        const abort = new AbortController()
        async function read() {
          try {
            const body = await post('latest', { sessionId }, t, abort.signal)
            const point = validateLatest(body, t)
            if (abort.signal.aborted) return
            if (body.supported) await synchronize(history, controller, body.historyRevision)
            if (!abort.signal.aborted) setLookup({ signal, point })
          } catch (error) {
            if (!abort.signal.aborted) setLookup({ signal, point: null, error: error.message })
          }
        }
        void read()
        return () => abort.abort()
      }, [history, controller, signal, t])
      const point = lookup?.signal === signal ? lookup.point : null
      const matching = point && point.turnId === humanId ? point : null
      const nativeCopy = useUserCopyButton(marker, sessionId, matching ? human.key : null)
      const waiting = submitted && (!matching || samePoint(submitted, matching))
      const refreshFailed = waiting && (openState === 'error' || (lookup?.signal === signal && lookup.error))
      function retryRefresh() {
        if (openState === 'error') void controller.open().then(recheck, recheck)
        else recheck()
      }
      React.useEffect(() => { if (submitted && matching && !samePoint(submitted, matching)) setSubmitted(null) }, [submitted, matching])
      return h(React.Fragment, null,
        h('span', { hidden: true, ref: marker }),
        matching && nativeCopy?.parentElement && !waiting && createPortal(h(Action, { point: matching, t, buttonRef: button,
          copyClass: nativeCopy.className, open: () => edit(previous => previous ?? matching) }), nativeCopy.parentElement),
        editing && h('div', { className: 'chat-rewind-dock' }, h(Editor, { sessionId, original: editing, current: matching, checking: lookup?.signal !== signal,
          loadError: lookup?.signal === signal ? lookup.error : null, t,
          onClose: () => {
            edit(null)
            requestAnimationFrame(() => button.current?.focus())
          },
          onSubmitted: (target, refreshHistory) => {
            setSubmitted(target)
            edit(null)
            if (refreshHistory) {
              window.dispatchEvent(new CustomEvent('dsh-chat-rewind:committed', { detail: sessionId }))
              channel.current?.postMessage(sessionId)
            }
          },
        })),
        refreshFailed && !editing && h('div', { className: 'chat-rewind-dock' },
          h('div', { className: 'chat-rewind-refresh' }, h('p', { className: 'chat-rewind-error', role: 'alert' }, t('refreshFailed')),
            h(Button, { type: 'button', onClick: retryRefresh }, t('retryRefresh')))))
    }

    // rc.5 keeps a separate follow cursor for every retained child pane, even
    // when the parent is open in a different client. A root reattachment is a
    // native notification shared across clients. Only reload an existing view
    // when that root actually has a new durable rewind receipt.
    function observeChildViews(ctx) {
      const seen = new WeakMap()
      const pending = new Map()
      const abort = new AbortController()
      function owner(id) {
        const visited = new Set([id])
        let parent = ctx.sessions.subagentAddress(id)?.parentSessionId
        while (parent && !visited.has(parent)) {
          visited.add(parent)
          const next = ctx.sessions.subagentAddress(parent)?.parentSessionId
          if (!next) return parent
          parent = next
        }
      }
      async function refresh(rootId, state) {
        do {
          state.again = false
          const { revision } = await post('revision', { sessionId: rootId }, key => key, abort.signal)
          if (typeof revision !== 'string' || abort.signal.aborted) continue
          for (const id of ctx.sessions.scopes.keys()) {
            if (owner(id) !== rootId) continue
            const face = ctx.sessions.binding(id)?.session
            if (!face || seen.get(face) === revision) continue
            // resync alone leaves the old window visible if a retired child
            // now returns not-found. Clear transient and durable rows together.
            face.installWindow([], false)
            face.projections.clear()
            await face.resync()
            if (face.getSnapshot().openState === 'open') seen.set(face, revision)
          }
        } while (state.again && !abort.signal.aborted)
      }
      function check(rootId) {
        if (typeof rootId !== 'string' || !rootId || abort.signal.aborted) return
        if (!Array.from(ctx.sessions.scopes.keys()).some(id => owner(id) === rootId)) return
        const inFlight = pending.get(rootId)
        if (inFlight) { inFlight.again = true; return }
        const state = { again: false }
        pending.set(rootId, state)
        void refresh(rootId, state).catch(() => {}).finally(() => pending.delete(rootId))
      }
      const onFocus = () => {
        if (document.visibilityState !== 'visible') return
        const roots = new Set(Array.from(ctx.sessions.scopes.keys(), owner))
        for (const root of roots) if (root) check(root)
      }
      const onCommit = event => check(event.detail)
      const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('dsh-chat-rewind.v1') : null
      if (channel) channel.onmessage = event => check(event.data)
      ctx.remote.$on('api-session/added', summary => check(summary.sessionId))
      window.addEventListener('dsh-chat-rewind:committed', onCommit)
      window.addEventListener('focus', onFocus)
      document.addEventListener('visibilitychange', onFocus)
      return () => {
        abort.abort()
        channel?.close()
        window.removeEventListener('dsh-chat-rewind:committed', onCommit)
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onFocus)
      }
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'remote'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, copy))
        ctx.effect(() => observeChildViews(ctx))
        ctx.effect(() => {
          const sheet = document.createElement('style')
          sheet.textContent = styles
          document.head.append(sheet)
          return () => sheet.remove()
        })
        const histories = new WeakMap()
        function inject(sessionId) {
          const controller = ctx.sessions.binding(sessionId).session
          if (!histories.has(controller)) histories.set(controller, {})
          return { sessionId, controller, history: histories.get(controller) }
        }
        const name = 'conversation.input.dock'
        ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'chat-rewind', order: 90, locale: namespace, inject },
          props => h(Dock, { ...props, key: props.sessionId })))
      },
    }
  },
})
