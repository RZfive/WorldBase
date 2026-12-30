import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  assertPageAction, assertPageKey, assertPageTarget, requirePageTarget, pageReadExpression, pageResultForModel
} from '../src/shared/page-automation-security.ts'

test('page automation cannot read window state or drive the approval shell', () => {
  for (const url of ['file:///app/index.html', 'worldbase://app', 'about:blank', 'http://localhost:5173/#approval', 'https://name:pass@example.org']) {
    assert.throws(() => requirePageTarget(5, url, 'http://localhost:5173'))
  }
  assert.throws(() => requirePageTarget(null, 'https://example.org/'))
  const original = requirePageTarget(5, 'https://example.org/start')
  assertPageTarget(original, requirePageTarget(5, 'https://example.org/next'))
  assert.throws(() => assertPageTarget(original, requirePageTarget(6, 'https://example.org/start')))
  assert.throws(() => assertPageTarget(original, requirePageTarget(5, 'https://example.org:9443/')))
  for (const [key, modifiers] of [['V', ['ctrl']], ['V', ['Meta']], ['Insert', ['Shift']], ['Delete', ['Shift']], ['F12'], ['Paste']]) {
    assert.throws(() => assertPageKey(key, modifiers))
  }
  assertPageKey('Tab', ['Shift'])
  assertPageKey('Enter')
})

test('nested guest actions are all validated before any steps run', () => {
  const safe = [
    { type: 'input', selector: '#search', text: 'query' },
    { type: 'find', role: 'button' }, { type: 'click', ref: 'e1' }, { type: 'extract' },
    { type: 'navigate', url: 'https://example.org/help' }, { type: 'evaluate', script: ' document.readyState; ' }
  ]
  assertPageAction({ type: 'batch', actions: safe })
  for (const unsafe of [
    { type: 'evaluate', script: 'document.cookie' },
    { type: 'evaluate', script: 'document.title;fetch("/")' },
    { type: 'evaluate', script: 'window.electronAPI.respondAuthRequest()' },
    { type: 'navigate', url: 'https://name:pass@example.org/' },
    { type: 'navigate', url: 'javascript:alert(1)' },
    { type: 'find', selector: 'input[value^="secret"]' },
    { type: 'batch_input', fields: [{ selector: 'input[value="password"]' }] }
  ]) {
    assert.throws(() => assertPageAction({ type: 'batch', actions: [...safe, { type: 'batch', actions: [unsafe] }] }))
  }
})

test('model-visible content removes credentials, fragments and URL parameters from nested page data', () => {
  const data = pageResultForModel({
    url: 'https://name:private@example.org/path?token=private#private',
    links: [{ href: '/faq?token=private' }, { href: 'javascript:private' }],
    logs: ['GET https://example.org/bg?key=private', 'Authorization: Bearer private', 'cookie: private'],
    pageTarget: { origin: 'https://example.org', webContentsId: 5 }
  })
  assert.doesNotMatch(JSON.stringify(data), /private/)
  assert.equal(data.url, 'https://example.org/path')
  assert.equal(data.pageTarget.origin, 'https://example.org')
})

// Run the actual BrowserWebView guest code in a separate JS context. No host
// window or real page is required to verify what crosses this boundary.
const vue = await readFile(new URL('../src/renderer/components/app/BrowserWebView.vue', import.meta.url), 'utf8')
function section (start, end) {
  const from = vue.indexOf(start)
  const to = vue.indexOf(end, from)
  assert.ok(from >= 0 && to > from)
  return vue.slice(from, to)
}
const browser = stripTypeScriptTypes([
  section('async function executeInPage<T>', 'const ARTICLE_TEXT_LIMIT'),
  section('const MAX_ACTION_DEPTH', 'function canWebviewGo'),
  section('async function runAutomationAction(', 'function readWebviewUrl')
].join('\n'))

function guestFixture () {
  class Element {
    constructor (type, name) { this.type = type; this.name = name; this.value = 'protected-value' }
    closest (selector) { return this.type && selector.startsWith('input,') ? this : null }
    matches () { return ['password', 'hidden', 'file'].includes(this.type) }
    getAttribute () { return null }
    querySelectorAll () { return [] }
  }
  const fields = [new Element('password'), new Element('hidden'), new Element('file'), new Element('text', 'api_key')]
  const guest = {
    Element, window: {}, location: new URL('https://example.org/form?token=private'),
    document: {
      title: 'Guest form', readyState: 'complete',
      body: Object.assign(new Element(), { innerText: 'Public text' }),
      querySelectorAll: () => fields,
      querySelector: selector => fields[Number(selector.slice(2))]
    }
  }
  const host = {
    assertPageAction, assertPageTarget, requirePageTarget, pageReadExpression,
    getWebContentsId: () => 9, getURL: () => guest.location.href,
    cleanPageExecutionMessage: message => message,
    window: { setTimeout, clearTimeout, location: { origin: 'https://host.example.org' } },
    webviewRef: { value: { executeJavaScript: async code => {
      const result = await runInNewContext(code, guest)
      if (guest.redirectTo) guest.location = new URL(guest.redirectTo)
      return result
    } } }
  }
  const makeBrowser = new Function(...Object.keys(host), browser + '\nreturn {runAutomationAction, captureAutomationSnapshot}')
  return { guest, ...makeBrowser(...Object.values(host)) }
}

test('guest properties and plain text remain available while protected fields are omitted and cannot be targeted', async () => {
  const { runAutomationAction, captureAutomationSnapshot } = guestFixture()
  const snapshot = await captureAutomationSnapshot()
  assert.equal(snapshot.textPreview, 'Public text')
  assert.equal(snapshot.formFields.length, 0)
  assert.equal(snapshot.interactiveElements.length, 0)
  const title = await runAutomationAction({ type: 'evaluate', script: 'document.title' })
  assert.equal(title.result, 'Guest form')
  assert.equal((await runAutomationAction({ type: 'extract' })).text, 'Public text')
  for (let i = 0; i < 4; i++) {
    await assert.rejects(runAutomationAction({ type: 'extract', selector: '#f' + i }), /Protected/)
  }
})

test('a guest redirect aborts a batch before a second step can inspect the new origin', async () => {
  const { guest, runAutomationAction } = guestFixture()
  guest.redirectTo = 'https://other.example.org/'
  const step = { type: 'evaluate', script: 'document.title' }
  const result = await runAutomationAction({ type: 'batch', actions: [step, step] })
  assert.equal(result.ok, false)
  assert.equal(result.completed, 1)
  assert.match(result.error, /changed/)
})

test('semantic actions wait for a unique visible enabled control and never focus a protected or ambiguous match', async () => {
  const { guest, runAutomationAction } = guestFixture()
  let clock = 0
  let polls = 0
  const focused = []
  class Control extends guest.Element {
    constructor (label, type = 'text') {
      super(type, 'field')
      this.label = label
    }
    getAttribute (name) { return ({ role: 'textbox', 'aria-label': this.label })[name] ?? null }
    matches (selector) { return selector === ':disabled' ? this.disabled : super.matches(selector) }
    getBoundingClientRect () { return { width: this.hidden ? 0 : 80, height: 25 } }
    focus () { guest.document.activeElement = this; focused.push(this.label) }
  }
  const control = new Control('Destination    city')
  control.disabled = true
  const hidden = new Control('Destination city')
  hidden.hidden = true
  const candidates = [new Control('Destination city', 'password'), hidden, new Control('Destination city code')]
  guest.document.querySelectorAll = () => candidates
  guest.HTMLLabelElement = class {}
  guest.getComputedStyle = () => ({})
  guest.Date = { now: () => clock }
  guest.setTimeout = (callback, ms) => {
    clock += ms
    if (++polls === 1) candidates.push(control)
    if (polls === 2) control.disabled = false
    callback()
  }
  const action = { type: 'focus', role: 'textbox', name: 'Destination CITY' }
  await runAutomationAction(action)
  assert.equal(polls, 2)
  hidden.hidden = false
  await assert.rejects(runAutomationAction(action), /Multiple visible targets/)
  hidden.hidden = true
  control.disabled = true
  await assert.rejects(runAutomationAction(action), /disabled/)
  candidates.splice(1)
  await assert.rejects(runAutomationAction(action), /No visible/)
  assert.deepEqual(focused, ['Destination    city'])
})

test('one missing field consumes the wait budget without skipping remaining ready fields or bypassing cancelled edits', async () => {
  const { guest, runAutomationAction } = guestFixture()
  let clock = 0
  guest.Date = { now: () => clock }
  guest.setTimeout = (callback, ms) => { clock += ms; callback() }
  guest.getComputedStyle = () => ({})
  const events = []
  class FieldEvent {
    constructor (type, init) { this.type = type; Object.assign(this, init) }
  }
  guest.document.defaultView = { InputEvent: FieldEvent, Event: FieldEvent, getComputedStyle: guest.getComputedStyle }
  guest.HTMLInputElement = class Field extends guest.Element {
    constructor (name) {
      super('text', name)
      this.value = ''
      this.isConnected = true
      this.ownerDocument = guest.document
    }
    getBoundingClientRect () { return { width: 40, height: 20, x: 1, y: 1 } }
    cloneNode () { return new Field(this.name) }
    focus () { guest.document.activeElement = this }
    dispatchEvent (event) {
      assert.ok(event instanceof FieldEvent)
      events.push([this.name, event.type])
      return !(this.name === 'locked' && event.type === 'beforeinput' && event.cancelable)
    }
  }
  const ready = new guest.HTMLInputElement('ready')
  const locked = new guest.HTMLInputElement('locked')
  guest.document.querySelectorAll = selector =>
    selector === '#ready' ? [ready] : selector === '#locked' ? [locked] : []
  const result = await runAutomationAction({ type: 'batch_input', fields: [
    { selector: '#not-mounted', text: 'missing' },
    { selector: '#locked', text: 'blocked' },
    { selector: '#ready', text: 'saved' }
  ] })
  assert.equal(result.ok, false)
  assert.equal(result.skipped, 2)
  assert.equal(result.filled, 1)
  assert.equal(clock, 2500)
  assert.equal(locked.value, '')
  assert.equal(ready.value, 'saved')
  assert.deepEqual(events, [['locked', 'beforeinput'], ['ready', 'beforeinput'], ['ready', 'input'], ['ready', 'change']])
})

test('scroll targets a unique container and preserves its horizontal position without falling back to the top viewport', async () => {
  const { guest, runAutomationAction } = guestFixture()
  let topLevelCalls = 0
  guest.window.scrollTo = () => { topLevelCalls++ }
  guest.getComputedStyle = () => ({})
  const pane = Object.assign(new guest.Element(), {
    scrollLeft: 19, scrollTop: 12,
    getBoundingClientRect: () => ({ width: 120, height: 80 }),
    scrollTo ({ top, left, behavior }) {
      assert.equal(behavior, 'instant')
      this.scrollTop = Math.max(0, Math.min(500, top))
      this.scrollLeft = left
    }
  })
  guest.document.querySelectorAll = selector => selector === '#pane' ? [pane] : []
  const result = await runAutomationAction({ type: 'scroll', selector: '#pane', top: 800 })
  assert.deepEqual([result.top, result.left], [500, 19])
  const next = await runAutomationAction({ type: 'scroll', selector: '#pane', top: 15, left: 0 })
  assert.deepEqual([next.top, next.left], [15, 0])
  await assert.rejects(runAutomationAction({ type: 'scroll', frame: '#missing', top: 8 }), /scroll target/)
  assert.equal(topLevelCalls, 0)
})
