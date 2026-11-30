// Isolated rc.5 experiment for an ordinary logical root. The notifier and control
// baseline are separate integration surfaces. No released client mounts this.
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

export async function* nativeFollow(ctx, request, signal, follow) {
  const store = ctx.get('sessionGenerations')
  if (!store) {
    yield* follow(request)
    return
  }
  // Child address translation requires the worker ownership map.
  const id = request.address.kind === 'session' ? request.address.sessionId : request.address.childSessionId
  const missing = () => new RemoteError('session/not-found', 'Session not found', { sessionId: id })
  if (request.address.kind !== 'session' || !ctx.remoteAccess.allows({ kind: 'session', id }) ||
      store.readView().executionSessionIds.includes(id)) throw missing()
  const head = store.resolve(id)
  const physical = { ...request, address: { kind: 'session', sessionId: head.executionSessionId } }
  // Never forward an already-queued event or assistant chunk from a superseded execution.
  for await (const frame of follow(physical)) {
    if (signal.aborted) return
    if (store.resolve(id).generation !== head.generation) break
    yield frame.type === 'snapshot' ? { ...frame, header: { ...frame.header, id } } : frame
  }
  // An EOF triggers an ordinary carrier retry, whose existing cursor cannot regress.
  // The separate generation notice disposes the old logical journal and starts a new one.
  if (!signal.aborted && store.resolve(id).generation !== head.generation) {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }
}
