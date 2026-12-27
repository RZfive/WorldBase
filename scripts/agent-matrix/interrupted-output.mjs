// Reproduce an interrupted provider stream using the real, sandboxed CLI.
// No model request, provider credentials, or test files from outside the fixture.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { launch } from './agents.mjs'

const model = 'deepseek-v4.1-flash-1214'
const recovery = '[WB_OUTPUT_LIMIT_RECOVERY]'
const read = ['read_workspace_file', { file_path: 'source.txt' }]
const cut = ['write_workspace_file', { file_path: 'discarded.txt', content: 'partial_action_79' }]
const save = ['write_workspace_file', { file_path: 'answer.txt', content: '7 orders' }]
const finish = ['finish_task', { task_summary: 'Checked answer.txt.' }]

export const scenarios = [
  ['responses', 'max_output_tokens', 1], ['responses', 'max_output_tokens', 2],
  ['responses', 'max_output_tokens', 3], ['responses', 'content_filter', 1],
  ['responses', 'reasoning_deadline_exceeded', 1], ['responses', 'budget_exceeded', 1],
  ['responses', 'max_duration', 1], ['responses', 'unrecognized', 1],
  ['responses', null, 1], ['responses', 'max_output_tokens', 1, 'unrelated-model'],
  ['chat', 'length', 1], ['chat', 'content_filter', 1]
]

function payload (protocol, action, reason, i) {
  const [name, params] = action
  const args = JSON.stringify(params)
  if (protocol === 'responses') {
    const event = reason === false ? 'response.completed' : 'response.incomplete'
    const response = { id: 'resp_' + i, output: [
      { type: 'function_call', id: 'fc_' + i, call_id: 'call_' + i, name, arguments: args }
    ], usage: { input_tokens: 180, output_tokens: 23, input_tokens_details: { cached_tokens: 112 } } }
    if (reason) response.incomplete_details = { reason }
    return 'event: ' + event + '\ndata: ' + JSON.stringify({ type: event, response }) + '\n\n'
  }
  const delta = { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'call_' + i,
    function: { name, arguments: args } }] }
  const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: reason || 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 180, completion_tokens: 23, prompt_tokens_details: { cached_tokens: 112 } } }]
  return frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n'
}

export async function simulate ([protocol, reason, interruptions, selection = model]) {
  const root = mkdtempSync('/private/tmp/wb-incomplete-')
  const workspace = join(root, 'work')
  const home = join(root, 'home')
  const key = randomUUID()
  const requests = []
  const server = createServer(async (req, res) => {
    const route = '/v1/' + (protocol === 'chat' ? 'chat/completions' : 'responses')
    if (req.headers.authorization !== 'Bearer ' + key || req.method !== 'POST' || req.url !== route ||
      requests.length >= interruptions + 3) return res.writeHead(400).end()
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const i = requests.push(JSON.parse(raw)) - 1
    const interrupt = i >= 1 && i <= interruptions
    const call = i === 0 ? read : interrupt ? cut : (i === interruptions + 1 ? save : finish)
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(payload(protocol, call, interrupt ? reason : false, i))
  })
  try {
    mkdirSync(workspace)
    mkdirSync(home)
    writeFileSync(join(workspace, 'source.txt'), '7 orders')
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = server.address().port
    const { command, args, ...opts } = launch('worldbase', {
      home, workspace, model: selection, prompt: 'Read source.txt and copy its exact text into answer.txt. Preserve source.txt.',
      port, baseURL: 'http://127.0.0.1:' + port + '/v1', key
    })
    args.push('--protocol', 'openai-' + protocol)
    const { stdout, code } = await new Promise(resolve => execFile(command, args, { ...opts, timeout: 20000 },
      (error, stdout) => resolve({ code: error?.code ?? 0, stdout })))
    const report = JSON.parse(stdout)
    assert.equal(report.requests, requests.length)
    assert.ok(requests.length >= 2 && requests.every(m => m.model === selection))
    assert.ok(requests.every(m => !JSON.stringify(m).includes('partial_action_79')))
    assert.equal(readFileSync(join(workspace, 'source.txt'), 'utf8'), '7 orders')
    const files = readdirSync(workspace).sort()
    assert.deepEqual(files, report.done ? ['answer.txt', 'source.txt'] : ['source.txt'])
    assert.equal(code === 0, report.done)
    if (report.done) assert.equal(readFileSync(join(workspace, 'answer.txt'), 'utf8'), '7 orders')
    const history = requests.map(r => JSON.stringify(r.input ?? r.messages))
    if (protocol === 'responses') assert.ok(requests.every(r => !r.reasoning && !r.background && !r.store))
    assert.ok(history.slice(2).every(r => r.includes('7 orders') && r.includes(recovery)))
    return { protocol, reason, interruptions, model: selection, requests: requests.length, done: report.done }
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] === import.meta.filename) {
  for (const scenario of scenarios) console.log(JSON.stringify(await simulate(scenario)))
}
