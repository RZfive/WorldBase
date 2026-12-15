import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readConversationTokenUsage } from '../src/main/settings/conversation-token-usage.ts'

async function fixture (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-conversation-usage-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return { root, file: path.join(root, 'app.sqlite') }
}

test('groups committed Rust usage across calls and models by exact conversation ID', async t => {
  const { root, file } = await fixture(t)
  const writer = new DatabaseSync(file)
  try {
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE usage (conversation_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cost REAL);
      INSERT INTO usage VALUES
        ('chat', 'first', 20, 5, 0.10),
        ('chat', 'second', 8, 3, 0.00),
        ('chat_member', 'first', 11, 0, 0.01),
        ('__proto__', 'first', 0, 2, 0.00),
        ('missing', 'first', 0, 0, 9.00),
        ('invalid', 'first', -1, 5, 0.00),
        ('invalid', 'first', 'unknown', 10, 0.00),
        ('invalid', 'first', 9007199254740992, 0, 0.00),
        ('  ', 'first', 100, 100, 0.00),
        (NULL, 'first', 100, 100, 0.00);
      BEGIN;
      INSERT INTO usage VALUES ('chat', 'second', 101, 21, 0.00);
    `)
    assert.deepEqual(await readConversationTokenUsage(root), {
      chat: { inputTokens: 28, outputTokens: 8 },
      chat_member: { inputTokens: 11, outputTokens: 0 },
      ['__proto__']: { inputTokens: 0, outputTokens: 2 }
    })
    writer.exec('COMMIT')
    assert.deepEqual((await readConversationTokenUsage(root)).chat, { inputTokens: 129, outputTokens: 29 })
  } finally {
    writer.close()
  }
})

test('missing, legacy or corrupt databases leave storage inspection available without creating or modifying history', async t => {
  const { root, file } = await fixture(t)
  assert.deepEqual(await readConversationTokenUsage(root), {})
  assert.deepEqual(await fs.readdir(root), [])
  const legacy = new DatabaseSync(file)
  legacy.exec('CREATE TABLE usage (input_tokens INTEGER, output_tokens INTEGER)')
  legacy.close()
  const original = await fs.readFile(file)
  assert.deepEqual(await readConversationTokenUsage(root), {})
  assert.deepEqual(await fs.readFile(file), original)
  await fs.writeFile(file, 'not a database')
  assert.deepEqual(await readConversationTokenUsage(root), {})
  assert.equal(await fs.readFile(file, 'utf8'), 'not a database')
})

test('a linked database outside the profile is skipped', async t => {
  const { root, file } = await fixture(t)
  const external = await fixture(t)
  const db = new DatabaseSync(external.file)
  db.exec("CREATE TABLE usage (conversation_id TEXT, input_tokens INTEGER, output_tokens INTEGER); INSERT INTO usage VALUES ('other', 1, 2)")
  db.close()
  await fs.symlink(external.file, file)
  assert.deepEqual(await readConversationTokenUsage(root), {})
})
