// Exercise the ordinary conversation through the same renderer callbacks as
// the desktop tools. All guests run in bot-webview-smoke's disposable profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

module.exports = async function checkChatBrowser ({ run, invoke, win, webContents, workspace }) {
  const owner = 'chat-fixture'
  const manage = async (action, extra = {}) => {
    const result = await invoke(owner, 'manage', { action, ...extra })
    assert.ok(result.ok && result.result.ok, JSON.stringify(result))
    return result.result
  }
  const read = async tabId => {
    const result = await invoke(owner, 'page', { tabId, type: 'snapshot' })
    assert.ok(result.ok, result.error)
    return result.result
  }
  const act = (action, tabId) => invoke(owner, 'page', { type: 'action', action, tabId })
  const open = async slug => {
    const r = await manage('activate', { kind: 'browser', openBrowserUrl: 'https://fixture.test/' + slug })
    assert.ok(r.tab.id && r.ready && !r.visible, JSON.stringify(r))
    return r.tab.id
  }
  const { view, tabs, check, hide } = workspace
  const editor = '.chat-bottom-dock .chat-input textarea'
  const show = () => run("document.querySelector('[data-testid=chat-pages-open]').click()")
  const toggle = () => run("document.querySelector('[data-testid=browser-takeover]').click()")
  await run("window.changeChat('chat-fixture')")
  await delay(100)
  const a = await open('A')
  const initial = (await read(a)).pageTarget.webContentsId
  const guest = webContents.fromId(initial)
  assert.ok(guest.isAudioMuted())
  await check(initial)
  assert.equal(win.isVisible(), false)
  assert.equal(await guest.executeJavaScript("localStorage.getItem('synthetic-session')"), 'from-bot')
  await guest.executeJavaScript("localStorage.setItem('synthetic-session', 'same-profile')")
  const b = await open('B')
  const second = webContents.fromId((await read(b)).pageTarget.webContentsId)
  assert.equal(await second.executeJavaScript("localStorage.getItem('synthetic-session')"), 'same-profile')
  assert.equal((await manage('list')).tabs.filter(t => t.background).length, 2)
  await manage('activate', { tabId: a })
  assert.equal((await read()).url, 'https://fixture.test/A')
  await check(initial)
  await show()
  await check(initial, editor)
  const click = { type: 'click', selector: '#review' }
  const late = act({ type: 'batch', actions: [{ type: 'wait', timeoutMs: 5 }, { type: 'wait', timeoutMs: 350 }, click] })
  await delay(60)
  await run('window.cancelLastPageCall()')
  assert.match((await late).error, /cancelled.*Confirmed 1\/3 steps/)
  await delay(400)
  assert.match((await read()).textPreview, /Pending/)
  assert.ok((await act(click)).ok)
  assert.ok(await run("!!document.querySelector('.bot-page-visible .browser-automation-pointer')"))
  assert.equal(await run(`(() => {
    const w = ${view}
    const cursor = document.querySelector('.bot-page-visible .browser-automation-pointer span')
    const rect = w.getBoundingClientRect(), label = cursor.getBoundingClientRect()
    return w.checkVisibility() && rect.width >= 240 && rect.height >= 280 &&
      label.width > 10 && label.height > 10 && label.x >= rect.x && label.y >= rect.y &&
      label.right <= rect.right && label.bottom <= rect.bottom
  })()`), true, 'the guest and AI pointer must actually be visible within the viewer')
  if (process.env.WB_BROWSER_TEST_SCREENSHOT) {
    // Let Chromium composite both the guest frame and the AI cursor.
    await delay(220)
    const frame = await win.webContents.capturePage()
    fs.writeFileSync(process.env.WB_BROWSER_TEST_SCREENSHOT, frame.toPNG())
  }
  await toggle()
  assert.equal(await run("document.querySelector('.bot-page-visible .browser-automation-pointer')"), null)
  await hide(initial)
  assert.match((await act(click)).error, /user_control/)
  await show()
  await check(initial, editor)
  assert.equal(await guest.executeJavaScript("document.getElementById('review').innerText"), 'Confirmed')
  await toggle()
  assert.match((await read()).textPreview, /Confirmed/)
  await hide(initial)
  await run("window.changeChat('chat-another')")
  assert.equal(await run("document.querySelector('[data-testid=chat-pages-open]')"), null)
  await manage('activate', { tabId: b })
  await manage('activate', { tabId: a })
  assert.equal((await read()).pageTarget.webContentsId, initial)
  await run("window.changeChat('chat-fixture')")
  assert.equal((await read()).pageTarget.webContentsId, initial)
  await run("window.fixturePopup(" + initial + ", 'https://fixture.test/new-tab')")
  const popup = (await manage('list')).tabs.find(t => t.openerTabId === a)
  assert.equal(popup.url, 'https://fixture.test/new-tab')
  assert.equal(popup.active, false)
  assert.equal((await read()).pageTarget.webContentsId, initial)
  await check(initial)
  await manage('close', { tabId: popup.id })
  await run("window.fixturePopup(" + initial + ", 'https://fixture.test/A')")
  const same = (await manage('list')).tabs.find(t => t.openerTabId === a)
  assert.ok(same && same.id !== a && !same.active, 'a popup must not replace its own opener')
  await manage('close', { tabId: same.id })
  assert.equal((await manage('activate', { tabId: a, reveal: true })).visible, true)
  await check(initial, editor)
  await hide(initial)
  // Reopening the workspace must not collapse Chromium's guest layout, also
  // when switching to another hidden tab while a different one is visible.
  for (let i = 0; i < 3; i++) {
    await show()
    await check(initial, editor)
    await run(tabs + '[1].click()')
    await check(second.id, editor)
    await hide(second.id)
    assert.ok(await run("[...document.querySelectorAll('.background-page-host webview')].every(w => w.clientWidth && w.clientHeight)"))
  }
  // A narrow chat must stay usable without imposing a larger window or
  // overwriting the user's conversation list preference.
  const [width, height] = win.getSize()
  win.setSize(820, height)
  await delay(400)
  const folded = () => run("document.querySelector('.conversation-sidebar-shell').classList.contains('collapsed')")
  assert.equal(await folded(), false)
  await show()
  await check(initial, editor)
  assert.equal(win.getSize()[0], 820)
  assert.equal(await folded(), true)
  await hide(initial)
  assert.equal(await folded(), false)
  win.setSize(width, height)
  await delay(450)
  assert.match((await act(click, b)).error, /read this page again/i)
  assert.equal((await read(b)).pageTarget.webContentsId, second.id)
  if (process.env.WB_SLOW_BROWSER_TEST) {
    // Real wall clock, unmodified 50 s renderer budget.
    const result = await act({ type: 'batch', actions: [
      { type: 'wait', timeoutMs: 26000 }, { type: 'wait', timeoutMs: 26000 }, click
    ] }, b)
    assert.match(result.error, /timed out.*Confirmed 1\/3 steps/)
    assert.match((await read(b)).textPreview, /Pending/)
    await delay(4500)
    assert.equal(await second.executeJavaScript("document.querySelector('#review').innerText"), 'Pending')
  }
  const before = (await read(b)).pageTarget
  assert.equal(typeof before.documentVersion, 'number')
  await second.loadURL('https://fixture.test/B')
  const stale = await invoke(owner, 'page', {
    type: 'action', tabId: b, action: click, expectedDocumentVersion: before.documentVersion
  })
  assert.match(stale.error, /document changed/)
  assert.match((await read(b)).textPreview, /Pending/)
  // A dismissed site confirmation must cancel the rest of the batch, not
  // silently click the next control. The user needs the affected tab B even
  // though A is the selected automation target.
  await run("window.fixtureBlocked(" + second.id + ", 'confirm', 'https://another.test')")
  await run("window.fixtureBlocked(" + second.id + ", 'alert')")
  const interrupted = act({ type: 'batch', actions: [{ type: 'wait', timeoutMs: 500 }, click] }, b)
  await delay(90)
  await run("window.fixtureBlocked(" + second.id + ", 'confirm')")
  assert.match((await interrupted).error, /page_dialog_blocked.*Confirmed 0\/2/)
  assert.match((await act(click, b)).error, /page_dialog_blocked/)
  assert.equal((await manage('list')).tabs.find(t => t.id === b).blockedDialog, 'confirm')
  await show()
  await check(second.id, editor)
  assert.ok(await run(tabs + "[1].querySelector('.workspace-status.waiting') !== null"))
  await run(tabs + '[0].click()')
  await check(initial, editor)
  await show()
  await check(second.id, editor)
  await toggle()
  await hide(second.id)
  const held = (await manage('list')).tabs.find(t => t.id === b)
  assert.equal(held.userControl, true)
  assert.equal(held.visible, false)
  assert.equal(held.active, false)
  await show()
  await check(second.id, editor)
  await toggle()
  assert.match((await act(click, b)).error, /read this page again/i)
  assert.match((await read(b)).textPreview, /Pending/)
  assert.equal((await read()).pageTarget.webContentsId, initial)
  await hide(second.id)
  await manage('close', { tabId: b })
  await show()
  await check(initial, editor)
  const previousWidth = await run(view + '.clientWidth')
  await run(`(() => {
    const divider = document.querySelector('[data-testid=browser-workspace] .workspace-resize-handle')
    const key = divider.ariaValueNow === divider.ariaValueMin ? 'End' : 'Home'
    divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })()`)
  await check(initial, editor)
  assert.notEqual(await run(view + '.clientWidth'), previousWidth, 'resizing the workspace must resize its live guest')
  // A regular workspace tab and the live guest share the same tab strip.
  // Hit-test the switcher to catch a guest painting over workspace menus.
  await run(`(async () => {
    const { ensureWorkspaceTab } = await import('/src/renderer/components/workspace/workspace-store.ts')
    ensureWorkspaceTab('browser', { url: 'https://fixture.test/ordinary' })
  })()`)
  await run("document.querySelector('[data-testid=browser-workspace] .workspace-switch-btn').click()")
  await delay(200)
  assert.equal(await run(`(() => {
    const item = document.querySelector('.workspace-switch-option')
    const r = item.getBoundingClientRect()
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    if (!item.contains(hit)) return hit?.className || 'switcher covered'
    hit.click()
    return true
  })()`), true, 'switching to a regular tab should be possible over a live guest')
  await check(initial)
  const nativeTabs = "document.querySelectorAll('.chat-panel-workspace .workspace-tab-trigger')"
  assert.equal(await run(nativeTabs + '.length'), 2)
  assert.equal(await run(nativeTabs + "[0].getAttribute('aria-selected')"), 'true')
  await run(nativeTabs + '[1].click()')
  await check(initial, editor)
  assert.equal(await guest.executeJavaScript("document.getElementById('review').innerText"), 'Confirmed')
  await run("document.querySelector('[data-testid=browser-workspace] [data-testid=browser-close-tab]').click()")
  assert.equal(await run(nativeTabs + '.length'), 1)
  assert.equal(await run(nativeTabs + "[0].getAttribute('aria-selected')"), 'true')
  assert.equal(await run(view), null)
  assert.equal(await run("document.querySelector('[data-testid=chat-pages-open]')"), null)
  const failed = await manage('activate', { kind: 'browser', openBrowserUrl: 'https://fixture.test/offline' })
  assert.equal(failed.ready, false, JSON.stringify(failed))
  const tabId = failed.tab.id
  assert.match((await invoke(owner, 'page', { type: 'snapshot', tabId })).error, /page_load_failed/)
  assert.equal((await manage('list')).tabs.find(tab => tab.id === tabId).pageState, 'failed')
  await show()
  await delay(350)
  assert.ok(await run("!!document.querySelector('.bot-page-visible .browser-failure')"))
  await toggle()
  await run("document.querySelector('.bot-page-visible .browser-retry').click()")
  await delay(350)
  await toggle()
  assert.match((await read(tabId)).textPreview, /Review \/offline/)
  assert.equal((await manage('list')).tabs.find(tab => tab.id === tabId).pageState, 'ready')
  await manage('close', { tabId })
  // URL fragments are routing state in hash-based single-page apps.
  const tasks = await open('board/#/tasks')
  const users = await open('board/#/users')
  assert.notEqual(tasks, users)
  assert.equal((await read(tasks)).url, 'https://fixture.test/board/#/tasks')
  assert.equal((await manage('activate', { kind: 'browser', url: 'https://fixture.test/board#/users' })).tab.id, users)
  await manage('close', { tabId: users })
  await manage('close', { tabId: tasks })

  // Real Chromium guests under pressure. Visiting a tab manually should not
  // pin it forever, while even a controlled form (value === defaultValue)
  // must survive until its owner can finish.
  const draft = await open('unfinished')
  const dirtyGuest = webContents.fromId((await read(draft)).pageTarget.webContentsId)
  await show()
  await check(dirtyGuest.id, editor)
  await toggle()
  await dirtyGuest.executeJavaScript(`(() => {
    const input = document.createElement('input')
    document.body.append(input)
    input.value = 'draft'
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    input.defaultValue = input.value
    if (!window.__worldbaseEditedFields?.has(input)) throw new Error('Missing guest input listener')
  })()`)
  await toggle()
  await hide(dirtyGuest.id)
  const clean = await open('reclaim')
  const cleanId = (await read(clean)).pageTarget.webContentsId
  const cleanGuest = webContents.fromId(cleanId)
  await show()
  await check(cleanGuest.id, editor)
  await toggle()
  await cleanGuest.executeJavaScript("history.pushState({}, '', '/reclaim#latest')")
  await toggle()
  await hide(cleanGuest.id)
  // Clear the takeover read fence so the later rejection specifically tests
  // the new one installed on eviction.
  assert.equal((await read(clean)).pageTarget.webContentsId, cleanId)
  const login = await open('sign-in')
  const loginGuest = webContents.fromId((await read(login)).pageTarget.webContentsId)
  await loginGuest.executeJavaScript("document.body.insertAdjacentHTML('beforeend', '<input type=password>')")
  const upload = await open('upload')
  const uploadGuest = webContents.fromId((await read(upload)).pageTarget.webContentsId)
  await uploadGuest.executeJavaScript(`(() => {
    const field = document.createElement('input')
    field.type = 'file'
    document.body.append(field)
    const transfer = new DataTransfer()
    transfer.items.add(new File(['sample'], 'local.txt'))
    field.files = transfer.files
  })()`)
  const pressure = []
  for (let index = 0; index < 6; index++) pressure.push(await open('pressure-' + index))
  const count = () => run("document.querySelectorAll('.background-page-host webview').length")
  const deadline = Date.now() + 5000
  while ((await count()) > 4 && Date.now() < deadline) await delay(50)
  assert.equal(await count(), 4)
  assert.equal((await manage('list')).tabs.find(t => t.id === clean).pageState, 'suspended')
  assert.equal(await loginGuest.executeJavaScript("document.querySelector('input').type"), 'password')
  assert.equal(await uploadGuest.executeJavaScript("document.querySelector('input').files.length"), 1)
  assert.equal(await dirtyGuest.executeJavaScript("document.querySelector('input').value"), 'draft')
  assert.equal((await read(draft)).pageTarget.webContentsId, dirtyGuest.id)
  assert.match((await act(click, clean)).error, /read this page again/i)
  const restored = await read(clean)
  assert.equal(restored.url, 'https://fixture.test/reclaim#latest')
  assert.notEqual(restored.pageTarget.webContentsId, cleanId)
  for (const tabId of [draft, clean, login, upload, ...pressure]) await manage('close', { tabId })
  console.log('Verified 10 chat tabs return to four guests, preserving a controlled draft and restoring a suspended route.')
  console.log('Verified ordinary chat, shared session, cancellation, takeover, popup ownership, blocked confirmations and recovery after a failed load.')

  // Exercise both a bare URL and a nested Markdown label through the actual
  // transcript. The same guest and the unsent draft must survive both clicks.
  assert.equal(await run(`(async () => {
    const { sharedChatPanelState: panel } = await import('/src/renderer/components/chat/panel/shared-state.ts')
    const { workspaceStore, ensureWorkspaceTab } = await import('/src/renderer/components/workspace/workspace-store.ts')
    const { sideChatSubagentSource } = await import('/src/renderer/components/chat/panel/side-chat-sessions.ts')
    const url = 'https://fixture.test/from-chat?q=1#section'
    const editor = document.querySelector('${editor}')
    const owner = panel.currentConversationId.value
    panel.inputText.value = 'Keep this draft'
    panel.messages.value = [
      { id: 'question', role: 'user', content: url },
      { id: 'answer', role: 'assistant', content: '[**Source**](' + url + ')' }
    ]
    const waitFor = async test => {
      for (let i = 0; i < 60; i++) {
        if (test()) return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error('Timed out waiting for ' + test)
    }
    const question = () => document.querySelector('.chat-messages .user .markdown-body a')
    await waitFor(question)
    const tabs = () => workspaceStore.tabs.value.filter(tab => tab.kind === 'browser')
    const before = tabs().length
    question().click()
    const page = () => document.querySelector('.chat-panel-workspace .browser-workspace-tab webview')
    await waitFor(() => page()?.getAttribute('src') === url)
    const guest = page()
    await waitFor(() => {
      try { return guest.getURL() === url && !guest.isLoading() } catch { return false }
    })
    if (await guest.executeJavaScript("document.querySelector('h1')?.textContent") !== 'Review /from-chat') return 'wrong page'
    document.querySelector('.chat-messages .assistant .markdown-body a strong').click()
    await Promise.resolve()
    if (page() !== guest || tabs().length !== before + 1) return 'duplicate browser tab'
    const side = ensureWorkspaceTab('side-chat').tab
    await waitFor(() => sideChatSubagentSource(side.id))
    sideChatSubagentSource(side.id).messages.push({ id: 'side', role: 'assistant', content: url })
    const sideLink = () => document.querySelector('.side-chat .markdown-body a')
    await waitFor(sideLink)
    sideLink().click()
    await waitFor(() => page() === guest)
    if (!workspaceStore.tabs.value.some(tab => tab.id === side.id)) return 'lost side chat'
    if (!editor.checkVisibility() || editor.value !== 'Keep this draft' || panel.currentConversationId.value !== owner) {
      return 'lost conversation or draft'
    }
    return 'ok'
  })()`), 'ok')
  console.log('Verified main and side chat links reuse a workspace browser and keep the draft visible.')
}
