import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { createRenderer, h, normalizeClass, reactive } from 'vue'
import { createI18n } from 'vue-i18n'

const { validateAgentAction } = await import('@worldbase/creative-canvas/agent')
const { canvasHostKey } = await import('@worldbase/creative-canvas/host-ui')
const { buildCanvasLanguageModelOptions } = await import('@worldbase/creative-canvas/image-studio-utils')
const { buildCanvasWorkflow, canvasImageReferences } = await import('@worldbase/creative-canvas/workflow')
const { flush, loadSetupComponent, rendererFixture } = await import('./helpers/renderer-fixture.mjs')
const componentUrl = new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasAgent.vue', import.meta.url)
const CreativeCanvasAgent = await loadSetupComponent(componentUrl)
const { descriptor } = parse(await readFile(componentUrl, 'utf8'))
const { code, errors } = compileTemplate({
  id: 'creative-canvas-agent',
  filename: componentUrl.pathname,
  source: descriptor.template.content,
  compilerOptions: { bindingMetadata: compileScript(descriptor, { id: 'creative-canvas-agent' }).bindings },
})
assert.deepEqual(errors, [])
const template = code.replace('from "vue"', `from ${JSON.stringify(import.meta.resolve('vue'))}`)
const { render } = await import(`data:text/javascript;base64,${Buffer.from(template).toString('base64')}`)

function canvasAgentFixture (t, { locale = 'en-US', parentElement } = {}) {
  const apps = new Set()
  const originals = { Document: globalThis.Document, ShadowRoot: globalThis.ShadowRoot }
  Object.assign(globalThis, { Document: class {}, ShadowRoot: class {} })
  t.after(() => {
    for (const app of apps) app.unmount()
    Object.assign(globalThis, originals)
  })
  rendererFixture(t)
  const asChild = (_props, { slots }) => slots.default?.()
  const host = {
    ui: {
      UiButton: (props, { slots }) => props.asChild ? slots.default?.() : h('button', slots.default?.()),
      UiInput: asChild,
      UiNativeSelect: asChild,
      UiTextarea: asChild,
      UiIcon: () => null,
      ProviderModelDropdown: () => null,
      CanvasTranscriptTurn: () => null,
    },
    services: { quickAsk: () => assert.fail('Canvas composers must not call Quick Ask') },
  }
  const renderer = createRenderer({
    createElement: () => ({ parentElement, isConnected: true, style: {}, addEventListener () {}, focus () {}, blur () {}, contains: element => element?.inside === true,
      setSelectionRange () {}, scrollHeight: 0, getRootNode: () => document }),
    createText: () => ({}), createComment: () => ({}),
    insert () {}, remove () {}, setText () {}, setElementText () {}, patchProp () {},
    parentNode: () => null, nextSibling: () => null,
  })
  return {
    mount (input) {
      const app = renderer.createApp({ ...CreativeCanvasAgent, render }, input)
      app.use(createI18n({ legacy: false, locale }))
      app.provide(canvasHostKey, host)
      const vm = app.mount({})
      apps.add(app)
      return {
        state: vm.$.setupState, props: vm.$.props,
        find: className => nodesByClass(vm.$.subTree, className)[0],
        findAll: className => nodesByClass(vm.$.subTree, className),
        unmount () { apps.delete(app); app.unmount() },
      }
    },
  }
}

function nodesByClass (vnode, className) {
  if (!vnode || typeof vnode !== 'object') return []
  const result = normalizeClass(vnode.props?.class).split(/\s+/).includes(className) ? [vnode] : []
  if (vnode.component?.subTree) result.push(...nodesByClass(vnode.component.subTree, className))
  if (Array.isArray(vnode.children)) {
    for (const child of vnode.children) result.push(...nodesByClass(child, className))
  }
  return result
}

function canvasProject () {
  return {
    id: 'project-agent',
    title: 'Agent test',
    nodes: [
      {
        id: 'hero', kind: 'image', title: 'Hero frame', x: 0, y: 0, width: 320, height: 220,
        prompt: 'A warm product photograph', src: 'https://cdn.example.test/private-hero.png', assetId: 'private-asset',
      },
      { id: 'video', kind: 'video', title: 'Push in', x: 400, y: 0, width: 360, height: 220 },
    ],
    edges: [{ id: 'edge-hero-video', from: 'hero', to: 'video', role: 'first-frame' }],
    updatedAt: '2026-12-06T00:00:00.000Z',
    revision: 3,
  }
}

function modelOption (providerId, model, supportsVision = false) {
  return { providerId, providerName: providerId, model, value: `${providerId}::${model}`, label: `${providerId} · ${model}`, supportsVision }
}

async function submit (composer, prompt) {
  composer.state.prompt = prompt
  await composer.state.submit()
  await flush()
}

test('the node composer emits a run request with a redacted selected node and its neighbors', async t => {
  const fixture = canvasAgentFixture(t)
  const project = canvasProject()
  project.nodes[0].text = 'Keep <warm lighting> with private-asset from /Users/example/private.png.'
  project.nodes[1].prompt = 'Move left\u0000 from file:///video-inputs/camera.mov and "/Volumes/Creative Archive/final version.mov".'
  const requests = []
  const composer = fixture.mount({
    project, selectedId: 'hero', dialogMode: 'node',
    onRunAgent: request => requests.push(request),
    onCreate: () => assert.fail('Only the workbench can create nodes for an agent run'),
  })
  await submit(composer, '  Suggest a closing camera beat  ')

  assert.equal(requests.length, 1)
  const { id, context, ...request } = requests[0]
  assert.match(id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i)
  assert.deepEqual(request, { projectId: project.id, selectedId: 'hero', scope: 'node', prompt: 'Suggest a closing camera beat' })
  const graph = JSON.parse(context)
  assert.match(graph.currentSelection.text, /‹warm lighting›/)
  assert.equal(graph.currentSelection.id, 'hero')
  assert.equal(graph.currentSelection.prompt, 'A warm product photograph')
  assert.equal(graph.neighbors[0].node.title, 'Push in')
  assert.equal(graph.neighbors[0].relation, 'first-frame')
  assert.doesNotMatch(context, /private-hero|private-asset|\/Users\/example|file:\/\/\/|camera\.mov|final version\.mov|\\u0000/)
  assert.equal(composer.state.prompt, '')
  assert.equal(composer.find('agent-sheet'), undefined)
  assert.equal(project.conversation, undefined, 'only the workbench records the turn')
})

test('the project composer emits the current language model and batch references without loading vision for text models', async t => {
  const fixture = canvasAgentFixture(t)
  const vision = modelOption('text-provider', 'vision-v1', true)
  const language = modelOption('text-provider', 'text-v2')
  const image = modelOption('images', 'publisher/vivid-2')
  const video = modelOption('videos', 'motion-2')
  const audio = modelOption('audio', 'narration-2')
  const selectedModels = []
  const requests = []
  const composer = fixture.mount({
    project: { ...canvasProject(), agentPermission: 'auto' }, selectedId: 'hero', selectedIds: ['hero', 'video', 'missing', 'video'],
    languageModels: [vision, language], imageModels: [image], videoModels: [video], audioModels: [audio],
    onLanguageModel: value => selectedModels.push(value),
    loadVisionImages: () => assert.fail('The selected language model is text-only'),
    onRunAgent: request => requests.push(request),
  })
  assert.equal(composer.state.languageModelSelection, vision.value)
  composer.state.selectLanguageModel(language)
  await submit(composer, 'Create an alternate hero image')

  assert.deepEqual(selectedModels, [vision.value, language.value])
  const [request] = requests
  assert.equal(request.scope, 'project')
  assert.equal(request.providerId, language.providerId)
  assert.equal(request.model, language.model)
  assert.deepEqual(request.referencedIds, ['video'])
  assert.equal(request.images, undefined)
  assert.equal('permission' in request || 'agentPermission' in request, false)
  const context = JSON.parse(request.context)
  assert.deepEqual(context.explicitReferences.map(node => node.id), ['video'])
  assert.deepEqual(context.generationModels, { image: [image.value], video: [video.value], audio: [audio.value] })
  assert.equal(context.pinnedNodeModel, undefined)
})

test('the project editor is a single persistent field that expands on focus and compacts on blur', async t => {
  const fixture = canvasAgentFixture(t)
  const composer = fixture.mount({ project: canvasProject(), selectedId: 'hero' })
  const state = () => composer.find('creative-canvas-agent').props['data-composer-state']
  const input = composer.find('agent-input').el
  assert.equal(state(), 'compact')
  assert.equal(composer.find('agent-input').props.wrap, 'off')
  assert.equal(composer.find('context-strip'), undefined)
  assert.equal(composer.find('composer-collapse'), undefined)
  assert.equal(composer.find('composer-expand'), undefined)
  composer.find('agent-composer').props.onFocusin({ target: composer.find('permission-select').el })
  await flush()
  assert.equal(state(), 'compact', 'toolbar controls can act without the row moving on pointerdown')
  composer.find('agent-composer').props.onFocusin({ target: composer.state.textarea })
  await flush()
  assert.equal(state(), 'focused')
  assert.ok(composer.find('context-strip'))
  assert.equal(composer.find('agent-input').props.wrap, 'soft')
  composer.state.prompt = 'Draft a shot\nKeep the camera still'
  input.scrollHeight = 72
  await flush()
  assert.equal(state(), 'multiline')
  composer.find('agent-composer').props.onFocusout({ relatedTarget: { inside: true } })
  await flush()
  assert.equal(state(), 'multiline', 'moving focus within the toolbar does not collapse')
  composer.state.modelPickerOpen = true
  composer.find('agent-composer').props.onFocusout({ relatedTarget: null })
  await flush()
  assert.equal(state(), 'multiline', 'the teleported model picker does not collapse its anchor')
  composer.state.modelPickerOpen = false
  await flush()
  assert.equal(state(), 'compact')
  assert.equal(composer.find('agent-input').el, input)
  assert.equal(composer.state.prompt, 'Draft a shot\nKeep the camera still')
})

test('the node picker keeps pinned edit models, mentions, and ordered vision attachments', async t => {
  const fixture = canvasAgentFixture(t)
  const project = canvasProject()
  const extraImages = Array.from({ length: 5 }, (_, index) => ({ ...project.nodes[0], id: `extra-${index}` }))
  const target = { ...project.nodes[0], id: 'target', src: undefined, assetId: undefined }
  project.nodes.push(...extraImages, target)
  const vision = modelOption('shared', 'vision', true)
  const edit = modelOption('images', 'edit')
  const generated = modelOption('images', 'generate')
  const added = []
  const focused = []
  const loaded = []
  const requests = []
  const composer = fixture.mount({
    project, dialogMode: 'node', selectedId: target.id, languageModel: vision.value, languageModels: [vision],
    imageReferences: [extraImages[0], project.nodes[0], ...extraImages.slice(1)], imageModels: [generated], imageEditModels: [edit],
    onAddImageReference: id => added.push(id), onSelect: id => focused.push(id), onRunAgent: request => requests.push(request),
    loadVisionImages: async (projectId, ids) => {
      loaded.push([projectId, ids])
      return [
        { nodeId: 'extra-4', dataUrl: 'data:image/jpeg;base64,AA==' },
        { nodeId: 'extra-1', dataUrl: 'data:image/jpeg;base64,Ag==' },
        { nodeId: 'hero', dataUrl: 'https://cdn.example.test/not-an-attachment.png' },
        { nodeId: 'extra-0', dataUrl: 'data:image/jpeg;base64,AQ==' },
      ]
    },
  })
  assert.deepEqual(composer.state.nodeGenerationModels, [edit])
  composer.state.chooseMatch({ node: extraImages[0] })
  composer.state.chooseMatch({ node: project.nodes[1] })
  assert.deepEqual(added, [extraImages[0].id])
  await flush()
  composer.find('chip-focus').props.onClick()
  assert.deepEqual(focused, ['video'])
  composer.state.selectGenerationModel(edit)
  await submit(composer, 'Keep the reference composition')

  const [request] = requests
  assert.equal(request.model, vision.model)
  assert.equal(request.providerId, vision.providerId)
  assert.deepEqual(loaded, [[project.id, ['extra-0', 'hero', 'extra-1', 'extra-2']]])
  assert.deepEqual(request.referencedIds, ['extra-0', 'hero', 'extra-1', 'extra-2', 'extra-3', 'extra-4', 'video'])
  assert.deepEqual(request.images, ['data:image/jpeg;base64,AQ==', 'data:image/jpeg;base64,Ag=='])
  const context = JSON.parse(request.context)
  assert.deepEqual(context.attachedImageNodeIds, ['extra-0', 'extra-1'])
  assert.deepEqual(context.pinnedNodeModel, { nodeId: target.id, kind: 'image', model: edit.value })
  assert.deepEqual(context.generationModels.image, [edit.value])
  assert.doesNotMatch(request.context, /data:image|https:\/\/|private-asset/)
})

test('context retains recent persisted node and project turns and stays valid at the character limit', async t => {
  const fixture = canvasAgentFixture(t)
  const project = canvasProject()
  project.conversation = Array.from({ length: 10 }, (_, index) => ({
    id: `turn-${index}`, prompt: `Request ${index} <safe> https://example.test/secret.jpg`,
    reply: 'Use warm lighting with private-asset and C:\\Media\\private.png', scope: index % 2 ? 'node' : 'project',
  }))
  const crowdedGraph = Array.from({ length: 32 }, (_, index) => ({
    ...project.nodes[1], id: `video-${index}`, text: '🚀'.repeat(800), prompt: '"'.repeat(800),
  }))
  project.nodes.push(...crowdedGraph)
  project.edges.push(...crowdedGraph.map(node => ({ id: `link-${node.id}`, from: 'hero', to: node.id, role: 'first-frame' })))
  const options = Array.from({ length: 15 }, (_, index) => modelOption('fixture', `${index}-${'m'.repeat(400)}`))
  const requests = []
  const composer = fixture.mount({
    project, selectedId: 'hero', selectedIds: crowdedGraph.slice(0, 16).map(node => node.id),
    imageModels: options, videoModels: options, audioModels: options,
    onRunAgent: request => requests.push(request),
  })
  await submit(composer, 'Continue the shots')

  const { context: value } = requests[0]
  assert.ok(value.length <= 24_000, `context length: ${value.length}`)
  const context = JSON.parse(value)
  assert.equal(context.truncated, true)
  assert.equal(context.priorTurns.length, 8)
  assert.match(context.priorTurns[0].prompt, /^Request 2 ‹safe›/)
  assert.equal(context.priorTurns.at(-1).scope, 'node')
  assert.equal(context.currentSelection.id, 'hero')
  assert.ok(context.neighbors.length > 0)
  assert.ok(context.generationModels.video.includes(options[0].value))
  assert.doesNotMatch(value, /secret\.jpg|private-asset|C:\\\\Media/)
})

test('pending vision preparation does not emit after the node composer closes', async t => {
  const fixture = canvasAgentFixture(t)
  const vision = modelOption('shared', 'vision', true)
  let releaseImages
  const composer = fixture.mount({
    project: canvasProject(), dialogMode: 'node', selectedId: 'hero', languageModel: vision.value, languageModels: [vision],
    loadVisionImages: () => new Promise(resolve => { releaseImages = resolve }),
    onRunAgent: () => assert.fail('A closed composer should not start a run'),
  })
  composer.state.prompt = 'Refine the hero image'
  const pending = composer.state.submit()
  await flush()
  assert.equal(composer.find('send-button').props.disabled, true)
  composer.unmount()
  releaseImages([])
  await pending
})

test('both composers expose Auto by default and share the optional Review setting', async t => {
  const fixture = canvasAgentFixture(t, { locale: 'zh-CN' })
  const project = reactive(canvasProject())
  const choices = []
  const onAgentPermission = mode => { choices.push(mode); project.agentPermission = mode }
  const main = fixture.mount({
    project, selectedId: 'hero', onAgentPermission,
    onRunAgent: request => {
      assert.equal(project.agentPermission, 'auto', 'the workbench can snapshot the displayed default')
      assert.equal('agentPermission' in request || 'permission' in request, false)
    },
  })
  const node = fixture.mount({ project, selectedId: 'hero', dialogMode: 'node', onAgentPermission })

  const permission = node.find('permission-select')
  assert.equal(permission.props.value, 'auto')
  assert.equal(permission.props['aria-label'], '生成权限')
  assert.deepEqual(permission.children.map(option => option.children), ['审核', '自动'])
  await submit(main, 'Start in auto')
  permission.props.onChange({ target: { value: 'review' } })
  await flush()
  assert.equal(main.find('permission-select').props.value, 'review')
  main.find('permission-select').props.onChange({ target: { value: 'auto' } })
  await flush()
  assert.equal(node.find('permission-select').props.value, 'auto')
  assert.deepEqual(choices, ['auto', 'review', 'auto'])
})

test('streamed workflow remains inspectable in the main composer, with one approval and Stop during work', async t => {
  const fixture = canvasAgentFixture(t)
  const project = reactive({ ...canvasProject(), conversation: [{
    id: 'node-run', prompt: '> Create a shot', scope: 'Push in',
    operations: [{ id: 'create', label: 'Create a shot', state: 'running' }],
  }] })
  const workflow = reactive({
    id: 'node-run', scope: 'node', selectedId: 'video', state: 'planning',
    steps: [{ nodeId: 'video' }], totalNodes: 1, completed: 0, failed: 0, unavailable: 0,
  })
  const events = []
  const handlers = {
    onApproveWorkflow: () => events.push('approve'), onSkipWorkflow: () => events.push('skip'), onStopWorkflow: () => events.push('stop'),
  }
  const main = fixture.mount({ project, selectedId: null, workflow, ...handlers, onSelect: id => events.push(id) })
  const node = fixture.mount({ project, selectedId: 'video', dialogMode: 'node', workflow, ...handlers })
  await flush()

  assert.equal(main.find('workflow-stop').props.type, 'button')
  assert.equal(main.find('workflow-approve'), undefined)
  assert.equal(main.find('conversation-history').props.tabindex, '0')
  assert.equal(main.find('project-conversation').props['data-history'], 'latest')
  assert.equal(main.find('conversation-entry').props.streaming, true)
  assert.equal(main.find('conversation-entry').props.turn.operations[0].state, 'running')
  assert.equal(main.find('workflow-panel'), undefined)
  assert.equal(node.find('conversation-history'), undefined)
  assert.ok(node.find('composer-status'))
  document.dispatchEvent({ type: 'pointerdown', target: {} })
  await flush()
  assert.equal(main.find('conversation-history'), undefined)
  assert.ok(main.find('workflow-stop'))
  main.find('history-trigger').props.onClick()
  await flush()
  assert.equal(main.find('project-conversation').props['data-history'], 'all')
  node.state.prompt = 'Another shot'
  await flush()
  assert.equal(node.find('send-button').props.disabled, true)

  const turn = project.conversation[0]
  Object.assign(turn.operations[0], { state: 'done', nodeId: 'video', detail: 'Shot draft ready' })
  turn.operations.push({ id: 'link', label: 'Connect the first frame', state: 'error', detail: 'The source was removed' })
  workflow.state = 'review'
  await flush()
  assert.equal(main.find('conversation-entry').props.streaming, false)
  assert.deepEqual(main.find('conversation-entry').props.turn.operations.map(entry => entry.state), ['done', 'error'])
  assert.equal(main.find('workflow-stop'), undefined)
  assert.equal(node.find('workflow-approve'), undefined)
  assert.equal(node.find('workflow-skip'), undefined)
  node.unmount()
  main.find('conversation-entry').props.onFocusNode('video')
  main.find('workflow-approve').props.onClick()
  main.find('workflow-skip').props.onClick()

  workflow.state = 'running'
  await flush()
  main.find('workflow-stop').props.onClick()
  assert.deepEqual(events, ['video', 'approve', 'skip', 'stop'])
  workflow.state = 'blocked'
  turn.error = 'Run stopped'
  await flush()
  assert.equal(main.find('workflow-stop'), undefined)
  assert.equal(main.find('conversation-entry').props.turn.error, 'Run stopped')
  assert.equal(main.find('conversation-entry').props.turn.operations.length, 2)
})

test('history shows all persisted turns, truly hides, and leaves workflow controls independent', async t => {
  const fixture = canvasAgentFixture(t)
  const project = reactive(canvasProject())
  project.conversation = Array.from({ length: 35 }, (_, index) => ({
    id: `turn-${index}`, prompt: `Request ${index}`, reply: index ? `Reply ${index}` : undefined, scope: index === 1 ? 'node' : undefined,
  }))
  const composer = fixture.mount({ project, selectedId: null })
  assert.equal(composer.find('project-conversation'), undefined)
  composer.find('history-trigger').props.onClick()
  await flush()
  const history = composer.find('project-conversation')
  assert.equal(composer.find('history-trigger').props['aria-expanded'], true)
  assert.equal(composer.find('history-trigger').props['aria-controls'], history.props.id)
  assert.equal(composer.find('conversation-history').props.role, 'log')
  assert.equal(composer.findAll('conversation-turn').length, 35)
  assert.equal(composer.find('conversation-entry').props.turn.prompt, 'Request 0')
  assert.equal(composer.find('conversation-scope').children, 'Node')
  assert.equal(composer.findAll('conversation-entry').at(-1).props.turn.reply, 'Reply 34')

  composer.find('history-trigger').props.onClick()
  await flush()
  assert.equal(composer.find('conversation-turn'), undefined)
  assert.ok(composer.find('agent-composer'))
  assert.equal(composer.find('workflow-panel'), undefined)

  project.conversation.push({ id: 'new-turn', prompt: 'One more shot', scope: 'Push in' })
  await flush()
  project.conversation.at(-1).reply = 'One more shot was added'
  await flush()
  assert.equal(composer.find('conversation-turn'), undefined)
  assert.match(composer.find('history-trigger').props['aria-label'], /New reply/)

  assert.equal(composer.find('creative-canvas-agent').props['data-composer-state'], 'compact')
})

test('expanded history measures the canvas stage and follows workbench resizing', async t => {
  let dockBottom = 680
  let onResize
  let disconnected = false
  const stage = { getBoundingClientRect: () => ({ top: 72 }) }
  const parentElement = { closest: () => stage, getBoundingClientRect: () => ({ bottom: dockBottom }) }
  const fixture = canvasAgentFixture(t, { parentElement })
  const originalObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor (callback) { onResize = callback }
    observe (element) { assert.equal(element, stage) }
    disconnect () { disconnected = true }
  }
  t.after(() => { globalThis.ResizeObserver = originalObserver })
  const project = { ...canvasProject(), conversation: [{ id: 'turn', prompt: 'Animate the hero frame' }] }
  const composer = fixture.mount({ project, selectedId: null })
  composer.find('history-trigger').props.onClick()
  await flush()
  assert.ok(composer.find('project-conversation'))
  assert.equal(composer.find('creative-canvas-agent').props.style['--agent-available-height'], '600px')
  dockBottom = 480
  onResize()
  await flush()
  assert.equal(composer.find('creative-canvas-agent').props.style['--agent-available-height'], '400px')
  composer.unmount()
  assert.equal(disconnected, true)
})

test('canvas model selection includes text and vision models but excludes generation-only models', () => {
  const options = buildCanvasLanguageModelOptions({
    activeProviderId: 'fixture', providers: [{
      id: 'fixture', name: 'Fixture', models: ['text', 'vision', 'image', 'video', 'audio'],
      modelCapabilities: {
        vision: { visionUnderstanding: true }, image: { imageGeneration: true },
        video: { videoGeneration: true }, audio: { audioGeneration: true },
      },
    }],
  })
  assert.deepEqual(options.map(({ model, supportsVision }) => [model, supportsVision]), [['text', false], ['vision', true]])
})

test('project workflow resolves earlier draft aliases into persistent node IDs before approval', () => {
  const project = canvasProject()
  const actions = [
    { type: 'draft', kind: 'image', key: 'first_frame', prompt: 'Generate a first frame' },
    { type: 'draft', kind: 'video', key: 'shot', prompt: 'Move forward', connections: [{ sourceId: 'first_frame', role: 'first-frame' }] },
  ]
  const modelsFor = kind => [{ providerId: 'fixture', model: kind, value: `fixture::${kind}` }]
  const plan = buildCanvasWorkflow(project, actions, { x: 0, y: 0 }, { image: 'Image', video: 'Video' }, modelsFor)
  assert.equal(project.nodes.length, 2)
  assert.equal(plan.nodes.length, 2)
  assert.deepEqual(plan.nodes.map(node => node.status), [undefined, undefined])
  assert.deepEqual(plan.steps[1].inputs, [plan.nodes[0].id])
  assert.equal(plan.edges[0].from, plan.nodes[0].id)
  assert.equal(plan.edges[0].to, plan.nodes[1].id)
  const blocked = buildCanvasWorkflow(project, actions, { x: 0, y: 0 }, { image: 'Image', video: 'Video' }, kind => kind === 'image' ? [] : modelsFor(kind))
  assert.equal(blocked.unavailable.length, 2)
  assert.equal(blocked.steps.length, 0)
  assert.equal(validateAgentAction(actions[0], project).ok, false, 'node responses do not accept workflow-only fields')
})

test('all connected image references become ordered inputs without converting text nodes to images', () => {
  const project = canvasProject()
  project.nodes.push(
    { ...project.nodes[0], id: 'second-photo', assetId: 'second-asset' },
    { ...project.nodes[0], id: 'style-note', kind: 'note', src: undefined, assetId: undefined },
  )
  const plan = buildCanvasWorkflow(project, [{
    type: 'draft', kind: 'image', prompt: 'Use both reference images', connections: [
      { sourceId: 'second-photo', role: 'style' },
      { sourceId: 'hero', role: 'reference' },
      { sourceId: 'style-note', role: 'style' },
    ],
  }], { x: 0, y: 0 }, { image: 'Image' }, (kind, editing) => {
    assert.equal(kind, 'image')
    assert.equal(editing, true)
    return [{ providerId: 'images', model: 'edit', value: 'images::edit' }]
  })
  assert.deepEqual(plan.steps[0].inputs, ['second-photo', 'hero'])
  assert.equal(plan.edges.length, 3)
  const target = plan.nodes[0]
  const liveProject = { nodes: [...project.nodes, target], edges: [...project.edges, ...plan.edges, { from: 'hero', to: target.id, role: 'image-reference' }] }
  assert.deepEqual(canvasImageReferences(liveProject, target).map(node => node.id), ['second-photo', 'hero'])
  assert.deepEqual(canvasImageReferences(liveProject, { ...target, kind: 'video' }).map(node => node.id), ['second-photo'])
  assert.deepEqual(canvasImageReferences(liveProject, { ...target, kind: 'video', sourceId: undefined }), [])
})
