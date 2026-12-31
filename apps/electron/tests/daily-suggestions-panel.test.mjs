import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { DEFAULT_LOCALE, messages } from '../src/locales/index.ts'
import { disposeDailySuggestionSubscription } from '../src/renderer/components/chat/panel/suggestion-state.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Panel = await loadSetupComponent(new URL('../src/renderer/components/settings/DailySuggestionsPanel.vue', import.meta.url))
const copy = messages[DEFAULT_LOCALE].settings.dailySuggestions.knowledge

test('knowledge preview reports a swap only when the selected card was replaced', async t => {
  const fixture = rendererFixture(t)
  fixture.window.setTimeout = () => 0
  const card = (seedId, date = '2026-09-19') => ({ id: `kcard:${date}:${seedId}`, knowledge: { source: 'work-domain', seedId } })
  let current = { knowledge: [card('a'), card('b')] }
  let notify
  fixture.window.electronAPI = {
    getDailySuggestionSnapshot: async () => current,
    onDailySuggestionsChanged: listener => { notify = listener; return () => {} },
    refreshKnowledgeSuggestionCard: async () => structuredClone(current)
  }
  t.after(disposeDailySuggestionSubscription)
  const { state } = fixture.mount(Panel)
  await flush()

  await state.refreshCard(state.knowledgeCards[0])
  assert.equal(state.feedback, copy.cardUnchanged)
  current = { knowledge: [card('a', '2026-09-20'), card('c')] }
  await state.refreshCard(state.knowledgeCards[0])
  assert.equal(state.feedback, copy.cardUnchanged, 'a new date or a different sibling is not a swap')

  fixture.window.electronAPI.refreshKnowledgeSuggestionCard = async () => {
    current = { knowledge: [card('d'), card('c')] }
    notify(current)
    return current
  }
  await state.refreshCard(state.knowledgeCards[0])
  assert.equal(state.feedback, copy.cardRefreshed, 'the change event can arrive before the IPC reply')
  assert.equal(state.knowledgeCards[0].knowledge.seedId, 'd')

  fixture.window.electronAPI.refreshKnowledgeSuggestionCard = async () => { throw new Error('IPC failed') }
  await state.refreshCard(state.knowledgeCards[0])
  assert.equal(state.feedback, copy.cardRefreshFailed)
  assert.equal(state.knowledgeCards[0].knowledge.seedId, 'd')
  assert.equal(state.knowledgeShuffling, false)
})

function settingsFixture (t, initial) {
  const fixture = rendererFixture(t)
  fixture.window.setTimeout = () => 0
  let preferences = initial
  const writes = []
  const api = fixture.window.electronAPI = {
    getDailySuggestionPreferences: async () => structuredClone(preferences),
    getProviders: async () => ({ providers: [{ id: 'p', name: 'Main', models: ['chat', 'gpt-image-1'] }] }),
    saveDailySuggestionPreferences: async next => {
      writes.push(structuredClone(next))
      preferences = next
      return structuredClone(next)
    }
  }
  return { mount: () => fixture.mount(Panel), api, writes }
}

test('saved timing, model, context and knowledge options survive switching modes and reopening settings', async t => {
  const { mount, writes } = settingsFixture(t, {
    enabled: true, trigger: { kind: 'time', timeOfDay: '18:35' },
    providerId: 'p', modelId: 'chat', context: { projects: false },
    knowledge: { enabled: true, sources: ['interest'], interests: ['星空'], profession: '设计师' }
  })
  const first = mount()
  await flush()
  assert.deepEqual([...first.state.modelChoices], ['chat'], 'the picker only offers language models')
  first.state.setTrigger('first-open')
  await flush()
  first.state.toggleEnabled()
  assert.equal(first.state.hasGeneration, true, 'knowledge has its own schedule even when daily is off')
  first.state.toggleKnowledgeEnabled()
  await flush()
  assert.equal(first.state.hasGeneration, false)
  first.app.unmount()
  const { state } = mount()
  await flush()
  state.toggleEnabled()
  state.toggleKnowledgeEnabled()
  state.setTrigger('time')
  await flush()
  const next = writes.at(-1)
  assert.deepEqual(next.trigger, { kind: 'time', timeOfDay: '18:35' })
  assert.equal(next.modelId, 'chat')
  assert.equal(next.context.projects, false)
  assert.equal(next.knowledge.profession, '设计师')
  assert.deepEqual(next.knowledge.interests, ['星空'])
})

test('consecutive edits are serialized and a rejected save rolls back to the last confirmed value', async t => {
  const { mount, api } = settingsFixture(t, { enabled: true })
  const { state } = mount()
  await flush()
  const pending = []
  api.saveDailySuggestionPreferences = value => new Promise((resolve, reject) => {
    pending.push({ value: structuredClone(value), resolve, reject })
  })
  state.professionInput = '开发者'
  state.commitProfession()
  state.setCount(5)
  state.toggleType('automation')
  assert.equal(pending.length, 1)
  pending[0].resolve(pending[0].value)
  await flush()
  assert.equal(pending.length, 2)
  assert.equal(pending[1].value.countPerType, 5)
  assert.ok(pending[1].value.types.includes('automation'))
  assert.equal(pending[1].value.knowledge.profession, '开发者')
  pending[1].reject(new Error('disk full'))
  await flush()
  assert.equal(state.saving, false)
  assert.equal(state.preferences.countPerType, 3)
  assert.equal(state.preferences.knowledge.profession, '开发者')
  assert.match(state.feedback, /disk full/)
})

test('an unreadable configuration never enables editing defaults, and retry loads the saved options', async t => {
  const { mount, api, writes } = settingsFixture(t, { enabled: true })
  const read = api.getDailySuggestionPreferences
  api.getDailySuggestionPreferences = async () => { throw new Error('unavailable') }
  const { state } = mount()
  await flush()
  assert.equal(state.loaded, false)
  assert.equal(state.loadFailed, true)
  api.getDailySuggestionPreferences = read
  await state.loadPreferences()
  assert.equal(state.loaded, true)
  assert.equal(state.enabled, true)
  assert.deepEqual(writes, [])
})
