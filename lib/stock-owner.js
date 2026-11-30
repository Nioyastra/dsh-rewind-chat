import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { assertStockEligible } from './stock-eligibility.js'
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
          await assertStockEligible(ctx, id, source, result.point)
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

  async function replace(request, plan) {
    const id = request.sessionId
    const intended = correctedInput(request)
    return lifecycle.withExclusive(id, async ({ agent, dispose, resume }) => {
      function previouslyAccepted(source) {
        const found = receipt(source.events, request.requestId)
        if (found && !isDeepStrictEqual(found, intended)) {
          throw conflict('request-id-conflict', 'This request ID was already used for another correction.')
        }
        return !!found
      }
      if (agent) {
        const snapshot = sourceFor(agent.session)
        if (previouslyAccepted(snapshot)) { wakeCorrection(agent); return }
        plan(snapshot)
        await assertStockEligible(ctx, id, snapshot)
        if (agent.status !== 'idle' || agent.session.seq !== snapshot.events.length ||
            agent.inbox.hasPending || typeof agent.wakeDriver !== 'function') {
          throw conflict('session-changed', 'The conversation changed while preparing your edit. Reopen Rewind.')
        }
        await dispose()
      }
      // Another process can win between disposal and this claim. In that case
      // native open rejects before we change its history.
      let lease
      try { lease = await storage.open(id, 'write') }
      catch (error) {
        if (error.name === 'SessionAlreadyOwnedError') {
          throw conflict('stock-other-writer', 'Another DSH process is writing this conversation.')
        }
        throw error
      }
      let options
      try {
        const { events } = await lease.read()
        const source = { header: lease.header, events, inheritedEventCount: lease.inheritedEventCount }
        if (previouslyAccepted(source)) options = await resumeOptions(source)
        else {
          const retained = plan(source)
          await assertStockEligible(ctx, id, source)
          if (retained.length < source.inheritedEventCount || retained.length >= events.length) {
            throw conflict('invalid-cut', 'The edit would change inherited history or does not remove a submission.')
          }
          const lastTurn = retained.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
          if (lastTurn?.type === 'turn/start') {
            throw conflict('shared-step', 'The preceding model turn has no complete boundary for this edit.')
          }
          const next = [...retained, { type: 'agent/inbox/spliced', time: Date.now(), seq: retained.length,
            data: { target: 'next-turn', start: 0, inserted: [intended] } }]
          options = await resumeOptions({ header: source.header, events: next })
          await publishNativeHistory(storage, lease, next)
        }
      } finally { await lease.close() }
      const restored = await resume(options)
      wakeCorrection(restored.agent)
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

  return { protocolVersion: 1, observe, replaceAndSubmit, async close() { await lifecycle.close(); unwatch() } }
}
