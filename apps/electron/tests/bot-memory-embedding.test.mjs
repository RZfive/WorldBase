import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  botMemoryEmbeddingFingerprint,
  cosineSimilarity,
  embedBotMemoryTexts as embedBatch,
  prepareBotMemoryInputs
} from '../src/main/long-term-goals/bot-memory-embedding.ts'
import { searchExactBotMemory } from '../src/main/long-term-goals/bot-memory.ts'
import { probeEmbeddingModel } from '../src/main/settings/embedding-probe.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { BotMemoryVectorStore } from '../src/main/long-term-goals/bot-memory-vector-store.ts'

const baseConfig = {
  providerId: 'openai',
  baseUrl: 'http://embed.local/v1',
  apiKey: 'secret-key',
  modelId: 'text-embedding-3-small',
  dimensions: 3,
  distance: 'cosine',
  normalized: true,
  queryPrefix: 'query: ',
  documentPrefix: 'passage: '
}

const plainInputs = async texts => ({ texts, protected: texts.map(() => false) })
async function embedProtected (config, texts, kind, prepare, request, signal) {
  const result = await embedBatch(config, texts.map(text => ({ text, kind })), prepare, request, signal)
  return result.map(item => item.vector)
}

async function embedBotMemoryTexts (config, texts, kind, request, signal) {
  return embedProtected(config, texts, kind, plainInputs, request, signal)
}

function jsonResponse (body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => typeof body === 'string' ? body : JSON.stringify(body)
  }
}

test('native Rust filtering protects Bot vectors with chat redaction off and keeps local inspection out of history', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 30_000
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-embedding-privacy-'))
  const client = new RustHarnessClient({ workspace: root, dataDir: root, onEvent () {} })
  t.after(() => {
    client.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const prepare = (texts, inspectOnly) =>
    client.call('memory.prepareEmbedding', { texts, inspectOnly, includeIdentities: inspectOnly })
  const sent = []
  const request = async (_url, init) => {
    const { input } = JSON.parse(init.body)
    sent.push(...input)
    return jsonResponse({ data: input.map(() => ({ embedding: [1, 0, 0] })) })
  }
  assert.equal((await client.getPrivacyRedaction()).enabled, false)
  const config = { ...baseConfig, documentPrefix: 'prefix@example.org ' }
  const text = '项目联系人 alice@example.org password=not-a-real-password'
  await embedProtected(config, [text], 'document', prepare, request)
  assert.equal(sent.length, 1)
  assert.match(sent[0], /项目联系人/)
  assert.doesNotMatch(sent[0], /@|alice|prefix|not-a-real-password/)
  await client.savePrivacyRedaction(true)
  const checked = await prepareBotMemoryInputs(prepare, [text], true)
  assert.deepEqual(checked.identityGroups, [[1]])
  assert.deepEqual(checked.protected, [true])
  const entries = ['alice@EXAMPLE.ORG', 'Alice@example.org', '+86 138-0013-8000', '13800138001'].map((content, index) =>
    ({ goalId: 'a', kind: 'decision', title: '通知', id: String(index), content }))
  const email = await searchExactBotMemory(entries, 'a', [], '联系 alice@example.org', prepare)
  assert.equal(email.length, 1)
  assert.match(email[0], /alice@EXAMPLE.ORG/)
  const phone = await searchExactBotMemory(entries, 'a', [], '联系 13800138000', prepare)
  assert.equal(phone.length, 1)
  assert.match(phone[0], /138-0013-8000/)
  assert.deepEqual(await client.listPrivacyRedactions(), [])
  await embedProtected(config, [text], 'document', prepare, request)
  assert.equal(sent[1], sent[0])
  assert.ok((await client.listPrivacyRedactions()).length > 0)
  const baseEntry = { scopeType: 'agent', scopeId: 'test', memoryType: 'knowledge', pinned: false }
  for (const extra of [
    { title: 'public', summary: 'Refresh the checklist every Monday.' },
    { title: 'private', summary: 'Send updates to someone@example.org.' },
    { title: 'pinned', summary: 'Keep this note unchanged.', pinned: true },
    { title: 'user', summary: 'I prefer short answers.', scopeType: 'user' }
  ]) await client.saveMemory({ ...baseEntry, ...extra })
  assert.equal((await client.listMemory()).length, 4)
  assert.deepEqual((await client.listMemory({ forCompaction: true })).map(item => item.title), ['public'])
  // Across batch boundaries, even when the label is cached and redaction history is off.
  await client.savePrivacyRedaction(false)
  const secret = 'standalone-value-unique-to-this-test'
  const docs = Array.from({ length: 34 }, (_, i) => ({
    kind: 'document', text: i === 0 ? 'password=' + secret : 'public text ' + i
  }))
  const cached = await embedBatch(baseConfig, docs, prepare, request)
  docs[0].cached = cached[0]
  docs[33].text = 'unlabeled ' + secret
  await embedBatch(baseConfig, docs, prepare, request)
  assert.ok(sent.some(text => text.includes('unlabeled')))
  assert.ok(sent.every(text => !text.includes(secret)))
  const count = sent.length
  assert.deepEqual(await embedBatch(baseConfig, [{ kind: 'query', text: secret }, ...docs], prepare, request), [])
  assert.equal(sent.length, count)
})

test('botMemoryEmbeddingFingerprint is stable and changes with embedding fields', () => {
  const base = botMemoryEmbeddingFingerprint(baseConfig)
  const { providerId, modelId, dimensions, queryPrefix, documentPrefix, distance, normalized } = baseConfig
  const legacy = JSON.stringify({ providerId, modelId, dimensions, queryPrefix, documentPrefix, distance, normalized })
  assert.notEqual(base, createHash('sha256').update(legacy).digest('hex'))
  assert.match(base, /^[0-9a-f]{64}$/)
  assert.equal(botMemoryEmbeddingFingerprint({ ...baseConfig }), base)
  assert.equal(botMemoryEmbeddingFingerprint({ ...baseConfig, apiKey: 'another', baseUrl: 'http://other/v1' }), base)
  for (const patch of [
    { providerId: 'other' },
    { modelId: 'other' },
    { dimensions: 4 },
    { queryPrefix: 'q:' },
    { documentPrefix: 'd:' },
    { distance: 'dot' },
    { normalized: false }
  ]) {
    assert.notEqual(botMemoryEmbeddingFingerprint({ ...baseConfig, ...patch }), base)
  }
})

test('cached vectors depend on the masked input and are restored in the original order', async () => {
  const text = '标题\n内容\n第二行'
  const entry = { kind: 'document', text }
  let requests = 0
  const request = async (_url, init) => {
    requests++
    const { input } = JSON.parse(init.body)
    return jsonResponse({ data: input.map(() => ({ embedding: [1, requests] })) })
  }
  const [cached] = await embedBatch(baseConfig, [entry], plainInputs, request)
  assert.equal(cached.hash, createHash('sha256').update('passage: ' + text).digest('hex'))
  const next = await embedBatch(baseConfig, [
    { ...entry, text: 'changed', cached }, { ...entry, cached }
  ], plainInputs, request)
  assert.deepEqual(next[0].vector, [1, 2])
  assert.equal(next[1], cached)
  const [masked] = await embedBatch(baseConfig, [{ ...entry, cached }], async () => ({
    protected: [true], texts: ['passage: [REDACTED]']
  }), request)
  assert.notEqual(masked.hash, cached.hash)
  assert.deepEqual(masked.vector, [1, 3])
})

test('cosineSimilarity handles edge cases and clamps to [-1, 1]', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1)
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1)
  assert.equal(cosineSimilarity([1, 0], [1, 0, 1]), 0)
  assert.equal(cosineSimilarity([], []), 0)
  assert.equal(cosineSimilarity(null, [1]), 0)
  assert.equal(cosineSimilarity([1], undefined), 0)
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0)
  assert.equal(cosineSimilarity([1, Number.NaN], [1, 0]), 0)
  assert.equal(cosineSimilarity([1, Number.POSITIVE_INFINITY], [1, 0]), 0)
  assert.equal(cosineSimilarity([1, '1'], [1, 0]), 0)
  assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1)
  const big = cosineSimilarity([1e308, 1e308], [1e308, 1e308])
  assert.ok(big >= -1 && big <= 1 && Number.isFinite(big))
  assert.ok(Math.abs(cosineSimilarity([3, 4], [6, 8]) - 1) < 1e-12)
})

test('embedBotMemoryTexts posts OpenAI-compatible requests with query prefix, trimming, truncation and empty fallback', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const body = JSON.parse(init.body)
    return jsonResponse({ data: body.input.map((_, index) => ({ index, embedding: [1, index, 0.5] })) })
  }
  const long = '  ' + 'a'.repeat(8100) + '  '
  const result = await embedBotMemoryTexts(baseConfig, [' hello ', '', '   ', long], 'query', fetchImpl)
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.equal(url, 'http://embed.local/v1/embeddings')
  assert.equal(init.method, 'POST')
  assert.equal(init.headers['Content-Type'], 'application/json')
  assert.equal(init.headers.Authorization, 'Bearer secret-key')
  assert.ok(init.signal)
  const body = JSON.parse(init.body)
  assert.deepEqual(Object.keys(body).sort(), ['input', 'model'])
  assert.equal(body.model, 'text-embedding-3-small')
  assert.equal(body.input[0], 'query: hello')
  assert.equal(body.input[1], 'query:  ')
  assert.equal(body.input[2], 'query:  ')
  assert.equal(body.input[3], 'query: ' + 'a'.repeat(8000 - baseConfig.queryPrefix.length))
  assert.equal(result.length, 4)
  assert.deepEqual(result[0], [1, 0, 0.5])
  assert.deepEqual(result[3], [1, 3, 0.5])
})

test('embedBotMemoryTexts uses document prefix, omits Authorization without apiKey, and orders indexed responses', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return jsonResponse({
      data: [
        { index: 2, embedding: [0, 0, 1] },
        { index: 0, embedding: [1, 0, 0] },
        { index: 1, embedding: [0, 1, 0] }
      ]
    })
  }
  const result = await embedBotMemoryTexts({ ...baseConfig, apiKey: '' }, ['a', 'b ', ' c'], 'document', fetchImpl)
  assert.equal(calls[0].init.headers.Authorization, undefined)
  assert.equal(JSON.parse(calls[0].init.body).input[0], 'passage: a')
  assert.deepEqual(result, [[1, 0, 0], [0, 1, 0], [0, 0, 1]])
})

test('embedBotMemoryTexts keeps response order without indices and chunks requests in batches of 32', async () => {
  const calls = []
  const fetchImpl = async (_url, init) => {
    const { input } = JSON.parse(init.body)
    calls.push(input)
    return jsonResponse({ data: input.map((_, index) => ({ embedding: [index, 1] })) })
  }
  const texts = Array.from({ length: 40 }, (_, i) => 'text-' + i)
  const result = await embedBotMemoryTexts(
    { ...baseConfig, queryPrefix: undefined, documentPrefix: undefined }, texts, 'document', fetchImpl
  )
  assert.equal(calls.length, 2)
  assert.equal(calls[0].length, 32)
  assert.equal(calls[1].length, 8)
  assert.equal(calls[1][0], 'text-32')
  assert.equal(result.length, 40)
  assert.deepEqual(result[0], [0, 1])
  assert.deepEqual(result[31], [31, 1])
  assert.deepEqual(result[32], [0, 1])
  assert.deepEqual(result[39], [7, 1])
})

test('embedBotMemoryTexts returns no vectors and makes no request for empty input', async () => {
  let called = 0
  const result = await embedBotMemoryTexts(baseConfig, [], 'query', async () => {
    called++
    return jsonResponse({ data: [] })
  })
  assert.deepEqual(result, [])
  assert.equal(called, 0)
})

test('embedding failures never echo provider, network or malformed JSON text', async () => {
  const body = 'BODY'.repeat(60) + 'TAIL_MARKER'
  const errorFetch = async () => ({ ok: false, status: 503, text: async () => body, json: async () => ({}) })
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['x'], 'query', errorFetch),
    error => {
      assert.equal(error.message, 'embedding request failed: HTTP 503')
      return true
    }
  )
  const networkError = new Error('connect ECONNREFUSED')
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['x'], 'query', async () => { throw networkError }),
    err => err.message === 'embedding request failed'
  )
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['x'], 'query', async () => ({ ok: true, json: async () => JSON.parse('private') })),
    err => err.message === 'invalid embedding response'
  )
})

test('the privacy RPC receives complete prefixed batches before clipping, and only masked documents leave', async () => {
  const raw = 'x'.repeat(7977) + ' alice@example.org'
  const prepared = []
  const sent = []
  const config = { ...baseConfig, documentPrefix: 'bob@example.org ' }
  const prepare = async (texts, includeIdentities) => {
    assert.equal(includeIdentities, false)
    prepared.push(texts)
    return { texts: texts.map(value => value.replace(/\w+@example\.org/g, '[EMAIL]')), protected: texts.map(() => true) }
  }
  const request = async (_url, init) => {
    const { input } = JSON.parse(init.body)
    sent.push(...input)
    return jsonResponse({ data: input.map(() => ({ embedding: [0, 1, 2] })) })
  }
  const vectors = await embedProtected(config, Array(34).fill(raw), 'document', prepare, request)
  assert.deepEqual(prepared.map(items => items.length), [34])
  assert.equal(prepared[0][0], config.documentPrefix + raw)
  assert.ok(sent.every(text => text === '[EMAIL] ' + 'x'.repeat(7977) + ' [EMAIL]'))
  assert.equal(vectors.length, 34)
})

test('missing or invalid local protection cannot fall through to fetch or reveal RPC inputs', async () => {
  let sent = 0
  for (const prepare of [
    undefined, async () => { throw new Error('secret input') }, async () => ({}),
    async texts => ({ texts, protected: [] }), async texts => ({ texts, protected: [true] }),
    async () => ({ texts: ['other'], protected: [false] })
  ]) {
    await assert.rejects(
      embedProtected(baseConfig, ['secret input'], 'query', prepare, async () => { sent++ }),
      error => /protection/.test(error.message) && !error.message.includes('secret input')
    )
  }
  await assert.rejects(prepareBotMemoryInputs(plain => ({ texts: plain, protected: [false] }), ['q'], true))
  await assert.rejects(prepareBotMemoryInputs(() => ({
    texts: ['[EMAIL]'], protected: [true], identityGroups: [['invented']]
  }), ['q'], true))
  assert.equal(sent, 0)
})

test('protected queries never use a vector or confuse contacts with matching domains or partial names', async () => {
  const query = '查一下 alice@example.org 的记录'
  const prepare = async (texts, inspectOnly) => {
    return {
      texts: texts.map(() => '[EMAIL]'),
      protected: texts.map(() => true),
      ...(inspectOnly ? { identityGroups: texts.map(value =>
        (value.match(/\w+@example\.org/g) || []).map(id => id === 'alice@example.org' ? 1 : 2)) } : {})
    }
  }
  const request = async () => assert.fail('unexpected network')
  assert.deepEqual(await embedProtected(baseConfig, [query], 'query', prepare, request), [])
  const entries = ['bob', 'malice', 'alice@example.org bob', 'alice'].map((name, i) => ({
    goalId: 'a', kind: 'decision', title: '通知', id: String(i), content: '联系 ' + name + '@example.org'
  }))
  const found = await searchExactBotMemory(entries, 'a', [], query, prepare)
  assert.equal(found.length, 1)
  assert.match(found[0], /联系 alice@example.org/)
  assert.deepEqual(await searchExactBotMemory(entries, 'a', ['3'], query, prepare), [])
  assert.deepEqual(await searchExactBotMemory(entries, 'b', [], query, prepare), [])
  const token = await prepareBotMemoryInputs(prepare, ['token=private-value'], true)
  assert.deepEqual(token.identityGroups, [[]])
  assert.deepEqual(await searchExactBotMemory(entries, 'a', [], 'token=private-value', prepare), [])
})

test('embedding probe only sends a constant input and allowlisted diagnostics', async t => {
  const config = { ...baseConfig, queryPrefix: 'private@example.org', documentPrefix: 'secret' }
  let reply
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), { model: config.modelId, input: ['query: dimension probe'] })
    return reply()
  })
  for (const [code, status, expected] of [
    ['InvalidSubscription', 403, 'HTTP 403 InvalidSubscription'],
    ['invalid_api_key', 401, 'HTTP 401 invalid_api_key'],
    ['extra private@example.org', 400, 'HTTP 400']
  ]) {
    reply = () => jsonResponse({ error: { code, message: 'private@example.org' } }, status)
    assert.equal((await probeEmbeddingModel(config)).error, expected)
  }
  reply = () => { throw new Error('failed to connect with sensitive key') }
  assert.equal((await probeEmbeddingModel(config)).error, 'Embedding probe failed')
  reply = () => jsonResponse({ data: [{ embedding: [1, 2] }] })
  assert.equal((await probeEmbeddingModel(config)).dimensions, 2)
})

test('embedBotMemoryTexts rejects malformed payloads, invalid vectors and inconsistent dimensions', async () => {
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['a'], 'query', async () => jsonResponse({})),
    /missing data array/
  )
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['a'], 'query', async () => jsonResponse({ data: [{ embedding: [] }] })),
    /invalid vector/
  )
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['a'], 'query', async () => jsonResponse({ data: [{ embedding: [1, Number.NaN] }] })),
    /invalid vector/
  )
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['a', 'b'], 'query', async () => jsonResponse({
      data: [{ embedding: [1, 2] }, { embedding: [1, 2, 3] }]
    })),
    /inconsistent dimensions/
  )
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['a', 'b'], 'query', async () => jsonResponse({ data: [{ embedding: [1, 2] }] })),
    /count mismatch/
  )
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, ['a', 'b'], 'query', async () => jsonResponse({
      data: [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [1, 2] }]
    })),
    /invalid indices/
  )
  // Dimensions must agree across batches too.
  let batch = 0
  await assert.rejects(
    embedBotMemoryTexts(baseConfig, Array.from({ length: 33 }, (_, i) => 't' + i), 'query', async (_url, init) => {
      batch++
      const { input } = JSON.parse(init.body)
      return jsonResponse({ data: input.map(() => ({ embedding: batch === 1 ? [1, 2] : [1, 2, 3] })) })
    }),
    /inconsistent dimensions/
  )
})

test('BotMemoryVectorStore persists per-goal vectors and invalidates on fingerprint change', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-vectors-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'nested', 'dir', 'memory-vectors.json')
  const store = new BotMemoryVectorStore(file)
  assert.deepEqual(store.getGoal('bot-a', 'fp-1'), {})
  const entries = {
    m1: { hash: 'h1', vector: [1, 0, 0] },
    m2: { hash: 'h2', vector: [0, 1, 0] }
  }
  store.setGoal('bot-a', 'fp-1', entries)
  assert.ok(fs.existsSync(file))
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.goals['bot-a'].fingerprint, 'fp-1')
  assert.deepEqual(raw.goals['bot-a'].entries, entries)
  const reloaded = new BotMemoryVectorStore(file)
  assert.deepEqual(reloaded.getGoal('bot-a', 'fp-1'), entries)
  assert.deepEqual(reloaded.getGoal('bot-a', 'fp-2'), {})
  assert.deepEqual(reloaded.getGoal('missing', 'fp-1'), {})
  const copy = reloaded.getGoal('bot-a', 'fp-1')
  copy.m1.vector[0] = 99
  assert.deepEqual(reloaded.getGoal('bot-a', 'fp-1').m1.vector, [1, 0, 0])
  reloaded.setGoal('bot-a', 'fp-2', { m1: { hash: 'h1', vector: [0, 0, 1] } })
  assert.deepEqual(reloaded.getGoal('bot-a', 'fp-1'), {})
  assert.deepEqual(reloaded.getGoal('bot-a', 'fp-2'), { m1: { hash: 'h1', vector: [0, 0, 1] } })
})

test('BotMemoryVectorStore filters invalid entries and caps each goal at 512 vectors', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-vectors-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'memory-vectors.json')
  const store = new BotMemoryVectorStore(file)
  store.setGoal('bot-a', 'fp', {
    good: { hash: 'h', vector: [1, 2] },
    empty: { hash: 'h', vector: [] },
    notArray: { hash: 'h', vector: 'nope' },
    nan: { hash: 'h', vector: [1, Number.NaN] },
    inf: { hash: 'h', vector: [1, Number.POSITIVE_INFINITY] },
    missingHash: { vector: [1, 2] },
    badShape: null
  })
  assert.deepEqual(Object.keys(store.getGoal('bot-a', 'fp')), ['good'])
  const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [
    'id-' + i, { hash: 'h' + i, vector: [i, 1] }
  ]))
  store.setGoal('bot-a', 'fp', many)
  const stored = store.getGoal('bot-a', 'fp')
  assert.equal(Object.keys(stored).length, 512)
  assert.ok('id-0' in stored && 'id-511' in stored && !('id-512' in stored))
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.goals['bot-a'].entries.broken = { hash: 'x', vector: [Number.NaN] }
  fs.writeFileSync(file, JSON.stringify(raw))
  const reread = store.getGoal('bot-a', 'fp')
  assert.equal(Object.keys(reread).length, 512)
  assert.ok(!('broken' in reread))
})

test('BotMemoryVectorStore prunes by valid ids and fingerprint, deletes goals, and recovers from corrupt files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-vectors-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'memory-vectors.json')
  const store = new BotMemoryVectorStore(file)
  store.setGoal('bot-a', 'fp-1', {
    a: { hash: 'ha', vector: [1] },
    b: { hash: 'hb', vector: [2] },
    c: { hash: 'hc', vector: [3] }
  })
  store.setGoal('bot-b', 'fp-9', { x: { hash: 'hx', vector: [4] } })
  store.prune('bot-a', ['a', 'c'], 'fp-1')
  assert.deepEqual(Object.keys(new BotMemoryVectorStore(file).getGoal('bot-a', 'fp-1')).sort(), ['a', 'c'])
  assert.deepEqual(Object.keys(new BotMemoryVectorStore(file).getGoal('bot-b', 'fp-9')), ['x'])
  store.prune('bot-a', ['a'], 'other-fp')
  assert.deepEqual(new BotMemoryVectorStore(file).getGoal('bot-a', 'fp-1'), {})
  assert.deepEqual(new BotMemoryVectorStore(file).getGoal('bot-a', 'other-fp'), {})
  store.deleteGoal('bot-b')
  assert.deepEqual(new BotMemoryVectorStore(file).getGoal('bot-b', 'fp-9'), {})
  fs.writeFileSync(file, '{not valid json')
  assert.deepEqual(store.getGoal('bot-a', 'fp-1'), {})
  store.setGoal('bot-c', 'fp-2', { m: { hash: 'hm', vector: [9] } })
  assert.deepEqual(new BotMemoryVectorStore(file).getGoal('bot-c', 'fp-2'), { m: { hash: 'hm', vector: [9] } })
  fs.writeFileSync(file, JSON.stringify({ version: 1, goals: 'broken' }))
  assert.deepEqual(store.getGoal('bot-c', 'fp-2'), {})
})

test('stopping a Bot cancels pending embedding requests and prevents subsequent batches', async () => {
  const controller = new AbortController()
  let requests = 0
  const pending = embedBotMemoryTexts(baseConfig, Array(65).fill('entry'), 'document', async (_url, { signal }) => {
    requests++
    controller.abort(new Error('cancel memory preparation'))
    signal.throwIfAborted()
  }, controller.signal)
  await assert.rejects(pending, /cancel memory preparation/)
  assert.equal(requests, 1)
})
