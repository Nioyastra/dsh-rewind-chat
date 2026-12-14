import { createStockOwner } from './stock-owner.js'
import { beginLatest, commitLatest, readLatest, readRevision } from './same-chat.js'

export const name = 'dsh-rewind-chat'
export const inject = [
  'connection', 'sessions', 'agents', 'agentLoop', 'sessionQuery', 'sessionPersistence',
  'agentPresets', 'agentDefaultModel', 'workspaceRegistry', 'sessionController',
  'attachments', 'fileUploads', 'llm',
]

export function apply(ctx) {
  const stock = createStockOwner(ctx)
  if (stock) ctx.effect(() => () => stock.close())
  // DSH admits the caller and requires an owner Peer for exact Fetch routes.
  for (const [path, operation] of [
    ['/api/rewind/latest', readLatest],
    ['/api/rewind/revision', readRevision],
    ['/api/rewind/begin', beginLatest],
    ['/api/rewind/commit', commitLatest],
  ]) {
    ctx.connection.fetch.register({
      path,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const mediaType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
        if (mediaType !== 'application/json') {
          return reply({ error: 'Expected an application/json request.' }, 415)
        }

        let params
        try {
          params = await request.json()
        } catch {
          return reply({ error: 'Invalid JSON.' }, 400)
        }
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          return reply({ error: 'Expected a JSON object.' }, 400)
        }

        try {
          return reply(await operation(ctx, params, stock), 200)
        } catch (error) {
          if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
            return reply({ error: error.message, ...(error.code && { code: error.code }),
              ...(error.blockedChild && { blockedChild: error.blockedChild }),
              ...(error.attachmentName && { attachmentName: error.attachmentName }),
              ...(error.interrupted && { interrupted: true }) }, error.status)
          }
          ctx.logger?.warn?.('Rewind request failed (%s)', error?.name ?? 'unknown error')
          return reply({ error: 'Rewind request failed. See the DSH log for details.' }, 500)
        }
      },
    })
  }
}

function reply(value, status) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}
