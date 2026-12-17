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
