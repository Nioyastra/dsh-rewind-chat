import assert from 'node:assert/strict'
import { test } from 'node:test'
import { referenceSnapshots, referenceCandidates } from './generation-references.mjs'

const records = [
  { header: { id: 'source' } }, { header: { id: 'run1' } }, { header: { id: 'run2' } },
  { header: { id: 'retired-child', parentSession: 'run1' } },
  { header: { id: 'retired-grandchild', parentSession: 'retired-child' } },
  { header: { id: 'reader' } },
]

function fixture() {
  const store = { current: 'run1', readView() {
    return { owners: [{ publicSessionId: 'source', executionSessionId: this.current }],
      executionSessionIds: ['run1', 'run2'] }
  } }
  const ctx = { get: () => store, sessionQuery: { listSessions: async () => records,
    readSurface: async id => ({ session: { id }, text: id }) } }
  return { ctx, store }
}

test('reference capture retries the entire group if routing changes during a native surface read', async () => {
  const { ctx, store } = fixture()
  const queries = []
  ctx.sessionQuery.readSurface = async id => {
    queries.push(id)
    store.current = 'run2'
    return { session: { id }, text: id }
  }
  const [result] = await referenceSnapshots(ctx, 'reader', [{ sessionId: 'source' }])
  assert.deepEqual(queries, ['run1', 'run2'])
  assert.deepEqual(result.snapshot, { session: { id: 'source' }, text: 'run2' })
})

test('exact references exclude all private run IDs, retired descendants and public aliases of self', async () => {
  const { ctx, store } = fixture()
  store.current = 'run2'
  const read = (input, target = 'reader') => referenceSnapshots(ctx, target, [{ sessionId: input }])
  for (const id of ['run1', 'run2', 'missing', 'retired-child', 'retired-grandchild']) {
    await assert.rejects(read(id), /unavailable/)
  }
  await assert.rejects(read('source', 'run2'), /unavailable/)
  const result = await referenceCandidates(ctx, 'reader', ctx.sessionQuery.listSessions, items => items.map(item =>
    ({ ...item, label: item.record.header.id, displayTitle: item.record.header.id })))
  assert.deepEqual(result.map(item => [item.record.header.id, item.label, item.displayTitle]),
    [['source', 'source', 'source']])
  const self = await referenceCandidates(ctx, 'source', ctx.sessionQuery.listSessions, items => items.map(item =>
    ({ ...item, label: item.record.header.id, displayTitle: item.record.header.id })))
  assert.deepEqual(self.map(item => item.record.header.id), ['reader'])
})
