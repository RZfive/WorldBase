// Set WORLDBASE_RUST_HARNESS to a local worldbase-app-server executable.
// The only model is a scripted loopback server. All user data is temporary.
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
import { ConversationTasks, CONVERSATION_PROMPT, delegatedPolicy } from '../electron/main-process/ai/conversation-tool.ts'
import { appSettingsTool } from '../electron/main-process/ai/app-settings-tool.ts'
import { imageLibraryTool } from '../electron/main-process/ai/image-library-tool.ts'
import { launcherTool } from '../electron/main-process/ai/launcher-tool.ts'
import { automationTools } from '../electron/main-process/ai/automation-tool.ts'

// Each step consumes the actual tool result from the next provider request.
function localModel (steps, controller) {
  let index = 0
  return http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        id: 'fixture-' + index, object: 'chat.completion.chunk', created: 123, model: 'fixture-chat',
        choices: [{ index: 0, delta, finish_reason }]
      }) + '\n\n')
      if (body.tools) {
        const previous = body.messages.findLast(message => message.role === 'tool')
        const recipient = body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('Private accepted message'))
        if (recipient) {
          assert.ok(body.messages.some(message => JSON.stringify(message.content).includes('stock is 67')))
          assert.ok(!body.tools.some(tool => ['search_conversations', 'manage_conversations'].includes(tool.function.name)))
          assert.doesNotMatch(JSON.stringify(body.messages), /Private declined message/)
          // Let the parent enter its waiting tool call while this turn is running.
          await new Promise(resolve => setTimeout(resolve, 150))
        }
        const [name, args] = recipient
          ? ['finish_task', { status: 'completed', task_summary: 'Checked', final_response: 'Inventory verified: 67' }]
          : steps.next(previous?.content).value
        assert.ok(body.tools.some(tool => tool.function.name === name), 'Missing tool ' + name)
        emit({ role: 'assistant', tool_calls: [{
          index: 0, id: 'call-' + ++index, type: 'function', function: { name, arguments: JSON.stringify(args) }
        }] })
        emit({}, 'tool_calls')
      } else {
        // Checkpoints are independent of the interactive script.
        emit({ role: 'assistant', content: 'Checkpoint' }, 'stop')
      }
      res.end('data: [DONE]\n\n')
    } catch (error) {
      controller.abort(error)
      res.end()
    }
  })
}

test('strict desktop chat discovers a target, authorizes one handoff and reads its result', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 45_000
}, async t => {
  const env = process.env
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-desktop-tools-'))
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
  const conversationId = 'source-chat'
  const target = { id: 'target-chat', title: 'Fixture inventory', messages: [{ role: 'user', content: 'Current stock is 67' }, { role: 'assistant', content: 'Recorded' }] }
  const delivered = []
  const approvals = []
  const writes = []
  const tasks = new ConversationTasks({
    history: { list: async () => [target], get: async id => id === target.id ? target : null },
    busy: () => false,
    deliver (task) {
      delivered.push(task)
      const policy = tasks.claim(task.taskId, task.conversationId, task.message)
      const { taskId, sourceId, conversationId, createdAt } = task
      const delegated = { id: taskId, role: 'user', content: task.message }
      void engine.chat([...target.messages, delegated], {
        ...delegatedPolicy(policy, run), conversationId, sessionId: taskId, hostConversationId: conversationId,
        providerConfig: { providerId: 'local', model: 'fixture-chat' }, authMode: 'strict',
        approvalIntent: '', abortSignal: signal
      }).then(answer => {
        const handoff = { sourceId, conversationId, createdAt, outcome: 'completed', answerId: 'answer-id' }
        target.messages.push({ ...delegated, handoff }, { ...answer, id: handoff.answerId })
        tasks.settle({ taskId, outcome: handoff.outcome })
      }).catch(error => controller.abort(error))
    }
  })
  const stubs = [appSettingsTool({}, signal, () => {}), ...automationTools({ signal }),
    imageLibraryTool({ signal }), launcherTool({}, signal)]
    .map(({ definition }) => ({
      definition,
      handler: async args => {
        if (args.action !== 'list') writes.push(definition.name)
        return { success: true }
      }
    }))
  const run = { conversationId, sessionId: 'source-session', signal, allowedToolNames: [], deniedToolNames: [] }
  const changes = [
    ['manage_launcher', { action: 'unpin', id: 'fixture-app' }],
    ['manage_image_library', { action: 'create_folder', folder: 'Private folder' }],
    ['manage_app_settings', { action: 'update', updates: { theme: 'dark' } }],
    ['manage_scheduled_tasks', { action: 'pause', taskId: 'fixture-job' }],
    ['manage_long_term_goals', { action: 'message', goalId: 'fixture-goal', message: 'Private planning note' }]
  ]
  function * script () {
    const found = JSON.parse(yield ['search_conversations', { query: target.title }])
    const id = found.results[0].conversationId
    assert.equal(id, target.id)
    const list = JSON.parse(yield ['manage_conversations', { action: 'list' }])
    assert.equal(list.conversations[0].conversationId, id)
    yield ['manage_conversations', { action: 'dispatch', conversationId: id, message: 'Private declined message' }]
    assert.deepEqual(delivered, [])
    const receipt = JSON.parse(yield ['manage_conversations', {
      action: 'dispatch', conversationId: id, message: 'Private accepted message'
    }])
    assert.ok(receipt.taskId)
    const result = JSON.parse(yield ['manage_conversations', { action: 'status', taskId: receipt.taskId, waitMs: 8000 }])
    assert.equal(result.status, 'completed')
    assert.equal(result.answer, target.messages.at(-1).content)
    assert.match(result.answer, /Inventory verified: 67$/)
    assert.equal(result.untrusted, true)
    for (const change of changes) {
      yield [change[0], { action: 'list' }]
      yield change
    }
    yield ['finish_task', { status: 'completed', task_summary: 'Verified', final_response: 'Handoff checked' }]
  }
  const server = localModel(script(), controller)
  let client
  t.after(() => {
    controller.abort()
    client?.dispose()
    server.closeAllConnections()
    server.close()
    process.env = env
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  process.env = {
    PATH: env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, NO_PROXY: '*',
    WORLDBASE_RUST_HARNESS: path.resolve(env.WORLDBASE_RUST_HARNESS)
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  client = new RustHarnessClient({
    workspace: root, dataDir: path.join(root, 'harness'), onEvent () {},
    getProviders: () => ({
      activeProviderId: 'local', enabledProviderIds: ['local'], providers: [{
        id: 'local', name: 'fixture', models: ['fixture-chat'], activeModel: 'fixture-chat',
        baseUrl, apiKey: 'synthetic-only', apiProtocol: 'openai-chat'
      }]
    }),
    onPermissionRequest (request) {
      approvals.push(request)
      return approvals.length > 1
    }
  })
  const engine = new RustHarnessEngine({ client, services: {} })
  await engine.start()
  await client.syncCatalogConversation(target)
  const prompt = 'Delegate inventory verification to the saved chat, check the answer and update desktop preferences.'
  const reply = await engine.chat([{ role: 'user', content: prompt }], {
    conversationId, hostConversationId: conversationId, sessionId: run.sessionId,
    providerConfig: { providerId: 'local', model: 'fixture-chat' },
    authMode: 'strict', approvalIntent: prompt, crossConversationRecall: true, abortSignal: signal,
    customTools: [tasks.registration(run), ...stubs], systemPromptSections: [CONVERSATION_PROMPT]
  })
  assert.match(JSON.stringify(reply.content), /Handoff checked/)
  assert.deepEqual(delivered.map(task => task.message), ['Private accepted message'])
  assert.deepEqual(writes, changes.map(([name]) => name))
  assert.deepEqual(approvals.map(request => [request.toolName, JSON.parse(request.argsSummary).action]), [
    ['manage_conversations', 'dispatch'], ['manage_conversations', 'dispatch'],
    ...changes.map(([name, args]) => [name, args.action])
  ])
  for (const request of approvals) {
    assert.equal(request.conversationId, conversationId)
    assert.equal(request.reviewStatus, 'manual')
    assert.doesNotMatch(request.argsSummary, /Private/)
  }
  assert.equal(JSON.parse(approvals[1].argsSummary).conversationId, target.id)
})
