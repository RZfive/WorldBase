// Test the real launchers with a synthetic upstream, never a provider key.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { go } from './go-1214.mjs'
import { submit } from './run-blind.mjs'
import { auditOne } from './blind-audit.mjs'
import { names, digest, schedule, makePlan, tasks, inputDigests } from './blind.mjs'

function mock (agent, workspace) {
  let writes = 0
  const seen = new Set()
  return async (url, init) => {
    const p = JSON.parse(init.body)
    assert.equal(p.model, go.model)
    assert.equal(p.max_tokens, 32768)
    assert.equal(init.headers.authorization, 'Bearer local-stub')
    assert.ok(!init.body.includes('local-stub'))
    const usage = { prompt_tokens: 64, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 8 }, total_tokens: 76 }
    const frame = { model: go.model, created: Math.floor(Date.now() / 1000), id: 'chatcmpl-' + seen.size }
    const message = { role: 'assistant', content: 'Saved.' }
    let finish = 'stop'
    if (p.tools?.length && !writes) {
      const stamp = 'CHECK\n'
      const file = join(workspace, 'note.txt')
      const [name, args] = {
        pi: ['write', { path: 'note.txt', content: stamp }],
        opencode: ['write', { filePath: file, content: stamp }],
        worldbase: ['write_workspace_file', { file_path: 'note.txt', content: stamp }]
      }[agent]
      if (p.tools.some(t => t.function.name === name)) {
        writes++
        finish = 'tool_calls'
        message.content = null
        message.tool_calls = [{ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      }
    }
    if (agent === 'worldbase' && writes && finish === 'stop' && p.tools?.some(t => t.function.name === 'finish_task')) {
      finish = 'tool_calls'
      message.content = null
      message.tool_calls = [{ id: 'call_2', type: 'function', function: { name: 'finish_task', arguments: JSON.stringify({ summary: 'Saved note.txt.' }) } }]
    }
    seen.add(frame.id)
    if (!p.stream) return Response.json({ ...frame, object: 'chat.completion', usage,
      choices: [{ index: 0, message, finish_reason: finish }] })
    if (message.tool_calls) message.tool_calls[0].index = 0
    const chunks = [{ choices: [{ index: 0, delta: message, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }] }, { choices: [], usage }]
    return new Response(chunks.map(c => 'data: ' + JSON.stringify({ ...frame, object: 'chat.completion.chunk', ...c }) +
      '\n\n').join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
}

const spec = makePlan(inputDigests(tasks()))
for (const agent of names) {
  const folder = mkdtempSync('/private/tmp/wb-offline-')
  try {
    const home = mkdtempSync(join(folder, 'home-'))
    const work = mkdtempSync(join(folder, 'work-'))
    writeFileSync(join(work, 'source.txt'), 'CHECK\n')
    const started = new Date().toISOString()
    const { attempt, trace, sizes } = await submit(agent, home, work,
      'Create note.txt containing CHECK and one newline. Use local file tools only. Report briefly.', 'local-stub', mock(agent, work))
    assert.equal(attempt.status, 'ok')
    assert.equal(readFileSync(join(work, 'note.txt'), 'utf8'), 'CHECK\n')
    assert.ok(attempt.requests >= 2 && attempt.input === 64 * attempt.requests && attempt.cached === 8 * attempt.requests)
    const job = schedule().find(j => j.agent === agent && j.domain === 'office')
    const revision = { model: go.model, release: go.release, canonical: go.canonical, checked: started }
    auditOne({ ...job, revision, started, finished: new Date().toISOString(), aborted: false, plan: digest(spec),
      attempts: [{ ...attempt, grade: 'pass' }], trace, sizes }, job, spec)
    console.log(agent, attempt.requests, 'synthetic requests and metering verified')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}
