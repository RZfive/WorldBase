// Only for fixed offline coding_verify exercises. Historical comparison runs
// keep their original launchers and source hashes, including offline-cli.mjs.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { launch } from './agents.mjs'
import { enableChecks } from './project-tools.mjs'
import { enablePython } from './python-project-tools.mjs'
import { model, relay } from './relay.mjs'

// macOS rejects a second Seatbelt profile. Keep the outer profile unless
// our own local build identifies its sandbox from *inside* the outer profile
// and actually demonstrates read access with a denied write on a fresh file.
function verificationClient (home, workspace, task, proxy) {
  assert.equal(proxy.baseURL, 'http://127.0.0.1:' + proxy.port + '/v1')
  const wrapped = launch('worldbase', { home, workspace, model, prompt: task.prompt, nativeTool: 'write_workspace_file', ...proxy })
  const { command, args, cwd, env } = wrapped
  args.push('--require-verification')
  if (task.projectChecks) enableChecks(args, env)
  else enablePython(args, env)
  const [flag, profile, executable, mode] = args
  const local = ['debug', 'release'].map(dir => resolve(import.meta.dirname, '../../harness-rs/target', dir, 'worldbase'))
  if (process.platform !== 'darwin' || command !== '/usr/bin/sandbox-exec' || flag !== '-p' ||
      mode !== 'coding' || !local.includes(executable)) return wrapped
  const opts = { cwd, env, encoding: 'utf8', timeout: 5000 }
  const version = spawnSync(command, [flag, profile, executable, 'sandbox-version'], opts)
  if (version.status !== 0 || version.stdout.trim() !== 'worldbase-sandbox-v1') return wrapped
  const probe = join(workspace, 'sandbox-probe')
  writeFileSync(probe, 'ok\n', { flag: 'wx' })
  const check = spawnSync(executable, ['sandbox-run', '--root', workspace, '--profile', 'read-only', '--',
    '/bin/sh', '-c', 'read value < sandbox-probe && test "$value" = ok && ! (echo denied > sandbox-probe) 2>/dev/null && echo contained'], opts)
  assert.equal(check.status, 0, 'Built-in sandbox probe failed')
  assert.equal(check.stdout.trim(), 'contained')
  assert.equal(readFileSync(probe, 'utf8'), 'ok\n')
  rmSync(probe)
  return { ...wrapped, command: executable, args: args.slice(3) }
}

export async function replayVerification (t, task, script) {
  assert.ok(task.requireVerification && (!!task.projectChecks !== !!task.pythonChecks))
  const root = mkdtempSync('/private/tmp/wb-verify-replay-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'work')
  const home = join(root, 'home')
  mkdirSync(workspace)
  mkdirSync(home)
  const calls = script(workspace)
  const requests = []
  const send = async (_, options) => {
    const i = requests.length
    requests.push(JSON.parse(options.body))
    const [name, input] = calls[i] ?? ['finish_task', { status: 'partial', task_summary: 'Unexpected request.' }]
    assert.ok(['write_workspace_file', 'coding_verify', 'finish_task'].includes(name))
    if (name === 'write_workspace_file') assert.equal(input.file_path, basename(input.file_path))
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call' + i, type: 'function',
      function: { name, arguments: JSON.stringify(input) } }] }
    const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 80 },
      opencode: { tokens: { input: 36, output: 32, cache_read: 80, cache_write_5m: 2, cache_write_1h: 2 } } }
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
    return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  const proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: 60000, maxOutput: 8192, send })
  let result, usage
  try {
    const { command, args, ...opts } = verificationClient(home, workspace, task, proxy)
    for (const [file, contents] of Object.entries(task.files)) {
      assert.equal(file, basename(file))
      writeFileSync(join(workspace, file), contents, { flag: 'wx' })
    }
    result = await new Promise(resolve => execFile(command, args, { ...opts, timeout: 30000 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })))
  } finally { usage = await proxy.close() }
  assert.equal(usage.failure, undefined)
  assert.ok(result.stdout, result.stderr)
  assert.equal(requests.length, calls.length, task.id)
  const report = JSON.parse(result.stdout)
  assert.equal(report.requests, usage.requests)
  assert.equal(report.usage.input, usage.input)
  assert.equal(report.usage.output, usage.output)
  assert.equal(report.usage.cache_read, usage.cached)
  assert.equal(report.usage.cache_creation, 4 * calls.length)
  for (const [file, contents] of Object.entries(task.files)) assert.equal(readFileSync(join(workspace, file), 'utf8'), contents)
  return { report, code: result.code, workspace, requests, steps: usage.steps }
}
