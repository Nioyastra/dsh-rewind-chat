import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { beginLatest, commitLatest, readLatest } from '../lib/same-chat.js'

const params = () => ({ sessionId: 'root', turnId: 'B', revision: 0, text: 'corrected', requestId: randomUUID() })
function log(id, content = [{ type: 'text', text: id }]) {
  const message = { id, source: { kind: 'user' }, content }
  const next = (type, data, extra) => ({ type, data, ...extra })
  return [
    next('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }),
    next('turn/start', { turn: 1 }),
    next('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    next('user/message', message, { surfaceOp: 'append' }),
    next('turn/end', { turn: 1 }),
  ].map((event, seq) => ({ ...event, seq, time: seq }))
}

test('stock and incomplete host capabilities never fall back to branching', async () => {
  for (const capability of [undefined, {}, { protocolVersion: 2 }]) {
    const ctx = { get: name => (assert.equal(name, 'chatRewindOwner'), capability) }
    assert.deepEqual(await readLatest(ctx, { sessionId: 'public' }), { supported: false, point: null })
    await assert.rejects(commitLatest(ctx, params()), { status: 409, code: 'host-unsupported' })
  }
})

test('the planner uses the locked observation and returns an acknowledgement under the public ID', async () => {
  const request = params()
  let events = log('B')
  const source = () => ({ header: {}, events })
  const ctx = { get: () => ({
    protocolVersion: 1,
    observe: (id, project) => project(source()),
    replaceAndSubmit: (input, plan) => { assert.deepEqual(input, request); assert.deepEqual(plan(source()), []) },
  }) }
  const { point } = await readLatest(ctx, request)
  assert.equal(point.turnId, 'B')
  assert.equal(point.text, 'B')
  assert.deepEqual(await commitLatest(ctx, request), { sessionId: 'root', requestId: request.requestId })
  events = log('C')
  await assert.rejects(commitLatest(ctx, request), { code: 'stale-submission' })
  events = log('B', [{ type: 'image', image: 'x' }])
  await assert.rejects(commitLatest(ctx, request), { code: 'multipart-prompt' })
})

test('child sessions and invalid input are rejected without mutating the host', async () => {
  const request = params()
  const read = (unused, project) => project({ header: { origin: 'subagent' }, events: log('B') })
  const ctx = { get: () => ({ protocolVersion: 1, observe: read, replaceAndSubmit: read }) }
  await assert.rejects(readLatest(ctx, request), { code: 'child-session' })
  await assert.rejects(commitLatest(ctx, request), { code: 'child-session' })
  for (const invalid of [{ text: ' ' }, { revision: -1 }, { revision: undefined }, { requestId: 'bad' }, { turnId: '' }]) {
    await assert.rejects(commitLatest(ctx, { ...request, ...invalid }), { status: 400 })
  }
})

test('begin checks the target before dispatch and stays on the selected stock owner', async () => {
  const { text, ...target } = params()
  const accepted = { interrupted: true, impact: [], impactRevision: 'ab'.repeat(32) }
  const stock = { protocolVersion: 1, observe() {}, replaceAndSubmit() {},
    begin(request) { assert.deepEqual(request, target); return accepted } }
  const ctx = { get: () => undefined }
  assert.deepEqual(await beginLatest(ctx, { ...target, text }, stock), accepted)
  await assert.rejects(beginLatest(ctx, { ...target, revision: -1 }, stock), { status: 400 })
  await assert.rejects(beginLatest({ get: () => ({ ...stock }) }, target, stock), { code: 'host-unsupported' })
})

test('attachment edits accept only unique original slots and staged receipts', async () => {
  const request = { ...params(), text: '' }
  const ctx = { get: () => undefined }
  let submitted
  const stock = { protocolVersion: 1, observe() {}, replaceAndSubmit(input) { submitted = input } }
  for (const attachments of [null, [], [{ original: -1 }], [{ original: 0 }, { original: 0 }],
    [{ receiptId: '' }], [{ attachmentId: 'foreign' }], [{ original: 0, receiptId: 'different' }]]) {
    await assert.rejects(commitLatest(ctx, { ...request, attachments }, stock), { status: 400 })
  }
  assert.equal(submitted, undefined)
  const attachments = [{ original: 1 }, { receiptId: 'new' }]
  await commitLatest(ctx, { ...request, attachments }, stock)
  assert.deepEqual(submitted, { ...request, attachments })
})

test('commit forwards the validated impact binding only to the previewing stock implementation', async () => {
  const request = { ...params(), impactRevision: 'ef'.repeat(32) }
  const stock = { protocolVersion: 1, observe() {}, replaceAndSubmit(input) { assert.deepEqual(input, request) } }
  const ctx = { get: () => undefined }
  await commitLatest(ctx, request, stock)
  await assert.rejects(commitLatest(ctx, { ...request, impactRevision: '' }, stock), { status: 400 })
  await assert.rejects(commitLatest({ get: () => ({ ...stock }) }, request, stock), { code: 'host-unsupported' })
})
