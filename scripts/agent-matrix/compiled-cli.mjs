// Run compiled-language fixtures in a fresh home. This harness loads only
// digest-pinned public sources or the literal integration fixtures in tests.
import assert from 'node:assert/strict'
import { spawnSync, execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { launch } from './agents.mjs'
import { model, relay } from './relay.mjs'

export function executable (name) {
  const file = process.env.PATH.split(':').map(d => join(d, name)).find(existsSync)
  assert.ok(file)
  return realpathSync(file)
}

export async function temporary (task) {
  const dir = mkdtempSync('/private/tmp/wb-compiled-')
  try { return await task(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function setup (root, files, toolchain, proxy) {
  const home = join(root, 'home')
  const workspace = join(root, 'work')
  mkdirSync(home)
  mkdirSync(workspace)
  for (const [path, source] of Object.entries(files)) {
    const file = resolve(workspace, path)
    assert.equal(relative(workspace, file), path)
    assert.ok(!path.split('/').includes('..') && path !== '')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source, { flag: 'wx' })
  }
  const { command, args, env, cwd } = launch('worldbase', {
    home, workspace, nativeTool: 'coding_verify', model, ...proxy,
    prompt: 'Run the local project checks once. Do not change the files.',
  })
  assert.equal(command, '/usr/bin/sandbox-exec')
  assert.equal(args[0], '-p')
  Object.assign(env, toolchain.env)
  for (const path of toolchain.read ?? []) args[1] += '\n(allow file-read* (subpath ' + JSON.stringify(realpathSync(path)) + '))'
  if (toolchain.cache) args[1] += '\n(allow file-read* file-write* (subpath ' + JSON.stringify(realpathSync(toolchain.cache)) + '))'
  return { command, args, env, cwd }
}

// No network, even loopback, for the independent test oracle.
export async function independent (files, toolchain, argv) {
  return temporary(root => {
    const { command, args, env, cwd } = setup(root, files, toolchain, { port: 1, key: 'unused', baseURL: 'http://localhost:1' })
    const profile = args[1].replace('(allow network-outbound (remote ip "localhost:1"))', '')
    assert.ok(!profile.includes('network-outbound'))
    const result = spawnSync(command, ['-p', profile, ...argv], {
      cwd, env, timeout: 90000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  })
}

export async function observe (files, toolchain, calls = [
  ['coding_verify', {}], ['finish_task', { status: 'partial', task_summary: 'End of tool observation.' }],
]) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  return temporary(async root => {
    const requests = []
    const send = async (_, options) => {
      const i = requests.length
      requests.push(JSON.parse(options.body))
      const [name, input] = calls[i] ?? ['finish_task', { task_summary: 'Stop.' }]
      const delta = { role: 'assistant', tool_calls: [{
        index: 0, id: 'local' + i, type: 'function', function: { name, arguments: JSON.stringify(input) },
      }] }
      const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 80 } }
      const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
    }
    const proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: 60000, maxOutput: 8192, send })
    try {
      const { command, args, env, cwd } = setup(root, files, toolchain, proxy)
      const result = await new Promise(resolve => execFile(command, args, {
        cwd, env, timeout: 90000, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr })))
      assert.ok(result.stdout, result.stderr.slice(-240))
      assert.equal(requests.length, calls.length)
      const report = JSON.parse(result.stdout)
      assert.equal(report.requests, calls.length)
      for (const [path, source] of Object.entries(files)) assert.equal(readFileSync(join(cwd, path), 'utf8'), source)
      const raw = requests[1].messages.findLast(m => m.role === 'tool')?.content
      assert.ok(typeof raw === 'string')
      return { workspace: cwd, raw, report }
    } finally {
      const usage = await proxy.close()
      assert.equal(usage.failure, undefined)
    }
  })
}
