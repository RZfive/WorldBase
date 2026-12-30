import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { CANVAS_DELIVERY } from '@worldbase/creative-canvas/contracts/canvas-delivery'
import { createNode, createProject, readProjects, writeProjects, CANVAS_PROJECTS_STORAGE_KEY } from '../../../packages/creative-canvas/src/document.ts'
import { canvasTool, registerCanvasBridge } from '../electron/main-process/ai/canvas-tool.ts'
import { installCanvasBridge } from '../src/renderer/plugins/canvas-bridge.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Workbench = await loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasWorkbench.vue', import.meta.url))
const note = { kind: 'note', title: 'Brief', text: 'Private note' }
const batch = [
  note, { kind: 'image', title: 'Pier', text: 'Private prompt', inputs: [0] },
  { kind: 'video', title: 'Dawn', text: 'Sailboat departing', inputs: [1] },
  { kind: 'video', title: 'Arrival', text: 'Sailboat docking' },
  { kind: 'sequence', title: 'Journey', inputs: [2, 3] },
  { kind: 'audio', title: 'Voice', text: 'At sea' },
]

function fixture (t, api = {}, imageQueue) {
  const { mount, window } = rendererFixture(t)
  const storage = new Map()
  window.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  let listener, studio
  const open = t.mock.fn(() => {
    studio ??= mount(Workbench, { providers: null, tasks: [], tasksLoaded: true, imageSettingsOpen: false },
      [app => app.provide(canvasHostKey, { ui: {}, services: {} })])
  })
  t.after(installCanvasBridge({ ...api, onCanvasDelivery: handler => {
    listener = handler
    return () => { listener = undefined }
  } }, open, imageQueue))
  const controller = new AbortController()
  return {
    open, storage, get studio () { return studio?.state }, reset () { studio?.app.unmount(); studio = null },
    call: canvasTool(operation => listener(operation, async () => true), controller.signal).handler,
    cancel: operation => listener(operation, async () => false),
  }
}

test('cold create, read-only progress, revision-checked append, undo and reopen reach the exact workbench project', async t => {
  const app = fixture(t)
  assert.deepEqual((await app.call({ action: 'list' })).projects, [])
  assert.equal(app.open.mock.callCount(), 0)
  const result = await app.call({ action: 'create', title: 'Harbour', nodes: batch })
  const { projectId, revision, createdNodeIds } = result
  assert.equal(result.status, 'saved')
  assert.equal(result.mediaGenerationStarted, false)
  assert.equal(app.studio.activeId, projectId)
  const [saved] = readProjects()
  assert.deepEqual(saved.nodes.map(node => node.id), createdNodeIds)
  assert.deepEqual(saved.nodes.map(node => node.kind), batch.map(node => node.kind))
  assert.equal(saved.nodes[0].text, note.text)
  assert.equal(saved.nodes[1].prompt, batch[1].text)
  assert.equal(saved.nodes[2].sourceId, saved.nodes[1].id)
  assert.equal(saved.nodes[2].video.mode, 'frames')
  assert.deepEqual(saved.edges.map(edge => edge.role), ['reference', 'first-frame', 'sequence', 'sequence'])
  assert.deepEqual(saved.edges.slice(2).map(edge => edge.from), createdNodeIds.slice(2, 4))
  assert.ok(!saved.nodes.some(node => node.jobId))
  app.studio.workflows.set(projectId, { state: 'done', totalNodes: 3, completed: 1, failed: 1, unavailable: 1, current: 'Private step' })
  const progress = await app.call({ action: 'status', projectId })
  assert.equal(progress.counts.ready, 2)
  assert.equal(progress.counts.draft, 4)
  assert.equal(progress.workflow.failed, 1)
  assert.doesNotMatch(JSON.stringify(progress), /Private/)
  app.studio.newProject('Harbour')
  const otherId = app.studio.activeId
  const request = { action: 'submit', projectId, revision, nodes: [note] }
  const next = await app.call(request)
  assert.equal(next.revision, revision + 1)
  assert.equal(next.createdNodeIds.length, 1)
  assert.equal(app.studio.activeId, projectId)
  assert.equal(readProjects().find(item => item.id === otherId).nodes.length, 0)
  assert.match((await app.call(request)).error, /changed/)
  assert.equal(app.studio.activeProject.nodes.length, 7)
  app.studio.restoreHistory('undo')
  assert.equal(readProjects().find(item => item.id === projectId).nodes.length, 6)
  app.reset()
  assert.equal((await app.call({ action: 'status', projectId })).nodeCount, 6)
  assert.equal(app.studio, undefined)
  const opened = await app.call({ action: 'open', projectId })
  assert.equal(opened.status, 'opened')
  assert.equal(app.studio.activeId, projectId)
  assert.equal(app.studio.activeProject.nodes[0].text, note.text)
  assert.ok((await app.call({ action: 'open', projectId: 'missing' })).error)
  assert.equal(app.studio.activeId, projectId)
})

test('cold reads page saved projects and jobs, attribute failures to bound nodes and omit all payloads', async t => {
  const project = createProject('Progress')
  const image = createNode('image', 'Sketch', { x: 0, y: 0 }, { jobId: 'job', status: 'running' })
  const video = createNode('video', 'Shot', { x: 0, y: 0 }, { jobId: 'job', status: 'queued' })
  const audio = createNode('audio', 'Speech', { x: 0, y: 0 }, { jobId: 'job', status: 'running' })
  project.nodes.push(image, video, audio, ...Array.from({ length: 30 }, () => createNode('note', 'Idea', { x: 0, y: 0 }, { text: 'Secret' })))
  const app = fixture(t, {
    loadStudioImageTasks: async () => [{ id: 'job', status: 'error', error: 'Secret' }],
    listCreativeCanvasVideos: async () => [{ id: 'job', nodeId: video.id, projectId: project.id, status: 'running', prompt: 'Secret' }],
    listCreativeCanvasAudio: async () => ({ assets: [{ id: 'job', src: 'Secret' }], jobs: [] }),
  })
  assert.ok(writeProjects([project, ...Array.from({ length: 21 }, () => createProject('Other'))]))
  const list = await app.call({ action: 'list' })
  assert.equal(list.projects.length, 20)
  assert.equal((await app.call({ action: 'list', offset: list.nextOffset })).projects.length, 2)
  const first = await app.call({ action: 'status', projectId: project.id })
  assert.deepEqual(first.nodes.slice(0, 3).map(node => node.status), ['error', 'running', 'success'])
  assert.deepEqual(first.counts, { draft: 0, ready: 30, queued: 0, running: 1, success: 1, error: 1 })
  assert.equal(first.nodes.length, 30)
  assert.equal((await app.call({ action: 'status', projectId: project.id, offset: first.nextOffset })).nodes.length, 3)
  assert.doesNotMatch(JSON.stringify({ list, first }), /Secret/)
  assert.equal(app.open.mock.callCount(), 0)
  assert.equal(readProjects()[0].nodes[0].status, 'running')
})

test('an in-flight image is visible before mounting Studio, even when the checkpoint omits it', async t => {
  const project = createProject('Image')
  project.nodes.push(createNode('image', 'Sketch', { x: 0, y: 0 }, { jobId: 'job', status: 'queued' }))
  const app = fixture(t, { loadStudioImageTasks: async () => [] }, {
    tasksLoaded: { value: true }, tasks: { value: [{ id: 'job', status: 'running' }] },
  })
  assert.ok(writeProjects([project]))
  const progress = await app.call({ action: 'status', projectId: project.id })
  assert.equal(progress.nodes[0].status, 'running')
  assert.equal(app.open.mock.callCount(), 0)
})

test('a temporary blank project stays private and concurrent submissions cannot duplicate nodes', async t => {
  const app = fixture(t)
  app.open()
  app.studio.newProject()
  const blank = app.studio.activeId
  assert.equal((await app.call({ action: 'list' })).total, 0)
  const { projectId, revision } = await app.call({ action: 'create', title: 'Permanent' })
  assert.notEqual(projectId, blank)
  assert.equal(app.studio.activeId, projectId)
  const submit = { action: 'submit', projectId, revision, nodes: [note] }
  const results = await Promise.all([app.call(submit), app.call(submit)])
  assert.equal(results.filter(result => result.status === 'saved').length, 1)
  assert.equal(results.filter(result => result.error).length, 1)
  assert.deepEqual(readProjects().map(project => [project.id, project.nodes.length]), [[projectId, 1]])
  app.studio.editor = { text: 'Draft' }
  assert.equal((await app.call({ action: 'open', projectId })).status, 'opened')
  assert.equal(app.studio.editor.text, 'Draft')
})

test('invalid drafts, cancellation, editor conflicts, storage failures and stale libraries cannot overwrite work', async t => {
  const app = fixture(t)
  const create = { action: 'create', title: 'New', nodes: [note] }
  for (const invalid of [
    { action: 'delete', projectId: 'a' }, { action: 'list', nodes: [note] },
    { ...create, nodes: [{ ...note, src: 'file:///secret' }] },
    { ...create, nodes: [{ ...note, inputs: [0] }] },
    { ...create, nodes: [note, { kind: 'sequence', title: 'Shots', inputs: [0] }] },
    { ...create, nodes: Array(25).fill(note) }, { action: 'submit', projectId: 'x', nodes: [note] },
  ]) assert.ok((await app.call(invalid)).error)
  assert.ok((await app.cancel(create)).error)
  assert.equal(app.open.mock.callCount(), 0)
  const { projectId, revision } = await app.call(create)
  const submit = { action: 'submit', projectId, revision, nodes: [note] }
  app.studio.editor = { text: 'Local changes' }
  assert.match((await app.call(submit)).error, /Finish/)
  assert.equal(app.studio.editor.text, 'Local changes')
  app.studio.editor = null
  const write = localStorage.setItem
  localStorage.setItem = () => { throw new Error('quota') }
  assert.match((await app.call(submit)).error, /save/)
  assert.equal(app.studio.activeProject.nodes.length, 1)
  assert.equal(app.studio.activeProject.revision, revision)
  localStorage.setItem = write
  app.storage.set(CANVAS_PROJECTS_STORAGE_KEY, 'unreadable')
  assert.ok((await app.call(create)).error)
  assert.equal(app.storage.get(CANVAS_PROJECTS_STORAGE_KEY), 'unreadable')
})

test('IPC requests can only be claimed and acknowledged once by the current main frame, and expire on abort or reload', async () => {
  const handlers = new Map()
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false, send: (channel, id) => { assert.equal(channel, CANVAS_DELIVERY.request); sender.id = id },
  })
  const bridge = registerCanvasBridge({ handle: (channel, fn) => handlers.set(channel, fn) }, () => sender)
  const claim = handlers.get(CANVAS_DELIVERY.claim)
  const reply = handlers.get(CANVAS_DELIVERY.reply)
  const caller = { sender, senderFrame: sender.mainFrame }
  const controller = new AbortController()
  const tool = canvasTool(bridge, controller.signal)
  const call = () => tool.handler({ action: 'list' })
  const pending = call()
  assert.equal(claim({ ...caller, sender: {} }, sender.id), false)
  assert.equal(claim({ ...caller, senderFrame: {} }, sender.id), false)
  assert.equal(reply(caller, sender.id, {}), false)
  assert.equal(claim(caller, sender.id), true)
  assert.equal(claim(caller, sender.id), false)
  assert.equal(reply({ ...caller, senderFrame: {} }, sender.id, {}), false)
  assert.equal(reply(caller, sender.id, { projects: [] }), true)
  assert.equal(reply(caller, sender.id, {}), false)
  assert.deepEqual(await pending, { projects: [], untrusted: true })
  const navigation = call()
  sender.emit('did-navigate')
  assert.ok((await navigation).error)
  assert.equal(claim(caller, sender.id), false)
  const aborted = call()
  controller.abort()
  assert.ok((await aborted).error)
  assert.equal(claim(caller, sender.id), false)
  assert.equal(sender.listenerCount('did-navigate'), 0)
})
