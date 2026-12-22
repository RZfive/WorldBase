import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import './register-ts-hooks.mjs'

const { registerLightAppAgentIpc } = await import('../electron/main-process/lightapp-agent.ts')
const request = { id: 'demo', runId: 'run_1', task: 'Summarize', input: { title: 'demo' } }
const provider = { providerId: 'host', apiKey: 'private-api-key', model: 'active' }

function fixture (overrides = {}) {
  const handlers = new Map()
  const sent = []
  const calls = []
  const sender = Object.assign(new EventEmitter(), {
    id: 1, isDestroyed: () => false, send: (channel, payload) => sent.push([channel, payload])
  })
  const event = { sender, trusted: true }
  const deps = {
    isTrusted: e => e.trusted === true,
    getApp: async id => ({ name: id, permissions: ['agent.run'] }),
    resolveProvider: () => provider,
    startHarness: async () => ({
      async *chatStream (messages, _, options) {
        calls.push({ messages, options })
        yield { type: 'thinking', content: 'hidden reasoning' }
        yield { type: 'progress', detail: 'private host data' }
        yield { type: 'token', content: 'discard' }
        yield { type: 'reset' }
        yield { type: 'token', content: 'hello' }
        yield { type: 'done', message: { role: 'assistant', content: 'hello world' } }
      }
    }),
    ...overrides,
  }
  registerLightAppAgentIpc({ handle: (key, fn) => handlers.set(key, fn) }, deps)
  return {
    calls, sent, sender,
    run: (params = request, owner = event) => handlers.get('lightapp:agent')(owner, params),
    cancel: (owner = event) => handlers.get('lightapp:agent-cancel')(owner, request.runId)
  }
}

test('approved task uses only the host model and a fresh isolated text session', async () => {
  const { run, calls, sent, sender } = fixture()
  assert.deepEqual(await run(), { text: 'hello world' })
  const { options, messages } = calls[0]
  assert.deepEqual(messages, [{ role: 'user', content: JSON.stringify({ task: request.task, input: request.input }) }])
  assert.equal(options.providerConfig.providerId, provider.providerId)
  assert.equal(options.providerConfig.model, provider.model)
  assert.equal(options.sideChat, true)
  assert.equal(options.authMode, 'strict')
  assert.equal(options.workspaceRoot, null)
  assert.equal(options.targetProjectId, null)
  assert.equal(options.inheritActiveSkills, false)
  assert.equal(options.subagents.mode, 'off')
  assert.deepEqual(options.memoryScopes, [])
  assert.deepEqual(options.allowedProjectIds, [])
  assert.deepEqual(options.allowedToolNames, ['__electron_policy_denied_all_tools__'])
  assert.deepEqual(options.deniedToolNames, ['search_tools'])
  assert.ok(sent.every(([name, value]) => name === 'lightapp:agent-progress' && value.runId === request.runId))
  assert.ok(sent.some(([, value]) => value.text === ''))
  assert.equal(sent.at(-1)[1].text, 'hello world')
  assert.doesNotMatch(JSON.stringify(sent), /hidden reasoning|private/)
  assert.equal(sender.listenerCount('destroyed'), 0)
  await run()
  assert.notEqual(calls[1].options.conversationId, options.conversationId)
})

test('untrusted frames, disabled apps, undeclared permissions and malformed requests fail before model startup', async () => {
  const { run, calls, sender } = fixture()
  await assert.rejects(run(request, { sender }), /access denied/)
  for (const invalid of [
    { id: '../demo' }, { runId: '' }, { task: '  ' }, { task: 'x'.repeat(4001) },
    { input: { data: 'x'.repeat(24001) } }, { model: 'other' }, { apiKey: 'key' }, { authMode: 'auto' },
    { input: 1n }
  ]) await assert.rejects(run({ ...request, ...invalid }), /Invalid/)
  assert.equal(calls.length, 0)
  for (const app of [{}, { permissions: 'agent.run' }, { enabled: false, permissions: ['agent.run'] }]) {
    const item = fixture({ getApp: async () => app })
    await assert.rejects(item.run(), /access denied/)
    assert.equal(item.calls.length, 0)
  }
  await assert.rejects(fixture({ resolveProvider: () => undefined }).run(), /Configure/)
})

test('tool callbacks, oversized output and provider failures never disclose diagnostics', async () => {
  for (const event of [
    { type: 'tool_start', name: 'read_file' },
    { type: 'token', content: 'a'.repeat(16001) },
    { type: 'cost_update', outputTokens: 4097 },
    { type: 'token', content: provider.apiKey },
    { type: 'error', error: provider.apiKey },
    { type: 'done', message: { content: provider.apiKey } },
    null,
  ]) {
    const { run, sent } = fixture({
      startHarness: async () => ({
        async *chatStream () {
          if (!event) throw new Error(provider.apiKey)
          yield event
        }
      })
    })
    await assert.rejects(run(), error => !error.message.includes(provider.apiKey))
    assert.deepEqual(sent.map(([, data]) => data), [{ runId: request.runId, activity: 'running' }])
  }
})

test('only the initiating window can cancel, and pending runs stop on navigation', async () => {
  for (const how of ['cancel', 'did-navigate', 'destroyed', 'render-process-gone']) {
    const started = Promise.withResolvers()
    const { run, sender, cancel } = fixture({
      startHarness: async () => ({
        async *chatStream (_, __, options) {
          const signal = options.abortSignal
          started.resolve(signal)
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
          yield { type: 'token', content: 'late' }
        }
      })
    })
    const pending = run()
    const signal = await started.promise
    await assert.rejects(run({ ...request, runId: 'second' }), /busy/)
    cancel({ sender: { id: sender.id }, trusted: true })
    cancel({ sender, trusted: false })
    assert.equal(signal.aborted, false)
    if (how === 'cancel') cancel()
    else sender.emit(how)
    await assert.rejects(pending, /stopped/)
    assert.equal(signal.aborted, true)
    assert.equal(sender.listenerCount('did-navigate'), 0)
  }
})

test('timeout covers blocked manifest lookup and prevents late startup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers()
  const { run, calls } = fixture({ getApp: () => gate.promise })
  const pending = run()
  t.mock.timers.tick(120_000)
  await assert.rejects(pending, /timed out/)
  gate.resolve({ permissions: ['agent.run'] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
})
