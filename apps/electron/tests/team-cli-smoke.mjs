// Optional installed-binary check on macOS. Run separately from CI with
// node --experimental-strip-types tests/team-cli-smoke.mjs [codex|claude|opencode]
// Use fresh homes, synthetic contents and a loopback-only model endpoint.
// Set WORLDBASE_RUST_HARNESS to also exercise the installed Claude binary
// through the real managed chat and Bot dispatch paths with the same sandbox.
import { strict as assert } from 'node:assert'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { leafCommand, leafEnvironment, invalidLeafEvent } from '../src/main/teams/leaf-command.ts'
import { parseLocalAgentCliLine } from '../src/main/local-agents/cli-parser.ts'

assert.equal(process.platform, 'darwin', 'This check needs the macOS network sandbox.')
await fs.access('/usr/bin/sandbox-exec')
const seen = []
// Hold the first four responses until all four installed CLI sessions are
// actually calling the model. Four queued tasks alone cannot pass this check.
const waiting = new Set()
const fourRequests = Promise.withResolvers()
let concurrentChat = false
const sse = (events) => events.map((item) => 'event: ' + item.type + '\ndata: ' + JSON.stringify(item) + '\n\n').join('')
const rest = {
  id: 'resp_0123456789101112',
  object: 'response',
  model: 'gpt-5.4',
  created_at: Math.floor(Date.now() / 1000),
  status: 'completed',
  usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 }
}
const msg = {
  id: 'msg_123',
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: 'Looked.', annotations: [] }]
}
const server = createServer(async (req, res) => {
  let body = ''
  for await (let chunk of req) body += chunk
  let data
  try {
    data = JSON.parse(body)
  } catch {}
  if (data)
    seen.push({
      route: req.url.split('?')[0],
      model: data.model,
      forcedSummary: /CRITICAL - MAXIMUM STEPS REACHED/i.test(body),
      // Codex can wrap request_user_input in a message_user namespace.
      // Inspect each member so other functions cannot pass under that name.
      tools: data.tools?.flatMap(t => t.type === 'namespace' && t.name === 'message_user' && t.tools?.length
        ? t.tools.map(member => member.type === 'function' ? member.name : member.type)
        : [t.name || t.function?.name || t.type]) ?? [],
      original: body.includes('fixture material'),
      calculation: body.match(/计算 (\d+) \+ 2/)?.[1],
      review: body.match(/从(\S+?)角度审查移除缓存的改动/)?.[1],
      reviewEvidence: body.includes('仓库 sample-gateway-token 是一个 Go 网关') && body.includes('+review-evidence') &&
        body.includes('+separate-evidence') && !body.includes('outside-selection'),
      mixedWorker: body.match(/wb-assignment-(codex|claude|opencode)/)?.[1],
      hasFirst: body.includes('WB_FIRST_REVIEW_LINE'),
      hasLast: body.includes('WB_LAST_REVIEW_LINE'),
      hasFeedback: body.includes('WB_PEER_CHECK'),
      followup: body.includes('fixture followup')
    })
  if (req.url.includes('models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ data: [], models: [] }))
  }
  if (req.url.includes('responses')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end(
      sse([
        { type: 'response.created', response: { ...rest, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...msg, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: msg.id, delta: 'Looked.' },
        { type: 'response.output_item.done', output_index: 0, item: msg },
        { type: 'response.completed', response: { ...rest, output: [msg] } }
      ])
    )
  }
  if (req.url.includes('messages')) {
    const calc = body.match(/计算 (\d+) \+ 2/)?.[1]
    if (calc && !concurrentChat && req.url.split('?')[0].endsWith('/messages')) {
      waiting.add(calc)
      if (waiting.size === 4) {
        concurrentChat = true
        fourRequests.resolve()
      }
      const release = setTimeout(fourRequests.resolve, 8000)
      try {
        await fourRequests.promise
      } finally {
        clearTimeout(release)
        waiting.delete(calc)
      }
    }
    const reply = calc ? String(Number(calc) + 2) : 'Looked.'
    const message = {
      ...msg,
      content: [],
      stop_reason: null,
      model: data.model,
      usage: { input_tokens: 4, output_tokens: 1 }
    }
    if (!data?.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: reply }], stop_reason: 'end_turn' }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end(
      sse([
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' }
      ])
    )
  }
  if (req.url.includes('chat/completions')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end(
      'data: ' +
        JSON.stringify({
          id: '123',
          object: 'chat.completion.chunk',
          model: 'test',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Looked.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2 }
        }) +
        '\n\ndata: [DONE]\n\n'
    )
  }
  res.writeHead(404)
  res.end()
})

const supported = ['codex', 'claude', 'opencode']
const kinds = process.argv.slice(2)
assert.ok(
  kinds.every((kind) => supported.includes(kind)),
  'Unsupported CLI name'
)
const profile = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-leaf-')))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = 'http://127.0.0.1:' + server.address().port

async function managedClaude (env) {
  // The production launcher already creates a macOS sandbox per worker.
  // Wrapping it in a second sandbox-exec prevents the worker from starting.
  // Keep the coordinator and the one-port Claude relay on fixture endpoints.
  assert.equal(env.ANTHROPIC_BASE_URL, base)
  assert.equal(env.ANTHROPIC_API_KEY, 'local-test')
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
  const args = [
    '--experimental-strip-types',
    '--import', new URL('./register-ts-hooks.mjs', import.meta.url).href, '--test',
    '--test-name-pattern=chat → Claude Code follows auto|bot → Claude Code follows review APPROVE|chat → an informal request',
    path.join(import.meta.dirname, 'team-harness.test.mjs')
  ]
  const child = spawn(process.execPath, args, {
    env: {
      ...env,
      WORLDBASE_RUST_HARNESS: path.resolve(process.env.WORLDBASE_RUST_HARNESS),
      WORLDBASE_TEST_LOOPBACK_CLAUDE: '1'
    },
    stdio: ['ignore', 'inherit', 'inherit']
  })
  const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve))
  assert.equal(code, 0, 'Managed Claude smoke test failed')
  assert.ok(concurrentChat, 'Four distinct Claude Code model requests must overlap')
  const tasks = seen.filter(s => s.calculation && s.route.endsWith('/messages'))
  assert.deepEqual(tasks.map(s => s.calculation).sort(), ['1', '1', '2', '3', '4'])
  const reviews = seen.filter(s => s.review && s.route.endsWith('/messages'))
  assert.deepEqual(reviews.map(s => s.review).sort(), ['兼容性', '性能', '可用性', '一致性', '迁移', '计费', '覆盖率', '维护性'].sort())
  assert.ok(reviews.every(s => s.reviewEvidence), 'Only the requested lines should reach each reviewer')
  assert.ok([...tasks, ...reviews].every(s => !s.tools.length))
  console.log('Managed Claude Code: four simultaneous requests, eight risk reviews and one Bot assignment reached the local model. No tools.')
  seen.length = 0
}

// The coordinator, CLI executables and session stores are real. Only the
// model transports go to test servers. The network sandbox covers all descendants.
async function managedTeam () {
  const home = path.join(dir, 'team-home')
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  seen.length = 0
  const child = spawn('/usr/bin/sandbox-exec', [
    '-p', profile, process.execPath, '--experimental-strip-types', '--import',
    new URL('./register-ts-hooks.mjs', import.meta.url).href, '--test', path.join(import.meta.dirname, 'team-installed.test.mjs')
  ], {
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: home, USER: 'fixture', LANG: 'en_US.UTF-8',
      NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
      ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'local-test', OPENAI_API_KEY: 'local-only',
      OPENAI_BASE_URL: base + '/v1', CODEX_HOME: path.join(home, '.codex'), CODEX_API_KEY: 'local-only',
      WORLDBASE_RUST_HARNESS: path.resolve(process.env.WORLDBASE_RUST_HARNESS),
      WORLDBASE_TEST_MIXED_CLI: '1'
    },
    stdio: ['ignore', 'inherit', 'inherit']
  })
  const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve))
  assert.equal(code, 0, 'Mixed installed team failed')
  for (const [kind, route] of Object.entries({ claude: '/messages', codex: '/responses', opencode: '/chat/completions' })) {
    const requests = seen.filter(s => s.mixedWorker === kind && s.route.endsWith(route))
    assert.ok(requests.some(r => r.hasFirst && !r.hasLast), kind + ' did not receive the first part')
    assert.ok(requests.some(r => r.hasFirst && r.hasLast), kind + ' did not retain both parts')
    assert.ok(requests.every(r => r.tools.every(t => kind === 'codex' && t === 'request_user_input')))
    assert.equal(requests.some(r => r.hasFeedback && r.hasFirst && r.hasLast), kind === 'claude')
    console.log(kind, 'managed dispatch, first material, continued session and final result OK')
  }
}

async function run(kind, session) {
  seen.length = 0
  const cwd = path.join(dir, kind, 'work')
  const home = path.join(dir, kind, 'home')
  await fs.mkdir(cwd, { recursive: true })
  await fs.mkdir(home, { recursive: true })
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    USER: 'fixture',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    NO_PROXY: '127.0.0.1,localhost',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1'
  }
  const model = { codex: 'gpt-5.4', claude: 'claude-sonnet-4-6', opencode: 'fixture/test' }[kind]
  const { args, stdin } = leafCommand(
    kind,
    session ? 'This is the fixture followup.' : 'Inspect fixture material.',
    session,
    model
  )
  if (kind === 'claude') {
    Object.assign(env, {
      ANTHROPIC_API_KEY: 'local-test',
      ANTHROPIC_BASE_URL: base,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1'
    })
    if (!session && process.env.WORLDBASE_RUST_HARNESS) await managedClaude(env)
  } else if (kind === 'codex') {
    Object.assign(env, {
      CODEX_HOME: path.join(home, '.codex'),
      CODEX_API_KEY: 'local-only',
      OPENAI_API_KEY: 'local-only',
      OPENAI_BASE_URL: base + '/v1'
    })
    await fs.mkdir(env.CODEX_HOME, { recursive: true })
    // Only replace the model transport. The exec/resume restrictions stay intact.
    args.splice(
      args.indexOf('--strict-config') + 1,
      0,
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture={name="Local Fixture", base_url="' +
        base +
        '/v1", env_key="OPENAI_API_KEY", wire_api="responses", supports_websockets=false}'
    )
  } else {
    for (const [key, value] of Object.entries(leafEnvironment(kind, cwd))) {
      if (key.startsWith('OPENCODE_') || key === 'XDG_CONFIG_HOME') env[key] = value
    }
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT)
    config.provider = {
      fixture: {
        npm: '@ai-sdk/openai-compatible',
        name: 'fixture',
        options: { baseURL: base + '/v1', apiKey: 'local' },
        models: { test: { name: 'test', limit: { context: 32000, output: 1024 } } }
      }
    }
    config.enabled_providers = ['fixture']
    config.model = model
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
    env.OPENCODE_DISABLE_MODELS_FETCH = 'true'
  }
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, kind, ...args], { cwd, env, stdio: 'pipe', detached: true })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk
  })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.end(stdin)
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }, 25000)
  const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve)).finally(() =>
    clearTimeout(timer)
  )
  assert.equal(code, 0, kind + ' did not finish successfully')
  const lines = output.split('\n')
  assert.ok(
    lines.every((line) => !invalidLeafEvent(kind, line)),
    'Unexpected CLI event for ' + kind
  )
  const events = lines.map((line) => parseLocalAgentCliLine(kind, line)).filter(Boolean)
  assert.ok(events.some((e) => e.text === 'Looked.') && !events.some((e) => e.error))
  const id = events.find((e) => e.sessionId)?.sessionId
  assert.ok(id && (!session || session === id), 'Lost session binding')
  assert.ok(
    seen.some((s) => s.original && s.followup === !!session),
    'Did not receive the expected session context'
  )
  const tools = [...new Set(seen.flatMap((s) => s.tools))]
  if (kind === 'opencode') {
    assert.ok(!seen.some(s => s.forcedSummary), 'OpenCode injected a forced summary into a text-only turn')
  }
  assert.ok(
    tools.every((t) => kind === 'codex' && t === 'request_user_input'),
    'Unexpected declared tools: ' + tools.join(', ')
  )
  console.log(kind, session ? 'resume' : 'start', 'OK. Declared tools:', tools.join(', ') || 'none')
  return id
}

try {
  if (!kinds.length && process.env.WORLDBASE_RUST_HARNESS) await managedTeam()
  for (const kind of kinds.length ? kinds : supported) await run(kind, await run(kind))
} finally {
  server.closeAllConnections()
  server.close()
  await fs.rm(dir, { recursive: true, force: true })
}
