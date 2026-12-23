import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAppDatabase } from '../src/main/settings/app-database.ts'

async function fixture (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-db-viewer-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return { root, file: path.join(root, 'app.sqlite'), viewer: createAppDatabase(root) }
}

test('the viewer lists legacy apps and fetches full state and source only on demand', async t => {
  const { file, viewer } = await fixture(t)
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE lightapps (id TEXT PRIMARY KEY, name TEXT, created_at TEXT);
    INSERT INTO lightapps VALUES ('old', 'Legacy', '2025-01-01');
  `)
  assert.deepEqual((await viewer.overview()).lightApps, [
    { id: 'old', name: 'Legacy', createdAt: '2025-01-01', format: 'html' }
  ])
  assert.equal(await viewer.lightApp('old'), null)
  db.exec(`
    CREATE TABLE lightapp_bundles (id TEXT PRIMARY KEY, state TEXT, source TEXT, metadata TEXT, version TEXT, revision INTEGER);
    INSERT INTO lightapps VALUES ('current', 'Budget', '2025-01-02');
  `)
  const bundle = {
    state: JSON.stringify({ note: '预算'.repeat(3000) }),
    source: JSON.stringify({ tsx: 'x'.repeat(4000) }),
    metadata: '{"format":"tsx","description":"Track daily expenses"}', version: 'v1', revision: 3
  }
  db.prepare('INSERT INTO lightapp_bundles VALUES (?, ?, ?, ?, ?, ?)').run('current', ...Object.values(bundle))
  db.exec("BEGIN; UPDATE lightapp_bundles SET state = '{}'")
  const overview = await viewer.overview()
  assert.equal(overview.fullPath, file)
  assert.deepEqual(overview.lightApps[0], {
    id: 'current', name: 'Budget', createdAt: '2025-01-02', format: 'tsx', description: 'Track daily expenses'
  })
  assert.equal(await viewer.lightApp('old'), null)
  assert.deepEqual(await viewer.lightApp('current'), bundle)
  const { rows, rowIds } = await viewer.page('lightapp_bundles', 1, 10)
  assert.ok(rows[0].source.endsWith('…') && rows[0].source.length < 300)
  assert.ok(rows[0].state.length < 300)
  assert.deepEqual({ ...await viewer.record('lightapp_bundles', rowIds[0]) }, { id: 'current', ...bundle })
  db.exec('COMMIT')
  assert.equal((await viewer.lightApp('current')).state, '{}')
})

test('schema, preview and row inspection share one restricted projection', async t => {
  const { file, viewer } = await fixture(t)
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, extra TEXT);
    INSERT INTO settings VALUES ('providers', 'secret', 'secret');
    CREATE TABLE private_table (secret TEXT);
    CREATE VIEW images AS SELECT value FROM settings;
    CREATE TABLE compaction_checkpoints (id TEXT, history_version INTEGER);
    INSERT INTO compaction_checkpoints VALUES ('one', 1196596816533947600), ('two', 7);
  `)
  db.close()
  const original = await fs.readFile(file)
  const overview = await viewer.overview()
  assert.deepEqual(overview.tables.map(table => table.name), ['compaction_checkpoints', 'settings'])
  assert.deepEqual(overview.tables[1].columns, [{ name: 'key', type: 'TEXT', primaryKey: true }])
  assert.deepEqual((await viewer.page('settings', 1, 5)).rows, [{ key: 'providers' }])
  assert.deepEqual({ ...await viewer.record('settings', 1) }, { key: 'providers' })
  for (const table of ['private_table', 'images', 'sqlite_schema', 'SETTINGS', 'settings" --']) {
    await assert.rejects(viewer.page(table, 1, 10))
    await assert.rejects(viewer.record(table, 1))
  }
  const table = 'compaction_checkpoints'
  for (const [page, size] of [[0, 1], [2.5, 1], [1, 101], [1, -1], [Number.MAX_SAFE_INTEGER, 50]]) {
    await assert.rejects(viewer.page(table, page, size))
  }
  assert.deepEqual(await viewer.page(table, 1, 1), {
    total: 2, rows: [{ id: 'two', history_version: 7 }], rowIds: [2]
  })
  const { rows, rowIds } = await viewer.page(table, 2, 1)
  assert.equal(rows[0].history_version, '1196596816533947600')
  assert.equal((await viewer.record(table, rowIds[0])).history_version, '1196596816533947600')
  assert.equal(await viewer.record(table, 99), null)
  assert.deepEqual(await fs.readFile(file), original)
})

test('the viewer neither creates a missing database nor follows a linked one', async t => {
  const { root, file, viewer } = await fixture(t)
  assert.equal(await viewer.overview(), null)
  assert.deepEqual(await fs.readdir(root), [])
  const other = await fixture(t)
  const db = new DatabaseSync(other.file)
  db.exec("CREATE TABLE settings (key TEXT); INSERT INTO settings VALUES ('foreign')")
  db.close()
  await fs.symlink(other.file, file)
  assert.equal(await viewer.overview(), null)
  await assert.rejects(viewer.page('settings', 1, 1))
  assert.equal(await viewer.record('settings', 1), null)
})
