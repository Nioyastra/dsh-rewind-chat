import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nativeEvents, nativeList, nativeSearch } from './generation-reads.mjs'

const committed = {
  owners: [{ publicSessionId: 'chat', generation: 1, executionSessionId: 'active' }],
  executionSessionIds: ['old-generation', 'active', 'prepared'],
}
const records = [
  ['old-grandchild', 'old-child'], ['new-grandchild', 'new-child'], ['active'], ['prepared'],
  ['old-child', 'chat'], ['new-child', 'active'], ['chat'], ['old-generation'], ['other'],
].map(([id, parentSession]) => ({ header: { id, parentSession } }))
const rows = records.map(({ header }) => ({ sessionId: header.id, parentSessionId: header.parentSession }))
const makeContext = (readView, allows = () => true) => ({
  get: () => ({ readView }), remoteAccess: { allows }, sessionQuery: { listSessions: async () => records },
})

test('suppresses all retired descendants, staged executions and explicitly internal root addresses', async () => {
  const ctx = makeContext(() => committed)
  const list = await nativeList(ctx, async () => rows)
  assert.deepEqual(list.items.map(i => i.sessionId), ['new-grandchild', 'chat', 'new-child', 'other'])
  assert.equal(list.items.find(i => i.sessionId === 'new-child').parentSessionId, 'chat')
  const request = { address: { kind: 'subagent', parentSessionId: 'old-child', childSessionId: 'old-grandchild' } }
  const read = async physical => physical.address
  await assert.rejects(nativeEvents(ctx, request, read), e => e.code === 'session/not-found')
  for (const sessionId of ['active', 'old-generation', 'prepared']) {
    await assert.rejects(nativeEvents(ctx, { address: { kind: 'session', sessionId } }, read), e => e.code === 'session/not-found')
  }
  const forward = { kind: 'subagent', parentSessionId: 'chat', childSessionId: 'new-child' }
  assert.deepEqual(await nativeEvents(ctx, { address: forward }, read), { ...forward, parentSessionId: 'active' })
})

test('search omits retired generations and their descendants before native ranking/limits, then checks public grants', async () => {
  const ctx = makeContext(() => committed, resource => resource.id === 'chat')
  const result = await nativeSearch(ctx, async eligible => {
    assert.deepEqual(eligible(records).map(r => r.header.id), ['new-grandchild', 'active', 'new-child', 'other'])
    return { items: [{ sessionId: 'active', snippet: 'corrected' }, { sessionId: 'other', snippet: 'private' }], hasMore: false }
  })
  assert.deepEqual(result, { items: [{ sessionId: 'chat', snippet: 'corrected' }], hasMore: false })
})

test('a generation switch during an awaited read invalidates the whole result and retries against the new owner', async () => {
  let current = { owners: [], executionSessionIds: [] }
  const ctx = makeContext(() => current)
  const visited = []
  const result = await nativeEvents(ctx, { address: { kind: 'session', sessionId: 'chat' } }, async req => {
    visited.push(req.address.sessionId)
    current = committed
    return req.address.sessionId === 'chat' ? 'withdrawn' : 'corrected'
  })
  assert.deepEqual(visited, ['chat', 'active'])
  assert.equal(result, 'corrected')
})
