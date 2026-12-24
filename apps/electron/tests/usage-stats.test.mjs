import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UsageStore } from '../src/main/settings/usage-store.ts'
import { fullInput, usageDates, usageTimeline, usageTotals } from '../src/shared/usage-stats.ts'

test('usage summary, daily charts and model rows agree across counter formats in a shared hour', t => {
  const folder = mkdtempSync(join(tmpdir(), 'wb-usage-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const store = new UsageStore(folder)
  const clock = new Date()
  const record = (usage, model = 'deepseek') => store.record({
    providerName: 'OpenCode', providerId: 'oc', model, timestampMs: clock.getTime(), usage
  })
  record({ prompt_tokens: 1000, prompt_cache_hit_tokens: 900, completion_tokens: 100 })
  // A normalized Rust event with the billing breakdown. Cache reads and
  // writes are distinct from prompt_tokens even though the field is present.
  record({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 600 }, cache_creation_input_tokens: 300,
    completion_tokens: 20, input_includes_cache_read: false })
  record({ input_tokens: 100, input_tokens_details: { cached_tokens: 0 } }, 'other')
  const persisted = new UsageStore(folder)
  const [group] = persisted.getSummary()
  const rows = persisted.getDaily()
  const totals = usageTotals(rows)
  assert.equal(fullInput(group), 2100)
  assert.equal(fullInput(totals), 2100)
  assert.equal(totals.cacheHitRate, 1500 / 2100)
  assert.equal(totals.cacheHitRate, group.cacheHitRate)
  assert.equal(group.models.find(row => row.model === 'deepseek').cacheHitRate, .75)
  assert.equal(group.outputTokens, 120)
  const points = usageTimeline(rows, usageDates(clock, 90))
  assert.equal(points.length, 90)
  assert.equal(points.at(-1).cacheHitRate, totals.cacheHitRate)
  assert.equal(points.filter(p => !p.callCount).length, 89)
  const hours = usageTimeline(rows, usageDates(clock, 1))
  assert.equal(hours.length, 24)
  assert.equal(hours[clock.getHours()].callCount, 3)
  assert.equal(fullInput(hours[clock.getHours()]), 2100)
})

test('timeline keeps local calendar dates across leap day, year end and missing days', () => {
  assert.deepEqual(usageDates(new Date(2024, 2, 1, 0, 1), 3), ['2024-02-28', '2024-02-29', '2024-03-01'])
  const dates = usageDates(new Date(2026, 0, 2), 3)
  assert.deepEqual(dates, ['2025-12-31', '2026-01-01', '2026-01-02'])
  const old = { date: dates[0], hourBucket: 9, inputTokens: 10, cacheReadTokens: 80, cacheCreationTokens: 10, callCount: 1, outputTokens: 2 }
  const daily = usageTimeline([old], dates)
  assert.deepEqual(daily.map(p => p.callCount), [1, 0, 0])
  assert.equal(daily[0].cacheHitRate, .8)
  assert.equal(usageTimeline([old], [dates[1]])[9].callCount, 0)
})

test('OpenCode raw billing breakdown overrides native fields only when complete', t => {
  const folder = mkdtempSync(join(tmpdir(), 'wb-usage-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const store = new UsageStore(folder)
  const id = { providerName: 'OpenCode', providerId: 'oc', model: 'ds' }
  store.record({ ...id, usage: { prompt_tokens: 1200, completion_tokens: 300, opencode: { tokens: {
    input: 1200, output: 300, reasoning: 120, cache_read: 8000, cache_write_5m: 0, cache_write_1h: 0
  } } } })
  const [first] = store.getSummary()
  assert.equal(first.outputTokens, 300)
  assert.equal(first.cacheHitRate, 8000 / 9200)
  store.record({ ...id, usage: { prompt_tokens: 800, prompt_tokens_details: { cached_tokens: 500 },
    opencode: { tokens: { input: 300 } } } })
  const [combined] = store.getSummary()
  assert.equal(fullInput(combined), 10000)
  assert.equal(combined.cacheHitRate, .85)
})
