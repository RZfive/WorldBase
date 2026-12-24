// Replay the same read → text exchange against a real app-server or Codex CLI.
// Only synthetic data and a loopback Responses endpoint. No model credentials.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const codex = process.argv[2] === '--codex'
const binary = codex ? 'codex' : resolve(process.argv[2] || 'harness-rs/target/debug/worldbase-app-server')
const model = 'gpt-5.4'
const prompt = 'Read notes.txt and tell me the color.'
const marker = 'fixture-rule-754'
const answer = 'cobalt-429'
const root = await mkdtemp(join(tmpdir(), 'worldbase-probe-'))
const workspace = join(root, 'project')
const metrics = { runtime: codex ? 'codex' : 'worldbase', mainRequests: 0, otherRequests: 0, answers: 0 }
let failure
let sequence = 0

function replay (body) {
  // Background evidence extraction is separate from the foreground loop.
  if (!body.tools?.length) {
    metrics.otherRequests++
    return message('{}')
  }
  const request = ++metrics.mainRequests
  assert.ok(request <= 5, 'too many calls')
  if (request === 1) {
    assert.equal(body.model, model)
    const context = JSON.stringify([body.instructions, body.input])
    metrics.effort = body.reasoning?.effort ?? null
    metrics.projectRule = context.includes(marker)
    metrics.activeApp = context.includes('worldbase.lightapp.demo')
    const names = body.tools.map(t => t.name)
    const name = codex ? 'exec_command' : 'read_workspace_file'
    assert.ok(names.includes(name), 'missing ' + name + ' in ' + names.join(','))
    const args = codex ? { cmd: 'cat notes.txt' } : { file_path: 'notes.txt' }
    return { type: 'function_call', name, id: 'fc_1', call_id: 'c1', arguments: JSON.stringify(args), status: 'completed' }
  }
  if (request === 2) {
    const result = body.input.find(item => item.type === 'function_call_output' && item.call_id === 'c1')
    assert.ok(JSON.stringify(result ?? '').includes(answer), 'file read result missing')
    metrics.readBack = true
  }
  return message(answer)
}

function message (text) {
  return { type: 'message', role: 'assistant', id: 'msg_' + sequence, status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] }
}

const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const id = 'resp_' + ++sequence
    const item = replay(JSON.parse(Buffer.concat(chunks).toString()))
    const response = { id, object: 'response', model, status: 'completed', output: [item],
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    send('response.created', { response: { ...response, status: 'in_progress', output: [] } })
    send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...(item.content ? { content: [] } : { arguments: '' }) } })
    if (item.content) send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response })
    res.end()
  } catch (err) {
    failure ??= err
    res.writeHead(400).end('invalid fixture request')
  }
})

async function worldbase (child, baseUrl) {
  const lines = createInterface({ input: child.stdout })
  let id = 0
  const call = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
  call('initialize', { capabilities: { platform: 'desktop', features: ['interactive'] } })
  for await (const line of lines) {
    const frame = JSON.parse(line)
    if (frame.error) throw new Error(frame.error.message)
    if (frame.id === 1) {
      call('settings.set', { key: 'providers', value: { activeProviderId: 'test', providers: [{
        id: 'test', name: 'test', apiProtocol: 'openai-responses', apiKey: 'fixture', baseUrl,
        activeModel: model, models: [{ id: model }], enableThinking: true
      }] } })
    } else if (frame.id === 2) {
      call('conversation.ensure', { id: 'fixture' })
    } else if (frame.id === 3) {
      call('chat.send', { conversationId: 'fixture', text: prompt, workspaceRoot: workspace,
        allowedToolNames: ['read_workspace_file', 'search_tools', 'read_lightweight_app'],
        activeSurface: { lightAppId: 'demo' }, enableThinking: true, reasoningEffort: 'high' })
    } else if (frame.method === 'event') {
      const { kind, content, message } = frame.params
      if (kind === 'assistant_message' && content === answer) metrics.answers++
      if (kind === 'done') return
      if (kind === 'error' || kind === 'permission_request') throw new Error(message || kind)
    }
  }
  throw new Error('app-server exited without done')
}

let child
try {
  await mkdir(workspace)
  await writeFile(join(workspace, 'notes.txt'), answer + '\n')
  await writeFile(join(workspace, 'AGENTS.md'), 'Project label ' + marker + '\n')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/v1'
  const args = codex ? ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--json',
    '-s', 'read-only', '-m', model, '-c', 'model_reasoning_effort="high"', '-c', 'model_provider="probe"',
    '-c', 'model_providers.probe={ name="probe", wire_api="responses", base_url="' + url + '" }', prompt]
    : ['--workspace', workspace, '--data-dir', join(root, 'data')]
  child = spawn(binary, args, { cwd: workspace, timeout: 30000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, TMPDIR: root } })
  await once(child, 'spawn')
  const exited = once(child, 'exit')
  if (codex) {
    child.stdin.end()
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line)
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text === answer) metrics.answers++
    }
    assert.equal((await exited)[0], 0)
  } else {
    await Promise.race([worldbase(child, url), exited.then(() => { throw new Error('unexpected exit') })])
  }
  assert.ok(metrics.readBack && metrics.answers > 0)
  console.log(JSON.stringify(metrics))
} catch (err) {
  throw failure ?? err
} finally {
  if (child?.pid && child.exitCode == null && !child.signalCode) {
    child.kill()
    await once(child, 'exit')
  }
  server.close()
  await rm(root, { recursive: true, force: true })
}
