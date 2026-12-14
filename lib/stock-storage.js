import { lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { replaceWindowsFile, windowsStorageAvailable, windowsVolume } from './stock-windows-storage.js'

export const conflict = (code, message) => Object.assign(new Error(message), { status: 409, code })

// rc.5's JSONL adapter owns canonical path selection and its Zstandard codec.
// The caller must hold its real native write lease until publication is durable.
export function stockStorageAvailable(store) {
  // In 0.3 the Cordis service name is shared by all backends. JSONL still
  // identifies its writer tracker and provides the native materializer.
  const jsonl = store?.name === 'session-persistence-jsonl' ||
    (store?.name === 'sessionPersistence' && store.tracker?.name === 'session-persistence-jsonl')
  return jsonl && (process.platform !== 'win32' || windowsStorageAvailable()) &&
    typeof store.open === 'function' && typeof store.stat === 'function' &&
    typeof store.encodeMaterialization === 'function'
}

const stageName = '.dsh-plugin-chat-rewind-v1.pending'

// Each DSH session has its own directory and writer lease. A broker that
// currently owns that lease may reclaim a staging file from a killed predecessor.
export async function discardStaging(path) {
  try { await unlink(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

// Each caller holds this session's native write lease. Only a completely
// written and flushed file is handed to the platform's publication operation.
export async function stageNativeHistory(path, mode, bytes) {
  const temp = join(dirname(path), stageName)
  await discardStaging(temp)
  const output = await open(temp, 'wx', mode)
  try {
    try {
      await output.writeFile(bytes)
      await output.sync()
    } finally { await output.close() }
  } catch (error) {
    await discardStaging(temp)
    throw error
  }
  return temp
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
  const windows = process.platform === 'win32'
  if (windows) windowsVolume(path)
  const directory = windows ? null : await open(dirname(path), 'r')
  let temp
  try {
    temp = await stageNativeHistory(path, stat.mode & 0o777, bytes)
    if (windows) replaceWindowsFile(temp, path)
    else await rename(temp, path)
    temp = undefined
    await directory?.sync()
  } finally {
    try {
      if (temp) await discardStaging(temp)
    } finally { await directory?.close() }
  }
}
