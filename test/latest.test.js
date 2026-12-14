import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildLatestSeed, latestSubmission } from '../lib/latest.js'

const row = (type, data = {}, surfaceOp) => ({ type, data, ...(surfaceOp && { surfaceOp }) })
const log = (...events) => events.map((event, seq) => ({ ...event, seq, time: seq }))
function message(id, text = id, kind = 'user') {
  return { id, role: 'user', source: { kind }, content: [{ type: 'text', text }] }
}
const splice = (inserted, start = 0, removedCount = 0, target = 'next-turn', outcome) =>
  row('agent/inbox/spliced', { inserted, start, removedCount, target, ...(outcome && { outcome }) })
const delivered = m => row('user/message', m, 'append')
const turnStart = turn => row('turn/start', { turn })
const turnEnd = turn => row('turn/end', { turn })
const stepStart = (turn, step) => row('step/start', { turn, step })
const stepEnd = (turn, step) => row('step/end', { turn, step })
const reply = (id, turn, step) => row('assistant/message', { turn, step, message: { id, content: [] } }, 'append')
const claim = (lane = 'next-turn', count = 1) => splice([], 0, count, lane)
const a = message('keep-A')
const b = message('discard-B')
const c = message('discard-C')
const aStart = [splice([a]), turnStart(1), claim(), stepStart(1, 1), delivered(a)]
const aEnd = [reply('A-reply', 1, 1), stepEnd(1, 1), turnEnd(1)]
const aTurn = [...aStart, ...aEnd]
const bStart = [turnStart(2), claim(), stepStart(2, 1), delivered(b)]
const bEnd = [reply('B-reply', 2, 1), stepEnd(2, 1), turnEnd(2)]

test('targets the latest admitted human through queue, claim, stream and commit', () => {
  let events = log(...aTurn, splice([b]))
  assert.equal(latestSubmission(events).phase, 'queued')
  assert.equal(latestSubmission(events).turnId, b.id)
  const revision = latestSubmission(events).revision
  for (const [tail, phase, assistantMessageId] of [
    [bStart.slice(0, 2), 'claimed'],
    [bStart, 'running'],
    [[...bStart, ...bEnd], 'completed', 'B-reply'],
  ]) {
    events = log(...aTurn, splice([b]), ...tail)
    const point = latestSubmission(events)
    assert.deepEqual([point.rewindable, point.editable, point.phase, point.assistantMessageId],
      [true, true, phase, assistantMessageId])
    assert.deepEqual(buildLatestSeed(events, b.id, revision), log(...aTurn))
  }
  assert.throws(() => buildLatestSeed(events, a.id), { status: 409, code: 'stale-submission' })
})

test('pending B while A works is immediately the target and becomes safe after A commits', () => {
  const old = message(b.id, 'discard-first-draft')
  const during = [...aStart, splice([old]), splice([b], 0, 1, 'next-turn', 'canceled')]
  const point = latestSubmission(log(...during))
  assert.deepEqual([point.turnId, point.text, point.phase, point.reasonCode],
    [b.id, b.id, 'queued', 'previous-turn-running'])
  assert.throws(() => buildLatestSeed(log(...during), b.id), { status: 409, code: 'previous-turn-running' })
  for (const tail of [[], [...bStart, ...bEnd]]) {
    const seed = buildLatestSeed(log(...during, ...aEnd, ...tail), b.id)
    assert.deepEqual(seed.filter(e => e.type === 'user/message').map(e => e.data.id), [a.id])
    assert.equal(seed.at(-1).type, 'turn/end')
    assert.ok(JSON.stringify(seed).includes('A-reply'))
    for (const token of [b.id, 'discard-first-draft', 'B-reply']) assert.ok(!JSON.stringify(seed).includes(token))
  }
})

test('same-id replacement has a revision check and an older edit never becomes the newest submission', () => {
  const changed = message(b.id, 'corrected')
  const first = log(...aTurn, splice([b]))
  const second = log(...first, splice([changed], 0, 1, 'next-turn', 'canceled'))
  assert.equal(latestSubmission(second).text, 'corrected')
  assert.throws(() => buildLatestSeed(second, b.id, latestSubmission(first).revision), { code: 'stale-revision' })
  assert.deepEqual(buildLatestSeed(second, b.id, latestSubmission(second).revision), log(...aTurn))
  const later = log(...first, splice([c], 1), splice([changed], 0, 1, 'next-turn', 'canceled'))
  assert.equal(latestSubmission(later).turnId, c.id)
  assert.equal(latestSubmission(later).reasonCode, 'earlier-input-pending')
  assert.throws(() => buildLatestSeed(later, b.id), { code: 'stale-submission' })
})

test('a steer in a separate step keeps complete earlier tool activity and clears both queue lanes', () => {
  const promoted = [splice([b]), splice([], 0, 1, 'next-turn', 'canceled'), splice([b], 0, 0, 'next-step')]
  const earlier = [...aStart, ...promoted, reply('A-called-tool', 1, 1), row('tool/result', { value: 'A-result' }), stepEnd(1, 1)]
  const originalRevision = latestSubmission(log(...aStart, splice([b]))).revision
  const afterClaim = log(...earlier, claim('next-step'))
  const afterReply = log(...afterClaim, stepStart(1, 2), delivered(b), reply('B-reply', 1, 2), stepEnd(1, 2), turnEnd(1))
  for (const events of [afterClaim, afterReply]) {
    const seed = buildLatestSeed(events, b.id, originalRevision)
    assert.equal(seed.at(-1).type, 'step/end')
    assert.ok(JSON.stringify(seed).includes('A-result'))
    assert.ok(!JSON.stringify(seed).includes(b.id))
    assert.ok(!JSON.stringify(seed).includes('B-reply'))
  }
  assert.equal(latestSubmission(afterReply).assistantMessageId, 'B-reply')
})

test('co-delivered inputs and a steer that overtakes an earlier pending human cannot erase A', () => {
  const inputs = [splice([a]), splice([b], 0, 0, 'next-step'), turnStart(1), claim('next-step'), claim(), stepStart(1, 1)]
  for (const [deliveryOrder, reason] of [
    [[a, b], 'shared-step'],
    [[b, a], 'earlier-input-pending'],
  ]) {
    const events = log(...inputs, ...deliveryOrder.map(delivered), reply('joint', 1, 1), stepEnd(1, 1), turnEnd(1))
    assert.equal(latestSubmission(events).turnId, b.id)
    assert.throws(() => buildLatestSeed(events, b.id), { code: reason })
  }
})

test('worker turns, generated context, compaction replacements and system events cannot claim a human action', () => {
  const notice = message('worker-notice', 'worker result', 'subagent')
  const summary = row('user/message', message('summary', 'pre-B checkpoint', 'compaction'), { op: 'replace', startSeq: 0, endSeq: 1 })
  const checkpoint = [row('compaction/start', { turn: null, compactionId: 'manual' }),
    summary, row('compaction/end', { compactionId: 'manual' })]
  const before = [...aTurn, ...checkpoint]
  const tail = [...bStart, ...bEnd, splice([notice]), turnStart(3), claim(), delivered(notice),
    reply('worker-only-reply', 3, 1), turnEnd(3), { ...summary, data: message('post-B-marker', '', 'compaction') }]
  const events = log(...before, splice([b]), ...tail)
  assert.equal(latestSubmission(events).assistantMessageId, 'B-reply')
  assert.deepEqual(buildLatestSeed(events, b.id), log(...before))
  assert.equal(latestSubmission(log(splice([notice]), ...checkpoint)), null)
})

test('native attachments use the original admission and are editable with or without text', () => {
  const file = { type: 'file', attachment: { attachmentId: 'doc', name: 'notes.pdf', bytes: 0 } }
  const image = { type: 'image', attachment: { attachmentId: 'pic', bytes: 51, mediaType: 'image/png', width: 2, height: 4 } }
  const input = { ...b, content: [file, image, ...b.content] }
  const logWithFiles = log(splice([input]), turnStart(1), claim(), delivered(message(b.id, 'expanded')), turnEnd(1))
  const point = latestSubmission(logWithFiles)
  assert.ok(point.editable)
  assert.equal(point.text, b.content[0].text)
  assert.deepEqual(point.attachments, [file, image])
  assert.equal(latestSubmission(logWithFiles, false).editable, false)
  const fileOnly = latestSubmission(log(splice([{ ...b, content: [image] }])))
  assert.ok(fileOnly.editable)
  assert.equal(fileOnly.text, '')
  assert.equal(latestSubmission(log(splice([{ ...b, content: [...b.content, file, ...b.content] }]))).editable, false)
})

test('malformed attachments, canceled or unknown admissions are explicit', () => {
  const image = { ...b, content: [{ type: 'image', source: {} }] }
  const events = log(...aTurn, splice([image]))
  const point = latestSubmission(events)
  assert.deepEqual([point.rewindable, point.editable, point.reasonCode], [true, false, 'multipart-prompt'])
  assert.deepEqual(buildLatestSeed(events, b.id), log(...aTurn))
  const canceled = log(...events, splice([], 0, 1, 'next-turn', 'canceled'))
  assert.equal(latestSubmission(canceled).phase, 'canceled')
  assert.throws(() => buildLatestSeed(canceled, b.id), { code: 'canceled' })
  assert.throws(() => buildLatestSeed(log(turnStart(1), delivered(b)), b.id), { code: 'missing-admission' })
})

test('unsupported raw histories fail closed, including a previous in-place surface mask', () => {
  assert.throws(() => latestSubmission(log(...aTurn, row('user/message', message('mask', '', 'dsh-rewind'), { op: 'replace' }))),
    { code: 'in-place-rewind' })
  for (const events of [log(splice([], 2)), log(turnStart(1), turnEnd(2)), [{ seq: 9 }]]) {
    assert.throws(() => latestSubmission(events), { code: 'history-unsupported' })
  }
})
