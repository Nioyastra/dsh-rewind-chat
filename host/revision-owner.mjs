// Host integration prototype. This module is excluded from the installed plugin.
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { GenerationStore, replacementFingerprint } from './generation-store.mjs'

const conflict = (code, message) => Object.assign(new Error(message), { status: 409, code })

export class RevisionOwner {
  constructor(ctx, path) {
    this.ctx = ctx
    this.store = new GenerationStore(path, ctx.sessionPersistence)
    this.admissions = new Map()
    this.settlements = new Set()
    this.unsubscribe = ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message' || event.surfaceOp !== 'append' || !event.data.source?.rpcId) return
      const pending = this.store.pendingAdmission(session.id)
      if (pending?.id !== event.data.id) return
      // Let all synchronous append observers (including the writer) finish.
      const task = Promise.resolve().then(() => this.settle(session, pending)).catch(() => {
        ctx.logger?.warn?.('Corrected input will be reconciled on the next activation.')
      })
      this.settlements.add(task)
      void task.finally(() => this.settlements.delete(task))
    }, { global: true })
  }

  async close() {
    this.unsubscribe()
    await Promise.allSettled([...this.settlements])
    this.store.close()
  }

  async settle(session, message) {
    if (!await this.ctx.sessions.flush(session)) throw new Error('No durable writer for corrected input')
    this.store.admitted(session.id, message.source.rpcId)
  }

  // Native writes to one public chat must enter the same queue as replacement.
  // Other chats remain independent. Internal worker deliveries continue to be
  // addressed to the execution that created the worker.
  async withAdmission(id, operation) {
    const job = (this.admissions.get(id) ?? Promise.resolve()).then(operation)
    const settled = job.catch(() => {})
    this.admissions.set(id, settled)
    try { return await job }
    finally { if (this.admissions.get(id) === settled) this.admissions.delete(id) }
  }

  async observe(id, project) {
    const { generation, executionSessionId } = this.store.resolve(id)
    this.store.current(id, generation)
    const source = await this.ctx.sessionQuery.observeSession(executionSessionId, { projectionMode: 'none' })
    try {
      this.store.current(id, generation)
      return project(source)
    } finally { source[Symbol.dispose]() }
  }

  async replaceAndSubmit(request, plan) {
    const { sessionId, requestId, turnId, revision, text } = request
    const replacement = { turnId, revision, text }
    return this.withAdmission(sessionId, async () => {
      const head = this.store.resolve(sessionId)
      const previous = this.store.receipt(sessionId, requestId)
      if (previous) {
        if (previous.replacementFingerprint !== replacementFingerprint(replacement)) {
          throw conflict('request-id-conflict', 'This request ID was already used with a different edit.')
        }
        // A lost reply can be retried after a later edit. Never wake an old execution.
        if (previous.executionSessionId === head.executionSessionId) await this.activate(head.executionSessionId)
        return
      }

      let result
      if (this.ctx.agents.get(head.executionSessionId)) {
        result = await this.store.replaceLiveHistory(sessionId, {
          expectedGeneration: head.generation, requestId, replacement,
        }, physical => {
          const session = this.ctx.agents.get(physical)?.session
          if (!session) throw conflict('session-changed', 'The conversation changed while saving the edit.')
          const source = { header: session.header, events: session.snapshotEvents() }
          return { header: source.header, events: plan(source) }
        })
      } else {
        const stamp = await this.ctx.sessionPersistence.stat(head.executionSessionId)
        if (!stamp) throw Object.assign(new Error('Conversation not found.'), { status: 404 })
        const events = await this.observe(sessionId, plan)
        result = await this.store.replaceColdHistory(sessionId, {
          expectedGeneration: head.generation, expectedRevision: stamp.revision, requestId, events, replacement,
        })
      }
      await this.activate(result.executionSessionId)
    })
  }

  async activate(id) {
    const agent = this.ctx.agents.get(id) ?? await this.resume(id)
    const message = this.store.pendingAdmission(id)
    if (!message) return
    // Resume restores an inbox but does not wake it. Use DSH's ordinary
    // admission so the first corrected turn wakes exactly like a native send.
    const admitted = agent.session.snapshotEvents().some(event =>
      event.type === 'agent/inbox/spliced' && event.data.inserted.some(item => item.id === message.id))
    if (!admitted) {
      agent.followup(message)
    } else if (agent.inbox.nextTurn.some(item => item.id === message.id)) {
      if (!agent.wakePending?.(message.id)) {
        throw conflict('pending-wake-unavailable', 'The host could not resume the already queued correction.')
      }
    }
    if (!await this.ctx.sessions.flush(agent.session)) throw new Error('No durable writer for corrected input')
    // A claimed/delivered or explicitly removed message already has a durable
    // outcome. A still-pending one needs the outbox after a crash.
    if (!agent.inbox.nextTurn.some(item => item.id === message.id)) await this.settle(agent.session, message)
  }

  async resume(id) {
    const source = await this.ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
    let preset
    try {
      const selected = source.events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset
      preset = (await this.ctx.agentPresets.resolve(selected ?? source.header.agentPreset)).id
    } finally { source[Symbol.dispose]() }
    const options = this.ctx.agentDefaultModel.currentSelection()
    const handle = await this.ctx.agents.resume({
      resumeSessionId: id, agentOptions: options,
      setup: async agentCtx => {
        installModelSelection(agentCtx)
        await this.ctx.agentPresets.mount(agentCtx, preset)
      },
    })
    return handle.agent
  }
}
