// Scripted delivery with a real edit, a real project check, and the completion
// gate enabled. If completion is refused, allow exactly one partial answer.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { launch } from './agents.mjs'
import { temporary } from './compiled-cli.mjs'
import { enableChecks } from './project-tools.mjs'
import { model, relay } from './relay.mjs'

export function deliver ({ files, target, content }) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  return temporary(async root => {
    const workspace = join(root, 'work')
    const home = join(root, 'home')
    mkdirSync(workspace)
    mkdirSync(home)
    for (const f of [...Object.keys(files), target]) {
      assert.equal(basename(f), f)
      assert.ok(/^[a-z0-9_-][a-z0-9._-]*$/.test(f))
    }
    assert.ok(!Object.hasOwn(files, target))
    for (const [f, source] of Object.entries(files)) writeFileSync(join(workspace, f), source, { flag: 'wx' })
    const calls = [
      ['write_workspace_file', { file_path: target, content }],
      ['coding_verify', {}],
      ['finish_task', { status: 'completed', task_summary: 'Verified.' }],
      ['finish_task', { status: 'partial', task_summary: 'Verification not confirmed.' }],
    ]
    const requests = []
    const send = async (_, options) => {
      const i = requests.length
      requests.push(JSON.parse(options.body))
      const [name, input] = calls[i] ?? calls.at(-1)
      const delta = { role: 'assistant', tool_calls: [{
        index: 0, id: 'delivery' + i, type: 'function', function: { name, arguments: JSON.stringify(input) },
      }] }
      const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 80 } }
      const frames = [{ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }, { choices: [], usage }]
      return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
    }
    const proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: 60000, maxOutput: 8192, send })
    try {
      const { command, args, env, cwd } = launch('worldbase', {
        home, workspace, model, ...proxy,
        prompt: 'Implement ' + target + ' and verify the project. Leave existing files untouched.',
      })
      assert.equal(command, '/usr/bin/sandbox-exec')
      enableChecks(args, env)
      args.push('--require-verification')
      const result = await new Promise(resolve => execFile(command, args, {
        cwd, env, timeout: 90000, maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr })))
      assert.ok(result.stdout, result.stderr.slice(-140))
      const report = JSON.parse(result.stdout)
      assert.equal(report.requests, requests.length)
      assert.equal(requests.length, report.done ? 3 : 4)
      assert.equal(report.done, result.error === null)
      for (const [f, text] of Object.entries({ ...files, [target]: content })) {
        assert.equal(readFileSync(join(cwd, f), 'utf8'), text)
      }
      const message = requests[2].messages.findLast(m => m.role === 'tool' && m.tool_call_id === 'delivery1')
      assert.ok(message)
      return { done: report.done, raw: message.content }
    } finally {
      const tally = await proxy.close()
      assert.equal(tally.failure, undefined)
    }
  })
}
