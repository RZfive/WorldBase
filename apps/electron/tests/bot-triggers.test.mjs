import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { normalizeBotTriggerProposal } from '../src/main/long-term-goals/bot-trigger-input.ts'
import { BotTriggerStore } from '../src/main/long-term-goals/bot-trigger-store.ts'
import { BotTriggerService } from '../src/main/long-term-goals/bot-triggers.ts'
import { botWorkspaceRoot } from '../src/main/long-term-goals/bot-workspace-fs.ts'

const ISO0 = Date.parse('2026-12-19T00:00:00.000Z')

function iso (ms) {
  return new Date(ms).toISOString()
}

function sha256 (value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex')
}

function emptySnapshot () {
  return { triggers: [], events: [], runtime: {}, webhookBaseUrl: null, webhookError: null }
}

function createService (t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-triggers-'))
  const storePath = overrides.storePath ?? path.join(root, 'state', 'bot-triggers.json')
  const store = overrides.store ?? new BotTriggerStore(storePath)
  const goals = overrides.goals ?? [{ id: 'g1', title: 'G1', status: 'active' }]
  const userDataPath = overrides.userDataPath ?? path.join(root, 'user-data')
  const canWake = overrides.canWake ?? (() => true)
  const state = {
    now: overrides.start ?? ISO0,
    fetcher: overrides.fetchImpl ?? (async () => new Response('ok', { status: 200 })),
    fetchCalls: [],
    changed: [],
    wakes: []
  }
  const service = new BotTriggerService({
    store,
    userDataPath,
    listGoals: () => goals,
    canWake: goalId => canWake(goalId),
    onWake: goalId => {
      state.wakes.push(goalId)
      if (overrides.onWake) overrides.onWake(goalId)
    },
    onChanged: snapshot => {
      state.changed.push(snapshot)
      if (overrides.onChanged) overrides.onChanged(snapshot)
    },
    now: () => state.now,
    fetchImpl: (url, init) => {
      state.fetchCalls.push({ url, init })
      return state.fetcher(url, init)
    },
    webhookPort: overrides.webhookPort ?? 0,
    watchFileTriggers: overrides.watchFileTriggers ?? false,
    backgroundLoops: overrides.backgroundLoops ?? false
  })
  t.after(() => {
    try {
      service.dispose()
    } catch {
      // Already disposed.
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, storePath, store, goals, userDataPath, state, service }
}

async function waitFor (predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

function httpRequest (targetUrl, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
    let gotResponse = false
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers: {
        ...headers,
        ...(payload !== null ? { 'content-length': payload.length } : {})
      },
      agent: false
    }, res => {
      gotResponse = true
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }))
    })
    req.on('error', error => {
      if (!gotResponse) reject(error)
    })
    if (payload !== null) req.write(payload)
    req.end()
  })
}

test('shared trigger types and service/store exports are present', async () => {
  const typesSource = fs.readFileSync(new URL('../src/shared/bot-trigger-types.ts', import.meta.url), 'utf8')
  const typeNames = [
    'BotTriggerKind',
    'BotUrlTriggerCondition',
    'BotTriggerBase',
    'BotFileTrigger',
    'BotUrlTrigger',
    'BotWebhookTrigger',
    'BotTrigger',
    'BotTriggerInput',
    'BotTriggerEvent',
    'BotTriggerRuntimeInfo',
    'BotTriggerSnapshot'
  ]
  for (const name of typeNames) {
    assert.match(typesSource, new RegExp(`export (?:type|interface) ${name}\\b`), name)
  }
  const serviceSource = fs.readFileSync(
    new URL('../src/main/long-term-goals/bot-triggers.ts', import.meta.url),
    'utf8'
  )
  assert.match(serviceSource, /export interface BotTriggerServiceOptions\b/)
  assert.match(serviceSource, /export class BotTriggerService\b/)
  assert.equal(typeof BotTriggerService, 'function')
  assert.equal(typeof BotTriggerStore, 'function')
  for (const method of [
    'start',
    'dispose',
    'list',
    'getSnapshot',
    'save',
    'remove',
    'deleteForGoal',
    'ingestFileChange',
    'checkUrlTrigger',
    'pendingEvents',
    'ackEvents'
  ]) {
    assert.equal(typeof BotTriggerService.prototype[method], 'function', method)
  }
})

test('conversation previews are complete, limited to public rule fields and checked before approval', () => {
  const proposal = normalizeBotTriggerProposal({
    kind: 'webhook', goalId: 'elsewhere', token: 'untrusted', path: 'ignored', bogus: true
  })
  assert.deepEqual(proposal, { kind: 'webhook', title: 'Webhook 触发', enabled: true, cooldownMinutes: 5 })
  assert.deepEqual(normalizeBotTriggerProposal({ kind: 'file_changed', path: 'docs/./a.txt', pattern: 'txt$' }), {
    kind: 'file_changed', title: '文件变更：docs/a.txt', enabled: true, cooldownMinutes: 5, path: 'docs/a.txt', pattern: 'txt$'
  })
  assert.deepEqual(normalizeBotTriggerProposal({ kind: 'url_changed', url: 'https://example.com/feed' }), {
    kind: 'url_changed', title: 'URL：example.com', url: 'https://example.com/feed',
    enabled: true, cooldownMinutes: 5, intervalMinutes: 15, condition: 'changed'
  })
  for (const input of [
    { id: 'a', kind: 'file_changed' },
    { id: 'a', kind: 'url_changed' },
    { kind: 'file_changed', path: '../escape' },
    { kind: 'file_changed', path: 'reports', pattern: '[' },
    { kind: 'url_changed', url: 'file:///reports' },
    { kind: 'url_changed', url: 'https://example.com', condition: 'match' },
    { kind: 'url_changed', url: 'https://example.com', intervalMinutes: 0 },
    { kind: 'webhook', cooldownMinutes: -1 },
    { kind: 'webhook', id: ' ' },
    { kind: 'bogus' }
  ]) assert.throws(() => normalizeBotTriggerProposal(input))
})

test('confirmed previews replace old filters and an invalid batch has no partial effects', t => {
  const { service, state, store } = createService(t)
  const [file, url] = service.saveBatch([
    { goalId: 'g1', kind: 'file_changed', path: 'notes', pattern: 'txt$' },
    { goalId: 'g1', kind: 'url_changed', url: 'https://example.com', pattern: 'v1', condition: 'match', selector: 'version' }
  ])
  assert.equal(state.changed.length, 1)
  const before = service.getSnapshot()
  const edits = [
    { id: file.id, kind: file.kind, path: 'reports' },
    { id: url.id, kind: url.kind, url: 'https://example.com/next' }
  ].map(input => ({ ...normalizeBotTriggerProposal(input), goalId: 'g1' }))
  assert.throws(() => service.saveBatch([...edits, { goalId: 'g1', kind: 'file_changed', path: '../bad' }]), /Trigger path/)
  assert.throws(() => service.saveBatch([...edits, edits[0]]), /same trigger/)
  assert.equal(state.changed.length, 1)
  assert.deepEqual(service.getSnapshot(), before)
  assert.deepEqual(store.getSnapshot(), before)
  const [newFile, newUrl] = service.saveBatch(edits)
  assert.equal(newFile.path, 'reports')
  assert.equal(newFile.pattern, undefined)
  assert.equal(newUrl.condition, 'changed')
  assert.equal(newUrl.pattern, undefined)
  assert.equal(newUrl.selector, undefined)
  assert.equal(state.changed.length, 2)
  assert.deepEqual(store.getSnapshot().triggers, [newFile, newUrl])
})

test('save rejects invalid goals, kinds, paths, patterns, URLs and numeric ranges', t => {
  const goals = [
    { id: 'g1', title: 'G1', status: 'active' },
    { id: 'g2', title: 'G2', status: 'active' }
  ]
  const { service } = createService(t, { goals })
  assert.throws(() => service.save({ goalId: 'missing', kind: 'file_changed', path: 'a.txt' }), /Bot not found/)
  assert.throws(() => service.save({ goalId: 'g1', kind: 'bogus' }), /Invalid trigger kind/)
  assert.throws(() => service.save({ kind: 'file_changed', path: 'a.txt' }), /Bot id is required/)
  for (const badPath of ['/etc/passwd', '~/secret', '../outside', 'a/../b', '', '   ', 'C:\\windows', '..\\x', '\\\\server']) {
    assert.throws(
      () => service.save({ goalId: 'g1', kind: 'file_changed', path: badPath }),
      /Trigger path/,
      String(badPath)
    )
  }
  for (const badPattern of ['[', '(unclosed']) {
    assert.throws(
      () => service.save({ goalId: 'g1', kind: 'file_changed', path: 'a.txt', pattern: badPattern }),
      /Invalid pattern/
    )
    assert.throws(
      () => service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com', pattern: badPattern }),
      /Invalid pattern/
    )
  }
  for (const badUrl of ['not a url', 'ftp://example.com/x', 'file:///tmp/x', '']) {
    assert.throws(
      () => service.save({ goalId: 'g1', kind: 'url_changed', url: badUrl }),
      /Trigger URL/,
      badUrl
    )
  }
  assert.throws(
    () => service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com', condition: 'match' }),
    /Pattern is required/
  )
  assert.throws(
    () => service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com', condition: 'not_match', pattern: '   ' }),
    /Pattern is required/
  )
  assert.throws(
    () => service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com', condition: 'sometimes' }),
    /Invalid URL trigger condition/
  )
  for (const badInterval of [0, 1.5, 1441, '15', -3]) {
    assert.throws(
      () => service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com', intervalMinutes: badInterval }),
      /intervalMinutes/,
      String(badInterval)
    )
  }
  for (const badCooldown of [-1, 1.5, 1441, '5', NaN]) {
    assert.throws(
      () => service.save({ goalId: 'g1', kind: 'file_changed', path: 'a.txt', cooldownMinutes: badCooldown }),
      /cooldownMinutes/,
      String(badCooldown)
    )
  }
  assert.throws(
    () => service.save({ goalId: 'g1', kind: 'file_changed', path: 'a.txt', enabled: 'yes' }),
    /enabled/
  )
  assert.throws(
    () => service.save({ goalId: 'g1', kind: 'file_changed', path: 'a.txt', title: 42 }),
    /Title/
  )
  assert.throws(
    () => service.save({ goalId: 'g1', kind: 'webhook', token: 123 }),
    /Invalid webhook token/
  )
  assert.equal(service.list().length, 0)
})

test('save applies defaults, generates tokens and updates without crossing goals', t => {
  const goals = [
    { id: 'g1', title: 'G1', status: 'active' },
    { id: 'g2', title: 'G2', status: 'active' }
  ]
  const { service, state } = createService(t, { goals })
  const fileTrigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes/./a.md' })
  assert.equal(fileTrigger.title, '文件变更：notes/a.md')
  assert.equal(fileTrigger.enabled, true)
  assert.equal(fileTrigger.cooldownMinutes, 5)
  assert.equal(fileTrigger.path, 'notes/a.md')
  assert.equal(fileTrigger.createdAt, iso(ISO0))
  assert.equal(fileTrigger.updatedAt, iso(ISO0))
  assert.match(fileTrigger.id, /^[0-9a-f-]{36}$/)
  assert.equal('pattern' in fileTrigger, false)

  const urlTrigger = service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com:8443/status' })
  assert.equal(urlTrigger.title, 'URL：example.com:8443')
  assert.equal(urlTrigger.intervalMinutes, 15)
  assert.equal(urlTrigger.condition, 'changed')
  assert.equal(urlTrigger.enabled, true)
  assert.equal(urlTrigger.cooldownMinutes, 5)

  const webhook = service.save({ goalId: 'g1', kind: 'webhook', enabled: false })
  assert.equal(webhook.title, 'Webhook 触发')
  assert.equal(webhook.enabled, false)
  assert.match(webhook.token, /^[0-9a-f]{48}$/)
  assert.equal(webhook.cooldownMinutes, 5)

  const customToken = service.save({
    goalId: 'g1',
    kind: 'webhook',
    enabled: false,
    token: '  custom-token-1  ',
    title: `  deploy  ${'x'.repeat(130)}`
  })
  assert.equal(customToken.token, 'custom-token-1')
  assert.equal(customToken.title.length, 120)
  assert.equal(customToken.title.startsWith('deploy'), true)

  state.now = ISO0 + 60_000
  const updatedWebhook = service.save({
    id: webhook.id,
    goalId: 'g1',
    kind: 'webhook',
    token: 'ignored-token',
    title: 'Deploy hook'
  })
  assert.equal(updatedWebhook.id, webhook.id)
  assert.equal(updatedWebhook.token, webhook.token)
  assert.equal(updatedWebhook.createdAt, iso(ISO0))
  assert.equal(updatedWebhook.updatedAt, iso(ISO0 + 60_000))
  assert.equal(updatedWebhook.title, 'Deploy hook')

  const updatedFile = service.save({ id: fileTrigger.id, kind: 'file_changed', cooldownMinutes: 0 })
  assert.equal(updatedFile.title, fileTrigger.title)
  assert.equal(updatedFile.path, 'notes/a.md')
  assert.equal(updatedFile.cooldownMinutes, 0)
  assert.equal(updatedFile.createdAt, iso(ISO0))

  const byId = service.save({ id: fileTrigger.id, kind: 'file_changed', title: 'Renamed' })
  assert.equal(byId.goalId, 'g1')
  assert.equal(byId.title, 'Renamed')

  assert.throws(
    () => service.save({ id: 'nope', goalId: 'g1', kind: 'file_changed', path: 'a.txt' }),
    /Trigger not found/
  )
  assert.throws(
    () => service.save({ id: webhook.id, goalId: 'g2', kind: 'webhook' }),
    /does not belong/
  )
  assert.throws(
    () => service.save({ id: fileTrigger.id, kind: 'url_changed', url: 'https://example.com' }),
    /kind cannot be changed/
  )
  const unchanged = service.list('g1').find(item => item.id === webhook.id)
  assert.equal(unchanged.goalId, 'g1')
  assert.equal(unchanged.title, 'Deploy hook')

  const retitled = service.save({ goalId: 'g1', kind: 'file_changed', path: 'b.txt', title: '   ' })
  assert.equal(retitled.title, '文件变更：b.txt')

  const keptDisabled = service.save({ id: webhook.id, kind: 'webhook', cooldownMinutes: 2 })
  assert.equal(keptDisabled.enabled, false)
  assert.equal(keptDisabled.cooldownMinutes, 2)

  updatedWebhook.title = 'mutated'
  assert.equal(service.list().find(item => item.id === updatedWebhook.id).title, 'Deploy hook')
})

test('store persists atomically and falls back to an empty snapshot for corrupt files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-triggers-store-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const storePath = path.join(root, 'nested', 'triggers.json')
  const store = new BotTriggerStore(storePath)
  assert.deepEqual(store.getSnapshot(), emptySnapshot())

  const snapshot = {
    triggers: [{
      id: 't1',
      goalId: 'g1',
      kind: 'file_changed',
      title: '文件变更：notes',
      enabled: true,
      cooldownMinutes: 5,
      createdAt: iso(ISO0),
      updatedAt: iso(ISO0),
      path: 'notes'
    }],
    events: [{
      id: 'e1',
      goalId: 'g1',
      triggerId: 't1',
      kind: 'file_changed',
      title: '文件变更：notes',
      summary: '文件变更：notes/a.md',
      payload: '["notes/a.md"]',
      occurredAt: iso(ISO0)
    }],
    runtime: { t1: { triggerId: 't1', lastFiredAt: iso(ISO0), lastError: null } },
    webhookBaseUrl: 'http://127.0.0.1:1234',
    webhookError: null
  }
  store.saveSnapshot(snapshot)
  assert.deepEqual(store.getSnapshot(), snapshot)
  assert.deepEqual(fs.readdirSync(path.dirname(storePath)), ['triggers.json'])

  fs.writeFileSync(storePath, '{not json')
  assert.deepEqual(store.getSnapshot(), emptySnapshot())
  fs.writeFileSync(storePath, JSON.stringify({ triggers: 'nope', events: [], runtime: {} }))
  assert.deepEqual(store.getSnapshot(), emptySnapshot())
  fs.writeFileSync(storePath, JSON.stringify([1, 2, 3]))
  assert.deepEqual(store.getSnapshot(), emptySnapshot())
  fs.writeFileSync(storePath, JSON.stringify({ triggers: [{ id: 't1' }], events: [], runtime: {} }))
  assert.deepEqual(store.getSnapshot(), emptySnapshot())
  fs.writeFileSync(storePath, JSON.stringify({ triggers: [], events: [], runtime: [] }))
  assert.deepEqual(store.getSnapshot(), emptySnapshot())

  fs.writeFileSync(path.join(root, 'file-not-dir'), 'x')
  const badStore = new BotTriggerStore(path.join(root, 'file-not-dir', 'x.json'))
  assert.doesNotThrow(() => badStore.saveSnapshot(snapshot))
})

test('service reloads triggers, pending events and runtime after restart', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-triggers-reload-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const userDataPath = path.join(root, 'user-data')
  const storePath = path.join(root, 'triggers.json')
  const goals = [{ id: 'g1', title: 'G1', status: 'active' }]

  const first = createService(t, { userDataPath, storePath, goals })
  const trigger = first.service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  first.state.now = ISO0 + 5000
  first.service.ingestFileChange(trigger.id, ['notes/a.md'])
  assert.equal(first.service.pendingEvents('g1').length, 1)

  const second = createService(t, { userDataPath, storePath, goals, start: ISO0 + 10_000 })
  second.service.start()
  const triggers = second.service.list('g1')
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].id, trigger.id)
  assert.equal(triggers[0].title, '文件变更：notes')
  assert.equal(triggers[0].createdAt, iso(ISO0))
  const events = second.service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].triggerId, trigger.id)
  assert.equal(events[0].occurredAt, iso(ISO0 + 5000))
  const snapshot = second.service.getSnapshot()
  assert.equal(snapshot.runtime[trigger.id].lastFiredAt, iso(ISO0 + 5000))
})

test('ingestFileChange filters by pattern, dedupes paths and enqueues one event', t => {
  const { service, state } = createService(t)
  const trigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', pattern: '\\.md$', cooldownMinutes: 0 })
  service.ingestFileChange(trigger.id, ['notes/a.txt'])
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(state.wakes.length, 0)

  state.now = ISO0 + 1000
  service.ingestFileChange(trigger.id, ['notes/a.md', 'notes\\b.md', 'notes/a.md', 'notes/c.txt', ''])
  const events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  const event = events[0]
  assert.equal(event.goalId, 'g1')
  assert.equal(event.triggerId, trigger.id)
  assert.equal(event.kind, 'file_changed')
  assert.equal(event.title, '文件变更：notes')
  assert.deepEqual(JSON.parse(event.payload), ['notes/a.md', 'notes/b.md'])
  assert.match(event.summary, /notes\/a\.md/)
  assert.equal(event.occurredAt, iso(ISO0 + 1000))
  assert.deepEqual(state.wakes, ['g1'])
  assert.equal(service.getSnapshot().runtime[trigger.id].lastFiredAt, iso(ISO0 + 1000))

  const all = service.save({ goalId: 'g1', kind: 'file_changed', path: 'any', cooldownMinutes: 0 })
  service.ingestFileChange(all.id, ['readme.txt'])
  const allEvent = service.pendingEvents('g1').find(item => item.triggerId === all.id)
  assert.ok(allEvent)
  assert.deepEqual(JSON.parse(allEvent.payload), ['readme.txt'])

  service.ingestFileChange('missing', ['x.txt'])
  service.ingestFileChange(all.id, [])
  const nonFile = service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com' })
  service.ingestFileChange(nonFile.id, ['x.txt'])
  assert.equal(service.pendingEvents('g1').length, 2)
})

test('file events merge per trigger, respect cooldown and cap the goal queue at 8', t => {
  const { service, state } = createService(t)
  const trigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 5 })
  const changedAfterSave = state.changed.length
  service.ingestFileChange(trigger.id, ['notes/one.md'])
  const firstEvent = service.pendingEvents('g1')[0]
  assert.ok(firstEvent)
  assert.deepEqual(state.wakes, ['g1'])

  state.now = ISO0 + 4 * 60_000
  service.ingestFileChange(trigger.id, ['notes/two.md'])
  const still = service.pendingEvents('g1')
  assert.equal(still.length, 1)
  assert.equal(still[0].id, firstEvent.id)
  assert.deepEqual(JSON.parse(still[0].payload), ['notes/one.md'])
  assert.equal(still[0].occurredAt, iso(ISO0))
  assert.equal(state.wakes.length, 1)
  assert.equal(state.changed.length, changedAfterSave + 1)

  state.now = ISO0 + 4 * 60_000 + 59_999
  service.ingestFileChange(trigger.id, ['notes/three.md'])
  assert.equal(state.wakes.length, 1)

  state.now = ISO0 + 5 * 60_000
  service.ingestFileChange(trigger.id, ['notes/four.md'])
  assert.equal(state.wakes.length, 2)
  const merged = service.pendingEvents('g1')
  assert.equal(merged.length, 1)
  assert.equal(merged[0].id, firstEvent.id)
  assert.deepEqual(JSON.parse(merged[0].payload), ['notes/four.md'])
  assert.equal(merged[0].occurredAt, iso(ISO0 + 5 * 60_000))
  assert.equal(service.getSnapshot().runtime[trigger.id].lastFiredAt, iso(ISO0 + 5 * 60_000))

  const extra = []
  for (let i = 0; i < 8; i += 1) {
    extra.push(service.save({ goalId: 'g1', kind: 'file_changed', path: `p${i}`, cooldownMinutes: 0 }))
  }
  state.now = ISO0 + 6 * 60_000
  for (const item of extra) service.ingestFileChange(item.id, [`${item.path}/x.txt`])
  const queue = service.pendingEvents('g1')
  assert.equal(queue.length, 8)
  assert.ok(!queue.some(item => item.triggerId === trigger.id))
  assert.deepEqual(queue.map(item => item.triggerId), extra.map(item => item.id))
})

test('cooldownMinutes 0 allows back-to-back triggers and wake exceptions keep events', t => {
  const { service, state } = createService(t, {
    onWake: () => {
      throw new Error('wake failed')
    }
  })
  const trigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  service.ingestFileChange(trigger.id, ['notes/a.md'])
  assert.equal(state.wakes.length, 1)
  service.ingestFileChange(trigger.id, ['notes/b.md'])
  assert.equal(state.wakes.length, 2)
  const events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.deepEqual(JSON.parse(events[0].payload), ['notes/b.md'])
  assert.equal(service.list().find(item => item.id === trigger.id).id, trigger.id)
  assert.ok(state.changed.length >= 2)
  assert.equal(state.changed[state.changed.length - 1].events.length, 1)
})

test('inactive goals drop events and canWake false suppresses onWake', t => {
  const goals = [{ id: 'g1', title: 'G1', status: 'active' }]
  const { service, state } = createService(t, { goals })
  const trigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  const changedAfterSave = state.changed.length
  goals[0].status = 'paused'
  service.ingestFileChange(trigger.id, ['notes/a.md'])
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(state.wakes.length, 0)
  assert.equal(state.changed.length, changedAfterSave)
  assert.equal(service.getSnapshot().runtime[trigger.id]?.lastFiredAt ?? null, null)

  goals[0].status = 'active'
  const quiet = createService(t, { canWake: () => false })
  const quietTrigger = quiet.service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  quiet.service.ingestFileChange(quietTrigger.id, ['notes/a.md'])
  assert.equal(quiet.service.pendingEvents('g1').length, 1)
  assert.equal(quiet.state.wakes.length, 0)

  goals.length = 0
  service.ingestFileChange(trigger.id, ['notes/b.md'])
  assert.equal(service.pendingEvents('g1').length, 0)
})

test('only an event delivered to a run rotates its ID when a newer notification is merged, even at the same timestamp', t => {
  const { service, store } = createService(t)
  const trigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  const send = () => service.ingestFileChange(trigger.id, ['notes/daily.md'])
  send()
  const initial = service.pendingEvents('g1')[0]
  send()
  const claimed = service.pendingEvents('g1', { forExecution: true })[0]
  assert.equal(initial.id, claimed.id)
  send()
  const latest = service.pendingEvents('g1')[0]
  assert.equal(latest.occurredAt, claimed.occurredAt)
  assert.notEqual(latest.id, claimed.id)
  service.ackEvents('g1', [claimed.id])
  assert.deepEqual(service.pendingEvents('g1'), [latest])
  assert.deepEqual(store.getSnapshot().events, [latest])
  service.ackEvents('g1', [latest.id])
  assert.deepEqual(store.getSnapshot().events, [])
})

test('paused, completed, removed and disabled URL checks neither fetch nor alter the last successful baseline', async t => {
  const { service, state, goals, store } = createService(t)
  const trigger = service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com/feed' })
  await service.checkUrlTrigger(trigger.id)
  const baseline = service.getSnapshot().runtime[trigger.id]
  state.now += 60_000
  state.fetcher = async () => new Response('new')
  for (const status of ['paused', 'completed', 'archived']) {
    goals[0].status = status
    await service.checkUrlTrigger(trigger.id)
  }
  const goal = goals.pop()
  await service.checkUrlTrigger(trigger.id)
  goals.push({ ...goal, status: 'active' })
  service.save({ ...trigger, enabled: false })
  await service.checkUrlTrigger(trigger.id)
  assert.equal(state.fetchCalls.length, 1)
  assert.deepEqual(store.getSnapshot().runtime[trigger.id], baseline)
  assert.equal(state.wakes.length, 0)
  service.save({ ...trigger, enabled: true })
  await service.checkUrlTrigger(trigger.id)
  assert.deepEqual(service.pendingEvents('g1').map(event => event.payload), ['new'])
})

test('late successes and failures cannot change URL state across pauses, reactivation or trigger edits', async t => {
  const { service, goals, state } = createService(t)
  const trigger = service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com/feed' })
  await service.checkUrlTrigger(trigger.id)
  const baseline = service.getSnapshot().runtime[trigger.id]
  const stale = Promise.withResolvers()
  state.fetcher = () => stale.promise
  const first = service.checkUrlTrigger(trigger.id)
  goals[0].status = 'paused'
  service.syncGoalStates(goals)
  assert.equal(state.fetchCalls.at(-1).init.signal.aborted, true)
  goals[0].status = 'active'
  service.syncGoalStates(goals)
  const fresh = Promise.withResolvers()
  state.fetcher = () => fresh.promise
  const second = service.checkUrlTrigger(trigger.id)
  assert.notEqual(first, second)
  stale.resolve(new Response('ignored'))
  await first
  assert.equal(service.checkUrlTrigger(trigger.id), second)
  assert.deepEqual(service.getSnapshot().runtime[trigger.id], baseline)
  goals[0].status = 'completed'
  fresh.reject(new Error('late fetch failure'))
  await second
  assert.deepEqual(service.getSnapshot().runtime[trigger.id], baseline)
  goals[0].status = 'active'
  const edit = Promise.withResolvers()
  state.fetcher = () => edit.promise
  const third = service.checkUrlTrigger(trigger.id)
  service.save({ ...trigger, enabled: false })
  assert.equal(state.fetchCalls.at(-1).init.signal.aborted, true)
  edit.resolve(new Response('ignored'))
  await third
  assert.deepEqual(service.getSnapshot().runtime[trigger.id], baseline)
  assert.equal(state.wakes.length, 0)
})

test('a paused Bot loaded from disk keeps its URL baseline and resumes exactly one periodic check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)) }
  const original = createService(t)
  const trigger = original.service.save({ goalId: 'g1', kind: 'url_changed', url: 'https://example.com/feed', intervalMinutes: 1 })
  await original.service.checkUrlTrigger(trigger.id)
  original.service.dispose()
  const { service, state, goals } = createService(t, {
    storePath: original.storePath, backgroundLoops: true, canWake: () => false,
    goals: [{ id: 'g1', status: 'paused' }], fetchImpl: async () => new Response('changed')
  })
  service.start()
  await tick(65_000)
  assert.equal(state.fetchCalls.length, 0)
  goals[0].status = 'active'
  service.syncGoalStates(goals)
  await tick(1_000)
  service.syncGoalStates(goals)
  await tick(1_000)
  assert.equal(state.fetchCalls.length, 1)
  assert.deepEqual(service.pendingEvents('g1').map(event => event.payload), ['changed'])
  await tick(60_000)
  assert.equal(state.fetchCalls.length, 2)
  goals[0].status = 'completed'
  service.syncGoalStates(goals)
  await tick(120_000)
  assert.equal(state.fetchCalls.length, 2)
  service.dispose()
  goals[0].status = 'active'
  service.syncGoalStates(goals)
  await service.checkUrlTrigger(trigger.id)
  await tick(65_000)
  assert.equal(state.fetchCalls.length, 2)
})

test('url changed condition records a fingerprint first and fires once on change', async t => {
  const { service, state } = createService(t)
  let body = 'version-1'
  state.fetcher = async () => new Response(body, { status: 200 })
  const trigger = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/status.json',
    cooldownMinutes: 0
  })
  await service.checkUrlTrigger(trigger.id)
  assert.equal(state.fetchCalls.length, 1)
  assert.equal(state.fetchCalls[0].url, 'https://example.com/status.json')
  assert.equal(state.fetchCalls[0].init.method, 'GET')
  assert.ok(state.fetchCalls[0].init.signal)
  let runtime = service.getSnapshot().runtime[trigger.id]
  assert.equal(runtime.fingerprint, sha256('version-1'))
  assert.equal(runtime.lastCheckedAt, iso(ISO0))
  assert.equal(runtime.lastError, null)
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(state.wakes.length, 0)

  state.now = ISO0 + 30_000
  await service.checkUrlTrigger(trigger.id)
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(service.getSnapshot().runtime[trigger.id].lastCheckedAt, iso(ISO0 + 30_000))

  state.now = ISO0 + 60_000
  body = 'version-2'
  await service.checkUrlTrigger(trigger.id)
  const events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'url_changed')
  assert.equal(events[0].triggerId, trigger.id)
  assert.equal(events[0].title, 'URL：example.com')
  assert.equal(events[0].payload, 'version-2')
  assert.equal(events[0].occurredAt, iso(ISO0 + 60_000))
  assert.match(events[0].summary, /URL 内容变化/)
  runtime = service.getSnapshot().runtime[trigger.id]
  assert.equal(runtime.fingerprint, sha256('version-2'))
  assert.equal(runtime.lastCheckedAt, iso(ISO0 + 60_000))
  assert.equal(runtime.lastFiredAt, iso(ISO0 + 60_000))
  assert.equal(runtime.lastError, null)
  assert.deepEqual(state.wakes, ['g1'])
  const lastChanged = state.changed[state.changed.length - 1]
  assert.equal(lastChanged.runtime[trigger.id].lastFiredAt, iso(ISO0 + 60_000))

  const snapshot = service.getSnapshot('g1')
  snapshot.triggers[0].title = 'mutated'
  assert.equal(service.list('g1')[0].title, 'URL：example.com')

  await service.checkUrlTrigger('missing')
  const fileTrigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes' })
  await service.checkUrlTrigger(fileTrigger.id)
  assert.equal(state.fetchCalls.length, 3)
})

test('match and not_match trigger on first truthy check and false→true transitions', async t => {
  const { service, state } = createService(t)
  let body = ''
  state.fetcher = async () => new Response(body, { status: 200 })
  const matchTrigger = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/a',
    condition: 'match',
    pattern: 'deploy-ok',
    cooldownMinutes: 0
  })
  body = 'nothing yet'
  await service.checkUrlTrigger(matchTrigger.id)
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(service.getSnapshot().runtime[matchTrigger.id].fingerprint, 'false')

  body = 'deploy-ok started'
  await service.checkUrlTrigger(matchTrigger.id)
  let events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].payload, 'deploy-ok started')
  assert.match(events[0].summary, /匹配条件成立/)
  assert.equal(service.getSnapshot().runtime[matchTrigger.id].fingerprint, 'true')
  service.ackEvents('g1', [events[0].id])

  await service.checkUrlTrigger(matchTrigger.id)
  assert.equal(service.pendingEvents('g1').length, 0)

  body = 'no longer'
  await service.checkUrlTrigger(matchTrigger.id)
  assert.equal(service.getSnapshot().runtime[matchTrigger.id].fingerprint, 'false')
  assert.equal(service.pendingEvents('g1').length, 0)

  body = 'deploy-ok again'
  await service.checkUrlTrigger(matchTrigger.id)
  assert.equal(service.pendingEvents('g1').length, 1)
  events = service.pendingEvents('g1')
  service.ackEvents('g1', events.map(event => event.id))

  const notMatch = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/b',
    condition: 'not_match',
    pattern: 'error',
    cooldownMinutes: 0
  })
  body = 'error found'
  await service.checkUrlTrigger(notMatch.id)
  assert.equal(service.getSnapshot().runtime[notMatch.id].fingerprint, 'false')
  assert.equal(service.pendingEvents('g1').length, 0)

  body = 'all clear'
  await service.checkUrlTrigger(notMatch.id)
  events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].triggerId, notMatch.id)
  assert.match(events[0].summary, /不再匹配条件/)
  assert.equal(service.getSnapshot().runtime[notMatch.id].fingerprint, 'true')

  const notMatchFirst = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/c',
    condition: 'not_match',
    pattern: 'error',
    cooldownMinutes: 0
  })
  body = 'fine'
  await service.checkUrlTrigger(notMatchFirst.id)
  events = service.pendingEvents('g1')
  assert.equal(events.length, 2)
  assert.ok(events.some(event => event.triggerId === notMatchFirst.id))
})

test('url selector extracts JSON values and reports invalid JSON or missing paths', async t => {
  const { service, state } = createService(t)
  let body = ''
  state.fetcher = async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
  const trigger = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://api.example.com/releases',
    selector: 'data.releases[0].version',
    cooldownMinutes: 0
  })
  body = JSON.stringify({ data: { releases: [{ version: '1.0.0' }, { version: '2.0.0' }] } })
  await service.checkUrlTrigger(trigger.id)
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(service.getSnapshot().runtime[trigger.id].fingerprint, sha256('"1.0.0"'))

  state.now = ISO0 + 1000
  body = JSON.stringify({ data: { releases: [{ version: '1.1.0' }] } })
  await service.checkUrlTrigger(trigger.id)
  const events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].payload, '"1.1.0"')

  const bracket = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://api.example.com/items',
    selector: "items[0]['name']",
    cooldownMinutes: 0
  })
  body = JSON.stringify({ items: [{ name: 'alpha' }] })
  await service.checkUrlTrigger(bracket.id)
  let runtime = service.getSnapshot().runtime[bracket.id]
  assert.equal(runtime.lastError, null)
  assert.equal(runtime.fingerprint, sha256('"alpha"'))

  const doubleQuote = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://api.example.com/items2',
    selector: 'items[0]["name"]',
    cooldownMinutes: 0
  })
  await service.checkUrlTrigger(doubleQuote.id)
  assert.equal(service.getSnapshot().runtime[doubleQuote.id].fingerprint, sha256('"alpha"'))

  const badJson = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://api.example.com/bad',
    selector: 'a.b',
    cooldownMinutes: 0
  })
  state.now = ISO0 + 2000
  body = 'not json'
  await service.checkUrlTrigger(badJson.id)
  runtime = service.getSnapshot().runtime[badJson.id]
  assert.match(runtime.lastError, /invalid JSON/)
  assert.equal(runtime.lastCheckedAt, iso(ISO0 + 2000))
  assert.equal(runtime.fingerprint ?? null, null)
  assert.equal(runtime.lastFiredAt ?? null, null)
  assert.equal(service.pendingEvents('g1').filter(event => event.triggerId === badJson.id).length, 0)

  state.now = ISO0 + 3000
  body = JSON.stringify({ a: { c: 1 } })
  await service.checkUrlTrigger(badJson.id)
  runtime = service.getSnapshot().runtime[badJson.id]
  assert.match(runtime.lastError, /selector not found/)
  assert.equal(runtime.fingerprint ?? null, null)

  state.now = ISO0 + 4000
  body = JSON.stringify({ a: { b: 'ok' } })
  await service.checkUrlTrigger(badJson.id)
  runtime = service.getSnapshot().runtime[badJson.id]
  assert.equal(runtime.lastError, null)
  assert.equal(runtime.fingerprint, sha256('"ok"'))
  assert.equal(service.pendingEvents('g1').filter(event => event.triggerId === badJson.id).length, 0)
})

test('url failures record lastError without triggering or throwing', async t => {
  const { service, state } = createService(t)
  const trigger = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/fail',
    cooldownMinutes: 0
  })
  state.fetcher = async () => new Response('server error', { status: 500 })
  state.now = ISO0 + 1000
  await service.checkUrlTrigger(trigger.id)
  let runtime = service.getSnapshot().runtime[trigger.id]
  assert.equal(runtime.lastError, 'HTTP 500')
  assert.equal(runtime.lastCheckedAt, iso(ISO0 + 1000))
  assert.equal(runtime.fingerprint ?? null, null)
  assert.equal(service.pendingEvents('g1').length, 0)

  state.fetcher = async () => {
    throw new Error('network down')
  }
  state.now = ISO0 + 2000
  await service.checkUrlTrigger(trigger.id)
  runtime = service.getSnapshot().runtime[trigger.id]
  assert.equal(runtime.lastError, 'network down')
  assert.equal(runtime.lastCheckedAt, iso(ISO0 + 2000))
  assert.equal(service.pendingEvents('g1').length, 0)

  state.fetcher = async () => new Response('good', { status: 200 })
  state.now = ISO0 + 3000
  await service.checkUrlTrigger(trigger.id)
  runtime = service.getSnapshot().runtime[trigger.id]
  assert.equal(runtime.lastError, null)
  assert.equal(runtime.fingerprint, sha256('good'))
  assert.equal(runtime.lastCheckedAt, iso(ISO0 + 3000))
  assert.equal(service.pendingEvents('g1').length, 0)

  state.fetcher = async () => new Response('a'.repeat(512 * 1024 + 1), { status: 200 })
  state.now = ISO0 + 4000
  await service.checkUrlTrigger(trigger.id)
  runtime = service.getSnapshot().runtime[trigger.id]
  assert.match(runtime.lastError, /response too large/)
  assert.equal(runtime.fingerprint, sha256('good'))
  assert.equal(runtime.lastCheckedAt, iso(ISO0 + 4000))

  state.fetcher = async () => new Response(null, { status: 204 })
  state.now = ISO0 + 5000
  await service.checkUrlTrigger(trigger.id)
  runtime = service.getSnapshot().runtime[trigger.id]
  assert.equal(runtime.lastError, null)
  assert.equal(runtime.fingerprint, sha256(''))
})

test('editing url check fields clears fingerprint state; concurrent checks share one fetch', async t => {
  const { service, state } = createService(t)
  let body = 'v1'
  let release = null
  state.fetcher = url => {
    if (url.endsWith('/deferred')) {
      return new Promise(resolve => {
        release = () => resolve(new Response(body, { status: 200 }))
      })
    }
    return Promise.resolve(new Response(body, { status: 200 }))
  }
  const trigger = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/feed',
    cooldownMinutes: 0
  })
  await service.checkUrlTrigger(trigger.id)
  const firstFp = sha256('v1')
  assert.equal(service.getSnapshot().runtime[trigger.id].fingerprint, firstFp)

  state.now = ISO0 + 1000
  const updated = service.save({
    id: trigger.id,
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/feed2'
  })
  assert.equal(updated.createdAt, iso(ISO0))
  assert.equal(updated.updatedAt, iso(ISO0 + 1000))
  assert.equal(service.getSnapshot().runtime[trigger.id].fingerprint, null)
  await service.checkUrlTrigger(trigger.id)
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(service.getSnapshot().runtime[trigger.id].fingerprint, firstFp)

  body = 'v2'
  state.now = ISO0 + 2000
  await service.checkUrlTrigger(trigger.id)
  assert.equal(service.pendingEvents('g1').length, 1)
  service.ackEvents('g1', service.pendingEvents('g1').map(event => event.id))

  const match = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/match',
    condition: 'match',
    pattern: 'alpha',
    cooldownMinutes: 0
  })
  body = 'alpha here'
  await service.checkUrlTrigger(match.id)
  assert.equal(service.getSnapshot().runtime[match.id].fingerprint, 'true')
  service.ackEvents('g1', service.pendingEvents('g1').map(event => event.id))
  const editedMatch = service.save({
    id: match.id,
    goalId: 'g1',
    kind: 'url_changed',
    condition: 'match',
    pattern: 'beta'
  })
  assert.equal(editedMatch.pattern, 'beta')
  assert.equal(service.getSnapshot().runtime[match.id].fingerprint, null)
  body = 'beta here'
  await service.checkUrlTrigger(match.id)
  const events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].triggerId, match.id)

  const selectorTrigger = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/json',
    selector: 'a.b',
    cooldownMinutes: 0
  })
  body = JSON.stringify({ a: { b: 1, c: 2 } })
  await service.checkUrlTrigger(selectorTrigger.id)
  assert.ok(service.getSnapshot().runtime[selectorTrigger.id].fingerprint)
  service.save({ id: selectorTrigger.id, goalId: 'g1', kind: 'url_changed', selector: 'a.c' })
  assert.equal(service.getSnapshot().runtime[selectorTrigger.id].fingerprint, null)

  const deferred = service.save({
    goalId: 'g1',
    kind: 'url_changed',
    url: 'https://example.com/deferred',
    cooldownMinutes: 0
  })
  body = 'deferred-body'
  const fetchesBefore = state.fetchCalls.length
  const p1 = service.checkUrlTrigger(deferred.id)
  const p2 = service.checkUrlTrigger(deferred.id)
  assert.equal(p1, p2)
  assert.equal(typeof release, 'function')
  release()
  await Promise.all([p1, p2])
  assert.equal(state.fetchCalls.length, fetchesBefore + 1)
  assert.equal(service.getSnapshot().runtime[deferred.id].fingerprint, sha256('deferred-body'))
})

test('webhook server authenticates requests, enqueues events and omits CORS headers', async t => {
  const { service, state } = createService(t, { webhookPort: 0 })
  const trigger = service.save({ goalId: 'g1', kind: 'webhook', title: 'Deploy hook', cooldownMinutes: 0 })
  const baseUrl = await waitFor(() => service.getSnapshot().webhookBaseUrl)
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const snapshot = service.getSnapshot()
  assert.equal(snapshot.webhookBaseUrl, baseUrl)
  assert.equal(snapshot.webhookError, null)
  const hookUrl = `${baseUrl}/hooks/bot/${encodeURIComponent('g1')}/${encodeURIComponent(trigger.id)}`

  const noAuth = await httpRequest(hookUrl, { method: 'POST', body: 'hello' })
  assert.equal(noAuth.status, 401)
  const wrongAuth = await httpRequest(hookUrl, {
    method: 'POST',
    headers: { authorization: 'Bearer nope' },
    body: 'hello'
  })
  assert.equal(wrongAuth.status, 401)
  const wrongExplicit = await httpRequest(hookUrl, {
    method: 'POST',
    headers: { 'x-bot-trigger-token': 'nope' },
    body: 'hello'
  })
  assert.equal(wrongExplicit.status, 401)
  assert.equal(service.pendingEvents('g1').length, 0)

  const okBearer = await httpRequest(hookUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${trigger.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'build' })
  })
  assert.equal(okBearer.status, 200)
  assert.deepEqual(JSON.parse(okBearer.body), { ok: true })
  assert.match(okBearer.headers['content-type'], /application\/json/)
  assert.equal(okBearer.headers['access-control-allow-origin'], undefined)
  assert.equal(noAuth.headers['access-control-allow-origin'], undefined)
  assert.equal(okBearer.headers['access-control-allow-methods'], undefined)
  assert.equal(okBearer.headers['access-control-allow-headers'], undefined)
  let events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'webhook')
  assert.equal(events[0].triggerId, trigger.id)
  assert.equal(events[0].goalId, 'g1')
  assert.equal(events[0].title, 'Deploy hook')
  assert.equal(events[0].summary, 'Webhook：Deploy hook')
  assert.equal(events[0].payload, JSON.stringify({ event: 'build' }))
  assert.equal(events[0].occurredAt, iso(ISO0))
  assert.deepEqual(state.wakes, ['g1'])
  service.ackEvents('g1', [events[0].id])

  state.now = ISO0 + 1000
  const okHeader = await httpRequest(hookUrl, {
    method: 'POST',
    headers: { 'x-bot-trigger-token': trigger.token },
    body: 'second'
  })
  assert.equal(okHeader.status, 200)
  events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.equal(events[0].payload, 'second')
  assert.equal(events[0].occurredAt, iso(ISO0 + 1000))
})

test('webhook enforces body limits, truncates payload and validates routes', async t => {
  const { service, state } = createService(t, { webhookPort: 0 })
  const trigger = service.save({
    goalId: 'g1',
    kind: 'webhook',
    title: 'T'.repeat(200),
    cooldownMinutes: 0
  })
  const baseUrl = await waitFor(() => service.getSnapshot().webhookBaseUrl)
  const hookUrl = `${baseUrl}/hooks/bot/g1/${trigger.id}`
  const auth = { authorization: `Bearer ${trigger.token}` }

  const tooBig = await httpRequest(hookUrl, { method: 'POST', headers: auth, body: 'x'.repeat(64 * 1024 + 1) })
  assert.equal(tooBig.status, 413)
  assert.equal(service.pendingEvents('g1').length, 0)
  const atLimit = await httpRequest(hookUrl, { method: 'POST', headers: auth, body: 'y'.repeat(64 * 1024) })
  assert.equal(atLimit.status, 200)
  const events = service.pendingEvents('g1')
  assert.equal(events.length, 1)
  assert.ok(Buffer.byteLength(events[0].payload, 'utf8') <= 16 * 1024)
  assert.ok(events[0].summary.length <= 500)
  assert.ok(events[0].title.length <= 120)
  assert.equal(events[0].title, 'T'.repeat(120))
  service.ackEvents('g1', events.map(event => event.id))

  const getHook = await httpRequest(hookUrl, { method: 'GET', headers: auth })
  assert.equal(getHook.status, 405)
  const unknownTrigger = await httpRequest(`${baseUrl}/hooks/bot/g1/missing-trigger`, {
    method: 'POST',
    headers: auth,
    body: 'x'
  })
  assert.equal(unknownTrigger.status, 404)
  const wrongGoal = await httpRequest(`${baseUrl}/hooks/bot/g2/${trigger.id}`, { method: 'POST', headers: auth, body: 'x' })
  assert.equal(wrongGoal.status, 404)
  const foreignPath = await httpRequest(`${baseUrl}/somewhere/else`, { method: 'POST', headers: auth, body: 'x' })
  assert.equal(foreignPath.status, 404)
  const emptyTrigger = await httpRequest(`${baseUrl}/hooks/bot/g1/`, { method: 'POST', headers: auth, body: 'x' })
  assert.equal(emptyTrigger.status, 400)
  const emptyGoal = await httpRequest(`${baseUrl}/hooks/bot//${trigger.id}`, { method: 'POST', headers: auth, body: 'x' })
  assert.equal(emptyGoal.status, 400)
  const badEscape = await httpRequest(`${baseUrl}/hooks/bot/g1/%E0%A4%A`, { method: 'POST', headers: auth, body: 'x' })
  assert.equal(badEscape.status, 400)
  const extraSegment = await httpRequest(`${baseUrl}/hooks/bot/g1/${trigger.id}/extra`, {
    method: 'POST',
    headers: auth,
    body: 'x'
  })
  assert.equal(extraSegment.status, 400)
  const fileTrigger = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes' })
  const fileRoute = await httpRequest(`${baseUrl}/hooks/bot/g1/${fileTrigger.id}`, { method: 'POST', headers: auth, body: 'x' })
  assert.equal(fileRoute.status, 404)
  assert.equal(service.pendingEvents('g1').length, 0)
})

test('webhook server only listens while an enabled webhook trigger exists', async t => {
  const { service, state } = createService(t, { webhookPort: 0 })
  service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes' })
  const webhook = service.save({ goalId: 'g1', kind: 'webhook', enabled: false })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(service.getSnapshot().webhookBaseUrl, null)
  assert.equal(service.getSnapshot().webhookError, null)

  const enabled = service.save({ id: webhook.id, goalId: 'g1', kind: 'webhook', enabled: true })
  assert.equal(enabled.enabled, true)
  const baseUrl = await waitFor(() => service.getSnapshot().webhookBaseUrl)
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const ok = await httpRequest(`${baseUrl}/hooks/bot/g1/${webhook.id}`, {
    method: 'POST',
    headers: { 'x-bot-trigger-token': webhook.token },
    body: 'hi'
  })
  assert.equal(ok.status, 200)
  assert.equal(service.pendingEvents('g1').length, 1)

  service.save({ id: webhook.id, goalId: 'g1', kind: 'webhook', enabled: false })
  assert.equal(service.getSnapshot().webhookBaseUrl, null)
  assert.equal(state.changed[state.changed.length - 1].webhookBaseUrl, null)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(service.getSnapshot().webhookBaseUrl, null)
})

test('goal scoping, ack, remove and deleteForGoal manage triggers, events and runtime', t => {
  const goals = [
    { id: 'g1', title: 'G1', status: 'active' },
    { id: 'g2', title: 'G2', status: 'active' }
  ]
  const { service, state, storePath } = createService(t, { goals })
  const t1 = service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  const t2 = service.save({ goalId: 'g2', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  state.now = ISO0 + 1000
  service.ingestFileChange(t1.id, ['notes/a.md'])
  state.now = ISO0 + 2000
  service.ingestFileChange(t2.id, ['notes/b.md'])

  assert.deepEqual(service.list('g1').map(trigger => trigger.id), [t1.id])
  assert.deepEqual(service.list('g2').map(trigger => trigger.id), [t2.id])
  assert.equal(service.list().length, 2)
  const snapG1 = service.getSnapshot('g1')
  assert.deepEqual(snapG1.triggers.map(trigger => trigger.id), [t1.id])
  assert.deepEqual(snapG1.events.map(event => event.goalId), ['g1'])
  assert.deepEqual(Object.keys(snapG1.runtime), [t1.id])
  const snapG2 = service.getSnapshot('g2')
  assert.deepEqual(snapG2.events.map(event => event.goalId), ['g2'])
  assert.deepEqual(Object.keys(snapG2.runtime), [t2.id])
  assert.equal(snapG1.webhookBaseUrl, null)

  const pending = service.pendingEvents('g1')
  pending[0].summary = 'mutated'
  assert.notEqual(service.pendingEvents('g1')[0].summary, 'mutated')

  const g1EventId = service.pendingEvents('g1')[0].id
  const changedBeforeAck = state.changed.length
  service.ackEvents('g1', ['missing-id'])
  assert.equal(service.pendingEvents('g1').length, 1)
  assert.equal(state.changed.length, changedBeforeAck)
  service.ackEvents('g2', [g1EventId])
  assert.equal(service.pendingEvents('g1').length, 1)
  service.ackEvents('g1', [g1EventId])
  assert.equal(service.pendingEvents('g1').length, 0)
  assert.equal(service.pendingEvents('g2').length, 1)
  assert.equal(state.changed.length, changedBeforeAck + 1)
  assert.equal(state.changed[state.changed.length - 1].events.length, 1)

  assert.equal(service.remove(t1.id, 'g2'), false)
  assert.equal(service.remove('missing'), false)
  assert.equal(service.remove(t1.id, 'g1'), true)
  assert.equal(service.list('g1').length, 0)
  assert.equal(service.getSnapshot().runtime[t1.id], undefined)
  assert.deepEqual(service.list('g2').map(trigger => trigger.id), [t2.id])

  service.deleteForGoal('g2')
  const snapshot = service.getSnapshot()
  assert.equal(snapshot.triggers.length, 0)
  assert.equal(snapshot.events.length, 0)
  assert.deepEqual(snapshot.runtime, {})
  const persisted = new BotTriggerStore(storePath).getSnapshot()
  assert.equal(persisted.triggers.length, 0)
  assert.equal(persisted.events.length, 0)
  assert.deepEqual(persisted.runtime, {})
})

test('onChanged gets clones and filtered snapshots keep global webhook fields', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-triggers-scope-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const storePath = path.join(root, 'triggers.json')
  const store = new BotTriggerStore(storePath)
  store.saveSnapshot({
    triggers: [{
      id: 't1',
      goalId: 'g1',
      kind: 'webhook',
      title: 'W',
      enabled: false,
      cooldownMinutes: 5,
      createdAt: iso(ISO0),
      updatedAt: iso(ISO0),
      token: 'abc'
    }],
    events: [],
    runtime: { t1: { triggerId: 't1', lastError: 'x' } },
    webhookBaseUrl: 'http://127.0.0.1:9999',
    webhookError: 'boom'
  })
  const service = new BotTriggerService({
    store,
    userDataPath: path.join(root, 'user-data'),
    listGoals: () => [{ id: 'g1', title: 'G1', status: 'active' }],
    canWake: () => false,
    onWake: () => {},
    now: () => ISO0,
    fetchImpl: async () => new Response(''),
    watchFileTriggers: false,
    backgroundLoops: false,
    webhookPort: 0
  })
  t.after(() => service.dispose())
  const filtered = service.getSnapshot('g1')
  assert.equal(filtered.webhookBaseUrl, 'http://127.0.0.1:9999')
  assert.equal(filtered.webhookError, 'boom')
  assert.equal(filtered.triggers.length, 1)
  const other = service.getSnapshot('g2')
  assert.equal(other.triggers.length, 0)
  assert.deepEqual(other.events, [])
  assert.deepEqual(other.runtime, {})
  assert.equal(other.webhookBaseUrl, 'http://127.0.0.1:9999')

  const received = []
  const second = new BotTriggerService({
    store: new BotTriggerStore(path.join(root, 'second.json')),
    userDataPath: path.join(root, 'user-data'),
    listGoals: () => [{ id: 'g1', title: 'G1', status: 'active' }],
    canWake: () => false,
    onWake: () => {},
    onChanged: snapshot => received.push(snapshot),
    now: () => ISO0,
    fetchImpl: async () => new Response(''),
    watchFileTriggers: false,
    backgroundLoops: false,
    webhookPort: 0
  })
  t.after(() => second.dispose())
  second.save({ goalId: 'g1', kind: 'file_changed', path: 'notes' })
  assert.equal(received.length, 1)
  assert.equal(received[0].triggers.length, 1)
  received[0].triggers.length = 0
  assert.equal(second.list().length, 1)
  assert.equal(new BotTriggerStore(path.join(root, 'second.json')).getSnapshot().triggers.length, 1)
})

test('file trigger watcher reacts to a real workspace file change', { timeout: 15000 }, async t => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-triggers-watch-'))
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }))
  const { service } = createService(t, {
    watchFileTriggers: true,
    backgroundLoops: true,
    userDataPath: dataRoot
  })
  service.save({ goalId: 'g1', kind: 'file_changed', path: 'notes', cooldownMinutes: 0 })
  const workspaceRoot = botWorkspaceRoot(dataRoot, 'g1')
  fs.mkdirSync(path.join(workspaceRoot, 'notes'), { recursive: true })
  service.start()
  await new Promise(resolve => setTimeout(resolve, 300))
  fs.writeFileSync(path.join(workspaceRoot, 'notes', 'hello.md'), 'hi')
  // macOS can deliver a queued parent-directory notification before the
  // file event. Wait for the actual file rather than the first nonempty batch.
  const event = await waitFor(() => service.pendingEvents('g1').find(item =>
    JSON.parse(item.payload).includes('notes/hello.md')), 10_000)
  assert.equal(event.kind, 'file_changed')
})
