import { symbols } from '@deepseek-ai/cordis'
import { assertStockTreeIdle } from './stock-child-lifecycle.js'
import { withChildSources } from './stock-child-sessions.js'
import { hasStockWorkers } from './stock-eligibility.js'

const raw = session => session?.[symbols.original] ?? session

// Observe admissions without delaying DSH's normal prompt path. If a child
// writes before we finish reading the tree, the offsets are not a snapshot.
// Discard them and require independent evidence in the saved journals instead.
export function watchChildCheckpoints(ctx, store) {
  const latest = new WeakMap()
  const reading = new Set()
  const off = ctx.on('session/event', (session, event) => {
    if (session.header.origin === 'subagent') {
      for (const changed of reading) changed.add(session.id)
      return
    }
    if (event.type !== 'agent/inbox/spliced') return
    const users = event.data.inserted.filter(message => message.source?.kind === 'user')
    if (!users.length) return
    const key = raw(session)
    latest.delete(key)
    if (users.length !== 1) return
    const events = session.snapshotEvents()
    const root = { header: session.header, events, inheritedEventCount: session.inheritedEventCount }
    if (!hasStockWorkers(root) || events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')?.type !== 'turn/end') return
    try { assertStockTreeIdle(ctx, session.id) } catch { return }
    const changed = new Set()
    reading.add(changed)
    const pending = { rootId: session.id, turnId: users[0].id, revision: event.seq }
    latest.set(key, pending)
    void withChildSources(store, root, 'read', sources => {
      if (latest.get(key) !== pending || [...changed].some(id => sources.has(id))) return
      const children = new Map()
      for (const [id, source] of sources) if (id !== session.id) children.set(id, source.events.length)
      pending.children = children
    }).catch(() => { /* An unavailable checkpoint never changes prompt admission. */ }).finally(() => reading.delete(changed))
  }, { global: true })
  return {
    forSession(id) {
      const saved = latest.get(raw(ctx.sessions.get(id)))
      return saved?.children ? saved : undefined
    },
    close: off,
  }
}
