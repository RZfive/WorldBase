// Six independent reads and one edit exercise the real prefix builder.
// Fixed artificial frames are not live usage and never enter the model panel.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launch } from './agents.mjs'
import { relay, model } from './relay.mjs'

const files = Array.from({ length: 6 }, (_, i) => 'section' + i + '.txt')
const prompt = 'Read all six sections in order and create result.txt with the section numbers in that order. Do not edit the inputs.'
const answer = '0 1 2 3 4 5'
const body = i => 'section-key-' + i + '\n' + 'queue stage and worker status\n'.repeat(290)
const pad = ' plan review check state'

export async function runHistory (repeat) {
  assert.ok(Number.isInteger(repeat) && repeat >= 0 && repeat <= 4200)
  const root = mkdtempSync('/private/tmp/wb-history-')
  const home = join(root, 'home')
  const workspace = join(root, 'work')
  const frames = []
  let summaries = 0
  const actions = [
    ...files.map(file_path => ['read_workspace_file', { file_path }]),
    ['write_workspace_file', { file_path: 'result.txt', content: answer }],
    ['finish_task', { task_summary: 'Checked all sections and result.txt.' }]
  ]
  const send = async (_, opts) => {
    const r = JSON.parse(opts.body)
    const id = frames.length
    const action = r.tools?.length ? actions[id] : null
    let delta
    if (action) {
      frames.push(r.messages)
      const [name, args] = action
      delta = { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'call' + id,
        function: { name, arguments: JSON.stringify(args) } }] }
      if (id < files.length && repeat) delta.reasoning_content = pad.repeat(repeat)
    } else {
      assert.ok(!r.tools?.length)
      summaries++
      delta = { role: 'assistant', content: 'Six sections must be checked before producing result.txt.' }
    }
    // Calibrate the estimator with a fixed byte-count proxy, not a tiny
    // constant that would make arbitrarily long examples look inexpensive.
    const usage = { prompt_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(r)) / 4),
      completion_tokens: 64 + Math.ceil((delta.reasoning_content?.length ?? 0) / 4), prompt_tokens_details: { cached_tokens: 0 } }
    const payload = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: action ? 'tool_calls' : 'stop' }] }, { choices: [], usage }]
    return new Response(payload.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('') + 'data: [DONE]\n\n')
  }
  let proxy
  try {
    mkdirSync(home)
    mkdirSync(workspace)
    files.forEach((name, i) => writeFileSync(join(workspace, name), body(i)))
    proxy = await relay({ apiKey: 'offline', agent: 'worldbase', budget: Infinity, maxOutput: 32768, send })
    const { command, args, ...opts } = launch('worldbase', { home, workspace, model, prompt, ...proxy })
    const { stdout } = await promisify(execFile)(command, args, { ...opts, timeout: 30000 })
    assert.equal(JSON.parse(stdout).done, true)
    assert.equal(frames.length, actions.length)
    assert.equal(readFileSync(join(workspace, 'result.txt'), 'utf8'), answer)
    files.forEach((name, i) => assert.equal(readFileSync(join(workspace, name), 'utf8'), body(i)))
    const previous = frames.slice(0, -1)
    const stable = previous.filter((r, i) => JSON.stringify(r) === JSON.stringify(frames[i + 1].slice(0, r.length))).length
    const beforeEdit = frames[6]
    return { repeat, actions: frames.length, summaries, stable, boundaries: previous.length,
      readbacks: files.filter((_, i) => beforeEdit.some(m => m.role === 'tool' && m.content.includes('section-key-' + i))).length,
      prefixChars: beforeEdit.reduce((n, m) => n + (m.reasoning_content?.length ?? 0), 0) }
  } finally {
    if (proxy) await proxy.close()
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] === import.meta.filename) {
  for (const repeats of [0, 1000, 2000, 2800, 3300, 3800]) console.log(JSON.stringify(await runHistory(repeats)))
}
