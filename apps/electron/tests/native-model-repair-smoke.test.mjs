// Build worldbase-app-server, then set WORLDBASE_RUST_HARNESS to that executable.
// All providers, the workspace and the settings store are isolated local fixtures.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'
import { mainState } from '../electron/main-process/state.ts'
import { modelCalibrationTool } from '../electron/main-process/ai/model-calibration.ts'

test('configuration updates respect strict, review and auto approval across Rust server restarts', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 45_000
}, async t => {
  const env = process.env
  const original = { settingsStore: mainState.settingsStore, rustHarness: mainState.rustHarness }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-model-repair-'))
  const received = []
  const catalogRequests = []
  const errors = []
  const approvals = []
  const writes = []
  let phase = 0
  const update = contextWindow => ['calibrate_models', {
    action: 'update', scope: 'current', model: 'fixture-chat', updates: { contextWindow }
  }]
  const finish = ['finish_task', { task_summary: 'Checked', final_response: 'All set', status: 'completed' }]
  const steps = [
    ['calibrate_models', { action: 'repair', scope: 'enabled', field: 'all' }],
    update(144444), update(123456), finish, update(222222), update(234567), finish, update(345678), finish
  ]
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.endsWith('/models')) {
        catalogRequests.push(req.url)
        const other = req.url.startsWith('/second/')
        return res.end(JSON.stringify({ data: [{ id: 'fixture-chat', context_window: other ? 65536 : 128000,
          pricing: { inputPerMillion: other ? 2 : 1, outputPerMillion: 3 } }] }))
      }
      assert.equal(req.url, '/first/chat/completions')
      const parts = []
      for await (const data of req) parts.push(data)
      const body = JSON.parse(Buffer.concat(parts))
      if (body.tools) received.push(body)
      if (body.tools && Object.hasOwn(body, 'temperature')) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'Unsupported parameter: temperature', param: 'temperature' } }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        id: 'e2e-' + phase, object: 'chat.completion.chunk', created: 123, model: 'fixture-chat',
        choices: [{ index: 0, delta, finish_reason }]
      }) + '\n\n')
      if (!body.tools) {
        chunk({ role: 'assistant', content: 'Checkpoint' }, 'stop')
      } else {
        const [name, args] = steps[phase++]
        assert.ok(body.tools.some(tool => tool.function.name === name), 'missing ' + name)
        chunk({ role: 'assistant', tool_calls: [{
          index: 0, id: 'fixture-' + phase, type: 'function', function: { name, arguments: JSON.stringify(args) }
        }] })
        chunk({}, 'tool_calls')
      }
      res.end('data: [DONE]\n\n')
    } catch (error) {
      errors.push(error)
      res.end()
    }
  })
  let client
  t.after(() => {
    client?.dispose()
    Object.assign(mainState, original)
    process.env = env
    server.closeAllConnections()
    server.close()
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  })
  process.env = { PATH: env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, NO_PROXY: '*',
    WORLDBASE_RUST_HARNESS: path.resolve(env.WORLDBASE_RUST_HARNESS) }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const store = mainState.settingsStore = new SettingsStore(root)
  const providers = ['first', 'second'].map(id => ({
    id, name: id, apiKey: 'fixture-key-' + id, apiProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/' + id, activeModel: 'fixture-chat', models: ['fixture-chat']
  }))
  store.saveProviders({ activeProviderId: 'first', enabledProviderIds: ['first', 'second'], providers })
  const dataDir = path.join(root, 'harness')
  for (const [authMode, limit] of [['strict', 123456], ['auto', 234567], ['review', 345678]]) {
    client = mainState.rustHarness = new RustHarnessClient({ workspace: root, dataDir,
      getProviders: () => store.getProviders(), onEvent () {}, onPermissionRequest: request => {
        const allow = approvals.some(entry => entry.authMode === authMode) || authMode === 'review'
        approvals.push({ authMode, tool: request.toolName, before: store.getProviders().providers[0].modelContextWindows['fixture-chat'],
          reviewStatus: request.reviewStatus })
        // Decline the first strict and first auto writes. Both must wait for
        // a second, explicit confirmation before mutating provider settings.
        return allow
      } })
    const engine = new RustHarnessEngine({ client, services: {} })
    const config = { providerId: 'first', model: 'fixture-chat', temperature: 0.2 }
    const tool = modelCalibrationTool(config, undefined, async next => {
      store.saveProviders(next)
      writes.push(next.providers[0].modelContextWindows['fixture-chat'])
      await client.syncProviders()
    })
    const prompt = `Check my model settings and set the current context limit to ${limit}.`
    const conversationId = `provider-settings-${authMode}`
    const reply = await engine.chat([{ role: 'user', content: prompt }], {
      providerConfig: config, customTools: [tool], authMode, approvalIntent: prompt, conversationId, hostConversationId: conversationId,
      allowedToolNames: ['finish_task', 'calibrate_models'],
      abortSignal: AbortSignal.timeout(15000)
    })
    assert.deepEqual(errors, [])
    assert.match(JSON.stringify(reply.content), /All set/)
    const synced = await client.callRunning('provider.list', {})
    assert.equal(synced.providers.providers.find(provider => provider.id === 'first').models[0].contextWindowTokens, limit)
    client.dispose()
  }
  assert.deepEqual(catalogRequests.sort(), ['/first/models', '/second/models'])
  const saved = new SettingsStore(root).getProviders()
  assert.deepEqual(saved.providers.map(row => row.modelCalibrations['fixture-chat'].pricing.inputPerMillion), [1, 2])
  assert.deepEqual(saved.providers.map(row => row.modelContextWindows['fixture-chat']), [345678, 65536])
  assert.deepEqual(approvals, [
    { authMode: 'strict', tool: 'calibrate_models', before: 128000, reviewStatus: 'manual' },
    { authMode: 'strict', tool: 'calibrate_models', before: 128000, reviewStatus: 'manual' },
    { authMode: 'auto', tool: 'calibrate_models', before: 123456, reviewStatus: 'manual' },
    { authMode: 'auto', tool: 'calibrate_models', before: 123456, reviewStatus: 'manual' },
    { authMode: 'review', tool: 'calibrate_models', before: 234567, reviewStatus: 'manual' }
  ])
  assert.deepEqual(writes, [128000, 123456, 234567, 345678], 'denial never reaches the write handler')
  assert.deepEqual(received.map(body => Object.hasOwn(body, 'temperature')), [true, ...Array(steps.length).fill(false)])
  assert.doesNotMatch(JSON.stringify(received), /fixture-key-/)
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'language-compatibility.json'), 'utf8'), /fixture-key|Check my model settings/)
})
