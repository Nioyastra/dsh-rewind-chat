import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { publishNativeHistory } from '../lib/stock-storage.js'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-stock-publish-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'session.v4.jsonl')
  await writeFile(path, 'old content', { mode: 0o600 })
  const header = { id: 'root', version: 4 }
  const store = { stat: async () => ({ header, formatStatus: 'current', location: { kind: 'jsonl', path } }),
    encodeMaterialization: async () => 'replacement content' }
  return { directory, path, store, lease: { id: 'root', access: 'write', inheritedEventCount: 0, header } }
}

test('publishes one complete native generation at its original path, without leaving the old file', async t => {
  const { directory, path, store, lease } = await fixture(t)
  const old = await stat(path)
  await publishNativeHistory(store, lease, [])
  assert.equal(await readFile(path, 'utf8'), 'replacement content')
  assert.notEqual((await stat(path)).ino, old.ino)
  assert.deepEqual(await readdir(directory), ['session.v4.jsonl'])
})

test('readonly access, incompatible format and encoding failure preserve the complete original', async t => {
  const { directory, path, store, lease } = await fixture(t)
  await assert.rejects(publishNativeHistory(store, { ...lease, access: 'read' }, []), { code: 'storage-unsupported' })
  await assert.rejects(publishNativeHistory({ ...store, stat: async()=>({ formatStatus: 'migration-required' }) }, lease, []),
    { code: 'storage-unsupported' })
  await assert.rejects(publishNativeHistory({ ...store, encodeMaterialization: () => { throw Error('codec failed') } }, lease, []),
    /codec failed/)
  assert.equal(await readFile(path, 'utf8'), 'old content')
  assert.deepEqual(await readdir(directory), ['session.v4.jsonl'])
})
