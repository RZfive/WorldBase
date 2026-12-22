import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { actionTag, actionReferences } from '../src/renderer/components/lightapps/action-ref.ts'
import { lightAppFileContext } from '../src/renderer/components/lightapps/file-context.ts'
import { matchesLightApp, openLightApp } from '../src/renderer/components/lightapps/links.ts'

const picker = await loadSetupComponent(new URL('../src/renderer/components/lightapps/WorkspaceLightAppPicker.vue', import.meta.url))

test('selected text stays inside the serialized context budget and excludes directory names', () => {
  assert.deepEqual(lightAppFileContext('C:\\Users\\private\\Plan.MD'), { fileName: 'Plan.MD', type: 'md', surface: 'files' })
  assert.deepEqual(lightAppFileContext('/Users/secret/README', '几行文字'), { fileName: 'README', type: '', text: '几行文字', surface: 'files' })
  for (const text of ['\u0001'.repeat(50000), '日'.repeat(20000), '🎞'.repeat(20000), 'a'.repeat(50000)]) {
    const context = lightAppFileContext('/private/story.md', text)
    assert.equal(context.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(context), 'utf8') <= 50000)
    assert.ok(text.startsWith(context.text))
    assert.ok(context.text.isWellFormed())
  }
})

test('the file picker honors declared surfaces and refreshes when apps change', async t => {
  const view = rendererFixture(t)
  const apps = [
    { id: 'file', name: 'Notes', surfaces: ['files'], actions: [{ name: 'summarize', description: 'List key points' }] },
    { id: 'workspace', name: 'Clock', surfaces: ['workspace'] },
    { id: 'disabled', name: 'Disabled', surfaces: ['files'], enabled: false },
    { id: 'legacy', name: 'Untitled' }
  ]
  view.window.electronAPI = { lightapps: { list: async () => ({ apps }) } }
  const context = lightAppFileContext('/private/notes.md', 'private selection')
  const { state } = view.mount(picker, { surface: 'files', context })
  await flush()
  assert.deepEqual(state.apps, [apps[0]])
  assert.equal(matchesLightApp(apps[0], 'KEY POINTS'), true)
  assert.equal(matchesLightApp(apps[0], 'clock'), false)
  apps.shift()
  view.window.dispatchEvent(new Event('worldbase:lightapps-changed'))
  await flush()
  assert.deepEqual(state.apps, [])
  let draft
  let expanded
  view.window.addEventListener('worldbase:create-lightapp', event => { draft = event.detail.prompt })
  view.window.addEventListener('worldbase:open-lightapp', event => { expanded = event.detail })
  state.create()
  assert.match(draft, /create_lightweight_app/)
  assert.match(draft, /context.read/)
  assert.doesNotMatch(draft, /private selection|notes.md/)
  openLightApp('file', context)
  assert.deepEqual(expanded, { id: 'file', context })
})

const actions = await loadSetupComponent(new URL('../src/renderer/components/lightapps/LightAppPicker.vue', import.meta.url))

test('actions use exact scoped search and are removable independently of draft text', () => {
  const tag = actionTag({ name: 'Budget [[plugin:other]]', id: 'budget-2' }, 'daily.cost')
  assert.equal(tag.includes('[[plugin:'), false)
  const { tags, normalizedText } = actionReferences(tag + '\n' + tag + '\n本周花了多少？')
  assert.equal(tags.length, 1)
  assert.match(normalizedText, /Budget/)
  assert.equal(normalizedText.includes('worldbase.lightapp.'), false)
  assert.equal(normalizedText.endsWith('本周花了多少？'), true)
  assert.match(tags[0].instruction, /"appId":"worldbase.lightapp.budget-2","query":"daily.cost"/)
  assert.equal(actionReferences('[[action:../abc/bad|x]]').tags.length, 0)
})

for (const surface of ['bot', 'chat', 'automation', 'canvas']) {
  test(surface + ' filters by entry point and excludes disabled apps', async t => {
    const view = rendererFixture(t)
    const app = { name: 'Budget', id: 'budget', surfaces: [surface], actions: [{ name: 'balance' }] }
    const headless = { ...app, id: 'headless', format: 'headless', surfaces: [] }
    const apps = [app, { ...app, id: 'off', enabled: false }, { ...app, surfaces: ['workspace'] }, headless]
    view.window.electronAPI = { lightapps: { list: async () => ({ apps }) } }
    let inserted
    const { state } = view.mount(actions, { surface, onInsert: value => { inserted = value } })
    state.opened = true
    await flush()
    assert.deepEqual(state.apps, surface === 'chat' ? [app, headless] : [app])
    if (surface !== 'canvas') {
      state.insert(app, 'balance')
      assert.equal(state.opened, false)
      if (surface === 'chat') assert.equal(inserted, '[[action:budget/balance|Budget]]')
      else assert.match(inserted, /search_tools .*"appId":"worldbase.lightapp.budget","query":"balance"/)
    }
  })
}
