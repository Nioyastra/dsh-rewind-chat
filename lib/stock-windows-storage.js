import { createRequire } from 'node:module'
import { join, toNamespacedPath } from 'node:path'
import { stockConflict as conflict } from './stock-eligibility.js'

let files, transactions

// Resolve the FFI shipped with the selected DSH JSONL provider. Desktop and
// CLI profiles install plugins separately from the host's native modules.
function fileApi() {
  if (files !== undefined) return files
  try {
    const provider = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session-persistence-jsonl')
    const ffi = createRequire(provider)('koffi')
    const kernel = ffi.load('kernel32.dll')
    const bind = (name, result, args) => kernel.func('__stdcall', name, result, args)
    files = { ffi, bind,
      move: bind('MoveFileExW', 'int', ['str16', 'str16', 'uint32']),
      volumePath: bind('GetVolumePathNameW', 'int', ['str16', 'void *', 'uint32']),
      volumeInfo: bind('GetVolumeInformationW', 'int', ['str16', 'void *', 'uint32', 'void *', 'void *', 'void *', 'void *', 'uint32']),
      driveType: bind('GetDriveTypeW', 'uint32', ['str16']),
      lastError: bind('GetLastError', 'uint32', []),
    }
  } catch { files = null }
  return files
}

function transactionApi() {
  if (transactions !== undefined) return transactions
  try {
    const { ffi, bind } = fileApi()
    const ktm = ffi.load(join(process.env.SystemRoot, 'System32', 'ktmw32.dll'))
    const tx = (name, result, args) => ktm.func('__stdcall', name, result, args)
    transactions = {
      create: tx('CreateTransaction', 'intptr_t', ['void *', 'void *', 'uint32', 'uint32', 'uint32', 'uint32', 'str16']),
      commit: tx('CommitTransaction', 'int', ['intptr_t']),
      rollback: tx('RollbackTransaction', 'int', ['intptr_t']),
      close: bind('CloseHandle', 'int', ['intptr_t']),
      move: bind('MoveFileTransactedW', 'int', ['str16', 'str16', 'void *', 'void *', 'uint32', 'intptr_t']),
      remove: bind('DeleteFileTransactedW', 'int', ['str16', 'intptr_t']),
    }
  } catch { transactions = null }
  return transactions
}

export function windowsStorageAvailable() { return !!fileApi() }

const volumeError = () => conflict('windows-volume', 'Store this DSH conversation on a local NTFS volume to rewind it.')
const transactionError = () => conflict('windows-transaction', 'Windows could not update the related chats in one NTFS transaction.')

export function windowsVolume(path) {
  const api = fileApi()
  const mount = Buffer.alloc(32768 * 2)
  if (!api || !path || !api.volumePath(toNamespacedPath(path), mount, mount.length / 2)) throw volumeError()
  const root = mount.toString('utf16le').split('\0', 1)[0]
  const flags = Buffer.alloc(4)
  const name = Buffer.alloc(256 * 2)
  if (![2, 3].includes(api.driveType(root)) ||
      !api.volumeInfo(root, null, 0, null, null, flags, name, name.length / 2) ||
      name.toString('utf16le').split('\0', 1)[0] !== 'NTFS') throw volumeError()
  return { transactions: !!(flags.readUInt32LE() & 0x00200000) && !!transactionApi() }
}

export function requireWindowsTransaction(volume) {
  if (!volume.transactions) throw transactionError()
}

export function replaceWindowsFile(stage, path) {
  const api = fileApi()
  // MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
  if (!api.move(toNamespacedPath(stage), toNamespacedPath(path), 9)) {
    throw conflict('windows-replace', `Windows could not replace the chat file (error ${api.lastError()}).`)
  }
}

export function commitWindowsTree(entries) {
  const tx = transactionApi()
  if (!tx) throw transactionError()
  const handle = tx.create(null, null, 0, 0, 0, 0, null)
  if (handle === -1 || handle === -1n) throw transactionError()
  let committed = false
  try {
    for (const { path, stage } of entries) {
      const target = toNamespacedPath(path)
      const ok = stage ? tx.move(toNamespacedPath(stage), target, null, null, 1, handle) : tx.remove(target, handle)
      if (!ok) throw transactionError()
    }
    // Synchronous commit is the sole publication point for every native log.
    // Windows also aborts the pending transaction if this process exits.
    if (!tx.commit(handle)) throw transactionError()
    committed = true
  } finally {
    if (!committed) tx.rollback(handle)
    tx.close(handle)
  }
}
