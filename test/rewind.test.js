import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createRewindBranch } from '../lib/rewind.js'

function sourceWithCheckout(inheritedEventCount) {
  const prompt = { role: 'user', id: 'question', content: [{ type: 'text', text: 'B' }], source: { kind: 'user' } }
  const events = [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [prompt] } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', data: prompt, surfaceOp: 'append' },
    { type: 'plugin:worktree/created', data: {} },
    { type: 'turn/end', data: { turn: 1 } },
  ].map((event, seq) => ({ ...event, seq, time: seq }))
  return {
    header: { id: 'source' }, events, inheritedEventCount, [Symbol.dispose]() {},
  }
}

test('a retry keeps the source checkout even when creation happened in a discarded turn', async () => {
  const source = sourceWithCheckout(0)
  const ctx = {
    sessionQuery: { observeSession: async () => source },
    workspaceRegistry: { list: () => [] },
    agents: { get: () => ({}) },
  }
  const params = { sessionId: 'source', turnId: 'question', requestId: randomUUID() }
  const pending = new Map()
  const replies = await Promise.all([createRewindBranch(ctx, params, pending), createRewindBranch(ctx, params, pending)])
  assert.deepEqual(replies[0], replies[1])
  assert.equal(replies[0].archiveSkipped, 'managed-worktree')
  assert.equal(pending.size, 0)
})

test('a branch with only an inherited checkout does not own it', async () => {
  const source = sourceWithCheckout(6)
  const ctx = {
    sessionQuery: { observeSession: async () => source },
    workspaceRegistry: { list: () => [] },
    agents: { get: () => ({}) },
  }
  const params = { sessionId: 'source', turnId: 'question', requestId: randomUUID() }
  const result = await createRewindBranch(ctx, params, new Map())
  assert.ok(result.sessionId)
  assert.equal(result.archiveSkipped, undefined)
})
