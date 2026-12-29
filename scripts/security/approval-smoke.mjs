// Drive the actual NDJSON protocol in an empty private store. Only the
// generated requests below can receive a test response.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
const binary = resolve(process.argv[2] || 'harness-rs/target/debug/worldbase-app-server')
const base = realpathSync(mkdtempSync(join(tmpdir(), 'wb-approval-')))
const root = join(base, 'project')
const data = join(base, 'state')
mkdirSync(root)
mkdirSync(data)
const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'LANG', 'TMPDIR', 'TEMP', 'TMP'].filter(k => process.env[k]).map(k => [k, process.env[k]]))
const child = spawn(binary, ['--workspace', root, '--data-dir', data], {
  cwd: root, env: { ...env, HOME: data, USERPROFILE: data }, stdio: ['pipe', 'pipe', 'inherit']
})
const closed = once(child, 'close')
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
let id = 0
function send (method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
  return id
}
async function run (fields, approval) {
  const call = send('exec.run', fields)
  let count = 0
  while (true) {
    const next = await lines.next()
    assert.ok(!next.done, 'Unexpected end of RPC stream')
    const frame = JSON.parse(next.value)
    if (frame.method === 'event' && frame.params.kind === 'permission_request') {
      assert.equal(frame.params.streamId, 'exec-run')
      assert.equal(frame.params.toolName, 'execute_command')
      assert.equal(++count, 1)
      assert.equal(typeof approval, 'boolean')
      assert.ok(!existsSync(join(root, 'executed')), 'Executed before permission')
      send('chat.respond', { requestId: frame.params.requestId, allow: approval })
    }
    if (frame.id === call) {
      assert.equal(count, approval === undefined ? 0 : 1)
      return frame
    }
  }
}
const watchdog = setTimeout(() => child.kill('SIGKILL'), 45000)
try {
  const job = { program: process.execPath, args: ['-e', "require('node:fs').writeFileSync('executed','ok')"] }
  const invalid = await run({ ...job, sandbox: false })
  assert.match(invalid.error.message, /sandbox cannot be disabled/)
  const denied = await run(job, false)
  assert.match(denied.error.message, /permission denied/)
  assert.ok(!existsSync(join(root, 'executed')))
  const accepted = await run(job, true)
  assert.equal(accepted.result?.exitCode, 0, JSON.stringify(accepted))
  assert.equal(readFileSync(join(root, 'executed'), 'utf8'), 'ok')
  console.log('Verified direct RPC refusal, approval ordering and scoped execution')
} finally {
  child.stdin.end()
  await closed
  clearTimeout(watchdog)
  rmSync(base, { recursive: true, force: true })
}
