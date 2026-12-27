import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { symbols } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { interruptedTurnClosers } from '@deepseek-ai/dsh-session'
import { buildLatestSeed, latestSubmission } from './latest.js'
import { correctionContent } from './stock-attachments.js'
import { assertStockEligible, hasStockWorkers, protectedChange } from './stock-eligibility.js'
import { watchChildCheckpoints } from './stock-child-checkpoints.js'
import { assertStockTreeIdle, stockActivitySignal, withStockTreeFence } from './stock-child-lifecycle.js'
import { watchStockActiveTree } from './stock-child-stop.js'
import { planStockChildren } from './stock-child-plan.js'
import { withChildSources } from './stock-child-sessions.js'
import { publishNativeTree, recoverNativeTrees } from './stock-tree-storage.js'
import { installStockLifecycle } from './stock-lifecycle.js'
import { clearStockStaging, conflict, publishNativeHistory, stockStorageAvailable } from './stock-storage.js'
import { requireWindowsTransaction, windowsVolume } from './stock-windows-storage.js'

const marker = 'dsh-rewind-v1-'
const owned = message => message?.source?.kind === 'user' && typeof message.source.rpcId === 'string' &&
  typeof message.id === 'string' && message.id.startsWith(marker + message.source.rpcId + '-')

function correctionId(request) {
  const fields = [request.sessionId, request.turnId, request.revision, request.text]
  if (request.attachments) fields.push(request.attachments)
  const fingerprint = createHash('sha256').update(JSON.stringify(fields)).digest('hex')
  return marker + request.requestId + '-' + fingerprint
}

function receipt(events, requestId) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type !== 'agent/inbox/spliced') continue
    const found = events[i].data.inserted.find(message => owned(message) &&
      (requestId === undefined || message.source.rpcId === requestId))
    if (found) return found
  }
}

function wakeCorrection(agent) {
  if (!agent.inbox.nextTurn.some(owned)) return
  if (typeof agent.wakeDriver !== 'function') {
    throw conflict('runtime-unsupported', 'This DSH agent cannot resume a stored correction.')
  }
  // rc.5 restores its inbox without driving it. Wake the existing admission,
  // including during resume maintenance. Reinserting it could execute it twice.
  agent.wakeDriver()
}

function sourceFor(session) {
  return { header: session.header, events: session.snapshotEvents(), inheritedEventCount: session.inheritedEventCount }
}

// Child attribution and impact hashes use original journal offsets. Only the
// published journal gains a closer, after the last retained step and before
// the replacement admission. No tool result or unfinished step is synthesized.
function stockTurnClosers(source, retained) {
  if (retained.length < source.inheritedEventCount || retained.length >= source.events.length ||
      retained.slice(0, source.inheritedEventCount ?? 0).some((event, i) => event !== source.events[i] &&
        !isDeepStrictEqual(event, source.events[i]))) {
    throw conflict('invalid-cut', 'The edit would change inherited history or does not remove a submission.')
  }
  const turn = retained.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
  if (turn?.type !== 'turn/start') return []
  const end = retained.at(-1)
  const start = retained.findLast(e => e.type === 'step/start')
  if (end.type !== 'step/end' || end.data.turn !== turn.data.turn ||
      !start || start.seq <= turn.seq || start.data.turn !== end.data.turn || start.data.step !== end.data.step) {
    throw conflict('invalid-cut', 'The follow-up has no matching completed step to retain.')
  }
  // A background job can outlive the step that launched it. Removing its
  // settlement while retaining its registration would reopen it on replay.
  const pendingJobs = new Set()
  for (const e of retained) {
    if (e.type === 'job/registered') pendingJobs.add(e.data.jobId)
    if (e.type === 'job/settled') pendingJobs.delete(e.data.jobId)
  }
  if (pendingJobs.size) throw conflict('overlapping-job', 'An earlier background job crosses the follow-up boundary.')
  const closers = interruptedTurnClosers(retained.slice(turn.seq))
  if (closers.length !== 1 || closers[0].type !== 'turn/end') {
    throw conflict('invalid-cut', 'The previous work has an incomplete native boundary.')
  }
  return closers
}

function checkedPoint(source, request) {
  const retained = buildLatestSeed(source.events, request.turnId, request.revision)
  const point = latestSubmission(source.events)
  if (!point.editable) throw conflict(point.reasonCode, point.reason)
  if (source.header.origin === 'subagent' || source.header.delegationDepth > 0) {
    throw conflict('child-session', 'Open the parent conversation to edit its latest message.')
  }
  stockTurnClosers(source, retained)
  return { retained, point }
}

function treeImpact(request, retained, sources, checkpoint) {
  const names = new Map()
  const plan = planStockChildren(request.sessionId, retained.length, sources, checkpoint, names)
  const impact = Array.from(plan, ([id, decision]) => ({ id, name: names.get(id) ?? id, action: decision.action }))
  // Native journals append during normal use, but another editor can replace
  // a journal with the same length. Bind to the actual authorized history too.
  const hash = createHash('sha256')
  hash.update(JSON.stringify([request.sessionId, request.turnId, request.revision, request.requestId, retained.length]))
  for (const [id, source] of sources) {
    hash.update(JSON.stringify([id, source.inheritedEventCount, source.header.createdAt, plan.get(id)]))
    for (const event of source.events) {
      // Uploading to a cold chat opens it. The single trailing resume marker
      // adds no input, setting or child work to the reviewed history.
      if (id === request.sessionId && event === source.events.at(-1) &&
          event.type === 'session/end-seed' && !event.data.inherited) continue
      hash.update(JSON.stringify([event.seq, event.time, event.type, event.data, event.surfaceOp, event.sourceEventSeqs]))
    }
  }
  const impactRevision = hash.digest('hex')
  if (request.impactRevision && request.impactRevision !== impactRevision) {
    throw conflict('impact-changed', 'The affected conversations changed. Review the updated list.')
  }
  return { plan, impact, impactRevision }
}

async function waitForRoot(agent) {
  let timer
  try {
    await Promise.race([agent.whenIdle(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(conflict('stop-timeout', 'The interrupted conversation is still stopping.')), 10000)
    })])
  } finally { clearTimeout(timer) }
}

export function createStockOwner(ctx) {
  const storage = ctx.get('sessionPersistence')
  if (!stockStorageAvailable(storage)) return undefined
  const lifecycle = installStockLifecycle(ctx)
  if (!lifecycle) return undefined
  const checkpoints = watchChildCheckpoints(ctx, storage)
  const activeTree = watchStockActiveTree(ctx)
  const unwatch = ctx.on('agent/created', async ({ agent, source }) => {
    if (source === 'resume') {
      // Resume owns the native writer here. An interrupted prior preparation
      // may have left an unselected staged file; failure to clean it must never
      // prevent an ordinary DSH conversation from opening.
      try { await clearStockStaging(storage, agent.id) }
      catch { ctx.logger?.warn?.('Unable to remove a previous rewind staging file.') }
    }
    wakeCorrection(agent)
  }, { global: true })

  async function sessionVolume(id) {
    return windowsVolume((await storage.stat(id))?.location?.path)
  }

  function checkVolumePlan(volume, plan) {
    if (volume && Array.from(plan.values()).some(child => child.action !== 'keep')) requireWindowsTransaction(volume)
  }

  async function observe(id, project) {
    const source = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
    try {
      const latestReceipt = receipt(source.events)
      const revision = latestReceipt?.source.rpcId ?? null
      const result = await project({ header: source.header, events: source.events,
        inheritedEventCount: source.inheritedEventCount, historyRevision: revision })
      if (!result?.point) return result
      // A host may have died after publication but before it reopened the
      // driver. A normal read on reopening this chat recovers that single
      // already-admitted input, without asking the user to submit it again.
      if (result.point.phase === 'queued' && result.point.turnId === latestReceipt?.id) {
        const current = ctx.agents.get(id)
        if (current) wakeCorrection(current)
        else {
          try {
            await lifecycle.withExclusive(id, async ({ agent, resume }) => {
              if (agent) wakeCorrection(agent)
              else await resume(await resumeOptions(source))
            })
          } catch (error) {
            // A competing native opener or the original commit already owns
            // activation. Its agent/created hook observes the same inbox.
            if (error.code !== 'session-changing' && error.name !== 'SessionAlreadyOwnedError') throw error
          }
        }
      }
      result.point = { ...result.point, canInterrupt: false, canDraft: false }
      if (result.point.editable) {
        try {
          const retained = buildLatestSeed(source.events, result.point.turnId, result.point.revision)
          stockTurnClosers(source, retained)
          const volume = process.platform === 'win32' && await sessionVolume(id)
          await assertStockEligible(ctx, id, source, result.point, async () => {
            assertStockTreeIdle(ctx, id)
            await withChildSources(storage, source, 'read', sources =>
              checkVolumePlan(volume, planStockChildren(id, retained.length, sources, checkpoints.forSession(id))))
          })
          const agent = ctx.agents.get(id)
          if (agent && !lifecycle.manages(agent)) {
            throw conflict('stock-foreign-agent', 'Reopen DSH to enable rewind for this already-running conversation.')
          }
        } catch (error) {
          if (error.status !== 409) throw error
          let canInterrupt = false
          let canDraft = false
          const agent = ctx.agents.get(id)
          const managed = agent && lifecycle.manages(agent)
          if (managed && hasActiveWork(agent)) {
            try {
              canInterrupt = await withStopCandidate(agent, result.point, stop => !!stop)
              // The observed running turn can finish while activity is read.
              canDraft = !canInterrupt && result.point.phase === 'running'
            } catch (candidateError) {
              if (candidateError.status !== 409) throw candidateError
              error = candidateError
              canDraft = error.code === 'stock-child-history'
            }
          } else if (managed && result.point.phase === 'running' &&
              ['stock-activity', 'stock-child-history'].includes(error.code)) {
            canDraft = true
          } else if (managed && error.code === 'stock-input-pending') {
            canDraft = onlyStoppedNotices(agent, result.point)
          }
          result.point = { ...result.point, editable: false, canInterrupt, canDraft,
            reasonCode: error.code, reason: error.message, ...(error.blockedChild && { blockedChild: error.blockedChild }) }
        }
      }
      return { ...result, historyRevision: revision }
    } finally { source[Symbol.dispose]() }
  }

  function hasActiveWork(agent) {
    if (agent.status === 'running') return true
    if (!ctx.get('subagents')) return false
    try { assertStockTreeIdle(ctx, agent.id); return false } catch { return true }
  }

  function prepareStop(agent, request) {
    const source = sourceFor(agent.session)
    const { point, retained } = checkedPoint(source, request)
    const suffix = source.events.slice(retained.length)
    if (ctx.workspaceRegistry.archivedSessionIds.includes(agent.id)) {
      throw conflict('stock-archived', 'Restore the archived conversation before editing it.')
    }
    // The durable planner already refuses team and non-continuable histories.
    // When that fact is visible on the parent, refuse before stopping any work.
    const incompatible = source.events.slice(source.inheritedEventCount).find(event =>
      event.type.startsWith('team/') || (event.type === 'user/message' && event.data.source?.kind === 'team-message') ||
      (event.type === 'subagent/catalog' && (event.data.mode !== 'continuable' || event.data.version !== 3)))
    if (incompatible) {
      const error = conflict('stock-child-history', 'This conversation contains an unsupported agent history.')
      if (incompatible.type === 'subagent/catalog') {
        error.blockedChild = { id: incompatible.data.childId, name: incompatible.data.name ?? incompatible.data.childId }
      }
      throw error
    }
    if (agent.inbox.hasPending) throw conflict('stock-input-pending', 'Another input is pending.')
    if (suffix.some(protectedChange)) throw conflict('stock-independent-change', 'A separate setting or plugin record would be lost.')
    if (source.events.findLast(e => e.type === 'compaction/start' || e.type === 'compaction/end')?.type === 'compaction/start') {
      throw conflict('stock-activity', 'Wait for context compaction to finish.')
    }
    if (agent.status === 'running' && !activeTree.isRootTurnOwned(agent, point)) {
      const error = conflict('stock-child-history', 'The running work cannot be separated from another input.')
      const start = source.events.findLastIndex(e => e.type === 'turn/start')
      const other = source.events.slice(start).find(e => e.type === 'user/message' && e.data.source?.senderSessionId &&
        !activeTree.ownsRootInput(agent, point, e.data))
      if (other) {
        const id = other.data.source.senderSessionId
        const catalog = source.events.find(e => e.type === 'subagent/catalog' && e.data.childId === id)
        error.blockedChild = { id, name: catalog?.data.name ?? id }
      }
      throw error
    }
    return activeTree.prepare(agent, point, checkpoints.forSession(agent.id))
  }

  async function withStopCandidate(agent, request, operation) {
    const volume = process.platform === 'win32' && await sessionVolume(agent.id)
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId: agent.id }, () => Promise.resolve([]))
    if (!hasActiveWork(agent)) return operation(null)
    const stop = prepareStop(agent, request)
    if (volume && (stop.childIds.size || stop.waiting || stop.interrupted || hasStockWorkers(sourceFor(agent.session)))) {
      requireWindowsTransaction(volume)
    }
    if (!Array.isArray(activity) || activity.some(item => item.kind !== 'turn' &&
        (item.kind !== 'subagent' || !item.items?.every(child => stop.childIds.has(child.id))))) {
      throw conflict('stock-activity', 'This chat has other active work.')
    }
    // No await between ownership/queue checks and sending the cancel signals.
    return operation(stop)
  }

  async function preview(source, request, checkpoint, fenced = false) {
    const { retained, point } = checkedPoint(source, request)
    const volume = process.platform === 'win32' && await sessionVolume(request.sessionId)
    await assertStockEligible(ctx, request.sessionId, source, point, () => { if (!fenced) assertStockTreeIdle(ctx, request.sessionId) })
    return withChildSources(storage, source, 'read', sources => {
      const { plan, impact, impactRevision } = treeImpact(request, retained, sources, checkpoint)
      checkVolumePlan(volume, plan)
      return { impact, impactRevision }
    })
  }

  function queuedInputs(agent) {
    return [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
  }

  function onlyStoppedNotices(agent, request) {
    const queued = queuedInputs(agent)
    if (!queued.length) return false
    const known = activeTree.knownSettlementIds(agent, request)
    return queued.every(msg => msg.source?.kind === 'subagent-settled' && known.has(msg.id))
  }

  async function prepare(request, record) {
    const id = request.sessionId
    return lifecycle.withExclusive(id, async ({ agent }) => {
      const checkpoint = checkpoints.forSession(id)
      if (!agent) {
        const source = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
        try { return { interrupted: false, ...await preview(source, request, checkpoint) } }
        finally { source[Symbol.dispose]() }
      }
      if (!hasActiveWork(agent) && onlyStoppedNotices(agent, request)) {
        // An earlier stop may have timed out before its final child notice.
        // A new, explicit begin can consume exactly those parked deliveries.
        checkedPoint(sourceFor(agent.session), request)
        for (const msg of queuedInputs(agent)) agent.inbox.remove(msg.id)
      }
      if (hasActiveWork(agent)) {
        await withStopCandidate(agent, request, async stop => {
          if (!stop) return
          const currentTurn = () => agent.session.snapshotEvents().findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
          const initial = agent.status === 'running' ? currentTurn() : undefined
          const signal = initial && stockActivitySignal(agent)
          if (!initial && !stop.interrupted && !stop.waiting) return
          await stop.settle(didStopChild => {
            record.interrupted = !!didStopChild
            if (signal && !signal.aborted && agent.status === 'running' && initial.seq === currentTurn()?.seq) {
              agent.cancel({ kind: 'user' }, { keepInbox: true })
              record.interrupted ||= signal.aborted
            }
          })
          await waitForRoot(agent)
          checkedPoint(sourceFor(agent.session), request)
          if (!record.interrupted) return
          // A closing child is allowed to inject its final notice. Discard
          // only occurrences witnessed by this stop, never a user's queue.
          const queued = queuedInputs(agent)
          if (queued.some(msg => msg.source?.kind !== 'subagent-settled' || !stop.settlementIds.has(msg.id))) {
            throw conflict('stock-input-pending', 'An independent input arrived while stopping.')
          }
          for (const message of queued) agent.inbox.remove(message.id)
        })
      }
      const fenced = !!ctx.get('subagents')
      const project = () => preview(sourceFor(agent.session), request, checkpoint, fenced)
      const result = fenced ? await withStockTreeFence(ctx, id, project) : await project()
      return { interrupted: record.interrupted, ...result }
    })
  }

  // Keep receipts for the clicked admission, including another window's
  // click after the first interruption. Drop them with the native session or
  // when a verified new target supersedes that admission.
  const preparations = new WeakMap()
  function begin(request) {
    const agent = ctx.agents.get(request.sessionId)
    const key = agent && (agent.session[symbols.original] ?? agent.session)
    let group = key && preparations.get(key)
    const previous = group?.records.get(request.requestId)
    if (previous) {
      if (group.turnId !== request.turnId || group.revision !== request.revision) {
        throw conflict('request-id-conflict', 'This request ID identifies another rewind.')
      }
      return previous.promise
    }
    if (group?.pending) throw conflict('session-changing', 'Another rewind is stopping this conversation.')
    if (!group || group.turnId !== request.turnId || group.revision !== request.revision) {
      if (group) checkedPoint(sourceFor(agent.session), request)
      group = { turnId: request.turnId, revision: request.revision, records: new Map() }
      if (key) preparations.set(key, group)
    }
    const record = { interrupted: false }
    group.pending = true
    record.promise = prepare(request, record).catch(error => {
      if (record.interrupted) {
        if (!error.status) error = conflict('stop-incomplete', 'The run was interrupted but the edit could not be prepared.')
        error.interrupted = true
      }
      throw error
    }).finally(() => {
      group.pending = false
      // A settled read is repeatable and has no side effect. Only the click
      // that sent a stop needs its interrupted flag retained after completion.
      if (!record.interrupted) group.records.delete(request.requestId)
    })
    group.records.set(request.requestId, record)
    return record.promise
  }

  async function resumeOptions(source) {
    const selected = source.events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset ??
      source.header.agentPreset
    const { id: preset } = await ctx.agentPresets.resolve(selected)
    const defaults = ctx.agentDefaultModel
    return {
      agentOptions: {
        get provider() { return defaults.currentSelection().provider },
        get model() { return defaults.currentSelection().model },
        get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
      },
      setup: async agentCtx => {
        installModelSelection(agentCtx)
        await ctx.agentPresets.mount(agentCtx, preset)
      },
    }
  }

  async function writeCorrection(lease, source, retained, intended, checkpoint, request) {
    const next = retained.concat(stockTurnClosers(source, retained))
    next.push({ type: 'agent/inbox/spliced', time: Date.now(), seq: next.length,
      data: { target: 'next-turn', start: 0, inserted: [intended] } })
    // A failed or custom delegation can leave a native orphan before the
    // parent catalog is appended. Commit always checks physical membership.
    return withChildSources(storage, source, 'write', async (sources, leases) => {
      let childPlan
      if (request.impactRevision) {
        childPlan = treeImpact(request, retained, sources, checkpoint).plan
      } else if (sources.size === 1 && !hasStockWorkers(source)) {
        await publishNativeHistory(storage, lease, next)
        return []
      } else childPlan = planStockChildren(lease.id, retained.length, sources, checkpoint)
      const changed = []
      for (const [child, decision] of childPlan) {
        if (decision.action === 'keep') continue
        const events = decision.action === 'remove' ? null : sources.get(child).events.slice(0, decision.length)
        changed.push({ lease: leases.get(child), events })
      }
      if (changed.length) await publishNativeTree(storage, lease, next, changed)
      else await publishNativeHistory(storage, lease, next)
      return changed.map(item => item.lease.id)
    })
  }

  // 0.4's full-text index normally appends to the live writer's existing
  // prefix. A scoped search while detached makes DSH reconcile the replaced
  // journal before it starts accepting live events at reused sequence numbers.
  async function refreshSearch(ids) {
    const search = ctx.get('sessionSearch')
    if (typeof search?.searchSession !== 'function') return
    const signal = AbortSignal.timeout(5000)
    for (const sessionId of ids) {
      try {
        if (search.capabilities?.().enabled === false) return
        await search.searchSession({ sessionId, query: marker, limit: 1 }, { signal })
      } catch (error) {
        // A retired child is expected to be missing. An optional index must
        // never prevent resuming a correction already committed to storage.
        if (error?.code !== 'SESSION_SEARCH_SESSION_NOT_FOUND') {
          ctx.logger?.warn?.('Unable to refresh the DSH search index after rewind.')
        }
        if (signal.aborted) return
      }
    }
  }

  async function replace(request, plan) {
    const id = request.sessionId
    const messageId = correctionId(request)
    function previouslyAccepted(source) {
      const found = receipt(source.events, request.requestId)
      // A successful replacement has already retired the original Session's
      // upload receipts. Compare the durable request identity before resolving.
      if (found && found.id !== messageId) {
        throw conflict('request-id-conflict', 'This request ID already identifies a different correction.')
      }
      return !!found
    }
    return lifecycle.withExclusive(id, async ({ agent, dispose, resume }) => {
      const snapshot = agent && sourceFor(agent.session)
      if (snapshot && previouslyAccepted(snapshot)) { wakeCorrection(agent); return }
      const checkpoint = checkpoints.forSession(id)
      async function replaceWhileIdle() {
        let content
        let reviewed
        if (snapshot) {
          const retained = plan(snapshot)
          stockTurnClosers(snapshot, retained)
          // Reject a stale preview before detaching the current session and
          // its live child checkpoint. The locked write path checks once more.
          const volume = process.platform === 'win32' && await sessionVolume(id)
          const checkFamily = () => withChildSources(storage, snapshot, 'read', sources => {
            const plan = request.impactRevision ? treeImpact(request, retained, sources, checkpoint).plan
              : planStockChildren(id, retained.length, sources, checkpoint)
            checkVolumePlan(volume, plan)
          })
          reviewed = latestSubmission(snapshot.events)
          await assertStockEligible(ctx, id, snapshot, reviewed, checkFamily)
          if (request.impactRevision && !hasStockWorkers(snapshot)) await checkFamily()
          content = await correctionContent(ctx, agent, reviewed, request, retained)
          if (agent.status !== 'idle' || agent.session.seq !== snapshot.events.length ||
              agent.inbox.hasPending || typeof agent.wakeDriver !== 'function') {
            throw conflict('session-changed', 'The conversation changed while preparing your edit. Reopen Rewind.')
          }
          await dispose()
        }
        let lease
        try { lease = await storage.open(id, 'write') } catch (error) {
          if (error.name === 'SessionAlreadyOwnedError') throw conflict('stock-other-writer', 'Another DSH process is writing to this chat.')
          throw error
        }
        let options
        let changedChildren = []
        try {
          await recoverNativeTrees(storage, lease)
          const { events } = await lease.read()
          const source = { header: lease.header, events, inheritedEventCount: lease.inheritedEventCount }
          if (previouslyAccepted(source)) options = await resumeOptions(source)
          else {
            const retained = plan(source)
            // The old root is now detached and its replacement cannot open until
            // we release this lease. The planner revalidates all child journals
            // under their own write leases immediately before the shared commit.
            const point = latestSubmission(events)
            await assertStockEligible(ctx, id, source, point, () => assertStockTreeIdle(ctx, id))
            if (reviewed && !isDeepStrictEqual(reviewed.attachments, point.attachments)) {
              throw conflict('attachment-changed', 'The original attachment list changed.')
            }
            content ??= await correctionContent(ctx, agent, point, request, retained)
            const intended = { id: messageId, role: 'user', source: { kind: 'user', rpcId: request.requestId }, content }
            options = await resumeOptions({ header: source.header, events: retained })
            changedChildren = await writeCorrection(lease, source, retained, intended, checkpoint, request)
          }
        } finally { await lease.close() }
        await refreshSearch([id, ...changedChildren])
        const restored = await resume(options)
        wakeCorrection(restored.agent)
      }
      return snapshot && (ctx.get('subagents') || hasStockWorkers(snapshot))
        ? withStockTreeFence(ctx, id, replaceWhileIdle) : replaceWhileIdle()
    })
  }

  const pending = new Map()
  function replaceAndSubmit(request, plan) {
    const key = JSON.stringify([request.sessionId, request.requestId])
    const fingerprint = correctionId(request)
    const inFlight = pending.get(key)
    if (inFlight) {
      if (inFlight.fingerprint !== fingerprint) {
        throw conflict('request-id-conflict', 'This request ID already identifies a different correction.')
      }
      return inFlight.promise
    }
    const promise = replace(request, plan).finally(() => pending.delete(key))
    pending.set(key, { fingerprint, promise })
    return promise
  }

  async function revision(id) {
    const view = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
    try { return receipt(view.events)?.source.rpcId ?? null } finally { view[Symbol.dispose]() }
  }
  return { protocolVersion: 1, observe, begin, replaceAndSubmit, revision, async close() {
    await lifecycle.close()
    activeTree.close()
    checkpoints.close()
    unwatch()
  } }
}
