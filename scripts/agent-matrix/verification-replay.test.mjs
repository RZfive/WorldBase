import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { finish } from './offline-cli.mjs'
import { replayVerification } from './verification-replay.mjs'

const verify = ['coding_verify', {}]
const partial = ['finish_task', { status: 'partial', task_summary: 'Diagnostic observation.' }]
const task = { id: 'confinement', projectChecks: true, files: {}, prompt: 'Check the project.' }
const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN

test('verification replay rejects paths, injected actions and successful observation-only finishes', async t => {
  const repair = { ...task, requireVerification: true }
  await assert.rejects(replayVerification(t, { ...task, files: { '../escape': '' } },
    () => [verify, partial]), /Invalid verification fixture path/)
  if (process.platform !== 'darwin') return
  await assert.rejects(replayVerification(t, repair, () => [
    ['write_workspace_file', { file_path: '../escape', content: 'no' }], verify, finish
  ]), /Invalid verification fixture path/)
  await assert.rejects(replayVerification(t, repair, () => [
    ['run_shell_command', { command: 'true' }], verify, finish
  ]), assert.AssertionError)
  await assert.rejects(replayVerification(t, repair, () => [
    ['coding_verify', { command: 'true' }], finish
  ]), assert.AssertionError)
  await assert.rejects(replayVerification(t, task, () => [verify, finish]), assert.AssertionError)
})

test('an untrusted executable of the correct size is never launched, even to probe its version', { skip }, async t => {
  const dir = mkdtempSync('/private/tmp/wb-fake-client-')
  const original = process.env.WORLDBASE_BENCH_BIN
  t.after(() => {
    process.env.WORLDBASE_BENCH_BIN = original
    rmSync(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'worldbase')
  const marker = join(dir, 'started')
  writeFileSync(file, '#!/bin/sh\necho ran > "' + marker + '"\necho worldbase-sandbox-v1\n', { mode: 0o700 })
  truncateSync(file, statSync(resolve(original)).size)
  process.env.WORLDBASE_BENCH_BIN = file
  await assert.rejects(replayVerification(t, task, () => [verify, partial]), /matching local/)
  assert.equal(existsSync(marker), false)
})

test('coding_verify isolates guest files, child processes, secrets and loopback from the CLI host', { skip }, async t => {
  const listener = createServer(socket => socket.destroy())
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok))
  t.after(() => listener.close())
  const dir = mkdtempSync('/private/tmp/wb-host-private-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const secret = join(dir, 'sentinel')
  writeFileSync(secret, 'private')
  const files = { 'boundary.test.mjs': `import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
test('confinement', async () => {
  const file = ${JSON.stringify(secret)}
  const denied = e => ['EPERM', 'EACCES'].includes(e.code)
  assert.throws(() => fs.readFileSync(file), denied)
  assert.throws(() => fs.writeFileSync(file, 'outside'), denied)
  assert.equal(process.env.WORLDBASE_E2E_API_KEY, undefined)
  const child = spawnSync('/bin/cat', [file], { encoding: 'utf8' })
  assert.equal(child.status, 1)
  assert.equal(child.stdout, '')
  fs.writeFileSync('inside-only', 'ok')
  await assert.rejects(new Promise((ok, fail) => {
    const socket = net.connect(${listener.address().port}, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); ok() }).once('error', fail)
    socket.setTimeout(2500, () => socket.destroy(new Error('unexpected timeout')))
  }), denied)
  console.log('containment checked')
})
` }
  const { requests, workspace } = await replayVerification(t, { ...task, files }, () => [verify, partial])
  const receipt = JSON.parse(requests[1].messages.at(-1).content)
  assert.equal(receipt.passed, true, JSON.stringify(receipt.outcomes))
  assert.match(receipt.outcomes[0].stdout, /containment checked/)
  assert.equal(readFileSync(secret, 'utf8'), 'private')
  assert.equal(existsSync(join(workspace, 'inside-only')), false)
})
