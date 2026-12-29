import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { minimalEnvironment, sandboxCommand, runSandboxProbe, systemShell, verifySandboxLauncher } from '../src/main/system-capabilities/agent-sandbox.ts'
import { cliCommand, cliStateDirectory } from '../src/main/local-agents/sandbox.ts'
import { PermissionEngine } from '../src/main/ai-host/agent/permissions/permission-engine.ts'
import { commandFor } from '../src/main/local-agents/runtime.ts'
import { runBotAcceptanceChecks } from '../src/main/long-term-goals/bot-acceptance.ts'
import { createReadOnlyFolderTools } from '../src/main/long-term-goals/bot-extra-folders.ts'

function fixture (t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-isolation-')))
  const root = path.join(base, 'workspace with spaces')
  fs.mkdirSync(root)
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return { base, root }
}

test('launcher rejects missing and incompatible binaries and broad directories', t => {
  const { base } = fixture(t)
  assert.throws(() => verifySandboxLauncher(path.join(base, 'missing')), /ENOENT/)
  assert.throws(() => verifySandboxLauncher(process.execPath), /does not support secure sandbox/)
  for (const root of [os.homedir(), path.parse(base).root, '.']) {
    assert.throws(() => sandboxCommand(root, 'read-only', systemShell(), []))
  }
})

test('sandboxed children see only provider-scoped credentials, separate state and stdin prompts', t => {
  const { base, root } = fixture(t)
  const original = process.env
  t.after(() => { process.env = original })
  process.env = {
    ...original, OPENAI_API_KEY: 'test-provider', ANTHROPIC_API_KEY: 'other-provider',
    WORLDBASE_AUTH_TOKEN: 'internal', NODE_OPTIONS: '--inspect=127.0.0.1', BASH_ENV: 'ignored',
    PYTHONPATH: 'ignored', LD_PRELOAD: 'ignored', HTTP_PROXY: 'http://local.invalid'
  }
  const clean = minimalEnvironment()
  const state = cliStateDirectory(base, 'one', 'codex', root)
  assert.notEqual(state, cliStateDirectory(base, 'two', 'codex', root))
  const run = cliCommand('codex', process.execPath, ['--version'], root, state, { credentials: true })
  for (const key of ['WORLDBASE_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'BASH_ENV', 'PYTHONPATH', 'LD_PRELOAD', 'HTTP_PROXY', 'HOME']) {
    assert.equal(clean[key], undefined)
    assert.equal(run.env[key], undefined)
  }
  assert.equal(run.env.OPENAI_API_KEY, 'test-provider')
  assert.equal(clean.OPENAI_API_KEY, undefined)
  assert.equal(run.env.WORLD_BASE_CLI_HOME, state)
  assert.ok(run.args.includes('agent-read-only'))
  assert.ok(cliCommand('codex', process.execPath, [], root, state, { writable: true, leaf: true }).args.includes('agent-read-only'))
  for (const kind of ['codex', 'claude', 'opencode']) {
    const command = commandFor({ kind }, 'test-provider', undefined, false)
    assert.equal(command.stdin, 'test-provider')
    assert.ok(!command.args.join(' ').includes('test-provider'))
    assert.throws(() => commandFor({ kind }, '', '--unsafe', false), /session binding/)
  }
})

test('real sandbox permits scoped writes only and confines shell descendants', t => {
  const { root, base } = fixture(t)
  fs.writeFileSync(path.join(root, 'input'), 'allowed')
  fs.writeFileSync(path.join(root, '.env'), 'private')
  fs.writeFileSync(path.join(base, 'outside'), 'private')
  const script = [
    'const fs = require("node:fs")',
    'const probe = fn => { try { fn(); return true } catch { return false } }',
    'const read = file => probe(() => fs.readFileSync(file))',
    'const write = file => probe(() => fs.writeFileSync(file, "updated"))',
    'console.log(JSON.stringify([read("input"), read(".env"), read("../outside"), write("new"), write("../outside"), write(".env")]))'
  ].join('\n')
  for (const profile of ['read-only', 'workspace']) {
    const command = sandboxCommand(root, profile, process.execPath, ['-e', script])
    const child = spawnSync(command.binary, command.args, {
      cwd: command.cwd, env: minimalEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 8000
    })
    assert.equal(child.status, 0, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), [true, false, false, profile === 'workspace', false, false])
  }
  assert.equal(fs.readFileSync(path.join(base, 'outside'), 'utf8'), 'private')
})

test('Bot checks cannot read credentials, aliases or hard links or use private health endpoints', async t => {
  const { base, root } = fixture(t)
  const secret = path.join(root, '.env.production')
  const alias = path.join(root, 'alias')
  const outside = path.join(base, 'outside')
  fs.writeFileSync(secret, 'forbidden')
  fs.writeFileSync(outside, 'forbidden')
  fs.linkSync(outside, alias)
  const files = [secret, alias]
  if (process.platform !== 'win32') {
    const sym = path.join(root, 'leak')
    fs.symlinkSync(secret, sym)
    files.push(sym)
  }
  const [list, read] = createReadOnlyFolderTools({ roots: [root] })
  for (const file of files) {
    await assert.rejects(read.handler({ file_path: file }))
  }
  assert.deepEqual((await list.handler({ root_path: root })).entries, [])
  let called = false
  const result = await runBotAcceptanceChecks({
    goalId: 'blocked', workspaceRoot: root,
    checks: [
      ...files.map(file => ({ kind: 'file_contains', path: file, pattern: 'forbidden' })),
      ...['http://127.0.0.1/', 'https://user:secret@example.org/', 'https://169.254.169.254/', 'https://host.local/']
        .map(url => ({ kind: 'http', url })),
      { kind: 'command', command: 'echo denied > should-not-exist' }
    ],
    fetchImpl: async () => { called = true; return new Response('ignored') }
  })
  assert.equal(result.passedCount, 0)
  assert.ok(!called)
  assert.ok(!fs.existsSync(path.join(root, 'should-not-exist')))
})

test('legacy host shell aliases cannot bypass the native executor with a grant or a familiar prefix', async () => {
  const engine = new PermissionEngine({ delegated: true, getSessionState: () => ({ authMode: 'auto' }) })
  engine.addRule({ tool: '*', decision: 'allow' })
  for (const name of ['local_run_command', 'run_project_command', 'run_shell_command', 'run_workspace_command', 'write_active_terminal', 'install_skill']) {
    assert.equal((await engine.check(name, { command: 'echo check && node -e 0' })).allowed, false)
  }
  assert.equal((await engine.check('interact_current_page', { actions: [{ type: 'evaluate' }] })).allowed, false)
  assert.equal((await engine.check('read_current_page', {})).allowed, true)
})

test('CLI probes respect output and wall time limits and never leave child work running', async t => {
  const { root } = fixture(t)
  const probe = source => sandboxCommand(root, 'workspace', process.execPath, ['-e', source])
  assert.equal((await runSandboxProbe(probe('console.log("v1")'), 5000)).trim(), 'v1')
  await assert.rejects(runSandboxProbe(probe('console.log("oversized")'), 5000, 3), /output limit/)
  const delayed = 'setTimeout(() => require("node:fs").writeFileSync("late", "unexpected"), 1200)'
  await assert.rejects(runSandboxProbe(probe(delayed), 500), /timed out/)
  await new Promise(resolve => setTimeout(resolve, 1400))
  assert.equal(fs.existsSync(path.join(root, 'late')), false)
})
