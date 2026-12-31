import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { DailySuggestionStore } from '../src/main/settings/daily-suggestion-store.ts'
import { DailySuggestionService } from '../src/main/suggestions/daily-suggestion-service.ts'
import { DEFAULT_DAILY_SUGGESTION_PREFERENCES, formatLocalDate, normalizeDailySuggestionPreferences } from '../src/shared/daily-suggestion-types.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function tempDir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-suggestions-probe-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeEngine (reply) {
  const calls = []
  return {
    calls,
    engine: {
      async chat (messages, options) {
        calls.push({ messages, options })
        const content = typeof reply === 'function' ? await reply(calls.length, messages[0].content) : reply
        if (content instanceof Error) throw content
        return { role: 'assistant', content }
      },
      async * chatStream () { throw new Error('unused') },
      getAvailableTools () { return [] }
    }
  }
}

function createService (t, { reply, preferences = {}, now = () => new Date('2026-09-19T10:00:00'), providerConfig } = {}) {
  const resolvedProviderConfig = providerConfig || { apiKey: 'k', baseUrl: 'u', model: 'm', providerId: 'p' }
  const store = new DailySuggestionStore(tempDir(t))
  store.savePreferences(normalizeDailySuggestionPreferences({ ...DEFAULT_DAILY_SUGGESTION_PREFERENCES, ...preferences }))
  store.setKnowledgeReplenish({ lastAttemptDate: formatLocalDate(now()), lastError: 'SUPPRESSED_FOR_TEST' })
  const { engine, calls } = fakeEngine(reply)
  const service = new DailySuggestionService({
    store,
    resolveAiEngine: async () => engine,
    resolveProviderConfig: () => resolvedProviderConfig,
    listProjects: async () => [],
    listConversations: async () => [],
    getCapabilities: async () => ({ skillNames: [], mcpServerNames: [], scheduledTaskCount: 0, longTermGoalCount: 0, agentGroupCount: 0 }),
    getLocale: () => 'zh-CN',
    onChanged: () => {},
    now
  })
  t.after(() => service.dispose())
  return { service, store, calls }
}

function llmItem (type, index = 0) {
  return { type, title: `${type} #${index}`, description: 'why', prompt: `do ${type} ${index}` }
}

function cards (ids, source = 'work-domain') {
  return ids.map((id, index) => ({
    id, source, discipline: `d${index}`,
    copy: { locale: 'zh-CN', title: `为什么${id}如此反直觉？`, description: 'd', prompt: `我对「${id}」有点好奇。`, createdAt: '2026-09-01T00:00:00.000Z' }
  }))
}

function ids (items) {
  return items.map(item => item.id)
}

function workCards (snapshot) {
  return snapshot.knowledge.filter(item => item.knowledge?.source === 'work-domain')
}

const dailyReply = JSON.stringify([llmItem('new-idea', 1), llmItem('new-idea', 2)])
const preferences = {
  enabled: true, types: ['new-idea'], countPerType: 2,
  knowledge: { enabled: true, sources: ['random', 'work-domain'], interests: [], profession: '', countPerSource: 1 }
}

function fixture (t, { reply = dailyReply, pool = ['kc-a', 'kc-b', 'kc-c'], ...options } = {}) {
  let clock = new Date('2026-09-19T10:00:00')
  const fixture = createService(t, { reply, preferences, now: () => clock, ...options })
  fixture.store.appendKnowledgeCards(cards(pool))
  return {
    ...fixture,
    tomorrow (time = '10:00') {
      clock = new Date('2026-09-20T' + time + ':00')
      fixture.store.setKnowledgeReplenish({ lastAttemptDate: formatLocalDate(clock) })
    }
  }
}

for (const stale of [false, true]) {
  test((stale ? 'B: stale batch' : 'A: today') + ' keeps both cards when the entire pool is on screen', async t => {
    const { service, store, calls, tomorrow } = fixture(t, {
      pool: ['kc-a', 'kc-b'],
      preferences: { ...preferences, enabled: stale, knowledge: { ...preferences.knowledge, countPerSource: 2 } }
    })
    const first = await service.generateNow()
    if (stale) tomorrow()
    const before = service.getSnapshot()
    assert.equal(workCards(before).length, 2)
    const cursor = store.getKnowledgeCardCursor()
    const history = store.getKnowledgeSeedHistory()
    const next = await service.refreshKnowledgeCard(workCards(before)[0].id)
    const seedIds = workCards(next).map(item => item.knowledge.seedId)
    assert.equal(new Set(seedIds).size, 2, 'never reuse the other displayed card')
    assert.deepEqual(ids(workCards(next)), ids(workCards(first)))
    assert.deepEqual(store.getKnowledgeSeedHistory(), history)
    assert.equal(store.getKnowledgeCardCursor(), cursor)
    assert.equal(calls.length, stale ? 1 : 0, 'do not retry a failed top-up today')
    if (stale) assert.equal(store.getBatch('2026-09-20'), null)
  })
}

test('C: a failed stale-day generation carries daily picks exactly once', async t => {
  const { service, tomorrow } = fixture(t, {
    pool: [],
    reply: call => call === 1 ? dailyReply : new Error('boom')
  })
  const first = await service.generateNow()
  tomorrow()
  const next = await service.generateNow()
  assert.equal(next.lastGeneration.status, 'failed')
  assert.deepEqual(ids(next.daily), ids(first.daily))
  assert.equal(next.daily.length, 2)
  assert.equal(new Set(ids([...next.daily, ...next.knowledge])).size, next.daily.length + next.knowledge.length)
})

test('D: a retry preserves a manual swap, including when the provider later disappears', async t => {
  const providerConfig = { apiKey: 'k', baseUrl: 'u', model: 'm', providerId: 'p' }
  const { service, store, tomorrow } = fixture(t, {
    providerConfig,
    reply: call => call === 1 ? dailyReply : new Error('boom')
  })
  const first = await service.generateNow()
  tomorrow()
  const partial = await service.generateNow()
  assert.equal(partial.lastGeneration.status, 'partial')
  const swapped = await service.refreshKnowledgeCard(workCards(partial)[0].id)
  assert.notDeepEqual(ids(workCards(swapped)), ids(workCards(partial)))
  const retried = await service.generateNow()
  assert.deepEqual(ids(retried.knowledge), ids(swapped.knowledge))
  assert.deepEqual(ids(retried.daily), ids(first.daily))
  providerConfig.model = ''
  const failed = await service.generateNow()
  assert.equal(failed.lastGeneration.status, 'failed')
  assert.equal(failed.lastGeneration.error, 'PROVIDER_MISSING')
  assert.deepEqual(ids(failed.knowledge), ids(swapped.knowledge))
  const changed = await service.refreshKnowledgeCard(workCards(failed)[0].id)
  assert.notDeepEqual(ids(workCards(changed)), ids(workCards(failed)))
  assert.equal(changed.lastGeneration.status, 'failed')
  assert.deepEqual(ids(workCards(changed)), ids(store.getBatch('2026-09-20').items.filter(item => item.layer === 'knowledge')))
  assert.deepEqual(ids(workCards(first)), ids(store.getBatch('2026-09-19').items.filter(item => item.layer === 'knowledge')))
})

test('E: dismissing a real daily pick survives a single-card swap on a stale day', async t => {
  const { service, calls, tomorrow } = fixture(t)
  const first = await service.generateNow()
  assert.equal(first.daily.length, 2, 'the first day must produce daily picks to dismiss')
  tomorrow()
  const fallback = service.getSnapshot()
  assert.deepEqual(ids(fallback.daily), ids(first.daily))
  const [dismissed, kept] = fallback.daily
  service.dismiss(dismissed.id)
  const [card] = workCards(fallback)
  const next = await service.refreshKnowledgeCard(card.id)
  assert.notEqual(workCards(next)[0].knowledge.seedId, card.knowledge.seedId)
  assert.deepEqual(ids(next.daily), [kept.id])
  assert.deepEqual(ids(service.getSnapshot().daily), [kept.id])
  assert.equal(calls.length, 1)
})

test('F: swapping yesterday’s card does not consume today’s scheduled generation', async t => {
  const { service, store, calls, tomorrow } = fixture(t, {
    preferences: { ...preferences, trigger: { kind: 'time', timeOfDay: '22:00' } }
  })
  const first = await service.generateNow()
  tomorrow('09:00')
  const swapped = await service.refreshKnowledgeCard(workCards(first)[0].id)
  assert.deepEqual(swapped.lastGeneration, first.lastGeneration)
  assert.equal(store.getBatch('2026-09-20'), null)
  assert.equal(calls.length, 1)
  tomorrow('22:05')
  await service.runIfDue('schedule')
  await service.runIfDue('schedule')
  assert.equal(calls.length, 2)
  const scheduled = service.getSnapshot()
  assert.equal(scheduled.lastGeneration.date, '2026-09-20')
  assert.equal(scheduled.lastGeneration.status, 'ok')
  assert.notDeepEqual(ids(scheduled.daily), ids(first.daily))
})

test('G: repeated failed daily retries keep cards, history and cursor stable until recovery', async t => {
  const { service, store, tomorrow } = fixture(t, {
    reply: call => call === 1 || call === 5 ? dailyReply : new Error('boom')
  })
  const first = await service.generateNow()
  tomorrow()
  const previous = await service.generateNow()
  assert.equal(previous.lastGeneration.status, 'partial')
  assert.deepEqual(ids(previous.daily), ids(first.daily))
  const cursor = store.getKnowledgeCardCursor()
  const history = store.getKnowledgeSeedHistory()
  for (let count = 1; count <= 2; count++) {
    const next = await service.generateNow()
    assert.deepEqual(ids(next.daily), ids(previous.daily))
    assert.deepEqual(ids(next.knowledge), ids(previous.knowledge))
    assert.equal(next.lastGeneration.manualRefreshCount, count)
    assert.equal(next.lastGeneration.error, 'boom')
    assert.deepEqual(store.getKnowledgeSeedHistory(), history)
    assert.equal(store.getKnowledgeCardCursor(), cursor)
  }
  const recovered = await service.generateNow()
  assert.equal(recovered.lastGeneration.status, 'ok')
  assert.notDeepEqual(ids(workCards(recovered)), ids(workCards(previous)))
})

test('saved duplicates from earlier swaps are repaired by seed, even when their dates differ', async t => {
  const { service, store } = fixture(t, {
    preferences: { ...preferences, enabled: false, knowledge: { ...preferences.knowledge, countPerSource: 2 } }
  })
  const first = await service.generateNow()
  const [card] = workCards(first)
  const batch = store.getBatch(first.lastGeneration.date)
  store.saveBatch({ ...batch, items: [card, { ...card, id: card.id.replace('09-19', '09-18') }] })
  const repaired = workCards(service.getSnapshot())
  assert.equal(repaired.length, 2)
  assert.equal(new Set(repaired.map(item => item.knowledge.seedId)).size, 2)
  assert.deepEqual(ids(workCards(service.getSnapshot())), ids(repaired))
})

test('backfilling a missing source never adds extra cards to another source', async t => {
  const { service, store } = fixture(t, {
    reply: '[]',
    preferences: { ...preferences, enabled: false, knowledge: { ...preferences.knowledge, sources: ['work-domain', 'cross-discipline'] } }
  })
  const first = await service.generateNow()
  assert.equal(workCards(first).length, 1)
  store.appendKnowledgeCards(cards(['kc-other-a', 'kc-other-b'], 'cross-discipline'))
  const next = service.getSnapshot()
  assert.deepEqual(ids(workCards(next)), ids(workCards(first)))
  assert.equal(next.knowledge.length, 2)
  const swapped = await service.refreshKnowledgeCard(workCards(next)[0].id)
  assert.notDeepEqual(ids(workCards(swapped)), ids(workCards(first)))
  assert.deepEqual(swapped.knowledge.filter(item => item.knowledge.source === 'cross-discipline'),
    next.knowledge.filter(item => item.knowledge.source === 'cross-discipline'))
})

test('a shared top-up replaces a card once without overwriting a newer swap', async t => {
  const { service, store, calls } = fixture(t, {
    preferences: { ...preferences, enabled: false, knowledge: { ...preferences.knowledge, sources: ['work-domain'], countPerSource: 2 } },
    pool: ['kc-a', 'kc-b'],
    reply: JSON.stringify([{ source: 'work-domain', title: '为什么星星会闪烁？', description: '星光', prompt: '聊聊大气湍流。' }])
  })
  const first = await service.generateNow()
  store.setKnowledgeReplenish({ lastAttemptDate: '', lastError: '' })
  const [target, sibling] = workCards(first)
  const cursor = store.getKnowledgeCardCursor()
  await Promise.all([service.refreshKnowledgeCard(target.id), service.refreshKnowledgeCard(target.id)])
  const after = workCards(service.getSnapshot())
  assert.equal(calls.length, 1)
  assert.equal(after.length, 2)
  assert.equal(after[1].id, sibling.id)
  assert.equal(after[0].title, '为什么星星会闪烁？')
  assert.equal(store.getKnowledgeCardCursor(), cursor + 1)
  await assert.rejects(service.refreshKnowledgeCard(target.id), /KNOWLEDGE_CARD_NOT_FOUND/)
})

test('an exhausted reuse window can draw older cards off screen but never a dismissed sibling', async t => {
  const { service, store } = fixture(t, {
    preferences: { ...preferences, enabled: false, knowledge: { ...preferences.knowledge, countPerSource: 2 } }
  })
  const first = await service.generateNow()
  const [target, sibling] = workCards(first)
  service.dismiss(sibling.id)
  store.recordKnowledgeShown(first.lastGeneration.date, ['kc-a', 'kc-b', 'kc-c'])
  const next = workCards(await service.refreshKnowledgeCard(target.id))
  assert.equal(next.length, 1)
  assert.ok(![target.id, sibling.id].includes(next[0].id))
})

test('a late failed generation cannot undo a swap or dismissal made while it was running', async t => {
  const started = Promise.withResolvers()
  const completion = Promise.withResolvers()
  const { service, store } = fixture(t, {
    reply: call => {
      if (call === 1) return dailyReply
      started.resolve()
      return completion.promise
    }
  })
  const original = await service.generateNow()
  const pending = service.generateNow()
  await started.promise
  service.dismiss(original.daily[0].id)
  const swapped = await service.refreshKnowledgeCard(workCards(original)[0].id)
  const history = store.getKnowledgeSeedHistory()
  completion.resolve(new Error('late failure'))
  const after = await pending
  assert.equal(after.lastGeneration.error, 'late failure')
  assert.deepEqual(ids(after.knowledge), ids(swapped.knowledge))
  assert.deepEqual(ids(after.daily), [original.daily[1].id])
  assert.deepEqual(store.getKnowledgeSeedHistory(), history)
})

test('changes to types, sources and counts apply without replacing today’s saved batch', async t => {
  const { service, calls } = fixture(t, {
    preferences: {
      ...preferences, types: ['new-idea', 'automation'], countPerType: 3,
      knowledge: { ...preferences.knowledge, countPerSource: 2 }
    },
    reply: JSON.stringify(['new-idea', 'automation'].flatMap(type => [1, 2, 3].map(i => llmItem(type, i))))
  })
  const before = await service.generateNow()
  assert.equal(before.daily.length, 6)
  assert.equal(before.knowledge.length, 3)
  service.savePreferences({ ...before.preferences, types: ['automation'], countPerType: 2,
    knowledge: { ...before.preferences.knowledge, countPerSource: 1 } })
  const reduced = service.getSnapshot()
  assert.deepEqual(ids(reduced.daily), ids(before.daily.slice(3, 5)))
  assert.deepEqual(ids(reduced.knowledge), ids(before.knowledge.slice(0, 2)))
  service.savePreferences({ ...reduced.preferences, knowledge: { ...reduced.preferences.knowledge, sources: ['random'] } })
  assert.deepEqual(ids(service.getSnapshot().knowledge), [before.knowledge[0].id])
  service.savePreferences(before.preferences)
  assert.deepEqual(ids(service.getSnapshot().daily), ids(before.daily))
  assert.deepEqual(ids(service.getSnapshot().knowledge), ids(before.knowledge))
  assert.equal(calls.length, 1)
})

test('restoring cached knowledge does not retry an unrelated failed daily run', async t => {
  const { service, calls } = fixture(t, { reply: new Error('daily unavailable') })
  const before = await service.generateNow()
  assert.equal(before.lastGeneration.status, 'partial')
  assert.equal(before.daily.length, 0)
  assert.equal(before.knowledge.length, 2)
  assert.equal(calls.length, 1)
  service.savePreferences({ ...before.preferences, knowledge: { ...before.preferences.knowledge, sources: ['random'] } })
  service.savePreferences(before.preferences)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.deepEqual(ids(service.getSnapshot().knowledge), ids(before.knowledge))
})
