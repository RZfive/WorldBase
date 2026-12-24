import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

// Run the actual Vue setup and watchers. A headless app needs neither the
// browser-only iframe compiler nor the confirmation dialog components.
const hooks = registerHooks({
  resolve (specifier, context, next) {
    if (specifier.endsWith('/ui/dialog')) return { shortCircuit: true, url: 'data:text/javascript,export const Dialog={}, DialogContent={}, DialogTitle={}, DialogDescription={}' }
    if (specifier.endsWith('/lightapps/runtime.ts')) return { shortCircuit: true, url: 'data:text/javascript,export function lightAppDocument(){throw Error("unexpected view")}' }
    return next(specifier, context)
  }
})
const surface = await loadSetupComponent(new URL('../src/renderer/components/lightapps/LightAppSurface.vue', import.meta.url))
hooks.deregister()

async function mountActions (t) {
  const previous = globalThis.MutationObserver
  globalThis.MutationObserver = class { observe () {} disconnect () {} }
  t.after(() => { globalThis.MutationObserver = previous })
  const view = rendererFixture(t)
  const app = {
    id: 'budget', version: 'v1', name: 'Budget', format: 'headless',
    actions: [{ name: 'addExpense', mutates: true }, { name: 'balance' }]
  }
  const requests = []
  view.window.electronAPI = {
    lightapps: {
      get: async () => ({ app }),
      onProgress: () => () => {},
      invoke (...args) {
        const pending = Promise.withResolvers()
        requests.push({ ...pending, args })
        return pending.promise
      }
    }
  }
  const { state } = view.mount(surface, { appId: app.id })
  await flush()
  return { state, requests }
}

for (const outcome of ['success', 'error']) {
  test('switching from a pending expense to balance hides its late ' + outcome, async t => {
    const { state, requests } = await mountActions(t)
    const receipt = state.invoke()
    assert.equal(state.executing, true)
    state.actionIndex = 1
    await flush()
    if (outcome === 'success') requests[0].resolve({ result: { saved: true } })
    else requests[0].reject(new Error('Expense failed'))
    await receipt
    assert.equal(state.executing, false)
    assert.equal(state.output, '')
    const query = state.invoke()
    requests[1].resolve({ result: { remaining: 4800 } })
    await query
    assert.deepEqual(JSON.parse(state.output), { remaining: 4800 })
    assert.deepEqual(requests.map(r => r.args), [
      ['budget', 'addExpense', {}, 'v1'], ['budget', 'balance', {}, 'v1']
    ])
  })
}

test('editing action input and rerunning never show the previous result as current', async t => {
  const { state, requests } = await mountActions(t)
  state.inputText = '{"amount":25}'
  const first = state.invoke()
  requests[0].resolve({ result: 25 })
  await first
  assert.equal(state.output, '25')
  state.inputText = '{"amount":50}'
  await flush()
  assert.equal(state.output, '')
  const second = state.invoke()
  state.inputText = '{"amount":100}'
  requests[1].resolve({ result: 50 })
  await second
  assert.equal(state.output, '')
  const third = state.invoke()
  requests[2].reject(new Error('Not saved'))
  await third
  assert.match(state.output, /Not saved/)
  const retry = state.invoke()
  assert.equal(state.output, '')
  await state.invoke()
  assert.equal(requests.length, 4)
  requests[3].resolve({ result: 100 })
  await retry
  assert.equal(state.output, '100')
})
