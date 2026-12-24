// From apps/electron, set WORLDBASE_RUST_HARNESS to the built worldbase-app-server.
// The real desktop engine and Rust provider send only to this loopback fixture.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('desktop turns preserve model defaults and isolate the foreground light app on the wire', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 45_000
}, async t => {
  const env = process.env
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-desktop-turn-'))
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    if (body.tools) requests.push(body)
    const response = { id: 'fixture', model: body.model, choices: [
      { index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }
    ] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n')
  })
  let client
  t.after(() => {
    client?.dispose()
    server.closeAllConnections()
    server.close()
    process.env = env
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  process.env = { PATH: env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, NO_PROXY: '*',
    WORLDBASE_RUST_HARNESS: path.resolve(env.WORLDBASE_RUST_HARNESS) }
  await import('./register-ts-hooks.mjs')
  // Run the request resolver without launching Electron windows.
  register('data:text/javascript,' + encodeURIComponent(`
    export function resolve (id, context, next) {
      if (id === '../windows.js' && context.parentURL?.endsWith('/ai/agent-context.ts')) {
        return { url: 'data:text/javascript,export function broadcastToAppWindows() {}', shortCircuit: true }
      }
      return next(id, context)
    }
  `))
  const { mainState } = await import('../electron/main-process/state.ts')
  const { resolveAgentRuntimeContext } = await import('../electron/main-process/ai/agent-context.ts')
  const { RustHarnessClient } = await import('../electron/main-process/rust-harness-client.ts')
  const { RustHarnessEngine } = await import('../src/main/ai-harness/rust-harness-engine.ts')
  const { activeSurfaceContext } = await import('../src/main/ai-harness/active-surface.ts')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const model = 'gpt-5.4'
  const provider = { id: 'local', name: 'Local', apiKey: 'fixture-key', apiProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', models: [model], activeModel: model,
    enableThinking: true, modelCapabilities: { [model]: { reasoningEffort: 'high' } } }
  const getProviders = () => ({ providers: [provider], activeProviderId: 'local', enabledProviderIds: ['local'] })
  const previous = mainState.settingsStore
  t.after(() => { mainState.settingsStore = previous })
  mainState.settingsStore = { getProviders, getMemoryEmbeddingSettings: () => undefined }
  client = new RustHarnessClient({ workspace: root, dataDir: path.join(root, 'data'), getProviders, onEvent () {} })
  const engine = new RustHarnessEngine({ client, services: {} })
  const code = { rootPath: root, filePath: 'private-selection.ts', lineCount: 10, selection: { start: 3, end: 7 } }
  const messages = [{ role: 'user', content: '当前对象是什么？' }]
  for (const activeSurface of [activeSurfaceContext(undefined, undefined, code, 'notes_A-1'),
    activeSurfaceContext(undefined, undefined, undefined, 'bad/id'), activeSurfaceContext(undefined, undefined, code)]) {
    const { providerConfig } = resolveAgentRuntimeContext({ messages })
    await engine.chat(messages, { providerConfig, activeSurface, workspaceRoot: root, codingMode: false,
      abortSignal: AbortSignal.timeout(10_000) })
  }
  assert.equal(requests.length, 3)
  for (const body of requests) {
    assert.equal(body.model, model)
    assert.equal(body.reasoning_effort, 'high')
    assert.deepEqual(body.tools, requests[0].tools)
  }
  const tools = new Map(requests[0].tools.map(tool => [tool.function.name, tool.function]))
  assert.ok(tools.get('search_tools').parameters.properties)
  assert.ok(tools.get('read_lightweight_app').parameters.properties.id)
  assert.match(tools.get('manage_plugins').description, /chat_build_request/)
  const [app, invalid, file] = requests.map(body => JSON.stringify(body.messages))
  assert.match(app, /worldbase\.lightapp\.notes_A-1/)
  assert.doesNotMatch(app, /private-selection\.ts/)
  assert.doesNotMatch(invalid, /bad\/id|notes_A-1|private-selection\.ts/)
  assert.match(file, /private-selection\.ts/)
  assert.doesNotMatch(file, /notes_A-1/)
})
