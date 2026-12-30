import { assertPageAction, requirePageTarget } from '../src/shared/page-automation-security.ts'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import {
  toolFillCurrentPageForm,
  toolInteractCurrentPage,
  toolReadCurrentPage,
  toolSaveCurrentPageAsDocument
} from '../src/main/ai-host/agent/tools/tool-active-page.ts'
import { validateAiBrowserTarget } from '../src/shared/web-target-validation.ts'

// Exercise the actual renderer dispatch and tool handlers with
// synthetic webviews. Both tabs have the same URL and different page state.
const source = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8')
const handlers = ['executePageAutomationOnHandle', 'handleBackgroundPageAutomationRequest', 'handlePageAutomationRequest']
const script = stripTypeScriptTypes(handlers.map(name => {
  const start = source.indexOf('async function ' + name + ' (')
  const end = source.indexOf('\n}', start)
  assert.ok(start >= 0 && end > start, 'missing page dispatcher ' + name)
  return source.slice(start, end + 2)
}).join('\n'))

function fixture ({ background = false } = {}) {
  const calls = []
  const saved = []
  const surfaces = new Map()
  const workspacePageSurface = { value: { appId: 'wsb-a' } }
  const switchTab = id => { workspacePageSurface.value.appId = 'wsb-' + id }
  const url = 'https://example.org/form'
  for (const [id, guest] of [['a', 201], ['b', 202]]) {
    const handle = {
      getWebContentsId: () => guest,
      getURL: () => url,
      runAutomationAction: async action => {
        calls.push([id, action.type])
        switchTab('b')
        return { ok: true, type: action.type }
      },
      captureAutomationSnapshot: async () => {
        calls.push([id, 'snapshot'])
        return { url, title: id, textPreview: 'state of ' + id, fullTextAvailable: true }
      }
    }
    surfaces.set(id, { kind: 'browser', handle, url, key: id, id, tabId: id })
  }
  let response
  const context = {
    assertPageAction, requirePageTarget,
    window: { electronAPI: { respondPageAutomationRequest: data => { response = data } } },
    chatCurrentConversationId: { value: background ? 'other' : 'chat' },
    currentView: { value: 'chat' },
    workspacePageSurface,
    workspaceBrowserSurfaces: surfaces,
    isScopedWorkspaceId: () => false,
    managedPage: () => undefined,
    needsFreshRead: new Set(),
    resolveWorkspaceAutomationHandle: id => surfaces.get(id)?.handle,
    resolvePageAutomationHandle: async id => surfaces.get(id)?.handle,
    backgroundHosts: { value: surfaces },
    backgroundHostSpecs: { value: surfaces },
    resolveBackgroundAutomationTarget: (_, tabId) => {
      const host = surfaces.get(tabId || workspacePageSurface.value.appId.slice(4))
      return { host, spec: host }
    },
    waitForBackgroundHostHandle: async id => surfaces.get(id)?.handle,
    lastWorkspaceTabRequestAt: 0,
    extractUserTimeoutMs: () => undefined,
    enqueuePageAutomation: (key, start, timeout, run) => run({ remainingMs: () => 5000, signal: new AbortController().signal }),
    waitForPageReady: async () => {},
    validateAiBrowserTarget
  }
  const run = new Function(...Object.keys(context), script + '\nreturn handlePageAutomationRequest')(...Object.values(context))
  const services = {
    conversationId: 'chat',
    persistDocumentArtifact: doc => saved.push(doc.plainText),
    async runPageAutomation (request, tabId, conversationId) {
      response = undefined
      await run({ request, tabId, conversationId })
      if (!response.ok) throw new Error(response.error)
      return response.result
    }
  }
  return {
    calls, saved, surfaces, switchTab, a: surfaces.get('a').handle,
    interact: toolInteractCurrentPage(services).handler,
    read: toolReadCurrentPage(services).handler,
    fill: toolFillCurrentPageForm(services).handler,
    save: toolSaveCurrentPageAsDocument(services).handler
  }
}

const click = { action: 'click', ref: 'e1' }

test('background navigation failure never passes off a Chromium error screen as the requested page', async () => {
  const f = fixture({ background: true })
  f.a.getLoadFailure = () => 'ERR_NAME_NOT_RESOLVED'
  await assert.rejects(f.read({}), /page_load_failed: ERR_NAME_NOT_RESOLVED/)
  await assert.rejects(f.interact(click), /page_load_failed/)
  assert.deepEqual(f.calls, [])
  f.a.getLoadFailure = () => null
  assert.equal((await f.read({})).tab_id, 'a')
})

test('implicit click returns the clicked tab state even if focus changes, without changing later reads', async () => {
  const f = fixture()
  const result = await f.interact(click)
  assert.equal(result.page.textPreview, 'state of a')
  assert.deepEqual(result.action_result, { ok: true, type: 'click' })
  assert.equal((await f.read({})).page.textPreview, 'state of b')
  assert.deepEqual(f.calls, [['a', 'click'], ['a', 'snapshot'], ['b', 'snapshot']])
})

test('a replacement guest with the same URL and tab id is never read as action feedback', async () => {
  const f = fixture()
  f.a.runAutomationAction = async () => {
    f.surfaces.set('a', f.surfaces.get('b'))
    return { ok: true, type: 'click' }
  }
  const result = await f.interact({ ...click, tab_id: 'a' })
  assert.equal(result.ok, true)
  assert.equal(result.page, undefined)
  assert.match(result.guidance, /read_current_page/)
  assert.deepEqual(f.calls, [])
})

test('background form feedback stays with the selected host even if another becomes newest', async () => {
  const f = fixture({ background: true })
  const result = await f.fill({ fields: [{ selector: '#name', text: 'Synthetic' }] })
  assert.equal(result.page.textPreview, 'state of a')
  assert.equal(result.tab_id, 'a')
  assert.deepEqual(f.calls, [['a', 'batch_input'], ['a', 'snapshot']])
})

test('a failed follow-up read does not turn an executed click into a failed action', async () => {
  const f = fixture()
  f.a.captureAutomationSnapshot = async () => { throw new Error('synthetic-view-destroyed') }
  const result = await f.interact({ ...click, tab_id: 'a' })
  assert.equal(result.ok, true)
  assert.equal(result.action_result.ok, true)
  assert.equal(result.page, undefined)
  assert.match(result.warning, /snapshot/i)
  assert.match(result.guidance, /read_current_page/)
  assert.doesNotMatch(JSON.stringify(result), /synthetic-view-destroyed|webContentsId/)
  assert.deepEqual(f.calls, [['a', 'click']])
})

test('form feedback preserves partial fills when the page becomes ineligible to read', async () => {
  const f = fixture()
  f.a.runAutomationAction = async () => {
    f.a.getURL = () => 'http://localhost/'
    return { ok: true, type: 'batch_input', filled: 1, skipped: 1 }
  }
  const result = await f.fill({ fields: [{ ref: 'e1', text: 'x' }, { ref: 'e2', text: 'y' }] })
  assert.equal(result.ok, true)
  assert.equal(result.action_result.filled, 1)
  assert.match(result.warning, /skipped 1/)
  assert.match(result.warning, /snapshot/i)
  assert.equal(result.page, undefined)
  assert.deepEqual(f.calls, [])
})

test('chunked page save never mixes in the newly active tab', async () => {
  const f = fixture()
  f.a.runAutomationAction = async action => {
    f.switchTab('b')
    return { ok: true, type: 'extract', text: action.offset ? 'end' : 'start', totalLength: 8 }
  }
  f.surfaces.get('b').handle.runAutomationAction = async () => ({ ok: true, type: 'extract', text: 'bad', totalLength: 8 })
  await f.save({})
  assert.deepEqual(f.saved, ['startend'])
})

test('chunked save aborts without persistence when the original tab was remounted', async () => {
  const f = fixture()
  f.a.runAutomationAction = async () => {
    f.surfaces.set('a', f.surfaces.get('b'))
    return { ok: true, type: 'extract', text: 'start', totalLength: 8 }
  }
  await assert.rejects(f.save({ tab_id: 'a' }), /original page is no longer mounted/)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.saved, [])
})

test('explicit snapshot opt-out and failed actions never capture the page', async () => {
  const f = fixture()
  assert.equal((await f.interact({ ...click, include_snapshot: false })).page, undefined)
  f.a.runAutomationAction = async () => ({ ok: false, type: 'click', error: 'missing ref' })
  const result = await f.interact({ ...click, tab_id: 'a' })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'missing ref')
  assert.deepEqual(f.calls, [['a', 'click']])
})

test('a shorter requested preview signals truncation even when the renderer had all text', async () => {
  const f = fixture()
  f.a.captureAutomationSnapshot = async () => ({ textPreview: 'x'.repeat(900), fullTextAvailable: true })
  const result = await f.read({ max_chars: 400 })
  assert.equal(result.page.fullTextAvailable, false)
  assert.match(result.page.textPreview, /truncated 500/)
  assert.match(result.guidance, /preview was truncated/)
})

test('timed out navigation warns to verify the original tab before retrying', async () => {
  const f = fixture()
  f.a.runAutomationAction = async () => ({ ok: true, type: 'click', navigated: true, navigationTimedOut: true })
  const result = await f.interact(click)
  assert.equal(result.ok, true)
  assert.equal(result.tab_id, 'a')
  assert.match(result.warning, /navigation/i)
  assert.match(result.guidance, /read_current_page/)
  assert.deepEqual(f.calls, [])
})

test('legacy callbacks retain explicit tab and conversation routing', async () => {
  const calls = []
  const result = await toolInteractCurrentPage({
    conversationId: 'legacy',
    interactWithActivePage: async (action, tabId, chat) => {
      calls.push([action.type, tabId, chat])
      return { ok: true, type: 'click' }
    },
    readActivePage: async (mode, tabId, chat) => {
      calls.push([mode, tabId, chat])
      return { textPreview: 'done', fullTextAvailable: true }
    }
  }).handler({ ...click, tab_id: ' a ' })
  assert.equal(result.page.textPreview, 'done')
  assert.deepEqual(calls, [['click', 'a', 'legacy'], ['interactive', 'a', 'legacy']])
})

test('a reload on the same origin and guest requires a fresh observation before clicking', async () => {
  const f = fixture()
  f.a.getDocumentVersion = () => 1
  await f.read({ tab_id: 'a' })
  f.a.getDocumentVersion = () => 2
  await assert.rejects(f.interact({ ...click, tab_id: 'a' }), /document changed/)
  assert.deepEqual(f.calls, [['a', 'snapshot']])
  await f.read({ tab_id: 'a' })
  assert.equal((await f.interact({ ...click, tab_id: 'a' })).ok, true)
})

test('a redirect across origins on the same guest cannot supply post-action feedback', async () => {
  const f = fixture()
  f.a.runAutomationAction = async () => {
    f.a.getURL = () => 'https://other.example/form'
    return { ok: true, type: 'click' }
  }
  const result = await f.interact({ ...click, tab_id: 'a' })
  assert.equal(result.ok, true)
  assert.equal(result.page, undefined)
  assert.match(result.guidance, /read_current_page/)
  assert.deepEqual(f.calls, [])
})

test('control names, combined locators and delayed confirmation work in one validated batch', async () => {
  const f = fixture()
  const requests = []
  f.a.runAutomationAction = async action => {
    requests.push(action)
    return { ok: true, type: action.type, completed: action.actions.length }
  }
  const result = await f.interact({ action: 'batch', actions: [
    { action: 'batch_input', fields: [{ selector: '#code', name: 'Reference', role: 'textbox', text: 'X' }] },
    { type: 'click', role: 'button', name: 'Lookup' },
    { action: 'wait_for', text: 'Found', timeout_ms: 1000 }
  ] })
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].actions[0].fields, [{ selector: '#code', name: 'Reference', role: 'textbox', text: 'X', append: false }])
  assert.deepEqual(requests[0].actions[1], { type: 'click', role: 'button', name: 'Lookup' })
  assert.equal(result.action_result.completed, 3)
  assert.equal(result.page.textPreview, 'state of a')
  assert.deepEqual(f.calls, [['a', 'snapshot']])
})

test('invalid fields or later steps cannot silently drop out of a submitted form', async () => {
  const f = fixture()
  for (const invalid of [
    null, { action: 'click', role: 'button' }, { action: 'press_key', name: '', key: 'Enter' },
    { action: 'batch_input', fields: [{ ref: 'e1', text: 'x' }, { text: 'missing target' }] },
    { action: 'input', name: 'Code' }, { action: 'click', name: 'Send', tab_id: 'b' }
  ]) {
    await assert.rejects(f.interact({ action: 'batch', actions: [click, invalid, click] }))
  }
  await assert.rejects(f.fill({ fields: [{ name: 'A', text: 'one' }, null] }))
  assert.deepEqual(f.calls, [])
})

test('after a wait the current page is evidence without a second interaction', async () => {
  const f = fixture({ background: true })
  const result = await f.interact({ action: 'wait_for', text: 'ready', timeout_ms: 300 })
  assert.equal(result.page.textPreview, 'state of a')
  assert.deepEqual(f.calls, [['a', 'wait_for'], ['a', 'snapshot']])
})

test('partial batch feedback retains the completed steps and warns against replay', async () => {
  const f = fixture()
  f.a.runAutomationAction = async () => ({ ok: false, type: 'batch', completed: 1, error: 'not ready' })
  const result = await f.interact({ action: 'batch', actions: [click, { action: 'wait_for', text: 'Success' }] })
  assert.equal(result.ok, false)
  assert.equal(result.action_result.completed, 1)
  assert.match(result.guidance, /Do not replay/)
  assert.deepEqual(f.calls, [])
})
