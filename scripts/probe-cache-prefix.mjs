// Compare actual Chat Completions requests made by app-server binaries.
// node scripts/probe-cache-prefix.mjs [baseline-server] [candidate-server]
// Only synthetic fixtures and a loopback SSE server. Byte counts are not tokens.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const model = 'deepseek-v4.1-flash'
const files = ['north.txt', 'east.txt', 'south.txt', 'west.txt']
const phone = '13800000000'
const email = 'fixture@example.invalid'
const prompt = `Test contact ${phone} ${email}. Read ${files.join(', ')} in order and list their markers.`
const answer = files.map(name => 'marker-' + name).join(', ')

// Compare the entire previous message array against the next request's
// corresponding slice. Exclude only the newly appended assistant/tool pair.
// Serialize the parsed arrays consistently, preserving their wire key order.
function compare (previous, next) {
  assert.equal(next.messages.length, previous.messages.length + 2, 'unexpected history size')
  const prior = Buffer.from(JSON.stringify(previous.messages))
  const current = Buffer.from(JSON.stringify(next.messages.slice(0, previous.messages.length)))
  const tools = Buffer.from(JSON.stringify(previous.tools))
  const toolsEqual = tools.equals(Buffer.from(JSON.stringify(next.tools)))
  let prefixBytes = 0
  while (prefixBytes < prior.length && prior[prefixBytes] === current[prefixBytes]) prefixBytes++
  return { prefixBytes, previousBytes: prior.length, toolBytes: tools.length, toolsEqual,
    preserved: toolsEqual && prior.equals(current) }
}

function mockReply (body, requests, redact) {
  assert.equal(body.model, model)
  if (!body.tools?.length) return { content: '{}' } // Ignore auxiliary reviews.
  const index = requests.length
  assert.ok(index <= files.length, 'unexpected extra tool request')
  assert.ok(body.tools.some(tool => tool.function.name === 'read_workspace_file'))
  const messages = JSON.stringify(body.messages)
  assert.equal(messages.includes(phone), !redact)
  assert.equal(messages.includes(email), !redact)
  if (redact) {
    assert.ok(messages.includes('[WB_phone_'))
    assert.ok(messages.includes('[WB_email_'))
  }
  if (index) {
    const result = body.messages.at(-1)
    assert.equal(result.role, 'tool', 'Unexpected history ' + body.messages.map(m => m.role + '/' + m.content?.length).join(','))
    assert.equal(result.tool_call_id, 'call_' + index)
    assert.ok(result.content.includes('marker-' + files[index - 1]))
    assert.ok(result.content.length > 10000, 'fixture was truncated')
  }
  requests.push(body)
  if (index === files.length) return { content: answer }
  return { tool_calls: [{ index: 0, id: 'call_' + (index + 1), type: 'function',
    function: { name: 'read_workspace_file', arguments: JSON.stringify({ file_path: files[index] }) } }] }
}

async function runTurn (child, workspace, baseUrl, redact, { prompt, allowedToolNames }) {
  const calls = [
    ['initialize', { capabilities: { platform: 'desktop', features: ['interactive'] } }],
    ['settings.set', { key: 'privacy.redactionEnabled', value: redact }],
    ['settings.set', { key: 'providers', value: { activeProviderId: 'test', providers: [{
      id: 'test', name: 'test', apiProtocol: 'openai-chat', apiKey: 'fixture', baseUrl,
      activeModel: model, models: [{ id: model, contextWindowK: 256 }]
    }] } }],
    ['conversation.ensure', { id: 'fixture' }],
    ['chat.send', { conversationId: 'fixture', text: prompt, workspaceRoot: workspace, allowedToolNames }]
  ]
  const send = index => {
    const [method, params] = calls[index]
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: index + 1, method, params }) + '\n')
  }
  let answer
  send(0)
  for await (const line of createInterface({ input: child.stdout })) {
    const frame = JSON.parse(line)
    if (frame.error) throw new Error(frame.error.message)
    if (frame.id > 0 && frame.id < calls.length) send(frame.id)
    if (frame.method !== 'event') continue
    const { kind, content, message } = frame.params
    if (kind === 'assistant_message') answer = content
    if (kind === 'error' || kind === 'permission_request') throw new Error(message || kind)
    if (kind === 'done') return answer
  }
  throw new Error('app-server exited without done')
}

// Run one chat.send through the real app-server and a synthetic provider.
export async function runLoopbackTurn (binary, redact, fixture) {
  const root = await mkdtemp(join(tmpdir(), 'worldbase-loopback-'))
  const workspace = join(root, 'project')
  let responses = 0
  let child, failure
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const delta = fixture.reply(JSON.parse(Buffer.concat(chunks).toString()))
      const finish_reason = delta.tool_calls ? 'tool_calls' : 'stop'
      const payload = { id: 'chat_' + (++responses), choices: [{ index: 0, delta, finish_reason }] }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n')
    } catch (err) {
      failure ??= err
      res.writeHead(400).end('invalid fixture request')
    }
  })
  try {
    await mkdir(workspace)
    await fixture.seed(workspace)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port + '/v1'
    child = spawn(resolve(binary), ['--workspace', workspace, '--data-dir', join(root, 'data')], {
      cwd: workspace, timeout: 30000, stdio: ['pipe', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root }
    })
    await once(child, 'spawn')
    const answer = await runTurn(child, workspace, url, redact, fixture)
    if (failure) throw failure
    return await fixture.verify(workspace, answer)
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
}

async function probe (binary, redact) {
  const requests = []
  return runLoopbackTurn(binary, redact, {
    prompt,
    allowedToolNames: ['read_workspace_file'],
    async seed (workspace) {
      for (const name of files) {
        const rows = Array.from({ length: 200 }, (_, i) =>
          `Region ${name} synthetic line ${i} with inventory counts apples 32 oranges 47.`)
        await writeFile(join(workspace, name), [`marker-${name} ${email}`, ...rows].join('\n'))
      }
    },
    reply: body => mockReply(body, requests, redact),
    verify (workspace, reply) {
      assert.equal(reply, answer, 'missing answer')
      assert.equal(requests.length, files.length + 1)
      const pairs = requests.slice(1).map((request, index) => compare(requests[index], request))
      return { binary, redact, requests: requests.length, preserved: pairs.filter(p => p.preserved).length, pairs }
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const binaries = process.argv.slice(2)
  if (!binaries.length) binaries.push('harness-rs/target/debug/worldbase-app-server')
  for (const binary of binaries) {
    for (const redact of [false, true]) console.log(JSON.stringify(await probe(binary, redact)))
  }
}
