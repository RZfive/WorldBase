import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { messages } from '../src/locales/index.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

// Vite accepts directory imports for the renderer's i18n utilities.
register('data:text/javascript,' + encodeURIComponent(`
  export function resolve (specifier, context, next) {
    return next(specifier.endsWith('/locales') ? specifier + '/index.ts' : specifier, context)
  }
`))
const GeneralSettingsPanel = await loadSetupComponent(new URL('../src/renderer/components/settings/GeneralSettingsPanel.vue', import.meta.url))
const RecentRedactions = await loadSetupComponent(new URL('../src/renderer/components/settings/RecentRedactions.vue', import.meta.url))
const copy = messages['zh-CN'].settings.general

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
    getComputerUsePermissions: () => calls.push('probe'),
    exportAppConfig: () => calls.push('export'),
    importAppConfig: () => calls.push('import'),
    saveAIExecutionPreferences: values => writes.push(values),
  }, { section: 'execution', onSectionChange: value => calls.push(value) })
  assert.equal(state.activeSectionId, 'execution')
  assert.equal(state.sectionSummaries.appearance, copy.appearance.themeSystem)
  assert.ok(state.sectionHint('appearance').includes(copy.appearance.statusLight))
  assert.equal(state.sectionSummaries.font, '苹方 · 17px')
  assert.equal(state.sectionSummaries.language, copy.language.enUS)
  assert.equal(state.sectionSummaries.execution, copy.execution.summaryOff)
  state.selectSection('transfer')
  state.selectSection('transfer')
  state.selectSection('invalid')
  props.section = 'font'
  await flush()
  assert.deepEqual(calls, ['transfer'])
  assert.deepEqual(writes, [])
  assert.equal(state.activeSectionId, 'font')
  state.selectSection('execution')
  await state.saveTaskNotificationPreference(true)
  assert.equal(writes.length, 1)
  assert.equal(state.sectionSummaries.execution, copy.execution.summaryOn)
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

test('subagent defaults are global and saving either setting preserves other task preferences', async t => {
  const writes = []
  const { state } = await mountGeneral(t, {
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
  const { state } = await mountGeneral(t, {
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
