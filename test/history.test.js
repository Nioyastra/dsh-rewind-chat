import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPrefix, indexHistory } from '../lib/history.js'

function input(id, kind = 'user', content = [{ type: 'text', text: id }]) {
  return { id, role: 'user', source: { kind }, content }
}

const splice = (inserted, start = 0, removedCount = 0, target = 'next-turn') => ({
  type: 'agent/inbox/spliced', data: { inserted, start, removedCount, target },
})
const start = turn => ({ type: 'turn/start', data: { turn } })
const end = turn => ({ type: 'turn/end', data: { turn } })
const append = message => ({ type: 'user/message', surfaceOp: 'append', data: message })
const log = (...events) => events.map((event, seq) => ({ ...event, seq, time: seq }))
const a = input('keep-a')
const b = input('discard-b')
const c = input('discard-c')

test('rewinding queued B keeps completed A, with original offsets and no future deposits', () => {
  const events = log(splice([a]), start(1), splice([], 0, 1), append(a),
    splice([b, c]), end(1), start(2), splice([], 0, 1), append(b), end(2))
  const original = structuredClone(events)
  const [first, second] = indexHistory(events)
  assert.equal(first.length, 0)
  assert.equal(second.length, 6)
  const kept = cleanPrefix(events, second.length)
  assert.deepEqual(kept.map(e => e.seq), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(kept[4].data.inserted, [])
  assert.deepEqual(kept[3].data, a)
  assert.deepEqual(events, original)
})

test('adjusts mixed queue insert, replacement, removal and independent next-step coordinates', () => {
  const helper = input('delivered-helper', 'subagent')
  const events = log(splice([b, a]), splice([c], 0, 1), splice([helper], 0, 0, 'next-step'),
    splice([], 1, 1), splice([], 0, 1, 'next-step'), append(a), append(helper), splice([], 0, 1))
  const kept = cleanPrefix(events, events.length)
  assert.deepEqual(kept[0].data.inserted, [a])
  assert.equal(kept[1].data.removedCount, 0)
  assert.equal(kept[3].data.start, 0)
  assert.deepEqual(kept[4], events[4])
  assert.equal(kept[7].data.removedCount, 0)
  for (const omitted of [b, c]) assert.ok(!JSON.stringify(kept).includes(omitted.id))
})

test('attachments and steering support whole-turn rewind and require a fresh draft', () => {
  const image = input('image', 'user', [{ type: 'image', source: {} }])
  const log1 = log(splice([image]), start(1), splice([], 0, 1), append(image), end(1))
  const log2 = log(splice([a]), start(1), append(a), append(b), end(1))
  for (const events of [log1, log2]) {
    const [{ point }] = indexHistory(events)
    assert.equal(point.rewindable, true)
    assert.equal(point.editable, false)
    assert.ok(point.editReason)
  }
})

test('ignores compaction replacements and runtime user-role messages, blocks an unfinished turn', () => {
  const events = log(splice([a]), start(1), append(input('system-reminder', 'time-context')),
    append(a), { ...append(a), surfaceOp: 'replace' })
  const [{ point }] = indexHistory(events)
  assert.equal(point.turnId, a.id)
  assert.equal(point.rewindable, false)
})

test('cannot mistake a steered-only message for the original prompt', () => {
  const events = log(start(1), splice([a], 0, 0, 'next-step'), append(a), end(1))
  assert.equal(indexHistory(events)[0].point.rewindable, false)
})

test('rejects a missing event, invalid splice and an inconsistent duplicate delivery', () => {
  assert.throws(() => indexHistory([{ ...start(1), seq: 2 }]), { status: 409 })
  assert.throws(() => cleanPrefix(log(splice([], 1)), 1), { status: 409 })
  assert.throws(() => indexHistory(log(start(1), append(a), append(a), end(1))), { status: 409 })
})

test('earlier chat settings survive a first-turn rewind', () => {
  const events = log({ type: 'permission/preset', data: { preset: 'workspace-write' } },
    splice([a]), start(1), splice([], 0, 1), append(a), end(1))
  const [{ length }] = indexHistory(events)
  assert.deepEqual(cleanPrefix(events, length), [events[0]])
})

test('retains only the delivered revision of an earlier edited queue item with the same ID', () => {
  const older = { ...a, content: [{ type: 'text', text: 'never-delivered-draft' }] }
  const events = log(splice([older]), splice([a], 0, 1), start(1), splice([], 0, 1), append(a), end(1))
  const kept = cleanPrefix(events, events.length)
  assert.ok(!JSON.stringify(kept).includes('never-delivered-draft'))
  assert.deepEqual(kept[1].data.inserted, [a])
  assert.deepEqual(kept[4].data, a)
})

test('declines a history with an earlier in-place rewind before exposing withdrawn turns', () => {
  const marker = input('marker', 'dsh-rewind')
  const events = log(splice([a]), start(1), append(a), end(1), { ...append(marker), surfaceOp: { replace: [2] } })
  assert.throws(() => indexHistory(events), { status: 409 })
})

test('an input queued mid-compaction rewinds to before the uncommitted command', () => {
  const command = { type: 'command/run', data: { name: 'compact', commandId: 'cmd-1' } }
  const begin = { type: 'compaction/start', data: { turn: null, compactionId: 'compact-1' } }
  const events = log(splice([a]), start(1), splice([], 0, 1), append(a), end(1), command, begin, splice([b]))
  assert.deepEqual(cleanPrefix(events, events.length), events.slice(0, 5))
})

test('rejects an unfinished inherited compaction if cutting it would discard a completed turn', () => {
  const begin = { type: 'compaction/start', data: { turn: null, compactionId: 'compact-1' } }
  const events = log(begin, start(1), append(a), end(1))
  assert.throws(() => cleanPrefix(events, events.length), { status: 409 })
})
