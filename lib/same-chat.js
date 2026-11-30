import { rewindError } from './history.js'
import { buildLatestSeed, latestSubmission } from './latest.js'

const error = (status, code, message) => Object.assign(rewindError(status, message), { code })

function chatId(params) {
  const id = params.sessionId
  if (typeof id !== 'string' || !id.trim() || id.length > 256) {
    throw error(400, 'invalid-session', 'A conversation ID is required.')
  }
  return id
}

// This is a host capability, not a feature inferred from a DSH version. The
// storage-only experiment under host/ deliberately does not advertise it.
function owner(ctx, fallback) {
  const candidate = ctx.get('chatRewindOwner') ?? fallback
  return candidate?.protocolVersion === 1 &&
    typeof candidate.observe === 'function' && typeof candidate.replaceAndSubmit === 'function'
    ? candidate : undefined
}

function ordinary(source) {
  if (source.header.origin === 'subagent' || source.header.delegationDepth > 0) {
    throw error(409, 'child-session', 'Open the parent conversation to edit your submission.')
  }
}

export async function readRevision(ctx, params, fallback) {
  const id = chatId(params)
  return { revision: await fallback?.revision(id) ?? null }
}

export async function readLatest(ctx, params, fallback) {
  const sessionId = chatId(params)
  const service = owner(ctx, fallback)
  if (!service) return { supported: false, point: null }
  return service.observe(sessionId, source => {
    ordinary(source)
    return { supported: true, point: latestSubmission(source.events) }
  })
}

export async function commitLatest(ctx, params, fallback) {
  const sessionId = chatId(params)
  const { turnId, revision, requestId, text } = params
  if (typeof turnId !== 'string' || !turnId || turnId.length > 256 ||
      !Number.isSafeInteger(revision) || revision < 0 ||
      typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) ||
      typeof text !== 'string' || !text.trim()) {
    throw error(400, 'invalid-replacement', 'A message, its revision, a request ID and replacement text are required.')
  }
  const service = owner(ctx, fallback)
  if (!service) throw error(409, 'host-unsupported', 'This DSH host cannot replace the latest submission in the same conversation.')
  const request = { sessionId, turnId, revision, requestId, text }
  // The owner checks durable retries first and invokes this planner under its
  // admission lock. Planning from the earlier UI observation races native sends.
  await service.replaceAndSubmit(request, source => {
    ordinary(source)
    const retained = buildLatestSeed(source.events, turnId, revision)
    const point = latestSubmission(source.events)
    if (!point.editable) throw error(409, point.reasonCode, point.reason)
    return retained
  })
  return { sessionId, requestId, ...(service === fallback && { refreshHistory: true }) }
}
