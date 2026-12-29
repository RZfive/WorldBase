// From apps/electron after cargo build -p worldbase-app-server in harness-rs:
// WORLDBASE_RUST_HARNESS="$PWD/../../harness-rs/target/debug/worldbase-app-server" pnpm test:skills
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import './register-ts-hooks.mjs'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'

test('MCP skills cross the desktop bridge and expire on disconnect or disable', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 30_000
}, async t => {
  const binary = process.env.WORLDBASE_RUST_HARNESS
  await fs.access(binary, fs.constants.X_OK)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-skill-mcp-'))
  const cwd = path.join(root, 'workspace')
  const dataDir = path.join(root, 'state')
  const program = path.join(cwd, 'server.mjs')
  await fs.mkdir(cwd)
  await fs.mkdir(dataDir)
  await fs.copyFile(fileURLToPath(new URL('./fixtures/skill-mcp-stdio.mjs', import.meta.url)), program)
  const transcript = async () => {
    const uri = 'docs://audit/review/SKILL.md'
    const snapshot = await client.lookupMcpSkill(config.id, uri)
    return JSON.parse(snapshot.skills.find(skill => skill.uri === uri).description)
  }
  const config = {
    id: '团队:docs', name: 'Docs', enabled: true, transport: 'stdio', command: process.execPath,
    args: [program],
    cwd, env: {}, url: '', headers: {}, timeoutMs: 5000
  }
  const client = new RustHarnessClient({
    workspace: cwd, dataDir, getMcpServers: () => [config], onEvent () {}
  })
  // The harness starts in the temporary workspace, including with a relative override.
  process.env.WORLDBASE_RUST_HARNESS = path.resolve(binary)
  t.after(async () => {
    process.env.WORLDBASE_RUST_HARNESS = binary
    const stopped = client.child && once(client.child, 'close')
    client.dispose()
    await stopped
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })

  await client.syncMcpServers()
  const current = async () => (await client.getMcpState()).servers[0]
  assert.equal((await current()).status, 'disconnected')
  const server = await client.refreshMcpServer(config.id)
  assert.equal(server.status, 'connected', server.error)
  assert.equal(server.capabilities.skills, true)
  assert.equal(server.skillsError, undefined)
  assert.equal(server.skills.length, 1)
  const listed = server.skills[0]
  assert.equal(listed.id, 'mcp-skill:' + Buffer.from(config.id).toString('hex') + ':skill://team/review/SKILL.md')
  assert.equal(listed.dynamic, false)
  assert.match(listed.revision, /^sha256:[a-f0-9]{64}$/)
  assert.ok(listed.files.some(file => file.relativePath === 'references/guide.md' &&
    file.size === Buffer.byteLength('检查清单 · Team review')))
  assert.deepEqual((await current()).skills, [listed])

  const uri = 'docs://other/review/SKILL.md'
  const found = await client.lookupMcpSkill(config.id, uri)
  assert.equal(found.skills.length, 2)
  assert.deepEqual((await current()).skills, found.skills)
  const other = found.skills.find(skill => skill.uri === uri)
  assert.equal(other.name, listed.name)
  assert.notEqual(other.id, listed.id)
  const first = await transcript()
  assert.deepEqual(first.calls.filter(call => call.method.startsWith('skills/') || call.method === 'resources/read'), [
    { method: 'skills/list' }, { method: 'skills/get', uri }
  ], 'catalog discovery must not fetch any file contents')
  assert.equal(await client.readMcpSkillFile(other.id, 'SKILL.md'),
    '---\nname: review\ndescription: Other review\n---\nUse references/guide.md.\n')
  assert.equal(await client.readMcpSkillFile(listed.id, 'references/guide.md'), '检查清单 · Team review')
  await assert.rejects(client.readMcpSkillFile(listed.id, 'references/changed.md'), /digest mismatch/)
  await assert.rejects(client.readMcpSkillFile(listed.id, 'not-listed.md'), /manifest/)

  const closed = await client.disconnectMcpServer(config.id)
  assert.equal(closed.status, 'disconnected')
  assert.deepEqual(closed.skills, [])
  await assert.rejects(client.readMcpSkillFile(other.id, 'SKILL.md'), /not connected/)
  const refreshed = await client.refreshMcpServer()
  assert.deepEqual(refreshed.servers[0].skills, [listed])
  await assert.rejects(client.readMcpSkillFile(other.id, 'SKILL.md'), /not found/)
  const second = await transcript()
  assert.notEqual(first.peer, second.peer)
  assert.equal([...first.calls, ...second.calls].filter(call => call.method === 'initialize').length, 2)
  await assert.rejects(fs.access(path.join(cwd, 'forbidden')))
  config.enabled = false
  await client.syncMcpServers()
  const disabled = await current()
  assert.equal(disabled.enabled, false)
  assert.deepEqual(disabled.skills, [])
  await assert.rejects(client.lookupMcpSkill(config.id, uri), /disabled/)
  await assert.rejects(client.readMcpSkillFile(listed.id, 'SKILL.md'), /not connected|disabled/)
})
