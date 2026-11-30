import { createRewindBranch, listRewindPoints } from './rewind.js'

export const name = 'dsh-plugin-chat-rewind'
export const inject = [
  'connection',
  'sessionQuery',
  'agents',
  'agentDefaultModel',
  'agentPresets',
  'workspaceRegistry',
]

export function apply(ctx) {
  const pending = new Map()
  // DSH admits the caller and requires an owner Peer for exact Fetch routes.
  for (const [path, operation] of [
    ['/api/rewind/list', listRewindPoints],
    ['/api/rewind/branch', createRewindBranch],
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
          return reply(await operation(ctx, params, pending), 200)
        } catch (error) {
          if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
            return reply({ error: error.message }, error.status)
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
