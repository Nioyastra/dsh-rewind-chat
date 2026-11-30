import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { commitLatest, readLatest } from '../lib/same-chat.js'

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
