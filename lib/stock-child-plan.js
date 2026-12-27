import { cleanPrefix } from './history.js'
import { latestSubmission } from './latest.js'
import { childSettingsConflict, stockConflict } from './stock-eligibility.js'

function uncertain() {
  return stockConflict('stock-child-history', 'DSH could not verify a consistent rewind point for this agent tree.')
}

function inputs(event) {
  return event.type === 'agent/inbox/spliced' ? event.data.inserted : []
}

function tree(rootId, sources) {
  const nodes = new Map()
  const queue = [{ id: rootId, path: '', parent: undefined }]
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index]
    const source = sources.get(node.id)
    if (nodes.has(node.id) || source?.header?.id !== node.id) throw uncertain()
    const { inheritedEventCount: inherited, header, events } = source
    if (!Number.isSafeInteger(inherited) || inherited < 0 || inherited > events.length ||
        events.some((event, seq) => event.seq !== seq)) throw uncertain()
    node.own = events.slice(inherited)
    if (node.parent && (header.origin !== 'subagent' || header.parentSession !== node.parent ||
        header.createdAt !== node.createdAt)) throw uncertain()
    if (node.parent) {
      // 0.4 forks can inherit an open parent turn. DSH terminates that turn
      // just after the seed marker, before the child's own work begins.
      const [seed, end] = node.own
      if (inherited > 0 && seed?.type === 'session/end-seed' && seed.data.inherited === true &&
          end?.type === 'turn/end' && end.data.reason?.kind === 'forked') {
        const start = events.slice(0, inherited).findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
        if (start?.type !== 'turn/start' || !Number.isSafeInteger(start.data.turn) ||
            start.data.turn !== end.data.turn) throw uncertain()
        node.own = node.own.slice(2)
      }
      const descriptors = node.own.filter(event => event.type === 'subagent/descriptor')
      if (descriptors.length !== 1 || descriptors[0].data.version !== 3 ||
          descriptors[0].data.mode !== 'continuable') throw uncertain()
    }
    nodes.set(node.id, node)
    node.children = []
    const names = new Set()
    for (const event of node.own) {
      if (event.type.startsWith('team/') || (event.type === 'user/message' && event.data.source?.kind === 'team-message') ||
          inputs(event).some(msg => msg.source?.kind === 'team-message')) throw uncertain()
      if (event.type !== 'subagent/catalog') continue
      const { childId, childCreatedAt, version, mode, name } = event.data
      // Never follow inherited catalog rows: those still belong to the original creator.
      if (version !== 3 || mode !== 'continuable' || typeof childId !== 'string' ||
          typeof name !== 'string' || names.has(name)) throw uncertain()
      names.add(name)
      const child = { id: childId, path: node.path ? node.path + '/' + name : name, parent: node.id,
        createdAt: childCreatedAt, birth: event.seq }
      node.children.push(child)
      queue.push(child)
    }
  }
  if (nodes.size !== sources.size) throw uncertain()
  return nodes
}

// A child cannot be cut while a turn, compaction or inbox admission remains
// unfinished. Inspect actual lane positions, including after a stored resume.
function settled(own, cut) {
  let turn = null
  let compacting = false
  const queues = new Map([['next-turn', 0], ['next-step', 0]])
  for (const event of own) {
    if (event.seq >= cut) break
    const { data, type } = event
    if (type === 'turn/start') {
      if (turn !== null) return false
      turn = data.turn
    } else if (type === 'turn/end') {
      if (turn === null || turn !== data.turn) return false
      turn = null
    } else if (type === 'compaction/start') compacting = true
    else if (type === 'compaction/end') compacting = false
    else if (type === 'agent/inbox/spliced') {
      const length = queues.get(data.target)
      const removed = data.removedCount ?? 0
      if (length === undefined || !Number.isSafeInteger(data.start) || !Number.isSafeInteger(removed) ||
          data.start < 0 || removed < 0 || data.start + removed > length || !Array.isArray(data.inserted)) return false
      queues.set(data.target, length - removed + data.inserted.length)
    }
  }
  return turn === null && !compacting && [...queues.values()].every(length => length === 0)
}

function validateChildCut(node, length) {
  const removed = length === 0
  // Native creation admits the delegated prompt as kind=user with no rpcId.
  // A user addressing the child directly owns a different, independent input.
  const admissions = node.own.flatMap(inputs)
  const initial = admissions[0]
  const admittedIds = new Set(admissions.map(msg => msg.id))
  if (childSettingsConflict(node.own, length, removed)) throw uncertain()
  for (const event of node.own) {
    if (event.seq < length) continue
    if (event.type === 'user/message' && ['user', 'agent-message', 'subagent-settled'].includes(event.data.source?.kind) &&
        !admittedIds.has(event.data.id)) throw uncertain()
    for (const msg of inputs(event)) {
      if (msg.source?.kind === 'user' && !(removed && msg === initial && msg.source.rpcId === undefined)) throw uncertain()
      if (!['user', 'agent-message', 'subagent-settled'].includes(msg.source?.kind)) throw uncertain()
    }
  }
  if (!removed && !settled(node.own, length)) throw uncertain()
}

function callKey(data, id) { return JSON.stringify([data.turn, data.step, id]) }

function acknowledgedSends(root) {
  const sent = []
  const calls = new Map()
  for (const event of root.own) {
    const { data } = event
    if (event.type === 'tool/call' && data.name === 'send_message') {
      const key = callKey(data, data.callId)
      if (calls.has(key)) throw uncertain()
      let args
      try { args = JSON.parse(data.arguments) } catch { throw uncertain() }
      calls.set(key, { seq: event.seq, args })
    }
    if (event.type !== 'tool/result') continue
    const key = callKey(data, data.message.toolCallId)
    const call = calls.get(key)
    if (!call) continue
    calls.delete(key)
    if (!data.message.isError) sent.push(call)
  }
  if (calls.size) throw uncertain()
  return sent
}

// Without a checkpoint, accept a retained direct child only when each of its
// admissions owns a separate settled activation. rc.5 emits at most one
// settlement per activation; registration, serialized delivery and teardown
// order those notices. A missing/late notice or an ambiguous repeated relay
// across the cut is insufficient evidence. No timestamps order these logs.
function inferLeafCut(node, root, cut, sends, notices) {
  if (node.children.length) throw uncertain()
  const admissions = node.own.flatMap(event => inputs(event).map(msg => ({ seq: event.seq, msg })))
  const initial = admissions[0]?.msg.source
  // 0.3 records the initial delegated task as a relay from the creator.
  // Catalog birth, settlement counts and subsequent sends still have to agree.
  const delegated = (initial?.kind === 'user' && initial.rpcId === undefined) ||
    (initial?.kind === 'agent-message' && initial.form === 'relay' && initial.senderSessionId === node.parent)
  if (!delegated || admissions.length !== notices.length) throw uncertain()
  const available = sends.filter(send => send.args.agent === node.path || send.args.agent === node.id)
  if (available.length !== admissions.length - 1) throw uncertain()
  let firstDiscard
  for (const [index, { seq, msg }] of admissions.entries()) {
    let discard = false
    if (index > 0) {
      if (msg.source?.kind !== 'agent-message' || msg.source.senderSessionId !== root.id ||
          msg.content?.length !== 2 || msg.content[1].type !== 'text') throw uncertain()
      const links = available.filter(send => send.args.message === msg.content[1].text)
      if (!links.length || links.some(send => (send.seq >= cut) !== (links[0].seq >= cut))) throw uncertain()
      discard = links[0].seq >= cut
      available.splice(available.indexOf(links[0]), 1)
    }
    if (discard !== (notices[index].seq >= cut) || (!discard && firstDiscard !== undefined)) throw uncertain()
    if (discard && firstDiscard === undefined) firstDiscard = seq
  }
  return firstDiscard
}

function priorLeaves(root, sources, rootLength) {
  const sends = acknowledgedSends(root)
  const noticesByChild = new Map()
  for (const event of root.own) {
    for (const msg of inputs(event)) {
      if (msg.source?.kind !== 'subagent-settled' && msg.source?.kind !== 'agent-message') continue
      const sender = msg.source.senderSessionId
      if (msg.source.kind === 'subagent-settled') {
        const notices = noticesByChild.get(sender) ?? []
        notices.push({ seq: event.seq, id: msg.id })
        noticesByChild.set(sender, notices)
      } else if (event.seq >= rootLength && !root.children.some(child => child.id === sender && child.birth >= rootLength)) {
        // Explicit child-to-root sends are distinct from automatic settlements.
        throw uncertain()
      }
    }
  }
  const lengths = new Map()
  for (const child of root.children.filter(node => node.birth < rootLength)) {
    const notices = noticesByChild.get(child.id) ?? []
    if (new Set(notices.map(notice => notice.id)).size !== notices.length) throw uncertain()
    const length = inferLeafCut(child, root, rootLength, sends, notices)
    lengths.set(child.id, length ?? sources.get(child.id).events.length)
  }
  return lengths
}

/**
 * Plan a family edit using native offsets. sources is the complete, locked
 * physical tree (header, inheritedEventCount, events). A checkpoint, when
 * supplied, was captured at this admission while the entire tree was idle.
 * The caller must revalidate membership and hold all writers during publish.
 */
export function planStockChildren(rootId, retainedRootLength, sources, checkpoint, names) {
  const nodes = tree(rootId, sources)
  const root = nodes.get(rootId)
  const rootSource = sources.get(rootId)
  if (!Number.isSafeInteger(retainedRootLength) || retainedRootLength < rootSource.inheritedEventCount ||
      retainedRootLength > rootSource.events.length) throw uncertain()
  if (nodes.size === 1) {
    if (root.own.some(event => inputs(event).some(msg =>
      ['agent-message', 'subagent-settled'].includes(msg.source?.kind)))) throw uncertain()
    return new Map()
  }
  // The main-thread seed normalizes its retained inbox, including admissions
  // received before B but delivered during B's step. Never implicitly drop an
  // earlier worker report, even if child offsets are available.
  const retainedIds = new Set(cleanPrefix(rootSource.events, retainedRootLength).flatMap(inputs).map(msg => msg.id))
  if (root.own.some(event => event.seq < retainedRootLength && inputs(event).some(msg =>
    ['subagent-settled', 'agent-message'].includes(msg.source?.kind) && !retainedIds.has(msg.id)))) throw uncertain()
  const target = checkpoint && latestSubmission(rootSource.events)
  const captured = checkpoint && checkpoint.rootId === rootId && target?.turnId === checkpoint.turnId &&
    (checkpoint.revision === undefined || checkpoint.revision === target.revision)
  const lengths = captured ? checkpoint.children : priorLeaves(root, sources, retainedRootLength)
  const cuts = new Map([[rootId, retainedRootLength]])
  const plan = new Map()
  for (const node of nodes.values()) {
    if (!node.parent) continue
    names?.set(node.id, node.path)
    const { events, inheritedEventCount } = sources.get(node.id)
    if (!settled(node.own, events.length)) throw uncertain()
    const bornAfter = node.birth >= cuts.get(node.parent)
    if (bornAfter === lengths.has(node.id)) throw uncertain()
    const length = bornAfter ? 0 : lengths.get(node.id)
    if (!bornAfter && (!Number.isSafeInteger(length) || length <= inheritedEventCount || length > events.length)) throw uncertain()
    if (length < events.length) validateChildCut(node, length)
    cuts.set(node.id, length)
    plan.set(node.id, bornAfter ? { action: 'remove' } :
      length < events.length ? { action: 'rewind', length } : { action: 'keep' })
  }
  // Even a valid-looking child header or checkpoint is insufficient if a
  // retained recipient contains a message from a sender being retired.
  for (const node of nodes.values()) {
    for (const event of node.own) {
      const messages = event.type === 'user/message' ? [event.data] : inputs(event)
      for (const msg of messages) {
        const kind = msg.source?.kind
        if (kind !== 'agent-message' && kind !== 'subagent-settled') continue
        const sender = nodes.get(msg.source.senderSessionId)
        if (!sender || (kind === 'subagent-settled' && sender.parent !== node.id) ||
            (event.seq < cuts.get(node.id) && cuts.get(sender.id) === 0)) throw uncertain()
      }
    }
  }
  for (const id of lengths.keys()) if (!plan.has(id)) throw uncertain()
  return plan
}
