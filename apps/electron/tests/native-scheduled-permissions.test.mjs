// Set WORLDBASE_RUST_HARNESS to a built worldbase-app-server. The provider
// runs on loopback and all commands use synthetic files under a temporary root.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'
import { ipcMain } from 'electron'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { ScheduledTaskPermissions } from '../src/main/scheduler/scheduled-task-permissions.ts'

function provider (calls, errors, receipts) {
  let count = 0
  return http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const id = 'fixture-' + ++count
      const emit = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
        id, object: 'chat.completion.chunk', created: 12345, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }]
      }) + '\n\n')
      if (body.tools?.length) {
        for (const message of body.messages) {
          if (message.role === 'tool') receipts.push(message.content)
        }
        const [name, args] = calls.shift() ?? ['finish_task', {
          task_summary: 'Fixture complete', final_response: 'Fixture complete', status: 'completed'
        }]
        const available = body.tools.map(tool => tool.function.name)
        assert.ok(available.includes(name), `Missing tool ${name} on ${id} (${args.command}), available: ${available}`)
        emit({ role: 'assistant', tool_calls: [{
          index: 0, type: 'function', id: 'call-' + id, function: { name, arguments: JSON.stringify(args) }
        }] }, null)
        emit({}, 'tool_calls')
      } else emit({ role: 'assistant', content: 'Fixture' }, 'stop')
      res.end('data: [DONE]\n\n')
    } catch (error) {
      errors.push(error)
      res.end()
    }
  })
}

test('native schedule.run asks once per command, honors denials, retracts aborted cards and respects auto-approval', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 60_000
}, async t => {
  const env = process.env
  const tmp = process.platform === 'darwin' ? '/private/tmp' : os.tmpdir()
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'wb-schedule-')))
  const work = path.join(root, 'report output')
  const workspace = path.join(root, 'projects')
  const home = path.join(root, 'home')
  const errors = [], calls = [], requests = [], cards = [], chatPrompts = [], receipts = []
  const server = provider(calls, errors, receipts)
  const events = new EventEmitter()
  const relay = new ScheduledTaskPermissions()
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false,
    send (channel, card) {
      assert.equal(channel, 'scheduler:permissionChanged')
      cards.push(card)
    }
  })
  const win = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const answer = (cardId, approved) => events.emit('scheduler:permissionResponse',
    { sender, senderFrame: sender.mainFrame }, { cardId, approved })
  let client
  t.after(() => {
    win.emit('closed')
    delete ipcMain.on
    delete ipcMain.removeListener
    client?.dispose()
    server.closeAllConnections()
    server.close()
    process.env = env
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  for (const method of ['on', 'removeListener']) ipcMain[method] = events[method].bind(events)
  for (const directory of [home, workspace, work]) fs.mkdirSync(directory)
  const contents = 'sample output 5179'
  fs.writeFileSync(path.join(work, 'input.txt'), contents)
  process.env = {
    HOME: home, USERPROFILE: home, PATH: env.PATH, TMPDIR: root, LANG: 'en_US.UTF-8',
    NO_PROXY: 'localhost,127.0.0.1', WORLDBASE_RUST_HARNESS: path.resolve(env.WORLDBASE_RUST_HARNESS)
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  client = new RustHarnessClient({
    workspace, dataDir: path.join(root, 'store'),
    getProviders: () => ({
      activeProviderId: 'local', enabledProviderIds: ['local'], providers: [{
        id: 'local', name: 'fixture', baseUrl, apiKey: 'synthetic', apiProtocol: 'openai-chat',
        activeModel: 'fixture', models: ['fixture'], modelContextWindows: { fixture: 256000 }
      }]
    }),
    onEvent () {},
    onPermissionRequest (request) { chatPrompts.push(request); return false },
    onHostRequest (request) {
      requests.push(request)
      if (request.requestKind === 'scheduler.permission' || request.requestKind === 'scheduler.permissionClosed') {
        if (request.conversationId) return { approved: false }
        return relay.handle(win, request)
      }
      if (request.requestKind === 'scheduler.progress' || request.requestKind === 'scheduler.report') return { success: true }
      return { error: 'Unexpected host request' }
    }
  })
  const until = async (condition, message) => {
    const end = Date.now() + 10_000
    while (!condition() && !errors.length && Date.now() < end) await delay(20)
    if (errors.length) throw errors[0]
    assert.ok(condition(), message + ' ' + JSON.stringify(requests.map(r => [r.requestKind, r.payload.error])))
  }
  const id = 'fixture-report'
  await client.call('schedule.create', {
    id, title: 'Copy fixture', prompt: 'Copy the sample into a report file.',
    schedule: { kind: 'once', runAt: '2099-01-01T09:00:00Z' },
    toolPolicy: 'standard', workspaceRoot: work
  })
  let previousCard
  async function runCommand (mode, args, output, following = []) {
    receipts.length = 0
    for (const input of [args, ...following]) calls.push(['run_shell_command', input])
    const start = cards.length
    const run = await client.call('schedule.run', { id })
    const matching = kind => requests.filter(req => req.requestKind === 'scheduler.' + kind &&
      req.payload.conversationId === run.conversationId)
    const reported = () => matching('report').length > 0
    await until(() => cards.length > start || reported(), mode + ' received neither a card nor a result')
    if (mode === 'auto') {
      assert.equal(cards.length, start)
    } else {
      const card = cards[start]
      assert.ok(card, JSON.stringify(matching('report')))
      if (output) assert.equal(fs.existsSync(output), false)
      assert.equal(card.taskName, 'Copy fixture')
      assert.equal(card.toolName, 'run_shell_command')
      assert.ok(card.argsSummary.includes(args.command))
      if (args.cwd) assert.ok(card.argsSummary.includes(args.cwd), card.argsSummary)
      if (previousCard) answer(previousCard, true)
      assert.equal(cards.length, start + 1)
      previousCard = card.cardId
      if (mode === 'cancel') {
        assert.equal((await client.call('chat.abort', { streamId: run.streamId })).aborted, 1)
        await until(() => cards.at(-1) === null, 'aborting a run did not retract the approval')
        assert.equal(matching('permissionClosed')[0].payload.permissionId, matching('permission')[0].payload.permissionId)
      } else answer(card.cardId, mode === 'allow')
      answer(card.cardId, true)
    }
    await until(reported, mode + ' failed to terminate')
    assert.equal(calls.length, 0)
    const [report] = matching('report')
    assert.equal(report.payload.trigger, 'manual')
    assert.equal(report.payload.scheduleId, id)
    assert.ok(matching('progress').some(req => req.payload.trigger === 'manual' && req.payload.toolName === 'run_shell_command'))
    assert.equal(matching('permission').length, mode === 'auto' ? 0 : 1)
    assert.equal(cards.length, start + (mode === 'auto' ? 0 : 2))
    assert.equal(cards.at(-1), null)
    assert.deepEqual(chatPrompts, [])
    assert.deepEqual(events.eventNames(), [])
    assert.deepEqual(sender.eventNames(), [])
    assert.equal(win.listenerCount('closed'), 0)
    return report.payload
  }

  for (const mode of ['allow', 'deny', 'cancel', 'auto']) {
    if (mode === 'auto') await client.call('schedule.update', { id, toolPolicy: 'autoApprove' })
    const target = mode + '.txt'
    const command = (process.platform === 'win32' ? 'copy' : 'cp') + ' input.txt ' + target
    const output = path.join(work, target)
    const report = await runCommand(mode, { command }, output)
    if (mode === 'allow' || mode === 'auto') {
      assert.equal(fs.readFileSync(output, 'utf8'), contents)
      assert.ok(!report.error, report.error)
    } else assert.equal(fs.existsSync(output), false)
  }

  // The folder is outside both the former working folder and the process
  // workspace. No selected directory or instruction grants access to it.
  const cwd = path.join(root, 'one time source')
  fs.mkdirSync(cwd)
  const file = path.join(cwd, 'input.txt')
  const command = process.platform === 'win32' ? 'more input.txt' : 'awk 1 input.txt'
  await client.call('schedule.update', {
    id, prompt: 'Read the sample once.', workspaceRoot: null, readOnlyWorkspaceRoots: [], toolPolicy: 'standard'
  })
  for (const mode of ['allow', 'deny']) {
    const evidence = mode === 'allow' ? 'unbound-sample-8307' : 'unbound-sample-7963'
    fs.writeFileSync(file, evidence)
    await runCommand(mode, { command, cwd })
    assert.equal(JSON.stringify(receipts).includes(evidence), mode === 'allow', JSON.stringify(receipts))
    if (mode === 'deny') assert.match(JSON.stringify(receipts), /拒绝|denied/i)
    const task = (await client.listSchedules()).find(row => row.id === id)
    assert.equal(task.workspaceRoot, null)
    assert.deepEqual(task.readOnlyWorkspaceRoots, [])
    assert.deepEqual(fs.readdirSync(cwd), ['input.txt'])
    assert.equal(fs.readFileSync(file, 'utf8'), evidence)
  }

  if (process.platform === 'darwin') {
    // Legacy tasks use -C in the saved prompt. The model can equivalently
    // supply cwd. The whole report must work without any access cards.
    const repo = path.join(root, 'daily-token')
    fs.mkdirSync(repo)
    const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Reporter',
      '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
    git('init', '-q', '--template=')
    fs.writeFileSync(path.join(repo, 'sample.txt'), 'submitted-7148\n')
    git('add', 'sample.txt')
    git('commit', '-qm', 'Verified report')
    const hash = git('rev-parse', '--short=8', 'HEAD').trim()
    fs.writeFileSync(path.join(repo, 'sample.txt'), 'working copy\n')
    const log = 'git log --since="yesterday 18:00" --until="now" --pretty=format:"%h|%an|%s|%b" --stat'
    await client.call('schedule.update', {
      id, prompt: '仓库地址：' + repo + '（当前分支）\n用 local_run_command 查询提交，' +
        log.replace('git ', 'git -C ' + repo + ' ') + '。执行 git show <hash> 和 git status --short。',
      workspaceRoot: null, readOnlyWorkspaceRoots: [], toolPolicy: 'autoApprove'
    })
    // Without a selected work folder shell tools initially live in the
    // searchable catalog. Exercise the same discovery step as the desktop.
    calls.push(['search_tools', { source: 'builtin', query: 'run_shell_command' }])
    const result = await runCommand('auto', { command: log, cwd: repo }, undefined, [
      { command: 'git status --short', cwd: repo },
      { command: 'git show ' + hash, cwd: repo },
      { command: 'git -C ' + repo + ' show ' + hash + ' --stat' }
    ])
    assert.ok(!result.error, result.error)
    for (const marker of ['|Reporter|Verified report|', 'M sample.txt', '+submitted-7148', '1 file changed']) {
      assert.ok(receipts.some(content => content.includes(marker)), marker + ' missing from report evidence')
    }
    assert.equal(fs.readFileSync(path.join(repo, 'sample.txt'), 'utf8'), 'working copy\n')
  }
})
