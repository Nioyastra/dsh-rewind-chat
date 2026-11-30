import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

// View one generation consistently throughout a native read. A staged execution
// gets a real DSH ID before publication and must also stay off the public list.
function viewOf({ owners, executionSessionIds }) {
  const byPublic = new Map(owners.map(o => [o.publicSessionId, o.executionSessionId]))
  const byExecution = new Map(owners.map(o => [o.executionSessionId, o.publicSessionId]))
  const internal = new Set(executionSessionIds)
  function publicId(id) {
    if (byExecution.has(id)) return byExecution.get(id)
    return internal.has(id) || byPublic.has(id) ? null : id
  }
  function executionId(id) {
    if (byPublic.has(id)) return byPublic.get(id)
    return internal.has(id) ? null : id
  }
  // Old children retain their original parent IDs. Follow the entire ancestry
  // so a surviving grandchild cannot reappear under its unchanged direct parent.
  function visibleIds(pairs) {
    const parents = new Map(pairs)
    const visible = new Map()
    for (const id of parents.keys()) {
      const path = new Set()
      let ancestor = id
      while (ancestor !== undefined && !visible.has(ancestor) && !path.has(ancestor) &&
          parents.has(ancestor) && publicId(ancestor) !== null) {
        path.add(ancestor)
        ancestor = parents.get(ancestor)
      }
      const keep = ancestor === undefined || visible.get(ancestor) === true
      for (const child of path) visible.set(child, keep)
    }
    return visible
  }
  return {
    managed: byPublic.size !== 0,
    publicId,
    records(records) {
      if (!byPublic.size) return records
      const visible = visibleIds(records.map(({ header }) => [header.id, header.parentSession]))
      return records.filter(({ header }) => visible.get(header.id))
    },
    rows(items) {
      const ancestry = byPublic.size && items.some(item => item.parentSessionId !== undefined)
        ? visibleIds(items.map(item => [item.sessionId, item.parentSessionId])) : undefined
      return items.flatMap(item => {
        if (ancestry && !ancestry.get(item.sessionId)) return []
        const id = publicId(item.sessionId)
        const parent = item.parentSessionId === undefined ? undefined : publicId(item.parentSessionId)
        if (id === null || parent === null) return []
        if (id === item.sessionId && parent === item.parentSessionId) return [item]
        return [{ ...item, sessionId: id, ...(parent === undefined ? {} : { parentSessionId: parent }) }]
      })
    },
    address(input) {
      if (input.kind === 'session') {
        const sessionId = executionId(input.sessionId)
        return sessionId === null ? null : { ...input, sessionId }
      }
      const parentSessionId = executionId(input.parentSessionId)
      const childSessionId = executionId(input.childSessionId)
      return parentSessionId === null || childSessionId === null ? null : { ...input, parentSessionId, childSessionId }
    },
  }
}

const empty = { owners: [], executionSessionIds: [] }

export async function withGenerationRead(store, operation) {
  if (!store) return operation(viewOf(empty))
  for (let attempt = 0; attempt < 2; attempt++) {
    const snapshot = store.readView()
    const stamp = JSON.stringify(snapshot)
    try {
      const result = await operation(viewOf(snapshot))
      if (JSON.stringify(store.readView()) === stamp) return result
    } catch (error) {
      if (JSON.stringify(store.readView()) === stamp) throw error
    }
    // A publish or reservation raced a cold read. Discard every row from it.
  }
  throw new RemoteError('gateway/cancelled', 'The session generation changed during this read. Reload the session.', {})
}


export function nativeList(ctx, read) {
  return withGenerationRead(ctx.get('sessionGenerations'), async view => {
    const items = view.rows(await read()).filter(item => ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId }))
    return { items }
  })
}

export function nativeSearch(ctx, search) {
  return withGenerationRead(ctx.get('sessionGenerations'), async view => {
    const result = await search(view.records)
    const items = view.rows(result.items).filter(item => ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId }))
    return { ...result, items }
  })
}

export function nativeEvents(ctx, request, read, signal) {
  return withGenerationRead(ctx.get('sessionGenerations'), async view => {
    const address = view.address(request.address)
    const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId
    const missing = () => new RemoteError('session/not-found', 'Session not found', { sessionId: id })
    if (!address) throw missing()
    if (view.managed && address.kind === 'subagent') {
      const available = view.records(await ctx.sessionQuery.listSessions(signal))
      if (!available.some(({ header }) => header.id === address.childSessionId &&
          header.parentSession === address.parentSessionId)) throw missing()
    }
    try {
      return await read({ ...request, address })
    } catch (error) {
      if (error?.code === 'session/not-found') throw missing()
      throw error
    }
  })
}
