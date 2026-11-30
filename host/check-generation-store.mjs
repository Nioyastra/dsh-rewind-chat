// Run using the released JSONL service installed in a separate scratch directory.
// npm install --prefix "$scratch" @deepseek-ai/dsh-session-persistence-jsonl@0.2.2-rc.5
// DSH_REWIND_TEST_DEPS="$scratch" node --test host/check-generation-store.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { GenerationStore, replacementFingerprint } from './generation-store.mjs'

const resolver = createRequire(resolve(process.env.DSH_REWIND_TEST_DEPS ?? '.', 'package.json'))
const fromRuntime = name => import(pathToFileURL(resolver.resolve('@deepseek-ai/' + name)))
const { Context } = await fromRuntime('cordis')
const persistencePlugin = await fromRuntime('dsh-session-persistence-jsonl')
const { SESSION_FORMAT_VERSION } = await fromRuntime('dsh-session')
const titleEvent = (seq, title) => ({ seq, time: seq + 1, type: 'session/title', data: { title, messageSeqs: [], source: { kind: 'user' } } })
const hasCode = code => error => error.code === code

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-rewind-generations-'))
  const database = join(root, 'owners.sqlite')
  const context = new Context()
  await context.plugin(persistencePlugin, { root: join(root, 'sessions'), compression: 'none' })
  const persistence = context.sessionPersistence
  const store = new GenerationStore(database, persistence)
  t.after(async () => { store.close(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const header = { id: 'session-' + randomUUID(), version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false, delegationDepth: 0 }
  const events = [titleEvent(0, 'retained'), titleEvent(1, 'discarded')]
  const writer = await persistence.create(header)
  await writer.append(events)
  await writer.close()
  const { revision, location } = await persistence.stat(header.id)
  const sourceBytes = await readFile(location.path)
  const request = { expectedGeneration: 0, expectedRevision: revision, requestId: randomUUID(), events: events.slice(0, 1),
    replacement: { turnId: 'submitted-B', revision: 1, text: 'edited B' } }
  const read = async id => {
    const reader = await persistence.open(id, 'read')
    try { return (await reader.read()).events } finally { await reader.close() }
  }
  return { database, store, header, root, persistence, events, request, read,
    verifySource: async () => assert.deepEqual(await readFile(location.path), sourceBytes) }
}

test('cold native writer lease, no-op, prefix validation, durable outbox and replay after later generations', async t => {
  const { database, store, header: { id }, persistence, events, request, verifySource, read } = await fixture(t)
  const held = await persistence.open(id, 'write')
  try { await assert.rejects(store.replaceColdHistory(id, request), /owned/i) } finally { await held.close() }
  const noop = await store.replaceColdHistory(id, { ...request, replacement: undefined, events })
  assert.equal(noop.applied, false)
  assert.equal(noop.generation, 0)
  await assert.rejects(store.replaceColdHistory(id, { ...request, events: [titleEvent(0, 'invented')] }), hasCode('invalid-retained-prefix'))
  await assert.rejects(store.replaceColdHistory(id, { ...request, expectedRevision: 'outdated' }), hasCode('stale-revision'))
  const committed = await store.replaceColdHistory(id, request)
  assert.equal(committed.generation, 1)
  assert.equal(committed.publicSessionId, id)
  assert.notEqual(committed.executionSessionId, id)
  assert.equal(committed.applied, true)
  assert.equal(committed.replacementFingerprint, replacementFingerprint(request.replacement))
  const physical = await read(committed.executionSessionId)
  assert.deepEqual(physical.map(e => e.type), ['session/title', 'session/end-seed'])
  assert.deepEqual(store.pendingExecutions(), [committed.executionSessionId])
  const message = store.pendingAdmission(committed.executionSessionId)
  assert.notEqual(message.id, request.replacement.turnId)
  assert.deepEqual(message.source, { kind: 'user', rpcId: request.requestId })
  assert.equal(message.content[0].text, request.replacement.text)
  assert.equal(physical[0].data.title, 'retained')
  store.admitted(committed.executionSessionId, 'different-request')
  assert.deepEqual(store.pendingAdmission(committed.executionSessionId), message)
  store.admitted(committed.executionSessionId, request.requestId)
  assert.deepEqual(store.pendingExecutions(), [])
  assert.equal(store.pendingAdmission(committed.executionSessionId), null)
  await verifySource()
  await assert.rejects(store.replaceColdHistory(id, { ...request, replacement: { ...request.replacement, text: 'changed' } }), hasCode('request-id-conflict'))
  const second = await store.replaceColdHistory(id, { ...request, expectedGeneration: 1,
    expectedRevision: (await persistence.stat(committed.executionSessionId)).revision,
    requestId: randomUUID(), events: [], replacement: { ...request.replacement, text: 'second' } })
  assert.equal(second.generation, 2)
  const reopened = new GenerationStore(database, persistence)
  try {
    assert.equal(reopened.resolve(id).executionSessionId, second.executionSessionId)
    assert.deepEqual(await reopened.replaceColdHistory(id, request), { ...committed, applied: false })
    assert.equal(reopened.receipt(id, request.requestId).generation, 1)
    assert.deepEqual(reopened.readView().executionSessionIds, [committed.executionSessionId, second.executionSessionId])
    assert.equal((await read(committed.executionSessionId)).length, 2)
    assert.deepEqual(reopened.pendingExecutions(), [second.executionSessionId])
    assert.equal(reopened.pendingAdmission(second.executionSessionId).content[0].text, 'second')
  } finally { reopened.close() }
})

test('recovery after physical flush reuses the reserved execution and publishes one outbox entry', async t => {
  const { store, persistence, header: { id }, request, read } = await fixture(t)
  const write = store.prepareExecution.bind(store)
  store.prepareExecution = async (...args) => { await write(...args); throw new Error('simulated stop after flush') }
  await assert.rejects(store.replaceColdHistory(id, request), /simulated stop/)
  assert.equal(store.resolve(id).generation, 0)
  assert.equal(store.receipt(id, request.requestId), null)
  const [pending] = store.readView().executionSessionIds
  assert.equal(store.pendingAdmission(pending), null)
  assert.deepEqual(store.pendingExecutions(), [])
  const before = await read(pending)
  const { location } = await persistence.stat(pending)
  const bytes = await readFile(location.path)
  store.prepareExecution = write
  await assert.rejects(store.replaceColdHistory(id, { ...request, requestId: randomUUID() }), hasCode('generation-reserved'))
  const result = await store.replaceColdHistory(id, request)
  assert.equal(result.executionSessionId, pending)
  assert.notEqual(store.pendingAdmission(pending).id, request.replacement.turnId)
  assert.equal(store.pendingAdmission(pending).source.rpcId, request.requestId)
  assert.deepEqual(store.pendingExecutions(), [pending])
  assert.deepEqual(await read(pending), before)
  assert.deepEqual(await readFile(location.path), bytes)
  assert.equal((await persistence.list()).length, 2)
})

test('live native writer continues on old identity, replans synchronously, and superseded intents stay hidden', async t => {
  const { store, persistence, header, events, request, read } = await fixture(t)
  const live = await persistence.open(header.id, 'write')
  const options = { expectedGeneration: 0, requestId: request.requestId, replacement: request.replacement }
  const plan = () => ({ header, events: events.slice(0, 1) })
  let calls = 0
  try {
    await assert.rejects(store.replaceLiveHistory(header.id, options, () => ++calls === 1 ? plan() : { header, events: [] }), hasCode('stale-plan'))
    assert.equal(calls, 2)
    assert.equal(store.resolve(header.id).generation, 0)
    const [abandoned] = store.readView().executionSessionIds
    const newRequest = { ...options, requestId: randomUUID() }
    const commit = await store.replaceLiveHistory(header.id, newRequest, plan)
    assert.equal(commit.generation, 1)
    assert.notEqual(commit.executionSessionId, abandoned)
    assert.equal(store.readView().executionSessionIds.includes(abandoned), true)
    const replay = await store.replaceLiveHistory(header.id, newRequest, () => { throw new Error('already committed') })
    assert.equal(replay.applied, false)
    await live.append([titleEvent(2, 'late old event')]); await live.flush()
    assert.equal((await read(header.id)).at(-1).data.title, 'late old event')
    assert.equal((await read(commit.executionSessionId)).some(e => e.data.title === 'late old event'), false)
  } finally { await live.close() }
})

test('a cold worker tree is refused, a conflicting staged execution stays private', async t => {
  const { store, persistence, header, request } = await fixture(t)
  const child = await persistence.create({ ...header, id: 'session-' + randomUUID(), delegationDepth: 1, parentSession: header.id })
  await child.flush()
  await child.close()
  await assert.rejects(store.replaceColdHistory(header.id, request), hasCode('worker-tree-unfenced'))
  assert.deepEqual(store.readView(), { owners: [], executionSessionIds: [] })
  const write = store.prepareExecution.bind(store)
  store.prepareExecution = async (target, count, seed) => {
    const other = await persistence.create({ ...target, createdAt: target.createdAt + 1 }, { inheritedEventCount: count })
    await other.append(seed); await other.close()
    return write(target, count, seed)
  }
  await assert.rejects(store.replaceLiveHistory(header.id,
    { expectedGeneration: 0, requestId: request.requestId, replacement: request.replacement },
    () => ({ header, events: request.events })), hasCode('execution-collision'))
  assert.equal(store.resolve(header.id).generation, 0)
  assert.equal(store.readView().executionSessionIds.length, 1)
})

test('restart can finish a live preparation through the cold lease; the outbox keeps one stable message ID until acknowledgement', async t => {
  const { database, store, header, events, request, persistence } = await fixture(t)
  const write = store.prepareExecution.bind(store)
  store.prepareExecution = async (...args) => { await write(...args); throw new Error('before publication') }
  await assert.rejects(store.replaceLiveHistory(header.id, {
    expectedGeneration: 0, requestId: request.requestId, replacement: request.replacement,
  }, () => ({ header, events: events.slice(0, 1) })), /before publication/)
  const secondInstance = new GenerationStore(database, persistence)
  let committed, pending
  try {
    committed = await secondInstance.replaceColdHistory(header.id, request)
    pending = secondInstance.pendingAdmission(committed.executionSessionId)
    assert.deepEqual(secondInstance.pendingExecutions(), [committed.executionSessionId])
  } finally { secondInstance.close() }
  const thirdInstance = new GenerationStore(database, persistence)
  try {
    assert.deepEqual(thirdInstance.pendingAdmission(committed.executionSessionId), pending)
    assert.deepEqual(await thirdInstance.replaceColdHistory(header.id, request), { ...committed, applied: false })
    thirdInstance.admitted(committed.executionSessionId, request.requestId)
    assert.deepEqual(thirdInstance.pendingExecutions(), [])
    assert.equal(thirdInstance.pendingAdmission(committed.executionSessionId), null)
  } finally { thirdInstance.close() }
})
