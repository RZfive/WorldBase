// Launched by team-cli-smoke.mjs inside a loopback-only macOS sandbox.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'
import { TeamLocalHost } from '../src/main/teams/local.ts'
import { LocalAgentRegistry } from '../src/main/local-agents/registry.ts'
import { currentAssignments, attemptsAt } from '../src/shared/team.ts'
import { info, fixture } from './team-fixture.mjs'

test('installed mixed CLI team dispatches through Rust, resumes large jobs and rechecks one result', {
  skip: process.env.WORLDBASE_TEST_MIXED_CLI !== '1', timeout: 90000
}, async t => {
  const base = process.env.ANTHROPIC_BASE_URL
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(process.env.HOME, process.env.TMPDIR)
  assert.equal(process.env.ANTHROPIC_API_KEY, 'local-test')
  const job = await fixture(t)
  const registry = new LocalAgentRegistry(job.data)
  const profiles = await registry.discover()
  const installed = new Map(profiles.map(p => [p.executablePath, p.kind]))
  assert.equal(installed.size, 3)
  assert.ok(profiles.every(p => p.available && p.version && !p.executablePath.startsWith(job.dir)))
  console.log('Installed local team', profiles.map(p => p.kind + ' ' + p.version).join(', '))

  // Keep the actual executable, arguments, stdin, permissions and working
  // directory. Only redirect transports that ignore OPENAI_BASE_URL.
  const launches = []
  const launch = childProcess.spawn
  const spy = t.mock.method(childProcess, 'spawn', (file, args, options) => {
    const kind = installed.get(file)
    if (kind && !args.includes('--version')) {
      launches.push({ kind, cwd: options.cwd })
      if (kind === 'codex') {
        args = [...args]
        args.splice(args.indexOf('--strict-config') + 1, 0, '-c', 'model_provider="fixture"',
          '-c', 'model_providers.fixture={name="Local Fixture",base_url="' + base +
          '/v1",env_key="OPENAI_API_KEY",wire_api="responses",supports_websockets=false}')
      } else if (kind === 'opencode') {
        const config = JSON.parse(options.env.OPENCODE_CONFIG_CONTENT)
        config.provider = { fixture: { npm: '@ai-sdk/openai-compatible', name: 'fixture',
          options: { baseURL: base + '/v1', apiKey: 'local-test' },
          models: { test: { name: 'test', limit: { context: 200000, output: 1024 } } } } }
        config.enabled_providers = ['fixture']
        config.model = 'fixture/test'
        options.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
        options.env.OPENCODE_DISABLE_MODELS_FETCH = 'true'
      }
    }
    return launch(file, args, options)
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })
  const kinds = ['codex', 'claude', 'opencode']
  const turn = { mode: 'team', maxParallel: 3, proposals: false,
    executors: kinds.map((kind, i) => ({ kind, model: ['gpt-5.4', 'claude-sonnet-4-6', 'fixture/test'][i] })) }
  const approvals = []
  const localTeam = new TeamLocalHost(job.session, turn, registry, job.files,
    async request => { approvals.push(request); return true }, key => key, job.processes, { authMode: 'strict' })
  const material = 'WB_FIRST_REVIEW_LINE\n' + 'synthetic line\n'.repeat(7400) + 'WB_LAST_REVIEW_LINE'
  await fs.writeFile(path.join(job.workspace, 'changes.diff'), material)
  const tasks = kinds.map(executor => ({
    description: 'wb-assignment-' + executor, executor, prompt: 'Review changes.diff and report the observed changes.',
    scope: 'check the supplied example', acceptance: 'mention evidence', materials: ['changes.diff']
  }))
  const receipts = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages } = JSON.parse(body)
    const result = messages.filter(m => m.role === 'tool').at(-1)
    if (result) receipts.push(JSON.parse(result.content))
    const submissions = receipts.at(-1)?.results ?? []
    let name = 'spawn_subagents'
    let args
    if (!receipts.length) args = { tasks }
    else if (receipts.length <= 2 && submissions.length) {
      args = { reviews: submissions.map((task, i) => ({
        task_id: task.task_id, decision: task.status !== 'completed' ? 'unverified'
          : receipts.length === 1 && i === 1 ? 'retry' : 'accept',
        evidence: receipts.length === 1 && i === 1 ? 'WB_PEER_CHECK compare the OpenCode finding ' + submissions[2].result : 'Checked fixture response'
      })) }
    } else {
      name = 'finish_task'
      args = { status: receipts.some(r => r.results?.some(t => t.status !== 'completed')) ? 'partial' : 'completed', final_response: 'Done.' }
    }
    const delta = { tool_calls: [{ index: 0, id: 'mixed-' + receipts.length, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 40, completion_tokens: 8 } }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  const client = new RustHarnessClient({
    workspace: job.dir, dataDir: path.join(job.dir, 'harness'), onEvent () {},
    onPermissionRequest: () => false, onHostRequest: () => ({ error: 'Unexpected callback' })
  })
  try {
    await client.call('settings.set', { key: 'provider', value: { kind: 'openai', model: 'fixture',
      apiKey: 'local-only', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions' } })
    const engine = new RustHarnessEngine({ client, services: {
      projectFS: { listProjects: async () => [] }, runtimeManager: { getStatus: () => ({ status: 'stopped' }) },
      builderService: {}, apiClient: {}, dataAccess: {}, asyncTaskManager: {}
    } })
    const content = 'Use Codex, Claude Code and OpenCode to check the sample.'
    const stream = engine.chatStream([{ role: 'user', content }], undefined, {
      teamSession: job.session, localTeam, subagents: { mode: 'team', maxParallel: 3 },
      authMode: 'strict', approvalIntent: content, sessionId: info.sessionId, conversationId: info.conversationId,
      hostConversationId: info.conversationId, workspaceRoot: job.workspace
    })
    for await (const event of stream) if (event.type === 'error') assert.fail(event.error)
    job.session.finish('completed', 'Tested.')
    const page = job.journal.read(info.conversationId, job.session.root, info.senderId)
    assert.equal(approvals.length, 1)
    assert.deepEqual(receipts[0]?.results?.map(t => t.result), ['Looked.', 'Looked.', 'Looked.'], JSON.stringify(receipts))
    assert.equal(receipts[1].results[0]?.result, 'Looked.')
    const roster = currentAssignments(attemptsAt(page.records))
    assert.equal(page.run.status, 'completed')
    assert.equal(roster.length, 3)
    assert.equal(page.retainedTasks.length, 3)
    assert.deepEqual(await job.invoked(), [])
    for (const kind of kinds) {
      const calls = launches.filter(item => item.kind === kind)
      assert.equal(calls.length, kind === 'claude' ? 3 : 2)
      assert.equal(new Set(calls.map(c => c.cwd)).size, 1)
      const member = roster.find(worker => worker.assignment.executor === kind)
      assert.equal(member.assignment.review.decision, 'accept')
      assert.equal(member.assignment.attempt, kind === 'claude' ? 2 : 1)
    }
    assert.equal(new Set(launches.map(c => c.cwd)).size, 3)
  } finally {
    client.dispose()
    server.closeAllConnections()
    server.close()
    await job.processes.shutdown()
  }
})
