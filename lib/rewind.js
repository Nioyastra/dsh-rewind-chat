import { createHash, randomUUID } from 'node:crypto'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { cleanPrefix, indexHistory, rewindError } from './history.js'

async function withSource(ctx, sessionId, operation) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256) {
    throw rewindError(400, 'A source conversation ID is required.')
  }
  let source
  try {
    source = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
  } catch (error) {
    if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw rewindError(404, 'Source conversation not found.')
    throw error
  }
  try {
    if (source.header.origin === 'subagent' || source.header.delegationDepth > 0) {
      throw rewindError(409, 'Open the parent conversation to rewind a user turn.')
    }
    return await operation(source)
  } finally {
    source[Symbol.dispose]()
  }
}

export function listRewindPoints(ctx, { sessionId }) {
  return withSource(ctx, sessionId, source => ({ points: indexHistory(source.events).map(entry => entry.point) }))
}

async function branchExists(ctx, id) {
  if (ctx.agents.get(id)) return true
  try {
    const existing = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
    existing[Symbol.dispose]()
    return true
  } catch (error) {
    if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return false
    throw error
  }
}

export async function createRewindBranch(ctx, { sessionId, turnId, requestId }, pending) {
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(requestId))) {
    throw rewindError(400, 'Invalid rewind request ID.')
  }
  // The same dialog can lose its response after DSH has already committed a
  // branch. Its request ID identifies that branch, even after a host restart.
  const key = requestId === undefined ? randomUUID()
    : createHash('sha256').update(JSON.stringify([sessionId, turnId, requestId])).digest('hex')
  const childId = 'session-' + key
  if (pending.has(childId)) return pending.get(childId)
  const creation = openBranch(ctx, sessionId, turnId, childId, requestId !== undefined)
  pending.set(childId, creation)
  try {
    return await creation
  } finally {
    pending.delete(childId)
  }
}

function openBranch(ctx, sessionId, turnId, childId, retryable) {
  if (typeof turnId !== 'string' || !turnId) throw rewindError(400, 'Choose a user turn to rewind.')
  return withSource(ctx, sessionId, async source => {
    const selected = indexHistory(source.events).find(entry => entry.point.turnId === turnId)
    if (!selected) throw rewindError(409, 'The selected turn is unavailable. Reopen the rewind dialog.')
    if (!selected.point.rewindable) throw rewindError(409, selected.point.reason)
    const workspace = ctx.workspaceRegistry.list().find(item => item.sessionIds.includes(sessionId))
    // Forge may reclaim a checkout its creator owned when that chat is archived.
    // This shortcut only archives plain chats; leave managed checkouts to Forge.
    const ownsCheckout = source.events.some(event =>
      event.seq >= source.inheritedEventCount && event.type === 'plugin:worktree/created')
    const result = ownsCheckout ? { sessionId: childId, archiveSkipped: 'managed-worktree' } : { sessionId: childId }
    if (retryable && await branchExists(ctx, childId)) return attachBranch(ctx, result, workspace)
    const prefix = cleanPrefix(source.events, selected.length)
    const presetAtCut = prefix.findLast(e => e.type === 'agent-preset/selected')?.data.agentPreset ?? source.header.agentPreset
    const preset = (await ctx.agentPresets.resolve(presetAtCut)).id
    const { provider, model } = ctx.agentDefaultModel.currentSelection()
    await ctx.agents.create({
      sessionId: childId,
      ...(prefix.length ? { seed: buildForkSeed(prefix, prefix.length - 1), inheritedEventCount: prefix.length } : {}),
      meta: { cwd: source.header.cwd, agentPreset: preset, isSeeded: prefix.length > 0 },
      agentOptions: { provider, model },
      setup: async agentCtx => {
        installModelSelection(agentCtx)
        await ctx.agentPresets.mount(agentCtx, preset)
      },
    })
    return attachBranch(ctx, result, workspace)
  })
}

async function attachBranch(ctx, result, workspace) {
  try {
    if (workspace && !workspace.sessionIds.includes(result.sessionId)) await workspace.attachSession(result.sessionId)
    return result
  } catch {
    ctx.logger?.warn?.('Created rewind branch %s but could not attach it to the workspace', result.sessionId)
    return { ...result, warning: 'workspace-attach-failed' }
  }
}
