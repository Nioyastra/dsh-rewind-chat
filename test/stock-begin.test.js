import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { commitLatest, readLatest } from '../lib/same-chat.js'
import { createStockOwner } from '../lib/stock-owner.js'

async function conversation(t) {
  const agents = new Map()
  const events = []
  const session = { id: 'root', header: { id: 'root' }, inheritedEventCount: 0,
    snapshotEvents: () => events.slice() }
  function emit(type, data, extra) {
    events.push({ seq: events.length, time: events.length, type, data, ...extra })
  }
  const enteredStop = Promise.withResolvers()
  const idle = Promise.withResolvers()
  const newMessage = id => ({ id, source: { kind: 'user' }, content: [{ type: 'text', text: id }] })
  function appendPrompt(id) {
    emit('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [newMessage(id)] })
  }
  appendPrompt('B')
  emit('turn/start', { turn: 1 })
  emit('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  emit('user/message', newMessage('B'), { surfaceOp: 'append' })
  const agent = { id: 'root', session, status: 'running', phase: { kind: 'running', abort: new AbortController() }, stops: 0,
    inbox: { nextTurn: [], nextStep: [], hasPending: false },
    cancel(cause, options) {
      assert.deepEqual(cause, { kind: 'user' })
      assert.deepEqual(options, { keepInbox: true })
      this.phase.abort.abort(cause)
      ++this.stops
      enteredStop.resolve()
    },
    whenIdle: () => idle.promise }
  function finish() {
    emit('turn/end', { turn: 1 })
    agent.status = 'idle'
    idle.resolve()
  }
  class Loop {
    name = 'agentLoop'
    createAgent() { agents.set(agent.id, agent); return { agent } }
    resume() { throw new Error('no new agent expected') }
  }
  const loop = new Loop()
  const nativeOwner = Object.create({ emit() {} })
  nativeOwner.fiber = {}
  const services = {
    agentLoop: loop, sessionController: { ctx: nativeOwner },
    sessionPersistence: { name: 'session-persistence-jsonl', open() {}, stat: () => ({ location: { path: process.execPath } }),
      encodeMaterialization() {}, list: () => [] },
  }
  const ctx = {
    agents, sessionQuery: { observeSession: async () => ({
      header: session.header, events: events.slice(), inheritedEventCount: 0, [Symbol.dispose]() {},
    }) }, get: name => services[name], on: () => () => {}, effect() {},
    workspaceRegistry: { archivedSessionIds: [] }, sessions: { get: id => agents.get(id)?.session },
    waterfall: async () => agent.status === 'running' ? [{ kind: 'turn' }] : [],
  }
  const owner = createStockOwner(ctx)
  t.after(() => owner.close())
  await loop.createAgent(nativeOwner, { sessionId: agent.id })
  const request = { sessionId: agent.id, turnId: 'B', revision: 0, requestId: randomUUID() }
  return { request, agent, owner, ctx, finish, enteredStop, appendPrompt, emit }
}

test('begin interrupts once, waits for convergence and remembers the click across another window', async t => {
  const { request, agent, owner, finish, enteredStop } = await conversation(t)
  const first = owner.begin(request)
  assert.equal(owner.begin(request), first)
  await enteredStop.promise
  await assert.rejects(async () => owner.begin({ ...request, requestId: randomUUID() }), { code: 'session-changing' })
  finish()
  const ready = await first
  assert.equal(ready.interrupted, true)
  assert.deepEqual(ready.impact, [])
  assert.match(ready.impactRevision, /^[a-f0-9]{64}$/)
  const another = await owner.begin({ ...request, requestId: randomUUID() })
  assert.equal(another.interrupted, false)
  assert.deepEqual(await owner.begin(request), ready)
  assert.equal(agent.stops, 1)
})

test('independent work denies interruption and a natural finish during preflight keeps the answer', async t => {
  const { request, agent, owner, ctx, finish } = await conversation(t)
  ctx.waterfall = async () => [{ kind: 'job' }]
  await assert.rejects(owner.begin(request), { code: 'stock-activity' })
  ctx.waterfall = async () => {
    if (agent.status === 'running') finish()
    return []
  }
  assert.equal((await owner.begin(request)).interrupted, false)
  assert.equal(agent.stops, 0)
})

test('an input accepted while the interrupted turn drains is preserved and invalidates the edit', async t => {
  const { request, agent, owner, finish, enteredStop, appendPrompt } = await conversation(t)
  const first = owner.begin(request)
  await enteredStop.promise
  appendPrompt('C')
  finish()
  await assert.rejects(first, { code: 'stale-submission', interrupted: true })
  await assert.rejects(owner.begin(request), { code: 'stale-submission', interrupted: true })
  assert.equal(agent.stops, 1)
})

test('commit rejects a same-length edited journal before detaching the old native writer', async t => {
  const { request, owner, agent, ctx, finish } = await conversation(t)
  finish()
  const ready = await owner.begin(request)
  const head = agent.session.snapshotEvents().at(-1)
  head.data.reason = { kind: 'aborted', reason: { kind: 'user' } }
  await assert.rejects(commitLatest(ctx, { ...request, text: 'corrected', impactRevision: ready.impactRevision }, owner),
    { code: 'impact-changed' })
  assert.equal(ctx.agents.get(agent.id), agent)
  assert.equal(agent.stops, 0)
})

test('a previous worker’s late report in the same root turn prevents stopping that turn', async t => {
  const { request, owner, agent, ctx, emit } = await conversation(t)
  const report = { id: 'prior-report', content: [{ type: 'text', text: 'older job done' }],
    source: { kind: 'subagent-settled', senderSessionId: 'old-worker' } }
  emit('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [report] })
  emit('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
  emit('user/message', report, { surfaceOp: 'append' })
  const { point } = await readLatest(ctx, request, owner)
  assert.equal(point.canDraft, true)
  assert.equal(point.canInterrupt, false)
  assert.equal(point.editable, false)
  assert.deepEqual(point.blockedChild, { id: 'old-worker', name: 'old-worker' })
  await assert.rejects(owner.begin(request), { code: 'stock-child-history', blockedChild: { id: 'old-worker', name: 'old-worker' } })
  assert.equal(agent.stops, 0)
})

test('a known unsupported external catalog refuses before stopping otherwise eligible root work', async t => {
  const { request, owner, agent, emit } = await conversation(t)
  emit('subagent/catalog', { version: 3, mode: 'external', childId: 'remote', name: 'lookup' })
  await assert.rejects(owner.begin(request), { code: 'stock-child-history', blockedChild: { id: 'remote', name: 'lookup' } })
  assert.equal(agent.stops, 0)
})

test('a native Stop that is still unwinding owns the interruption; an immediate Escape must not rerun the prompt', async t => {
  const { owner, request, agent, finish } = await conversation(t)
  agent.phase.abort.abort({ kind: 'user' })
  const preparing = owner.begin(request)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(agent.status, 'running')
  assert.equal(agent.stops, 0)
  finish()
  assert.equal((await preparing).interrupted, false)
})

test('latest and begin agree when a cut would discard inherited history', async t => {
  const { owner, request, ctx, agent, finish } = await conversation(t)
  finish()
  agent.session.inheritedEventCount = 1
  const observe = ctx.sessionQuery.observeSession
  ctx.sessionQuery.observeSession = async id => ({ ...await observe(id), inheritedEventCount: 1 })
  const { point } = await readLatest(ctx, request, owner)
  assert.equal(point.editable, false)
  assert.equal(point.canInterrupt, false)
  assert.equal(point.canDraft, false)
  assert.equal(point.reasonCode, 'invalid-cut')
  await assert.rejects(owner.begin(request), { code: point.reasonCode })
  assert.equal(agent.stops, 0)
})

test('two user messages read in one step cannot interrupt or rewind that shared work', async t => {
  const { owner, request, ctx, emit, agent, finish } = await conversation(t)
  const followup = { id: 'steer', source: { kind: 'user' }, content: [{ type: 'text', text: 'follow-up' }] }
  const revision = agent.session.snapshotEvents().length
  emit('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [followup] })
  emit('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
  emit('user/message', followup, { surfaceOp: 'append' })
  const target = { ...request, turnId: followup.id, revision }
  async function check() {
    const { point } = await readLatest(ctx, target, owner)
    assert.equal(point.editable, false)
    assert.equal(point.canInterrupt, false)
    assert.equal(point.reasonCode, 'shared-step')
    await assert.rejects(owner.begin(target), { code: point.reasonCode })
  }
  await check()
  finish()
  await check()
  assert.equal(agent.stops, 0)
})

test('a completed steer cannot discard the late settlement of a retained background job', async t => {
  const { owner, request, ctx, emit, agent, finish } = await conversation(t)
  const followup = { id: 'steer', source: { kind: 'user' }, content: [{ type: 'text', text: 'follow-up' }] }
  emit('step/start', { turn: 1, step: 1 })
  emit('job/registered', { jobId: 'from-before-the-steer' })
  emit('step/end', { turn: 1, step: 1 })
  const target = { ...request, turnId: followup.id, revision: agent.session.snapshotEvents().length }
  emit('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [followup] })
  emit('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [], removedCount: 1 })
  emit('step/start', { turn: 1, step: 2 })
  emit('user/message', followup, { surfaceOp: 'append' })
  emit('job/settled', { jobId: 'from-before-the-steer' })
  emit('step/end', { turn: 1, step: 2 })
  finish()
  const { point } = await readLatest(ctx, target, owner)
  assert.equal(point.editable, false)
  assert.equal(point.reasonCode, 'overlapping-job')
  await assert.rejects(owner.begin(target), { code: point.reasonCode })
})
