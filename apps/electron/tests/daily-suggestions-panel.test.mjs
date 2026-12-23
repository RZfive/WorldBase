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
