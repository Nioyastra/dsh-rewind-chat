import assert from 'node:assert/strict'
import { test } from 'node:test'
import { latestSubmission } from '../lib/latest.js'
import { watchStockActiveTree } from '../lib/stock-child-stop.js'

function setup(options) {
  const callbacks = new Map()
  const agents = new Map()
  const disposed = []
  const root = agent('root')
  function agent(id, origin) {
    const rows = []
    const session = { id, header: { id, origin }, snapshotEvents: () => rows }
    const instance = { id, session, status: 'running', phase: { kind: 'running', abort: new AbortController() }, inbox: { hasPending: false } }
    agents.set(id, instance)
    return instance
  }
  function append(agent, type, data, surfaceOp) {
    const rows = agent.session.snapshotEvents()
    const event = { seq: rows.length, type, data, surfaceOp }
    rows.push(event)
    callbacks.get('session/event')?.(agent.session, event)
  }
  function insert(agent, id, source) {
    const msg = { id, source, content: [{ type: 'text', text: id }] }
    append(agent, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [msg] })
    return msg
  }
  function begin(id, turn) {
    const message = insert(root, id, { kind: 'user' })
    append(root, 'turn/start', { turn })
    append(root, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    append(root, 'user/message', message, 'append')
    return latestSubmission(root.session.snapshotEvents())
  }
  class Manager {
    notifications = []
    resident = new Map()
    materializations = new Set()
    ctx = { agents }
    rootOf() { return root }
    closingTeardownFor() {}
    startLocal(spec, start) { return this.trackStartup(root, spec.signal, start) }
    trackStartup(root, signal, start) {
      const done = Promise.withResolvers()
      const item = { root, controller: new AbortController(), settled: done.promise }
      this.materializations.add(item)
      return start(AbortSignal.any([signal, item.controller.signal])).finally(() => {
        this.materializations.delete(item)
        done.resolve()
      })
    }
    async dispose(item) {
      disposed.push(item)
      this.resident.delete(item.childId)
      this.notifySettlement(item)
      callbacks.get('subagent/end')({ id: item.childId, runId: item.runId })
    }
    notifySettlement(item) {
      this.notifications.push({ run: item, passive: this.closingTeardownFor(item.root) !== undefined })
      insert(root, item.runId + '-ended', { kind: 'subagent-settled', senderSessionId: item.childId })
    }
  }
  const manager = new Manager()
  const ctx = { agents, get: () => ({ manager }),
    on(name, fn) { callbacks.set(name, fn); return () => callbacks.delete(name) } }
  const tracker = watchStockActiveTree(ctx, options)
  const dispatch = (caller, name, fn) => callbacks.get('tools/execute')({ agent: caller, name }, fn)
  let serial = 0
  async function spawn(caller, id, reuse = false) {
    const child = agent(id, 'subagent')
    await dispatch(caller, reuse ? 'send_message' : 'subagent_fork', async () => {
      const run = { runId: String(++serial), root, childId: id, kind: 'local', handle: { agent: child }, outputStart: 0 }
      manager.resident.set(id, run)
      callbacks.get('subagent/start')({ id, local: true, parentSessionId: caller.id, runId: run.runId })
      insert(child, 'child-task', reuse ? { kind: 'agent-message', senderSessionId: caller.id } : { kind: 'user' })
    })
    return child
  }
  const preparing = (point, cp) => tracker.prepare(root, point, cp)
  return { root, manager, begin, append, insert, tracker, preparing, dispatch, disposed, spawn }
}

test('stop sends every captured generation its signal, joins startup and recognizes only their settlement ids', async () => {
  const h = setup()
  const point = h.begin('B', 1)
  const child = await h.spawn(h.root, 'worker')
  await h.spawn(child, 'grandchild')
  const ready = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const creating = h.dispatch(child, 'subagent_fork', () => h.manager.startLocal({ parent: child, signal: new AbortController().signal },
    async signal => { ready.resolve(); await new Promise(resolve => signal.addEventListener('abort', resolve)); stopped.resolve() }))
  await ready.promise
  const plan = h.preparing(point)
  let rootCalls = 0
  await plan.settle(() => { rootCalls++ })
  await Promise.all([stopped.promise, creating])
  assert.equal(rootCalls, 1)
  assert.deepEqual([...plan.childIds], ['worker', 'grandchild'])
  assert.deepEqual([...plan.settlementIds], ['1-ended', '2-ended'])
  assert.deepEqual(h.disposed.map(run => run.childId), ['worker', 'grandchild'])
  assert.equal(Object.hasOwn(h.manager, 'closingTeardownFor'), false)
  h.tracker.close()
  assert.equal(Object.hasOwn(h.manager, 'startLocal'), false)
  assert.equal(Object.hasOwn(h.manager, 'notifySettlement'), false)
})

test('independent human work, competing generation, old root input, and unowned pending startup never receive a stop', async () => {
  const h = setup()
  const point = h.begin('A', 1)
  const child = await h.spawn(h.root, 'worker')
  const original = h.preparing(point)
  // The same child id has been cold-resumed since this plan was computed.
  await h.spawn(h.root, 'worker')
  await assert.rejects(original.settle(() => assert.fail()), { code: 'stock-activity' })
  const current = h.manager.resident.get('worker').handle.agent
  h.insert(current, 'direct-human', { kind: 'user', rpcId: 'browser' })
  assert.throws(() => h.preparing(point), { code: 'stock-child-history', blockedChild: { id: 'worker', name: 'worker' } })
  assert.equal(h.disposed.length, 0)
  h.manager.resident.clear()
  const stale = h.preparing(point)
  h.append(h.root, 'turn/end', { turn: 1 })
  h.begin('B', 2)
  await assert.rejects(stale.settle(() => assert.fail()), { code: 'stock-activity' })
  const unowned = { root: h.root }
  h.manager.materializations.add(unowned)
  assert.throws(() => h.preparing(latestSubmission(h.root.session.snapshotEvents())), { code: 'stock-child-history' })
  assert.equal(h.manager.materializations.has(unowned), true)
  assert.notEqual(current, child)
  h.tracker.close()
})

test('cold reuse must have a verified idle checkpoint for the same message revision', async () => {
  const h = setup()
  const point = h.begin('B', 1)
  await h.spawn(h.root, 'previous-worker', true)
  const cp = { rootId: h.root.id, turnId: point.turnId, revision: point.revision, children: new Map([['previous-worker', 10]]) }
  assert.throws(() => h.preparing(point), { code: 'stock-child-history' })
  assert.throws(() => h.preparing(point, { ...cp, revision: cp.revision + 1 }), { code: 'stock-child-history' })
  assert.equal(h.preparing(point, cp).interrupted, true)
  h.tracker.close()
})

test('timeout opens admission and never sends a second stop to a later activation', async () => {
  const h = setup({ timeoutMs: 5 })
  const point = h.begin('B', 1)
  await h.spawn(h.root, 'worker')
  const first = h.manager.resident.get('worker')
  const pending = Promise.withResolvers()
  h.manager.dispose = run => { h.disposed.push(run); return pending.promise }
  await assert.rejects(h.preparing(point).settle(() => {}), { code: 'stop-timeout' })
  assert.equal(Object.hasOwn(h.manager, 'closingTeardownFor'), false)
  await h.spawn(h.root, 'worker')
  const replacement = h.manager.resident.get('worker')
  h.manager.notifySettlement(first)
  h.manager.notifySettlement(replacement)
  assert.deepEqual(h.manager.notifications, [{ run: first, passive: true }, { run: replacement, passive: false }])
  assert.deepEqual([...h.tracker.knownSettlementIds(h.root, point)], ['1-ended'])
  assert.equal(h.tracker.knownSettlementIds(h.root, { ...point, revision: point.revision + 1 }).size, 0)
  assert.equal(Object.hasOwn(h.manager, 'closingTeardownFor'), false)
  pending.resolve()
  await Promise.resolve()
  assert.deepEqual(h.disposed, [first])
  h.tracker.close()
})

test('a PTC reminder can accompany a reused worker but cannot authorize a stop by itself', async () => {
  const h = setup()
  const point = h.begin('B', 1)
  const reminder = { id: 'context', source: { kind: 'ptc-mode' } }
  h.append(h.root, 'user/message', reminder, 'append')
  await h.spawn(h.root, 'worker', true)
  const checkpoint = { rootId: 'root', turnId: point.turnId, revision: point.revision, children: new Map([['worker', 1]]) }
  assert.equal(h.preparing(point, checkpoint).interrupted, true)
  h.append(h.root, 'turn/end', { turn: 1 })
  h.append(h.root, 'turn/start', { turn: 2 })
  h.append(h.root, 'user/message', reminder, 'append')
  assert.equal(h.tracker.isRootTurnOwned(h.root, point), false)
  h.tracker.close()
})

test('Desktop context is carried with the request, and subsequent root turns accept only observed worker input', async () => {
  const h = setup()
  const point = h.begin('B', 1)
  for (const kind of ['runtime-context', 'time-context', 'skill-catalog', 'ptc-mode']) {
    h.append(h.root, 'user/message', { id: kind, source: { kind } }, 'append')
  }
  assert.equal(h.tracker.isRootTurnOwned(h.root, point), true)
  await h.spawn(h.root, 'worker')
  assert.equal(h.preparing(point).interrupted, true)
  h.append(h.root, 'turn/end', { turn: 1 })
  await h.manager.dispose(h.manager.resident.get('worker'))
  const notice = h.root.session.snapshotEvents().at(-1).data.inserted[0]
  h.append(h.root, 'turn/start', { turn: 2 })
  h.append(h.root, 'user/message', notice, 'append')
  assert.equal(h.tracker.isRootTurnOwned(h.root, point), true)
  // Matching senderSessionId does not prove a late notice belongs to B.
  h.append(h.root, 'user/message', { ...notice, id: 'unobserved-old-result' }, 'append')
  assert.equal(h.tracker.isRootTurnOwned(h.root, point), false)
  h.tracker.close()
})

test('already closing and naturally idle final flushes complete without interrupting or suppressing normal delivery', async () => {
  for (const closing of [true, false]) {
    const h = setup()
    const point = h.begin('B', 1)
    const child = await h.spawn(h.root, 'worker')
    const run = h.manager.resident.get('worker')
    const flushed = Promise.withResolvers()
    run.result = flushed
    run.closing = closing ? flushed.promise : undefined
    h.root.status = child.status = 'idle'
    const plan = h.preparing(point)
    assert.equal(plan.interrupted, false)
    assert.equal(plan.waiting, true)
    const wait = plan.settle(() => assert.fail('natural completion must not send a stop'))
    await Promise.resolve()
    assert.equal(Object.hasOwn(h.manager, 'closingTeardownFor'), false)
    h.manager.notifySettlement(run)
    flushed.resolve()
    await wait
    assert.deepEqual(h.disposed, [])
    assert.deepEqual(h.manager.notifications, [{ run, passive: false }])
    h.tracker.close()
  }
})

test('external and independently initiated pending creation are excluded even while a known delegate tool runs', async () => {
  const h = setup()
  const point = h.begin('B', 1)
  const ready = Promise.withResolvers()
  const release = Promise.withResolvers()
  const controller = new AbortController()
  // External providers reserve native startup through the external path,
  // bypassing startLocal even for an otherwise standard delegation tool.
  const done = h.dispatch(h.root, 'subagent', () => h.manager.trackStartup(h.root, controller.signal,
    async signal => { ready.resolve(signal); await release.promise }))
  const signal = await ready.promise
  assert.throws(() => h.preparing(point), { code: 'stock-child-history' })
  assert.equal(signal.aborted, false)
  release.resolve()
  await done
  h.tracker.close()
})

test('a worker already interrupted by native Stop keeps its own settlement and parked inbox', async () => {
  const h = setup()
  const point = h.begin('B', 1)
  const child = await h.spawn(h.root, 'worker')
  const run = h.manager.resident.get('worker')
  run.result = Promise.withResolvers()
  h.root.status = 'idle'
  child.phase.abort.abort({ kind: 'user' })
  child.inbox.hasPending = true
  const plan = h.preparing(point)
  assert.equal(plan.interrupted, false)
  assert.equal(plan.waiting, true)
  const waiting = plan.settle(() => assert.fail('native Stop already aborted this worker'))
  assert.equal(Object.hasOwn(h.manager, 'closingTeardownFor'), false)
  h.manager.notifySettlement(run)
  run.result.resolve()
  await waiting
  assert.deepEqual(h.disposed, [])
  assert.deepEqual(h.manager.notifications, [{ run, passive: false }])
  h.tracker.close()
})
