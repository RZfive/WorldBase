// Opt-in integration tests. Only the CLI test needs Codex on PATH. Both model APIs are
// simulated on loopback. No account, real desktop action or paid model needed.
// For the production sandbox (which rejects loopback model traffic), add
// WORLDBASE_BOT_FIXTURE_CLI=1 on POSIX to use an offline CLI fixture. It still
// runs through the installed launcher with the real CLI permission profile.
// From apps/electron:
// WORLDBASE_BOT_NATIVE_SMOKE=1 WORLDBASE_RUST_HARNESS="$PWD/../../harness-rs/target/release/worldbase-app-server" node --experimental-transform-types --import ./tests/register-ts-hooks.mjs --test tests/native-bot-smoke.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
import { ensureBotWorkspace } from '../src/main/long-term-goals/bot-workspace-fs.ts'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'

const offlineCli = process.env.WORLDBASE_BOT_FIXTURE_CLI === '1'
const agentId = 'local_cli_codex'
const cliResponse = 'Compare the fixture with a direct local read.'
const evidence = 'Read 3928 in fixture'
const content = 'Expected fixture content 3928'
// Both commands are outside the automatic safe-command list. With strict
// approval the synthetic user must receive this exact request.
const command = process.platform === 'win32' ? 'more sample.txt' : 'awk 1 sample.txt'

function simulateProviders () {
  const finish = ['finish_task', { task_summary: 'Observed 3928', final_response: 'Finished verification', status: 'completed' }]
  const calls = []
  const chat = []
  const cli = []
  const reviews = []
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
        const candidate = body.messages.find(message => message.role === 'user')?.content
        if (typeof candidate === 'string' && candidate.includes('"userIntents"')) {
          const review = JSON.parse(candidate)
          assert.equal(review.tool, 'run_shell_command')
          assert.equal(review.arguments.command, command)
          reviews.push(review)
          chunk({ role: 'assistant', content: 'APPROVE' }, 'stop')
        } else {
          chunk({ role: 'assistant', content: 'Routine check' }, 'stop')
        }
      } else {
        const [name, args] = calls.shift() || finish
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
  return { server, chat, cli, errors, calls, finish, reviews }
}

const smokeOptions = {
  skip: process.env.WORLDBASE_BOT_NATIVE_SMOKE !== '1',
  timeout: 60_000
}

async function nativeBotFixture (t, { withCli = false, approve, services = {} }) {
  const originalEnv = process.env
  assert.ok(originalEnv.WORLDBASE_RUST_HARNESS, 'Set WORLDBASE_RUST_HARNESS to a built worldbase-app-server')
  fs.accessSync(originalEnv.WORLDBASE_RUST_HARNESS, fs.constants.X_OK)
  const temp = process.platform === 'darwin' ? '/private/tmp' : os.tmpdir()
  const root = fs.realpathSync(fs.mkdtempSync(path.join(temp, 'wb-bot-')))
  const workspace = path.join(root, 'work')
  const home = path.join(root, 'home')
  const userDataPath = path.join(root, 'data')
  const { server, chat, cli, errors, calls, finish, reviews } = simulateProviders()
  let client, scheduler, service
  t.after(() => {
    scheduler?.dispose()
    client?.dispose()
    server.closeAllConnections()
    server.close()
    process.env = originalEnv
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const folder of [home, userDataPath, workspace]) fs.mkdirSync(folder)
  process.env = {
    HOME: home, CODEX_HOME: home, USERPROFILE: home, PATH: originalEnv.PATH, TMPDIR: root,
    NO_PROXY: 'localhost,127.0.0.1', LANG: 'en_US.UTF-8',
    WORLDBASE_RUST_HARNESS: path.resolve(originalEnv.WORLDBASE_RUST_HARNESS)
  }
  if (withCli && offlineCli) {
    assert.notEqual(process.platform, 'win32', 'The offline CLI fixture needs a POSIX shell')
    const bin = path.join(root, 'bin')
    fs.mkdirSync(bin)
    const thread = JSON.stringify({ type: 'thread.started', thread_id: 'fixture-thread' })
    const response = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: cliResponse } })
    fs.writeFileSync(path.join(bin, 'codex'), [
      '#!/bin/sh',
      'set -eu',
      'if test "$1" = --version; then echo "offline CLI"; exit; fi',
      'test -r sample.txt',
      'test -n "$CODEX_HOME"',
      'test ! -e "$CODEX_HOME/smoke-prompt"',
      'cat > "$CODEX_HOME/smoke-prompt"',
      `printf '%s\\n' '${thread}' '${response}'`
    ].join('\n') + '\n', { mode: 0o700 })
    process.env.PATH = bin + path.delimiter + originalEnv.PATH
  }
  const registry = withCli ? new LocalAgentRegistry(userDataPath) : undefined
  if (registry) {
    const codex = await registry.get(agentId)
    assert.ok(codex?.available, 'Install Codex CLI on PATH')
    if (offlineCli) assert.equal(codex.executablePath, path.join(root, 'bin', 'codex'))
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const cliHome = (id, dir) => path.join(registry.cliState('bot:' + id, agentId, dir), 'codex')
  const configureCli = (id, dir) => {
    const state = cliHome(id, dir)
    if (offlineCli) return
    fs.mkdirSync(state, { mode: 0o700 })
    fs.writeFileSync(path.join(state, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "smoke"', 'check_for_update_on_startup = false',
      '[model_providers.smoke]', 'name = "Local smoke fixture"', 'base_url = "' + baseUrl + '"',
      'wire_api = "responses"', 'request_max_retries = 0', 'stream_max_retries = 0', 'supports_websockets = false'
    ].join('\n'))
  }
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
      if (request.reviewStatus === 'reviewing') {
        return new Promise(resolve => request.onStatus(status => {
          if (status.approved !== undefined || status.reviewStatus === 'manual') resolve(false)
        }))
      }
      return approve(request)
    }
  })
  const aiEngine = new RustHarnessEngine({ client, services })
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
    listApplications: async () => (await client.call('application.list', { availableOnly: true })).applications,
    buildBotCapabilities: createBotCapabilities({ registry, userDataPath, webPolicy: 'Use scoped tabs.' })
  })
  service.start()
  return { service, client, scheduler, userDataPath, configureCli, cliHome, chat, cli, reviews, errors, calls, finish, approvals }
}

const cliLabel = offlineCli ? 'the offline CLI fixture' : 'Codex'
test('native Bot uses ' + cliLabel + ' and shell in its workspace, honors approvals and stops active commands', smokeOptions, async t => {
  let goal
  const { service, scheduler, userDataPath, configureCli, cliHome, chat, cli, reviews, errors, calls, finish, approvals } = await nativeBotFixture(t, {
    withCli: true,
    approve: request => request.toolName === 'run_shell_command' && request.conversationId === 'bot:' + goal.id &&
      request.argsSummary === 'command=' + JSON.stringify(command)
  })
  calls.push(
    ['discover_local_agents', {}],
    ['run_local_agent', { agentId, task: 'Describe how to verify a number in a file.' }],
    ['run_shell_command', { command }],
    ['long_term_goal_record_run_result', {
      progressSummary: 'Confirmed 3928', gapToGoal: 'Complete', nextPlan: [], goalReached: true,
      evidence: [evidence], verificationTool: 'run_shell_command', notificationLevel: 'silent'
    }],
    finish
  )
  goal = service.saveGoal({
    title: 'Local check', objective: 'Verify synthetic evidence', selectedLocalAgentIds: [agentId],
    computerUseEnabled: true, completionPolicy: 'until_verified', successCriteria: 'Read fixture 3928',
    schedule: { kind: 'interval', everyMinutes: 180 }
  })
  const directory = ensureBotWorkspace(userDataPath, goal.id)
  configureCli(goal.id, directory)
  fs.writeFileSync(path.join(directory, 'sample.txt'), content)
  const report = service.runGoalNow(goal.id)
  const deadline = Date.now() + 40_000
  while (!scheduler.getReport(report.id)?.finishedAt && !errors.length && Date.now() < deadline) await delay(100)
  if (errors.length) throw errors[0]
  const finished = scheduler.getReport(report.id)
  assert.equal(finished?.status, 'completed', finished?.error)
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].conversationId, 'bot:' + goal.id)
  assert.equal(approvals[0].toolName, 'run_shell_command')
  if (offlineCli) {
    assert.equal(cli.length, 0)
    const prompt = fs.readFileSync(path.join(cliHome(goal.id, directory), 'smoke-prompt'), 'utf8')
    assert.match(prompt, /Describe how to verify a number/)
  } else {
    assert.equal(cli.length, 1)
    assert.ok(JSON.stringify(cli[0]).includes('Describe how to verify a number'))
  }
  for (const name of ['computer_observe', 'open_workspace_tab', 'run_local_agent', 'long_term_goal_record_run_result', 'run_shell_command', 'get_command_status']) {
    assert.ok(chat[0].tools.some(tool => tool.function.name === name), name)
  }
  for (const name of ['schedule_create', 'schedule_delete', 'list_scheduled_tasks', 'enter_plan_mode', 'exit_plan_mode']) {
    assert.ok(!chat[0].tools.some(tool => tool.function.name === name), name)
  }
  assert.ok(JSON.stringify(chat[2]).includes(cliResponse))
  assert.ok(chat[3].messages.some(message => message.role === 'tool' && message.content.includes(content)))
  service.reconcileScheduledReports(scheduler.listAllReports())
  const stored = new LongTermGoalStore(userDataPath).getSnapshot().goals[0]
  assert.equal(stored.status, 'completed')
  assert.deepEqual(stored.lastEvidence, [evidence])

  // A direct message to another saved Bot uses its own workspace and
  // approval mode, with no delegated Agents configured.
  const direct = service.saveGoal({
    title: 'Check on demand', objective: 'Verify a file', authMode: 'auto',
    schedule: { kind: 'interval', everyMinutes: 180 }
  })
  const directContent = 'Different Bot fixture 3928'
  const directRoot = ensureBotWorkspace(userDataPath, direct.id)
  fs.writeFileSync(path.join(directRoot, 'sample.txt'), directContent)
  calls.push(['run_shell_command', { command }], finish)
  const reply = await service.appendGoalMessage(direct.id, 'Run the command to inspect sample.txt now.')
  if (errors.length) throw errors[0]
  assert.ok(reply.assistantTurn.toolRuns.some(run => run.name === 'run_shell_command' && run.status === 'completed'))
  assert.ok(!chat.at(-1).tools.some(tool => tool.function.name === 'run_local_agent'))
  assert.ok(chat.at(-1).messages.some(message => message.role === 'tool' && message.content.includes(directContent)))
  assert.equal(approvals.length, 1)

  const marker = path.join(directRoot, 'child.pid')
  const longCommand = `node -e "require('fs').writeFileSync('child.pid',String(process.pid));setTimeout(()=>{},30000)" && echo done`
  calls.push(['run_shell_command', { command: longCommand }])
  const controller = new AbortController()
  const before = chat.length
  const stopped = assert.rejects(
    service.appendGoalMessage(direct.id, 'Start the long command now', undefined, undefined, controller.signal),
    /stop this message/
  )
  const startedBy = Date.now() + 8_000
  while (!fs.statSync(marker, { throwIfNoEntry: false })?.size && !errors.length && Date.now() < startedBy) await delay(25)
  controller.abort(new Error('stop this message'))
  await stopped
  if (errors.length) throw errors[0]
  const childPid = Number(fs.readFileSync(marker))
  assert.ok(childPid > 1)
  const exitBy = Date.now() + 5_000
  while (Date.now() < exitBy) {
    try { process.kill(childPid, 0) } catch { break }
    await delay(25)
  }
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
  assert.equal(chat.length, before + 1)

  // A fresh turn must work after the interruption. Review receives only
  // the new user instruction, without the previous execution or the plan.
  service.saveGoal({ ...direct, authMode: 'review' })
  const intent = 'Use the local command to read sample.txt and report the result.'
  calls.push(['run_shell_command', { command }], finish)
  await service.appendGoalMessage(direct.id, intent)
  if (errors.length) throw errors[0]
  assert.equal(reviews.length, 1)
  assert.deepEqual(reviews[0].userIntents, [intent])
  assert.equal(reviews[0].arguments.workspace_root, directRoot)
  assert.ok(chat.at(-1).messages.some(message => message.role === 'tool' && message.content.includes(directContent)))

  service.saveGoal({ ...direct, authMode: 'auto' })
  const beforeFailures = chat.length
  // This is the shared no-progress limit. Identical commands would hit
  // the replay guard earlier, so vary the failing command on each turn.
  for (let i = 0; i < 13; i++) calls.push(['run_shell_command', { command: 'node -e "process.exit(' + (37 + i) + ')"' }])
  await assert.rejects(service.appendGoalMessage(direct.id, 'Check the failing CLI.'), /停止重复调用.*run_shell_command/)
  if (errors.length) throw errors[0]
  assert.equal(chat.length - beforeFailures, 12)
})

test('native Bot keeps a background browser receipt across tool calls', smokeOptions, async t => {
  const url = 'https://fixture.test/board'
  const tabId = 'board-tab'
  const observed = []
  const pageTarget = { tabId, webContentsId: 212, origin: 'https://fixture.test', documentVersion: 4 }
  const { service, calls, finish, errors, chat } = await nativeBotFixture(t, {
    approve: () => true,
    services: {
      openBrowserTab: async (target, owner) => {
        observed.push(['open', target, owner])
        return { tabId, ready: true, visible: false }
      },
      runPageAutomation: async (request, tab, owner) => {
        observed.push([request.type, tab, owner, request])
        if (request.type === 'action') return { ok: true, type: request.action.type, pageTarget }
        return { url, pageTarget, title: 'Board', textPreview: 'Board ready', fullTextAvailable: true,
          interactiveElements: [], formFields: [], capturedAt: Date.now() }
      }
    }
  })
  const goal = service.saveGoal({
    title: 'Board', objective: 'Move a sample card.', browserUseEnabled: true, authMode: 'auto',
    schedule: { kind: 'interval', everyMinutes: 180 }
  })
  calls.push(
    ['open_workspace_tab', { kind: 'browser', url }],
    ['read_current_page', { tab_id: tabId }],
    ['interact_current_page', { action: 'scroll', frame: '#board', selector: '.cards', top: 480, include_snapshot: false }],
    ['interact_current_page', { action: 'drag', x: 20, y: 40, to_x: 70, to_y: 120, include_snapshot: false }],
    finish
  )
  await service.appendGoalMessage(goal.id, goal.objective)
  if (errors.length) throw errors[0]
  const owner = 'bot:' + goal.id
  assert.deepEqual(observed.map(args => args.slice(0, 3)), [
    ['open', url, owner], ['snapshot', tabId, owner], ['action', tabId, owner], ['action', tabId, owner]
  ])
  const request = observed[2][3]
  assert.equal(request.expectedWebContentsId, 212)
  assert.equal(request.expectedOrigin, pageTarget.origin)
  assert.equal(request.expectedDocumentVersion, 4)
  assert.deepEqual(request.action, { type: 'scroll', frame: '#board', selector: '.cards', top: 480 })
  assert.equal(observed[3][3].expectedDocumentVersion, 4)
  assert.deepEqual(observed[3][3].action, { type: 'drag', x: 20, y: 40, toX: 70, toY: 120 })
  const replies = chat.at(-1).messages.filter(message => message.role === 'tool')
  assert.match(JSON.stringify(replies), /Board ready/)
  assert.equal(JSON.parse(replies.find(reply => reply.content.includes('Board ready')).content).tab_id, tabId)
  assert.doesNotMatch(JSON.stringify(replies), /webContentsId|documentVersion/)
})

test('native Bot requests the exact repository once and subsequently reads Git without a write grant', {
  ...smokeOptions, skip: smokeOptions.skip || process.platform === 'win32'
}, async t => {
  const { service, scheduler, userDataPath, calls, chat, errors, approvals, finish } = await nativeBotFixture(t, {
    approve: () => false
  })
  const cwd = path.join(path.dirname(userDataPath), 'daily repo-token')
  fs.mkdirSync(cwd)
  const git = (...args) => execFileSync('/usr/bin/git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=bot@example.invalid', ...args
  ], { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q', '--template=')
  git('commit', '--allow-empty', '-qm', 'Synthetic evidence 3928')
  const goal = service.saveGoal({
    title: 'Daily Git report', objective: 'List recent commits from "' + cwd + '"',
    authMode: 'strict', schedule: { kind: 'interval', everyMinutes: 180 }
  })
  const read = ['run_shell_command', { cwd, command: 'git log --since="yesterday 18:00" --author=Fixture --oneline --stat' }]
  calls.push(read, finish)
  const missing = await service.appendGoalMessage(goal.id, goal.objective)
  if (errors.length) throw errors[0]
  assert.deepEqual(approvals, [])
  assert.equal(missing.capabilityRequests.length, 1, JSON.stringify(missing.assistantTurn.toolRuns))
  const [request] = missing.capabilityRequests
  assert.deepEqual(request.payload, { path: cwd, mode: 'read' })
  assert.equal(request.status, 'pending')
  assert.deepEqual(service.getGoal(goal.id).extraWorkspaceFolders, [])
  service.resolveCapabilityRequest(goal.id, request.id, 'approve')
  calls.push(read, finish)
  const report = service.runGoalNow(goal.id)
  const deadline = Date.now() + 20_000
  while (!scheduler.getReport(report.id)?.finishedAt && !errors.length && Date.now() < deadline) await delay(50)
  if (errors.length) throw errors[0]
  const finished = scheduler.getReport(report.id)
  assert.equal(finished?.status, 'completed', JSON.stringify(finished?.progress))
  assert.ok(chat.at(-1).messages.some(message => message.role === 'tool' && message.content.includes('Synthetic evidence 3928')))
  assert.deepEqual(approvals, [])
  service.reconcileScheduledReports(scheduler.listAllReports())
  calls.push(['run_shell_command', { cwd, command: 'touch unexpected' }], finish)
  const blocked = await service.appendGoalMessage(goal.id, 'Check the read-only restriction.')
  if (errors.length) throw errors[0]
  assert.ok(blocked.assistantTurn.toolRuns.some(run => run.name === 'run_shell_command' && run.status === 'failed'))
  assert.equal(fs.existsSync(path.join(cwd, 'unexpected')), false)
  assert.deepEqual(approvals, [])
  assert.deepEqual(blocked.capabilityRequests, [])
})

test('native Bot discovers light apps and built-in applications in direct messages and scheduled runs', smokeOptions, async t => {
  const { client, service, scheduler, calls, chat, errors, approvals, finish } = await nativeBotFixture(t, {
    approve: request => request.conversationId === 'bot:' + goal.id && request.toolName === write
  })
  const { app } = await client.call('lightapp.save', {
    name: 'Inventory', permissions: ['db'], actions: [
      {
        name: 'receive', description: 'Receive stock', mutates: true,
        inputSchema: { type: 'object', properties: { quantity: { type: 'integer' } }, required: ['quantity'] },
        code: 'state.quantity = (state.quantity || 0) + input.quantity; return state.quantity'
      },
      { name: 'stock', description: 'Check current inventory', code: 'return { quantity: state.quantity }' }
    ]
  })
  const appId = 'worldbase.lightapp.' + app.id
  const write = 'app__wb_' + app.id + '__receive'
  const read = 'app__wb_' + app.id + '__stock'
  const list = 'app__worldbase_documents__doc_list'
  const search = (appId, query) => ['search_tools', { source: 'app', appId, query }]
  const documents = [search('worldbase.documents', 'doc.list'), [list, {}]]

  // A draft can identify actions but cannot activate a write through discovery.
  calls.push(['long_term_goal_get_context', { application_query: 'Inventory' }],
    ['long_term_goal_get_context', { application_query: '查看文档列表' }], search(appId, 'receive'), finish)
  const draft = await service.createGoalViaConversation('Which Inventory operations could a new Bot use?')
  if (errors.length) throw errors[0]
  const context = chat.at(-1).messages.find(message => message.role === 'tool' && message.content.includes('long_term_goal_applications'))
  assert.ok(context)
  const { actions } = JSON.parse(context.content)
  assert.ok(actions.some(action => action.appId === appId && action.capabilityId === 'stock'))
  assert.ok(chat.at(-1).messages.some(message => message.role === 'tool' &&
    message.content.includes('long_term_goal_applications') && message.content.includes('doc.list')))
  assert.ok(!chat.some(request => request.tools.some(tool => tool.function.name === write)))
  assert.deepEqual(approvals, [])
  service.cancelGoalCreation(draft.goal.id)

  const goal = service.saveGoal({
    title: 'Inventory check', objective: 'Verify inventory and list imported documents.',
    applicationActions: [{ appId, capabilityId: 'stock' }, { appId: 'worldbase.documents', capabilityId: 'doc.list' }],
    metricTarget: { name: 'quantity', target: 3928, direction: 'at_least' }, completionPolicy: 'until_verified',
    authMode: 'strict', browserUseEnabled: false, schedule: { kind: 'interval', everyMinutes: 180 }
  })
  calls.push(search(appId, 'receive'), [write, { quantity: 3928 }], ...documents, finish)
  const reply = await service.appendGoalMessage(goal.id, 'Receive 3928 units in Inventory and list documents now.')
  if (errors.length) throw errors[0]
  assert.deepEqual(approvals.map(item => item.toolName), [write])
  assert.deepEqual((await client.call('lightapp.state', { id: app.id, version: app.version })).state, { quantity: 3928 })
  for (const name of [write, list]) {
    assert.ok(reply.assistantTurn.toolRuns.some(run => run.name === name && run.status === 'completed'), name)
  }

  // The picker hides revoked operations. The native search tool may still
  // describe them, so also attempt the exact action and verify enforcement.
  await client.call('application.grants.save', { appId, capabilityPattern: 'receive', mode: 'deny' })
  const catalog = await client.call('application.list', { availableOnly: true, source: appId })
  assert.deepEqual(catalog.applications[0].capabilities.map(cap => cap.capabilityId), ['stock'])
  calls.push(search(appId, 'receive'), [write, { quantity: 1 }])
  await assert.rejects(service.appendGoalMessage(goal.id, 'Receive one more unit in Inventory.'), /未获授权|权限被拒绝/)
  if (errors.length) throw errors[0]
  assert.deepEqual(approvals.map(item => item.toolName), [write])
  assert.deepEqual((await client.call('lightapp.state', { id: app.id, version: app.version })).state, { quantity: 3928 })

  // A fresh scheduled run can still read the stored value without a renderer.
  const beforeRun = chat.length
  const metricReading = { value: 3928, evidence: 'Inventory shows 3928 units' }
  calls.push(search(appId, 'stock'), [read, {}], ...documents,
    ['long_term_goal_record_run_result', {
      progressSummary: 'Checked inventory and documents', nextPlan: [], goalReached: true,
      metricReading, evidence: [metricReading.evidence], verificationTool: read, notificationLevel: 'silent'
    }], finish)
  const report = service.runGoalNow(goal.id)
  const deadline = Date.now() + 20_000
  while (!scheduler.getReport(report.id)?.finishedAt && !errors.length && Date.now() < deadline) await delay(50)
  if (errors.length) throw errors[0]
  const finished = scheduler.getReport(report.id)
  assert.equal(finished?.status, 'completed', finished?.error)
  assert.ok(chat[beforeRun].messages.some(message => message.role === 'system' && message.content.includes(appId)))
  for (const name of [read, list]) {
    assert.ok(finished.progress.some(step => step.kind === 'tool_end' && step.toolName === name && !step.toolFailed), name)
  }
  const results = chat.at(-1).messages.filter(message => message.role === 'tool').map(message => message.content)
  assert.ok(results.some(result => /"quantity"\s*:\s*3928/.test(result)))
  assert.ok(results.some(result => /"documents"\s*:\s*\[\]/.test(result)))
  assert.deepEqual(approvals.map(item => item.toolName), [write])
  assert.equal(calls.length, 0)
  service.reconcileScheduledReports(scheduler.listAllReports())
  assert.equal(service.getGoal(goal.id).status, 'completed')
  assert.deepEqual(service.getSnapshot(goal.id).runs[0].metricReading, { ...metricReading, verificationTool: read })
})
