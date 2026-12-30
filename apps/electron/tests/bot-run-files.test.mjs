import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'
import { createBotCapabilities } from '../src/main/long-term-goals/bot-capabilities.ts'
import { BotRunFiles, normalizeBotOutputs } from '../src/main/long-term-goals/bot-run-files.ts'
import { ensureBotWorkspace } from '../src/main/long-term-goals/bot-workspace-fs.ts'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { BOT_RUN_CANCELLED, ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'

const done = { type: 'done', message: { role: 'assistant', content: 'Done' } }
const base = { title: 'Files', objective: 'Write reports', schedule: { kind: 'interval', everyMinutes: 30 } }
function temp (t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-outputs-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function eventually (fn) {
  for (let i = 0; i < 200; i++) {
    const value = fn()
    if (value) return value
    await delay(5)
  }
  assert.fail('No terminal record')
}

function services (t, root, execute, resolveBotProjectRoot) {
  let bot
  const aiEngine = {
    getAvailableTools: () => [],
    async *chatStream (_messages, _progress, options) { yield * execute(options.workspaceRoot) }
  }
  const scheduler = new ScheduledTaskService({
    aiEngine, store: new ScheduledTaskStore(root), resolveBotProjectRoot,
    resolveTaskPrompt: task => bot.resolveScheduledTaskPrompt(task),
    resolveTaskOptions: (task, signal) => bot.resolveScheduledTaskOptions(task, signal),
    shouldNotifyReport: () => false,
    onReportsChanged: () => queueMicrotask(() => bot.reconcileScheduledReports(scheduler.listAllReports()))
  })
  scheduler.retireNodeLoop()
  scheduler.start()
  t.after(() => scheduler.dispose())
  bot = new LongTermGoalService({
    aiEngine, store: new LongTermGoalStore(root), userDataPath: root, resolveBotProjectRoot,
    scheduledTaskService: scheduler,
    buildBotCapabilities: createBotCapabilities({ registry: {}, userDataPath: root, webPolicy: '' })
  })
  bot.start()
  async function run (goalId) {
    const report = bot.runGoalNow(goalId)
    return eventually(() => bot.getSnapshot(goalId).runs.find(item => item.scheduledReportId === report.id && item.finishedAt))
  }
  return { bot, scheduler, run }
}

test('scheduled shell outputs survive restarts and retain distinct versions when overwritten', async t => {
  const root = temp(t)
  let n = 0
  const { bot, run } = services(t, root, async function * (workspace) {
    yield { type: 'tool_start', name: 'run_shell_command' }
    fs.mkdirSync(path.join(workspace, 'new'), { recursive: true })
    if (++n < 3) fs.writeFileSync(path.join(workspace, 'new', '日报 1.md'), 'v' + n)
    fs.readFileSync(path.join(workspace, 'input.txt'))
    yield { type: 'tool_end', name: 'run_shell_command' }
    yield done
  })
  const { id } = bot.saveGoal(base)
  const workspace = ensureBotWorkspace(root, id)
  fs.writeFileSync(path.join(workspace, 'input.txt'), 'old')
  const first = await run(id)
  const second = await run(id)
  const third = await run(id)
  assert.deepEqual(first.outputFiles.map(file => file.path), ['new/日报 1.md'])
  assert.equal(first.outputFiles[0].size, 2)
  assert.equal(fs.readFileSync(first.outputFiles[0].snapshotPath, 'utf8'), 'v1')
  assert.equal(fs.readFileSync(second.outputFiles[0].snapshotPath, 'utf8'), 'v2')
  assert.deepEqual(third.outputFiles, [])
  const stored = new LongTermGoalStore(root).getSnapshot().runs.find(item => item.id === first.id)
  assert.deepEqual(stored.outputFiles, first.outputFiles)
  assert.deepEqual(new ScheduledTaskStore(root).getReports().find(item => item.id === second.scheduledReportId).outputFiles, second.outputFiles)
  bot.deleteGoal(id)
  await eventually(() => !fs.existsSync(first.outputFiles[0].snapshotPath))
  assert.ok(fs.existsSync(path.join(workspace, 'new', '日报 1.md')))
})

test('foreground replies remember only actual authorized project and extra folder writes', async t => {
  const root = temp(t)
  const [project, extra, unrelated] = ['project', 'extra', 'unrelated'].map(folder => {
    const dir = path.join(root, folder)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'old.md'), 'old')
    return dir
  })
  const { bot } = services(t, root, async function * (workspace) {
    fs.writeFileSync(path.join(workspace, 'answer.txt'), 'answer')
    for (const dir of [project, extra, unrelated, extra]) {
      const filePath = path.join(dir, 'out.md')
      fs.writeFileSync(filePath, 'updated')
      yield { type: 'file_preview_start', filePath }
      yield { type: 'file_preview_end', filePath }
    }
    yield done
  }, id => id === 'p' ? project : undefined)
  const { id } = bot.saveGoal({ ...base, targetProjectIds: ['p'], extraWorkspaceFolders: [{ path: extra, mode: 'read-write' }] })
  const { assistantTurn } = await bot.appendGoalMessage(id, 'Write now')
  assert.deepEqual(assistantTurn.outputFiles.map(file => file.path), [path.join(project, 'out.md'), path.join(extra, 'out.md'), 'answer.txt'])
  assert.ok(assistantTurn.outputFiles.slice(0, 2).every(file => !file.snapshotPath))
  assert.ok(assistantTurn.outputFiles[2].snapshotPath)
  const restored = new LongTermGoalStore(root).getSnapshot().conversations.find(turn => turn.id === assistantTurn.id)
  assert.deepEqual(restored.outputFiles, assistantTurn.outputFiles)
})

test('failed and cancelled runs keep their partial files exactly once', async t => {
  const root = temp(t)
  let n = 0
  const reached = Promise.withResolvers()
  const { bot, run } = services(t, root, async function * (workspace) {
    fs.writeFileSync(path.join(workspace, ++n + '.txt'), 'partial')
    if (n === 1) throw new Error('test failure')
    reached.resolve()
    await new Promise(() => {})
  })
  const { id } = bot.saveGoal(base)
  const failed = await run(id)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.outputFiles.map(file => file.path), ['1.txt'])
  const report = bot.runGoalNow(id)
  await reached.promise
  bot.setGoalStatus(id, 'paused')
  const stopped = await eventually(() => bot.getSnapshot(id).runs.find(item => item.scheduledReportId === report.id && item.outputFiles))
  assert.equal(stopped.error, BOT_RUN_CANCELLED)
  assert.deepEqual(stopped.outputFiles.map(file => file.path), ['2.txt'])
  assert.equal(bot.getSnapshot(id).runs.length, 2)
  assert.equal(bot.getGoal(id).status, 'paused')
})

test('no snapshots for oversized outputs or symlinks and no inventory of deleted, cached or unrelated files', async t => {
  const root = temp(t)
  const workspaceRoot = ensureBotWorkspace(root, 'a')
  const other = ensureBotWorkspace(root, 'b')
  const signal = new AbortController().signal
  const files = new BotRunFiles()
  fs.writeFileSync(path.join(workspaceRoot, 'removed'), 'old')
  await files.start({ hostConversationId: 'bot:a', workspaceRoot }, signal)
  fs.unlinkSync(path.join(workspaceRoot, 'removed'))
  const outside = path.join(other, 'outside')
  fs.writeFileSync(outside, 'sensitive')
  if (process.platform !== 'win32') {
    fs.symlinkSync(outside, path.join(workspaceRoot, 'link'))
    fs.symlinkSync(other, path.join(workspaceRoot, 'alias'))
    files.record({ type: 'file_preview_end', filePath: path.join(workspaceRoot, 'alias', 'outside') })
  }
  fs.mkdirSync(path.join(workspaceRoot, 'node_modules'))
  fs.writeFileSync(path.join(workspaceRoot, 'node_modules', 'package.js'), 'cache')
  fs.writeFileSync(path.join(workspaceRoot, 'large.bin'), '')
  fs.truncateSync(path.join(workspaceRoot, 'large.bin'), 9 * 1024 * 1024)
  const { outputFiles } = await files.finish(signal)
  assert.deepEqual(outputFiles.map(file => file.path), ['large.bin'])
  assert.equal(outputFiles[0].snapshotPath, undefined)
})

test('history has bounded retention, untrusted redirects cannot capture copies', async t => {
  const root = temp(t)
  const workspaceRoot = ensureBotWorkspace(root, 'a')
  const signal = new AbortController().signal
  const history = path.join(root, 'bot-output-history')
  const write = async n => {
    const files = new BotRunFiles()
    await files.start({ hostConversationId: 'bot:a', workspaceRoot }, signal)
    fs.writeFileSync(path.join(workspaceRoot, 'result.md'), String(n).repeat(n))
    return (await files.finish(signal)).outputFiles[0]
  }
  if (process.platform !== 'win32') {
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, history)
    assert.equal((await write(1)).snapshotPath, undefined)
    assert.deepEqual(fs.readdirSync(outside), [])
    fs.unlinkSync(history)
  }
  for (let i = 2; i <= 20; i++) assert.ok((await write(i)).snapshotPath)
  assert.equal(fs.readdirSync(path.join(history, 'a')).length, 16)
})

test('a scheduled export retains all 512 paths and 32 snapshots in both stores after restart', async t => {
  const root = temp(t)
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const external = Array.from({ length: 260 }, (_, i) => path.join(project, 'result-' + i + '.csv'))
  const local = Array.from({ length: 252 }, (_, i) => '报告-' + i + '.md')
  const { bot, run } = services(t, root, async function * (workspace) {
    for (const file of external) fs.writeFileSync(file, 'csv')
    for (const file of local) fs.writeFileSync(path.join(workspace, file), 'md')
    // Repeated cumulative receipts must not crowd out later writes.
    for (let i = 0; i < 16; i++) yield { type: 'coding_status', status: { changedFiles: external.slice(0, 240) } }
    for (const filePath of external.slice(240)) yield { type: 'file_preview_end', filePath }
    yield done
  }, id => id === 'p' ? project : undefined)
  const { id } = bot.saveGoal({ ...base, targetProjectIds: ['p'] })
  const result = await run(id)
  assert.equal(result.outputFiles.length, 512)
  assert.deepEqual(result.outputFiles.map(file => file.path).sort(), [...external, ...local].sort())
  assert.equal(result.outputFilesTruncated, undefined)
  assert.equal(result.outputFiles.filter(file => file.snapshotPath).length, 32)
  assert.ok(result.outputFiles.every(file => !file.snapshotPath || !path.isAbsolute(file.path)))
  for (const restored of [
    new LongTermGoalStore(root).getSnapshot().runs.find(item => item.id === result.id),
    new ScheduledTaskStore(root).getReports().find(item => item.id === result.scheduledReportId)
  ]) {
    assert.deepEqual(restored.outputFiles, result.outputFiles)
    assert.equal(restored.outputFilesTruncated, undefined)
  }
})

test('the UTF-8 budget counts escaped paths, snapshot paths and metadata and is stable across reloads', () => {
  const outputFiles = Array.from({ length: 1600 }, (_, i) => {
    const file = '季度报告'.repeat(16) + '"' + i + '.csv'
    const snapshotPath = path.resolve('bot-output-history', 'a', '1234567890123-abcdef', file)
    return { path: file, size: 123456, mtimeMs: 1234567890123.25, ...(i < 32 && { snapshotPath }) }
  })
  const result = normalizeBotOutputs({ outputFiles })
  assert.equal(result.outputFilesTruncated, true)
  assert.ok(result.outputFiles.length > 512)
  assert.ok(Buffer.byteLength(JSON.stringify(result.outputFiles)) <= 256 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(outputFiles.slice(0, result.outputFiles.length + 1))) > 256 * 1024)
  assert.deepEqual(normalizeBotOutputs(result), result)
  assert.equal(normalizeBotOutputs({ outputFiles: result.outputFiles }).outputFilesTruncated, undefined)
})

test('only distinct authorized receipts can spend the bounded external file lookup budget', async t => {
  const root = temp(t)
  const workspaceRoot = ensureBotWorkspace(root, 'a')
  const allowed = path.join(root, 'project')
  fs.mkdirSync(allowed)
  const files = new BotRunFiles()
  const signal = new AbortController().signal
  await files.start({ hostConversationId: 'bot:a', workspaceRoot, additionalWorkspaceRoots: [allowed] }, signal)
  const paths = Array.from({ length: 500 }, (_, i) => path.join(allowed, '资料'.repeat(150) + i))
  const unrelated = paths.map(file => path.join(root, 'unrelated', path.basename(file)))
  files.record({ type: 'coding_status', status: { changedFiles: [...unrelated, ...paths, ...paths] } })
  const lstat = t.mock.method(fs.promises, 'lstat', async () => ({ isFile: () => false }))
  const result = await files.finish(signal)
  const checked = lstat.mock.calls.map(call => call.arguments[0])
  assert.ok(checked.length > 128 && checked.length < paths.length)
  assert.deepEqual(checked, paths.slice(0, checked.length))
  assert.deepEqual(result, { outputFiles: [], outputFilesTruncated: true })
})

test('partial directory inventories keep all verified changes below the byte budget and flag an incomplete scan', async t => {
  const root = temp(t)
  const workspaceRoot = ensureBotWorkspace(root, 'a')
  const signal = new AbortController().signal
  fs.mkdirSync(path.join(workspaceRoot, 'deep/'.repeat(13)), { recursive: true })
  fs.writeFileSync(path.join(workspaceRoot, 'old.md'), 'old')
  const files = new BotRunFiles()
  await files.start({ hostConversationId: 'bot:a', workspaceRoot }, signal)
  for (let n = 0; n < 260; n++) fs.writeFileSync(path.join(workspaceRoot, n + '.txt'), 'new')
  const result = await files.finish(signal)
  assert.equal(result.outputFilesTruncated, true)
  assert.equal(result.outputFiles.length, 260)
  assert.equal(result.outputFiles.filter(file => file.snapshotPath).length, 32)
  assert.ok(result.outputFiles.every(file => file.path !== 'old.md'))
})
