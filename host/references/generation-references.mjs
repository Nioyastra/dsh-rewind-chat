// Experimental adapter for DSH's cross-chat @ snapshot reader, independent of navigation.
import { withGenerationRead } from './generation-reads.mjs'

export function referenceCandidates(ctx, target, list, label) {
  return withGenerationRead(ctx.get('sessionGenerations'), async view => {
    const records = view.records(await list()).filter(({ header }) =>
      header.id !== target && view.publicId(header.id) !== target)
    const items = label(records.map((record, index) => ({ record, index })))
    if (!view.managed) return items
    return items.map(item => {
      const physicalId = item.record.header.id
      const id = view.publicId(physicalId)
      if (id === physicalId) return item
      const record = { ...item.record, header: { ...item.record.header, id } }
      return { ...item, record, label: item.label === physicalId ? id : item.label,
        displayTitle: item.displayTitle === physicalId ? id : item.displayTitle }
    })
  })
}

export function referenceSnapshots(ctx, target, inputs, signal) {
  return withGenerationRead(ctx.get('sessionGenerations'), async view => {
    // Keep the released read policy when this host has no managed revisions.
    // When mapping is active also validate the entire worker ancestry.
    const visible = view.managed
      ? new Set(view.records(await ctx.sessionQuery.listSessions(signal)).map(record => record.header.id))
      : null
    return Promise.all(inputs.map(async input => {
      const physical = view.address({ kind: 'session', sessionId: input.sessionId })?.sessionId
      if (!physical || physical === target || (visible && !visible.has(physical))) {
        throw new Error('Referenced conversation is unavailable.')
      }
      const snapshot = await ctx.sessionQuery.readSurface(physical)
      if (snapshot.session.id !== physical) throw new Error('Referenced conversation changed during the read.')
      return { input, snapshot: physical === input.sessionId ? snapshot :
        { ...snapshot, session: { ...snapshot.session, id: input.sessionId } } }
    }))
  })
}
