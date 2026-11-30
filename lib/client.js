// DSH supplies the module loader, React and the themed controls to browser plugins.
window.__ModuleLoader__.load({
  id: 'dsh-plugin-chat-rewind',
  factory(require) {
    const React = require('react')
    const { Button, IconBranchOutlineRegular, Modal, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const namespace = 'chatRewind'
    const copy = {
      en: {
        title: 'Rewind conversation', turnAction: 'Rewind before this turn', close: 'Close',
        description: 'Open a new branch with the history before the selected message.',
        message: 'Your message', turn: 'Turn {turn}', emptyText: '(No text)',
        rewind: 'Rewind only', edit: 'Edit',
        archive: 'Archive the original chat (recoverable)',
        archived: 'Original chat archived. Restore it in the sidebar under “All conversations (show archived)”.',
        archiveActive: 'The original chat still has work in progress. It remains in the sidebar.',
        archiveWorktree: 'The original chat uses a DSH-managed worktree and remains in the sidebar.',
        archiveFailed: 'The new branch is open. DSH could not archive the original chat.',
        help: 'Edit loads the original message as a draft. Send it when you’re ready.',
        loading: 'Loading messages…', working: 'Opening branch…', empty: 'No messages are available for rewind.',
        missing: 'This turn has no eligible prompt. Choose another message.',
        unavailable: 'This message cannot be used for a rewind.', retry: 'Retry', retryOpen: 'Open created branch',
        'reason.activeTurn': 'Wait for this turn to finish.',
        'reason.noBoundary': 'DSH could not identify where the original prompt began.',
        'reason.multipleInputs': 'This turn contains several messages from you. Rewind the whole turn, then write a new message.',
        'reason.multipartPrompt': 'This message contains attachments or multiple parts. Rewind, then add the text and files you want.',
        invalid: 'The host returned an unrecognized response.', failure: 'Request failed (HTTP {status}).',
        attachWarning: 'This branch opened, but DSH could not add it to the original workspace.',
        draftBlocked: 'The branch composer is busy. Try opening it again.',
        draftExists: 'This branch already has a draft. Open it to continue editing.',
      },
      zh: {
        title: '回退对话', turnAction: '回退到本轮之前', close: '关闭',
        description: '新分支将包含所选消息之前的对话。',
        message: '你的消息', turn: '第 {turn} 轮', emptyText: '（无文本）',
        rewind: '仅回退', edit: '编辑',
        archive: '回退后归档原聊天（可恢复）',
        archived: '原聊天已归档。可在侧边栏“全部对话（显示已归档）”中恢复。',
        archiveActive: '原聊天仍有工作在进行，已保留在侧边栏。',
        archiveWorktree: '原聊天关联 DSH 管理的工作树，已保留。',
        archiveFailed: '新分支已打开，DSH 未能归档原聊天。',
        help: '编辑会载入原文，修改好后再发送。',
        loading: '正在加载消息…', working: '正在打开分支…', empty: '当前会话没有可回退的消息。',
        missing: '本轮没有可用的提示词，请选择其他消息。',
        unavailable: '这条消息无法用于回退。', retry: '重试', retryOpen: '打开已创建的分支',
        'reason.activeTurn': '本轮尚未结束，请在回复完成后重试。',
        'reason.noBoundary': 'DSH 无法确定原始消息的起点。',
        'reason.multipleInputs': '你在本轮发送了多条消息。可先回退整轮，再输入新消息。',
        'reason.multipartPrompt': '这条消息包含附件或多段内容。可先回退，再输入文字并添加所需附件。',
        invalid: '无法识别宿主返回的数据。', failure: '请求失败（HTTP {status}）。',
        attachWarning: '分支已打开，但未能加入原工作区。',
        draftBlocked: '分支输入框正忙，请重试打开分支。',
        draftExists: '此分支已有草稿，可打开分支继续编辑。',
      },
    }

    const styles = `
      /* Keep DSH's dismiss and focus layer, but leave the surrounding chat at its current luminance. */
      [role="presentation"]:has(> .chat-rewind-dialog) { --dsw-alias-bg-mask-1: transparent; }
      .chat-rewind-dialog[role="dialog"] { width: min(460px, 100%); height: min(25rem, 100%); animation: none; }
      .chat-rewind-content { flex: 1; min-height: 0; overflow-y: auto; }
      .chat-rewind-fields { display: grid; gap: 12px; color: var(--dsw-alias-label-primary); font-size: 14px; }
      .chat-rewind-fields label { display: grid; gap: 6px; font-weight: 500; }
      .chat-rewind-fields .chat-rewind-archive { display: flex; align-items: center; gap: 8px; font-weight: 400; cursor: pointer; }
      .chat-rewind-archive input { width: 16px; height: 16px; margin: 0; accent-color: var(--dsw-alias-label-primary); }
      .chat-rewind-fields select { box-sizing: border-box; width: 100%; min-height: 36px; padding: 4px 8px;
        font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; }
      .chat-rewind-fields p { margin: 0; line-height: 1.5; }
      .chat-rewind-preview { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 24vh; overflow: auto;
        padding: 8px 12px; background: var(--dsw-alias-bg-layer-1); border-inline-start: 2px solid var(--dsw-alias-border-l3); }
      .chat-rewind-help { color: var(--dsw-alias-label-secondary); }
      .chat-rewind-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
    `

    // Paths stay relative to the DSH mount, including Desktop's authenticated app protocol.
    async function post(action, payload, t, signal) {
      const request = window.__DSH_TRANSPORT__?.fetch ?? window.fetch.bind(window)
      const response = await request('api/rewind/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), signal,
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

    function pointHelp(point, t) {
      if (point.editable) return t('help')
      const code = point.rewindable ? point.editReasonCode : point.reasonCode
      const key = 'reason.' + code
      if (Object.hasOwn(copy.en, key)) return t(key)
      return (point.rewindable ? point.editReason : point.reason) || t('unavailable')
    }

    function HeaderAction({ openPicker, t }) {
      return h(Tooltip, { label: t('title'), side: 'bottom' }, h(Button, {
        size: 'sm', 'aria-label': t('title'), onClick: () => openPicker(null),
      }, h(IconBranchOutlineRegular, { size: 16 })))
    }

    function TurnAction({ openPicker, turn, t }) {
      if (turn.status !== 'closed') return null
      return h(Button, {
        size: 'sm', icon: h(IconBranchOutlineRegular, { size: 14 }),
        onClick: () => openPicker(turn.turn),
      }, t('turnAction'))
    }

    function Picker({ request, close, prepareBranch, t }) {
      const [load, setLoad] = React.useState(0)
      const [points, setPoints] = React.useState(null)
      const [selected, select] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [archive, setArchive] = React.useState(true)
      const [branch, setBranch] = React.useState(null)
      const creationId = React.useRef(null)
      const inFlight = React.useRef(false)
      const alive = React.useRef(true)
      React.useLayoutEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      React.useEffect(() => {
        let current = true
        const abort = new AbortController()
        post('list', { sessionId: request.sessionId }, t, abort.signal)
          .then(({ points }) => {
            if (!current) return
            if (!Array.isArray(points) || !points.every(point => typeof point?.turnId === 'string' &&
              typeof point.text === 'string' && Number.isInteger(point.turn) && typeof point.editable === 'boolean' && typeof point.rewindable === 'boolean')) {
              throw new Error(t('invalid'))
            }
            setPoints(points)
            const match = request.turn === null
              ? points.findLast(point => point.rewindable) ?? points.at(-1)
              : points.find(point => point.turn === request.turn)
            select(match?.turnId ?? '')
          })
          .catch(err => { if (current) setError(err.message) })
        return () => { current = false; abort.abort() }
      }, [request, load, t])

      const point = points?.find(item => item.turnId === selected)
      const run = async edit => {
        if (!point || inFlight.current || (edit && !branch ? !point.editable : !point.rewindable)) return
        inFlight.current = true
        setBusy(true)
        setError('')
        try {
          let target = branch
          if (target === null) {
            creationId.current ??= requestId()
            const result = await post('branch', {
              sessionId: request.sessionId, turnId: point.turnId, requestId: creationId.current,
            }, t)
            if (typeof result.sessionId !== 'string' || !result.sessionId || result.sessionId === request.sessionId) {
              throw new Error(t('invalid'))
            }
            target = { id: result.sessionId, text: edit ? point.text : null, warning: result.warning, archiveSkipped: result.archiveSkipped }
            if (alive.current) setBranch(target)
          }
          await prepareBranch(target, archive, () => alive.current, () => {
            if (alive.current) setBranch({ ...target, text: null })
          })
          if (alive.current) close()
        } catch (err) {
          if (alive.current) setError(err.message)
        } finally {
          inFlight.current = false
          if (alive.current) setBusy(false)
        }
      }

      let content
      if (points === null) {
        content = error
          ? h(Button, { onClick: () => { setError(''); setLoad(n => n + 1) } }, t('retry'))
          : h('p', { role: 'status' }, t('loading'))
      } else if (!points.length) {
        content = h('p', { role: 'status' }, t('empty'))
      } else {
        content = h(React.Fragment, null,
          h('label', null, t('message'), h('select', {
            value: selected, disabled: busy || branch !== null, 'data-modal-autofocus': true,
            onChange: event => { creationId.current = null; select(event.target.value); setError('') },
          },
          !selected && h('option', { value: '', disabled: true }, t('missing')),
          points.map(item => {
            const excerpt = item.text.trim().replace(/\s+/gu, ' ')
            const clipped = Array.from(excerpt).slice(0, 56).join('')
            const preview = clipped + (clipped.length < excerpt.length ? '…' : '')
            return h('option', { key: item.turnId, value: item.turnId },
              t('turn', { turn: item.turn }) + ' · ' + (preview || t('emptyText')))
          }))),
          point && h('p', { className: 'chat-rewind-preview', tabIndex: 0 }, point.text || t('emptyText')),
          point && h('p', { className: 'chat-rewind-help' }, pointHelp(point, t)),
          point?.rewindable && h('label', { className: 'chat-rewind-archive' },
            h('input', {
              type: 'checkbox', checked: archive, disabled: busy,
              onChange: event => setArchive(event.target.checked),
            }), t('archive')))
      }
      const footer = point && h('div', { className: 'chat-rewind-actions' },
        branch === null && h(Button, {
          variant: 'outline', disabled: !point.rewindable || busy, onClick: () => run(false),
        }, t('rewind')),
        h(Button, {
          variant: 'primary', disabled: (!branch && !point.editable) || busy, onClick: () => run(true),
        }, t(busy ? 'working' : branch ? 'retryOpen' : 'edit')))

      return h(Modal, {
        open: true, backdropBlur: false, title: t('title'), closeLabel: t('close'), description: t('description'),
        className: 'chat-rewind-dialog', contentClassName: 'chat-rewind-content',
        onClose: () => { if (!inFlight.current) close() }, footer,
      }, h('div', { className: 'chat-rewind-fields', 'aria-busy': busy },
        content, error && h('p', { role: 'alert' }, error)))
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'conversation', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, copy))
        ctx.effect(() => {
          const sheet = document.createElement('style')
          sheet.textContent = styles
          document.head.append(sheet)
          return () => sheet.remove()
        })

        let active = null
        let opening = 0
        const watchers = new Set()
        const snapshot = () => active
        const subscribe = notify => { watchers.add(notify); return () => watchers.delete(notify) }
        const publish = request => { active = request; for (const watch of watchers) watch() }
        const actions = sessionId => ({ openPicker: turn => publish({ sessionId, turn, key: ++opening }) })
        const register = (name, inject, component) => ctx.slots.inject(name, () => ctx.slots.register({
          name, id: 'chat-rewind', order: 90, locale: namespace, inject,
        }, component))

        register('conversation.session.header.utilities', actions, HeaderAction)
        register('conversation.chat.turnTail', actions, TurnAction)
        register('conversation.input.overlay', sessionId => ({
          currentSession: sessionId,
          prepareBranch: (target, archive, mayNavigate, draftSettled) => ctx.sessions.using(target.id, { source: 'chatRewind' }, async ref => {
            if (target.text !== null) {
              const status = ctx.conversation.input.requestDraftInitialization(ref.binding, {
                prompt: target.text, whenDraftExists: 'keep',
              })
              if (status === 'blocked') throw new Error(ctx.locale.bind(namespace)('draftBlocked'))
              // On a retry, keep any text already staged by this or another client action.
              draftSettled()
              if (status === 'preserved') throw new Error(ctx.locale.bind(namespace)('draftExists'))
            }
            if (!mayNavigate()) return
            ctx.uiWorkspace.openSession(target.id)
            const notify = key => ctx.conversation.input.for(ref.binding.ctx).notify('info', ctx.locale.bind(namespace)(key))
            if (target.warning) {
              notify('attachWarning')
            } else if (archive && target.archiveSkipped === 'managed-worktree') {
              notify('archiveWorktree')
            } else if (archive) {
              let message = 'archived'
              try {
                // DSH refuses this request when the original still has active work.
                await ctx.uiWorkspace.archiveSession(sessionId)
              } catch (error) {
                message = error?.rpcError?.code === 'workspace/session-active' ? 'archiveActive' : 'archiveFailed'
              }
              notify(message)
            }
          }),
        }), function Overlay({ currentSession, prepareBranch, t }) {
          const request = React.useSyncExternalStore(subscribe, snapshot)
          React.useEffect(() => () => {
            if (active?.sessionId === currentSession) publish(null)
          }, [currentSession])
          if (!request || request.sessionId !== currentSession) return null
          return h(Picker, {
            key: request.key, request, prepareBranch, t,
            close: () => { if (active === request) publish(null) },
          })
        })
      },
    }
  },
})
