import assert from 'node:assert/strict'
import test from 'node:test'
import { planStockChildren } from '../lib/stock-child-plan.js'

const event = (type, data = {}) => ({ type, data })
const message = (id, kind, text, info) => ({
  id, role: 'user', source: { kind, ...info }, content: [{ type: 'text', text }],
})
const catalog = id => event('subagent/catalog', { childId: id, childCreatedAt: 1, version: 3, mode: 'continuable', name: id })
const insert = msg => event('agent/inbox/spliced', { target: 'next-turn', inserted: [msg], start: 0 })
const task = (msg, turn) => [
  insert(msg), event('turn/start', { turn }), event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
  { ...event('user/message', msg), surfaceOp: 'append' }, event('turn/end', { turn }),
]
const send = (id, text) => [
  event('tool/call', { turn: 1, step: 1, callId: id, name: 'send_message', arguments: JSON.stringify({ agent: 'child', message: text }) }),
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: id, isError: false } }),
]
const source = (id, parent, rows, inherited = 0) => ({
  header: { id, createdAt: 1, ...(parent && { origin: 'subagent', parentSession: parent }) }, inheritedEventCount: inherited,
  events: rows.map((row, seq) => ({ ...row, seq })),
})
const notice = id => message(id, 'subagent-settled', 'same displayed result', { senderSessionId: 'child' })
const initial = message('initial', 'user', 'A')
const relayed = (id, text) => ({
  ...message(id, 'agent-message', text, { senderSessionId: 'root' }),
  content: [{ type: 'text', text: 'Agent lead sent a message: ' }, { type: 'text', text }],
})
const rootB = message('root-b', 'user', 'B', { rpcId: 'B' })
const rootA = message('root-a', 'user', 'A', { rpcId: 'A' })
const descriptor = event('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'fork' })
const worker = (...rows) => source('child', 'root', [descriptor, ...task(initial, 1), ...rows])
const family = (rootRows, child, others = []) => new Map([['root', source('root', null, rootRows)], ['child', child], ...others])
const rejected = (rootCut, sources, checkpoint) => assert.throws(() => planStockChildren('root', rootCut, sources, checkpoint), { code: 'stock-child-history' })
const retained = [...task(rootA, 1), catalog('child'), ...task(notice('notice-a'), 2)]

test('0.4 closes an inherited fork turn before the child starts, keeping physical offsets', () => {
  const fork = (turn, kind = 'forked', inherited = true) => source('child', 'root', [
    event('turn/start', { turn: 3 }), event('environment/change'),
    event('session/end-seed', { inherited }), event('turn/end', { turn, reason: { kind } }),
    descriptor, ...task(initial, 4), ...task(relayed('relay-b', 'B'), 5),
  ], 2)
  const rows = [...retained, ...task(rootB, 3), ...send('S', 'B'), ...task(notice('notice-b'), 4)]
  const plan = planStockChildren('root', retained.length, family(rows, fork(3)))
  assert.deepEqual(plan.get('child'), { action: 'rewind', length: 10 })
  for (const child of [fork(2), fork(3, 'aborted'), fork(3, 'forked', false)]) {
    rejected(retained.length, family(rows, child))
  }
})

test('retrospective evidence keeps a settled A child and rewinds a later separate B message, without reading clocks', () => {
  const cut = retained.length
  const old = worker()
  let sources = family([...retained, ...task(rootB, 3)], old)
  assert.deepEqual(planStockChildren('root', cut, sources).get('child'), { action: 'keep' })
  sources = family([...retained, ...task(rootB, 3), ...send('S', 'B'), ...task(notice('notice-b'), 4)],
    worker(...task(relayed('relay-b', 'B'), 2)))
  assert.deepEqual(planStockChildren('root', cut, sources).get('child'), { action: 'rewind', length: old.events.length })
})

test('descendants born in the withdrawn subtree are all removed, own catalog ignores inherited rows', () => {
  const rootRows = [...task(rootA, 1), ...task(rootB, 2), catalog('child')]
  const childRows = [catalog('unrelated-copy'), descriptor, ...task(initial, 1), catalog('grand')]
  const grand = source('grand', 'child', [descriptor, ...task(initial, 1)])
  const sources = family(rootRows, source('child', 'root', childRows, 1), [['grand', grand]])
  assert.deepEqual([...planStockChildren('root', 5, sources).values()], [{ action: 'remove' }, { action: 'remove' }])
})

test('0.3 creation settings belong to a new child, later settings remain independent', () => {
  const rootRows = [...task(rootA, 1), ...task(rootB, 2), catalog('child')]
  const model = event('model/selection', { provider: 'local', model: 'default' })
  const settings = [event('agent-preset/selected', { agentPreset: 'standard' }), descriptor, model]
  const make = (...extra) => family(rootRows, source('child', 'root', [...settings, ...task(initial, 1), ...extra]))
  assert.deepEqual(planStockChildren('root', 5, make()).get('child'), { action: 'remove' })
  rejected(5, make(model))
  rejected(5, make(event('workspace-root/change', { cwd: '/elsewhere' })))
})

test('0.3 cold inference accepts the first relay only from the recorded parent', () => {
  const rootRows = [...retained, ...task(rootB, 3), ...send('S', 'B'), ...task(notice('notice-b'), 4)]
  function make(senderSessionId) {
    const first = message('initial', 'agent-message', 'A', { form: 'relay', senderSessionId })
    return family(rootRows, source('child', 'root', [descriptor, ...task(first, 1), ...task(relayed('relay-b', 'B'), 2)]))
  }
  assert.deepEqual(planStockChildren('root', retained.length, make('root')).get('child'),
    { action: 'rewind', length: worker().events.length })
  rejected(retained.length, make('someone-else'))
})

test('never lose an earlier completion arriving after B, even when both child replies display the same text', () => {
  const a = [...task(rootA, 1), catalog('child')]
  const sources = family([...a, ...task(rootB, 2), ...task(notice('notice-a'), 3)], worker())
  rejected(a.length, sources)
})

test('identical relays on both sides need an exact checkpoint; do not guess by text, timestamps or ordering', () => {
  const a = [...retained, ...send('S1', 'repeat'), ...task(notice('notice-a2'), 3)]
  const before = worker(...task(relayed('before', 'repeat'), 2))
  const sources = family([...a, ...task(rootB, 4), ...send('S2', 'repeat'), ...task(notice('notice-b'), 5)],
    worker(...task(relayed('before', 'repeat'), 2), ...task(relayed('after', 'repeat'), 3)))
  rejected(a.length, sources)
  assert.deepEqual(planStockChildren('root', a.length, sources,
    { rootId: 'root', turnId: 'root-b', children: new Map([['child', before.events.length]]) }).get('child'),
    { action: 'rewind', length: before.events.length })
})

test('checkpoint refuses independent human prompts, settings, incomplete prefixes and missing physical family members', () => {
  const cut = retained.length
  const checkpoint = { rootId: 'root', turnId: 'root-b', children: new Map([['child', worker().events.length]]) }
  const make = child => family([...retained, ...task(rootB, 3)], child)
  rejected(cut, make(worker(...task(message('direct', 'user', 'Independent', { rpcId: 'human' }), 2))), checkpoint)
  rejected(cut, make(worker(event('permission/preset', { preset: 'read-only' }))), checkpoint)
  rejected(cut, make(worker(event('turn/start', { turn: 2 }))), checkpoint)
  const orphan = make(worker())
  orphan.set('orphan', source('orphan', 'root', []))
  rejected(cut, orphan, checkpoint)
  const missing = make(worker())
  missing.delete('child')
  rejected(cut, missing, checkpoint)
})

test('refuses external, team and mismatched child lineage', () => {
  const sources = family([...retained, ...task(rootB, 3)], worker())
  sources.get('child').header.parentSession = 'elsewhere'
  rejected(retained.length, sources)
  rejected(0, family([event('team/member'), catalog('child')], worker()))
  rejected(0, family([event('subagent/catalog', { ...catalog('child').data, mode: 'external' })], worker()))
})

test('one child activation consuming both A and B cannot be split using one settlement', () => {
  const a = [...task(rootA, 1), catalog('child')]
  const b = relayed('second', 'B')
  const busy = source('child', 'root', [descriptor, ...task(initial, 1).slice(0, -1),
    insert(b), event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    { ...event('user/message', b), surfaceOp: 'append' }, event('turn/end', { turn: 1 })])
  const sources = family([...a, ...task(rootB, 2), ...send('S', 'B'), ...task(notice('notice-only'), 3)], busy)
  rejected(a.length, sources)
})

test('a verified checkpoint rewinds a preexisting nested child without rewriting the unchanged intermediate parent', () => {
  const oldChild = worker(catalog('grand'))
  const oldGrand = source('grand', 'child', [descriptor, ...task(initial, 1)])
  const grand = source('grand', 'child', [descriptor, ...task(initial, 1), ...task(relayed('relay-b', 'B'), 2)])
  const sources = family([...retained, ...task(rootB, 3)], oldChild, [['grand', grand]])
  const plan = planStockChildren('root', retained.length, sources, {
    rootId: 'root', turnId: 'root-b', children: new Map([['child', oldChild.events.length], ['grand', oldGrand.events.length]]),
  })
  assert.deepEqual(plan.get('child'), { action: 'keep' })
  assert.deepEqual(plan.get('grand'), { action: 'rewind', length: oldGrand.events.length })
  rejected(retained.length, sources)
})
