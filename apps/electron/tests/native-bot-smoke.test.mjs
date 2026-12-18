// Opt-in integration test. Requires Codex CLI on PATH. Both model APIs are
// simulated on loopback. No account, real desktop action or paid model needed.
// From apps/electron:
// WORLDBASE_BOT_NATIVE_SMOKE=1 WORLDBASE_RUST_HARNESS="$PWD/../../harness-rs/target/release/worldbase-app-server" node --experimental-transform-types --import ./tests/register-ts-hooks.mjs --test tests/native-bot-smoke.test.mjs
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'
import { LocalAgentRegistry } from '../src/main/local-agents/registry.ts'
import { createBotCapabilities } from '../src/main/long-term-goals/bot-capabilities.ts'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'

const agentId = 'local_cli_codex'
const cliResponse = 'Compare the fixture with a direct local read.'
const evidence = 'Read 3928 in fixture'
const content = 'Expected fixture content 3928'

function simulateProviders (file) {
  const calls = [
    ['discover_local_agents', {}],
    ['run_local_agent', { agentId, task: 'Describe how to verify a number in a file.' }],
    ['local_read_file', { file_path: file }],
    ['long_term_goal_record_run_result', {
      progressSummary: 'Confirmed 3928', gapToGoal: 'Complete', nextPlan: [], goalReached: true,
      evidence: [evidence], verificationTool: 'local_read_file', notificationLevel: 'silent'
    }],
    ['finish_task', { task_summary: 'Observed 3928', final_response: 'Finished verification', status: 'completed' }]
  ]
  const chat = []
  const cli = []
  const errors = []
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = data => response.write('data: ' + JSON.stringify(data) + '\n\n')
      if (request.url === '/v1/responses') {
        cli.push(body)
        const item = { id: 'msg1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: cliResponse }] }
        const result = { id: 'resp1', object: 'response', status: 'completed', output: [item], usage: { input_tokens: 32, output_tokens: 4, total_tokens: 36 } }
        for (const event of [
          { type: 'response.created', response: { ...result, status: 'in_progress', output: [] } },
          { type: 'response.output_item.done', item, output_index: 0 },
          { type: 'response.completed', response: result }
        ]) {
          response.write('event: ' + event.type + '\n')
          emit(event)
        }
        return response.end()
      }
      assert.equal(request.url, '/v1/chat/completions')
      const chunk = (delta, finish_reason = null) => emit({
        id: 'fixture' + chat.length, object: 'chat.completion.chunk', created: 12345, model: 'fixture-model',
        choices: [{ index: 0, delta, finish_reason }]
      })
      if (!body.tools) {
        // Ancillary requests such as checkpoint generation do not advance the tool script.
        chunk({ role: 'assistant', content: 'Routine check' }, 'stop')
      } else {
        const [name, args] = calls[chat.length] || calls.at(-1)
        chat.push(body)
        assert.ok(body.tools.some(tool => tool.function.name === name), 'Missing tool ' + name)
        chunk({
          role: 'assistant', tool_calls: [{
            index: 0, id: 'call_' + chat.length, type: 'function',
            function: { name, arguments: JSON.stringify(args) }
          }]
        })
        chunk({}, 'tool_calls')
      }
      response.end('data: [DONE]\n\n')
    } catch (error) {
      errors.push(error)
      response.end()
    }
  })
  return { server, chat, cli, errors }
}

test('native Bot calls Codex, routes strict approval to its workspace and saves verified completion', {
  skip: process.env.WORLDBASE_BOT_NATIVE_SMOKE !== '1',
  timeout: 60_000
}, async t => {
  const originalEnv = process.env
  assert.ok(originalEnv.WORLDBASE_RUST_HARNESS, 'Set WORLDBASE_RUST_HARNESS to a built worldbase-app-server')
  fs.accessSync(originalEnv.WORLDBASE_RUST_HARNESS, fs.constants.X_OK)
  // Rust truncates permission summaries at 80 bytes. Use a short unique path
  // so the callback can approve one exact file without granting a directory.
  const temp = process.platform === 'darwin' ? '/private/tmp' : os.tmpdir()
  const root = fs.realpathSync(fs.mkdtempSync(path.join(temp, 'wb-bot-')))
  const workspace = path.join(root, 'work')
  const home = path.join(root, 'home')
  const userDataPath = path.join(root, 'data')
  const file = path.join(workspace, 'sample.txt')
  const { server, chat, cli, errors } = simulateProviders(file)
  let client, scheduler, service, goal
  t.after(() => {
    scheduler?.dispose()
    client?.dispose()
    server.closeAllConnections()
    server.close()
    process.env = originalEnv
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const folder of [home, userDataPath, workspace]) fs.mkdirSync(folder)
  fs.writeFileSync(file, content)
  process.env = {
    HOME: home, CODEX_HOME: home, USERPROFILE: home, PATH: originalEnv.PATH, TMPDIR: root,
    NO_PROXY: 'localhost,127.0.0.1', LANG: 'en_US.UTF-8',
    WORLDBASE_RUST_HARNESS: path.resolve(originalEnv.WORLDBASE_RUST_HARNESS)
  }
  const registry = new LocalAgentRegistry(userDataPath)
  assert.ok((await registry.get(agentId))?.available, 'Install Codex CLI on PATH')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model = "gpt-5.4"', 'model_provider = "smoke"', 'check_for_update_on_startup = false',
    '[model_providers.smoke]', 'name = "Local smoke fixture"', 'base_url = "' + baseUrl + '"',
    'wire_api = "responses"', 'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false'
  ].join('\n'))
  const approvals = []
  client = new RustHarnessClient({
    workspace, dataDir: path.join(root, 'harness'),
    getProviders: () => ({
      activeProviderId: 'local', enabledProviderIds: ['local'], providers: [{
        id: 'local', name: 'fixture', models: ['fixture-model'], modelContextWindows: { 'fixture-model': 256000 },
        activeModel: 'fixture-model', baseUrl, apiKey: 'synthetic-only', apiProtocol: 'openai-chat'
      }]
    }),
    onEvent () {},
    onPermissionRequest (request) {
      approvals.push(request)
      return request.toolName === 'local_read_file' && request.conversationId === 'bot:' + goal.id &&
        request.argsSummary === 'file_path=' + JSON.stringify(file)
    }
  })
  const aiEngine = new RustHarnessEngine({ client, services: {} })
  await aiEngine.start()
  scheduler = new ScheduledTaskService({
    aiEngine, store: new ScheduledTaskStore(userDataPath),
    resolveTaskOptions: (task, signal) => service.resolveScheduledTaskOptions(task, signal),
    resolveTaskPrompt: task => service.resolveScheduledTaskPrompt(task),
    shouldNotifyReport: () => false
  })
  scheduler.retireNodeLoop()
  scheduler.start()
  service = new LongTermGoalService({
    store: new LongTermGoalStore(userDataPath), scheduledTaskService: scheduler, aiEngine,
    userDataPath,
    buildBotCapabilities: createBotCapabilities({ registry, userDataPath, webPolicy: 'Use scoped tabs.' })
  })
  service.start()
  goal = service.saveGoal({
    title: 'Local check', objective: 'Verify synthetic evidence', selectedLocalAgentIds: [agentId],
    computerUseEnabled: true, completionPolicy: 'until_verified', successCriteria: 'Read fixture 3928',
    schedule: { kind: 'interval', everyMinutes: 180 }
  })
  const report = service.runGoalNow(goal.id)
  const deadline = Date.now() + 40_000
  while (!scheduler.getReport(report.id)?.finishedAt && !errors.length && Date.now() < deadline) await delay(100)
  if (errors.length) throw errors[0]
  const finished = scheduler.getReport(report.id)
  assert.equal(finished?.status, 'completed', finished?.error)
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].conversationId, 'bot:' + goal.id)
  assert.equal(approvals[0].toolName, 'local_read_file')
  assert.equal(cli.length, 1)
  assert.ok(JSON.stringify(cli[0]).includes('Describe how to verify a number'))
  for (const name of ['computer_observe', 'open_workspace_tab', 'run_local_agent', 'long_term_goal_record_run_result']) {
    assert.ok(chat[0].tools.some(tool => tool.function.name === name), name)
  }
  for (const name of ['ask_user', 'schedule_create', 'schedule_delete', 'list_scheduled_tasks']) {
    assert.ok(!chat[0].tools.some(tool => tool.function.name === name), name)
  }
  assert.ok(JSON.stringify(chat[2]).includes(cliResponse))
  assert.ok(JSON.stringify(chat[3]).includes(content))
  service.reconcileScheduledReports(scheduler.listAllReports())
  const stored = new LongTermGoalStore(userDataPath).getSnapshot().goals[0]
  assert.equal(stored.status, 'completed')
  assert.deepEqual(stored.lastEvidence, [evidence])
})
