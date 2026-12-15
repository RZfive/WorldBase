import test from 'node:test'
import assert from 'node:assert/strict'
import { browserAddress, browserLoadErrorCode, createBrowserFinder, nextZoomPercent } from '../src/renderer/components/app/browser-controls.ts'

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
