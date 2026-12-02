import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { publishNativeTree, recoverNativeTrees } from '../lib/stock-tree-storage.js'
import { publishNativeHistory } from '../lib/stock-storage.js'
import { commitWindowsTree } from '../lib/stock-windows-storage.js'

const posix = { skip: process.platform === 'win32' }
const ids = ['parent', 'retained', 'retired']
const before = ['original B', 'reply about B', 'B created me']
const after = [['corrected B'], ['remember A'], null]

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-native-tree-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const paths = ids.map((id, i) => join(base, i === 1 ? 'other-project' : 'project', id, 'session.v4.jsonl'))
  const leases = ids.map(id => ({ id, access: 'write', header: { id, version: 4 }, inheritedEventCount: 0, close: async () => {} }))
  const store = {
    stat: async id => {
      const i = ids.indexOf(id)
      await stat(paths[i])
      return { header: leases[i].header, formatStatus: 'current', location: { kind: 'jsonl', path: paths[i] } }
    },
    open: async id => leases[ids.indexOf(id)],
    encodeMaterialization: async (_header, _cut, events) => events.join('\n'),
  }
  for (const [i, path] of paths.entries()) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, before[i])
    await writeFile(join(dirname(path), 'session.lock'), 'original lock')
  }
  const publish = () => publishNativeTree(store, leases[0], after[0],
    leases.slice(1).map((lease, i) => ({ lease, events: after[i + 1] })))
  return { base, paths, leases, store, publish }
}

test('rewrites parent and retained child together, retires a new child, and preserves all native lock inodes', async t => {
  const { paths, publish } = await setup(t)
  const locks = await Promise.all(paths.map(path => stat(join(dirname(path), 'session.lock'))))
  await publish()
  for (let i = 0; i < paths.length; i++) {
    if (i < 2) {
      assert.equal(await readFile(paths[i], 'utf8'), after[i][0])
      assert.ok((await lstat(paths[i])).isFile())
    } else {
      await assert.rejects(lstat(paths[i]), { code: 'ENOENT' })
    }
    assert.deepEqual((await readdir(dirname(paths[i]))).sort(), i < 2 ? ['session.lock', 'session.v4.jsonl'] : ['session.lock'])
    assert.equal((await stat(join(dirname(paths[i]), 'session.lock'))).ino, locks[i].ino)
  }
})

test('failed encoding and older child generations preserve every original byte', async t => {
  const { paths, store, publish } = await setup(t)
  const historic = join(dirname(paths[2]), 'session.v3.jsonl')
  await writeFile(historic, 'historical child')
  await assert.rejects(publish(), { code: 'storage-unsupported' })
  await rm(historic)
  store.encodeMaterialization = async (header) => {
    if (header.id === ids[1]) throw new Error('codec failure')
    return 'temporary data'
  }
  await assert.rejects(publish(), /codec failure/)
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path, 'utf8'))), before)
  assert.deepEqual((await readdir(dirname(paths[0]))).sort(), ['session.lock', 'session.v4.jsonl'])
  for (const path of paths) assert.equal((await lstat(path)).nlink, 1)
})

test('Windows rolls back an already staged parent replacement if retiring a child fails', { skip: process.platform !== 'win32' }, async t => {
  const { paths } = await setup(t)
  const stage = paths[0] + '.pending'
  await writeFile(stage, 'new parent')
  assert.throws(() => commitWindowsTree([{ path: paths[0], stage }, { path: paths[2] + '.missing' }]),
    { code: 'windows-transaction' })
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path, 'utf8'))), before)
  assert.equal(await readFile(stage, 'utf8'), 'new parent')
})

test('a redirected child directory is refused before any canonical path changes', async t => {
  const { base, paths, publish } = await setup(t)
  const directory = dirname(paths[1])
  const moved = join(base, 'moved')
  await rename(directory, moved)
  await symlink(moved, directory, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(publish(), { code: 'storage-unsupported' })
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path, 'utf8'))), before)
  for (const path of paths) assert.ok((await lstat(path)).isFile())
})

for (const selected of ['before', 'after']) {
  test('recovery normalizes the ' + selected + ' generation including native appends made without the plugin', posix, async t => {
    const { base, paths, leases, store } = await setup(t)
    const transaction = join(dirname(paths[0]), '.dsh-plugin-chat-rewind-tree-v1-' + randomUUID())
    for (const name of ['before', 'after']) await mkdir(join(transaction, name), { recursive: true })
    await writeFile(join(transaction, 'members.json'), JSON.stringify(paths.map((path, i) => ({
      id: ids[i], retired: i === 2, path: relative(base, path),
    }))))
    await symlink(selected, join(transaction, 'active'))
    for (const [i, path] of paths.entries()) {
      await link(path, join(transaction, 'before', String(i)))
      if (after[i]) await writeFile(join(transaction, 'after', String(i)), after[i][0])
      // Exercise an interrupted bind before the flip and interrupted flatten
      // after it, in addition to the ordinary selected members.
      if (selected === 'before' && i === 1) continue
      const temp = path + '.temp'
      await symlink(relative(dirname(path), join(transaction, 'active', String(i))), temp)
      await rename(temp, path)
    }
    if (selected === 'after') {
      // Publication always flattens the root first. A fresh root lease must
      // discover this unfinished group even after the root becomes regular.
      const temp = paths[0] + '.flat'
      await link(join(transaction, selected, '0'), temp)
      await rename(temp, paths[0])
      const openLease = store.open
      store.open = async () => { throw Object.assign(Error('other writer'), { name: 'SessionAlreadyOwnedError' }) }
      await assert.rejects(recoverNativeTrees(store, leases[0]), { code: 'stock-other-writer' })
      assert.ok((await lstat(paths[1])).isSymbolicLink())
      assert.ok((await lstat(transaction)).isDirectory())
      store.open = openLease
      // A missing retired child's directory already has no visible binding.
      await rm(dirname(paths[2]), { recursive: true })
    }
    await writeFile(paths[0], '\nNative follow-up', { flag: 'a' })
    await recoverNativeTrees(store, leases[0])
    const root = selected === 'after' ? after[0][0] : before[0]
    assert.equal(await readFile(paths[0], 'utf8'), root + '\nNative follow-up')
    assert.equal(await readFile(paths[1], 'utf8'), selected === 'after' ? after[1][0] : before[1])
    if (selected === 'before') assert.equal(await readFile(paths[2], 'utf8'), before[2])
    else await assert.rejects(lstat(paths[2]), { code: 'ENOENT' })
    await assert.rejects(lstat(transaction), { code: 'ENOENT' })
    for (const path of paths.slice(0, 2)) assert.equal((await lstat(path)).nlink, 1)
    await publishNativeHistory(store, leases[0], ['a later root revision'])
    assert.equal(await readFile(paths[0], 'utf8'), 'a later root revision')
    assert.equal(await readFile(paths[1], 'utf8'), selected === 'after' ? after[1][0] : before[1])
  })
}
