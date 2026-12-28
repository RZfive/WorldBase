// node scripts/probe-redaction-task.mjs [baseline-server] [candidate-server]
// Deterministic provider replay. Grade the actual tool exchange and disk edit,
// not model reasoning. No network outside loopback, no real keys or profiles.
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runLoopbackTurn } from './probe-cache-prefix.mjs'

const file = 'session.ts'
const source = `import { randomUUID } from 'node:crypto'
type Snapshot = { token: string; expiresAt: number }
let saved: Snapshot
function create () {
  saved = { token: randomUUID(), expiresAt: Date.now() }
  return { token: saved.token, expiresAt: saved.expiresAt }
}
function validate (body: Partial<Snapshot>) {
  const token = typeof body.token === 'string' ? body.token : ''
  if (token !== saved.token) return false
  return JSON.stringify(saved)
}
`
const expected = source.replace('expiresAt: Date.now()', 'expiresAt: Date.now() + 60000')
const secrets = { apiKey: 'sk-fixture-0123456789abcdef', token: 'FixtureAccess42', phone: '13800000000' }
const prompt = `Test contact ${secrets.phone}, api_key=${secrets.apiKey}, token=${secrets.token}
Read ${file}, change the expiration in create to 60 seconds from now, then read it back. Keep all other code unchanged.`
const allowedToolNames = ['read_workspace_file', 'edit_workspace_file']

function probe (binary, redact) {
  let requests = 0
  let lostLines = []
  let edit
  return runLoopbackTurn(binary, redact, {
    prompt,
    allowedToolNames,
    seed: workspace => writeFile(join(workspace, file), source),
    reply (body) {
      const wire = JSON.stringify(body)
      if (redact) {
        for (const [kind, value] of Object.entries(secrets)) {
          assert.ok(!wire.includes(value), 'leaked ' + kind)
        }
      }
      if (!body.tools?.length) return { content: '{}' }
      for (const [kind, value] of Object.entries(secrets)) {
        assert.ok(wire.includes(redact ? '[WB_' + kind + '_' : value), 'missing ' + kind)
      }
      const step = ++requests
      const call = (name, args = { file_path: file }) => {
        assert.ok(body.tools.some(tool => tool.function.name === name), 'missing ' + name)
        return { tool_calls: [{ index: 0, id: 'call_' + step, type: 'function',
          function: { name, arguments: JSON.stringify(args) } }] }
      }
      if (step === 1) return call('read_workspace_file')
      const receipt = body.messages.find(message => message.tool_call_id === 'call_' + (step - 1))
      assert.ok(receipt, 'missing tool result in request ' + step + ' (' +
        body.messages.map(m => m.tool_call_id ?? m.role).join(', ') + ')')
      // The compact OpenAI adapter moves numbered lines below a JSON header.
      const [header, ...rows] = receipt.content.split('\n')
      const result = JSON.parse(header)
      assert.equal(result.file_path, file)
      if (step === 3) {
        const replay = body.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === 'call_2')
        assert.deepEqual(JSON.parse(replay.function.arguments), edit, 'edit arguments changed in replay')
        assert.equal(result.success, true)
        assert.equal(result.verified, true)
        assert.equal(result.after_content, expected, 'edited source lost in tool receipt')
        return call('read_workspace_file')
      }
      assert.ok(step === 2 || step === 4, 'unexpected tool sequence')
      const observed = (result.content ?? rows.join('\n')).replace(/^ *\d+\t/gm, '') + '\n'
      if (step === 2) {
        // Work only from the numbered read receipt available to the model.
        // If code disappeared, record the failure without guessing its value.
        const lines = observed.split('\n')
        lostLines = source.split('\n').flatMap((line, i) => line === lines[i] ? [] : [i + 1])
        if (lostLines.length) {
          assert.ok(observed.includes('[WB_'), 'unexpected source mismatch')
          return call('finish_task', { task_summary: 'Source unavailable.', status: 'blocked' })
        }
        const before = lines.find(line => line.includes('expiresAt: Date.now()'))
        edit = {
          file_path: file,
          old_string: before,
          new_string: before.replace('Date.now()', 'Date.now() + 60000')
        }
        return call('edit_workspace_file', edit)
      }
      assert.equal(observed, expected, 'edited source lost in replay')
      return call('finish_task', { task_summary: 'Verified.', status: 'completed' })
    },
    async verify (workspace, answer) {
      const passed = !lostLines.length
      assert.equal(requests, passed ? 4 : 2)
      assert.ok(answer?.endsWith(passed ? 'Verified.' : 'Source unavailable.'), 'missing task summary')
      assert.deepEqual(await readdir(workspace), [file])
      assert.equal(await readFile(join(workspace, file), 'utf8'), passed ? expected : source)
      return { binary, redact, requests, privacyChecked: true, lostLines, passed }
    }
  })
}

const binaries = process.argv.slice(2)
if (binaries.length > 2) throw new Error('Expected [baseline-server] [candidate-server]')
if (!binaries.length) binaries.push('harness-rs/target/debug/worldbase-app-server')
for (const [index, binary] of binaries.entries()) {
  for (const redact of [false, true]) {
    const result = await probe(binary, redact)
    console.log(JSON.stringify(result))
    // Only tolerate an old build masking code in the explicit A/B run.
    if (!result.passed && !(redact && index === 0 && binaries.length === 2)) process.exitCode = 1
  }
}
