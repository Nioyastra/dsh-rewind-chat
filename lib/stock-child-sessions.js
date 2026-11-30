import { conflict } from './stock-storage.js'

// An interrupted creation may have left a native child without a parent
// catalog entry. Enumerate headers independently and let the planner compare
// both directions of every edge. Read bodies only for descendants of this root.
export async function withChildSources(store, root, access, operation) {
  const byParent = new Map()
  for (const { header } of await store.list()) {
    if (header.origin !== 'subagent' || !header.parentSession) continue
    const siblings = byParent.get(header.parentSession) ?? []
    siblings.push(header.id)
    byParent.set(header.parentSession, siblings)
  }
  const ids = new Set([root.header.id])
  for (const parent of ids) {
    for (const child of byParent.get(parent) ?? []) {
      if (ids.has(child)) throw conflict('stock-child-history', 'Ambiguous child session identity.')
      ids.add(child)
    }
  }
  ids.delete(root.header.id)
  const leases = new Map()
  const sources = new Map([[root.header.id, root]])
  try {
    for (const id of [...ids].sort()) {
      let lease
      try { lease = await store.open(id, access) } catch (error) {
        if (error.name === 'SessionAlreadyOwnedError') throw conflict('stock-other-writer', 'A child session is still in use.')
        throw error
      }
      leases.set(id, lease)
      const { events } = await lease.read()
      sources.set(id, { header: lease.header, inheritedEventCount: lease.inheritedEventCount, events })
    }
    return await operation(sources, leases)
  } finally {
    await Promise.all([...leases.values()].map(lease => lease.close()))
  }
}
