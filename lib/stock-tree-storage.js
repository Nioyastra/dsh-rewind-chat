// A native v4 reader opens each session's canonical log. Redirect only the
// affected files through one generation pointer while their real, unchanged
// session.lock inodes are held. The only commit is rename(next, active).
// Both generations are directly usable by DSH even if this plugin disappears.
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { conflict, discardStaging, stageNativeHistory } from './stock-storage.js'
import { commitWindowsTree, requireWindowsTransaction, windowsVolume } from './stock-windows-storage.js'

const prefix = '.dsh-plugin-chat-rewind-tree-v1-'
const ownedName = /^\.dsh-plugin-chat-rewind-tree-v1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(\.preparing)?$/
const logName = /^session\.v4\.jsonl(?:\.zstd)?$/
const unavailable = message => conflict('storage-unsupported', message)

async function syncDir(path) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function writeSynced(path, bytes, mode = 0o600) {
  const handle = await open(path, 'wx', mode)
  try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
}

async function maybeLink(path) {
  try { return await readlink(path) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EINVAL') return undefined
    throw error
  }
}

async function nativePath(store, lease) {
  if (lease?.access !== 'write' || lease.header?.id !== lease.id) throw unavailable('A native write lease is required.')
  const selected = await store.stat(lease.id)
  const path = selected?.location?.path
  if (selected?.formatStatus !== 'current' || selected.location?.kind !== 'jsonl' ||
      selected.header?.id !== lease.id || selected.header.version !== 4 ||
      typeof path !== 'string' || !logName.test(basename(path))) {
    throw unavailable('Tree rewind requires native DSH v4 JSONL files.')
  }
  return path
}

function storeRoot(path) {
  return dirname(dirname(dirname(path)))
}

async function verifyDirectories(path) {
  const parent = dirname(path)
  for (const directory of [dirname(parent), parent]) {
    if (!(await lstat(directory)).isDirectory()) {
      throw unavailable('Tree rewind requires native project and session directories.')
    }
  }
}

function linkText(transaction, entry) {
  return relative(dirname(entry.path), join(transaction, 'active', entry.key))
}

async function installEntryLink(transaction, entry) {
  // Generate a unique stage next to this exact log. A neighboring native
  // writer may enumerate the directory; this name is never a log generation.
  const staged = join(dirname(entry.path), basename(transaction) + '.link')
  await symlink(linkText(transaction, entry), staged)
  await rename(staged, entry.path)
  await syncDir(dirname(entry.path))
}

async function flatten(transaction, entry, generation) {
  const parent = dirname(entry.path)
  const scratch = join(parent, basename(transaction) + '.link')
  if (await maybeLink(entry.path) === linkText(transaction, entry)) {
    if (generation === 'after' && entry.retired) {
      // No source exists behind the pointer: stat/list already report absent.
      await unlink(entry.path)
    } else {
      // Keep the source intact while native readers resolve the outgoing
      // symlink. The normal path and selected backing file name the same inode.
      await rm(scratch, { force: true })
      await link(join(transaction, generation, entry.key), scratch)
      await rename(scratch, entry.path)
    }
  }
  // A process may have died just before rename(link, canonical).
  await rm(scratch, { force: true })
  await syncDir(parent)
}

async function cleanup(transaction, entries, generation) {
  for (const entry of entries) await flatten(transaction, entry, generation)
  // Everything points to ordinary native files now. A crash inside recursive
  // removal must not leave an apparently active transaction missing its manifest.
  const disposable = transaction + '.preparing'
  await rename(transaction, disposable)
  await syncDir(dirname(transaction))
  await rm(disposable, { recursive: true })
  await syncDir(dirname(transaction))
}

function manifestEntries(rootPath, data) {
  const base = storeRoot(rootPath)
  if (!Array.isArray(data) || !data.length) throw unavailable('Unrecognized tree rewind manifest.')
  const entries = data.map(({ id, path, retired }, i) => {
    if (typeof id !== 'string' || !id || typeof path !== 'string' || typeof retired !== 'boolean') {
      throw unavailable('Invalid tree rewind member.')
    }
    const parts = path.split(sep)
    if (parts.length !== 3 || parts.some(p => !p || p === '.' || p === '..') || !logName.test(parts[2])) {
      throw unavailable('Invalid tree rewind log path.')
    }
    return { id, path: join(base, path), key: String(i), retired }
  })
  if (entries[0].path !== rootPath || entries[0].retired ||
      new Set(entries.map(item => item.path)).size !== entries.length ||
      new Set(entries.map(item => item.id)).size !== entries.length) {
    throw unavailable('Inconsistent tree rewind members.')
  }
  return entries
}

// Called with the root's real write lease, before another correction. Recovery
// only puts ordinary files back at their canonical names; it never chooses a
// generation by replaying a transaction. The on-disk active link is definitive.
export async function recoverNativeTrees(store, rootLease, children = []) {
  const rootPath = await nativePath(store, rootLease)
  const parent = dirname(rootPath)
  const held = new Set([rootLease.id, ...children.map(child => (child.lease ?? child).id)])
  for (const dirent of await readdir(parent, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !ownedName.test(dirent.name)) continue
    if (process.platform === 'win32') throw unavailable('Finish the pending POSIX rewind on its original host.')
    await verifyDirectories(rootPath)
    const transaction = join(parent, dirent.name)
    if (dirent.name.endsWith('.preparing')) {
      await rm(transaction, { recursive: true })
      await syncDir(parent)
      continue
    }
    const manifest = JSON.parse(await readFile(join(transaction, 'members.json'), 'utf8'))
    const entries = manifestEntries(rootPath, manifest)
    if (entries[0].id !== rootLease.id) throw unavailable('Unexpected tree rewind owner.')
    const generation = await readlink(join(transaction, 'active'))
    if (generation !== 'before' && generation !== 'after') throw unavailable('Unknown tree rewind generation.')
    await syncDir(transaction)
    const present = []
    for (const entry of entries) {
      try {
        await verifyDirectories(entry.path)
        present.push(entry)
      } catch (error) {
        // If the whole child directory was removed while the plugin was
        // offline, no canonical link still depends on this transaction there.
        if (entry.id === rootLease.id || error.code !== 'ENOENT') throw error
      }
    }
    const opened = []
    try {
      for (const entry of present.slice(1)) {
        if (held.has(entry.id) || await maybeLink(entry.path) !== linkText(transaction, entry)) continue
        // A retired id has no bytes or native writer. A dangling highest
        // generation prevents an independent native creator from reusing it.
        if (generation === 'after' && entry.retired) continue
        let lease
        try { lease = await store.open(entry.id, 'write') } catch (error) {
          if (error.name === 'SessionAlreadyOwnedError') throw conflict('stock-other-writer', 'A native session writer is still in use.')
          throw error
        }
        opened.push(lease)
        if (await nativePath(store, lease) !== entry.path) throw unavailable('Tree member moved during recovery.')
      }
      await cleanup(transaction, present, generation)
    } finally {
      await Promise.all(opened.map(lease => lease.close()))
    }
  }
}

export async function publishNativeTree(store, rootLease, rootEvents, children) {
  await recoverNativeTrees(store, rootLease, children)
  const updates = [{ lease: rootLease, events: rootEvents }, ...children]
  const used = new Set()
  const entries = []
  for (const [index, { lease, events }] of updates.entries()) {
    if (used.has(lease.id) || (!Array.isArray(events) && (index === 0 || events !== null))) {
      throw unavailable('Duplicate or invalid tree rewind revision.')
    }
    used.add(lease.id)
    const path = await nativePath(store, lease)
    // Link targets are relative to this exact physical layout. A relocated
    // session directory could redirect an otherwise valid regular file.
    await verifyDirectories(path)
    const identity = await lstat(path)
    if (!identity.isFile() || identity.nlink !== 1 || (index && storeRoot(path) !== storeRoot(entries[0].path))) {
      throw unavailable('Tree rewind requires regular logs in one native store.')
    }
    if (events === null && (await readdir(dirname(path))).some(name =>
      /^session\.v[0-9]+\.jsonl(?:\.zstd)?$/.test(name) && name !== basename(path))) {
      throw unavailable('A retired child has other native log generations.')
    }
    entries.push({ id: lease.id, path, key: String(index), retired: events === null, mode: identity.mode & 0o777 })
  }

  if (process.platform === 'win32') {
    try {
      for (const [index, entry] of entries.entries()) {
        requireWindowsTransaction(windowsVolume(entry.path))
        if (entry.retired) continue
        const { lease, events } = updates[index]
        const bytes = await store.encodeMaterialization(lease.header, lease.inheritedEventCount, events)
        entry.stage = await stageNativeHistory(entry.path, entry.mode, bytes)
      }
      commitWindowsTree(entries)
    } finally {
      for (const entry of entries) if (entry.stage) await discardStaging(entry.stage)
    }
    return
  }

  const parent = dirname(entries[0].path)
  const base = storeRoot(entries[0].path)
  const transaction = join(parent, prefix + randomUUID())
  const preparing = transaction + '.preparing'
  await mkdir(preparing, { mode: 0o700 })
  let publishedStage = false
  let switched = false
  let durable = false
  try {
    for (const generation of ['before', 'after']) await mkdir(join(preparing, generation), { mode: 0o700 })
    for (const [index, entry] of entries.entries()) {
      await link(entry.path, join(preparing, 'before', entry.key))
      if (!entry.retired) {
        const { lease, events } = updates[index]
        const bytes = await store.encodeMaterialization(lease.header, lease.inheritedEventCount, events)
        await writeSynced(join(preparing, 'after', entry.key), bytes, entry.mode)
      }
    }
    await writeSynced(join(preparing, 'members.json'), JSON.stringify(entries.map(entry => ({
      id: entry.id, path: relative(base, entry.path), retired: entry.retired,
    }))))
    await symlink('before', join(preparing, 'active'))
    await symlink('after', join(preparing, 'next'))
    for (const dir of [join(preparing, 'before'), join(preparing, 'after'), preparing]) await syncDir(dir)
    await rename(preparing, transaction)
    publishedStage = true
    await syncDir(parent)
    for (const entry of entries) await installEntryLink(transaction, entry)
    await rename(join(transaction, 'next'), join(transaction, 'active'))
    switched = true
    await syncDir(transaction)
    durable = true
  } finally {
    if (publishedStage && (!switched || durable)) {
      // On error before the switch, restore the byte-identical originals. If a
      // post-switch cleanup fails, the confirmed generation remains authoritative.
      await cleanup(transaction, entries, switched ? 'after' : 'before')
    } else if (!publishedStage) {
      await rm(preparing, { recursive: true, force: true })
      await syncDir(parent)
    }
    // If syncing the pointer failed, leave all links in place. After a host
    // crash either selection can survive, but they still move as a unit.
  }
}
