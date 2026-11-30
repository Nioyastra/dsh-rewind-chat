import { buildLatestSeed, latestSubmission } from './latest.js'

export function stockConflict(code, message) {
  return Object.assign(new Error(message), { status: 409, code })
}

const independentSettings = new Set([
  'model/selection', 'agent-preset/selected', 'permission/preset', 'approval/policy',
  'sandbox/mode', 'plan/mode', 'working-directory/change', 'goal/change',
  'schedule/change', 'subagent/model-selection-policy',
])
const workerSources = new Set(['subagent-settled', 'agent-message', 'team-message'])
const workerMessage = message => workerSources.has(message?.source?.kind)
function workerHistory(event) {
  return event.type === 'subagent/catalog' || event.type.startsWith('team/') ||
    (event.type === 'user/message' && workerMessage(event.data)) ||
    (event.type === 'agent/inbox/spliced' && event.data.inserted?.some(workerMessage))
}
function protectedChange(event) {
  return independentSettings.has(event.type) || event.type.startsWith('plugin:') ||
    (event.type === 'session/title' && event.data.source?.kind === 'user')
}

// The same physical identity would also be reachable by any child that used it
// before this edit. Until child state itself has a rewind primitive, refuse it.
export async function assertStockEligible(ctx, id, source, point = latestSubmission(source.events)) {
  const { header, events } = source
  if (header.origin === 'subagent' || header.delegationDepth > 0) {
    throw stockConflict('child-session', 'Open the parent conversation to edit its latest message.')
  }
  if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
    throw stockConflict('stock-archived', 'Restore the archived conversation before editing it.')
  }
  if (events.some(workerHistory)) {
    throw stockConflict('stock-child-history', 'This chat has a child agent whose history cannot be rewound.')
  }
  if (!point?.editable || point.phase !== 'completed') {
    throw stockConflict(point?.reasonCode ?? 'stock-activity', point?.reason ?? 'Wait for the latest message to finish.')
  }
  // Those records own user decisions and external resources (including Git
  // worktrees). Their payloads cannot be blindly copied across a shortened
  // history; an earlier intact record is safe without any transformation.
  if (events.some(protectedChange)) {
    const retained = buildLatestSeed(events, point.turnId, point.revision)
    if (events.slice(retained.length).some(protectedChange)) {
      throw stockConflict('stock-independent-change', 'The edit would also remove a separate setting or plugin record.')
    }
  }
  const live = ctx.agents.get(id)
  // Maintenance reports an idle status to the UI, so also check the durable
  // compaction/turn boundaries. Fold the two inbox lengths even on cold opens.
  const queueLengths = { 'next-turn': 0, 'next-step': 0 }
  let openTurn = false
  let compacting = false
  for (const event of events) {
    if (event.type === 'turn/start') openTurn = true
    if (event.type === 'turn/end') openTurn = false
    if (event.type === 'compaction/start') compacting = true
    if (event.type === 'compaction/end') compacting = false
    if (event.type === 'agent/inbox/spliced') {
      const { target, inserted, removedCount = 0 } = event.data
      if (!Object.hasOwn(queueLengths, target) || !Array.isArray(inserted)) {
        throw stockConflict('history-unsupported', 'The pending input history could not be verified.')
      }
      queueLengths[target] += inserted.length - removedCount
    }
  }
  if (live?.inbox.hasPending || Object.values(queueLengths).some(length => length !== 0)) {
    throw stockConflict('stock-input-pending', 'Wait for all pending input to finish.')
  }
  if (openTurn || compacting || (live && live.status !== 'idle')) {
    throw stockConflict('stock-activity', 'Wait for the current work to finish.')
  }
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
  if (!Array.isArray(activity) || activity.length) {
    throw stockConflict('stock-activity', 'This conversation still has active work.')
  }
}
