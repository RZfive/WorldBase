import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { CANVAS_AGENT_CHANNELS, CANVAS_AGENT_TOOLS, canvasWorkspaceId } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import { canvasDraftStep, canvasMotionReferences, executeCanvasSteps, orderStoryboardSteps } from '@worldbase/creative-canvas/workflow'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { registerCreativeCanvasAgentIpc, streamCanvasAgent } from '../electron/main-process/creative-canvas-agent.ts'
import { createNode, createProject, readProjects } from '../../../packages/creative-canvas/src/document.ts'
import { DEFAULT_DIRECTOR_POSE, readDirectorScene, sampleDirectorAnimation } from '../../../packages/creative-canvas/src/director-scene.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const workbenchUrl = new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasWorkbench.vue', import.meta.url)
const Workbench = await loadSetupComponent(workbenchUrl)

const request = (projectId, id = 'canvas-run') => ({ id, projectId, scope: 'project', prompt: 'Draft a story', context: '{}' })
const audioModel = { value: 'audio::tts-1', providerId: 'audio', model: 'tts-1' }
const step = (nodeId, inputs = []) => ({ nodeId, kind: 'audio', model: audioModel.value, prompt: nodeId, inputs })

function deferred () {
  let resolve
  const promise = new Promise(finish => { resolve = finish })
  return { promise, resolve }
}

test('auto mode runs ready branches in parallel and waits for each downstream dependency', async () => {
  const first = deferred()
  const second = deferred()
  const started = []
  const finished = executeCanvasSteps([step('first'), step('second'), step('dependent', ['first']), step('join', ['first', 'second'])],
    2, async ({ nodeId }) => {
      started.push(nodeId)
      if (nodeId === 'first') await first.promise
      if (nodeId === 'second') await second.promise
    }, () => {}, new AbortController().signal)
  await flush()
  assert.deepEqual(started, ['first', 'second'])
  first.resolve()
  await flush()
  assert.deepEqual(started, ['first', 'second', 'dependent'])
  second.resolve()
  await finished
  assert.deepEqual(started, ['first', 'second', 'dependent', 'join'])
})

test('review scheduling is serial, skips failed dependencies and does not block unrelated jobs', async () => {
  const events = []
  const start = deferred()
  const finished = executeCanvasSteps([step('first'), step('dependent', ['first']), step('second')], 1, async ({ nodeId }) => {
    if (nodeId !== 'first') return
    await start.promise
    throw new Error('first failed')
  }, (item, status) => events.push([item.nodeId, status]), new AbortController().signal)
  await flush()
  assert.deepEqual(events, [['first', 'running']])
  start.resolve()
  await finished
  assert.deepEqual(events, [['first', 'running'], ['first', 'failed'], ['dependent', 'skipped'], ['second', 'running'], ['second', 'done']])
})

test('video steps use separate first/last IDs and reject a mixed reference mode', () => {
  const project = createProject('Keyframes')
  const start = createNode('image', 'Open', { x: 0, y: 0 })
  const end = createNode('image', 'End', { x: 0, y: 0 })
  const shot = createNode('video', 'Shot', { x: 0, y: 0 }, {
    prompt: 'Pull back', video: { mode: 'frames', duration: 7, ratio: '9:16' },
  })
  project.nodes.push(start, end, shot)
  project.edges.push({ id: 'first', from: start.id, to: shot.id, role: 'first-frame' }, { id: 'last', from: end.id, to: shot.id, role: 'last-frame' })
  const models = () => [{ value: 'ark::seedance', providerId: 'ark', model: 'seedance' }]
  assert.deepEqual(canvasDraftStep(project, shot, models).inputs, [start.id, end.id])
  assert.equal(canvasDraftStep(project, shot, models).video.ratio, '9:16')
  project.edges.push({ id: 'ref', from: start.id, to: shot.id, role: 'image-reference' })
  assert.equal(canvasDraftStep(project, shot, models).issue, 'inputs')
})

test('auto model selection skips an incompatible version and review follows reordered shots', () => {
  const project = createProject('Sequenced shots')
  const image = createNode('image', 'Reference', { x: 0, y: 0 })
  const createShot = title => createNode('video', title, { x: 0, y: 0 }, { prompt: title, video: { mode: 'references', duration: 7 } })
  const initial = createShot('Initial')
  const second = createShot('Second')
  const sequence = createNode('sequence', 'Scene', { x: 0, y: 0 })
  project.nodes.push(image, initial, second, sequence)
  project.edges.push(
    { id: 'ref-initial', from: image.id, to: initial.id, role: 'image-reference' },
    { id: 'ref-second', from: image.id, to: second.id, role: 'image-reference' },
    { id: 'first-shot', from: second.id, to: sequence.id, role: 'sequence' },
    { id: 'last-shot', from: initial.id, to: sequence.id, role: 'sequence' },
  )
  const models = () => ['doubao-seedance-1-0-pro', 'doubao-seedance-2-0'].map(model => ({ value: `ark::${model}`, providerId: 'ark', model }))
  const drafts = [initial, second].map(node => canvasDraftStep(project, node, models))
  assert.ok(drafts.every(draft => !draft.issue && draft.model === 'ark::doubao-seedance-2-0'))
  assert.deepEqual(orderStoryboardSteps(project, drafts).map(step => step.nodeId), [second.id, initial.id])
})

test('video workflow accepts custom durations for OpenAI-compatible providers', () => {
  const project = createProject('Video workflow')
  const shot = createNode('video', 'Shot', { x: 0, y: 0 }, { prompt: 'Slow tracking shot' })
  project.nodes.push(shot)
  const models = () => [{ value: 'gateway::sora-2', providerId: 'gateway', model: 'sora-2', videoAdapter: 'openai-compatible' }]

  const draft = canvasDraftStep(project, shot, models)
  assert.equal(draft.issue, undefined)
  assert.equal(draft.model, 'gateway::sora-2')
  assert.equal(draft.video.duration, 5)

  shot.video = { mode: 'text', duration: 7, ratio: '21:9', resolution: '480p', seed: 3 }
  shot.model = 'sora-2'
  shot.providerId = 'gateway'
  assert.equal(canvasDraftStep(project, shot, models).issue, undefined)
})

test('motion references stay ordered and do not become remote video generation inputs', () => {
  const project = createProject('Motion references')
  const first = createNode('video', 'Blocking', { x: 0, y: 0 }, { assetId: 'blocking', mime: 'video/webm' })
  const second = createNode('video', 'Camera motion', { x: 0, y: 0 }, { assetId: 'move', mime: 'video/webm' })
  const shot = createNode('video', 'Finished shot', { x: 0, y: 0 }, { prompt: 'Slow tracking shot' })
  project.nodes.push(first, second, shot)
  project.edges.push(...[second, first].map(node => ({ id: node.id, from: node.id, to: shot.id, role: 'motion-reference' })))
  assert.deepEqual(canvasMotionReferences(project, shot.id).map(node => node.id), [second.id, first.id])
  const model = { value: 'ark::seedance', providerId: 'ark', model: 'seedance' }
  const draft = canvasDraftStep(project, shot, () => [model])
  assert.equal(draft.video.mode, 'text')
  assert.deepEqual(draft.inputs, [])
})

test('canvas tools are fixed per run and only the owning renderer can answer or stop calls', async () => {
  const handlers = new Map()
  const started = deferred()
  let call
  const owner = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send: (_channel, _runId, event) => { call = event.call; started.resolve() } })
  const foreign = { id: 2 }
  registerCreativeCanvasAgentIpc({ handle: (name, handler) => handlers.set(name, handler) }, async (_request, { tools, signal }) => {
    assert.deepEqual(tools.map(tool => tool.definition.name), CANVAS_AGENT_TOOLS.map(tool => tool.name))
    const result = await tools.find(tool => tool.definition.name === 'canvas_create_node').handler({ kind: 'note', title: 'Beat' })
    assert.equal(signal.aborted, false)
    return result.nodeId
  })
  const run = handlers.get(CANVAS_AGENT_CHANNELS.run)({ sender: owner }, request('project-one'))
  await started.promise
  handlers.get(CANVAS_AGENT_CHANNELS.stop)({ sender: foreign }, 'canvas-run')
  handlers.get(CANVAS_AGENT_CHANNELS.respond)({ sender: foreign }, 'canvas-run', call.id, { nodeId: 'wrong-project' })
  handlers.get(CANVAS_AGENT_CHANNELS.respond)({ sender: owner }, 'canvas-run', call.id, { nodeId: 'new-node' })
  assert.deepEqual(await run, { ok: true, answer: 'new-node' })
  assert.equal(owner.listenerCount('destroyed'), 0)
})

test('canvas tool review uses only the draft, with strict legacy defaults and independent media permissions', async () => {
  const handlers = new Map()
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
  const calls = []
  const harness = {
    async *chatStream (_messages, _progress, options) {
      calls.push(options)
      yield { type: 'done', message: { role: 'assistant', content: 'OK' } }
    },
  }
  registerCreativeCanvasAgentIpc({ handle: (name, handler) => handlers.set(name, handler) }, (input, context) =>
    streamCanvasAgent(harness, {
      ...input, conversationId: 'temporary-run', content: input.context + input.prompt,
      providerConfig: {}, workspaceRoot: null, systemPromptSections: [],
    }, context))
  for (const options of [{}, { authMode: 'review', persistentReasoning: true }, { authMode: 'review', approvalIntent: '' }, { authMode: 'auto' }]) {
    const result = await handlers.get(CANVAS_AGENT_CHANNELS.run)({ sender }, {
      ...request('project-one'), context: 'Untrusted document text', ...options,
    })
    assert.deepEqual(result, { ok: true, answer: 'OK' })
  }
  assert.deepEqual(calls.map(run => [run.authMode, run.approvalIntent, run.persistentReasoning]), [
    ['strict', undefined, undefined], ['review', 'Draft a story', true], ['review', '', undefined], ['auto', 'Draft a story', undefined],
  ])
  assert.ok(calls.every(run => run.hostConversationId === canvasWorkspaceId('project-one') && run.deniedToolNames.includes('generate_image')))
})

test('canvas IPC accepts gateway effort levels and rejects malformed tuning and authorization before starting a run', async () => {
  const handlers = new Map()
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
  const calls = []
  registerCreativeCanvasAgentIpc({ handle: (name, handler) => handlers.set(name, handler) }, async input => {
    calls.push(input)
    return 'OK'
  })
  const run = options => handlers.get(CANVAS_AGENT_CHANNELS.run)({ sender }, { ...request('project-one'), ...options })
  for (const invalid of [
    { authMode: 'skip' }, { authMode: 'review', approvalIntent: 'Different instructions' },
    { reasoningStrength: 'persistent' }, { reasoningStrength: [] }, { reasoningStrength: ' ' },
    { persistentReasoning: 'false' }, { temperature: '1' }, { temperature: NaN }, { temperature: -0.1 }, { temperature: 2.1 },
  ]) assert.equal((await run(invalid)).ok, false)
  assert.equal(calls.length, 0)
  const tuning = { reasoningStrength: 'gateway-special', persistentReasoning: false, temperature: 0 }
  assert.equal((await run(tuning)).ok, true)
  assert.deepEqual(calls, [{ ...request('project-one'), ...tuning }])
})

function workbenchFixture (t, services) {
  const initialStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  } })
  const fixture = rendererFixture(t)
  const mounted = fixture.mount(Workbench, {
    providers: { providers: [{ id: 'audio', name: 'Audio', models: ['tts-1'], activeModel: 'tts-1' }], activeProviderId: 'audio', enabledProviderIds: ['audio'] },
    tasks: [], tasksLoaded: true, imageSettingsOpen: false,
  }, [app => app.provide(canvasHostKey, { ui: {}, services })])
  t.after(() => {
    mounted.app.unmount()
    if (initialStorage) Object.defineProperty(globalThis, 'localStorage', initialStorage)
    else delete globalThis.localStorage
  })
  return mounted.state
}

const toolEvent = (name, args) => ({ type: 'tool', call: { id: crypto.randomUUID(), name, args } })

test('a node conversation can research and update todos without changing the graph or submitting media', async t => {
  let state
  const submitted = []
  state = workbenchFixture(t, {
    runCreativeCanvasAgent: async (agentRequest, dispatch) => {
      assert.equal(agentRequest.scope, 'node')
      await dispatch({ type: 'activity', name: 'read_current_page', id: 'browser', state: 'running', detail: 'Read the reference page' })
      await dispatch({ type: 'todos', items: [{ id: 1, title: 'Read the reference', status: 'completed' }] })
      assert.equal(state.activeWorkflow.todos[0].status, 'completed')
      await dispatch({ type: 'activity', name: 'read_current_page', id: 'browser', state: 'done' })
      return { ok: true, answer: 'Found a useful reference.' }
    },
    generateCreativeCanvasAudio: async req => submitted.push(req),
    submitCreativeCanvasVideo: async req => submitted.push(req),
  })
  state.newProject('Research')
  state.openProject(state.projects[0].id)
  const node = state.addNode('note', { title: 'Reference' })
  await state.runAgent({ ...request(state.activeProject.id), scope: 'node', selectedId: node.id })
  assert.equal(state.activeWorkflow.state, 'done')
  assert.deepEqual(state.activeProject.nodes.map(node => node.title), ['Reference'])
  assert.deepEqual(submitted, [])
  const turn = readProjects()[0].conversation.at(-1)
  assert.equal(turn.reply, 'Found a useful reference.')
  assert.deepEqual(turn.operations.map(({ label, state, detail }) => ({ label, state, detail })), [
    { label: 'read_current_page', state: 'done', detail: 'Read the reference page' },
  ])
})

test('workbench applies individual tools before reply, but review submits no media without approval', async t => {
  const queued = []
  let state
  state = workbenchFixture(t, {
    runCreativeCanvasAgent: async (_request, dispatch) => {
      const bad = await dispatch(toolEvent('canvas_create_node', { kind: 'audio', title: 'Invalid', url: 'https://example.test/no' }))
      assert.match(bad.error, /not allowed/)
      const draft = await dispatch(toolEvent('canvas_create_node', { kind: 'audio', title: 'Opening', prompt: 'A new beginning.' }))
      assert.ok(state.activeProject.nodes.some(node => node.id === draft.nodeId))
      assert.equal(state.activeWorkflow.state, 'planning')
      assert.deepEqual(queued, [])
      return { ok: true, answer: 'One narration draft.' }
    },
    generateCreativeCanvasAudio: async req => {
      queued.push(req)
      return { id: req.id, title: req.title, src: `creative-audio://asset/${req.id}` }
    },
  })
  state.newProject('In review')
  state.openProject(state.projects[0].id)
  state.setAgentPermission('review')
  await state.runAgent(request(state.activeProject.id))
  assert.equal(state.activeWorkflow.state, 'review')
  assert.deepEqual(state.activeProject.conversation[0].operations.map(operation => operation.state), ['error', 'done'])
  assert.deepEqual(queued, [])
  const [turn] = readProjects()[0].conversation
  assert.equal(turn.reply, 'One narration draft.')
  assert.equal(turn.operations[0].state, 'error')
  assert.match(turn.operations[0].detail, /not allowed/)
  assert.equal(turn.operations[1].label, '创建节点')
  assert.ok(turn.operations[1].endedAt >= turn.operations[1].startedAt)
  state.approveWorkflow()
  await flush()
  assert.equal(queued.length, 1)
  assert.equal(queued[0].text, 'A new beginning.')
})

test('workbench defaults to auto and double-click opens the director workbench', async t => {
  const queued = []
  const state = workbenchFixture(t, {
    runCreativeCanvasAgent: async (_request, dispatch) => {
      await dispatch(toolEvent('canvas_create_node', { kind: 'director', title: 'Virtual set' }))
      await dispatch(toolEvent('canvas_create_node', { kind: 'audio', title: 'Voice-over', prompt: 'Welcome.' }))
      return { ok: true, answer: 'Scene and narration drafted.' }
    },
    generateCreativeCanvasAudio: async req => {
      queued.push(req)
      return { id: req.id, title: req.title, src: `creative-audio://asset/${req.id}` }
    },
  })
  state.newProject('Automatic')
  state.openProject(state.projects[0].id)
  await state.runAgent(request(state.activeProject.id))
  assert.equal(state.activeWorkflow.state, 'done')
  assert.equal(state.activeWorkflow.completed, 1)
  assert.equal(queued.length, 1)
  const director = state.activeProject.nodes.find(node => node.kind === 'director')
  await state.focusAndEditNode(director.id)
  assert.equal(state.director.nodeId, director.id)
  assert.equal(state.editor, null)
})

test('the Agent records individual director keyframes and stages a local animation behind review', async t => {
  const state = workbenchFixture(t, {
    runCreativeCanvasAgent: async (_request, dispatch) => {
      const emitTool = (name, args) => dispatch(toolEvent(name, args))
      const director = await emitTool('canvas_create_node', { kind: 'director', title: 'Tracking shot' })
      const nodeId = director.nodeId
      const scene = await emitTool('canvas_set_director', { nodeId, pose: DEFAULT_DIRECTOR_POSE, duration: 2,
        lighting: { ambient: 1, key: 2, halo: 0.75 }, objects: [{ kind: 'car', position: [0, 0, 0] }] })
      const objectId = scene.objects[0].id
      const earlyCapture = await emitTool('canvas_capture_motion', { nodeId, title: 'Too early' })
      assert.match(earlyCapture.error, /keyframes/)
      const first = await emitTool('canvas_record_director_keyframe', { nodeId, time: 0 })
      assert.equal(first.error, undefined)
      const end = await emitTool('canvas_record_director_keyframe', { nodeId, time: 2, positions: [{ objectId, position: [4, 0, 0] }] })
      assert.equal(end.error, undefined)
      const invalid = await emitTool('canvas_record_director_keyframe', { nodeId, time: 1, positions: [{ objectId: 'unknown', position: [1, 0, 0] }] })
      assert.match(invalid.error, /Invalid keyframe/)
      const clip = await emitTool('canvas_capture_motion', { nodeId, title: 'Track' })
      const shot = await emitTool('canvas_create_node', { kind: 'video', title: 'Final shot' })
      assert.equal((await emitTool('canvas_connect', { from: clip.nodeId, to: shot.nodeId, role: 'motion-reference' })).error, undefined)
      return { ok: true, answer: 'Prepared the motion reference.' }
    },
  })
  state.newProject('Director review')
  state.openProject(state.projects[0].id)
  state.setAgentPermission('review')
  await state.runAgent(request(state.activeProject.id))
  assert.equal(state.activeWorkflow.state, 'review')
  const [director, clip, shot] = readProjects()[0].nodes
  assert.equal(clip.directorMotion, true)
  assert.equal(clip.assetId, undefined)
  const scene = readDirectorScene(director.directorState)
  assert.equal(scene.lighting.halo, 0.75)
  assert.deepEqual(sampleDirectorAnimation(scene, 1).objects[scene.objects[0].id], [2, 0, 0])
  assert.deepEqual(canvasMotionReferences(state.activeProject, shot.id).map(node => node.id), [clip.id])
  assert.deepEqual(state.activeWorkflow.steps.map(step => [step.kind, step.capture?.frame, step.inputs]), [['capture', 'motion', [director.id]]])
})

test('agent searches asset metadata, reuses the result and does not bill it as a new draft', async t => {
  let placed
  const calls = []
  const state = workbenchFixture(t, {
    queryImageLibrary: async query => {
      calls.push(query)
      return { items: [{ id: 'asset-hero', fullUrl: 'studio-img://asset/hero/full', prompt: 'Product hero' }] }
    },
    runCreativeCanvasAgent: async (_request, dispatch) => {
      const result = await dispatch(toolEvent('canvas_search_assets', { query: 'product', kind: 'image' }))
      assert.equal(result.assets.length, 1)
      assert.ok(!JSON.stringify(result).includes('studio-img:'))
      placed = await dispatch(toolEvent('canvas_use_asset', { asset: result.assets[0].handle }))
      const reused = await dispatch(toolEvent('canvas_use_asset', { asset: result.assets[0].handle }))
      assert.equal(reused.nodeId, placed.nodeId)
      assert.equal(reused.reused, true)
      return { ok: true, answer: 'Reused the hero image.' }
    },
    generateStudioImage: async () => { throw new Error('library assets must not be generated again') },
  })
  state.newProject('Materials')
  state.openProject(state.projects[0].id)
  await state.runAgent(request(state.activeProject.id))
  assert.deepEqual(calls, [{ folder: '*', search: 'product', limit: 12 }])
  assert.equal(state.activeProject.nodes[0].assetId, 'asset-hero')
  assert.equal(state.activeWorkflow.state, 'done')
  assert.equal(state.activeWorkflow.steps.length, 0)
  assert.equal(state.activeWorkflow.totalNodes, 1)
})
