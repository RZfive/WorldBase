import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { useCliInstall } from '../src/renderer/components/settings/use-cli-install.ts'
import { messages } from '../src/locales/index.ts'
import { applyThemePalette, initializeAppearance, watchThemePalette } from '../src/renderer/utils/theme.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

// Vite accepts directory imports for the renderer's i18n utilities.
register('data:text/javascript,' + encodeURIComponent(`
  export function resolve (specifier, context, next) {
    return next(specifier.endsWith('/locales') ? specifier + '/index.ts' : specifier, context)
  }
`))
const GeneralSettingsPanel = await loadSetupComponent(new URL('../src/renderer/components/settings/GeneralSettingsPanel.vue', import.meta.url))
const TaskSettingsPanel = await loadSetupComponent(new URL('../src/renderer/components/settings/TaskSettingsPanel.vue', import.meta.url))
const CliInstallFixture = { setup: () => useCliInstall(), render: () => null }
const RecentRedactions = await loadSetupComponent(new URL('../src/renderer/components/settings/RecentRedactions.vue', import.meta.url))
const copy = messages['zh-CN'].settings.general

const cliState = { path: '/home/test/.worldbase/bin/worldbase', installed: false, managed: false, available: true, pathReady: false }

test('the desktop CLI checkbox waits for the installer and locks out duplicate requests and focus refreshes', async t => {
  const fixture = rendererFixture(t)
  let finish
  const read = t.mock.fn(async () => cliState)
  const write = t.mock.fn(() => new Promise(resolve => { finish = resolve }))
  fixture.window.electronAPI = { getCliInstallStatus: read, setCliInstalled: write }
  const { state, app } = fixture.mount(CliInstallFixture)
  await flush()
  assert.equal(state.state, 'absent')
  assert.equal(write.mock.callCount(), 0)
  const installing = state.update(true)
  assert.equal(state.state, 'installing')
  assert.equal(state.canToggle, false)
  await state.update(true)
  fixture.window.dispatchEvent({ type: 'focus' })
  assert.equal(read.mock.callCount(), 1)
  finish({ ...cliState, managed: true, installed: true })
  await installing
  assert.equal(state.state, 'pending')
  assert.equal(state.directory, '/home/test/.worldbase/bin')
  const removing = state.update(false)
  finish(cliState)
  await removing
  assert.equal(state.state, 'absent')
  assert.deepEqual(write.mock.calls.map(call => call.arguments[0]), [true, false])
  app.unmount()
  fixture.window.dispatchEvent({ type: 'focus' })
  assert.equal(read.mock.callCount(), 1)
})

test('a CLI installed outside the app is never replaced or removed, even when found after refocus', async t => {
  const fixture = rendererFixture(t)
  let snapshot = { ...cliState, available: false }
  const write = t.mock.fn(async () => cliState)
  fixture.window.electronAPI = { getCliInstallStatus: async () => snapshot, setCliInstalled: write }
  const { state } = fixture.mount(CliInstallFixture)
  await flush()
  assert.equal(state.state, 'unavailable')
  await state.update(true)
  snapshot = { ...cliState, installed: true, conflict: '/usr/bin/worldbase' }
  fixture.window.dispatchEvent({ type: 'focus' })
  await flush()
  assert.equal(state.state, 'external')
  await state.update(false)
  await state.update(true)
  assert.equal(write.mock.callCount(), 0)
  snapshot = { ...snapshot, managed: true, available: false }
  await state.update()
  assert.equal(state.state, 'conflict')
  assert.equal(state.canToggle, true)
  await state.update(false)
  assert.equal(write.mock.callCount(), 1)
})

test('an unknown CLI install outcome requires a fresh check before any further mutation', async t => {
  const fixture = rendererFixture(t)
  const write = t.mock.fn(async () => { throw new Error('IPC failure') })
  fixture.window.electronAPI = { setCliInstalled: write }
  const { state } = fixture.mount(CliInstallFixture)
  await flush()
  assert.equal(state.failure, 'checkFailed')
  fixture.window.electronAPI.getCliInstallStatus = async () => cliState
  await state.update()
  await state.update(true)
  assert.equal(state.failure, 'changeFailed')
  assert.equal(state.canToggle, false)
  await state.update(false)
  assert.equal(write.mock.callCount(), 1)
  fixture.window.electronAPI.getCliInstallStatus = async () => ({
    ...cliState, installed: true, managed: true, path: 'C:\\Users\\test\\.worldbase\\bin\\worldbase.exe'
  })
  await state.update()
  assert.equal(state.failure, '')
  assert.equal(state.directory, 'C:\\Users\\test\\.worldbase\\bin')
})

async function mountGeneral (t, api = {}, props = {}) {
  const fixture = rendererFixture(t)
  fixture.document.documentElement = { dataset: {}, style: { setProperty (key, value) { this[key] = value } } }
  fixture.window.matchMedia = () => ({ matches: false, addEventListener () {}, removeEventListener () {} })
  fixture.window.setTimeout = () => 0
  fixture.window.electronAPI = {
    getLocalePreference: async () => 'en-US',
    getChatFontPreferences: async () => ({ fontFamily: 'PingFang SC', fontSize: 17 }),
    getAIExecutionPreferences: async () => ({ notifyOnTaskComplete: false }),
    getPrivacyRedaction: async () => ({ enabled: false, fields: ['email'] }),
    ...api,
  }
  const mounted = fixture.mount(GeneralSettingsPanel, props)
  await flush()
  return { ...fixture, ...mounted }
}

test('general settings shows live values without opening or changing the individual preferences', async t => {
  const calls = []
  const writes = []
  const { state, props } = await mountGeneral(t, {
    getCliInstallStatus: async () => cliState,
    getComputerUsePermissions: () => calls.push('probe'),
    exportAppConfig: () => calls.push('export'),
    importAppConfig: () => calls.push('import'),
    saveAIExecutionPreferences: values => writes.push(values),
  }, { section: 'language', onSectionChange: value => calls.push(value) })
  assert.equal(state.activeSectionId, 'language')
  assert.equal(state.sectionSummaries.cli, copy.cli.absent)
  assert.equal(state.sectionSummaries.appearance, `${copy.appearance.themeSystem} · ${copy.appearance.palettes.porcelain}`)
  assert.ok(state.sectionHint('appearance').includes(copy.appearance.statusLight))
  assert.equal(state.sectionSummaries.font, '苹方 · 17px')
  assert.equal(state.sectionSummaries.language, copy.language.enUS)
  assert.equal('execution' in state.sectionSummaries, false)
  state.selectSection('transfer')
  state.selectSection('transfer')
  state.selectSection('invalid')
  props.section = 'font'
  await flush()
  assert.deepEqual(calls, ['transfer'])
  assert.deepEqual(writes, [])
  assert.equal(state.activeSectionId, 'font')
})

test('task settings refresh from app preferences and unsubscribe on exit', async t => {
  let refresh
  const unsubscribe = t.mock.fn()
  const { state, app, window } = await mountTasks(t, {
    onAppPreferencesChanged: callback => { refresh = callback; return unsubscribe }
  })
  window.electronAPI.getAIExecutionPreferences = async () => ({
    notifyOnTaskComplete: true, subagents: { mode: 'team', maxParallel: 6 }
  })
  await refresh()
  assert.equal(state.subagents.maxParallel, 6)
  assert.equal(state.executionPreferences.notifyOnTaskComplete, true)
  app.unmount()
  assert.equal(unsubscribe.mock.callCount(), 1)
})

test('theme palettes apply immediately, roll back on failure, and follow newer window changes', async t => {
  let finish
  let notify
  let resolveRead
  const unsubscribe = t.mock.fn()
  const save = t.mock.fn(() => new Promise(resolve => { finish = resolve }))
  const { state, window, document } = await mountGeneral(t, {
    getThemePalette: () => new Promise(resolve => { resolveRead = resolve }),
    onThemePaletteChanged: fn => { notify = fn; return unsubscribe },
    saveThemePalette: save
  })
  const cache = new Map()
  window.localStorage = { getItem: key => cache.get(key), setItem: (key, value) => cache.set(key, value) }
  initializeAppearance()
  const root = document.documentElement
  assert.equal(root.dataset.palette, 'porcelain')
  const stop = watchThemePalette()
  notify('classic')
  resolveRead('pine')
  await flush()
  assert.equal(state.themePalette, 'classic', 'stale startup read cannot undo a broadcast')
  const saving = state.selectPalette('tea')
  assert.equal(root.dataset.palette, 'tea')
  await state.selectPalette('pine')
  assert.equal(save.mock.callCount(), 1)
  finish({ success: false })
  await saving
  assert.equal(state.feedback, copy.appearance.paletteSaveFailed)
  assert.equal(root.dataset.palette, 'classic')
  const second = state.selectPalette('pine')
  notify('tea')
  finish({ success: false })
  await second
  assert.equal(state.themePalette, 'tea')
  root.dataset.palette = ''
  initializeAppearance()
  assert.equal(root.dataset.palette, 'tea')
  await state.selectTheme('dark')
  assert.equal(root.dataset.palette, 'tea')
  assert.equal(root.dataset.theme, 'dark')
  stop()
  assert.equal(unsubscribe.mock.callCount(), 1)
  applyThemePalette('porcelain')
})

test('agent preference updates refresh an open panel without writing back and detach on close', async t => {
  let refresh
  const unsubscribe = t.mock.fn()
  const save = t.mock.fn()
  const { state, window, app, document } = await mountGeneral(t, {
    onAppPreferencesChanged: callback => { refresh = callback; return unsubscribe },
    saveAIExecutionPreferences: save
  })
  Object.assign(window.electronAPI, {
    getThemePreference: async () => 'dark',
    getLocalePreference: async () => 'zh-CN',
    getChatFontPreferences: async () => ({ fontSize: 19, fontFamily: '' }),
  })
  await refresh()
  assert.equal(state.themePreference, 'dark')
  assert.equal(state.languagePreference, 'zh-CN')
  assert.equal(state.chatFontPreferences.fontSize, 19)
  assert.equal(document.documentElement.style['--chat-font-size'], '19px')
  assert.equal(save.mock.callCount(), 0)
  app.unmount()
  assert.equal(unsubscribe.mock.callCount(), 1)
})

test('the logging toggle preserves execution defaults changed by an agent while the panel was open', async t => {
  const panel = await loadSetupComponent(new URL('../src/renderer/components/settings/LogCenterPanel.vue', import.meta.url))
  const fixture = rendererFixture(t)
  const save = t.mock.fn()
  let refresh
  fixture.window.setTimeout = () => 0
  fixture.window.electronAPI = {
    onAppPreferencesChanged: callback => { refresh = callback },
    getAIExecutionPreferences: async () => ({ notifyOnTaskComplete: false }),
    saveAIExecutionPreferences: save
  }
  const { state } = fixture.mount(panel)
  await flush()
  const latest = { notifyOnTaskComplete: true, subagents: { mode: 'team', maxParallel: 6 } }
  fixture.window.electronAPI.getAIExecutionPreferences = async () => latest
  await refresh()
  await state.savePreferences(true)
  assert.deepEqual(save.mock.calls[0].arguments[0], { ...latest, enableAiLogging: true })
})

test('privacy shows the fields reported by the harness only after redaction is confirmed', async t => {
  let enabled = false
  const fields = ['apiKey', 'privateKey', 'token', 'password', 'email', 'phone', 'idCard', 'bankCard']
  const savePrivacyRedaction = t.mock.fn(async value => { enabled = value })
  const { state } = await mountGeneral(t, {
    getPrivacyRedaction: async () => ({ enabled, fields }),
    savePrivacyRedaction,
  }, { section: 'privacy' })
  assert.equal(state.sectionSummaries.privacy, copy.privacy.summaryOff)
  assert.deepEqual(state.redactionFields, [])
  const pending = state.savePrivacyRedaction(true)
  assert.equal(state.redactionBusy, true)
  assert.deepEqual(state.redactionFields, [])
  await state.savePrivacyRedaction(true)
  await pending
  assert.equal(savePrivacyRedaction.mock.callCount(), 1)
  assert.equal(state.sectionSummaries.privacy, copy.privacy.summaryOn)
  assert.deepEqual(state.redactionFields, fields.map(field => copy.privacy.fields[field]))
  for (const locale of Object.values(messages)) {
    for (const field of fields) assert.ok(locale.settings.general.privacy.fields[field])
  }
  await state.savePrivacyRedaction(false)
  assert.equal(enabled, false)
  assert.deepEqual(state.redactionFields, [])
})

test('an unavailable harness or failed write never leaves the privacy summary claiming protection', async t => {
  let available = false
  const savePrivacyRedaction = t.mock.fn(async () => { throw new Error('timeout') })
  const { state } = await mountGeneral(t, {
    getPrivacyRedaction: async () => {
      if (!available) throw new Error('offline')
      return { enabled: true, fields: ['email'] }
    },
    savePrivacyRedaction,
  }, { section: 'privacy' })
  await state.savePrivacyRedaction(true)
  assert.equal(savePrivacyRedaction.mock.callCount(), 0)
  assert.equal(state.sectionSummaries.privacy, copy.privacy.unavailable)
  available = true
  await state.loadPrivacyRedaction()
  assert.deepEqual(state.redactionFields, [copy.privacy.fields.email])
  await state.savePrivacyRedaction(false)
  assert.equal(state.feedback, copy.privacy.saveFailed)
  assert.equal(state.sectionSummaries.privacy, copy.privacy.unavailable)
  assert.deepEqual(state.redactionFields, [])
})

test('recent redactions reveal one item at a time and forget the original on blur, refresh or clear', async t => {
  const fixture = rendererFixture(t)
  const reveal = t.mock.fn(async id => 'private-' + id)
  const clear = t.mock.fn()
  fixture.window.electronAPI = {
    listPrivacyRedactions: async () => Array.from({ length: 5 }, (_, i) => ({ id: String(i) })),
    revealPrivacyRedaction: reveal,
    clearPrivacyRedactions: clear
  }
  const { state } = fixture.mount(RecentRedactions)
  await flush()
  assert.equal(state.visibleItems.length, 4)
  assert.equal(reveal.mock.callCount(), 0)
  await state.toggleOriginal('1')
  assert.deepEqual(state.original, { id: '1', value: 'private-1' })
  await state.toggleOriginal('0')
  assert.deepEqual(state.original, { id: '0', value: 'private-0' })
  fixture.window.dispatchEvent({ type: 'blur' })
  assert.equal(state.original, null)
  await state.toggleOriginal('0')
  await state.updateList()
  assert.equal(state.original, null)
  await state.toggleOriginal('1')
  await state.updateList(true)
  assert.equal(state.original, null)
  assert.deepEqual(state.items, [])
  assert.equal(clear.mock.callCount(), 1)
})

test('delayed reveals cannot resurface after hiding, refreshing, leaving the page or losing focus', async t => {
  const fixture = rendererFixture(t)
  let finish
  fixture.window.electronAPI = {
    listPrivacyRedactions: async () => [{ id: 'r1' }],
    revealPrivacyRedaction: () => new Promise(resolve => { finish = resolve })
  }
  const { state, app } = fixture.mount(RecentRedactions)
  await flush()
  for (const leave of [
    () => state.toggleOriginal('r1'),
    () => state.updateList(),
    () => fixture.window.dispatchEvent({ type: 'blur' }),
    () => fixture.document.dispatchEvent({ type: 'visibilitychange' }),
    () => app.unmount()
  ]) {
    const pending = state.toggleOriginal('r1')
    await leave()
    finish('private')
    await pending
    assert.equal(state.original, null)
  }
})

test('a failed font size change restores both the chat preview and its settings summary', async t => {
  const { state, document } = await mountGeneral(t, {
    saveChatFontPreferences: async () => { throw new Error('write failed') },
  }, { section: 'font' })
  const event = { target: { value: '20' } }
  state.onFontSizeInput(event)
  assert.equal(state.sectionSummaries.font, '苹方 · 20px')
  assert.equal(document.documentElement.style['--chat-font-size'], '20px')
  await state.onFontSizeChange(event)
  assert.equal(state.sectionSummaries.font, '苹方 · 17px')
  assert.equal(document.documentElement.style['--chat-font-size'], '17px')
  assert.match(state.feedback, /write failed/)
})

test('IME composition stays in font search, then Escape closes it and restores focus without saving', async t => {
  const saveChatFontPreferences = t.mock.fn()
  const { state } = await mountGeneral(t, { saveChatFontPreferences }, { section: 'font' })
  const focus = t.mock.fn()
  state.fontTriggerRef = { focus }
  state.systemFonts = ['Arial']
  state.fontDropdownOpen = true
  state.handleFontSearchKeydown({ isComposing: true, key: 'Enter' })
  state.dismissFontDropdown({ isComposing: true })
  assert.equal(state.fontDropdownOpen, true)
  assert.equal(focus.mock.callCount(), 0)
  state.dismissFontDropdown({ preventDefault () {}, stopPropagation () {} })
  assert.equal(state.fontDropdownOpen, false)
  assert.equal(focus.mock.callCount(), 1)
  assert.equal(saveChatFontPreferences.mock.callCount(), 0)
})

async function mountTasks (t, api) {
  const fixture = rendererFixture(t)
  fixture.window.setTimeout = () => 0
  fixture.window.electronAPI = api
  const mounted = fixture.mount(TaskSettingsPanel)
  await flush()
  return { ...fixture, ...mounted }
}

test('subagent defaults are global and saving either setting preserves other task preferences', async t => {
  const writes = []
  const { state } = await mountTasks(t, {
    getAIExecutionPreferences: async () => ({ notifyOnTaskComplete: false, enableAiLogging: true }),
    saveAIExecutionPreferences: async value => { writes.push(value) }
  })
  assert.deepEqual(state.subagents, { mode: 'auto', maxParallel: 4 })
  await state.saveSubagents({ mode: 'auto' })
  assert.equal(writes.length, 0)
  await state.saveSubagents({ mode: 'parallel' })
  await state.saveSubagents({ maxParallel: 6 })
  await state.saveTaskNotificationPreference(true)
  assert.deepEqual(writes.at(-1), { notifyOnTaskComplete: true, enableAiLogging: true, subagents: { mode: 'parallel', maxParallel: 6 } })
  await state.saveSubagents({ mode: 'off' })
  assert.deepEqual(writes.at(-1).subagents, { mode: 'off', maxParallel: 6 })
})

test('subagent preferences recover if the settings store rejects the save', async t => {
  const { state } = await mountTasks(t, {
    getAIExecutionPreferences: async () => ({ subagents: { mode: 'parallel', maxParallel: 2 } }),
    saveAIExecutionPreferences: async () => { throw new Error('disk full') }
  })
  await state.saveSubagents({ mode: 'off' })
  assert.deepEqual(state.subagents, { mode: 'parallel', maxParallel: 2 })
  assert.equal(state.savingExecution, false)
  assert.match(state.feedback, /disk full/)
})

test('existing settings gain automatic delegation and the saved policy survives a restart', async t => {
  const { SettingsStore } = await import('../src/main/settings/settings-store.ts')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'worldbase-execution-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new SettingsStore(dir)
  store.write({ aiExecutionPreferences: { notifyOnTaskComplete: false, enableAiLogging: true } })
  const previous = store.getAIExecutionPreferences()
  assert.deepEqual(previous.subagents, { mode: 'auto', maxParallel: 4 })
  store.saveAIExecutionPreferences({ ...previous, subagents: { mode: 'parallel', maxParallel: 3 } })
  assert.deepEqual(new SettingsStore(dir).getAIExecutionPreferences(), {
    notifyOnTaskComplete: false, enableAiLogging: true, subagents: { mode: 'parallel', maxParallel: 3 }
  })
  assert.deepEqual(previous.subagents, { mode: 'auto', maxParallel: 4 }, 'the running chat keeps its own policy')
  store.saveAIExecutionPreferences({ ...previous, subagents: { mode: 'team', maxParallel: 36, sharedMaxParallel: 48 } })
  assert.deepEqual(new SettingsStore(dir).getAIExecutionPreferences().subagents, {
    mode: 'team', maxParallel: 36, sharedMaxParallel: 48
  })
  for (const [mode, maxParallel, expected] of [
    ['parallel', 80, 80], ['team', 512, 255], ['off', 0, 1], ['auto', 3.5, 4], ['unknown', '3', 4]
  ]) {
    store.saveAIExecutionPreferences({ ...previous, subagents: { mode, maxParallel } })
    assert.deepEqual(store.getAIExecutionPreferences().subagents, {
      mode: mode === 'unknown' ? 'auto' : mode, maxParallel: expected
    })
  }
})
