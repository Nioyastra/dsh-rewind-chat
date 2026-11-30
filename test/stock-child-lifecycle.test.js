import assert from 'node:assert/strict'
import test from 'node:test'
import { assertStockTreeIdle, withStockTreeFence } from '../lib/stock-child-lifecycle.js'

function setup() {
  const live = new Map(['a', 'b'].map(id => [id, { id }]))
  class Manager {
    ctx = { agents: live }
    resident = new Map()
    materializations = new Set()
    closing = new Set()
    rootOf(agent) {
      if (live.get(agent.id) !== agent) throw Error('stale agent')
      return agent
    }
    closingTeardownFor(agent) {
      const root = this.rootOf(agent)
      return this.closing.has(root) ? root : undefined
    }
  }
  const manager = new Manager()
  return { ctx: { get: () => ({ manager }) }, manager, live }
}

test('tree fence does not interrupt parked, running, or materializing work', async () => {
  const { ctx, manager, live } = setup()
  const pending = { root: live.get('a') }
  manager.materializations.add(pending)
  assert.throws(() => assertStockTreeIdle(ctx, 'a'), { code: 'stock-activity' })
  assertStockTreeIdle(ctx, 'b')
  manager.materializations.clear()
  manager.resident.set('child', pending)
  await assert.rejects(withStockTreeFence(ctx, 'a', () => assert.fail('entered busy tree')), { code: 'stock-activity' })
  assert.equal(manager.resident.get('child'), pending)
})

test('independent root fences survive overlap and failures without reopening a native drain', async () => {
  const { ctx, manager, live } = setup()
  const a = live.get('a'), b = live.get('b')
  const gateA = Promise.withResolvers(), gateB = Promise.withResolvers()
  const first = withStockTreeFence(ctx, 'a', () => gateA.promise)
  assert.equal(manager.closingTeardownFor(a), a)
  assert.equal(manager.closingTeardownFor(b), undefined)
  const second = withStockTreeFence(ctx, 'b', () => gateB.promise)
  manager.closing.add(b)
  gateA.reject(Error('preparation failed'))
  await assert.rejects(first, /preparation failed/)
  assert.equal(manager.closingTeardownFor(a), undefined)
  assert.equal(manager.closingTeardownFor(b), b)
  gateB.resolve()
  await second
  assert.equal(Object.hasOwn(manager, 'closingTeardownFor'), false)
  assert.equal(manager.closingTeardownFor(b), b)
})

test('obsolete senders cannot deliver after replacement and new root can immediately delegate', async () => {
  const { ctx, manager, live } = setup()
  const old = live.get('a')
  await withStockTreeFence(ctx, 'a', () => {
    live.set('a', { id: 'a' })
    assert.throws(() => manager.closingTeardownFor(old), /stale agent/)
    assert.equal(manager.closingTeardownFor(live.get('a')), undefined)
  })
})
