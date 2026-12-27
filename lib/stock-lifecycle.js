import { getTraceable, symbols } from '@deepseek-ai/cordis'
import { stockConflict } from './stock-eligibility.js'

const raw = value => value?.[symbols.original] ?? value
const busy = () => stockConflict('session-changing', 'This conversation is already changing. Retry when it is ready.')

// DSH dispatches registry opens through the actual AgentLoop service, passing
// the initiating owner context and the caller-traced receiver to each method.
// Preserve both. Each installation watches this instance only, never its class.
function wrapInherited(target, name, wrapper) {
  if (!target || Object.hasOwn(target, name) || typeof target[name] !== 'function' ||
      !Object.isExtensible(target)) return undefined
  const original = target[name]
  function wrapped(...args) { return wrapper(original, this, args) }
  Object.defineProperty(target, name, { configurable: true, writable: true, value: wrapped })
  return () => {
    if (Object.getOwnPropertyDescriptor(target, name)?.value === wrapped) delete target[name]
  }
}

export function installStockLifecycle(ctx) {
  const loop = raw(ctx.get('agentLoop'))
  // Cold sessions have no captured creation context. Reopen them under the
  // native desktop controller so normal use outlives removing this plugin.
  const controller = raw(ctx.get('sessionController'))
  if (loop?.name !== 'agentLoop' || !controller?.ctx || !ctx.agents) return undefined
  const handles = new WeakMap()
  const opening = new Map()
  const exclusive = new Map()
  const detaching = new Set()
  let closing = false
  let closePromise

  // In 0.4 the registry dispatches create, resume and imported data through
  // one factory. Keep its native ownership tracking even for our own resume.
  const unified = typeof loop.startAgent === 'function' && typeof loop.factory?.start === 'function'
  const internalResumes = new WeakSet()
  function factoryCall(method, original, receiver, [owner, options]) {
    if (unified && internalResumes.delete(options)) return Reflect.apply(original, receiver, [owner, options])
    const data = unified && options.kind === 'data' ? options.data : undefined
    const id = method === 'resume' ? options.resumeSessionId : data ? data.header.id : options.sessionId
    if (exclusive.has(id)) {
      // The registry transfers ownership of imported data on entry.
      if (data) return Promise.resolve().then(async () => { await data.close(); throw busy() })
      return Promise.reject(busy())
    }
    opening.set(id, (opening.get(id) ?? 0) + 1)
    return (async () => {
      try {
        const handle = await Reflect.apply(original, receiver, [owner, options])
        const agent = raw(handle.agent)
        // A UI request must not dispose an SDK/ACP-owned root. They may
        // address their old AgentHandle directly, independently of its chat ID.
        if (!closing && owner.fiber === controller.ctx.fiber && agent.session.header.origin !== 'subagent' &&
            !(agent.session.header.delegationDepth > 0)) {
          handles.set(agent, { handle, owner })
        }
        return handle
      } finally {
        const pending = opening.get(id) - 1
        if (pending) opening.set(id, pending)
        else opening.delete(id)
      }
    })()
  }

  const resumeOriginal = loop.resume
  const restores = []
  for (const method of unified ? ['startAgent'] : ['createAgent', 'resume']) {
    const off = wrapInherited(loop, method, (fn, receiver, args) => factoryCall(method, fn, receiver, args))
    if (!off) {
      for (const restore of restores.reverse()) restore()
      return undefined
    }
    restores.push(off)
  }

  // rc.5's controller publishes permanent catalog removal whenever a live
  // Session is disposed, including when its log is still present. During
  // replacement only the writer goes away. Keep the native client attached
  // to the durable chat; let all internal disposal/added events through.
  const restoreEmit = wrapInherited(controller.ctx, 'emit', (original, receiver, args) => {
    if (args[0] === 'api-session/removed' && detaching.has(args[1])) return
    return Reflect.apply(original, receiver, args)
  })
  if (!restoreEmit) {
    for (const restore of restores.reverse()) restore()
    return undefined
  }
  restores.push(restoreEmit)
  const manages = agent => handles.has(raw(agent))
  async function withExclusive(id, callback) {
    if (closing || opening.has(id) || exclusive.has(id)) throw busy()
    const agent = ctx.agents.get(id)
    const held = agent && handles.get(raw(agent))
    if (agent && !held) {
      throw stockConflict('stock-foreign-agent', 'Reopen DSH before editing a chat that was active at installation.')
    }
    const gate = Promise.withResolvers()
    exclusive.set(id, gate.promise)
    let undoFence
    let detached = false
    try {
      return await callback({
        agent,
        async dispose() {
          if (!agent || detached || raw(ctx.agents.get(id)) !== raw(agent) ||
              agent.status !== 'idle' || agent.inbox.hasPending) throw busy()
          // An rc.5 maintenance phase reports "idle". Reserve that real phase
          // synchronously and release it before disposing (dispose waits for it).
          const session = raw(agent.session)
          const sequence = session.seq
          let maintenance
          try { maintenance = agent.runMaintenance(() => Promise.resolve()) }
          catch { throw stockConflict('stock-activity', 'Wait for the current maintenance operation to finish.') }
          // All native prompt admissions, queue edits and control changes append
          // to the old Session synchronously. Reject a previously resolved
          // writer during drain instead of accepting an input then discarding it.
          undoFence = wrapInherited(session, 'append', () => { throw busy() })
          await maintenance
          if (!undoFence || session.seq !== sequence || agent.inbox.hasPending || agent.status !== 'idle') throw busy()
          detaching.add(id)
          try { await held.handle.dispose() }
          finally { detaching.delete(id) }
          if (ctx.agents.get(id) || ctx.sessions.get(id)) throw busy()
          detached = true
        },
        async resume(options) {
          if ((agent && !detached) || ctx.agents.get(id) || ctx.sessions.get(id)) throw busy()
          const owner = held?.owner ?? controller.ctx
          let handle
          if (unified) {
            const request = { ...options, kind: 'resume', sessionId: id }
            internalResumes.add(request)
            handle = await loop.factory.start(owner, request)
          } else {
            handle = await Reflect.apply(resumeOriginal, getTraceable(owner, loop), [
              owner, { ...options, resumeSessionId: id },
            ])
          }
          handles.set(raw(handle.agent), { handle, owner })
          return handle
        },
      })
    } finally {
      undoFence?.()
      exclusive.delete(id)
      gate.resolve()
    }
  }
  function close() {
    if (closePromise) return closePromise
    closing = true
    closePromise = (async () => {
      await Promise.allSettled([...exclusive.values()])
      for (const restore of restores.reverse()) restore()
    })()
    return closePromise
  }
  ctx.effect(() => close, 'chatRewind.factoryObserver')
  return { manages, withExclusive, close }
}
