import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'
import { readMaterials, ReviewOutputs } from '../src/main/teams/files.ts'
import { fixture, info, makeTask, root, taskId } from './team-fixture.mjs'

const ref = i => 'wb-output:' + i.toString(16).padStart(32, '0')
const output = (i, stdout, fields = {}) => JSON.stringify({
  reviewMaterial: ref(i), exitCode: 0, status: 'completed', outputTruncated: false,
  workspace_root: process.cwd(), stdout, ...fields
})

test('review output is immutable, bounded, confined to the current root and scanned before slicing', async () => {
  const store = new ReviewOutputs()
  const capture = (i, text, fields) => store.capture(root, process.cwd(), output(i, text, fields))
  const read = (name, mode = 'review') => readMaterials('fixture', [name], mode, undefined, undefined, store.forRoot(root))
  const bad = [
    { exitCode: 1 }, { timedOut: true }, { outputTruncated: true }, { stdoutFile: 'other' },
    { stdoutTail: 'tail' }, { outputFileTruncated: true }, { workspace_root: path.dirname(process.cwd()) },
    { status: 'running' }, { stdout: 'invalid\uFFFD' },
    { error: 'failed' }, { background: true }, { stdout: '  ' }, { stdout: '\0' },
    { stdout: 'a'.repeat(1024 * 1024 + 1) }, { reviewMaterial: ref(22) + '#L1-L1' }
  ]
  for (const fields of bad) capture(22, 'blocked', fields)
  store.capture(root, process.cwd(), 'invalid')
  await assert.rejects(read(ref(22)), /unavailable/)
  capture(1, 'first\nsecond\nthird\n')
  capture(1, 'replacement')
  assert.equal(store.forRoot('other'), undefined)
  store.capture('other', process.cwd(), output(23, 'ignored'))
  await assert.rejects(read(ref(23)), /unavailable/)
  assert.equal((await read(ref(1) + '#L2-L2'))[0].content, 'second\n')
  await assert.rejects(read(ref(1), 'draft'), /read-only/)
  await assert.rejects(read(ref(1), 'single'), /read-only/)
  await assert.rejects(read(ref(1) + '#L3-L4'), /Range exceeds/)
  capture(2, 'safe\npassword=synthetic-example\n')
  await assert.rejects(read(ref(2) + '#L1-L1'), /Sensitive material at source line 2/)
  assert.equal(store.forRoot(root).get(ref(2)).content, '')
  for (let i = 3; i <= 129; i++) capture(i, 'entry')
  assert.equal(store.forRoot(root).size, 128)
  await assert.rejects(read(ref(1)), /unavailable/)
  for (let i = 130; i < 133; i++) capture(i, 'x'.repeat(1024 * 1024))
  assert.equal(store.forRoot(root).size, 2)
  await assert.rejects(read(ref(132)), /512 KiB/)
  const bound = store.forRoot(root)
  store.clear()
  assert.equal(bound.size, 0)
  await assert.rejects(read(ref(132)), /unavailable/)
})

test('only successful native root results can become read-only materials for this turn', async t => {
  const { host, approvals, prepare, run, invoked, session, workspace, data } = await fixture(t)
  const client = new RustHarnessClient({ workspace, dataDir: data, onEvent () {} })
  t.after(() => client.dispose())
  client.streamToSession.set(root, info.sessionId)
  client.sessionToStream.set(info.sessionId, root)
  client.sessionHostContexts.set(info.sessionId, { localTeam: host, terminal: new AbortController() })
  const emit = (i, fields = {}) => client.handleEvent({
    kind: 'tool_result', streamId: root, name: 'run_shell_command', isError: false,
    content: output(i, 'ignored\n+selected\n-omitted\n', { workspace_root: workspace }), ...fields
  })
  emit(1, { streamId: taskId(3) })
  emit(2, { isError: true })
  emit(3, { name: 'some_other_tool' })
  emit(4)
  for (let i = 1; i < 4; i++) {
    const response = await prepare(makeTask(i, root, 'claude', [ref(i)]))
    assert.equal(response.approved, false)
    assert.match(response.error, /unavailable/)
  }
  assert.equal((await prepare(makeTask(5, root, 'claude', [ref(4)]), true)).approved, false)
  assert.equal(approvals.length, 0)
  const task = makeTask(6, root, 'claude', [ref(4) + '#L2-L2', 'note.md'])
  assert.ok((await prepare(task)).approved)
  assert.equal(approvals.length, 1)
  assert.ok(approvals[0].detail.includes(ref(4)))
  assert.doesNotMatch(approvals[0].detail, /selected|omitted/)
  assert.equal((await run(task)).text, 'Checked.')
  const [launch] = await invoked()
  assert.match(launch.input, /\+selected/)
  assert.match(launch.input, /Original content/)
  assert.doesNotMatch(launch.input, /-omitted/)
  assert.deepEqual(await fs.readdir(workspace), ['note.md'])
  const other = await fixture(t)
  assert.equal((await other.prepare(makeTask(7, root, 'claude', [ref(4)]))).approved, false)
  session.close()
  emit(8)
  assert.equal(host.outputs.forRoot(root), undefined)
})

for (const command of ['cat note.md', 'git diff -- note.md']) test(command + ' → Rust stdout reaches two isolated workers without new project files', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 30000
}, async t => {
  const job = await fixture(t, () => true, { authMode: 'auto' })
  const git = (...args) => execFileSync('git', args, {
    cwd: job.workspace, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: job.dir, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' }
  })
  const diff = command.startsWith('git ')
  if (diff) {
    git('init', '-q', '--template=')
    await fs.writeFile(path.join(job.workspace, 'note.md'), 'before-one\nbefore-two\nexcluded-line\n')
    git('add', '--', 'note.md')
  }
  const original = 'review-one\nreview-two\nexcluded-line\n'
  await fs.writeFile(path.join(job.workspace, 'note.md'), original)
  await fs.writeFile(path.join(job.workspace, 'existing.diff'), 'keep\n')
  await fs.writeFile(path.join(job.workspace, 'existing.txt'), 'keep this too\n')
  const names = (await fs.readdir(job.workspace)).sort()
  const status = () => diff && git('status', '--porcelain=v1', '-uall')
  const before = status()
  const client = new RustHarnessClient({
    workspace: job.dir, dataDir: path.join(job.dir, 'harness'), onEvent () {},
    onPermissionRequest: () => false, onHostRequest: () => ({ error: 'Unexpected general callback' })
  })
  let step = 0
  let id, tasks, stdout
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { messages, tools } = JSON.parse(raw)
    const result = messages.filter(m => m.role === 'tool').at(-1)
    const call = (name, args) => ({
      tool_calls: [{ index: 0, type: 'function', id: 'call-' + step, function: { name, arguments: JSON.stringify(args) } }]
    })
    let delta
    if (!tools?.length) delta = { content: '{"facts":[],"deadEnd":null}' }
    else if (++step === 1) delta = call('run_shell_command', { command })
    else if (step === 2 && result) {
      const response = JSON.parse(result.content)
      id = response.reviewMaterial
      stdout = response.stdout
      delta = call('spawn_subagents', { tasks: ['one', 'two'].map(part => {
        const line = String(stdout).split('\n').indexOf((diff ? '+' : '') + 'review-' + part) + 1
        return {
          executor: 'claude', description: 'Review part ' + part, prompt: 'Review the supplied text.',
          materials: [id + '#L' + line + '-L' + line], scope: 'Section ' + part, acceptance: 'Return one check'
        }
      }) })
    } else if (step === 3 && result) {
      tasks = JSON.parse(result.content).results
      delta = call('spawn_subagents', { reviews: (tasks ?? []).map(task => ({
        task_id: task.task_id, decision: task.status === 'completed' ? 'accept' : 'unverified',
        evidence: 'Verified the isolated response.'
      })) })
    } else delta = call('finish_task', { status: 'completed', final_response: 'Done.' })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 24, completion_tokens: 10 }
    }) + '\n\ndata: [DONE]\n\n')
  })
  try {
    await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
    await client.call('settings.set', { key: 'provider', value: {
      kind: 'openai', model: 'fixture', apiKey: 'local-only',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
    } })
    const engine = new RustHarnessEngine({ client, services: {
      projectFS: { listProjects: async () => [] }, runtimeManager: { getStatus: () => ({ status: 'stopped' }) },
      builderService: {}, apiClient: {}, dataAccess: {}, asyncTaskManager: {}
    } })
    const text = 'Run ' + command + ' and ask two Claude Code workers for separate reviews.'
    const stream = engine.chatStream([{ role: 'user', content: text }], undefined, {
      subagents: info.options, teamSession: job.session, localTeam: job.host, authMode: 'auto',
      approvalIntent: text, sessionId: info.sessionId, conversationId: info.conversationId,
      hostConversationId: info.conversationId, workspaceRoot: job.workspace
    })
    for await (const event of stream) if (event.type === 'error') assert.fail(event.message)
    assert.match(id, /^wb-output:[0-9a-f]{32}$/)
    assert.equal(stdout, diff ? git('diff', '--', 'note.md') : original)
    assert.deepEqual(tasks?.map(task => task.status), ['completed', 'completed'])
    const workers = await job.invoked()
    assert.equal(workers.length, 2)
    assert.equal(new Set(workers.map(entry => entry.cwd)).size, 2)
    assert.ok(workers.every(entry => !entry.cwd.startsWith(job.workspace) && !entry.input.includes('excluded-line')))
    const prefix = diff ? '+' : ''
    assert.deepEqual(workers.map(entry => entry.input.match(/\+?review-(one|two)/g)).sort(),
      [[prefix + 'review-one'], [prefix + 'review-two']])
    assert.equal(status(), before)
    assert.deepEqual((await fs.readdir(job.workspace)).sort(), names)
    assert.equal(await fs.readFile(path.join(job.workspace, 'existing.diff'), 'utf8'), 'keep\n')
    assert.equal(await fs.readFile(path.join(job.workspace, 'existing.txt'), 'utf8'), 'keep this too\n')
    assert.equal(await fs.readFile(path.join(job.workspace, 'note.md'), 'utf8'), original)
  } finally {
    client.dispose()
    server.closeAllConnections()
    server.close()
  }
})
