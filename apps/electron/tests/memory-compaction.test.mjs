import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import {
  chunkMemoryEntriesForAiCompaction,
  extractJsonObjectCandidate,
  memoryCompactionDiagnostic,
  parseMemoryCompactionPlan,
  serializeMemoryEntryForAi
} from '../electron/main-process/ai/memory-compaction-plan.ts'
import { MEMORY_AI_COMPACTION_CHUNK_SIZE } from '../electron/main-process/constants.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'

test('compaction lists require a filter acknowledgement, ordinary memory lists remain compatible', async () => {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: process.cwd(), onEvent: () => {} })
  const calls = []
  client.call = async (method, params) => {
    calls.push([method, params])
    return { entries: [{ id: 'protected' }] }
  }
  assert.deepEqual(await client.listMemory(), [{ id: 'protected' }])
  assert.equal(Object.hasOwn(calls[0][1], 'forCompaction'), false)
  await assert.rejects(client.listMemory({ forCompaction: true, limit: 50000 }), /did not confirm/)
  assert.equal(calls[1][0], 'memory.list')
  assert.equal(calls[1][1].forCompaction, true)
  client.call = async () => ({ forCompaction: true, entries: [{ id: 'eligible' }] })
  assert.deepEqual(await client.listMemory({ forCompaction: true }), [{ id: 'eligible' }])
})

function makeEntry (id, overrides = {}) {
  return {
    id,
    scopeType: overrides.scopeType || 'user',
    scopeId: overrides.scopeId || 'local-user',
    memoryType: overrides.memoryType || 'knowledge',
    title: overrides.title || `title-${id}`,
    summary: overrides.summary || `summary-${id}`,
    details: '',
    tags: [],
    pinned: false,
    importance: 0.5,
    confidence: 0.5,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt: '2026-01-01T00:00:00.000Z',
    useCount: 0
  }
}

test('compaction excludes legacy transcript copies and preserves curated details', () => {
  const entry = { ...makeEntry('fact', { scopeType: 'agent' }), details: 'private text', sourceText: 'private source' }
  const legacy = serializeMemoryEntryForAi({ ...entry, tags: ['knowledge', 'insight'] })
  assert.doesNotMatch(JSON.stringify(legacy), /private/)
  assert.equal(serializeMemoryEntryForAi(entry).details, 'private text')
})

test('extractJsonObjectCandidate finds JSON in plain text, fences, and surrounding prose', () => {
  assert.deepEqual(JSON.parse(extractJsonObjectCandidate('{"deleteIds":[]}')), { deleteIds: [] })
  assert.deepEqual(
    JSON.parse(extractJsonObjectCandidate('```json\n{"deleteIds":["a"]}\n```')),
    { deleteIds: ['a'] }
  )
  assert.deepEqual(
    JSON.parse(extractJsonObjectCandidate('好的，方案如下：{"deleteIds":["a"]} 以上。')),
    { deleteIds: ['a'] }
  )
  assert.equal(extractJsonObjectCandidate('没有任何花括号的普通回复'), null)
  assert.equal(extractJsonObjectCandidate(''), null)
})

test('parseMemoryCompactionPlan strips inline thinking before extracting the plan', () => {
  const entries = [makeEntry('a'), makeEntry('b')]
  const raw = '<think>我需要判断哪些记忆该删……让我想想。</think>{"deleteIds":["a"],"mergeGroups":[],"updates":[]}'
  const plan = parseMemoryCompactionPlan(raw, entries)
  assert.deepEqual(plan.deleteIds, ['a'])
})

test('parseMemoryCompactionPlan drops unknown ids and dedupes', () => {
  const entries = [makeEntry('a'), makeEntry('b')]
  const plan = parseMemoryCompactionPlan(
    JSON.stringify({ deleteIds: ['a', 'ghost', 'a'], mergeGroups: [{ ids: ['a', 'ghost'] }], updates: [{ id: 'ghost', title: 'x' }] }),
    entries
  )
  assert.deepEqual(plan.deleteIds, ['a'])
  assert.equal(plan.mergeGroups?.length, 0)
  assert.equal(plan.updates?.length, 0)
})

test('compaction diagnostics exclude model output, parser causes and upstream request details', () => {
  const entries = [makeEntry('a')]
  for (const raw of ['private output', '{"private":["a"', '{"private": invalid}', '']) {
    assert.throws(
      () => parseMemoryCompactionPlan(raw, entries),
      error => {
        assert.equal(error.cause, undefined)
        assert.ok(error.message.length > 0)
        assert.doesNotMatch(error.message, /private|Unexpected token|preview/)
        assert.equal(memoryCompactionDiagnostic(error), error.message)
        return true
      }
    )
  }
  assert.doesNotMatch(memoryCompactionDiagnostic(new Error('private upstream error')), /private/)
})

test('oversized proposals are rejected in full before truncation can split a sensitive field', () => {
  const entries = [makeEntry('a'), makeEntry('b')]
  const oversized = length => 'x'.repeat(length - 5) + 'alice@example.org'
  for (const patch of [
    { title: oversized(80) }, { summary: oversized(420) }, { details: oversized(1200) },
    { tags: [oversized(40)] }, { tags: Array.from({ length: 13 }, (_, i) => 'tag-' + i) }
  ]) {
    for (const plan of [{ updates: [{ id: 'a', ...patch }] }, { mergeGroups: [{ ids: ['a', 'b'], ...patch }] }]) {
      assert.throws(() => parseMemoryCompactionPlan(JSON.stringify(plan), entries), error => {
        assert.equal(memoryCompactionDiagnostic(error), error.message)
        assert.doesNotMatch(error.message, /alice|example|xxx/)
        return true
      })
    }
  }
})

test('chunkMemoryEntriesForAiCompaction caps batches at the configured chunk size', () => {
  const entries = Array.from({ length: MEMORY_AI_COMPACTION_CHUNK_SIZE + 25 }, (_, index) => makeEntry(`entry-${index}`))
  const chunks = chunkMemoryEntriesForAiCompaction(entries)
  for (const chunk of chunks) {
    assert.ok(chunk.length <= MEMORY_AI_COMPACTION_CHUNK_SIZE)
  }
  assert.equal(chunks.reduce((sum, chunk) => sum + chunk.length, 0), entries.length)
})
