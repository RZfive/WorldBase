// Offline CLI fixture. Simulated tool calls and usage never enter model scores.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from './agents.mjs'
import { enableChecks } from './project-tools.mjs'
import { enablePython } from './python-project-tools.mjs'
import { model, relay } from './relay.mjs'

export const finish = ['finish_task', { task_summary: 'Checked.' }]

export async function replay (t, task, script) {
  const root = mkdtempSync('/private/tmp/wb-replay-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'work')
  const home = join(root, 'home')
  mkdirSync(workspace)
  mkdirSync(home)
  for (const [file, content] of Object.entries(task.files)) writeFileSync(join(workspace, file), content)
  const calls = script(workspace)
  const requests = []
  const send = async (_, options) => {
    const i = requests.length
    requests.push(JSON.parse(options.body))
    const action = calls[i] ?? finish
    const [name, input, reason = 'tool_calls'] = action.batch ? [] : action
    const batch = action.batch ?? [[name, input]]
    const delta = name === null ? { role: 'assistant', content: input }
      : { role: 'assistant', tool_calls: batch.map(([name, args], index) => ({
          index, id: 'call' + i + (index ? '-' + index : ''), type: 'function',
          function: { name, arguments: JSON.stringify(args) }
        })) }
    if (action.syntheticLongTurn) delta.reasoning_content = ' test for review'.repeat(5500)
    const usage = { prompt_tokens: 120, completion_tokens: 32, prompt_tokens_details: { cached_tokens: 80 },
      opencode: { tokens: { input: 36, output: 32, cache_read: 80, cache_write_5m: 2, cache_write_1h: 2 } } }
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: reason }] }, { choices: [], usage }]
    return new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  const proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: 60000, maxOutput: 8192, send,
    officeWorkspace: task.nativeTool ? workspace : undefined })
  let result, usage
  try {
    const { command, args, ...opts } = launch('worldbase', {
      home, workspace, model, prompt: task.prompt, nativeTool: task.nativeTool, ...proxy
    })
    if (task.requireVerification) args.push('--require-verification')
    if (task.projectChecks) enableChecks(args, opts.env)
    if (task.pythonChecks) enablePython(args, opts.env)
    result = await new Promise(resolve => execFile(command, args, { ...opts, timeout: 20000 },
      (error, stdout) => resolve({ code: error?.code ?? 0, stdout })))
  } finally { usage = await proxy.close() }
  assert.equal(usage.failure, undefined)
  assert.equal(requests.length, calls.length, task.id)
  const report = JSON.parse(result.stdout)
  assert.equal(report.requests, usage.requests)
  assert.equal(report.usage.input, usage.input)
  assert.equal(report.usage.output, usage.output)
  assert.equal(report.usage.cache_read, usage.cached)
  assert.equal(report.usage.cache_creation, 4 * calls.length)
  return { report, code: result.code, workspace, requests, steps: usage.steps }
}
