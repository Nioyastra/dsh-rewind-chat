// DSH rc.5 releases each naturally settled child before notifying its parent.
// While a root's native files are being revised, a browser can still address
// a cold child by ID. Fence that admission path for the old root instance.
import { symbols } from '@deepseek-ai/cordis'
import { conflict } from './stock-storage.js'

const guards = new WeakMap()
const busy = () => conflict('stock-activity', 'Wait for this chat and its subagents to finish their current work.')
const unsupported = () => conflict('runtime-unsupported', 'This DSH runtime cannot pause admissions to the subagent tree.')

// rc.5 keeps public status at running while an aborted operation unwinds.
// Its phase owns the original controller; pending work must survive a native
// Stop even when its driver's settlement has not yet reached the idle state.
export function stockActivitySignal(agent) {
  const native = agent[symbols.original] ?? agent
  const phase = native.phase
  if (native.status === 'idle' && phase?.kind === 'idle') return undefined
  const expected = native.status === 'running' ? 'running' : 'maintenance'
  if (phase?.kind !== expected || typeof phase.abort?.signal?.aborted !== 'boolean') {
    throw conflict('runtime-unsupported', 'DSH cannot verify whether this activity is already stopping.')
  }
  return phase.abort.signal
}

export function stockTreeRuntime(ctx, rootId) {
  const service = ctx.get('subagents')
  const manager = (service?.[symbols.original] ?? service)?.manager
  if (!(manager?.resident instanceof Map) || !(manager.materializations instanceof Set) ||
      typeof manager.rootOf !== 'function' || typeof manager.closingTeardownFor !== 'function' ||
      typeof manager.ctx?.agents?.get !== 'function') throw unsupported()
  if (manager.draining) throw busy()
  const root = manager.ctx.agents.get(rootId)
  if (root && manager.closingTeardownFor(root) !== undefined) throw busy()
  return { manager, root }
}

function idleTree(ctx, rootId) {
  const { manager, root } = stockTreeRuntime(ctx, rootId)
  for (const child of manager.resident.values()) if (child.root.id === rootId) throw busy()
  for (const pending of manager.materializations) if (pending.root.id === rootId) throw busy()
  return { manager, root }
}

export function assertStockTreeIdle(ctx, rootId) {
  idleTree(ctx, rootId)
}

// Must be called inside the root's lifecycle.withExclusive. A cold root
// cannot accept a child delivery; the outer lock prevents opening it until
// publication. A new root instance after publication may immediately delegate.
export async function withStockTreeFence(ctx, rootId, operation) {
  const { manager, root } = idleTree(ctx, rootId)
  return withStockAdmissionFence(manager, root, operation)
}

function claimFence(manager, root) {
  let guard = guards.get(manager)
  if (!guard) {
    if (Object.hasOwn(manager, 'closingTeardownFor') || !Object.isExtensible(manager)) throw unsupported()
    const original = manager.closingTeardownFor
    const roots = new Set()
    function closingTeardownFor(agent) {
      // Preserve the native identity check (it rejects obsolete senders)
      // and any concurrent DSH shutdown. Never release a native drain.
      const closing = original.call(this, agent)
      if (closing !== undefined) return closing
      const owner = this.rootOf(agent)
      return roots.has(owner) ? owner : undefined
    }
    Object.defineProperty(manager, 'closingTeardownFor', { configurable: true, writable: true, value: closingTeardownFor })
    guard = { roots, closingTeardownFor }
    guards.set(manager, guard)
  }
  if (guard.roots.has(root)) throw busy()
  guard.roots.add(root)
  return () => {
    guard.roots.delete(root)
    if (!guard.roots.size) {
      if (Object.getOwnPropertyDescriptor(manager, 'closingTeardownFor')?.value === guard.closingTeardownFor) {
        delete manager.closingTeardownFor
      }
      guards.delete(manager)
    }
  }
}

export async function withStockAdmissionFence(manager, root, operation) {
  if (!root) return operation()
  const release = claimFence(manager, root)
  try { return await operation() } finally { release() }
}

// A timed-out stop may settle much later. Restrict the native passive-delivery
// branch to this exact notification stack, without closing the new admission window.
export function withStockPassiveNotice(manager, root, notify) {
  if (guards.get(manager)?.roots.has(root)) return notify()
  let release
  // The host can replace the service after the original stop timed out.
  // Preserve native notification/cleanup if another owner controls admission.
  try { release = claimFence(manager, root) } catch { return notify() }
  try { return notify() } finally { release() }
}
