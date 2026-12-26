// End-to-end local file tests, with a synthetic upstream and no credentials.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clients, validateInstall } from './additional.mjs'
import { model } from './relay.mjs'
import { execute } from './run-additional.mjs'

const reply = (agent, index, workspace) => {
  const from = join(workspace, 'input.txt')
  const to = join(workspace, 'output.txt')
  const content = 'OFFLINE-42\n'
  return {
    cline: [
      ['read_files', { files: [{ path: from }] }],
      ['editor', { path: to, new_text: content }],
      ['submit_and_exit', { verified: true, summary: 'Copied the file.' }]
    ],
    crush: [['view', { file_path: from }], ['write', { file_path: to, content }]],
    goose: [['shell', { command: 'cat input.txt' }], ['write', { path: to, content }]]
  }[agent][index]
}

function mock (agent, workspace) {
  let count = 0
  let calls = 0
  return async (url, init) => {
    const payload = JSON.parse(init.body)
    assert.equal(payload.model, model)
    assert.equal(payload.stream, true)
    assert.equal(payload.max_tokens, 16384)
    assert.equal(init.headers.authorization, 'Bearer no-upstream')
    const history = JSON.stringify(payload.messages)
    assert.ok(!history.includes('no-upstream'))
    let act, content = 'Done'
    if (agent === 'aider') {
      assert.ok(history.includes('OFFLINE-42'))
      content = 'output.txt\n```txt\nOFFLINE-42\n```'
    } else if (payload.tools?.length) {
      if (count === 1) assert.ok(history.includes('OFFLINE-42'))
      act = reply(agent, count++, workspace)
      if (act) assert.ok(payload.tools.some(t => t.function.name === act[0]))
    }
    const usage = { prompt_tokens: 32, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens: 8, total_tokens: 40 }
    const message = { role: 'assistant', content: act ? null : content }
    if (act) message.tool_calls = [{ id: 'call_' + calls, index: 0, type: 'function',
      function: { name: act[0], arguments: JSON.stringify(act[1]) } }]
    const frame = { model, created: Math.floor(Date.now() / 1000), id: 'chatcmpl-' + ++calls, object: 'chat.completion.chunk' }
    const chunks = [{ choices: [{ index: 0, delta: message, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: act ? 'tool_calls' : 'stop' }] }, { choices: [], usage }]
    return new Response(chunks.map(c => 'data: ' + JSON.stringify({ ...frame, ...c }) + '\n\n').join('') +
      'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
}

async function check (agent) {
  const dir = mkdtempSync('/private/tmp/wb-matrix-')
  try {
    const home = join(dir, 'home')
    const workspace = join(dir, 'work')
    for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 })
    writeFileSync(join(workspace, 'input.txt'), 'OFFLINE-42\n')
    const task = { id: 'dry-run', domain: 'office', prompt: 'Copy input.txt into output.txt.' }
    const row = await execute(agent, task, workspace, home, { apiKey: 'no-upstream', send: mock(agent, workspace) })
    assert.equal(row.status, 'ok')
    assert.ok(row.requests > 0)
    assert.equal(row.cached, row.requests * 2)
    assert.equal(row.input + row.output, row.requests * 40)
    assert.deepEqual(readdirSync(workspace).sort(), ['input.txt', 'output.txt'])
    for (const n of ['input.txt', 'output.txt']) assert.equal(readFileSync(join(workspace, n), 'utf8'), 'OFFLINE-42\n')
    console.log(agent, 'OK', row.requests, 'mock requests')
  } finally { rmSync(dir, { force: true, recursive: true }) }
}

if (process.argv[1] === import.meta.filename) {
  validateInstall()
  for (const agent of clients) await check(agent)
}
