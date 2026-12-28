import assert from 'node:assert/strict'

// Mount the normal app with a disposable catalog at the IPC boundary. The
// selector only sees enabled chat models, whereas settings sees every record.
function seedCatalog () {
  const provider = (id, ...models) => ({
    id, name: id, baseUrl: 'https://example.test', apiKey: '', models, activeModel: models[0]
  })
  let config = {
    providers: [
      { ...provider('Alpha', 'shared', 'gpt-image-1', 'fast', 'pro'),
        embeddingModels: [{ id: 'shared' }, { id: 'vector' }] },
      provider('Beta', 'backup', 'shared', ...Array.from({ length: 40 }, (_, i) => 'model-' + i)),
      provider('Offline', 'disabled')
    ],
    activeProviderId: 'Alpha', enabledProviderIds: ['Alpha', 'Beta']
  }
  const listeners = new Set()
  window.catalogWrites = 0
  Object.assign(window.electronAPI, {
    getProviders: async () => structuredClone(config),
    onProvidersChanged: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    saveProviders: async next => {
      config = structuredClone(next)
      window.catalogWrites++
      for (const fn of listeners) fn(structuredClone(config))
      return { success: true }
    },
    saveCostSettings: async () => ({ success: true })
  })
}

async function dragRow (selector, from, to) {
  const rows = document.querySelectorAll(selector)
  const source = rows[from]
  if (!source?.draggable) throw Error('Missing draggable row in ' + selector)
  source.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  const dataTransfer = new DataTransfer()
  function send (row, type) {
    const rect = row.getBoundingClientRect()
    const prevented = !row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height * (from < to ? 0.8 : 0.2) }))
    if (type === 'dragover' && !prevented) throw Error('Row did not accept the drop in ' + selector)
  }
  send(source, 'dragstart')
  let target = rows[to]
  if (!target && source.closest('.provider-model-list')) {
    // The item at the end only mounts after scrolling out of the first window.
    const list = source.closest('.provider-model-list')
    list.scrollTop = list.scrollHeight
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    target = list.querySelector('[data-model-index="' + to + '"]')
  }
  if (!target) throw Error('Missing drop target in ' + selector)
  target.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  send(target, 'dragover')
  send(target, 'drop')
  send(source, 'dragend')
}

export async function verifyProviderCatalog ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  const el = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async (selector, button = 'left') => {
    await waitFor(`(() => { const node = ${el(selector)}; const r = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })()`)
    await clickElement(el(selector), false, button)
  }
  const order = (selector, expected) => waitFor(
    `Array.from(document.querySelectorAll('${selector}'), el => el.textContent.trim()).join('|') === '${expected}'`)
  const drag = (selector, from, to) => evaluate(`(${dragRow})('${selector}', ${from}, ${to})`)
  const saved = () => evaluate('window.electronAPI.getProviders()')
  const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers })
    }
  }
  const escape = () => press('Escape', 'Escape', 27)
  const openSettings = async () => {
    await press(',', 'Comma', 188, 2)
    await click('[data-category=providers]')
    await waitFor("Boolean(document.querySelector('.pp-provider-row'))")
  }
  const openPicker = async () => {
    if (await evaluate("Boolean(document.querySelector('.provider-model-panel'))")) return
    await click('.chat-input textarea')
    await waitFor("document.querySelector('.chat-input.is-expanded .composer-tools:not([inert])') && !document.querySelector('.composer-stage').getAnimations({subtree:true}).some(a => a.effect.getTiming().iterations !== Infinity && a.playState === 'running')")
    await click('.composer-model .provider-model-trigger')
    await waitFor("Boolean(document.querySelector('.provider-model-panel'))")
  }

  await evaluate(`window.__mountChatShell(${seedCatalog})`)
  await click('.app-root .dock-top > .dock-item')
  await openSettings()
  const names = '.pp-provider-row .pp-item-name'
  await order(names, 'Alpha|Beta|Offline')
  await drag('.pp-provider-row', 0, 2)
  await waitFor('window.catalogWrites === 1')
  await order(names, 'Beta|Offline|Alpha')
  await drag('.pp-model-row', 3, 0)
  await waitFor('window.catalogWrites === 2')
  await order('.pp-model-name', 'pro|shared|gpt-image-1|fast|vector')
  assert.equal((await saved()).activeProviderId, 'Alpha')
  await capturePolish('catalog-settings')
  await click('.pp-global-actions .pp-btn-danger')
  await waitFor("document.activeElement.matches('.catalog-delete-cancel')")
  await escape()
  await waitFor("!document.querySelector('[role=alertdialog]')")
  assert.equal(await evaluate('window.catalogWrites'), 2)

  // Draft changes must remain local until the user saves.
  await click('.pp-global-actions .pp-btn-primary')
  await waitFor("Boolean(document.querySelector('.pp-model-check'))")
  await drag('.pp-model-row', 4, 0)
  await order('.pp-model-name', 'vector|pro|shared|gpt-image-1|fast')
  await click('.pp-global-actions .pp-btn-ghost')
  await order('.pp-model-name', 'pro|shared|gpt-image-1|fast|vector')
  assert.equal(await evaluate('window.catalogWrites'), 2)

  await click('.app-root .dock-top > .dock-item')
  await openPicker()
  const providers = '.provider-model-provider-name'
  const models = '.provider-model-item-label'
  await order(providers, 'Beta|Alpha')
  await order(models, 'pro|shared|fast')
  await drag('.provider-model-provider', 0, 1)
  await order(providers, 'Alpha|Beta')
  await drag('.provider-model-item', 0, 2)
  await order(models, 'shared|fast|pro')
  await order('.provider-model-item.selected .provider-model-item-label', 'shared')
  await capturePolish('catalog-picker')
  const beforeDelete = await saved()
  assert.deepEqual(beforeDelete.providers.map(p => p.id), ['Alpha', 'Offline', 'Beta'])
  assert.equal(beforeDelete.providers[0].activeModel, 'shared')
  assert.deepEqual(beforeDelete.providers[0].models, ['shared', 'fast', 'gpt-image-1', 'pro'])
  assert.deepEqual(beforeDelete.providers[1].models, ['disabled'])

  await click('.provider-model-item.selected', 'right')
  await waitFor("document.activeElement.matches('.provider-model-menu [role=menuitem]')")
  await capturePolish('catalog-menu')
  await escape()
  await waitFor("!document.querySelector('.provider-model-menu') && document.querySelector('.provider-model-panel')")
  assert.deepEqual(await saved(), beforeDelete)

  async function remove (row, name, action) {
    await openPicker()
    const writes = await evaluate('window.catalogWrites')
    await click(row, 'right')
    await click('.provider-model-menu [role=menuitem]')
    await waitFor(`document.querySelector('[role=alertdialog]')?.textContent.includes('${name}')`)
    assert.equal(await evaluate('window.catalogWrites'), writes)
    await waitFor("document.activeElement.matches('.catalog-delete-cancel')")
    if (action !== 'confirm') await capturePolish('catalog-delete-' + name)
    if (action === 'escape') await escape()
    else await click('.catalog-delete-' + action)
    await waitFor("!document.querySelector('[role=alertdialog]')")
    assert.equal(await evaluate('window.catalogWrites'), writes + Number(action === 'confirm'))
    if (action !== 'confirm') assert.ok(await evaluate("Boolean(document.querySelector('.provider-model-panel'))"))
  }
  await remove('.provider-model-item.selected', 'shared', 'cancel')
  assert.deepEqual(await saved(), beforeDelete)
  await remove('.provider-model-item.selected', 'shared', 'confirm')
  await order('.composer-model .provider-model-value', 'fast')
  const afterDelete = await saved()
  assert.deepEqual(afterDelete.providers[0].embeddingModels, beforeDelete.providers[0].embeddingModels)
  assert.deepEqual(afterDelete.providers[2].models, beforeDelete.providers[2].models)
  await remove('.provider-model-provider.selected', 'Alpha', 'escape')
  await remove('.provider-model-provider.selected', 'Alpha', 'confirm')
  await order('.composer-model .provider-model-value', 'backup')
  await openPicker()
  const [first, ...rest] = beforeDelete.providers[2].models
  await drag('.provider-model-item', 0, rest.length)
  await waitFor("window.electronAPI.getProviders().then(c => c.providers.find(p => p.id === 'Beta').models.at(-1) === 'backup')")
  const end = await saved()
  assert.equal(end.activeProviderId, 'Beta')
  assert.deepEqual(end.enabledProviderIds, ['Beta'])
  assert.deepEqual(end.providers.find(p => p.id === 'Beta').models, [...rest, first])
  await openSettings()
  await order(names, end.providers.map(p => p.id).join('|'))
  assert.deepEqual(end.providers.map(p => p.id).sort(), ['Beta', 'Offline'])
  await click('.pp-provider-row:has(.pp-default-badge) .pp-provider-pick')
  await click('.pp-global-actions .pp-btn-danger')
  await waitFor("document.querySelector('.catalog-warning')?.textContent.includes('Offline')")
  await click('.catalog-delete-cancel')
  assert.deepEqual(await saved(), end)
  console.log('Provider catalog passed drag sorting, draft cancellation, scoped deletion and confirmation checks')
}
