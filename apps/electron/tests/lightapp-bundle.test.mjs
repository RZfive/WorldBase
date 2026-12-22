import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { makeLightAppBundle, readLightAppBundle } from '../src/renderer/components/lightapps/bundle.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const details = await loadSetupComponent(new URL('../src/renderer/components/lightapps/LightAppDetails.vue', import.meta.url))
const inputSchema = { type: 'object', properties: { text: { type: 'string' } } }
const action = { name: 'remember', description: 'Save to library', inputSchema, mutates: true, code: 'state.text = input.text' }
const source = {
  name: '故事 / 镜头',
  description: 'Small storyboard',
  permissions: ['db', 'context.read'],
  surfaces: ['chat', 'files'],
  actions: [action],
  tsx: 'export default function App() { return <div>demo</div> }'
}

test('export and re-import copy the source, excluding app identity, revisions, state and unexpected fields', async () => {
  const local = {
    id: 'keep', version: 'secret', enabled: false, createdAt: 'before', updatedAt: 'after',
    state: { text: 'my saved text' }, extra: 'personal'
  }
  const { fileName, json } = makeLightAppBundle({ ...source, ...local, actions: [{ ...action, ...local }] })
  assert.match(fileName, /\.wbapp\.json$/)
  assert.doesNotMatch(fileName, /[/\\]/)
  const bundle = JSON.parse(json)
  assert.deepEqual(bundle, { format: 'worldbase.lightapp', version: 1, app: source })
  Object.assign(bundle.app, local)
  Object.assign(bundle.app.actions[0], local)
  const file = new File([JSON.stringify(bundle)], fileName)
  assert.deepEqual(await readLightAppBundle(file), source)
})

test('view-only HTML and headless Wasm apps round trip without running any code', async () => {
  const wasm = { base64: 'AGFzbQ==', export: 'sum', args: ['a', 'b'] }
  for (const app of [
    { name: 'Demo', html: '<script>throw Error()</script>' },
    { name: 'Math', actions: [{ name: 'add', description: 'Sum two numbers', inputSchema, wasm }] }
  ]) {
    const { json, fileName } = makeLightAppBundle(app)
    assert.deepEqual(await readLightAppBundle(new File([json], fileName)), app)
  }
})

test('import checks file size before reading, rejects malformed packages and enforces the source byte limit', async () => {
  let read = false
  await assert.rejects(readLightAppBundle({ name: 'large.wbapp.json', size: 3 * 1024 * 1024, text: () => { read = true } }))
  assert.equal(read, false)
  const valid = JSON.parse(makeLightAppBundle(source).json)
  for (const data of [
    'broken', { ...valid, version: 2 }, { ...valid, format: 'other' },
    { ...valid, app: { name: 'Empty' } },
    { ...valid, app: { ...source, html: '<html>' } },
    { ...valid, app: { ...source, permissions: 'db' } },
    { ...valid, app: { ...source, actions: [{ ...action, code: '', inputSchema: [] }] } }
  ]) {
    await assert.rejects(readLightAppBundle(new File([JSON.stringify(data)], 'bad.wbapp.json')))
  }
  assert.throws(() => makeLightAppBundle({ name: 'Huge', html: '字'.repeat(700000) }))
})

test('preview requires an explicit import, blocks accidental deletion, saves once and refreshes without opening', async t => {
  const view = rendererFixture(t)
  const saved = []
  let refreshed = 0
  let opened = 0
  let deleted = 0
  view.window.electronAPI = {
    lightapps: {
      save: async value => { saved.push(value); return { app: { ...source, id: 'new' } } },
      delete: async () => { deleted++ }
    }
  }
  view.window.addEventListener('worldbase:lightapps-changed', () => refreshed++)
  view.window.addEventListener('worldbase:open-lightapp', () => opened++)
  const { state } = view.mount(details, { app: { ...source, id: 'original' }, importing: true })
  await state.perform('delete')
  assert.equal(deleted, 0)
  assert.deepEqual(saved, [])
  await Promise.all([state.perform('import'), state.perform('import')])
  assert.deepEqual(saved, [source])
  assert.equal(refreshed, 1)
  assert.equal(opened, 0)
})

test('deletion only succeeds on installed apps and a failed operation can be retried', async t => {
  const view = rendererFixture(t)
  const deleted = []
  view.window.electronAPI = { lightapps: { delete: async () => { throw new Error('busy') } } }
  const { state } = view.mount(details, { app: { ...source, id: 'old' } })
  await state.perform('delete')
  assert.equal(state.error, 'lightAppUi.deleteError')
  assert.equal(state.busy, false)
  view.window.electronAPI.lightapps.delete = async id => deleted.push(id)
  await state.perform('delete')
  assert.deepEqual(deleted, ['old'])
  assert.equal(state.error, '')
})
