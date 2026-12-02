// The native interrupt RPC addresses a child id, which may already refer to a
// later execution. Keep the exact rc.5 activation and its originating dispatch.
import { AsyncLocalStorage } from 'node:async_hooks'
import { symbols } from '@deepseek-ai/cordis'
import { buildLatestSeed, latestSubmission } from './latest.js'
import { stockActivitySignal, stockTreeRuntime, withStockAdmissionFence, withStockPassiveNotice } from './stock-child-lifecycle.js'
import { protectedChange, stockConflict } from './stock-eligibility.js'

const raw = value => value?.[symbols.original] ?? value
function unsafe(run) {
  const error = stockConflict('stock-child-history', 'The running subagent work cannot be attributed to this message.')
  if (typeof run?.childId === 'string') error.blockedChild = { id: run.childId, name: run.path || run.childId }
  return error
}
const busy = () => stockConflict('stock-activity', 'The subagent tree changed while preparing the stop.')
// These rc.5 projections accompany a prompt in Desktop. They contribute
// model context without admitting a second task to the turn or worker.
const ambientSources = new Set(['runtime-context', 'skill-catalog', 'time-context'])
const supportedTools = new Set(['subagent', 'subagent_fork', 'send_message'])
const sameTarget = (a, b) => !!a && !!b && a.root === b.root && a.turnId === b.turnId && a.revision === b.revision
const managerFor = ctx => raw(ctx.get('subagents'))?.manager

async function settleWithin(pending, timeoutMs) {
  let timer
  try {
    await Promise.race([
      Promise.allSettled(pending).then(results => {
        const failed = results.find(row => row.status === 'rejected')
        if (failed) throw failed.reason
      }),
      new Promise((_, reject) => { timer = setTimeout(() =>
        reject(stockConflict('stop-timeout', 'Subagent work is still stopping.')), timeoutMs) }),
    ])
  } finally { clearTimeout(timer) }
}

export function watchStockActiveTree(ctx, { timeoutMs = 10_000 } = {}) {
  const dispatch = new AsyncLocalStorage()
  const live = new Map()
  const pendingOwners = new WeakMap()
  const activeStops = new Map()
  const birth = new WeakMap()
  const rootInputs = new WeakMap()
  const stoppedNotices = new WeakMap()
  const lateDelivery = new AsyncLocalStorage()
  function knownSettlementIds(agent, point) {
    const root = raw(agent)
    const ids = new Set()
    for (const [id, owner] of stoppedNotices.get(raw(agent.session)) ?? []) {
      if (sameTarget(owner, { root, ...point })) ids.add(id)
    }
    return ids
  }
  function ownsRootInput(agent, point, message) {
    const kind = message.source?.kind
    if (ambientSources.has(kind)) return true
    if (kind === 'user') return message.id === point.turnId
    return sameTarget(rootInputs.get(raw(agent.session))?.get(message.id),
      { root: raw(agent), turnId: point.turnId, revision: point.revision })
  }
  function isRootTurnOwned(agent, point) {
    const events = agent.session.snapshotEvents()
    const start = events.findLastIndex(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (events[start]?.type !== 'turn/start' || !point?.editable) return false
    // A delivered steer may own the remaining steps of this turn. Look
    // beyond the retained steps only after the host has actually read it.
    let from = start
    if (point.phase === 'running' && events.slice(start).some(e =>
      e.type === 'user/message' && e.data.source?.kind === 'user' && e.data.id !== point.turnId)) {
      from = Math.max(start, buildLatestSeed(events, point.turnId, point.revision).length)
    }
    const delivered = events.slice(from).filter(event => event.type === 'user/message' && !ambientSources.has(event.data.source?.kind))
    return delivered.length > 0 && delivered.every(event => ownsRootInput(agent, point, event.data))
  }
  function dispatchTarget(agent) {
    const point = latestSubmission(agent.session.snapshotEvents())
    if (isRootTurnOwned(agent, point)) return { root: raw(agent), turnId: point.turnId, revision: point.revision }
  }
  const startupObservers = new Map()
  const noticeObservers = new Map()
  const lateNotices = new WeakMap()
  function observeNotifications(manager) {
    const original = manager.notifySettlement
    if (noticeObservers.get(manager)?.installed === original) return
    if (typeof original !== 'function' || Object.hasOwn(manager, 'notifySettlement')) {
      throw stockConflict('runtime-unsupported', 'This DSH runtime cannot coordinate worker completion notices.')
    }
    function notifySettlement(run, result) {
      const notify = () => original.call(this, run, result)
      const owner = lateNotices.get(run)
      if (owner && raw(this.ctx.agents.get(run.root.id)) === owner.root) {
        lateNotices.delete(run)
        return withStockPassiveNotice(this, run.root, () => lateDelivery.run({ run, owner }, notify))
      }
      return notify()
    }
    Object.defineProperty(manager, 'notifySettlement', { configurable: true, writable: true, value: notifySettlement })
    noticeObservers.set(manager, { installed: notifySettlement, restore() {
      if (manager.notifySettlement === notifySettlement) delete manager.notifySettlement
    } })
  }

  // rc.5 publishes the child later, but startLocal and restoreTarget each
  // reserve their native startup synchronously. Observe only those two local
  // operations, so an external provider or browser resume cannot be aborted.
  function observeStartup(manager) {
    if (startupObservers.has(manager) || !Object.isExtensible(manager)) return
    const restores = []
    for (const method of ['startLocal', 'restoreTarget']) {
      const original = manager[method]
      if (Object.hasOwn(manager, method) || typeof original !== 'function') continue
      function observe(...args) {
        const scope = dispatch.getStore()
        const applies = scope?.open && (method === 'startLocal'
          ? scope.tool !== 'send_message' && raw(args[0]?.parent) === scope.agent
          : scope.tool === 'send_message' && raw(args[0]) === scope.target.root)
        if (!applies) return original.apply(this, args)
        const previous = new Set(this.materializations)
        const result = original.apply(this, args)
        const added = [...this.materializations].filter(item => !previous.has(item) && raw(item.root) === scope.target.root)
        if (added.length === 1) pendingOwners.set(added[0], scope.target)
        return result
      }
      Object.defineProperty(manager, method, { configurable: true, writable: true, value: observe })
      restores.push(() => { if (manager[method] === observe) delete manager[method] })
    }
    startupObservers.set(manager, () => { for (const restore of restores) restore() })
  }

  const offTool = ctx.on('tools/execute', async (exec, next) => {
    if (!exec.agent || !supportedTools.has(exec.name)) return next()
    const agent = raw(exec.agent)
    const manager = managerFor(ctx)
    if (!manager) return next()
    let target
    try {
      const run = live.get(agent.id)
      target = run && !run.mixed && raw(run.activation.handle?.agent) === agent
        ? run.target : agent.session.header.origin !== 'subagent' ? dispatchTarget(agent) : undefined
      if (target) observeStartup(manager)
    } catch { /* Missing provenance disables active rewind, never tool dispatch. */ }
    const scope = target && { target, agent, tool: exec.name, open: true }
    try { return await dispatch.run(scope, next) }
    finally { if (scope) scope.open = false }
  }, { global: true })

  const offStart = ctx.on('subagent/start', info => {
    const scope = dispatch.getStore()
    const activation = managerFor(ctx)?.resident?.get(info.id)
    if (!scope?.open || !info.local || activation?.runId !== info.runId ||
        raw(activation.root) !== scope.target.root) return
    const created = scope.tool !== 'send_message'
    if (created && info.parentSessionId !== scope.agent.id) return
    if (created) {
      const previous = birth.get(scope.target.root)
      const row = sameTarget(previous, scope.target) ? previous : { ...scope.target, ids: new Set() }
      row.ids.add(info.id)
      birth.set(scope.target.root, row)
    }
    live.set(info.id, { activation, target: scope.target, mixed: false, first: true, created })
  }, { global: true })

  const offEvent = ctx.on('session/event', (session, event) => {
    if (event.type !== 'agent/inbox/spliced' || !event.data.inserted.length) return
    const run = live.get(session.id)
    const scope = dispatch.getStore()
    const key = raw(session)
    const stopping = activeStops.get(key)
    // Keep identities only since the most recent human admission in this
    // live root. A late report keeps its original target even after that cut.
    if (session.header.origin !== 'subagent' && event.data.inserted.some(msg => msg.source?.kind === 'user')) {
      rootInputs.delete(key)
      stoppedNotices.delete(key)
    }
    for (const message of event.data.inserted) {
      const source = message.source
      if (ambientSources.has(source?.kind)) continue
      // In rc.5 the registered run is removed only AFTER its parent received
      // the notification, before this id can be reused by another generation.
      const sender = live.get(source?.senderSessionId)
      if (sender && !sender.mixed && raw(sender.target.root.session) === key &&
          (source.kind === 'subagent-settled' || (source.kind === 'agent-message' && scope?.open &&
            scope.agent.id === source.senderSessionId && sameTarget(scope.target, sender.target)))) {
        let ids = rootInputs.get(key)
        if (!ids) { ids = new Map(); rootInputs.set(key, ids) }
        ids.set(message.id, sender.target)
      }
      if (source?.kind === 'subagent-settled') {
        const late = lateDelivery.getStore()
        const duringStop = stopping?.runs.has(sender?.activation)
        const owner = duringStop ? sender.target :
          late && late.run.childId === source.senderSessionId && raw(late.owner.root.session) === key ? late.owner : undefined
        if (owner) {
          let ids = stoppedNotices.get(key)
          if (!ids) { ids = new Map(); stoppedNotices.set(key, ids) }
          ids.set(message.id, owner)
          if (duringStop) stopping.ids.add(message.id)
        }
      }
      if (!run || raw(run.activation.handle?.agent?.session) !== raw(session)) continue
      const delegated = source?.kind === 'user' && source.rpcId === undefined && run.first && run.created &&
        scope?.open && sameTarget(run.target, scope.target)
      const relay = source?.kind === 'agent-message' && scope?.open &&
        source.senderSessionId === scope.agent.id && sameTarget(run.target, scope.target)
      const settlement = source?.kind === 'subagent-settled' && !sender?.mixed && sameTarget(run.target, sender?.target)
      if (!delegated && !relay && !settlement) run.mixed = true
      run.first = false
    }
  }, { global: true })
  const offEnd = ctx.on('subagent/end', info => {
    if (live.get(info.id)?.activation.runId === info.runId) live.delete(info.id)
  }, { global: true })

  function prepare(agent, point, checkpoint) {
    const target = { root: raw(agent), turnId: point.turnId, revision: point.revision }
    const childIds = new Set()
    const settlementIds = new Set()
    function select() {
      if (raw(ctx.agents.get(agent.id)) !== target.root) throw busy()
      if (!ctx.get('subagents')) return { runs: [], pending: [] }
      const { manager, root } = stockTreeRuntime(ctx, agent.id)
      if (raw(root) !== target.root) throw busy()
      const pending = [...manager.materializations].filter(item => raw(item.root) === target.root)
      if (pending.some(item => !sameTarget(target, pendingOwners.get(item)) ||
          typeof item.controller?.abort !== 'function' || !item.settled?.then)) throw unsafe()
      const runs = [...manager.resident.values()].filter(item => raw(item.root) === target.root)
      for (const activation of runs) {
        const record = live.get(activation.childId)
        if (!sameTarget(target, record?.target) || record.activation !== activation || record.mixed ||
            activation.kind !== 'local' || typeof manager.dispose !== 'function') throw unsafe(activation)
        const child = activation.handle.agent
        const born = birth.get(target.root)
        const newHere = sameTarget(born, target) && born.ids.has(child.id)
        if (!newHere && !(checkpoint?.rootId === root.id && checkpoint.turnId === target.turnId &&
            checkpoint.revision === target.revision && checkpoint.children.has(child.id))) throw unsafe(activation)
        // Some local settings are inherited as part of a new delegated run.
        const own = child.session.snapshotEvents().slice(activation.outputStart)
        if (own.some(event => protectedChange(event) && !(newHere && event.data.source === 'delegation' &&
            ['sandbox/mode', 'approval/policy'].includes(event.type)))) throw unsafe(activation)
      }
      return { manager, root, runs, pending }
    }
    const working = run => {
      const child = run.handle.agent
      return !run.closing && (child.status === 'running' || child.inbox.hasPending) && !stockActivitySignal(child)?.aborted
    }
    const starting = item => !item.controller.signal.aborted
    const selected = select()
    for (const run of selected.runs) childIds.add(run.childId)
    return {
      childIds, settlementIds, interrupted: selected.runs.some(working) || selected.pending.some(starting),
      waiting: selected.runs.some(run => !working(run)) || selected.pending.some(item => !starting(item)),
      async settle(cancelRoot) {
        const current = latestSubmission(agent.session.snapshotEvents())
        if (current?.turnId !== target.turnId || current.revision !== target.revision) throw busy()
        const { manager, root, runs, pending } = select()
        if (runs.some(item => !selected.runs.includes(item)) || pending.some(item => !selected.pending.includes(item))) throw busy()
        if (!manager) return cancelRoot(false)
        const active = runs.filter(working)
        const startups = pending.filter(starting)
        const didStopChild = !!(active.length || startups.length)
        const settling = runs.filter(run => !active.includes(run)).map(run => run.closing ?? run.result.promise)
        const joined = [...settling, ...pending.map(item => item.settled)]
        if (!didStopChild && (agent.status !== 'running' || stockActivitySignal(agent).aborted)) {
          // No interrupted work: let natural notices wake the parent as usual.
          return settleWithin(joined, timeoutMs)
        }
        if (runs.length) observeNotifications(manager)
        return withStockAdmissionFence(manager, root, async () => {
          const key = raw(agent.session)
          activeStops.set(key, { runs: new Set(runs), ids: settlementIds })
          try {
            // Everything from validation through these signals runs in the
            // same JS turn. All promises are joined only after every signal.
            for (const item of startups) item.controller.abort()
            const work = [...joined, ...active.map(item => manager.dispose(item))]
            try { work.push(Promise.resolve(cancelRoot(didStopChild))) }
            catch (error) { work.push(Promise.reject(error)) }
            await settleWithin(work, timeoutMs)
          } catch (error) {
            if (error.code === 'stop-timeout') for (const run of runs) lateNotices.set(run, target)
            throw error
          } finally { activeStops.delete(key) }
        })
      },
    }
  }
  return { prepare, knownSettlementIds, ownsRootInput, isRootTurnOwned, close() {
    offTool(); offStart(); offEnd(); offEvent()
    for (const restore of startupObservers.values()) restore()
    for (const observer of noticeObservers.values()) observer.restore()
    startupObservers.clear()
    noticeObservers.clear()
    live.clear()
    dispatch.disable()
    lateDelivery.disable()
  } }
}
