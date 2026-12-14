import { cleanPrefix, rewindError } from './history.js'

const reasons = {
  'history-unsupported': 'The host history has an unrecognized submission or turn boundary.',
  'in-place-rewind': 'This conversation contains an earlier in-place rewind.',
  'stale-submission': 'The latest submission has changed. Reopen the action.',
  'stale-revision': 'The queued message was edited. Reopen the action.',
  canceled: 'The latest submission has already been removed.',
  'previous-turn-running': 'Wait for the preceding work to finish before replacing this submission.',
  'earlier-input-pending': 'An earlier submission has no separate, settled history to retain.',
  'shared-step': 'The host delivered an earlier submission in the same model step.',
  'missing-admission': 'The original submission boundary is missing.',
  'multipart-prompt': 'This submission has unsupported content or multiple text blocks.',
}

function failure(code) {
  return Object.assign(rewindError(409, reasons[code]), { code })
}

const human = message => message?.source?.kind === 'user'

function indexSubmissions(events) {
  const submissions = new Map()
  const queues = { 'next-turn': [], 'next-step': [] }
  let current
  let previousEnd = -1
  let latest
  for (const [index, event] of events.entries()) {
    const { type, data, seq } = event
    if (seq !== index) throw failure('history-unsupported')
    if (type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted } = data
      const queue = Object.hasOwn(queues, target) && queues[target]
      if (!queue || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(removedCount) ||
          removedCount < 0 || start + removedCount > queue.length || !Array.isArray(inserted)) {
        throw failure('history-unsupported')
      }
      const removed = queue.splice(start, removedCount, ...inserted.map(item => item.id))
      for (const id of removed) {
        const submission = submissions.get(id)
        if (!submission) continue
        submission.phase = data.outcome === 'canceled' ? 'canceled' : 'claimed'
        submission.turn = current
        submission.previousStepEnd = current?.lastStepEnd
      }
      for (const message of inserted.filter(human)) {
        if (typeof message.id !== 'string' || !Array.isArray(message.content)) throw failure('history-unsupported')
        let submission = submissions.get(message.id)
        if (!submission) {
          submission = { id: message.id, arrival: seq, revision: seq }
          submissions.set(message.id, submission)
          latest = submission
        } else if (submission.delivered !== undefined || submission.phase === 'queued') {
          throw failure('history-unsupported')
        } else if (JSON.stringify(submission.content) !== JSON.stringify(message.content)) {
          submission.revision = seq
        }
        Object.assign(submission, { phase: 'queued', lane: target, content: message.content, turn: undefined })
      }
    } else if (type === 'turn/start') {
      if (current) throw failure('history-unsupported')
      current = { number: data.turn, start: seq, previousEnd }
    } else if (type === 'turn/end') {
      if (!current || current.number !== data.turn) throw failure('history-unsupported')
      current.end = seq
      current = undefined
      previousEnd = seq
    } else if (type === 'step/end' && current) {
      current.lastStepEnd = seq
    } else if (type === 'user/message' && data.source?.kind === 'dsh-rewind') {
      throw failure('in-place-rewind')
    } else if (type === 'user/message' && event.surfaceOp === 'append' && human(data)) {
      if (!current || typeof data.id !== 'string' || !Array.isArray(data.content)) throw failure('history-unsupported')
      let submission = submissions.get(data.id)
      if (!submission) {
        // Older imports without inbox admission can be inspected, but lack a verified cut.
        latest = submission = { id: data.id, revision: seq }
        submissions.set(data.id, submission)
      }
      if (submission.delivered !== undefined) throw failure('history-unsupported')
      Object.assign(submission, {
        // Use the admitted draft, before pre-step handlers expand mentions or
        // transform the content for the model.
        phase: 'running', turn: current, content: submission.content ?? data.content, delivered: seq,
        previousStepEnd: current.lastStepEnd, priorHuman: current.lastHuman,
      })
      current.lastHuman = submission
    } else if (type === 'assistant/message' && current?.lastHuman && data.message?.id) {
      current.lastHuman.assistantMessageId = data.message.id
    }
  }
  return { latest, submissions, current, previousEnd }
}

// Ordinary prompts start a turn. A steer may share A's turn, in which case only
// completed steps before B was delivered belong to A alone. If B was queued
// while A ran, use A's eventual end and project B's enqueue out of that prefix.
function boundary({ latest: target, current, previousEnd, submissions }) {
  if (target.phase === 'canceled') throw failure('canceled')
  if (target.arrival === undefined) throw failure('missing-admission')
  const turn = target.turn
  let length
  if (target.phase === 'queued') {
    if (current) throw failure('previous-turn-running')
    length = Math.max(previousEnd + 1, target.arrival)
  } else if (!turn) {
    throw failure('history-unsupported')
  } else if (target.priorHuman || (target.lane === 'next-step' && target.previousStepEnd !== undefined)) {
    if (target.previousStepEnd === undefined || target.priorHuman?.delivered > target.previousStepEnd) {
      throw failure('shared-step')
    }
    length = target.previousStepEnd + 1
  } else {
    length = Math.max(turn.previousEnd + 1, Math.min(turn.start, target.arrival))
  }
  for (const earlier of submissions.values()) {
    if (earlier === target) break
    if (earlier.phase !== 'canceled' && (earlier.delivered === undefined || earlier.delivered >= length)) {
      throw failure('earlier-input-pending')
    }
  }
  return length
}

function storedAttachment(part) {
  const ref = part?.attachment
  if (!ref || typeof ref.attachmentId !== 'string' || !ref.attachmentId ||
      !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) return false
  if (part.type === 'file') return typeof ref.name === 'string' && !!ref.name
  return part.type === 'image' && typeof ref.mediaType === 'string' &&
    Number.isSafeInteger(ref.width) && ref.width > 0 && Number.isSafeInteger(ref.height) && ref.height > 0
}

export function latestSubmission(events, allowAttachments = true) {
  const state = indexSubmissions(events)
  const target = state.latest
  if (!target) return null
  const { content, revision, assistantMessageId } = target
  const texts = content.filter(part => part?.type === 'text' && typeof part.text === 'string')
  const text = texts.map(part => part.text).join('\n')
  const attachments = allowAttachments ? content.filter(storedAttachment) : []
  const editable = content.length > 0 && texts.length <= 1 && texts.length + attachments.length === content.length
  const phase = target.phase === 'running' && target.turn.end !== undefined ? 'completed' : target.phase
  const point = { turnId: target.id, revision, text, phase, ...(assistantMessageId && { assistantMessageId }) }
  try {
    boundary(state)
  } catch (error) {
    if (!Object.hasOwn(reasons, error.code)) throw error
    return { ...point, rewindable: false, editable: false, reasonCode: error.code, reason: error.message }
  }
  return { ...point, rewindable: true, editable,
    ...(editable && attachments.length && { attachments, textIndex: content.indexOf(texts[0]) }),
    ...(!editable && { reasonCode: 'multipart-prompt', reason: reasons['multipart-prompt'] }) }
}

export function buildLatestSeed(events, turnId, expectedRevision) {
  const state = indexSubmissions(events)
  if (!state.latest || state.latest.id !== turnId) throw failure('stale-submission')
  if (expectedRevision !== undefined && state.latest.revision !== expectedRevision) throw failure('stale-revision')
  try {
    return cleanPrefix(events, boundary(state))
  } catch (error) {
    if (error.status === 409 && !error.code) error.code = 'history-unsupported'
    throw error
  }
}
