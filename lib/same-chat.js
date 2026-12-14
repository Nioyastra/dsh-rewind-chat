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
    return { supported: true, point: latestSubmission(source.events, service === fallback) }
  })
}

function targetRequest(params) {
  const sessionId = chatId(params)
  const { turnId, revision, requestId } = params
  if (typeof turnId !== 'string' || !turnId || turnId.length > 256 ||
      !Number.isSafeInteger(revision) || revision < 0 ||
      typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw error(400, 'invalid-replacement', 'A message, its revision and a request ID are required.')
  }
  return { sessionId, turnId, revision, requestId }
}

export async function beginLatest(ctx, params, fallback) {
  const request = targetRequest(params)
  const service = owner(ctx, fallback)
  if (service !== fallback || typeof service?.begin !== 'function') {
    throw error(409, 'host-unsupported', 'This host cannot prepare a running correction.')
  }
  return service.begin(request)
}

export async function commitLatest(ctx, params, fallback) {
  const request = targetRequest(params)
  const { sessionId, turnId, revision, requestId } = request
  if (params.attachments !== undefined) {
    if (!Array.isArray(params.attachments)) throw error(400, 'invalid-replacement', 'Expected an attachment list.')
    const seen = new Set()
    request.attachments = params.attachments.map(item => {
      // Only an index in the locked original prompt or an upload receipt
      // scoped to this conversation can authorize a file.
      if (item && typeof item === 'object' && Object.keys(item).length === 1) {
        if (Number.isSafeInteger(item.original) && item.original >= 0 && !seen.has(item.original)) {
          seen.add(item.original)
          return { original: item.original }
        }
        if (typeof item.receiptId === 'string' && item.receiptId && !seen.has(item.receiptId)) {
          seen.add(item.receiptId)
          return { receiptId: item.receiptId }
        }
      }
      throw error(400, 'invalid-replacement', 'Invalid or duplicate attachment selection.')
    })
  }
  if (typeof params.text !== 'string' || (!params.text.trim() && !request.attachments?.length) ||
      (params.impactRevision !== undefined &&
        (typeof params.impactRevision !== 'string' || !/^[a-f0-9]{64}$/.test(params.impactRevision)))) {
    throw error(400, 'invalid-replacement', 'Replacement text and a valid impact revision are required.')
  }
  request.text = params.text
  if (params.impactRevision !== undefined) request.impactRevision = params.impactRevision
  const service = owner(ctx, fallback)
  if (!service || ((request.impactRevision || request.attachments) && service !== fallback)) {
    throw error(409, 'host-unsupported', 'This DSH host cannot accept this correction.')
  }
  // The owner checks durable retries first and invokes this planner under its
  // admission lock. Planning from the earlier UI observation races native sends.
  await service.replaceAndSubmit(request, source => {
    ordinary(source)
    const retained = buildLatestSeed(source.events, turnId, revision)
    const point = latestSubmission(source.events, service === fallback)
    if (!point.editable) throw error(409, point.reasonCode, point.reason)
    return retained
  })
  return { sessionId, requestId, ...(service === fallback && { refreshHistory: true }) }
}
