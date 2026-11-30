import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { buildLatestSeed, latestSubmission } from './latest.js'
import { assertStockEligible, hasStockWorkers } from './stock-eligibility.js'
import { watchChildCheckpoints } from './stock-child-checkpoints.js'
import { assertStockTreeIdle, withStockTreeFence } from './stock-child-lifecycle.js'
import { planStockChildren } from './stock-child-plan.js'
import { withChildSources } from './stock-child-sessions.js'
import { publishNativeTree, recoverNativeTrees } from './stock-tree-storage.js'
import { installStockLifecycle } from './stock-lifecycle.js'
import { clearStockStaging, conflict, publishNativeHistory, stockStorageAvailable } from './stock-storage.js'

const marker = 'dsh-rewind-v1-'
const owned = message => message?.source?.kind === 'user' && typeof message.source.rpcId === 'string' &&
  typeof message.id === 'string' && message.id.startsWith(marker + message.source.rpcId + '-')

function correctedInput(request) {
  const fingerprint = createHash('sha256').update(JSON.stringify([
    request.sessionId, request.turnId, request.revision, request.text,
  ])).digest('hex')
  return { id: marker + request.requestId + '-' + fingerprint, role: 'user',
    source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: request.text }] }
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

export function createStockOwner(ctx) {
  const storage = ctx.get('sessionPersistence')
  if (!stockStorageAvailable(storage)) return undefined
  const lifecycle = installStockLifecycle(ctx)
  if (!lifecycle) return undefined
  const checkpoints = watchChildCheckpoints(ctx, storage)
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
      if (result.point.editable) {
        try {
          await assertStockEligible(ctx, id, source, result.point, async () => {
            assertStockTreeIdle(ctx, id)
            const cut = buildLatestSeed(source.events, result.point.turnId, result.point.revision).length
            await withChildSources(storage, source, 'read', sources =>
              planStockChildren(id, cut, sources, checkpoints.forSession(id)))
          })
          const agent = ctx.agents.get(id)
          if (agent && !lifecycle.manages(agent)) {
            throw conflict('stock-foreign-agent', 'Reopen DSH to enable rewind for this already-running conversation.')
          }
        } catch (error) {
          if (error.status !== 409) throw error
          result.point = { ...result.point, editable: false, reasonCode: error.code, reason: error.message }
        }
      }
      return { ...result, historyRevision: revision }
    } finally { source[Symbol.dispose]() }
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

  async function writeCorrection(lease, source, retained, intended, checkpoint) {
    if (retained.length < source.inheritedEventCount || retained.length >= source.events.length) {
      throw conflict('invalid-cut', 'The edit would change inherited history or does not remove a submission.')
    }
    const lastTurn = retained.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (lastTurn?.type === 'turn/start') {
      throw conflict('shared-step', 'The preceding model turn has no complete boundary for this edit.')
    }
    const next = [...retained, { type: 'agent/inbox/spliced', time: Date.now(), seq: retained.length,
      data: { target: 'next-turn', start: 0, inserted: [intended] } }]
    // A failed or custom delegation can leave a native orphan before the
    // parent catalog is appended. Commit always checks physical membership.
    await withChildSources(storage, source, 'write', async (sources, leases) => {
      if (sources.size === 1 && !hasStockWorkers(source)) return publishNativeHistory(storage, lease, next)
      const childPlan = planStockChildren(lease.id, retained.length, sources, checkpoint)
      const changed = []
      for (const [child, decision] of childPlan) {
        if (decision.action === 'keep') continue
        const events = decision.action === 'remove' ? null : sources.get(child).events.slice(0, decision.length)
        changed.push({ lease: leases.get(child), events })
      }
      if (changed.length) await publishNativeTree(storage, lease, next, changed)
      else await publishNativeHistory(storage, lease, next)
    })
  }

  async function replace(request, plan) {
    const id = request.sessionId
    const intended = correctedInput(request)
    function previouslyAccepted(source) {
      const found = receipt(source.events, request.requestId)
      if (found && !isDeepStrictEqual(found, intended)) {
        throw conflict('request-id-conflict', 'This request ID already identifies a different correction.')
      }
      return !!found
    }
    return lifecycle.withExclusive(id, async ({ agent, dispose, resume }) => {
      const snapshot = agent && sourceFor(agent.session)
      if (snapshot && previouslyAccepted(snapshot)) { wakeCorrection(agent); return }
      const checkpoint = checkpoints.forSession(id)
      async function replaceWhileIdle() {
        if (snapshot) {
          const retained = plan(snapshot)
          await assertStockEligible(ctx, id, snapshot, latestSubmission(snapshot.events), () =>
            withChildSources(storage, snapshot, 'read', sources => planStockChildren(id, retained.length, sources, checkpoint)))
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
            await assertStockEligible(ctx, id, source, latestSubmission(events), () => assertStockTreeIdle(ctx, id))
            options = await resumeOptions({ header: source.header, events: retained })
            await writeCorrection(lease, source, retained, intended, checkpoint)
          }
        } finally { await lease.close() }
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
    const fingerprint = correctedInput(request).id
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
  return { protocolVersion: 1, observe, replaceAndSubmit, revision, async close() { checkpoints.close(); await lifecycle.close(); unwatch() } }
}
