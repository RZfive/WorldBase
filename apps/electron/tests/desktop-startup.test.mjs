import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { findLegacyUserDataPaths, migrateUserDataForRename } from '../electron/main-process/user-data-migration.ts'
import { withStartupDeadline } from '../electron/main-process/startup.ts'

async function profile (t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'worldbase-startup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, current: path.join(dir, 'WorldBase'), legacy: path.join(dir, 'The World'), other: path.join(dir, 'the-world') }
}

test('a fresh profile has no migration source or discovery writes', async t => {
  const { dir, current } = await profile(t)
  assert.deepEqual(await findLegacyUserDataPaths(dir, current), [])
  assert.deepEqual(await readdir(dir), [])
})

test('old cache, a zero-byte file and .DS_Store do not trigger migration', async t => {
  const { dir, current, legacy, other } = await profile(t)
  await mkdir(path.join(legacy, 'Cache'), { recursive: true })
  await writeFile(path.join(legacy, 'Cache', 'cached'), 'cache')
  await writeFile(path.join(legacy, 'settings.json'), '')
  await mkdir(path.join(other, 'projects'), { recursive: true })
  await writeFile(path.join(other, 'projects', '.DS_Store'), '')
  assert.deepEqual(await findLegacyUserDataPaths(dir, current), [])
  assert.deepEqual((await readdir(legacy)).sort(), ['Cache', 'settings.json'])
})

test('old settings and projects are found even when the new profile has not been created', async t => {
  const { dir, current, legacy, other } = await profile(t)
  await mkdir(legacy)
  await writeFile(path.join(legacy, 'settings.json'), '{"theme":"dark"}')
  await mkdir(path.join(other, 'projects', 'example'), { recursive: true })
  assert.deepEqual(await findLegacyUserDataPaths(dir, current), [legacy, other])
  assert.deepEqual(await findLegacyUserDataPaths(dir, legacy), [other])
})

test('an aborted migration cannot begin copying or deleting a source', async t => {
  const { legacy } = await profile(t)
  await mkdir(legacy)
  await writeFile(path.join(legacy, 'settings.json'), '{"theme":"dark"}')
  await assert.rejects(migrateUserDataForRename([legacy], AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(await readdir(legacy), ['settings.json'])
})

test('startup deadlines preserve success and report the stage of a failure', async () => {
  assert.equal(await withStartupDeadline('Ready', 1000, () => 42), 42)
  await assert.rejects(withStartupDeadline('Local services', 1000, () => { throw new Error('unavailable') }), /Local services: unavailable/)
  let rejectLate
  const pending = new Promise((_resolve, reject) => { rejectLate = reject })
  await assert.rejects(withStartupDeadline('Legacy data check', 5, () => pending), /Legacy data check timed out/)
  rejectLate(new Error('late I/O failure'))
})
