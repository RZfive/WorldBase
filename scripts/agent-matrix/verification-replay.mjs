// Only for fixed offline coding_verify exercises. Historical comparison runs
// keep their original launchers and source hashes, including offline-cli.mjs.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { launch } from './agents.mjs'
import { enableChecks } from './project-tools.mjs'
import { enablePython } from './python-project-tools.mjs'
import { model, relay } from './relay.mjs'

// A PATH override or a successful version probe is not a trust anchor. Pin
// the bytes for this run outside the project before starting any process.
// An installed CLI must match a locally built debug or release executable.
function pinClient (home, executable) {
  const local = ['release', 'debug'].map(dir => resolve(import.meta.dirname, '../../harness-rs/target', dir, 'worldbase'))
  const pinned = join(home, 'worldbase')
  const source = lstatSync(executable)
  assert.ok(source.isFile(), 'Expected a regular CLI executable')
  const candidates = local.filter(path => {
    if (!existsSync(path) || realpathSync(path) !== path) return false
    const stat = lstatSync(path)
    return stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o022) && stat.size === source.size
  })
  const mismatch = 'Verification requires a matching local harness-rs/target/{release,debug}/worldbase build'
  assert.ok(candidates.length, mismatch)
  copyFileSync(executable, pinned, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  chmodSync(pinned, 0o500)
  // Compare the private copy, not a mutable path. Stream large debug builds.
  assert.ok(candidates.some(path => spawnSync('/usr/bin/cmp', ['-s', path, pinned],
    { env: {}, timeout: 15000 }).status === 0), mismatch)
  return pinned
}

// macOS cannot stack a second Seatbelt profile. Use the same native verifier
// as the product for these fixed, offline calls only. Fail closed before any
// project is loaded if the expected wrapper, binary or confinement is missing.
function verificationClient (home, workspace, task, proxy) {
  assert.equal(proxy.baseURL, 'http://127.0.0.1:' + proxy.port + '/v1')
  const wrapped = launch('worldbase', { home, workspace, model, prompt: task.prompt, nativeTool: 'write_workspace_file', ...proxy })
  const { command, args, cwd, env } = wrapped
  if (task.requireVerification) args.push('--require-verification')
  if (task.projectChecks) enableChecks(args, env)
  else enablePython(args, env)
  const [flag, profile, executable, mode] = args
  assert.equal(process.platform, 'darwin')
  assert.equal(command, '/usr/bin/sandbox-exec')
  assert.equal(flag, '-p')
  assert.equal(mode, 'coding')
  assert.deepEqual(args.slice(4), ['--json', '--workspace', workspace, '--model', model, '--base-url', proxy.baseURL,
    '--data-dir', join(home, 'store'), '--allowed-tools', 'read_workspace_file,write_workspace_file,coding_verify,coding_diagnose',
    '--prompt', task.prompt, ...(task.requireVerification ? ['--require-verification'] : [])])
  const pinned = pinClient(home, executable)
  const opts = { cwd, env, encoding: 'utf8', timeout: 5000 }
  const version = spawnSync(command, [flag, profile, pinned, 'sandbox-version'], opts)
  assert.equal(version.status, 0, 'Sandbox version probe failed')
  assert.equal(version.stdout.trim(), 'worldbase-sandbox-v1')
  const dir = mkdtempSync(join(home, 'probe-'))
  const outside = join(home, 'outside')
  writeFileSync(join(dir, 'inside'), 'ok\n', { flag: 'wx' })
  writeFileSync(outside, 'private\n', { flag: 'wx' })
  for (const policy of ['read-only', 'workspace']) {
    const check = spawnSync(pinned, ['sandbox-run', '--root', dir, '--profile', policy, '--',
      '/bin/sh', '-c', 'read value < inside && test "$value" = ok || exit 1; ' +
        'if (/bin/cat "$1") 2>/dev/null || (echo denied > "$1") 2>/dev/null; then exit 2; fi; ' +
        (policy === 'read-only' ? 'if (echo denied > inside) 2>/dev/null; then exit 3; fi' : 'echo local > inside || exit 4') +
        '; echo contained',
      'probe', outside], { ...opts, cwd: dir })
    assert.equal(check.status, 0, 'Built-in ' + policy + ' sandbox probe failed')
    assert.equal(check.stdout.trim(), 'contained')
    assert.equal(readFileSync(join(dir, 'inside'), 'utf8'), policy === 'read-only' ? 'ok\n' : 'local\n')
    assert.equal(readFileSync(outside, 'utf8'), 'private\n')
  }
  return { ...wrapped, command: pinned, args: args.slice(3) }
}

function fixtureFile (name) {
  assert.ok(typeof name === 'string' && name && name === basename(name) &&
    !['.', '..'].includes(name) && !/[\\:\x00-\x1f]/.test(name), 'Invalid verification fixture path')
}

export async function replayVerification (t, task, script) {
  assert.ok(!!task.projectChecks !== !!task.pythonChecks)
  for (const file of Object.keys(task.files)) fixtureFile(file)
  const root = mkdtempSync('/private/tmp/wb-verify-replay-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'work')
  const home = join(root, 'home')
  mkdirSync(workspace)
  mkdirSync(home)
  const calls = structuredClone(script(workspace))
  assert.ok(calls.some(([name]) => name === 'coding_verify'), 'Missing verification step')
  assert.equal(calls.at(-1)[0], 'finish_task')
  // Assessment-only runs may report their observations but must never turn
  // them into a successful finish without the original verification gate.
  if (!task.requireVerification) {
    assert.deepEqual(calls.map(([name]) => name), ['coding_verify', 'finish_task'])
    assert.equal(calls[1][1].status, 'partial')
  }
  for (const [name, input] of calls) {
    assert.ok(['write_workspace_file', 'coding_verify', 'finish_task'].includes(name))
    if (name === 'write_workspace_file') fixtureFile(input.file_path)
    if (name === 'coding_verify') assert.deepEqual(input, {})
  }
  const requests = []
  const send = async (_, options) => {
    const i = requests.length
    requests.push(JSON.parse(options.body))
    const [name, input] = calls[i] ?? ['finish_task', { status: 'partial', task_summary: 'Unexpected request.' }]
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
  for (const [i, [name]] of calls.entries()) {
    if (name !== 'coding_verify') continue
    const receipt = JSON.parse(requests[i + 1].messages.at(-1).content)
    assert.equal(receipt.isolatedCopy, true, 'Verification must run on a private snapshot')
    assert.ok(receipt.outcomes.length && receipt.outcomes.every(r => !r.timedOut && !r.cancelled))
  }
  for (const [file, contents] of Object.entries(task.files)) assert.equal(readFileSync(join(workspace, file), 'utf8'), contents)
  return { report, code: result.code, workspace, requests, steps: usage.steps, client: join(home, 'worldbase') }
}
