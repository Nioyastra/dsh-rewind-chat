import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'

const script = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const point = { turnId: 'message', revision: 13, text: 'original', editable: false, canInterrupt: true }
const t = key => key
const preview = (interrupted, impactRevision = 'first') => ({
  interrupted, impactRevision, impact: [{ id: 'child', name: 'worker', action: 'rewind' }],
})

// Exercise the operation handed to the real dock through the public client
// plugin entry, keeping the transport under control at each lifecycle boundary.
function browser(fileUpload) {
  const calls = []
  const events = []
  const sessions = new Map()
  let definition
  let slot
  let renderSlot
  const react = {
    createElement: (type, props) => ({ type, props }),
    useRef: current => ({ current }), useState: value => [value, () => {}], useReducer: (_, initial) => [initial, () => {}],
    useSyncExternalStore: (_, get) => get(), useMemo: read => read(), useLayoutEffect: effect => effect(),
    useEffect: effect => effect(),
  }
  const window = {
    __ModuleLoader__: { load(plugin) { definition = plugin } },
    dispatchEvent(event) { events.push(event.detail) }, addEventListener() {},
    fetch(url, options) {
      const reply = Promise.withResolvers()
      calls.push({ action: url.split('/').at(-1), payload: JSON.parse(options.body),
        answer: (body, status = 200) => reply.resolve(Response.json(body, { status })),
        disconnect: () => reply.reject(new TypeError('offline')) })
      return reply.promise
    },
  }
  runInNewContext(script, { window, document: { addEventListener() {} }, crypto, CustomEvent, AbortController })
  definition.factory(name => name === 'react' ? react : {}).apply({
    fileUpload,
    effect() {},
    slots: { inject(_name, mount) { mount() }, register(value, render) { slot = value; renderSlot = render } },
    sessions: { binding(id) { return { session: sessions.get(id) } } },
  })
  function flow(id = 'parent', replaceController = false) {
    if (!sessions.has(id) || replaceController) sessions.set(id, {})
    return slot.inject(id).flow
  }
  function renderError(controller) {
    const id = 'parent'
    sessions.set(id, controller)
    const props = slot.inject(id)
    const element = renderSlot({ ...props, t, useProjection: () => null, useChat: () => null,
      useSession: select => select({ openState: 'error', pendingSubmissions: [], running: false }) })
    element.type(element.props)
  }
  return { calls, events, flow, renderError }
}

function acknowledge(call) {
  call.answer({ sessionId: call.payload.sessionId, requestId: call.payload.requestId, refreshHistory: true })
}

const mixed = { ...point, attachments: [
  { type: 'file', attachment: { name: 'notes.md', bytes: 12 } },
  { type: 'image', attachment: { name: 'before.jpg', bytes: 39 } },
] }

test('attachment-only edits preserve order and retry the same accepted uploads after a lost reply', async () => {
  let uploads = 0
  const { flow, calls } = browser({
    async uploadImage(id, file, type) {
      assert.equal(id, 'parent')
      assert.equal(type, 'image/png')
      assert.equal(file.name, 'new.png')
      uploads++
      return { ok: true, value: { receiptId: 'new-image' } }
    },
  })
  const edit = flow()
  edit.open(mixed, t)
  edit.edit('')
  edit.changeFiles([{ name: 'new.png', type: 'image/png' }], 0)
  edit.send()
  calls[0].answer(preview(false))
  await tick()
  assert.deepEqual(calls[1].payload.attachments, [{ receiptId: 'new-image' }, { original: 1 }])
  assert.equal(calls[1].payload.text, '')
  calls[1].disconnect()
  await tick()
  edit.changeFiles([], 0)
  edit.send()
  assert.equal(uploads, 1)
  assert.deepEqual(calls[2].payload, calls[1].payload)
  acknowledge(calls[2])
  await tick()
  assert.equal(edit.snapshot().phase, 'done')
})

test('failed upload preserves the draft, and Escape during retry restores only the interrupted original', async () => {
  const pending = Promise.withResolvers()
  let attempts = 0
  const { flow, calls } = browser({
    async upload() { return ++attempts === 1 ? { ok: false } : pending.promise },
  })
  const edit = flow()
  edit.open(mixed, t)
  edit.edit('draft')
  edit.changeFiles([], 1)
  edit.changeFiles([{ name: 'add.pdf', type: 'application/pdf' }])
  calls[0].answer(preview(true))
  await tick()
  edit.send()
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(edit.snapshot().error, 'uploadFailed')
  assert.equal(edit.snapshot().text, 'draft')
  assert.equal(edit.snapshot().files[1].file.name, 'add.pdf')
  edit.send()
  assert.equal(edit.snapshot().phase, 'uploading')
  edit.cancel()
  pending.resolve({ ok: true, value: { receiptId: 'late-upload' } })
  await tick()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].payload.attachments, [{ original: 0 }, { original: 1 }])
  assert.equal(calls[1].payload.text, mixed.text)
  acknowledge(calls[1])
  await tick()
})

test('opens with original text immediately, preserves draft across chat switches and queues at most one resend', async () => {
  const { flow, calls, events } = browser()
  const edit = flow()
  edit.open(point, t)
  assert.equal(edit.snapshot().visible, true)
  assert.equal(edit.snapshot().text, 'original')
  assert.equal(calls[0].action, 'begin')
  edit.edit('corrected')
  edit.open(point, t)
  assert.equal(flow('other').snapshot(), null)
  assert.equal(flow('parent', true), edit)
  edit.send()
  edit.send()
  assert.equal(calls.length, 1)
  calls[0].answer(preview(true))
  await tick()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].payload, { ...calls[0].payload, text: 'corrected', impactRevision: 'first' })
  acknowledge(calls[1])
  await tick()
  assert.equal(edit.snapshot().phase, 'done')
  assert.deepEqual(events, ['parent'])
})

for (const interrupted of [true, false]) {
  test('Escape before begin settles closes immediately; interrupted = ' + interrupted, async () => {
    const { flow, calls } = browser()
    const edit = flow()
    edit.open(point, t)
    edit.edit('discard this')
    edit.cancel()
    assert.equal(edit.snapshot().visible, false)
    edit.cancel()
    assert.equal(calls.length, 1)
    calls[0].answer(preview(interrupted))
    await tick()
    if (interrupted) {
      assert.deepEqual(calls[1].payload, { ...calls[0].payload, text: point.text, impactRevision: 'first' })
      acknowledge(calls[1])
      await tick()
      assert.equal(edit.snapshot().phase, 'done')
    } else {
      assert.equal(calls.length, 1)
      assert.equal(edit.snapshot(), null)
    }
  })
}

test('explicit stop refusal keeps input and clears queued resend; retry uses a new operation', async () => {
  const { flow, calls } = browser()
  const edit = flow()
  edit.open(point, t)
  edit.edit('correction')
  edit.send()
  calls[0].answer({ code: 'stop-timeout', interrupted: true }, 409)
  await tick()
  assert.equal(edit.snapshot().text, 'correction')
  assert.equal(edit.snapshot().error, 'stop-timeout')
  assert.equal(edit.snapshot().intent, null)
  edit.retryPreview()
  assert.notEqual(calls[1].payload.requestId, calls[0].payload.requestId)
  calls[1].answer(preview(false))
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(edit.snapshot().interrupted, true)
  edit.cancel()
  assert.equal(calls[2].payload.text, 'original')
  assert.equal(calls[2].payload.requestId, calls[1].payload.requestId)
  acknowledge(calls[2])
  await tick()
})

test('lost begin acknowledgement retries the same id and never auto-sends on retry', async () => {
  const { flow, calls } = browser()
  const edit = flow()
  edit.open(point, t)
  edit.send()
  calls[0].disconnect()
  await tick()
  edit.retryPreview()
  assert.deepEqual(calls[1].payload, calls[0].payload)
  calls[1].answer(preview(true))
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(edit.snapshot().phase, 'ready')
})

test('stale impact requires a new preview and another explicit decision', async () => {
  const { flow, calls } = browser()
  const edit = flow()
  edit.open(point, t)
  calls[0].answer(preview(true))
  await tick()
  edit.edit('fix')
  edit.send()
  calls[1].answer({ code: 'impact-changed' }, 409)
  await tick()
  edit.send()
  assert.equal(calls.length, 2)
  edit.retryPreview()
  calls[2].answer(preview(false, 'second'))
  await tick()
  assert.equal(edit.snapshot().text, 'fix')
  assert.equal(edit.snapshot().interrupted, true)
  edit.send()
  assert.equal(calls[3].payload.impactRevision, 'second')
  acknowledge(calls[3])
  await tick()
})

test('a lost automatic-original commit response retries exactly the original payload', async () => {
  const { flow, calls } = browser()
  const edit = flow()
  edit.open(point, t)
  edit.edit('private draft')
  edit.cancel()
  calls[0].answer(preview(true))
  await tick()
  calls[1].disconnect()
  await tick()
  assert.equal(edit.snapshot().visible, true)
  assert.equal(edit.snapshot().phase, 'unconfirmed')
  assert.equal(edit.snapshot().text, 'private draft')
  edit.send()
  assert.deepEqual(calls[1].payload, calls[2].payload)
  acknowledge(calls[2])
  await tick()
})

test('completed stock chats preview without interrupt; owners without the capability keep their existing contract', async () => {
  const { flow, calls } = browser()
  const edit = flow()
  edit.open({ ...point, editable: true, canInterrupt: false }, t)
  calls[0].answer(preview(false))
  await tick()
  assert.equal(edit.snapshot().preview.impact[0].action, 'rewind')
  edit.cancel()
  const { canInterrupt: _flag, ...legacy } = point
  edit.open({ ...legacy, editable: true }, t)
  assert.equal(calls.length, 1)
  edit.edit('fix')
  edit.send()
  assert.equal(calls[1].action, 'commit')
  assert.equal(calls[1].payload.impactRevision, undefined)
  acknowledge(calls[1])
  await tick()
})

test('a failed native stream recovers from the durable revision even when latest cannot render', async () => {
  const { calls, renderError } = browser()
  let repairs = 0
  let clears = 0
  let state = 'error'
  const controller = { getSnapshot: () => ({ openState: state }), projections: { clear() { clears++ } },
    async resync() { if (++repairs === 2) state = 'open' } }
  renderError(controller)
  assert.equal(calls[0].action, 'revision')
  calls[0].answer({ revision: 'durable' })
  await tick()
  assert.equal(state, 'open')
  assert.equal(clears, 2)
  state = 'error'
  renderError(controller)
  calls[1].answer({ revision: 'durable' })
  await tick()
  assert.equal(repairs, 2, 'automatic repair is bounded across lifecycle renders')
  assert.ok(calls.every(call => call.action === 'revision'))
})

test('mixed active work opens a private draft; both early and refused sends leave the task alone', async () => {
  const { flow, calls } = browser()
  const edit = flow()
  const mixed = { ...point, canDraft: true, canInterrupt: false }
  const translate = (key, params) => params ? key + ' ' + params.name : key
  edit.open(mixed, translate)
  assert.equal(edit.snapshot().visible, true)
  edit.edit('private change')
  edit.send()
  assert.equal(edit.snapshot().intent, null)
  calls[0].answer({ code: 'stock-child-history', blockedChild: { id: 'child-1', name: 'reviewer' } }, 409)
  await tick()
  assert.equal(edit.snapshot().interrupted, false)
  assert.match(edit.snapshot().error, /reviewer/)
  assert.equal(edit.snapshot().text, 'private change')
  edit.send()
  edit.retryPreview()
  calls[1].answer(preview(false))
  await tick()
  assert.equal(edit.snapshot().phase, 'ready')
  assert.equal(calls.length, 2, 'passing another check must not automatically send the draft')
  edit.cancel()
  assert.equal(calls.length, 2, 'no original rerun without a confirmed interruption')
})
