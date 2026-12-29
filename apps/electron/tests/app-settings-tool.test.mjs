import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { appSettingsTool } from '../electron/main-process/ai/app-settings-tool.ts'
import { allowedDesktopTool } from '../electron/main-process/ai/conversation-tool.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'

function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-app-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new SettingsStore(root)
  store.write({
    apiKey: 'secret-api-key',
    mcpServers: [{ env: { TOKEN: 'secret-token' } }],
    authMode: 'strict',
    aiExecutionPreferences: { enableAiLogging: true, notifyOnTaskComplete: true, subagents: { mode: 'team', maxParallel: 7 } },
    desktopNotifications: { showTitles: true, shortcut: 'Control+Alt+P', background: true },
    chatFontPreferences: { fontSize: 18, fontFamily: 'PingFang SC' }
  })
  const controller = new AbortController()
  const publish = t.mock.fn()
  const tool = appSettingsTool(store, controller.signal, publish)
  return { root, store, publish, controller, tool, update: updates => tool.handler({ action: 'update', updates }) }
}

test('desktop preferences respect explicit tool policies and only project editable preferences', async t => {
  const { tool, publish } = fixture(t)
  const { name, parameters } = tool.definition
  assert.equal(name, 'manage_app_settings')
  for (const [allowedToolNames, deniedToolNames, enabled] of [
    [[], [], true], [[name], [], true], [['manage_providers'], [], false], [[name], [name], false]
  ]) assert.equal(allowedDesktopTool({ allowedToolNames, deniedToolNames }, name), enabled)
  const result = await tool.handler({ action: 'list' })
  assert.equal(result.status, 'ok')
  assert.deepEqual(Object.keys(result.settings).sort(), Object.keys(parameters.properties.updates.properties).sort())
  assert.equal(result.settings.fontFamily, 'PingFang SC')
  assert.equal(result.settings.subagentMode, 'team')
  assert.doesNotMatch(JSON.stringify(result), /secret|apiKey|mcpServers|authMode|Logging|shortcut|background|showTitles/)
  assert.equal(publish.mock.callCount(), 0)
})

test('one validated desktop edit survives restarts, preserves unrelated state and refreshes once', async t => {
  const { root, store, publish, update } = fixture(t)
  const write = t.mock.method(store, 'write')
  const changes = {
    theme: 'dark', language: 'zh-CN', fontSize: 22, fontFamily: '霞鹜文楷',
    notifyOnTaskComplete: false, notifyFailure: false, badge: false, tray: false, quiet: true,
    subagentMode: 'parallel', maxParallel: 8, sharedMaxParallel: 12
  }
  const before = Date.now()
  const result = await update(changes)
  assert.equal(result.status, 'complete')
  assert.equal(result.changes, Object.keys(changes).length)
  assert.deepEqual(result.settings, { ...changes, notifyWaiting: true })
  assert.doesNotMatch(JSON.stringify(result), /secret|apiKey|mcpServers|authMode|Logging|shortcut|background|showTitles/)
  const saved = new SettingsStore(root)
  assert.equal(saved.getThemePreference(), 'dark')
  assert.equal(saved.getLanguagePreference(), 'zh-CN')
  assert.deepEqual(saved.getChatFontPreferences(), { fontSize: 22, fontFamily: '霞鹜文楷' })
  assert.deepEqual(saved.getAIExecutionPreferences(), {
    enableAiLogging: true, notifyOnTaskComplete: false, subagents: { mode: 'parallel', maxParallel: 8, sharedMaxParallel: 12 }
  })
  const { desktopNotifications, apiKey, authMode } = saved.read()
  assert.equal(apiKey, 'secret-api-key')
  assert.equal(authMode, 'strict')
  assert.equal(desktopNotifications.shortcut, 'Control+Alt+P')
  assert.equal(desktopNotifications.showTitles, true)
  assert.equal(desktopNotifications.background, true)
  assert.equal(desktopNotifications.notifyWaiting, true)
  assert.ok(desktopNotifications.quietUntil >= before + 3_600_000 && desktopNotifications.quietUntil <= Date.now() + 3_600_000)
  assert.equal((await update(changes)).status, 'no_changes')
  assert.equal(write.mock.callCount(), 1)
  assert.equal(publish.mock.callCount(), 1)
  await update({ sharedMaxParallel: null, quiet: false, fontFamily: '' })
  assert.deepEqual(store.getAIExecutionPreferences().subagents, { mode: 'parallel', maxParallel: 8 })
  assert.equal(store.read().desktopNotifications.quietUntil, 0)
  assert.deepEqual(store.getChatFontPreferences(), { fontSize: 22, fontFamily: '' })
})

test('invalid, privileged and cancelled desktop edits never write or refresh', async t => {
  const { store, tool, controller, publish, update } = fixture(t)
  const original = structuredClone(store.read())
  for (const changes of [
    null, [], {}, { ...JSON.parse('{"__proto__":{"authMode":"auto"}}') }, { constructor: 'test' },
    { theme: 'dark', authMode: 'auto' }, { enableAiLogging: false }, { privacyRedaction: false },
    { shortcut: 'Control+Z' }, { showTitles: true }, { notifications: {} }, { apiKey: 'private' },
    { quiet: 'true' }, { language: 'en' }, { theme: 'black' }, { subagentMode: 'live' },
    { fontSize: 25 }, { fontSize: 15.5 }, { fontFamily: 'name"; background: url(x)' },
    { maxParallel: 0 }, { maxParallel: 2.5 }, { sharedMaxParallel: 256 }, { sharedMaxParallel: false }
  ]) assert.equal((await update(changes)).status, 'invalid_arguments', JSON.stringify(changes))
  assert.equal((await tool.handler({ action: 'list', updates: { tray: false } })).status, 'invalid_arguments')
  assert.equal((await tool.handler({ action: 'update', updates: { tray: false }, secret: true })).status, 'invalid_arguments')
  controller.abort()
  assert.equal((await update({ language: 'en-US' })).status, 'cancelled')
  assert.deepEqual(store.read(), original)
  assert.equal(publish.mock.callCount(), 0)
})

test('desktop preference failures report whether the change was saved without exposing host errors', async t => {
  const { store, publish, update } = fixture(t)
  const fail = () => { throw new Error('private host detail') }
  const failure = await appSettingsTool(store, undefined, fail).handler({ action: 'update', updates: { theme: 'dark' } })
  assert.equal(failure.status, 'refresh_failed')
  assert.equal(store.getThemePreference(), 'dark')
  t.mock.method(store, 'write', fail)
  const result = await update({ theme: 'light' })
  assert.equal(result.status, 'save_failed')
  assert.equal(store.getThemePreference(), 'dark')
  assert.equal(publish.mock.callCount(), 0)
  assert.doesNotMatch(JSON.stringify([failure, result]), /private host detail/)
})
