import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as settle } from 'node:timers/promises'
import test from 'node:test'
import { transform } from 'esbuild'
import * as crypto from 'node:crypto'
import * as model from '../src/shared/desktop-notifications.ts'
import * as policy from '../electron/main-process/desktop-policy.ts'
import { DesktopQuickSession } from '../electron/main-process/desktop-quick-chat.ts'
import { DesktopResults } from '../electron/main-process/desktop-results.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'
import { appSettingsTool } from '../electron/main-process/ai/app-settings-tool.ts'

function temporary (t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-receipts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('defaults inherit notification opt-out and do not claim keyboard shortcuts', () => {
  const prefs = policy.desktopPreferences({ shortcut: 'Command+K', quietUntil: Infinity }, false, 'win32')
  assert.deepEqual(prefs, {
    badge: true, tray: true, background: false, notifyWaiting: false,
    notifyFailure: false, quietUntil: 0, shortcut: '', showTitles: false
  })
  assert.equal(policy.validDesktopShortcut('Command+Shift+K', 'darwin'), true)
  for (const key of ['K', 'Shift+K', 'Alt+Alt+T', 'Control+F14', 'Ctrl+X', 'Super+Q']) {
    assert.equal(policy.validDesktopShortcut(key, 'win32'), false)
  }
})

test('only activity metadata is accepted, and notification previews hide raw content', () => {
  const rows = policy.chatActivities([
    { target: { kind: 'studio', id: 'queue' }, title: 'Spoof' },
    { target: { kind: 'bot', id: '1', reportId: 'fake' }, title: 'Bot', prompt: 'secret', attention: 'fake' },
    { target: { kind: 'conversation', id: '' }, title: 'Empty' }
  ])
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].target, { kind: 'bot', id: '1' })
  assert.equal(rows[0].attention, undefined)
  assert.ok(!('prompt' in rows[0]))
  for (const secret of ['https://example.com', 'sudo echo', 'sk-abc', '密码 1234', '/Users/foo', 'x'.repeat(80)]) {
    assert.equal(policy.notificationCopy('failed', true, secret).title, 'WorldBase')
  }
  assert.equal(policy.notificationCopy('waiting', false, 'Release notes').title, 'Release notes')
})

test('an approval, new run and failure from one Bot preserve a single report destination', () => {
  const bot = { kind: 'bot', id: '1' }
  const report = { ...bot, reportId: 'abc' }
  const rows = [
    { target: report, title: 'Bot', unread: true, failed: true, updatedAt: 1 },
    { target: bot, title: 'Bot', attention: 'ask', running: true, updatedAt: 2 },
    { target: { kind: 'group', id: '1' }, mentioned: true },
    { target: { kind: 'conversation', id: '1' }, running: true }
  ]
  assert.deepEqual(model.desktopCounts(rows), { badgeCount: 2, attentionCount: 1, unreadCount: 1, runningCount: 1 })
  const [merged] = model.mergeDesktopActivities(rows.reverse())
  assert.deepEqual(merged.target, report)
  assert.equal(merged.failed, true)
  assert.equal(merged.attention, 'ask')
})

test('receipts restore without text and stale receipts cannot clear the newest generation', t => {
  const dir = temporary(t)
  const results = new DesktopResults(dir)
  const first = { kind: 'report', id: 'job', reportId: 'one' }
  const second = { ...first, reportId: 'two' }
  results.put(first, 'private', true)
  results.put(second, 'private', false)
  results.put({ kind: 'studio', id: 'queue', receiptId: 'gen2' }, 'private', false)
  assert.doesNotMatch(readFileSync(join(dir, 'desktop-unread.json'), 'utf8'), /private|title/)
  const next = new DesktopResults(dir)
  assert.equal(next.rows().length, 2)
  assert.equal(next.read(first), false)
  assert.equal(next.read(second), true)
  assert.equal(next.read({ kind: 'studio', id: 'queue', receiptId: 'gen1' }), false)
  assert.equal(next.read({ kind: 'studio', id: 'queue', receiptId: 'gen2' }), true)
  assert.deepEqual(new DesktopResults(dir).rows(), [])
})

function quickHost (overrides = {}) {
  const calls = [], saved = [], ended = []
  const session = new DesktopQuickSession({
    label: key => key, provider: () => ({ providerId: 'local', model: 'offline' }),
    updated () {}, finished: (c, failed) => ended.push([c.id, failed]),
    save: async c => saved.push(c),
    async * stream (history, options) {
      calls.push({ history, options })
      yield { type: 'token', content: 'discard' }
      yield { type: 'reset' }
      yield { type: 'token', content: 'complete' }
      yield { type: 'done', message: { content: '' } }
    },
    ...overrides
  })
  return { session, saved, calls, ended }
}

test('quick chat validates ownership, isolates tools and history, and saves each turn once', async () => {
  const { session, calls, saved } = quickHost()
  for (const input of [' ', 'X'.repeat(8001), undefined]) assert.throws(() => session.send(input))
  assert.throws(() => session.send('test', 'other-conversation'))
  session.send('hello')
  const { id, turnId } = session.snapshot
  assert.match(id, /^quick-/)
  assert.throws(() => session.send('duplicate', id))
  await settle()
  assert.equal(session.snapshot.running, false)
  const { options } = calls[0]
  assert.equal(options.sideChat, true)
  assert.equal(options.targetProjectId, null)
  assert.equal(options.inheritActiveSkills, false)
  assert.equal(options.computerUseEnabled, false)
  assert.deepEqual(options.allowedMcpServerIds, [])
  assert.deepEqual(options.allowedToolNames, ['__quick_ask_no_tools__'])
  session.send('again', id)
  assert.notEqual(session.snapshot.turnId, turnId)
  await settle()
  assert.deepEqual(calls[1].history.map(m => m.content), ['hello', 'complete', 'again'])
  assert.deepEqual(saved.map(c => c.messages.length), [2, 4])
  session.release(id)
  assert.throws(() => session.send('stale', id))
})

test('failed attempts redact provider errors and retry replaces only the failed turn', async () => {
  let count = 0
  const { session, saved, ended } = quickHost({
    async * stream () {
      if (++count === 2) throw new Error('sk-private')
      yield { type: 'done', message: { content: [{ type: 'text', text: 'ok' }] } }
    }
  })
  session.send('first')
  const { id } = session.snapshot
  await settle()
  session.send('second', id)
  await settle()
  assert.equal(session.snapshot.error, 'failure')
  assert.equal(session.snapshot.messages.at(-1).text, 'second')
  assert.doesNotMatch(JSON.stringify(saved), /sk-private/)
  session.send('edited', id)
  await settle()
  assert.deepEqual(saved.at(-1).messages.map(m => m.content), ['first', 'ok', 'edited', 'ok'])
  assert.deepEqual(ended, [[id, false], [id, true], [id, false]])
})

test('storage errors never create a false unread result, and disposal cancels the stream', async () => {
  const { session, ended } = quickHost({ save: async () => { throw new Error('disk') } })
  session.send('ask')
  await settle()
  assert.equal(session.snapshot.error, 'storage')
  assert.equal(session.snapshot.running, false)
  assert.equal(ended.length, 0)
  const aborted = quickHost()
  aborted.session.send('stop')
  aborted.session.release()
  await settle()
  assert.equal(aborted.saved.length, 0)
  assert.equal(aborted.calls[0].options.abortSignal.aborted, true)
})

test('retry writes the same response to the ordinary conversation store without sending it again', async t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  let writes = 0
  const { session, calls, ended } = quickHost({
    save: async conversation => {
      if (++writes === 1) throw new Error('disk unavailable')
      store.save(conversation)
    }
  })
  session.send('Hello from the tray')
  await settle()
  const { id, turnId } = session.snapshot
  assert.equal(session.snapshot.unsaved, true)
  assert.equal(session.snapshot.messages.at(-1).text, 'complete')
  assert.throws(() => session.send('replace'))
  assert.throws(() => session.send('overwrite', id))
  assert.throws(() => session.retrySave(id, 'stale'))
  session.retrySave(id, turnId)
  assert.throws(() => session.retrySave(id, turnId))
  await settle()
  assert.equal(session.snapshot.unsaved, undefined)
  assert.equal(calls.length, 1)
  assert.deepEqual(ended, [[id, false]])
  assert.equal(store.rename(id, 'User title'), true)
  session.rename(id, 'User title')
  session.send('Follow up', id)
  await settle()
  const reopened = new ChatHistoryStorage(dir)
  assert.equal(reopened.list().length, 1)
  assert.equal(reopened.get(id).title, 'User title')
  assert.deepEqual(reopened.get(id).messages.map(m => m.content), ['Hello from the tray', 'complete', 'Follow up', 'complete'])
})

const source = readFileSync(new URL('../electron/main-process/desktop-service.ts', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'ts', format: 'cjs', target: 'node22' })

// Use real service logic and storage with two distinct Electron sender frames.
function fixture (t, settingsStore) {
  const dir = temporary(t)
  const calls = new Map(), notifications = [], delivered = []
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (name, fn) => calls.set(name, fn), removeHandler: name => calls.delete(name)
  })
  const window = () => {
    const sender = {
      mainFrame: {}, send: (...args) => delivered.push(args),
      isDestroyed: () => false, isLoadingMainFrame: () => false
    }
    return {
      webContents: sender, event: { sender, senderFrame: sender.mainFrame }, focused: false, visible: true,
      isFocused () { return this.focused }, isVisible () { return this.visible }, isDestroyed: () => false
    }
  }
  const main = window(), panel = window()
  const mainState = {
    mainWindow: main,
    chatHistory: { save: async () => {} },
    settingsStore: settingsStore ?? {
      read: () => ({}), write () {}, getAIExecutionPreferences: () => ({ notifyOnTaskComplete: true }),
      getThemePreference: () => 'dark', getThemePalette: () => 'classic', getOnlineGroupMessageReminders: id => id !== 'muted'
    },
    longTermGoalService: { getGoal: id => ({ title: id }) },
    scheduledTaskService: { listReports: () => [], getReport: id => ({ id }) }
  }
  const mocks = {
    'node:crypto': crypto, electron: { app: { getPath: () => dir }, ipcMain },
    '../../src/main/i18n/main-i18n.js': { getMainLocale: () => 'en-US' },
    '../../src/main/notifications.js': {
      focusMainWindow: () => { main.focused = true }, showAppNotification: (...args) => notifications.push(args)
    },
    '../../src/shared/desktop-notifications.js': model,
    './state.js': { mainState },
    './ai/agent-context.js': { resolveProviderConfig: () => ({ providerId: 'local', model: 'offline' }) },
    './ai/selected-execution-engine.js': {
      startSelectedRustHarness: async () => ({
        async * chatStream () { yield { type: 'done', message: { content: 'private answer' } } }
      })
    },
    './desktop-native.js': { DesktopNative: class {
      panel = panel
      setShortcut (key) { return key !== 'Alt+X' }
      show () { panel.visible = true }
      hide () { panel.visible = false }
      update () {}
      dispose () {}
    } },
    './desktop-quick-chat.js': { DesktopQuickSession }, './desktop-results.js': { DesktopResults }, './desktop-policy.js': policy
  }
  const mod = {}
  new Function('module', 'require', code)(mod, id => mocks[id])
  const service = new mod.exports.DesktopService(() => {})
  service.start()
  t.after(() => service.dispose())
  const state = () => calls.get('desktop:state')(main.event)
  const publish = rows => ipcMain.emit('desktop:publish', main.event, rows, null)
  return { service, main, panel, notifications, calls, ipcMain, delivered, state, publish }
}

test('main and quick panel snapshots share palette changes independently of light and dark', t => {
  const store = new SettingsStore(temporary(t))
  store.saveThemePreference('light')
  const { service, state, panel, calls } = fixture(t, store)
  assert.equal(state().themePalette, 'porcelain')
  store.saveThemePalette('tea')
  service.refresh()
  const quickPanel = calls.get('desktop:state')(panel.event)
  assert.equal(quickPanel.theme, 'light')
  assert.equal(quickPanel.themePalette, 'tea')
  assert.equal(state().themePalette, 'tea')
})

test('agent updates pause and resume desktop alerts without re-registering a rejected shortcut', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const store = new SettingsStore(temporary(t))
  store.write({ desktopNotifications: { shortcut: 'Alt+X' } })
  const { service, notifications, state } = fixture(t, store)
  const tool = appSettingsTool(store, undefined, () => service.reloadNotificationPreferences())
  assert.equal((await tool.handler({ action: 'update', updates: { quiet: true, badge: false } })).status, 'complete')
  assert.equal(state().preferences.badge, false)
  assert.equal(state().preferences.shortcut, '')
  service.mention('first', 'First')
  assert.equal(notifications.length, 0)
  await tool.handler({ action: 'update', updates: { quiet: false } })
  service.mention('second', 'Second')
  assert.equal(notifications.length, 1)
})

test('only the right window and frame can publish, open a destination, or set preferences', t => {
  const { main, panel, ipcMain, calls, state, delivered, service } = fixture(t)
  const forged = { ...main.event, senderFrame: {} }
  const row = { target: { kind: 'conversation', id: 'one' }, unread: true, title: 'Hello' }
  assert.throws(() => calls.get('desktop:state')(forged))
  assert.throws(() => calls.get('desktop:send')(main.event, 'bad'))
  assert.throws(() => calls.get('desktop:retrySave')(main.event, '1', 'turn1'))
  assert.throws(() => calls.get('desktop:systemSettings')(panel.event))
  assert.throws(() => calls.get('desktop:configure')(panel.event, { badge: false }))
  assert.throws(() => calls.get('desktop:configure')(main.event, { shortcut: 'Alt+X' }))
  for (const event of [forged, panel.event]) ipcMain.emit('desktop:publish', event, [row])
  assert.equal(state().badgeCount, 0)
  ipcMain.emit('desktop:open', panel.event, row.target)
  ipcMain.emit('desktop:open', panel.event, { kind: 'bot-create', id: 'one', objective: 'forged proposal' })
  assert.equal(delivered.some(([key]) => key === 'desktop:open'), false)
  service.dispose()
  assert.equal(calls.size, 0)
  assert.equal(ipcMain.eventNames().length, 0)
})

test('only the visible panel can acknowledge its exact latest turn, and main snapshots omit reply text', async t => {
  const { panel, state, ipcMain, calls, main } = fixture(t)
  const send = (prompt, id) => calls.get('desktop:send')(panel.event, prompt, id)
  const read = chat => ipcMain.emit('desktop:read', panel.event, chat.id, chat.turnId)
  send('first')
  await settle()
  const first = calls.get('desktop:state')(panel.event).quick
  assert.equal(first.messages.at(-1).text, 'private answer')
  assert.equal(state().quick, undefined)
  assert.doesNotMatch(JSON.stringify(state()), /private answer/)
  send('second', first.id)
  await settle()
  const second = calls.get('desktop:state')(panel.event).quick
  read(first)
  assert.equal(state().badgeCount, 1)
  panel.visible = false
  read(second)
  assert.equal(state().badgeCount, 1)
  assert.throws(() => send('hidden', second.id))
  panel.visible = true
  read(second)
  assert.equal(state().badgeCount, 0)
  ipcMain.emit('desktop:open', panel.event, { kind: 'conversation', id: second.id })
  assert.equal(main.focused, true)
  panel.visible = true
  assert.throws(() => send('stale continuation', second.id))
})

test('historical rows, muted mentions, foreground activity and a quiet hour do not replay alerts', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
  const { service, main, panel, notifications, calls, publish, state } = fixture(t)
  const waiting = { target: { kind: 'bot', id: '1' }, title: 'private', attention: 'auth' }
  const muted = { target: { kind: 'group', id: 'muted' }, title: 'Muted', mentioned: true }
  publish([waiting, muted])
  assert.equal(state().badgeCount, 1)
  service.mention('muted', 'Muted')
  assert.equal(notifications.length, 0)
  service.mention('group', 'Group')
  service.mention('group', 'Group')
  assert.equal(notifications.length, 1)
  publish([])
  publish([waiting])
  publish([waiting])
  assert.equal(notifications.length, 2)
  assert.equal(notifications[1][0], 'WorldBase')
  main.focused = true
  publish([])
  publish([waiting])
  assert.equal(notifications.length, 2)
  main.focused = false
  calls.get('desktop:configure')(panel.event, { quietUntil: Date.now() + 3600000, badge: false })
  service.studioJob('image1', 'running')
  service.studioJob('image1', 'success')
  assert.equal(state().badgeCount, 2)
  assert.equal(state().preferences.badge, true)
  t.mock.timers.tick(3605000)
  assert.equal(notifications.length, 2)
})

test('background completions are batched and exact, focused report receipts prevent stale clears', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { service, main, notifications, ipcMain, state } = fixture(t)
  const report = { taskId: 'task', taskTitle: 'Task', status: 'running', progress: [], id: 'r1' }
  service.reportsChanged([report])
  assert.equal(state().runningCount, 1)
  assert.equal(state().badgeCount, 0)
  const result = { ...report, status: 'completed' }
  service.reportsChanged([result])
  service.reportEnded(result)
  service.studioJob('video', 'running')
  service.studioJob('video', 'error')
  service.studioJob('video', 'success')
  t.mock.timers.tick(1201)
  assert.equal(state().badgeCount, 2)
  assert.equal(notifications.length, 1)
  assert.match(notifications[0][1], /Several/)
  const view = target => ipcMain.emit('desktop:viewed', main.event, target)
  const old = { kind: 'report', id: 'task', reportId: 'r1' }
  view(old)
  assert.equal(state().badgeCount, 2)
  main.focused = true
  const current = { ...result, id: 'r2' }
  service.reportsChanged([current, result])
  service.reportEnded(current)
  view(old)
  assert.equal(state().badgeCount, 2)
  view({ ...old, reportId: 'r2' })
  view(state().rows[0].target)
  assert.equal(state().badgeCount, 0)
  t.mock.timers.tick(1201)
  assert.equal(notifications.length, 1)
})

test('Bot action opens first and clearing it reveals the matching unread report', t => {
  const { service, panel, ipcMain, state, publish, delivered } = fixture(t)
  const bot = { kind: 'bot', id: 'helper' }
  const result = { id: 'r1', taskTitle: 'Bot', taskId: 'task_goal_1', status: 'failed' }
  publish([{ target: bot, title: 'Helper', attention: 'auth' }])
  service.reportEnded(result, bot.id)
  assert.equal(state().badgeCount, 1)
  const open = () => ipcMain.emit('desktop:open', panel.event, state().rows[0].target)
  open()
  assert.deepEqual(delivered.at(-1), ['desktop:open', bot])
  publish([])
  assert.equal(state().unreadCount, 1)
  open()
  assert.deepEqual(delivered.at(-1), ['scheduler:reportRequested', { id: 'r1' }])
})
