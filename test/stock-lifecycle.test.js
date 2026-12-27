import test from 'node:test'
import assert from 'node:assert/strict'
import { installStockLifecycle } from '../lib/stock-lifecycle.js'
import { assertStockEligible } from '../lib/stock-eligibility.js'

function fixture() {
  const agents = new Map()
  const entered = []
  const disposed = []
  const notices = []
  class NativeSession {
    seq = 0
    header = {}
    append() { this.seq++ }
  }
  class Loop {
    name = 'agentLoop'
    createAgent(owner, { sessionId }) { return this.open(owner, sessionId) }
    resume(owner, { resumeSessionId }) { return this.open(owner, resumeSessionId) }
    open(owner, id) {
      const session = new NativeSession()
      const agent = { session, status: 'idle', inbox: { hasPending: false }, runMaintenance: fn => fn() }
      const handle = { agent, async dispose() {
        await Promise.resolve()
        nativeOwner.emit('api-session/removed', id)
        nativeOwner.emit('api-session/removed', 'unrelated')
        nativeOwner.emit('session/disposed', id)
        agents.delete(id)
        disposed.push(agent)
      } }
      entered.push(owner)
      agents.set(id, agent)
      return handle
    }
  }
  const loop = new Loop()
  const nativeOwner = Object.assign(Object.create({ emit(...args) { notices.push(args) } }), { fiber: {} })
  const ctx = { get: name => ({ agentLoop: loop, sessionController: { ctx: nativeOwner } })[name],
    agents, workspaceRegistry: { archivedSessionIds: [] }, sessions: { get: id => agents.get(id)?.session }, effect() {},
    waterfall: async (_event, _request, next) => next() }
  return { ctx, loop, entered, disposed, nativeOwner, notices }
}

test('per-instance factory retains ownership, fences old admissions, and restores inherited methods', async () => {
  const { ctx, loop, entered, disposed, nativeOwner, notices } = fixture()
  const owner = { fiber: nativeOwner.fiber }
  const old = await loop.createAgent({}, { sessionId: 'prior-to-install' })
  const lifecycle = installStockLifecycle(ctx)
  assert.equal(lifecycle.manages(old.agent), false)
  await assert.rejects(lifecycle.withExclusive('prior-to-install', () => {}),
    { status: 409, code: 'stock-foreign-agent' })
  const sdk = await loop.createAgent({ fiber: {} }, { sessionId: 'sdk-owned' })
  assert.equal(lifecycle.manages(sdk.agent), false)
  const handle = await loop.createAgent(owner, { sessionId: 'new' })
  assert.ok(lifecycle.manages(handle.agent))
  await lifecycle.withExclusive('new', async ({ dispose, resume }) => {
    await assert.rejects(loop.resume(owner, { resumeSessionId: 'new' }), { code: 'session-changing' })
    const draining = dispose()
    assert.throws(() => handle.agent.session.append({}), { code: 'session-changing' })
    await draining
    assert.equal(ctx.agents.get('new'), undefined)
    const restored = await resume({})
    assert.ok(lifecycle.manages(restored.agent))
    assert.deepEqual(disposed, [handle.agent])
    assert.deepEqual(notices, [['api-session/removed', 'unrelated'], ['session/disposed', 'new']])
    nativeOwner.emit('api-session/removed', 'new')
    assert.deepEqual(notices.at(-1), ['api-session/removed', 'new'])
    assert.equal(entered.at(-1), owner)
  })
  assert.equal(Object.hasOwn(handle.agent.session, 'append'), false)
  await lifecycle.close()
  assert.equal(Object.hasOwn(nativeOwner, 'emit'), false)
  assert.equal(Object.hasOwn(loop, 'resume'), false)
  assert.equal(Object.hasOwn(loop, 'createAgent'), false)
  assert.ok(ctx.agents.get('new'))
})

test('0.4 observes unified starts and admits only its own resume while rewinding', async () => {
  const { ctx, loop, nativeOwner, entered } = fixture()
  const kinds = []
  Object.getPrototypeOf(loop).startAgent = function (owner, request) {
    return this.open(owner, request.sessionId)
  }
  loop.factory = { start(owner, request) {
    kinds.push(request.kind)
    return loop.startAgent(owner, request)
  } }
  const lifecycle = installStockLifecycle(ctx)
  const start = (kind, owner = nativeOwner) => loop.factory.start(owner, { kind, sessionId: 'chat' })
  const original = await start('create')
  assert.ok(lifecycle.manages(original.agent))
  await lifecycle.withExclusive('chat', async ({ dispose, resume }) => {
    await dispose()
    await assert.rejects(start('resume'), { code: 'session-changing' })
    let closed = 0
    const data = { header: { id: 'chat' }, async close() { closed++ } }
    await assert.rejects(loop.factory.start(nativeOwner, { kind: 'data', data }), { code: 'session-changing' })
    assert.equal(closed, 1)
    const restored = await resume({})
    assert.ok(lifecycle.manages(restored.agent))
    assert.equal(entered.at(-1), nativeOwner)
    assert.equal(kinds.at(-1), 'resume')
  })
  const sdk = await loop.factory.start({ fiber: {} }, { kind: 'resume', sessionId: 'sdk' })
  assert.equal(lifecycle.manages(sdk.agent), false)
  await lifecycle.close()
  assert.equal(Object.hasOwn(loop, 'startAgent'), false)
})

test('cold edits resume under the native desktop owner and release failures without dropping the handle', async () => {
  const { ctx, loop, nativeOwner, entered } = fixture()
  const lifecycle = installStockLifecycle(ctx)
  await lifecycle.withExclusive('cold', async ({ resume }) => { await resume({}) })
  assert.equal(entered.at(-1), nativeOwner)
  await assert.rejects(lifecycle.withExclusive('cold', async () => { throw Error('stop') }), /stop/)
  assert.ok(lifecycle.manages(ctx.agents.get('cold')))
  const replacedByOtherPlugin = () => {}
  loop.resume = replacedByOtherPlugin
  await lifecycle.close()
  assert.equal(loop.resume, replacedByOtherPlugin)
  assert.equal(Object.hasOwn(loop, 'createAgent'), false)
})

test('refuses to replace a previously wrapped factory', () => {
  const { ctx, loop } = fixture()
  loop.resume = loop.resume.bind(loop)
  assert.equal(installStockLifecycle(ctx), undefined)
  assert.equal(Object.hasOwn(loop, 'createAgent'), false)
})

test('stock eligibility excludes even idle historical workers, pending non-user input, maintenance and external work', async () => {
  const { ctx } = fixture()
  const point = { editable: true, phase: 'completed' }
  const eligible = (events, header = {}) => assertStockEligible(ctx, 'chat', { header, events }, point)
  await eligible([])
  await assert.rejects(eligible([], { origin: 'subagent' }), { code: 'child-session' })
  await assert.rejects(eligible([{ type: 'subagent/catalog', data: { childId: 'parked' } }]), { code: 'stock-child-history' })
  await assert.rejects(eligible([{ type: 'team/task' }]), { code: 'stock-child-history' })
  await assert.rejects(eligible([{ type: 'user/message', data: { source: { kind: 'subagent-settled' } } }]),
    { code: 'stock-child-history' })
  ctx.workspaceRegistry.archivedSessionIds = ['chat']
  await assert.rejects(eligible([]), { code: 'stock-archived' })
  ctx.workspaceRegistry.archivedSessionIds = []
  await assert.rejects(eligible([{ type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{}] } }]),
    { code: 'stock-input-pending' })
  await assert.rejects(eligible([{ type: 'compaction/start' }]), { code: 'stock-activity' })
  ctx.waterfall = async () => [{ kind: 'job' }]
  await assert.rejects(eligible([]), { code: 'stock-activity' })
})

test('keep settings before the cut; refuse to discard separate user choices or worktree provenance', async () => {
  const { ctx } = fixture()
  const message = { id: 'latest', source: { kind: 'user' }, content: [{ type: 'text', text: 'old' }] }
  const turn = [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'user/message', surfaceOp: 'append', data: message },
    { type: 'turn/end', data: { turn: 1 } },
  ]
  const check = events => assertStockEligible(ctx, 'chat', { header: {}, events: events.map((e, seq) => ({ ...e, seq })) })
  for (const setting of [
    { type: 'plugin:worktree/created', data: {} }, { type: 'plugin:other/custom', data: {} },
    { type: 'session/title', data: { source: { kind: 'user' } } },
    { type: 'model/selection', data: {} }, { type: 'permission/preset', data: {} },
  ]) {
    await check([setting, ...turn])
    await assert.rejects(check([...turn, setting]), { code: 'stock-independent-change' })
  }
  await check([...turn, { type: 'session/title', data: { source: { kind: 'fallback' } } }])
})
