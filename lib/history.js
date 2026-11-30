// A visible user turn can start well after its prompt arrived in the inbox.
export function rewindError(status, message) {
  return Object.assign(new Error(message), { status })
}

const reasons = {
  activeTurn: 'Wait for this turn to finish.',
  noBoundary: 'The original standalone prompt boundary could not be verified.',
  multipleInputs: 'This turn has several user inputs. Rewind the whole turn, then compose a new message.',
  multipartPrompt: 'This prompt contains attachments or multiple parts. Rewind, then attach the files you want.',
}

export function indexHistory(events) {
  const arrivals = new Map()
  const turns = []
  const seen = new Set()
  let current
  let previousEnd = -1
  for (const [index, event] of events.entries()) {
    // dsh-rewind keeps withdrawn raw events under an in-place replacement in the
    // source. Reconstructing pre-marker turns from that log could expose them.
    if (event.type === 'user/message' && event.data.source?.kind === 'dsh-rewind') {
      throw rewindError(409, 'This conversation already contains an in-place rewind. Its withdrawn turns cannot be imported safely.')
    }
    if (event.seq !== index) throw rewindError(409, 'This history has a gap. Reload the source conversation.')
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) {
        if (!arrivals.has(message.id)) arrivals.set(message.id, index)
      }
    } else if (event.type === 'turn/start') {
      if (current) throw rewindError(409, 'The source contains overlapping turns.')
      current = { turn: event.data.turn, start: index, previousEnd, messages: [], complete: false }
      turns.push(current)
    } else if (event.type === 'turn/end') {
      if (current?.turn !== event.data.turn) throw rewindError(409, 'The source has an incomplete turn boundary.')
      current.complete = true
      current = undefined
      previousEnd = index
    } else if (event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source?.kind === 'user') {
      if (typeof event.data.id !== 'string' || seen.has(event.data.id)) {
        throw rewindError(409, 'The source contains ambiguous message identifiers.')
      }
      seen.add(event.data.id)
      current?.messages.push(event.data)
    }
  }
  return turns.filter(turn => turn.messages.length).map(turn => {
    const [message] = turn.messages
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
    const arrival = arrivals.get(message.id)
    let reasonCode
    if (!turn.complete) reasonCode = 'activeTurn'
    else if (arrival === undefined || arrival > turn.start) reasonCode = 'noBoundary'
    let editReasonCode
    if (turn.messages.length !== 1) editReasonCode = 'multipleInputs'
    else if (message.content.length !== 1 || message.content[0].type !== 'text') editReasonCode = 'multipartPrompt'
    const point = { turn: turn.turn, turnId: message.id, text, rewindable: !reasonCode, editable: !reasonCode && !editReasonCode }
    if (reasonCode) Object.assign(point, { reasonCode, reason: reasons[reasonCode] })
    if (editReasonCode) Object.assign(point, { editReasonCode, editReason: reasons[editReasonCode] })
    return { point, length: Math.max(turn.previousEnd + 1, Math.min(turn.start, arrival ?? turn.start)) }
  })
}

// Manual compaction is an idle operation. The host can queue the very input
// we're rewinding between its start and finish. A half-copied start acts as a
// durable lock. Use the state before that operation, including its command row.
function settledPrefix(events, length) {
  const prefix = events.slice(0, length)
  const pending = new Map()
  let lastTurnEnd = -1
  for (const event of prefix) {
    const { type, data, seq } = event
    if (type === 'turn/end') lastTurnEnd = seq
    if (type === 'command/run' && data.name === 'compact') pending.set(data.commandId, seq)
    if (type === 'command/done') pending.delete(data.commandId)
    if (type === 'compaction/start' && data.turn === null) pending.set(data.compactionId, seq)
    if (type === 'compaction/end') pending.delete(data.compactionId)
  }
  if (!pending.size) return prefix
  const start = Math.min(...pending.values())
  if (start <= lastTurnEnd) {
    throw rewindError(409, 'The source has an unfinished compaction spanning a completed turn. Choose an earlier rewind point.')
  }
  return prefix.slice(0, start)
}

// Keep each event at its original sequence number: compaction and other native
// records refer to these offsets. Project each inbox splice onto just the inputs
// actually delivered within the inherited prefix. Both replay queues end empty.
export function cleanPrefix(events, length) {
  const prefix = settledPrefix(events, length)
  // Editing a pending prompt replaces its content under the same message ID.
  // Keep only the last enqueued revision before that ID became model-visible.
  const lastInsert = new Map()
  const delivered = new Map()
  for (const event of prefix) {
    if (event.type === 'agent/inbox/spliced') {
      for (const item of event.data.inserted) lastInsert.set(item.id, event.seq)
    } else if (event.type === 'user/message' && event.surfaceOp === 'append') {
      delivered.set(event.data.id, lastInsert.get(event.data.id))
    }
  }
  const queues = new Map([['next-turn', []], ['next-step', []]])
  const cleaned = prefix.map(event => {
    if (event.type !== 'agent/inbox/spliced') return event
    const { target, start, removedCount = 0, inserted } = event.data
    const queue = queues.get(target)
    if (!queue || !Number.isSafeInteger(start) || !Number.isSafeInteger(removedCount) ||
      start < 0 || removedCount < 0 || start + removedCount > queue.length) {
      throw rewindError(409, 'The source has an unsupported pending-input history.')
    }
    const projectedStart = queue.slice(0, start).filter(Boolean).length
    const keep = inserted.map(message => delivered.get(message.id) === event.seq)
    const removed = queue.splice(start, removedCount, ...keep)
    const projectedRemove = removed.filter(Boolean).length
    if (keep.every(Boolean) && projectedStart === start && projectedRemove === removedCount) return event
    return { ...event, data: { target, start: projectedStart, removedCount: projectedRemove,
      inserted: inserted.filter((_, i) => keep[i]),
      ...(event.data.outcome && projectedRemove > 0 ? { outcome: event.data.outcome } : {}) } }
  })
  if ([...queues.values()].some(queue => queue.some(Boolean))) {
    throw rewindError(409, 'The inherited history would leave a delivered message pending.')
  }
  return cleaned
}
