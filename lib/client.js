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
        preparing: 'Checking the conversation and its subagents…', stopping: 'Stopping this task and checking its subagents…',
        queued: 'Will send once this task is ready.', resumePending: 'Checking whether to restart the original message…',
        cancelStopped: 'Discard edits and restart the original message', close: 'Close',
        'stop-timeout': 'The interrupted task is still stopping. Check again before sending.',
        'stop-incomplete': 'The task was interrupted, but the edit could not be prepared. Check again.',
        restartFailed: 'Could not confirm the restart of the original message.', confirmSend: 'Retry the same submission', retryPreview: 'Check again',
        'impact-changed': 'The affected subagents changed. Check the impact again before sending.',
        draftOnly: 'Edit a draft while DSH checks which work belongs to this message. Resending requires a verified boundary.',
        blockedChild: 'Affected subagent: {name}.',
        impact: 'Subagent history', keep: 'Keep existing history', rewindChild: 'Withdraw this task’s history',
        remove: 'Remove the conversation created for this task',
        stale: 'Your latest message changed. Cancel this edit and reopen Rewind.',
        unavailable: 'This message cannot be edited.', invalid: 'The host could not confirm this edit.',
        failure: 'Request failed (HTTP {status}).',
        'multipart-prompt': 'This message contains attachments or multiple parts.',
        'previous-turn-running': 'The preceding turn is still running.',
        'earlier-input-pending': 'An earlier message is still pending.',
        'overlapping-job': 'An earlier background job was still running when DSH read this follow-up.',
        'shared-step': 'DSH read these messages in the same step and cannot rewind just the last one.',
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
        'windows-volume': 'Rewind requires a local NTFS drive for DSH chat storage.',
        'windows-transaction': 'Windows could not update the related chats together. Check that the chat files are available and the drive supports NTFS transactions.',
        'windows-replace': 'Windows could not replace the chat file. Close any other program using it and try again.',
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
        preparing: '正在核对主聊天与子助手记录…', stopping: '正在停止本轮任务并核对子助手…',
        queued: '已收到重新发送请求，核对完成后发送。', resumePending: '正在确认是否需要重新发送原文…',
        cancelStopped: '放弃修改，按原文重跑', close: '关闭',
        'stop-timeout': '本轮任务仍在停止，请稍后重新核对再发送。',
        'stop-incomplete': '已中断任务，暂时无法确认回溯范围，请重新核对。',
        restartFailed: '尚未确认原文是否已重新发送。', confirmSend: '重试本次发送', retryPreview: '重新核对',
        'impact-changed': '受影响的子助手已变化，请重新核对后发送。',
        draftOnly: '可以先修改草稿。等 DSH 确认哪些工作属于本轮后，即可重新发送。',
        blockedChild: '涉及的子助手为「{name}」。',
        impact: '子助手记录', keep: '保留已有记录', rewindChild: '撤回本轮记录', remove: '移除本轮新建的对话',
        stale: '最后一条消息已更改。请取消编辑，重新打开回溯。',
        unavailable: '这条消息暂时无法编辑。', invalid: '宿主未能确认这次编辑。',
        failure: '请求失败（HTTP {status}）。',
        'multipart-prompt': '这条消息含有附件或多段内容。',
        'previous-turn-running': '上一轮仍在运行。',
        'earlier-input-pending': '前面还有消息待处理。',
        'overlapping-job': 'DSH 读取追问时，先前的后台任务仍在运行，无法单独撤回这条追问。',
        'shared-step': 'DSH 在同一步读取了多条消息，无法只回溯最后一条。',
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
        'windows-volume': '请将 DSH 聊天记录存放在本地 NTFS 磁盘上后再回溯。',
        'windows-transaction': 'Windows 无法一起更新相关聊天。请确认聊天文件可用，且存储盘支持 NTFS 事务。',
        'windows-replace': 'Windows 无法替换聊天文件。请关闭占用文件的其他程序后重试。',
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
      .chat-rewind-editor [role="status"], .chat-rewind-impact { margin: 0; overflow-wrap: anywhere;
        font-size: var(--dsh-content-font-size-secondary, 13px); color: var(--dsw-alias-label-secondary); }
      .chat-rewind-impact ul { margin: 4px 0 0; padding-inline-start: 20px; max-height: 20vh; overflow-y: auto; }
      .chat-rewind-refresh { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px;
        border-radius: var(--dsw-radius-md); background: var(--dsw-specific-input-major); }
    `

    function blockedChildText(child, t) {
      if (typeof child?.id !== 'string' || !child.id) return ''
      const name = typeof child.name === 'string' && child.name.trim() ? child.name : child.id
      return ' ' + t('blockedChild', { name })
    }

    function draftOnly(point) {
      return point.canDraft === true && point.canInterrupt === false && !point.editable
    }

    // A directory-relative request also works on Desktop's authenticated app protocol.
    async function post(action, payload, t, signal) {
      const fetch = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
      const response = await fetch('api/rewind/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        const message = Object.hasOwn(copy.en, body?.code) ? t(body.code) : body?.error
        const detail = (typeof message === 'string' ? message : t('failure', { status: response.status })) +
          blockedChildText(body?.blockedChild, t)
        throw Object.assign(new Error(detail),
          { code: body?.code, interrupted: body?.interrupted, status: response.status })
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
      const draft = draftOnly(point)
      const enabled = point.editable || point.canInterrupt === true || draft
      const label = draft ? t('draftOnly') + blockedChildText(point.blockedChild, t) : enabled ? t('message') : unavailable
      return h(Tooltip, { label, side: 'bottom', openOnClick: !enabled },
        h('button', {
          ref: buttonRef, className: copyClass + ' chat-rewind-action', type: 'button', 'aria-label': t('rewind'),
          'aria-disabled': enabled ? undefined : true, 'data-unavailable': enabled ? undefined : true,
          'aria-description': draft ? label : enabled ? undefined : unavailable, onClick: enabled ? open : undefined,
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
      const failedStream = controller.getSnapshot().openState === 'error'
      if ((!failedStream || revision === null) && (history.revision === undefined || history.revision === revision)) {
        history.revision = revision
        return
      }
      // A native reconnect can try the previous, longer journal after the new
      // receipt arrives. Even an already-observed revision then needs a fresh
      // event stream. Cap retries for each receipt across error/loading renders.
      if (history.repair?.revision !== revision) history.repair = { revision, attempts: 0 }
      const repair = history.repair
      history.refresh = (async () => {
        while (repair.attempts < 2) {
          repair.attempts++
          controller.projections.clear()
          if (controller.getSnapshot().openState === 'cold') await controller.open()
          else await controller.resync()
          if (controller.getSnapshot().openState === 'open') {
            history.revision = revision
            return
          }
        }
        throw new Error('The conversation could not be refreshed.')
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
        typeof point.phase !== 'string' || (point.canInterrupt !== undefined && typeof point.canInterrupt !== 'boolean') ||
        (point.canDraft !== undefined && typeof point.canDraft !== 'boolean') ||
        (point.assistantMessageId != null && typeof point.assistantMessageId !== 'string')
      ))) throw new Error(t('invalid'))
      return point
    }

    // A draft and its pending intent belong to one session, including while its
    // Dock is unmounted. Only the owner of this edit issues its requests.
    function createEditFlow(sessionId, onCommit, retain, release) {
      const listeners = new Set()
      let state = null
      let t
      function update(next) {
        state = next
        for (const notify of listeners) notify()
        if (!state || state.phase === 'done') release()
      }
      function requestTarget() {
        return { sessionId, turnId: state.point.turnId, revision: state.point.revision, requestId: state.requestId }
      }
      function fail(error, preparing) {
        const canceled = state.intent === 'cancel'
        const uncertain = !Number.isInteger(error.status) || error.status >= 500
        const phase = preparing ? 'preview-error' : uncertain ? 'unconfirmed' : 'send-error'
        update({ ...state, visible: true, phase, intent: null,
          interrupted: state.interrupted || error.interrupted === true, newPreviewId: preparing && !uncertain,
          error: (canceled ? t('restartFailed') + ' ' : '') + error.message })
      }
      async function finish(retry = false) {
        if (state?.phase !== 'ready' || !state.intent) return
        const canceled = state.intent === 'cancel'
        if (!retry && canceled && !state.interrupted) { update(null); return }
        const text = canceled ? state.point.text : state.text
        const payload = retry ? state.attempt : { ...requestTarget(), text }
        if (state.preview) payload.impactRevision = state.preview.impactRevision
        update({ ...state, phase: 'sending', attempt: payload, attemptIntent: state.intent })
        let refresh
        try {
          const result = await post('commit', payload, t)
          if (result.sessionId !== sessionId || result.requestId !== payload.requestId) throw new Error(t('invalid'))
          refresh = result.refreshHistory === true
          update({ ...state, visible: false, phase: 'done', intent: null })
        } catch (error) {
          fail(error, error.code === 'impact-changed')
          return
        }
        if (refresh) onCommit(sessionId)
      }
      async function prepare() {
        try {
          const preview = await post('begin', requestTarget(), t)
          if (typeof preview.interrupted !== 'boolean' || typeof preview.impactRevision !== 'string' ||
              !preview.impactRevision || !Array.isArray(preview.impact) || preview.impact.some(row =>
                typeof row?.id !== 'string' || typeof row.name !== 'string' ||
                !['keep', 'rewind', 'remove'].includes(row.action))) throw new Error(t('invalid'))
          update({ ...state, phase: 'ready', preview, interrupted: state.interrupted || preview.interrupted })
        } catch (error) { fail(error, true); return }
        await finish()
      }
      return {
        subscribe(notify) {
          listeners.add(notify)
          return () => listeners.delete(notify)
        },
        snapshot: () => state,
        open(point, translate) {
          if (state && state.phase !== 'done') return
          retain()
          t = translate
          const native = typeof point.canInterrupt === 'boolean'
          update({ point, text: point.text, requestId: requestId(), visible: true, interrupted: false,
            phase: native ? 'preparing' : 'ready', intent: null, error: '', preview: null })
          if (native) void prepare()
        },
        edit(text) {
          if (state?.visible && !state.intent && state.phase !== 'unconfirmed') update({ ...state, text })
        },
        send() {
          if (!state?.visible || state.intent || state.phase === 'preview-error' ||
              (state.phase === 'preparing' && draftOnly(state.point))) return
          if (state.phase === 'unconfirmed') {
            update({ ...state, phase: 'ready', intent: state.attemptIntent, error: '' })
            void finish(true)
            return
          }
          if (!state.text.trim()) return
          if (state.phase === 'send-error' && !state.preview && state.text !== state.attempt.text) {
            update({ ...state, requestId: requestId() })
          }
          update({ ...state, intent: 'send', phase: state.phase === 'send-error' ? 'ready' : state.phase, error: '' })
          void finish()
        },
        cancel() {
          if (!state?.visible || state.intent) return
          if (state.phase === 'unconfirmed' || state.phase === 'preview-error') {
            // A rejected or unacknowledged preparation has no verified cut.
            // Closing must not guess or submit anything against it.
            update(null)
            return
          }
          update({ ...state, visible: false, intent: 'cancel', phase: state.phase === 'send-error' ? 'ready' : state.phase })
          void finish()
        },
        retryPreview() {
          if (state?.phase !== 'preview-error' || state.intent) return
          // A failed transport can have delivered begin; recover that receipt
          // with its original id. A previously confirmed plan needs a new one.
          update({ ...state, phase: 'preparing', requestId: state.newPreviewId ? requestId() : state.requestId,
            preview: null, error: '' })
          void prepare()
        },
        clearDone() { if (state?.phase === 'done') update(null) },
      }
    }

    function Editor({ flow, editing, current, checking, loadError, onClose, t }) {
      const textarea = React.useRef(null)
      const label = React.useId()
      React.useLayoutEffect(() => { textarea.current?.focus() }, [])
      const { point, text, phase, error, intent, preview } = editing
      const native = typeof point.canInterrupt === 'boolean'
      // The native begin/commit pair checks the target under host leases. A
      // transient "busy" latest during interruption cannot invalidate the draft.
      const stale = native ? current && !samePoint(point, current) :
        !checking && !loadError && (!samePoint(point, current) || !current.editable)
      const busy = !!intent
      const canSubmit = text.trim() !== '' && !stale && (native || (!checking && !loadError))
      const allowed = !busy && phase !== 'preview-error' && !(phase === 'preparing' && draftOnly(point)) &&
        (phase === 'unconfirmed' || canSubmit)
      const status = phase === 'sending' ? 'working' : intent === 'send' ? 'queued' :
        phase === 'preparing' ? (point.canInterrupt ? 'stopping' : 'preparing') : null
      const cancelLabel = phase === 'unconfirmed' || phase === 'preview-error' ? 'close' :
        editing.interrupted || (phase === 'preparing' && point.canInterrupt) ? 'cancelStopped' : 'cancel'
      const complaint = error || (!native && loadError) || (stale && t('stale'))
      return h('form', { className: 'chat-rewind-editor', 'aria-labelledby': label, onSubmit: event => {
        event.preventDefault()
        if (allowed) flow.send()
      }, onKeyDown: event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.requestSubmit() }
      } },
      h('label', { id: label, htmlFor: label + '-input' }, t('message')),
      h('textarea', { ref: textarea, id: label + '-input', value: text, readOnly: busy || phase === 'unconfirmed',
        onChange: event => flow.edit(event.target.value) }),
      status && h('p', { role: 'status' }, t(status)),
      preview?.impact.length > 0 && h('div', { className: 'chat-rewind-impact' },
        h('span', null, t('impact')), h('ul', null, preview.impact.map(row => h('li', { key: row.id },
          row.name || row.id, ' · ', t(row.action === 'rewind' ? 'rewindChild' : row.action))))),
      !busy && complaint && h('p', { className: 'chat-rewind-error', role: 'alert' }, complaint),
      h('div', { className: 'chat-rewind-editor-actions' },
        h(Button, { type: 'button', disabled: busy, onClick: onClose }, t(cancelLabel)),
        phase === 'preview-error' && h(Button, { type: 'button', onClick: flow.retryPreview }, t('retryPreview')),
        h(Button, { type: 'submit', variant: 'primary', disabled: !allowed }, t(phase === 'sending' ? 'working' : native && phase === 'unconfirmed' ? 'confirmSend' : 'submit'))))
    }

    function Dock({ history, controller, sessionId, flow, useChat, useSession, useProjection, t }) {
      const human = useChat(lastHuman)
      const humanId = human?.data.messageId
      const inbox = useProjection('inbox')
      const running = useSession(s => s.running)
      const openState = useSession(s => s.openState)
      const pending = useSession(s => s.pendingSubmissions.length)
      const [counter, recheck] = React.useReducer(n => n + 1, 0)
      const [lookup, setLookup] = React.useState(null)
      const editing = React.useSyncExternalStore(flow.subscribe, flow.snapshot)
      const submitted = editing?.phase === 'done' ? editing.point : null
      const marker = React.useRef(null)
      const button = React.useRef(null)
      React.useEffect(() => {
        const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('dsh-chat-rewind.v1') : null
        if (bus) bus.onmessage = event => { if (event.data === sessionId) recheck() }
        const onVisible = () => { if (document.visibilityState === 'visible') recheck() }
        const refreshHere = event => { if (event.detail === sessionId) recheck() }
        window.addEventListener('dsh-chat-rewind:committed', refreshHere)
        window.addEventListener('focus', onVisible)
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          bus?.close()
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
        if (openState !== 'error' && (openState !== 'open' || pending)) return
        const abort = new AbortController()
        async function read() {
          try {
            if (openState === 'error') {
              // An old stream can fail before the commit acknowledgement.
              // The durable receipt route works without an open transcript.
              const { revision } = await post('revision', { sessionId }, t, abort.signal)
              if (!abort.signal.aborted && revision) await synchronize(history, controller, revision)
              return
            }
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
      const refreshFailed = waiting && lookup?.signal === signal && lookup.error
      function retryRefresh() {
        history.repair = undefined
        recheck()
      }
      React.useEffect(() => { if (submitted && matching && !samePoint(submitted, matching)) flow.clearDone() }, [submitted, matching, flow])
      return h(React.Fragment, null,
        h('span', { hidden: true, ref: marker }),
        matching && nativeCopy?.parentElement && !waiting && (!editing || editing.visible || submitted) && createPortal(h(Action, {
          point: matching, t, buttonRef: button, copyClass: nativeCopy.className, open: () => flow.open(matching, t),
        }), nativeCopy.parentElement),
        editing?.visible && h('div', { className: 'chat-rewind-dock' }, h(Editor, {
          flow, editing, current: matching, checking: lookup?.signal !== signal,
          loadError: lookup?.signal === signal ? lookup.error : null, t,
          onClose: () => { flow.cancel(); requestAnimationFrame(() => button.current?.focus()) },
        })),
        editing?.intent === 'cancel' && h('div', { className: 'chat-rewind-dock', role: 'status' },
          t(editing.phase === 'sending' ? 'working' : 'resumePending')),
        refreshFailed && !editing?.visible && h('div', { className: 'chat-rewind-dock' },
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
        const active = new Map()
        function notifyCommit(id) {
          window.dispatchEvent(new CustomEvent('dsh-chat-rewind:committed', { detail: id }))
          if (typeof BroadcastChannel === 'function') {
            const bus = new BroadcastChannel('dsh-chat-rewind.v1')
            bus.postMessage(id)
            bus.close()
          }
        }
        function inject(sessionId) {
          const controller = ctx.sessions.binding(sessionId).session
          if (!histories.has(controller)) histories.set(controller, {})
          const history = histories.get(controller)
          // A remounted host controller inherits any in-progress operation.
          // Inactive flows follow their controller's WeakMap lifetime.
          let flow = active.get(sessionId) ?? history.flow
          if (!flow) {
            flow = createEditFlow(sessionId, notifyCommit, () => active.set(sessionId, flow), () => {
              if (active.get(sessionId) === flow) active.delete(sessionId)
            })
          }
          history.flow = flow
          return { sessionId, controller, history, flow }
        }
        const name = 'conversation.input.dock'
        ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'chat-rewind', order: 90, locale: namespace, inject },
          props => h(Dock, { ...props, key: props.sessionId })))
      },
    }
  },
})
