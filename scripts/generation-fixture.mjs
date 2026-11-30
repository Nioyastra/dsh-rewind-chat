// Loaded only by generation-host-test.py inside a disposable synthetic DSH profile.
import { join } from 'node:path'
import { RevisionOwner } from '../host/revision-owner.mjs'
import { commitLatest, readLatest } from '../lib/same-chat.js'

export function mountExperiment(ctx) {
  const owner = new RevisionOwner(ctx, join(process.env.DSH_HOME, 'experiment.sqlite'))
  ctx.effect(() => () => owner.close())
  // The read-path adapter uses the same mapping. The shipped plugin's generic
  // capability stays absent until *all* ordinary Desktop entry points use it.
  ctx.provide('sessionGenerations', owner.store)
  ctx.provide('rewindAdmissions', { run: (id, operation) => owner.withAdmission(id, () => {
    const head = owner.store.resolve(id)
    owner.store.current(id, head.generation)
    return operation(head.executionSessionId)
  }) })
  ctx.effect(async () => {
    for (const execution of owner.store.pendingExecutions()) await owner.activate(execution)
  })
  const local = { get: () => ({
    protocolVersion: 1, observe: owner.observe.bind(owner), replaceAndSubmit: owner.replaceAndSubmit.bind(owner),
  }) }
  for (const [name, action] of Object.entries({
    latest: params => readLatest(local, params),
    commit: params => commitLatest(local, params),
    resolve: params => owner.store.resolve(params.sessionId),
    // Explicit diagnostic control; bypasses the native UI, which is exercised separately.
    events: params => owner.observe(params.sessionId, source => source.events),
  })) {
    ctx.connection.fetch.register({ path: '/api/rewind-lab/' + name, methods: ['POST'],
      requestBody: 'buffered', async fetch(request) {
        try { return Response.json(await action(await request.json())) }
        catch (error) { return Response.json({ error: error.message, code: error.code }, { status: error.status ?? 500 }) }
      } })
  }
}
