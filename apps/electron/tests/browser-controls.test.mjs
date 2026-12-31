import test from 'node:test'
import assert from 'node:assert/strict'
import { browserAddress, browserLoadErrorCode, createBrowserFinder, nextZoomPercent } from '../src/renderer/components/app/browser-controls.ts'
import { createBackgroundPageCache } from '../src/renderer/components/app/background-page-cache.ts'

test('address bar resolves local dev servers and domains, allowing only web protocols', () => {
  assert.equal(browserAddress(' localhost:8080/folder '), 'http://localhost:8080/folder')
  assert.equal(browserAddress('127.0.0.1:5173/a'), 'http://127.0.0.1:5173/a')
  assert.equal(browserAddress('[::1]:8080'), 'http://[::1]:8080/')
  assert.equal(browserAddress('example.com:8080'), 'https://example.com:8080/')
  assert.equal(browserAddress('https://example.org/?q=two words'), 'https://example.org/?q=two%20words')
  for (const input of ['', 'two words', 'http://', 'localhost:90900', 'file:///local', 'javascript:void(0)', 'data:,test']) {
    assert.equal(browserAddress(input), null, input)
  }
})

test('zoom respects observed browser factors, step limits and reset', () => {
  assert.equal(nextZoomPercent(65, 1), 67)
  assert.equal(nextZoomPercent(125, -1), 110)
  assert.equal(nextZoomPercent(110, 0), 100)
  assert.equal(nextZoomPercent(50, -1), 50)
  assert.equal(nextZoomPercent(300, 1), 300)
})

test('find ignores stale and incomplete matches and discards outstanding work on navigation', async () => {
  const calls = []
  const guest = {
    findInPage (text, options) { calls.push({ text, ...options }); return calls.length },
    stopFindInPage (action) { calls.push(action) }
  }
  const finder = createBrowserFinder(() => guest)
  finder.input('April')
  finder.search()
  assert.deepEqual(calls[0], { text: 'April', forward: true, findNext: true })
  finder.receive({ requestId: 1, matches: 4, activeMatchOrdinal: 1, finalUpdate: false })
  assert.equal(finder.state.pending, true)
  finder.receive({ requestId: 1, matches: -1, activeMatchOrdinal: -1, finalUpdate: true })
  assert.equal(finder.state.total, 4)
  assert.equal(finder.state.active, 1)
  assert.equal(finder.state.pending, false)
  finder.search(false)
  assert.deepEqual(calls[1], { text: 'April', forward: false, findNext: false })
  finder.receive({ requestId: 1, matches: 20, activeMatchOrdinal: 5, finalUpdate: true })
  assert.equal(finder.state.total, 4)
  finder.input('May')
  assert.equal(calls[2], 'clearSelection')
  finder.receive({ requestId: 2, matches: 20, activeMatchOrdinal: 6, finalUpdate: true })
  assert.equal(finder.state.total, 0)
  finder.clear()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(calls.length, 3)
  assert.equal(finder.state.text, '')
})

test('detached guest and load errors yield bounded messages', () => {
  const finder = createBrowserFinder(() => null)
  finder.input('page')
  finder.search()
  assert.equal(finder.state.failed, true)
  assert.equal(finder.state.pending, false)
  assert.equal(browserLoadErrorCode(new Error('ERR_EMPTY_RESPONSE (-324) loading http://localhost/')), 'ERR_EMPTY_RESPONSE')
  assert.equal(browserLoadErrorCode('unclassified exception'), '')
})

function cacheFixture (t, size, limit) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pages = new Map()
  for (let i = 0; i < size; i++) {
    const page = {
      id: i, lastUsed: i, version: 0, guest: i + 1, url: 'https://fixture.test/' + i,
      handle: {
        getURL: () => page.url, getDocumentVersion: () => page.version,
        getWebContentsId: () => page.guest,
        isLoading: () => page.loading, canSuspend: async () => true
      }
    }
    pages.set(i, page)
  }
  const cache = createBackgroundPageCache(pages, limit, page => page.busy, page => pages.delete(page.id))
  t.after(() => cache.dispose())
  async function flush () {
    t.mock.timers.tick(1000)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { ...cache, pages, flush }
}

test('overlapping loads and queues release idle guests on settlement without polling', async t => {
  const { pages, schedule, flush } = cacheFixture(t, 10, 4)
  for (const page of pages.values()) page.loading = true
  schedule()
  await flush()
  assert.equal(pages.size, 10)
  for (const page of pages.values()) page.loading = false
  pages.get(0).busy = true
  pages.get(1).handle.canSuspend = async () => { throw new Error('guest timed out') }
  pages.get(2).handle.canSuspend = async () => false
  await flush()
  assert.equal(pages.size, 10)
  schedule()
  await flush()
  assert.deepEqual([...pages.keys()], [0, 1, 2, 9])
})

test('a stale guest response cannot discard a navigated, touched, replaced or busy page', async t => {
  const { pages, schedule, flush } = cacheFixture(t, 9, 1)
  const changes = [
    page => page.version++,
    page => page.guest++,
    page => { page.url += '#changed' },
    page => page.lastUsed++,
    page => { page.handle = { ...page.handle } },
    page => { pages.set(page.id, { ...page }) },
    page => { page.busy = true },
    page => { page.loading = true }
  ]
  changes.forEach((change, id) => {
    const page = pages.get(id)
    page.handle.canSuspend = async () => { change(page); return true }
  })
  schedule()
  await flush()
  assert.deepEqual([...pages.keys()], [0, 1, 2, 3, 4, 5, 6, 7])
})

test('protected forms are checked again on use or navigation, not on unrelated queue bursts', async t => {
  const { pages, schedule, flush } = cacheFixture(t, 2, 1)
  const first = pages.get(0)
  pages.get(1).busy = true
  let probes = 0
  first.handle.canSuspend = async () => ++probes === 3
  schedule()
  await flush()
  schedule()
  await flush()
  assert.equal(probes, 1)
  first.lastUsed++
  schedule()
  await flush()
  assert.equal(probes, 2)
  first.version++
  schedule()
  await flush()
  assert.deepEqual([...pages.keys()], [1])
})

test('cleanup during inspection cancels removal, and a pending pass never overlaps it', async t => {
  const { pages, schedule, flush, dispose } = cacheFixture(t, 2, 1)
  const pending = Promise.withResolvers()
  let probes = 0
  pages.get(0).handle.canSuspend = () => { probes++; return pending.promise }
  schedule()
  await flush()
  schedule()
  await flush()
  assert.equal(probes, 1)
  dispose()
  pending.resolve(true)
  await flush()
  assert.equal(pages.size, 2)
})
