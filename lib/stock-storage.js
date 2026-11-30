import { lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export const conflict = (code, message) => Object.assign(new Error(message), { status: 409, code })

// rc.5's JSONL adapter owns canonical path selection and its Zstandard codec.
// The caller must hold its real native write lease until publication is durable.
export function stockStorageAvailable(store) {
  return process.platform !== 'win32' && store?.name === 'session-persistence-jsonl' &&
    typeof store.open === 'function' && typeof store.stat === 'function' &&
    typeof store.encodeMaterialization === 'function'
}

const stageName = '.dsh-plugin-chat-rewind-v1.pending'

// Each DSH session has its own directory and writer lease. A broker that
// currently owns that lease may reclaim a staging file from a killed predecessor.
async function discardStaging(path) {
  try { await unlink(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function clearStockStaging(store, sessionId) {
  const selected = await store.stat(sessionId)
  if (selected?.location?.kind === 'jsonl' && selected.header.id === sessionId) {
    await discardStaging(join(dirname(selected.location.path), stageName))
  }
}

export async function publishNativeHistory(store, lease, events) {
  const selected = await store.stat(lease.id)
  if (selected?.formatStatus !== 'current' || selected.location?.kind !== 'jsonl' ||
      selected.header.id !== lease.id || selected.header.version !== 4 ||
      !/^session\.v4\.jsonl(?:\.zstd)?$/.test(basename(selected.location.path)) ||
      lease.access !== 'write' || lease.header.id !== lease.id) {
    throw conflict('storage-unsupported', 'This conversation is not in the supported native DSH v4 storage format.')
  }
  const path = selected.location.path
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1) {
    throw conflict('storage-unsupported', 'This chat uses a linked or non-regular storage file.')
  }
  // A crash before rename leaves the original intact. Afterwards the complete
  // correction and its admitted user input are at the original native path.
  const bytes = await store.encodeMaterialization(lease.header, lease.inheritedEventCount, events)
  const parent = dirname(path)
  const temp = join(parent, stageName)
  const directory = await open(parent, 'r')
  let staged = false
  try {
    await discardStaging(temp)
    const output = await open(temp, 'wx', stat.mode & 0o777)
    staged = true
    try {
      await output.writeFile(bytes)
      await output.sync()
    } finally { await output.close() }
    await rename(temp, path)
    staged = false
    await directory.sync()
  } finally {
    try {
      if (staged) await unlink(temp)
    } finally { await directory.close() }
  }
}
