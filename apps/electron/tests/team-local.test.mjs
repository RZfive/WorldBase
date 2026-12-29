import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'
import { fixture, info, makeTask, payload, reviewed, root, taskId } from './team-fixture.mjs'
import { TeamFiles, material, narrowsSelection, numberedReview, proposedEdits, readMaterials, reviewParts } from '../src/main/teams/files.ts'
import { BotTeamHost } from '../src/main/teams/bot.ts'
import { TeamJournal } from '../src/main/teams/journal.ts'
import { TeamLocalHost } from '../src/main/teams/local.ts'
import { TeamFollowups } from '../src/main/teams/followups.ts'
import { attemptsAt } from '../src/shared/team.ts'
import { invalidLeafEvent, leafCommand, leafEnvironment } from '../src/main/teams/leaf-command.ts'

const read = journal => journal.read(info.conversationId, root, info.senderId)
const request = task => ({ conversationId: info.conversationId, rootId: root, taskId: task.taskId })
const approve = async () => true
const worker = (i = 1, kind = 'codex', parent = root) => makeTask(i, parent, kind, ['note.md'])
const done = task => ({ ...task, status: 'completed', result: 'Checked.' })
const check = (send, task, decision = 'accept') => { send(done(task)); send(reviewed(done(task), decision)) }

async function until (predicate) {
  for (let i = 0; i < 240; i++) {
    if (await predicate()) return
    await delay(15)
  }
  assert.fail('Test worker did not start')
}

for (const kind of ['codex', 'claude', 'opencode']) {
  test(kind + ' is pinned to a private text turn and may be contacted after a restart, with a new confirmation', async t => {
    const { workspace, registry, journal, data, send, session, approvals, prepare, run, invoked } = await fixture(t)
    const task = worker(1, kind)
    const query = { ...request(task), question: 'What did you check?' }
    assert.equal((await prepare(task)).approved, true)
    assert.match(approvals[0].detail, new RegExp('mock-' + kind))
    assert.match(approvals[0].detail, /note\.md/)
    assert.match(approvals[0].detail, /Check the text/)
    assert.doesNotMatch(approvals[0].detail, /Original content/)
    assert.match(approvals[0].phoneReview, /Check the text/)
    assert.match(approvals[0].phoneReview, /note\.md/)
    assert.doesNotMatch(approvals[0].phoneReview, /Original content/)
    assert.ok(!approvals[0].phoneReview.includes(workspace))
    // Approval pins the exact bytes reviewed before the prompt appeared.
    await fs.writeFile(path.join(workspace, 'note.md'), 'new unapproved data')
    assert.equal((await run(task)).text, 'Checked.')
    const [call] = await invoked()
    assert.ok(!call.cwd.startsWith(workspace))
    assert.deepEqual(call.files, [])
    assert.equal(call.kind, kind)
    assert.ok(call.args.includes('--model=mock-' + kind))
    assert.doesNotMatch(JSON.stringify(call.args), /Original|Check the text|new unapproved/)
    assert.match(call.input, /Original content/)
    assert.doesNotMatch(call.input, /new unapproved/)
    assert.ok(!call.env.includes('NODE_OPTIONS'))
    if (kind === 'codex') {
      assert.ok(call.args.includes('--ignore-user-config'))
      assert.ok(call.args.includes('shell_tool') && call.args.includes('view_image'))
      assert.ok(call.args.includes('permissions.wb_leaf.network.enabled=false'))
    } else if (kind === 'claude') {
      assert.ok(call.args.includes('--safe-mode') && call.args.includes('--strict-mcp-config'))
      for (const [flag, value] of Object.entries({
        '--input-format': 'text', '--output-format': 'stream-json',
        '--permission-prompts': 'none', '--permission-mode': 'dontAsk'
      })) {
        assert.ok(call.args.includes(flag))
        assert.equal(call.args[call.args.indexOf(flag) + 1], value)
      }
      for (const flag of ['-p', '--verbose', '--include-partial-messages', '--disable-slash-commands']) assert.ok(call.args.includes(flag))
      assert.equal(call.args[call.args.indexOf('--tools') + 1], '')
    } else {
      assert.ok(call.args.includes('--pure') && call.env.includes('OPENCODE_PERMISSION'))
      assert.deepEqual(JSON.parse(leafEnvironment(kind, call.cwd).OPENCODE_PERMISSION), { '*': 'deny' })
    }
    check(send, task)
    assert.equal(journal.binding(query.conversationId, root, task.taskId), undefined)
    session.finish('completed', 'Reviewed')
    const store = new TeamJournal(data)
    t.after(() => store.close())
    const files = new TeamFiles(data, store)
    const followups = new TeamFollowups(store, files)
    const page = read(store)
    assert.equal(page.run.status, 'completed')
    assert.deepEqual(page.retainedTasks, [{ taskId: task.taskId, model: 'mock-' + kind, busy: false }])
    assert.doesNotMatch(JSON.stringify(page), /Original content|binding-|new unapproved/)
    const fail = () => { throw new Error('Should never ask') }
    assert.equal(await followups.ask({ ...query, question: 'api_key=12345' }, registry, fail), 'invalid')
    assert.equal(await followups.ask({ ...query, conversationId: 'someone else' }, registry, fail), 'unavailable')
    assert.equal(await followups.ask({ ...query, taskId: taskId(9) }, registry, fail), 'unavailable')
    assert.equal(await followups.ask(query, registry, async () => false), 'declined')
    assert.equal((await invoked()).length, 1)
    let consent
    assert.equal(await followups.ask(query, registry, async (...values) => { consent = values; return true }), 'answered')
    assert.deepEqual(consent, [kind, 'mock-' + kind, query.question])
    const [original, second] = await invoked()
    assert.equal(second.cwd, original.cwd)
    assert.ok(second.args.includes('binding-' + kind + '-' + path.basename(original.cwd)))
    assert.ok(second.args.includes('--model=mock-' + kind))
    assert.match(second.input, /What did you check/)
    assert.doesNotMatch(second.input, /Original|unapproved|note\.md/)
    const tail = read(store)
    assert.deepEqual(tail.records.slice(-2).map(e => [e.action, e.detail]), [['followup', query.question], ['answered', 'Checked.']])
    assert.equal(tail.run.report, 'Reviewed')
    assert.equal(tail.run.status, 'completed')
    registry.forgetSession('team:' + root, 'local_cli_' + kind, original.cwd)
    assert.equal(await followups.ask(query, registry, fail), 'unavailable')
    assert.equal(read(store).retainedTasks.length, 0)
    assert.equal((await invoked()).length, 2)
    assert.ok(store.release(info.conversationId, root))
    await files.release(root)
    await assert.rejects(fs.stat(original.cwd))
    assert.equal(read(store).records.at(-1).action, 'answered')
  })
}

test('untrusted package cannot change owner, prompt, executor, operation or role, even while approval is pending', async t => {
  const { host, approvals, invoked, send, run, session } = await fixture(t)
  const signal = new AbortController().signal
  let n = 0
  for (const change of [
    args => { args.parent = 'another' },
    args => { args.prompt = 'substitute' },
    args => { args.assignment.executor = 'claude' },
    args => { args.assignment.executor = 'worldbase' },
    args => { args.assignment.executor = 'unknown' },
    args => { args.assignment.scope = 'elsewhere' },
    args => { args.assignment.materials = ['other.txt'] },
    args => { args.assignment.acceptance = 'pretend' },
    args => { args.assignment.id = taskId(100) },
    args => { args.assignment.attempt = 2 }
  ]) {
    const task = worker(++n)
    send({ ...task, phase: 'awaitingApproval' })
    const args = structuredClone(payload(task))
    change(args)
    assert.equal((await host.handle('subagent.prepare', task.taskId, args, signal)).approved, false)
    assert.ok((await run(task)).error)
  }
  const parent = worker(++n)
  send({ ...parent, status: 'running' })
  const child = worker(++n, 'opencode', parent.taskId)
  send({ ...child, phase: 'awaitingApproval' })
  assert.equal((await host.handle('subagent.prepare', child.taskId, payload(child), signal)).approved, false)
  const grandchild = worker(++n, 'codex', child.taskId)
  assert.ok((await host.handle('subagent.prepare', grandchild.taskId, payload(grandchild), signal)).error)
  session.finish('stopped')
  assert.ok((await host.handle('subagent.run', parent.taskId, {}, signal)).error)
  assert.equal(approvals.length, 0)
  assert.deepEqual(await invoked(), [])
})

test('a refusal ends local dispatch for the turn, including different files, executors and later automatic mode', async t => {
  const { host, journal, prepare, run, approvals, invoked } = await fixture(t, () => false)
  const task = worker()
  assert.equal((await prepare(task)).approved, false)
  assert.equal((await prepare(worker(2, 'claude'))).approved, false)
  host.setAuthMode('auto')
  assert.equal((await prepare(makeTask(3, root, 'opencode'))).approved, false)
  assert.equal(approvals.length, 1)
  assert.ok((await run(task)).error)
  assert.ok(read(journal).records.some(r => r.action === 'denied'))
  assert.deepEqual(await invoked(), [])
})

test('AI can pick eligible workers in automatic and parallel turns without enabling nested leads or overriding off', async t => {
  for (const mode of ['auto', 'parallel', 'off']) {
    const { session, registry, files, processes, send } = await fixture(t)
    session.info.options = { mode, maxParallel: 3 }
    const turn = { ...session.info.options, executors: [{ kind: 'claude' }], proposals: false }
    let prompts = 0
    const host = new TeamLocalHost(session, turn, registry, files, async request => {
      prompts++
      assert.match(request.detail, /team.readOnly/)
      assert.doesNotMatch(request.detail, /team.proposal/)
      return true
    }, key => key, processes, { aiSelection: true })
    assert.deepEqual(host.requested, [])
    assert.deepEqual(host.executors, mode === 'off' ? [] : ['claude'])
    const prepare = async task => {
      send({ ...task, phase: 'awaitingApproval' })
      return host.handle('subagent.prepare', task.taskId, payload(task), new AbortController().signal)
    }
    assert.equal(!!(await prepare(worker(1, 'claude'))).approved, mode !== 'off')
    assert.equal(!!(await prepare(worker(2, 'codex'))).approved, false)
    const lead = makeTask(3)
    send({ ...lead, status: 'running' })
    assert.equal(!!(await prepare(worker(4, 'claude', lead.taskId))).approved, false)
    assert.equal(prompts, mode === 'off' ? 0 : 1)
    assert.equal(turn.mode, mode)
    assert.equal(session.info.options.mode, mode === 'off' ? 'off' : 'team')
  }
})

test('a lead that has already returned cannot launch an approved package', async t => {
  const { send, prepare, run, invoked } = await fixture(t)
  const lead = makeTask(1)
  const child = worker(2, 'claude', lead.taskId)
  send({ ...lead, status: 'running' })
  assert.equal((await prepare(child)).approved, true)
  send(done(lead))
  assert.ok((await run(child)).error)
  assert.deepEqual(await invoked(), [])
})

test('a single consent covers simultaneous assignments, shared inputs, later batches and valid retries', async t => {
  const decision = Promise.withResolvers()
  const { prepare, send, approvals, journal, host, workspace } = await fixture(t, () => decision.promise, {
    aiSelection: true, requested: ['codex']
  })
  assert.equal(host.aiSelection, true)
  assert.deepEqual(host.requested, [])
  const initial = worker()
  const batch = [prepare(initial), prepare(worker(2, 'claude')), prepare(makeTask(3, root, 'opencode'))]
  await until(() => approvals.length > 0)
  const [approval] = approvals
  for (const detail of [approval.detail, approval.phoneReview]) {
    assert.match(detail, /team.externalWarning .*"count":4/)
    assert.match(detail, /team.turnFiles/)
    assert.match(detail, /team.proposal/)
    assert.match(detail, /team.examplePackage/)
    for (const model of ['mock-claude', 'mock-opencode', 'mock-codex']) assert.ok(detail.includes(model))
  }
  assert.ok(approval.detail.includes(workspace))
  assert.ok(!approval.phoneReview.includes(workspace))
  decision.resolve(true)
  for (const result of await Promise.all(batch)) assert.equal(result.approved, true)
  check(send, initial, 'retry')
  const retry = { ...worker(4), assignment: { ...initial.assignment, attempt: 2 } }
  assert.equal((await prepare(retry)).approved, true)
  await fs.writeFile(path.join(workspace, 'next.md'), 'other material')
  assert.equal((await prepare(makeTask(5, root, 'claude', ['next.md']), true)).approved, true)
  assert.equal((await prepare(makeTask(6, root, 'codex', ['.env']))).approved, false)
  assert.equal(approvals.length, 1)
  const records = read(journal).records
  assert.equal(records.filter(r => r.action === 'requested').length, 1)
  assert.equal(records.filter(r => r.action === 'granted').length, 5)
})

test('stopping one child leaves the shared decision pending, while closing the turn releases all waiters', async t => {
  const decision = Promise.withResolvers()
  let signal
  const { prepare, session, approvals } = await fixture(t, (_, abort) => { signal = abort; return decision.promise })
  const cancel = new AbortController()
  const one = prepare(makeTask(1, root, 'claude'), false, cancel.signal)
  const two = prepare(makeTask(2, root, 'codex'))
  await until(() => !!signal)
  cancel.abort()
  assert.equal((await one).approved, false)
  assert.equal(signal.aborted, false)
  session.finish('stopped')
  assert.equal((await two).approved, false)
  assert.equal(signal.aborted, true)
  assert.equal(approvals.length, 1)
  decision.resolve(true)
})

test('a failed human request closes this turn without sharing permission with the next one', async t => {
  const job = await fixture(t, () => { throw new Error('no approval route') })
  const next = await fixture(t)
  assert.equal((await job.prepare(worker())).approved, false)
  assert.equal((await job.prepare(worker(2, 'claude'))).approved, false)
  assert.equal((await next.prepare(worker())).approved, true)
  assert.equal(job.approvals.length, 1)
  assert.equal(next.approvals.length, 1)
})

test('a single timeout expires all waiters, late responses and later dispatches', async t => {
  const deadline = new AbortController()
  const original = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', ms => ms === 300000 ? deadline.signal : original(ms))
  const decision = Promise.withResolvers()
  const { prepare, host, approvals, invoked } = await fixture(t, () => decision.promise)
  const batch = [prepare(makeTask(1, root, 'claude')), prepare(makeTask(2, root, 'codex'))]
  await until(() => approvals.length > 0)
  deadline.abort()
  decision.resolve(true)
  for (const result of await Promise.all(batch)) assert.equal(result.approved, false)
  host.setAuthMode('auto')
  assert.equal((await prepare(worker(3))).approved, false)
  assert.equal(approvals.length, 1)
  assert.deepEqual(await invoked(), [])
})

test('model review grants only the authenticated text task, leaving the first file for human approval', async t => {
  const { host, send, approvals, journal } = await fixture(t, () => false, { authMode: 'review', aiSelection: true })
  const reviewedPackage = task => {
    send({ ...task, phase: 'reviewApproved' })
    return host.handle('subagent.prepare', task.taskId, payload(task), new AbortController().signal)
  }
  assert.equal((await reviewedPackage(makeTask(1, root, 'claude'))).approved, true)
  assert.equal(approvals.length, 0)
  assert.equal((await reviewedPackage(worker(2))).approved, false)
  assert.equal(approvals.length, 1)
  assert.equal((await reviewedPackage(makeTask(3, root, 'opencode'))).approved, false)
  assert.equal(approvals.length, 1)
  assert.equal(read(journal).records.filter(r => r.action === 'reviewGranted').length, 1)
})

test('authorization never widens a package, accepts a forged review, or bypasses protected materials', async t => {
  const { host, prepare, run, send, approvals, invoked, journal, workspace } = await fixture(t, () => false)
  host.setAuthMode('auto')
  await fs.writeFile(path.join(workspace, '.env'), 'synthetic')
  const hidden = makeTask(1, root, 'claude', ['.env'])
  assert.equal((await prepare(hidden)).approved, false)
  assert.ok((await run(hidden)).error)
  const changed = makeTask(2, root, 'claude')
  send({ ...changed, phase:'preparing' })
  const tryPrepare = (task, patch) => host.handle('subagent.prepare', task.taskId, { ...payload(task), ...patch }, new AbortController().signal)
  assert.equal((await tryPrepare(changed, { prompt:'different' })).approved, false)
  assert.equal(approvals.length, 0)
  host.setAuthMode('review')
  const noReview = makeTask(3, root, 'claude')
  send({ ...noReview, phase:'awaitingApproval' })
  assert.equal((await tryPrepare(noReview, { reviewed:true })).approved, false)
  assert.equal(approvals.length, 0)
  const noDecision = makeTask(5, root, 'claude')
  send({ ...noDecision, phase: 'preparing' })
  assert.equal((await tryPrepare(noDecision, {})).approved, false)
  assert.equal(approvals.length, 1)
  const file = worker(4, 'claude')
  send({ ...file, phase:'reviewApproved' })
  assert.equal((await tryPrepare(file, {})).approved, false)
  assert.equal(approvals.length, 1)
  assert.equal(read(journal).records.filter(r => r.action === 'autoGranted' || r.action === 'reviewGranted').length, 0)
  assert.deepEqual(await invoked(), [])
})

test('once only approval and launch, cancelled or changed operation never starts', async t => {
  const { host, prepare, approvals, run, invoked } = await fixture(t)
  const task = worker()
  assert.equal((await prepare(task)).approved, true)
  assert.equal((await prepare(task)).approved, false)
  assert.ok((await host.handle('subagent.run', task.taskId, { argv: ['-c'] }, new AbortController().signal)).error)
  assert.ok((await run(task)).error)
  const cancel = new AbortController()
  const task2 = worker(2)
  assert.equal((await prepare(task2, false, cancel.signal)).approved, true)
  cancel.abort()
  assert.ok((await run(task2)).error)
  assert.equal(approvals.length, 1)
  assert.deepEqual(await invoked(), [])
})

test('rejected files never reach a CLI, including links, binary, hidden, credentials and oversized material', async t => {
  const { workspace, prepare, approvals, invoked } = await fixture(t)
  const large = 'x'.repeat(48 * 1024)
  for (const [name, value] of Object.entries({
    'nul.txt': 'a\0b', 'invalid.csv': Buffer.from([255, 255]), 'file.exe': 'a', '.hidden.md': 'text',
    'credentials.json': '{}', 'public.txt': 'Authorization: Bearer top-secret', 'person.txt': 'apiKey="abc"',
    'large.md': large + '!', 'a.txt': large, 'b.txt': large, 'origin.txt': 'hello'
  })) await fs.writeFile(path.join(workspace, name), value)
  await fs.symlink('note.md', path.join(workspace, 'sym.md'))
  await fs.link(path.join(workspace, 'origin.txt'), path.join(workspace, 'link.md'))
  await fs.symlink(workspace, path.join(workspace, 'alias'))
  let n = 0
  for (const name of ['nul.txt', 'invalid.csv', 'file.exe', '.hidden.md', 'credentials.json', 'public.txt',
    'person.txt', 'large.md', 'link.md', 'sym.md', 'alias/note.md', '../note.md', '/etc/hosts', 'notes/*.md', 'foo\\file.md']) {
    await assert.rejects(material(workspace, name))
    const task = makeTask(++n, root, 'codex', [name])
    assert.equal((await prepare(task)).approved, false)
  }
  await assert.rejects(readMaterials(workspace, ['note.md', 'note.md']))
  await assert.rejects(readMaterials(workspace, ['note.md', 'a.txt', 'b.txt']))
  await assert.rejects(readMaterials(undefined, ['note.md']))
  assert.equal(approvals.length, 0)
  assert.deepEqual(await invoked(), [])
})


test('read-only reviews pin exact UTF-8 lines, omit unselected evidence and keep proposals whole', async t => {
  const { workspace, prepare, run, approvals, invoked, journal } = await fixture(t)
  const source = 'before\r\n+你好\r\n-after\r\n' + 'outside\n'.repeat(14000)
  await fs.writeFile(path.join(workspace, 'change.diff'), source)
  await fs.writeFile(path.join(workspace, 'other.patch'), 'one\ntwo')
  const files = ['change.diff#L2-L3', 'other.patch#L2-L2']
  const jobs = ['claude', 'opencode', 'codex'].map((kind, i) => makeTask(i + 1, root, kind, files))
  for (const job of jobs) assert.ok((await prepare(job)).approved)
  assert.equal(approvals.length, 1)
  assert.match(approvals[0].detail, /change\.diff#L2-L3/)
  await fs.writeFile(path.join(workspace, 'change.diff'), 'new data')
  for (const job of jobs) assert.equal((await run(job)).text, 'Checked.')
  for (const call of await invoked()) {
    const body = JSON.parse(call.input.split('\n\n').at(-1))
    assert.deepEqual(body.materials, [
      { file: files[0], content: '+你好\r\n-after\r\n' },
      { file: files[1], content: 'two' }
    ])
    assert.doesNotMatch(JSON.stringify(call.args), /你好|other\.patch/)
  }
  assert.doesNotMatch(JSON.stringify(read(journal)), /你好|outside|new data/)
  for (const file of ['note.md#L1-L1', 'change.diff', 'other.patch']) {
    await assert.rejects(readMaterials(workspace, [file], 'draft'), /read-only/)
  }
})

test('diff text preserves counter code and blocks nearby credentials before inviting a worker', async t => {
  const { workspace, prepare, run, approvals, invoked } = await fixture(t)
  const content = '+ const token = ++refreshSeq.current;\n+ if (token === refreshSeq.current) finish();\n'
  const file = 'views.diff.txt'
  await fs.writeFile(path.join(workspace, file), content + '+ const token = "secret-value";\n')
  const blocked = await prepare(makeTask(1, root, 'claude', [file + '#L1-L2']))
  assert.equal(blocked.approved, false)
  assert.match(blocked.error, /Sensitive/)
  assert.equal(approvals.length, 0)
  assert.deepEqual(await invoked(), [])
  await fs.writeFile(path.join(workspace, file), content)
  const task = makeTask(2, root, 'claude', [file])
  assert.equal((await prepare(task)).approved, true)
  assert.equal((await run(task)).text, 'Checked.')
  const [call] = await invoked()
  assert.equal(JSON.parse(call.input.split('\n\n').at(-1)).materials[0].content, content)
})

test('numbered review excerpts distinguish comparisons, counters and comments from credentials', async t => {
  const { workspace, prepare, run, invoked, journal } = await fixture(t)
  const files = {
    'gateway.txt': '  201  if !enabled || config.ServiceAPIKey == "" || !allowed {',
    'list.txt': '  194    const token = ++generation.current;\n  219    const token = generation.current;\n  232    if (token === generation.current) finish();',
    'tabs.txt': '   97    const token = ++guard[slot];\n  122    const token = ++guard.keys;',
    'download.txt': '  634    // client supplies the bearer token for downloads',
    'panel.txt': '  187    const ref = useRef({ id: "", token: 0, loaded: false });\n  193    const token = ++guard.token;\n  265    const token = request.token;'
  }
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(workspace, file), content)
  const job = makeTask(1, root, 'claude', Object.keys(files))
  assert.equal((await prepare(job)).approved, true)
  assert.equal((await run(job)).text, 'Checked.')
  const [call] = await invoked()
  assert.deepEqual(JSON.parse(call.input.split('\n\n').at(-1)).materials, Object.entries(files).map(([file, content]) => ({ file, content })))
  for (const [i, secret] of [
    'config.ServiceAPIKey = "hidden-value"', 'config.ServiceAPIKey == "hidden-value"', 'const token = "hidden-value";',
    'const token = ++guard[slot] + "hidden-value";', 'const token = request.token + "hidden-value";',
    'const ref = useRef({ token: 1234 });', 'Bearer hidden-value', '// Bearer hidden-value',
    'Authorization: Bearer token', 'const token = ++guard.token; api_key=hidden-value'
  ].entries()) {
    await fs.writeFile(path.join(workspace, 'mixed.txt'), files['gateway.txt'] + '\n  230    ' + secret)
    const blocked = await prepare(makeTask(i + 2, root, 'claude', ['mixed.txt#L1-L1']))
    assert.equal(blocked.approved, false)
    assert.match(blocked.error, /materials\[0\].*Sensitive material at source line 2/)
    assert.ok(!blocked.canNarrow)
  }
  assert.equal((await invoked()).length, 1)
  assert.doesNotMatch(JSON.stringify(read(journal)), /hidden-value|generation\.current|ServiceAPIKey/)
})

test('range preflight checks the full source, reports safe reasons only and preserves byte limits', async t => {
  const { workspace, prepare, approvals, invoked, journal } = await fixture(t)
  const block = '界'.repeat(16384)
  for (const [file, data] of Object.entries({
    'big.md': block + '\nend', 'limit.md': 'line\n'.repeat(105000),
    'unsafe.diff': 'OK\napi_key=hidden-value', 'empty.patch': ' \n\n', 'huge.txt': 'x'.repeat(1024 * 1024 + 1)
  })) await fs.writeFile(path.join(workspace, file), data)
  await fs.symlink('big.md', path.join(workspace, 'link.md'))
  const cases = [
    [['note.md', 'big.md#L1-L1'], /materials\[1\].*48 KiB/, true],
    [['limit.md'], /512 KiB/, true],
    [['big.md#L1-L3'], /exceeds 2 lines/, true],
    [['unsafe.diff#L1-L1'], /Sensitive/, false],
    [['big.md', 'unsafe.diff#L1-L1'], /Sensitive/, false],
    [['empty.patch'], /empty/, false],
    [['huge.txt#L1-L1'], /1 MiB/, false],
    [['missing.txt'], /missing or unreadable/, false],
    [['.hidden.txt#L1-L1'], /Hidden/, false],
    [['link.md#L1-L1'], /without links/, false],
    [['note.md#L1-L1', 'NOTE.md'], /unique/, false],
    [['note.md#L3-L2'], /inclusive/, false]
  ]
  for (const [index, [files, hint, canNarrow]] of cases.entries()) {
    const result = await prepare(makeTask(index + 1, root, 'claude', files))
    assert.equal(result.approved, false)
    assert.match(result.error, hint)
    assert.equal(!!result.canNarrow, canNarrow)
    assert.ok(!result.error.includes(workspace))
  }
  assert.doesNotMatch(JSON.stringify(read(journal)), /hidden-value|ENOENT/)
  assert.equal(approvals.length, 0)
  assert.deepEqual(await invoked(), [])
})

test('disjoint, adjacent and overlapping ranges share a snapshot, preserve line numbers and never fill a gap', async t => {
  const { workspace, prepare, approvals, run, invoked } = await fixture(t)
  const source = '设计.md'
  const lines = Array.from({ length: 1040 }, (_, n) => '行 ' + (n + 1) + '\r\n')
  lines[500] = 'UNSELECTED\r\n'
  await fs.writeFile(path.join(workspace, source), lines.join(''))
  const job = makeTask(1, root, 'claude', [120, 834, 987, 126, 840, 984, 120].map((start, i) =>
    source + '#L' + start + '-L' + [276, 865, 1031, 250, 868, 986, 276][i]))
  assert.ok((await prepare(job)).approved)
  const expected = [[120, 276], [834, 868], [984, 1031]].map(([a, b]) => ({
    file: source + '#L' + a + '-L' + b, content: lines.slice(a - 1, b).join('')
  }))
  for (const item of expected) assert.ok(approvals[0].detail.includes(item.file))
  await fs.writeFile(path.join(workspace, source), 'CHANGED')
  assert.equal((await run(job)).text, 'Checked.')
  const [call] = await invoked()
  assert.deepEqual(JSON.parse(call.input.split('\n\n').at(-1)).materials, expected)
  assert.doesNotMatch(call.input, /UNSELECTED|CHANGED/)
  const selected = await readMaterials(workspace, [source + '#L1-L1', source, source], 'review')
  assert.deepEqual(selected.map(m => m.file), [source])
  await assert.rejects(readMaterials(workspace, [source, source], 'draft'), /unique/)
})

test('read-only path:line reports get original line numbers without adding calls or reopening files', async t => {
  const { workspace, prepare, run, invoked } = await fixture(t)
  const file = 'review.go'
  const lines = Array.from({ length: 1005 }, (_, i) => i === 3 ? '\n' : '// 原始行 ' + i + ' ' + 'a'.repeat(60) + '\r\n')
  lines[7] = 'NEVER_INCLUDE\n'
  await fs.writeFile(path.join(workspace, file), lines.join(''))
  const job = makeTask(1, root, 'claude', [file + '#L4-L6', file + '#L9-L1005'])
  job.assignment.acceptance = 'Give path:line evidence.'
  const originals = await readMaterials(workspace, job.assignment.materials, 'review')
  const plan = await prepare(job)
  assert.equal(plan.parts, reviewParts(originals).length)
  await fs.writeFile(path.join(workspace, file), 'CHANGED')
  assert.equal((await run(job)).text, 'Checked.')
  const parts = (await invoked()).flatMap(call => {
    assert.match(call.input, /Host-added/)
    assert.doesNotMatch(call.input, /NEVER_INCLUDE|CHANGED/)
    return JSON.parse(call.input.split('\n\n').at(-1)).materials
  })
  assert.ok(parts.length >= 3)
  for (const { file, content } of parts) {
    const [, a, b] = file.match(/#L(\d+)-L(\d+)$/)
    assert.equal(content, lines.slice(+a - 1, +b).map((s, i) => 'L' + (+a + i) + '|' + s).join(''))
    assert.ok(Buffer.byteLength(content) <= 48 * 1024)
  }
})

test('line references are optional when the text is dense, a single line is full or numbering would add a turn', () => {
  const planned = content => {
    const materials = [{ file: 'review.txt', content }]
    return numberedReview(materials, reviewParts(materials))
  }
  assert.equal(planned('x'.repeat(48 * 1024)), undefined)
  assert.equal(planned('x\n'.repeat(5000)), undefined)
  assert.equal(planned(('x'.repeat(95) + '\n').repeat(1024)), undefined)
  const sparse = planned('1234567890\n'.repeat(32))
  assert.equal(sparse[0][0].content.match(/L\d+\|/g).join(''), 'L1|L8|L16|L24|L32|')
})

test('partial coverage is explicit before consent and at return, blocked sources never reach the CLI', async t => {
  const { workspace, prepare, approvals, run, invoked } = await fixture(t)
  await fs.writeFile(path.join(workspace, 'safe.go'), 'if token == "" {\n  return\n}\n')
  await fs.writeFile(path.join(workspace, 'mixed.go'), 'skipped-line\nif token == "" { api_key="hidden-value" }')
  const names = ['safe.go#L1-L1', 'mixed.go#L1-L1', 'safe.go#L4-L7', 'mixed.go#L2-L2', 'note.md']
  const job = makeTask(1, root, 'claude', names)
  const result = await prepare(job)
  assert.equal(result.approved, true)
  assert.equal(result.partial, true)
  assert.match(approvals[0].detail, /missingSelections/)
  assert.doesNotMatch(approvals[0].detail, /hidden-value/)
  const response = await run(job)
  assert.equal(response.partial, true)
  assert.match(response.text, /materials\[1\][\s\S]*materials\[2\][\s\S]*Checked\./)
  const [call] = await invoked()
  assert.doesNotMatch(call.input, /skipped-line|hidden-value|mixed\.go|#L4-L7/)
  assert.deepEqual(JSON.parse(call.input.split('\n\n').at(-1)).materials.map(m => m.file), ['safe.go#L1-L1', 'note.md'])
  await assert.rejects(readMaterials(workspace, names, 'review'), /Sensitive/)
  for (const [i, files] of [['mixed.go'], ['note.md', '../mixed.go'], ['note.md', '.hidden.md']].entries()) {
    assert.equal((await prepare(makeTask(i + 2, root, 'claude', files))).approved, false)
  }
  assert.equal((await invoked()).length, 1)
})

test('range retry is a strict subset of the original union, independent of representation', () => {
  const before = ['a.txt#L1-L5', 'a.txt#L4-L9', 'a.txt#L14-L20']
  assert.ok(narrowsSelection(before, ['a.txt#L3-L8', 'a.txt#L16-L17']))
  assert.ok(narrowsSelection(['a.txt'], ['a.txt#L2-L3', 'a.txt#L14-L20']))
  assert.equal(narrowsSelection(before, ['a.txt#L4-L16']), false)
  assert.equal(narrowsSelection(before, ['a.txt#L14-L20', 'a.txt#L1-L9']), false)
  assert.equal(narrowsSelection(before, ['a.txt']), false)
  assert.equal(narrowsSelection(before, ['b.txt#L3-L4']), false)
})

test('large read-only work streams complete lines into one approved session per worker', async t => {
  const { workspace, prepare, approvals, run, invoked, journal } = await fixture(t)
  const material = {
    'overview.md': '编写目的\n'.repeat(8200),
    'changes.diff': '-old\r\n+更新后的行\r\n'.repeat(6600) + 'last line',
    'more.patch': 'next\n'.repeat(26000)
  }
  for (const [name, data] of Object.entries(material)) await fs.writeFile(path.join(workspace, name), data)
  const tasks = ['claude', 'codex', 'opencode'].map((kind, i) => makeTask(i + 1, root, kind, Object.keys(material)))
  const planned = new Map()
  for (const task of tasks) {
    const receipt = await prepare(task)
    assert.equal(receipt.approved, true)
    planned.set(task.taskId, receipt.parts)
  }
  assert.equal(approvals.length, 1)
  assert.match(approvals[0].detail, /reviewParts/)
  await fs.writeFile(path.join(workspace, 'changes.diff'), 'changed after approval')
  for (const task of tasks) assert.equal((await run(task)).text, 'Checked.')
  const calls = await invoked()
  const records = read(journal).records
  for (const { assignment, taskId, prompt } of tasks) {
    const worker = calls.filter(entry => entry.kind === assignment.executor)
    assert.ok(worker.length >= 4 && worker.length <= 8)
    assert.equal(planned.get(taskId), worker.length)
    const steps = records.filter(record => record.owner === taskId && record.action === 'reviewPart')
    assert.equal(steps.length, worker.length)
    assert.equal(new Set(worker.map(entry => entry.cwd)).size, 1)
    const combined = {}
    for (const [i, call] of worker.entries()) {
      assert.match(call.input, new RegExp('Approved review part ' + (i + 1) + ' of ' + worker.length))
      const final = i === worker.length - 1
      assert.equal(call.input.includes(prompt), final, 'run the full review only after delivery')
      assert.equal(call.input.includes('WB_PART_RECEIVED'), !final)
      const step = steps[i]
      const projected = attemptsAt(records, step.order).find(entry => entry.taskId === taskId)
      assert.equal(projected.status, 'running')
      assert.equal(projected.updatedAt, step.at)
      assert.ok(projected.toolSummary.includes('team.partProgress ' + JSON.stringify({ n: i + 1, total: worker.length })))
      assert.equal(call.args.some(s => s.startsWith('binding-')), i > 0)
      const pieces = JSON.parse(call.input.split('\n\n').at(-1)).materials
      let bytes = 0
      for (const { file, content } of pieces) {
        assert.ok(projected.toolSummary.includes(file))
        assert.ok(Buffer.byteLength(content) <= 48 * 1024)
        bytes += Buffer.byteLength(content)
        const [name, range] = file.split('#')
        const from = (combined[name] || '').split('\n').length
        const to = from + content.replace(/\n$/, '').split('\n').length - 1
        assert.equal(range, 'L' + from + '-L' + to)
        combined[name] = (combined[name] || '') + content
      }
      assert.ok(bytes <= 96 * 1024)
    }
    assert.deepEqual(combined, material)
  }
  assert.doesNotMatch(JSON.stringify(read(journal)), /更新后的行|changed after approval/)
})

for (const [scenario, multipart, streaming, cancel] of [
  ['silent single turn', false, false, false],
  ['buffered multi-part final report', true, false, false],
  ['long gap after partial text', true, true, false],
  ['explicit stop during a long wait', false, true, true]
]) {
  test('silence never terminates a team CLI — ' + scenario, { timeout: 12_000 }, async t => {
    const { workspace, prepare, run, session, journal, registry, invoked } = await fixture(t)
    if (multipart) await fs.writeFile(path.join(workspace, 'review.txt'), 'sample line\n'.repeat(19000))
    const task = makeTask(1, root, 'claude', [multipart ? 'review.txt' : 'note.md'])
    task.prompt = streaming ? 'SIMULATE_STREAM SIMULATE_BUFFERED' : 'SIMULATE_BUFFERED'
    const plan = await prepare(task)
    assert.equal(plan.parts, multipart ? 3 : 1)
    const controller = new AbortController()
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const pending = run(task, controller.signal)
    try {
      await until(async () => (await invoked()).length === plan.parts &&
        (!streaming || read(journal).records.at(-1)?.detail?.includes('workerWriting')))
      const { pid, cwd } = (await invoked()).at(-1)
      const last = read(journal).records.at(-1)
      for (const minutes of [20, 20, 60, 480, 1440]) {
        t.mock.timers.tick(minutes * 60_000)
        assert.doesNotThrow(() => process.kill(pid, 0))
        assert.equal(session.lastTask(task.taskId).status, 'running')
        assert.equal(session.quiet(task.taskId, Date.now()), true)
        assert.equal(read(journal).records.at(-1).order, last.order, 'no synthetic heartbeat')
      }
      if (cancel) {
        controller.abort()
        assert.match((await pending).error, /cancelled/)
      } else {
        const state = registry.cliState('team:' + root, 'local_cli_claude', cwd)
        await fs.writeFile(path.join(state, 'finish-turn'), '')
        assert.equal((await pending).text, 'Long report complete.')
      }
      assert.equal((await invoked()).length, plan.parts)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally {
      controller.abort()
      await pending
    }
  })
}

test('a failed progress notification cannot terminate a healthy worker or mask a CLI failure', async t => {
  const { prepare, run, session, journal } = await fixture(t)
  const action = session.action.bind(session)
  let missed = 0
  session.action = (id, kind, detail) => {
    if (kind === 'workerProgress' && detail.includes('workerRetryAttempt')) {
      missed++
      throw new Error('private display error')
    }
    action(id, kind, detail)
  }
  for (const [i, flag] of ['SIMULATE_STREAM', 'SIMULATE_STREAM FAIL_STREAM'].entries()) {
    const task = { ...worker(i + 1, 'claude'), prompt: flag }
    assert.equal((await prepare(task)).approved, true)
    const result = await run(task)
    assert.equal(missed, i + 1)
    assert.match(read(journal).records.at(-1).detail, /workerWriting/)
    if (i === 0) assert.equal(result.text, 'Checked.')
    else assert.match(result.error, /model request failure/)
  }
})

test('CLI progress is visible without publishing streaming bodies, retries or incomplete answers as results', async t => {
  const { prepare, run, journal, send } = await fixture(t)
  for (const [index, flag] of ['SIMULATE_STREAM', 'SIMULATE_STREAM FAIL_STREAM'].entries()) {
    const task = { ...worker(index + 1, 'claude'), prompt: flag }
    assert.equal((await prepare(task)).approved, true)
    const result = await run(task)
    const records = read(journal).records
    const progress = records.filter(r => r.owner === task.taskId && r.action === 'workerProgress')
    assert.equal(progress.length, 5, 'batch deltas, preserve distinct stages')
    assert.match(progress[0].detail, /workerStarting.*note\.md/)
    assert.match(progress[1].detail, /workerReady/)
    assert.match(progress[2].detail, /workerRetryAttempt.*429.*workerRetryDelay/)
    assert.match(progress[3].detail, /workerResponding/)
    assert.match(progress[4].detail, /workerWriting.*workerChars.*14.*note\.md/)
    const live = attemptsAt(records).find(item => item.taskId === task.taskId)
    assert.equal(live.toolSummary, progress.at(-1).detail)
    assert.equal(live.elapsedMs, live.updatedAt - live.startedAt)
    assert.equal(live.status, 'running')
    assert.equal(live.result, undefined)
    if (index === 0) {
      assert.equal(result.text, 'Checked.')
      send(done(task))
    } else {
      assert.equal(result.text, undefined)
      assert.match(result.error, /model request failure/)
      send({ ...task, status: 'failed', error: result.error })
    }
    assert.doesNotMatch(JSON.stringify([result, read(journal)]), /private-|binding-|Original content/)
  }
})

test('a worker reporting missing evidence in the first part cannot be counted as a completed review', async t => {
  const { workspace, prepare, run, invoked } = await fixture(t)
  await fs.writeFile(path.join(workspace, 'large.diff'), 'SIMULATE_MISSING_EVIDENCE\n' + 'diff\n'.repeat(22000))
  const job = makeTask(1, root, 'claude', ['large.diff'])
  assert.ok((await prepare(job)).approved)
  assert.match((await run(job)).error, /missing evidence in part 1 of 2/)
  assert.equal((await invoked()).length, 1)
})

test('OpenCode forced step-limit summaries cannot count as a completed review', async t => {
  const { prepare, run, invoked } = await fixture(t)
  const task = makeTask(1, root, 'opencode', ['note.md'])
  task.prompt = 'SIMULATE_STEP_LIMIT'
  assert.equal((await prepare(task)).approved, true)
  assert.match((await run(task)).error, /step limit/)
  assert.equal((await invoked()).length, 1)
})

test('acknowledging a final delivery is not a review', async t => {
  const { workspace, prepare, run, invoked } = await fixture(t)
  await fs.writeFile(path.join(workspace, 'changes.diff'), 'diff\n'.repeat(22000))
  const task = makeTask(1, root, 'claude', ['changes.diff'])
  task.prompt = 'SIMULATE_ACK_ONLY'
  assert.equal((await prepare(task)).parts, 2)
  assert.match((await run(task)).error, /did not return a review/)
  assert.equal((await invoked()).length, 2)
})

test('24 small sources fit one assignment, eight per call. Proposals retain the original limit', async t => {
  const { workspace, prepare, run, invoked, journal } = await fixture(t)
  const names = Array.from({ length: 24 }, (_, i) => i + '.md')
  for (const name of names) await fs.writeFile(path.join(workspace, name), 'checked')
  const job = makeTask(1, root, 'codex', names)
  assert.ok((await prepare(job)).approved)
  assert.equal((await run(job)).text, 'Checked.')
  const calls = await invoked()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.flatMap(c => JSON.parse(c.input.split('\n\n').at(-1)).materials.map(m => m.file)), names)
  assert.deepEqual(read(journal).records[0].task.assignment.materials, names)
  assert.equal((await prepare(makeTask(2, root, 'claude', names), true)).approved, false)
  assert.equal((await prepare(makeTask(3, root, 'claude', [...names, 'note.md']))).approved, false)
})

test('only unsent size failures can narrow material selection, and still need authorization', async t => {
  const { workspace, prepare, approvals, send, run, invoked } = await fixture(t, () => false)
  await fs.writeFile(path.join(workspace, 'review.diff'), 'line\n'.repeat(110000))
  const names = ['note.md', 'review.diff#L2-L110000', 'review.diff#L1-L4', 'review.diff#L3-L8']
  for (const [i, path] of names.entries()) {
    const first = makeTask(i + 1, root, 'claude', ['review.diff#L2-L110000'])
    const result = await prepare(first)
    assert.equal(result.canNarrow, true)
    const failed = { ...first, status: 'failed', error: result.error }
    send(failed)
    send(reviewed(failed, 'retry'))
    const next = { ...makeTask(i + 10, root, 'claude'), assignment: { ...first.assignment, attempt: 2, materials: [path] } }
    const retry = await prepare(next)
    assert.equal(retry.approved, false)
    assert.match(retry.error, i < 3 ? /Invalid retry/ : /Permission denied/)
    assert.ok((await run(next)).error)
  }
  assert.equal(approvals.length, 1)
  assert.deepEqual(await invoked(), [])
})

test('the caller cannot widen a retry or borrow an old approval', async t => {
  const { send, prepare, run, invoked, approvals } = await fixture(t)
  const first = worker()
  await prepare(first)
  await run(first)
  check(send, first, 'retry')
  const altered = { ...worker(2), assignment: { ...first.assignment, attempt: 2, scope: 'another scope' } }
  assert.equal((await prepare(altered)).approved, false)
  assert.ok((await run(altered)).error)
  assert.equal(approvals.length, 1)
  assert.equal((await invoked()).length, 1)
})

test('only unique text changes to an approved version are allowed', () => {
  const original = { file: 'x.ts', content: 'alpha alpha beta' }
  const edit = { file: 'x.ts', before: 'beta', after: 'gamma' }
  const parse = patch => proposedEdits(JSON.stringify({ report: 'Test.', edits: [{ ...edit, ...patch }] }), [original])
  assert.equal(parse({}).changes[0].after, 'alpha alpha gamma')
  for (const patch of [
    { file: 'y.ts' }, { before: 'alpha' }, { before: 'missing' }, { after: 'beta' }, { after: 'api_key=secret' },
    { after: 'x'.repeat(48 * 1024) }, { before: '' }, { after: '\0' }
  ]) assert.throws(() => parse(patch))
  assert.throws(() => proposedEdits('no JSON', [original]))
})

async function stage (t, manager = null) {
  const job = await fixture(t)
  if (manager) job.send({ ...manager, status: 'running', phase: 'waitingChildren' })
  const task = worker(2, 'codex', manager?.taskId)
  assert.equal((await job.prepare(task, true)).approved, true)
  const res = await job.run(task)
  assert.ok(res.artifact)
  check(job.send, task)
  const file = path.join(job.workspace, 'note.md')
  const [item] = read(job.journal).artifacts
  return { ...job, file, query: { ...request(task), file: item.file, version: item.version } }
}

test('an accepted draft needs confirmation, cannot overwrite a concurrent change, and becomes an immutable receipt', async t => {
  const { files, journal, session, file, query } = await stage(t)
  const text = () => fs.readFile(file, 'utf8')
  const initial = await text()
  assert.equal(initial, 'Original content\n')
  assert.equal(await files.apply(query, approve), false)
  session.finish('completed')
  await assert.rejects(files.preview({ ...query, version: 'other' }))
  await assert.rejects(files.preview({ ...query, conversationId: 'other' }))
  await assert.rejects(files.preview({ ...query, file: '../note.md' }))
  const view = await files.preview(query)
  assert.deepEqual(view, { before: initial, after: 'Revised content\n', status: 'staged' })
  assert.equal(await files.apply(query, async () => false), false)
  assert.equal(await text(), initial)
  assert.equal(await files.apply(query, async () => {
    assert.equal(await files.apply(query, approve), false, 'second writer cannot pre-empt a pending confirmation')
    await fs.writeFile(file, 'human edit')
    return true
  }), false)
  assert.equal((await files.preview(query)).status, 'changed')
  assert.equal(await text(), 'human edit')
  await fs.writeFile(file, view.after)
  assert.equal((await files.preview(query)).status, 'matched')
  assert.equal(read(journal).artifacts[0].status, 'staged')
  await fs.writeFile(file, initial)
  assert.ok(await files.apply(query, approve))
  assert.equal(await text(), 'Revised content\n')
  assert.equal(read(journal).records.at(-1).action, 'adopted')
  assert.equal(read(journal).artifacts[0].status, 'applied')
  assert.equal(await files.apply(query, approve), false)
  await fs.writeFile(file, initial)
  assert.equal((await files.preview(query)).status, 'reverted')
  assert.equal(await files.apply(query, approve), false)
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['note.md'])
})

test('a returned lead invalidates an otherwise accepted child draft, even after a replacement lead passes', async t => {
  const manager = makeTask(1)
  const { journal, session, send, files, query, file } = await stage(t, manager)
  check(send, manager, 'retry')
  const next = { ...manager, taskId: taskId(3), assignment: { ...manager.assignment, attempt: 2 } }
  check(send, next)
  send(reviewed(done(manager)))
  session.finish('completed')
  assert.equal(journal.accepted(info.conversationId, root, query.taskId), false)
  assert.equal(await files.apply(query, approve), false)
  assert.ok(journal.release(info.conversationId, root))
  await files.release(root)
  await assert.rejects(files.preview(query))
  assert.equal(read(journal).artifacts[0].status, 'missing')
  assert.equal(await fs.readFile(file, 'utf8'), 'Original content\n')
})

test('local drafts wait for their directory while independent work fills the selected slots', async t => {
  const { workspace, prepare, invoked, run, journal, session, approvals } = await fixture(t)
  const writer = { ...makeTask(1, root, 'codex', ['other.md']), prompt: 'HOLD_OPEN' }
  await fs.writeFile(path.join(workspace, 'other.md'), 'data')
  const cancelled = { ...worker(2), prompt: 'never started' }
  const next = worker(3, 'claude')
  const readers = [4, 5, 6].map(i => ({ ...worker(i), prompt: 'HOLD_OPEN' }))
  const report = worker(7, 'opencode')
  for (const task of [writer, cancelled, next]) assert.equal((await prepare(task, true)).approved, true)
  for (const task of [...readers, report]) assert.equal((await prepare(task)).approved, true)
  const stopWriter = new AbortController()
  const stopWaiting = new AbortController()
  const stopReaders = new AbortController()
  const first = run(writer, stopWriter.signal)
  const waiting = run(cancelled, stopWaiting.signal)
  const second = run(next)
  const reading = readers.map(task => run(task, stopReaders.signal))
  const last = run(report)
  try {
    await until(async () => (await invoked()).length >= 4)
    const active = await invoked()
    assert.equal(active.length, 4)
    assert.ok(active.every(call => call.input.includes('HOLD_OPEN')))
    stopWaiting.abort()
    assert.match((await waiting).error, /cancelled/)
    stopReaders.abort()
    for (const result of await Promise.all(reading)) assert.match(result.error, /cancelled/)
    assert.equal((await last).text, 'Checked.')
    assert.equal((await invoked()).length, 5)
  } finally {
    stopWaiting.abort()
    stopWriter.abort()
    stopReaders.abort()
    await Promise.allSettled([first, waiting, second, ...reading, last])
  }
  assert.match((await first).error, /cancelled/)
  assert.ok((await second).artifact)
  const calls = await invoked()
  assert.equal(calls.length, 6)
  assert.equal(calls.at(-1).kind, 'claude')
  assert.ok(!calls.some(call => call.input.includes('never started')))
  assert.equal(approvals.length, 1)
  session.finish('stopped')
  assert.equal(read(journal).retainedTasks.length, 2)
})

test('failed and successful drafts release all directories for the next approved package', async t => {
  const { workspace, prepare, run, invoked } = await fixture(t)
  await fs.mkdir(path.join(workspace, 'src'))
  await fs.writeFile(path.join(workspace, 'src', 'other.md'), 'data')
  const files = ['note.md', 'src/other.md']
  const first = { ...makeTask(1, root, 'codex', files), prompt: 'CLI_ERROR' }
  const second = makeTask(2, root, 'claude', [...files].reverse())
  const third = worker(3, 'opencode')
  for (const task of [first, second, third]) assert.equal((await prepare(task, true)).approved, true)
  const results = await Promise.all([first, second, third].map(task => run(task)))
  assert.equal(results[0].exitCode, 1)
  assert.ok(results[1].artifact && results[2].artifact)
  assert.deepEqual((await invoked()).map(call => call.kind), ['codex', 'claude', 'opencode'])
})

test('stop during a follow-up kills that process, blocks concurrent work and leaves the original verdict intact', async t => {
  const { files, journal, registry, run, send, session, invoked, prepare } = await fixture(t)
  const task = worker()
  await prepare(task)
  await run(task)
  check(send, task)
  session.finish('completed')
  const followups = new TeamFollowups(journal, files)
  const query = { ...request(task), question: 'HOLD_OPEN' }
  const pending = followups.ask(query, registry, approve)
  try {
    await until(async () => (await invoked()).length === 2)
    assert.equal(read(journal).retainedTasks[0].busy, true)
    assert.equal(journal.release(info.conversationId, root), false)
    assert.equal(await followups.ask(query, registry, approve), 'busy')
    assert.equal(followups.stop({ ...query, conversationId: 'other' }), false)
  } finally { assert.ok(followups.stop(query)) }
  assert.equal(await pending, 'stopped')
  const page = read(journal)
  assert.equal(page.run.status, 'completed')
  assert.equal(page.records.at(-1).action, 'followupStopped')
  assert.equal(page.retainedTasks[0].busy, false)
  assert.equal(followups.stop(query), false)
})

test('mixed tool events, provider errors and invalid bindings fail closed, without storing stderr or tool inputs', async t => {
  assert.ok(invalidLeafEvent('codex', '{"type":"item.completed","item":{"type":"mcp_tool_call"}}'))
  assert.ok(invalidLeafEvent('claude', '{"type":"assistant","message":{"content":[{"type":"text"},{"type":"tool_use"}]}}'))
  assert.ok(invalidLeafEvent('opencode', '{"type":"tool_use","part":{}}'))
  assert.ok(invalidLeafEvent('claude', 'unknown'))
  for (const id of ['--arg', '../path', 'id/other', 'a b']) assert.throws(() => leafCommand('codex', 'q', id))
  const { prepare, run, invoked, journal, session } = await fixture(t)
  for (const [i, prompt] of ['CLI_ERROR', 'TOOL_USAGE'].entries()) {
    const task = { ...worker(i + 1), prompt }
    await prepare(task)
    const result = await run(task)
    assert.ok(result.error)
    if (prompt === 'CLI_ERROR') assert.equal(result.exitCode, 1)
    assert.doesNotMatch(result.error, /stderr-is-private|do not run/)
  }
  assert.equal((await invoked()).length, 2)
  session.finish('failed')
  assert.deepEqual(read(journal).retainedTasks, [])
  assert.doesNotMatch(JSON.stringify(read(journal)), /stderr-is-private|do not run/)
})

test('shutdown drains both new work and retained sessions, including a CLI that ignores termination', async t => {
  const active = await fixture(t)
  const retained = await fixture(t)
  const task = worker()
  await retained.prepare(task)
  await retained.run(task)
  check(retained.send, task)
  retained.session.finish('completed')
  const followups = new TeamFollowups(retained.journal, retained.files, active.processes)
  const query = { ...request(task), question: 'HOLD_OPEN IGNORE_TERM' }
  const current = { ...worker(2), prompt: 'HOLD_OPEN' }
  assert.equal((await active.prepare(current)).approved, true)
  const pending = active.run(current)
  const answer = followups.ask(query, retained.registry, approve)
  try {
    await until(async () => (await active.invoked()).length === 1 && (await retained.invoked()).length === 2)
  } finally { await active.processes.shutdown() }
  for (const { pid } of [(await active.invoked())[0], (await retained.invoked())[1]]) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
  assert.match((await pending).error, /cancelled/)
  assert.equal(await answer, 'stopped')
  assert.equal(read(retained.journal).records.at(-1).action, 'followupStopped')
  assert.equal(await followups.ask(query, retained.registry, assert.fail), 'stopped')
  assert.ok((await active.prepare(worker(3))).error)
})

test('Bot planning uses only saved CLIs, with explicit opt-in for background teams', async t => {
  const job = await fixture(t)
  const approvals = []
  const preferences = { mode: 'team', maxParallel: 9, sharedMaxParallel: 4 }
  const goal = {
    id: 'atlas', title: 'Atlas', objective: '/team text from a schedule', teamMaxParallel: 24,
    selectedLocalAgentIds: ['local_cli_codex', 'not-installed'], localAgentWriteEnabled: true
  }
  const host = new BotTeamHost({
    ...job, preferences: () => preferences, registry: () => job.registry, sender: () => 17,
    authorize: (session, owner, approval) => { approvals.push([session, owner, approval]); return true },
    translate: key => key, stop () {}, purge: id => job.journal.remove(id)
  })
  assert.equal(host.prepare(goal, job.workspace).openTeam, undefined)
  assert.equal(host.prepare(goal, job.workspace, '  ').openTeam, undefined)
  assert.equal(host.prepare({ ...goal, selectedLocalAgentIds: [] }, job.workspace, '加入claudecode演示一下').openTeam, undefined)
  for (const text of ['不要开启分级协作', '加入claudecode演示一下', '继续查一下']) {
    const auto = host.prepare(goal, job.workspace, text)
    assert.equal(auto.subagents.mode, 'auto')
    const invited = auto.openTeam('invite-bot')
    assert.deepEqual(invited.localTeam.executors, ['codex'])
    assert.deepEqual(invited.localTeam.requested, [])
    assert.equal(invited.localTeam.aiSelection, true)
    invited.teamSession.finish('completed')
  }
  assert.equal(approvals.length, 0)
  assert.deepEqual(await job.invoked(), [])
  const direct = host.prepare(goal, job.workspace, '/team verify')
  assert.deepEqual(direct.subagents, preferences)
  const { teamSession, localTeam } = direct.openTeam('bot-stream')
  assert.deepEqual(localTeam.executors, ['codex'])
  assert.equal(localTeam.proposals, true)
  assert.throws(() => direct.openTeam('bot-stream'))
  const signal = new AbortController().signal
  const unauthorized = worker(2, 'claude')
  assert.equal((await localTeam.handle('subagent.prepare', unauthorized.taskId, payload(unauthorized), signal)).approved, false)
  assert.equal(approvals.length, 0)
  const one = worker(1)
  const send = (phase, status, seq) => teamSession.observe({
    streamId: root, seq, callId: 'bot-wave', kind: 'subagent_update', task: { ...one, phase, status }
  })
  send('awaitingApproval', 'queued', 1)
  assert.equal((await localTeam.handle('subagent.prepare', one.taskId, payload(one), signal)).approved, true)
  assert.equal((await localTeam.handle('subagent.prepare', one.taskId, payload(one), signal)).approved, false)
  assert.equal(approvals.length, 1)
  assert.deepEqual(approvals[0].slice(0,2), ['bot-stream', 'bot:atlas'])
  assert.match(approvals[0][2].detail, /note\.md · 17 B · SHA-256/)
  assert.doesNotMatch(approvals[0][2].phoneReview, /Original content|\/private\//)
  send(undefined, 'running', 2)
  assert.equal(host.controls('bot-stream', one.taskId), true)
  assert.equal(host.controls('chat', one.taskId), false)
  assert.ok(!(await localTeam.handle('subagent.run', one.taskId, {}, signal)).error)
  assert.ok((await localTeam.handle('subagent.run', one.taskId, {}, signal)).error)
  assert.equal((await job.invoked()).length, 1)
  teamSession.finish('partial')
  assert.equal(host.controls('bot-stream', one.taskId), false)
  assert.equal(job.journal.list('bot:atlas', 17)[0].sharedMaxParallel, 4)
  assert.equal(job.journal.list('ordinary', 17).length, 0)
  const scheduled = host.prepare({ ...goal, teamEnabled: true, teamMaxParallel: 1 }, null)
  assert.equal(scheduled.subagents.maxParallel, 1)
  assert.equal(scheduled.openTeam('next').localTeam.proposals, false)
  host.shutdown()
  preferences.mode = 'off'
  assert.equal(host.prepare({ ...goal, teamEnabled: true }, job.workspace, '/team work').openTeam, undefined)
  assert.equal(host.prepare(goal, job.workspace, '加入 Claude Code').openTeam, undefined)
})
