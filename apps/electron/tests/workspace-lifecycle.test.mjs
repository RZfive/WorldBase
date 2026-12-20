import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'
import * as Vue from 'vue'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { createI18n } from 'vue-i18n'
import './register-ts-hooks.mjs'

const { flush, loadSetupComponent } = await import('./helpers/renderer-fixture.mjs')
const { providePageInteraction } = await import('../src/renderer/components/ui/page-interaction.ts')
const { registerWorkspaceTab } = await import('../src/renderer/components/workspace/tab-registry.ts')
const {
  activateWorkspaceTab, removeWorkspaceTab, resetWorkspaceState, setWorkspaceTabDirty, workspaceStore
} = await import('../src/renderer/components/workspace/workspace-store.ts')

// Run both production templates (especially the KeepAlive and template refs).
// Only DOM transitions, UI primitives and the native webview are stand-ins.
async function loadWorkspaceView (file) {
  const url = new URL(`../src/renderer/components/workspace/${file}`, import.meta.url)
  const component = await loadSetupComponent(url)
  const { descriptor } = parse(await readFile(url, 'utf8'), { filename: file })
  const { code, errors } = compileTemplate({
    filename: file, id: file, source: descriptor.template.content,
    compilerOptions: { mode: 'function', isTS: true, bindingMetadata: compileScript(descriptor, { id: file }).bindings }
  })
  assert.deepEqual(errors, [])
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  })
  return {
    ...component,
    setup (props, ctx) {
      const state = component.setup(props, ctx)
      for (const name of ['UiButton', 'UiIcon', 'ChatHeaderBackdrop', 'BrowserWebView']) {
        if (state[name]) state[name].render = () => Vue.h('stub')
      }
      return state
    },
    render: new Function('Vue', outputText)({ ...Vue, Transition: Vue.BaseTransition })
  }
}

const WorkspacePanel = await loadWorkspaceView('WorkspacePanel.vue')
const ProjectTab = await loadWorkspaceView('tabs/ProjectAppWorkspaceTab.vue')
const renderer = Vue.createRenderer({
  createElement: () => ({ style: {}, clientWidth: 1, scrollWidth: 1, querySelector: () => null }),
  createText: () => ({}), createComment: () => ({}), parentNode: () => null, nextSibling: () => null,
  insert () {}, remove () {}, setText () {}, setElementText () {}, patchProp () {}
})

function mount (t, tabs, { isolated = false, api } = {}) {
  const previous = globalThis.window
  globalThis.window = { clearTimeout, removeEventListener () {}, electronAPI: api }
  const instances = []
  const actions = []
  for (const [kind, name] of Object.entries({
    document: 'DocumentFileTab', terminal: 'TerminalWorkspaceTab', 'side-chat': 'SideChatTab', subagents: 'SubagentsTab'
  })) {
    const component = {
      name, props: ['tab', 'trackChatContext'],
      setup (props, { expose }) {
        const item = { id: props.tab.id, active: false, disposed: false, track: props.trackChatContext }
        instances.push(item)
        Vue.onActivated(() => { item.active = true })
        Vue.onDeactivated(() => { item.active = false })
        Vue.onBeforeUnmount(() => { item.disposed = true })
        expose({ inspect: () => actions.push(item) })
        return () => Vue.h('div')
      }
    }
    registerWorkspaceTab({ kind, titleKey: name, component })
  }
  registerWorkspaceTab({ kind: 'project', titleKey: 'project', component: ProjectTab })
  const conversation = Vue.ref('first')
  const foreground = Vue.ref(true)
  const surfaces = new Map()
  function show (tabs, id = 'first') {
    conversation.value = id
    workspaceStore.tabs.value = tabs
    workspaceStore.activeTabId.value = tabs[0]?.id
    workspaceStore.visible.value = true
    return Vue.nextTick()
  }
  show(tabs)
  const app = renderer.createApp({
    setup () {
      providePageInteraction(foreground)
      return () => Vue.h(WorkspacePanel, {
        tabs: workspaceStore.tabs.value, visible: workspaceStore.visible.value, activeTabId: workspaceStore.activeTabId.value,
        conversationId: conversation.value, isolated, browserSurfaces: surfaces, onCloseTab: removeWorkspaceTab
      })
    }
  })
  app.use(createI18n({ legacy: false, missingWarn: false, fallbackWarn: false }))
  t.after(() => {
    app.unmount()
    resetWorkspaceState()
    for (const tab of tabs) setWorkspaceTabDirty(tab.id, false)
    globalThis.window = previous
  })
  const state = app.mount({}).$.subTree.component.setupState
  return {
    instances, actions, state, surfaces, foreground, show,
    async activate (id) { activateWorkspaceTab(id); await flush() },
    async close (id) { removeWorkspaceTab(id); await flush() }
  }
}

const tab = (id, kind = 'document') => ({ id, kind, title: id })

test('switching preserves editor instances; closing active or inactive tabs disposes only their bodies', async t => {
  const { instances, actions, state, activate, close } = mount(t, [tab('office'), tab('pdf'), tab('pty', 'terminal')])
  assert.equal(instances.length, 1)
  const [office] = instances
  setWorkspaceTabDirty('office', true)
  await activate('pdf')
  const pdf = instances.at(-1)
  assert.equal(office.active, false)
  state.runTabAction('inspect')
  await activate('office')
  assert.equal(office.active, true)
  assert.equal(office.disposed, false)
  state.runTabAction('inspect')
  await close('pdf')
  assert.equal(pdf.disposed, true)
  state.runTabAction('inspect')
  await activate('pty')
  const terminal = instances.at(-1)
  await close('pty')
  assert.equal(terminal.disposed, true)
  assert.equal(office.active, true)
  state.runTabAction('inspect')
  assert.deepEqual(actions, [pdf, office, office, office])
  assert.equal(instances.length, 3)
})

test('navigation keeps only dirty editors through an empty strip; confirmed discard releases them', async t => {
  const tabs = [tab('doc'), tab('clean')]
  const { instances, activate, show, state } = mount(t, tabs)
  const [doc] = instances
  setWorkspaceTabDirty('doc', true)
  await activate('clean')
  const clean = instances.at(-1)
  resetWorkspaceState()
  await flush()
  assert.equal(clean.disposed, true)
  await show([tab('other')], 'second')
  assert.equal(doc.disposed, false)
  await show(tabs.map(entry => ({ ...entry })))
  assert.equal(doc.active, true)
  assert.equal(instances.length, 3)
  await activate('clean')
  window.confirm = () => false
  state.closeTabs([tabs.at(0)])
  await flush()
  assert.equal(doc.disposed, false)
  window.confirm = () => true
  state.closeTabs([tabs.at(0)])
  await flush()
  assert.equal(doc.disposed, true)
})

test('side chats and subagents are never cached', async t => {
  const { instances, activate } = mount(t, [tab('chat', 'side-chat'), tab('team', 'subagents')])
  await activate('team')
  await activate('chat')
  assert.deepEqual(instances.map(item => [item.id, item.disposed]), [['chat', true], ['team', true], ['chat', false]])
})

test('isolated panels retain only the current body and do not enable chat tracking', async t => {
  const { instances, activate } = mount(t, [tab('one', 'terminal'), tab('two')], { isolated: true })
  await activate('two')
  await activate('one')
  assert.deepEqual(instances.map(item => item.disposed), [true, true, false])
  assert.equal(instances.at(-1).track, false)
})

function project (t, getStatus, start = () => {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const getProjectStatus = t.mock.fn(getStatus)
  const startProject = t.mock.fn(start)
  const app = { ...tab('app', 'project'), state: { projectId: 'sample' } }
  return {
    ...mount(t, [app, tab('other')], { api: { getProjectStatus, startProject } }),
    calls: () => getProjectStatus.mock.callCount(), starts: () => startProject.mock.callCount(),
    async tick (ms) { t.mock.timers.tick(ms); await flush() }
  }
}

const running = port => ({ status: 'running', port })

test('runtime polling pauses on deactivation or hidden page, resumes once and stops on background close', async t => {
  const view = project(t, () => running(3001))
  await flush()
  const handle = view.surfaces.get('app').handle
  assert.ok(handle)
  assert.equal(view.calls(), 1)
  await view.tick(5_000)
  assert.equal(view.calls(), 2)
  await view.activate('other')
  await view.tick(30_000)
  assert.equal(view.calls(), 2)
  await view.activate('app')
  assert.equal(view.calls(), 3)
  assert.equal(view.surfaces.get('app').handle, handle)
  view.foreground.value = false
  await view.tick(30_000)
  assert.equal(view.calls(), 3)
  view.foreground.value = true
  await flush()
  await view.tick(5_000)
  assert.equal(view.calls(), 5)
  await view.activate('other')
  await view.close('app')
  assert.equal(view.surfaces.has('app'), false)
  await view.tick(30_000)
  assert.equal(view.calls(), 5)
})

test('an outstanding check cannot overlap, publish stale status after reactivation or revive a closed tab', async t => {
  const pending = []
  const view = project(t, () => new Promise(resolve => pending.push(resolve)))
  await flush()
  pending.shift()(running(3001))
  await flush()
  await view.tick(5_000)
  assert.equal(view.calls(), 2)
  await view.tick(20_000)
  assert.equal(view.calls(), 2, 'a slow poll must finish before the next request')
  await view.activate('other')
  await view.activate('app')
  assert.equal(view.calls(), 2)
  pending.shift()(running(3002))
  await flush()
  assert.equal(view.calls(), 3)
  assert.match(view.surfaces.get('app').url, /:3001$/)
  pending.shift()(running(3003))
  await flush()
  assert.match(view.surfaces.get('app').url, /:3003$/)
  await view.tick(5_000)
  await view.close('app')
  pending.shift()(running(3004))
  await flush()
  await view.tick(30_000)
  assert.equal(view.surfaces.has('app'), false)
  assert.equal(view.calls(), 4)
})

test('startup ignores inactive results and resumes readiness checks without launching twice', async t => {
  const first = Promise.withResolvers()
  const launch = Promise.withResolvers()
  const replies = [first.promise, { status: 'stopped' }, { status: 'starting' }, { status: 'starting' }, running(3001)]
  const view = project(t, () => replies.shift(), () => launch.promise)
  await view.activate('other')
  first.resolve({ status: 'stopped' })
  await flush()
  assert.equal(view.starts(), 0)
  await view.activate('app')
  assert.equal(view.starts(), 1)
  await view.activate('other')
  launch.resolve()
  await flush()
  await view.tick(30_000)
  assert.equal(view.calls(), 2)
  await view.activate('app')
  await view.tick(1_000)
  assert.equal(view.calls(), 4)
  await view.activate('other')
  await view.tick(30_000)
  assert.equal(view.calls(), 4)
  await view.activate('app')
  assert.equal(view.starts(), 1)
  assert.match(view.surfaces.get('app').url, /:3001$/)
})

test('readiness timeout stops checking; repeated toolbar retries use one new polling loop', async t => {
  const retry = Promise.withResolvers()
  const replies = [{ status: 'starting' }, { status: 'starting' }, retry.promise, running(3002)]
  const view = project(t, () => replies.shift())
  await flush()
  await view.tick(16_000)
  assert.equal(view.surfaces.has('app'), false)
  await view.tick(30_000)
  assert.equal(view.calls(), 2)
  view.state.runTabAction('reload')
  view.state.runTabAction('reload')
  await view.tick(10_000)
  assert.equal(view.calls(), 3)
  retry.resolve(running(3001))
  await flush()
  await view.tick(5_000)
  assert.equal(view.calls(), 4)
  assert.match(view.surfaces.get('app').url, /:3002$/)
})

test('a dirty draft without an owner is only rebound via explicit tab selection', async t => {
  const { parkWorkspaceEditors, parkedWorkspaceEditors } = await import('../src/renderer/components/workspace/workspace-store.ts')
  const draft = tab('notes')
  const { state, instances, show, activate, close } = mount(t, [draft])
  setWorkspaceTabDirty(draft.id, true)
  parkWorkspaceEditors(null)
  await show([tab('other')], 'second')
  assert.equal(instances[0].disposed, false)
  assert.deepEqual(workspaceStore.tabs.value.map(item => item.id), ['other'])
  const index = state.switcherItems.findIndex(item => item.id === draft.id)
  assert.ok(index >= 0)
  state.selectSwitcherItem(index)
  await activate(draft.id)
  assert.equal(instances[0].active, true)
  assert.equal(parkedWorkspaceEditors(null).length, 0)
  await close(draft.id)
  assert.equal(instances[0].disposed, true)
})
