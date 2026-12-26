import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Dialog = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotHistoryDialog.vue', import.meta.url))
const goal = { id: 'a', title: 'Release watcher' }
const createdAt = '2026-09-27T12:34:10.000Z'
const user = { id: 'u', goalId: 'a', createdAt, role: 'user', content: 'Watch releases\nOnly on weekdays' }
const assistant = {
  ...user, id: 'a', role: 'assistant', content: 'I will check the feed once a day.', appliedChangeId: 'plan',
  toolRuns: [{
    id: 't', name: 'web_fetch', summary: 'changelog.example.org', callId: 'request-101',
    progress: [{ stage: 'fetch', detail: 'Preview changelog' }]
  }]
}
const change = {
  id: 'plan', goalId: 'a', createdAt, sourceTurnId: 'previous', status: 'applied',
  summary: 'Scheduled', after: { schedule: { kind: 'daily', timeOfDay: '09:30' } }
}
const request = {
  id: 'r', goalId: 'a', source: 'conversation', sourceTurnId: 'a', kind: 'trigger',
  status: 'approved', title: 'Local hook', summary: 'Start when notified', reason: 'Observe new releases',
  createdAt, resolvedAt: '2026-11-01T08:00:00.000Z', payload: { kind: 'webhook', token: 'not-for-history' }
}

test('history groups exchanges with the approved plan and settings, searches the original and never indexes raw payloads', t => {
  const previous = { ...assistant, id: 'previous', createdAt: '2026-09-21T09:00:00.000Z', appliedChangeId: null, content: 'Old reply', toolRuns: [] }
  const foreign = { ...user, goalId: 'b', id: 'other', content: 'private' }
  const snapshot = {
    conversations: [assistant, foreign, user, previous], changeSets: [change],
    capabilityRequests: [request, { ...request, id: 'cross', title: 'private', goalId: 'b' }]
  }
  const quotes = []
  const { state } = rendererFixture(t).mount(Dialog, { goal, snapshot, onQuote: text => quotes.push(text) })
  assert.equal(state.visible.length, 2)
  const first = state.visible[0].entry
  assert.deepEqual(first.turns, [user, assistant])
  assert.equal(first.at, request.resolvedAt)
  assert.deepEqual(first.decisions.map(item => item.status), ['applied', 'approved'])
  assert.doesNotMatch(JSON.stringify(first), /not-for-history/)
  for (const query of ['  WEB_FETCH ', 'preview change', 'changelog.example.org', 'request-101', 'weekdays', 'check the Feed', '09:30', '2026-11-01', 'Webhook', 'Observe new']) {
    state.search = query
    assert.deepEqual(state.visible.map(row => row.entry.id), [first.id])
  }
  for (const query of ['private', 'not-for-history']) {
    state.search = query
    assert.equal(state.visible.length, 0)
  }
  state.search = ''
  state.scope = 'decisions'
  assert.equal(state.visible.length, 1)
  state.openEntry(first)
  assert.equal(state.expanded, first.id)
  state.quote(user)
  assert.match(quotes[0], /\n> Watch releases\n> Only on weekdays\n\n$/)
  assert.deepEqual(snapshot.conversations, [assistant, foreign, user, previous])
})

test('image-only exchanges, stand-alone decisions and runs remain reachable even when the source is gone', t => {
  const image = 'data:image/png;base64,AAAA'
  const turn = { ...user, content: '', images: [image, 'https://example.com/tracking.png'] }
  const run = { id: 'run-1', goalId: 'a', startedAt: createdAt, evidence: ['Check passed'], progressSummary: 'Shared' }
  const snapshot = {
    conversations: [turn], runs: [run, { ...run, id: 'other', goalId: 'b' }],
    capabilityRequests: [{ ...request, source: 'run', sourceRunId: run.id }, { ...request, id: 'orphan', sourceTurnId: 'gone' }]
  }
  const { state } = rendererFixture(t).mount(Dialog, { goal, snapshot })
  assert.equal(state.visible.length, 3)
  state.scope = 'chat'
  assert.equal(state.visible.length, 1)
  assert.deepEqual(state.images(state.visible[0].entry.turns[0]), [image])
  state.scope = 'decisions'
  assert.equal(state.visible.length, 2)
  state.scope = 'runs'
  state.search = 'passed'
  assert.equal(state.visible.length, 1)
  assert.equal(state.visible[0].entry.decisions[0].id, 'request-r')
})

test('older pages merge without stale duplicates, searches find older runs and the report receives the original review', async t => {
  const fixture = rendererFixture(t)
  const run = { id: 'run-1', goalId: 'a', startedAt: createdAt, resultText: 'Archived build' }
  const review = { id: 'review-1', goalId: 'a', runId: run.id }
  const calls = []
  fixture.window.electronAPI = {
    async getBotHistoryPage (id, cursor) {
      calls.push([id, cursor])
      return cursor
        ? { snapshot: { conversations: [user], runs: [run], reviews: [review] } }
        : { snapshot: { capabilityRequests: [{ ...request, status: 'pending' }] }, next: 41 }
    }
  }
  const reports = []
  const { state } = fixture.mount(Dialog, {
    goal, snapshot: { conversations: [assistant], capabilityRequests: [request] },
    onReport: (...values) => reports.push(values)
  })
  await flush()
  assert.equal(state.cursor, 41)
  state.search = 'ARCHIVED BUILD'
  assert.equal(state.visible.length, 0)
  await state.loadEarlier()
  assert.equal(state.visible.length, 1)
  state.openEntry(state.visible[0].entry)
  assert.deepEqual(reports, [[run.id, run, review]])
  state.resetFilters()
  assert.equal(state.visible.length, 2)
  assert.deepEqual(state.visible[0].entry.turns, [user, assistant])
  assert.deepEqual(state.visible[0].entry.decisions.map(item => item.status), ['approved'])
  await state.loadEarlier()
  assert.deepEqual(calls, [['a', undefined], ['a', 41]])
})

test('history caps initial rendering, retries failed reads and discards pages returned after a switch', async t => {
  const fixture = rendererFixture(t)
  let finish
  let attempts = 0
  fixture.window.electronAPI = {
    async getBotHistoryPage (id) {
      if (id === 'a') return new Promise(resolve => { finish = resolve })
      if (++attempts === 1) throw new Error('busy')
      return { snapshot: { conversations: [{ ...user, goalId: 'b' }] }, next: 90 }
    }
  }
  const conversations = Array.from({ length: 60 }, (_, i) => ({ ...user, id: String(i), content: 'Item ' + i }))
  const { state, props } = fixture.mount(Dialog, { goal, snapshot: { conversations } })
  assert.equal(state.visible.length, 24)
  state.search = 'Item 49'
  assert.equal(state.visible.length, 1)
  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.search, '')
  assert.equal(state.loadFailed, true)
  await state.loadEarlier()
  assert.equal(state.loadFailed, false)
  finish({ snapshot: { conversations }, next: 44 })
  await flush()
  assert.equal(state.cursor, 90)
  assert.equal(state.visible.length, 1)
  assert.equal(state.visible[0].entry.turns[0].goalId, 'b')
})
