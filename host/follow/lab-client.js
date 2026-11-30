// Native client-controller test seam for rc.5. A disposable host exposes its durable
// generation to the two open test tabs. Released clients must not reach into Session.
function installControllerProbe(ctx, React) {
  const observed = new Map()
  // Read-only diagnostics for the test; the driver cannot trigger a refresh.
  window.__rewindNativeProbe = { snapshot: id => observed.get(id) }
  ctx.effect(() => () => { delete window.__rewindNativeProbe })

  function Watch({ id, controller }) {
    React.useEffect(() => {
      let generation
      let timer
      const abort = new AbortController()
      async function check() {
        try {
          // Local polling substitutes for an upstream generation-bearing control stream.
          const response = await fetch('api/rewind-lab/resolve', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: id }), signal: abort.signal })
          if (!response.ok) throw new Error('Generation read failed: HTTP ' + response.status)
          const head = await response.json()
          if (abort.signal.aborted) return
          if (head.publicSessionId !== id || !Number.isSafeInteger(head.generation)) throw new Error('Invalid generation')
          if (generation === undefined) {
            generation = head.generation
            observed.set(id, { generation })
          } else if (head.generation > generation) {
            const before = controller.eventSource.getSnapshot().entries.at(-1)?.event.seq
            const oldProjection = controller.projections.seqOf('inbox')
            // Test fixture assumes no pending optimistic local sends or old in-flight non-journal reads.
            controller.projections.clear()
            if (controller.projections.seqOf('inbox') !== undefined) throw new Error('The old inbox watermark survived')
            await controller.resync()
            if (abort.signal.aborted) return
            if (controller.getSnapshot().openState !== 'open') throw new Error('Journal failed to reopen')
            generation = head.generation
            const after = controller.eventSource.getSnapshot().entries.at(-1)?.event.seq
            observed.set(id, { generation, before, after, oldProjection, newProjection: controller.projections.seqOf('inbox') })
          }
        } catch (error) {
          if (!abort.signal.aborted) observed.set(id, { generation, error: String(error) })
        } finally {
          if (!abort.signal.aborted) timer = setTimeout(check, 100)
        }
      }
      void check()
      return () => { clearTimeout(timer); abort.abort() }
    }, [id, controller])
    return null
  }
  const name = 'conversation.input.dock'
  ctx.slots.inject(name, () => ctx.slots.register({
    name, id: 'rewind-lab-generation-watch', order: 99,
    inject: id => ({ id, controller: ctx.sessions.binding(id).session }),
  }, Watch))
}
