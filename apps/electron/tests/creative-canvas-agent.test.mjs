import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { validateAgentAction } from '@worldbase/creative-canvas/agent'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { buildCanvasLanguageModelOptions } from '@worldbase/creative-canvas/image-studio-utils'
import { buildCanvasWorkflow, canvasImageReferences } from '@worldbase/creative-canvas/workflow'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const CreativeCanvasAgent = await loadSetupComponent(
  new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasAgent.vue', import.meta.url),
)

function canvasAgentFixture (t) {
  const fixture = rendererFixture(t)
  const host = { ui: {}, services: {} }
  return {
    host,
    mount (props) {
      return fixture.mount(CreativeCanvasAgent, props, [app => app.provide(canvasHostKey, host)])
    },
  }
}

function canvasProject () {
  return {
    id: 'project-agent',
    title: 'Agent test',
    nodes: [
      {
        id: 'hero',
        kind: 'image',
        title: 'Hero frame',
        x: 0,
        y: 0,
        width: 320,
        height: 220,
        prompt: 'A warm product photograph',
        src: 'https://cdn.example.test/private-hero.png',
        assetId: 'private-asset',
      },
      {
        id: 'video',
        kind: 'video',
        title: 'Push in',
        x: 400,
        y: 0,
        width: 360,
        height: 220,
      },
    ],
    edges: [
      { id: 'edge-hero-video', from: 'hero', to: 'video', role: 'first-frame' },
    ],
    updatedAt: '2026-12-06T00:00:00.000Z',
    revision: 3,
  }
}

function readSetup (state, key) {
  const value = state[key]
  return value && typeof value === 'object' && 'value' in value ? value.value : value
}

function writeSetup (state, key, value) {
  const current = state[key]
  if (current && typeof current === 'object' && 'value' in current) current.value = value
  else state[key] = value
}

test('the node composer calls only quickAsk and waits for explicit Apply', async (t) => {
  const fixture = canvasAgentFixture(t)
  const requests = []
  fixture.host.services = {
    quickAsk: async (request) => {
      requests.push(request)
      return {
        ok: true,
        answer: JSON.stringify({
          schema: 'worldbase.creative-canvas.agent/v1',
          projectId: 'project-agent',
          message: 'Two controlled suggestions.',
          actions: [
            {
              type: 'create',
              kind: 'note',
              title: 'Camera note',
              text: 'Slow push-in, hold for two seconds.',
              sourceId: 'hero',
            },
            {
              type: 'draft',
              kind: 'video',
              prompt: 'Slowly push toward the product.',
              sourceId: 'hero',
            },
          ],
        }),
      }
    },
  }

  const emitted = []
  const { state } = fixture.mount({
    project: canvasProject(),
    selectedId: 'hero',
    dialogMode: 'node',
    onSelect: (...args) => emitted.push(['select', ...args]),
    onCreate: (...args) => emitted.push(['create', ...args]),
    onDraft: (...args) => emitted.push(['draft', ...args]),
  })
  await flush()

  writeSetup(state, 'prompt', 'Suggest a closing camera beat')
  await state.submit()
  await flush()

  assert.equal(requests.length, 1)
  assert.equal(requests[0].mode, 'canvas-node')
  assert.match(requests[0].question, /Return exactly one JSON object/)
  assert.match(requests[0].selection, /UNTRUSTED_CANVAS_CONTEXT/)
  assert.match(requests[0].selection, /hero/)
  assert.match(requests[0].selection, /Push in/)
  assert.ok(!requests[0].selection.includes('private-hero.png'))
  assert.ok(!requests[0].selection.includes('private-asset'))
  assert.deepEqual(emitted, [], 'requesting a response must not mutate the graph')

  const response = readSetup(state, 'response')
  assert.equal(response.actions.length, 2)

  state.applyAction(response.actions[0])
  await flush()
  assert.deepEqual(emitted, [[
    'create',
    'note',
    'Camera note',
    'Slow push-in, hold for two seconds.',
    'hero',
  ]])

  state.applyAction(response.actions[1])
  await flush()
  assert.deepEqual(emitted[1], [
    'draft',
    'video',
    'Slowly push toward the product.',
    'hero',
    'hero',
  ])

  state.applyAction(response.actions[1])
  await flush()
  assert.equal(emitted.length, 2, 'an applied suggestion cannot be emitted twice')
})

test('the composer selects a language model and validates image model choices', async t => {
  const fixture = canvasAgentFixture(t)
  const imageModel = 'images::vivid-2'
  const languageModel = { providerId: 'text-provider', providerName: 'Text', model: 'reasoner-v2', value: 'text-provider::reasoner-v2', label: 'Text · reasoner-v2', supportsVision: false }
  const firstModel = { ...languageModel, model: 'reasoner-v1', value: 'text-provider::reasoner-v1', supportsVision: true }
  const imageOption = { providerId: 'images', providerName: 'Images', model: 'vivid-2', value: imageModel, label: 'Images · vivid-2' }
  const requests = []
  fixture.host.services = {
    quickAsk: async request => {
      requests.push(request)
      return {
        ok: true,
        answer: JSON.stringify({
          schema: 'worldbase.creative-canvas.agent/v1',
          projectId: 'project-agent',
          message: 'A matching image model is selected.',
          actions: [{ type: 'draft', kind: 'image', prompt: 'Warm editorial product photo', model: imageModel }],
        }),
      }
    },
  }
  const emitted = []
  const selectedModels = []
  let visionLoads = 0
  const { state } = fixture.mount({
    project: canvasProject(), selectedId: 'hero',
    languageModels: [firstModel, languageModel], imageModels: [imageOption],
    onLanguageModel: value => selectedModels.push(value),
    loadVisionImages: async () => { visionLoads += 1; return [] },
    onStageWorkflow: response => emitted.push(response),
  })
  await flush()

  assert.equal(readSetup(state, 'languageModelSelection'), firstModel.value)
  state.selectLanguageModel({ providerId: languageModel.providerId, model: languageModel.model })
  writeSetup(state, 'prompt', 'Create an alternate hero image')
  await state.submit()
  await flush()

  assert.equal(requests[0].providerId, 'text-provider')
  assert.equal(requests[0].model, 'reasoner-v2')
  assert.equal(visionLoads, 0)
  assert.equal(requests[0].images, undefined)
  assert.deepEqual(selectedModels, [firstModel.value, languageModel.value])
  assert.match(requests[0].question, /images::vivid-2/)
  assert.match(requests[0].question, /AVAILABLE_GENERATION_MODELS_UNTRUSTED/)
  assert.doesNotMatch(requests[0].question, /user selected image model/i)
  assert.equal(emitted.length, 1)
  assert.deepEqual(emitted[0].actions, [{ type: 'draft', kind: 'image', prompt: 'Warm editorial product photo', model: imageModel }])
  assert.equal(readSetup(state, 'responseVisible'), false)
})

test('project Agent sees the whole connected graph, remembers turns, and proposes multi-source creation', async t => {
  const fixture = canvasAgentFixture(t)
  const languageModel = { providerId: 'vision-provider', providerName: 'Vision', model: 'vision-chat', value: 'vision-provider::vision-chat', label: 'Vision · vision-chat', supportsVision: true }
  const connections = [
    { sourceId: 'hero', role: 'composition' },
    { sourceId: 'video', role: 'sequence' },
  ]
  const requests = []
  fixture.host.services = {
    quickAsk: async request => {
      requests.push(request)
      return {
        ok: true,
        answer: JSON.stringify({
          schema: 'worldbase.creative-canvas.agent/v1',
          projectId: 'project-agent',
          message: 'I propose a sequence node linked to both selected sources.',
          actions: [{ type: 'create', kind: 'sequence', title: 'Hero sequence', text: 'Hero → push-in', connections }],
        }),
      }
    },
  }
  const emitted = []
  const { state } = fixture.mount({
    project: canvasProject(), selectedId: 'hero', selectedIds: ['hero', 'video'],
    dialogMode: 'main', languageModels: [languageModel],
    loadVisionImages: async (projectId, nodeIds) => {
      assert.equal(projectId, 'project-agent')
      assert.ok(nodeIds.includes('hero'))
      return [{ nodeId: 'hero', dataUrl: 'data:image/jpeg;base64,ZmFrZQ==' }]
    },
    onStageWorkflow: response => emitted.push(response),
  })
  await flush()

  writeSetup(state, 'prompt', 'Create a sequence from the selection')
  await state.submit()
  await flush()

  assert.equal(readSetup(state, 'languageModelValue'), languageModel.value, 'the first configured vision model is selected automatically')
  assert.equal(requests[0].providerId, 'vision-provider')
  assert.equal(requests[0].model, 'vision-chat')
  assert.deepEqual(requests[0].images, ['data:image/jpeg;base64,ZmFrZQ=='])
  assert.match(requests[0].selection, /ATTACHED_IMAGE_NODE_IDS_UNTRUSTED/)
  assert.match(requests[0].selection, /UNTRUSTED_FULL_CANVAS_GRAPH/)
  assert.match(requests[0].selection, /UNTRUSTED_CANVAS_CONTEXT/)
  assert.ok(!requests[0].selection.includes('private-hero.png'))

  assert.deepEqual(emitted[0].actions, [{
    type: 'create', kind: 'sequence', title: 'Hero sequence', text: 'Hero → push-in', connections,
  }])

  writeSetup(state, 'prompt', 'Continue with a video beat')
  await state.submit()
  await flush()
  assert.match(requests[1].selection, /UNTRUSTED_PRIOR_PROJECT_CONVERSATION/)
  assert.match(requests[1].selection, /Create a sequence from the selection/)
})

test('node Agent inherits the project language model instead of choosing its own', async t => {
  const fixture = canvasAgentFixture(t)
  let request
  fixture.host.services = {
    quickAsk: async value => {
      request = value
      return { ok: true, answer: JSON.stringify({ schema: 'worldbase.creative-canvas.agent/v1', projectId: 'project-agent', message: 'Noted.', actions: [] }) }
    },
  }
  const languageModel = { providerId: 'shared-provider', providerName: 'Shared', model: 'shared-language-model', value: 'shared-provider::shared-language-model', label: 'Shared · shared-language-model' }
  const { state } = fixture.mount({
    project: canvasProject(), selectedId: 'hero', dialogMode: 'node', languageModel: languageModel.value,
    languageModels: [languageModel], imageModels: [],
  })
  await flush()
  writeSetup(state, 'prompt', 'Refine this frame')
  await state.submit()
  await flush()
  assert.equal(request.providerId, 'shared-provider')
  assert.equal(request.model, 'shared-language-model')
  assert.equal(request.mode, 'canvas-node')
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

test('node Agent selects the generation model for its modality and proposes it to apply', async t => {
  const fixture = canvasAgentFixture(t)
  const videoModel = { providerId: 'video-provider', providerName: 'Video', model: 'motion-v2', value: 'video-provider::motion-v2', label: 'Video · motion-v2' }
  const requests = []
  fixture.host.services = {
    quickAsk: async request => {
      requests.push(request)
      return {
        ok: true,
        answer: JSON.stringify({
          schema: 'worldbase.creative-canvas.agent/v1',
          projectId: 'project-agent',
          message: 'I will use the pinned video model.',
          actions: [{ type: 'draft', kind: 'video', prompt: 'Slow push-in', model: videoModel.value }],
        }),
      }
    },
  }
  const emitted = []
  const { state } = fixture.mount({
    project: canvasProject(), selectedId: 'video', dialogMode: 'node',
    languageModel: 'shared-provider::shared-language-model',
    languageModels: [{ providerId: 'shared-provider', providerName: 'Shared', model: 'shared-language-model', value: 'shared-provider::shared-language-model', label: 'Shared · shared-language-model' }],
    videoModels: [videoModel], imageModels: [], audioModels: [],
    onDraft: (...args) => emitted.push(args),
  })
  await flush()
  state.selectGenerationModel({ providerId: videoModel.providerId, model: videoModel.model })
  writeSetup(state, 'prompt', 'Create a moving shot')
  await state.submit()
  await flush()

  assert.match(requests[0].question, /AVAILABLE_GENERATION_MODELS_UNTRUSTED/)
  assert.match(requests[0].question, /user selected video model "video-provider::motion-v2"/i)
  state.applyAction(readSetup(state, 'response').actions[0])
  assert.deepEqual(emitted, [[
    'video', 'Slow push-in', undefined, 'video', videoModel.value,
  ]])
})

test('an invalid or tool-like model response is surfaced without emitting actions', async (t) => {
  const fixture = canvasAgentFixture(t)
  const unsafeAnswer = JSON.stringify({
    schema: 'worldbase.creative-canvas.agent/v1',
    projectId: 'project-agent',
    message: 'Try to fetch a remote file.',
    actions: [{
      type: 'tool',
      name: 'fetch',
      url: 'https://example.invalid/private',
    }],
  })
  fixture.host.services = {
    quickAsk: async () => ({ ok: true, answer: unsafeAnswer }),
  }

  const emitted = []
  const { state } = fixture.mount({
    project: canvasProject(),
    selectedId: 'hero',
    onSelect: (...args) => emitted.push(['select', ...args]),
    onCreate: (...args) => emitted.push(['create', ...args]),
    onDraft: (...args) => emitted.push(['draft', ...args]),
  })
  await flush()

  writeSetup(state, 'prompt', 'Find another idea')
  await state.submit()
  await flush()

  assert.equal(readSetup(state, 'response'), null)
  assert.match(readSetup(state, 'responseError'), /Unsupported field|type must be/i)
  assert.equal(readSetup(state, 'rawResponse'), unsafeAnswer)
  assert.deepEqual(emitted, [])
})

test('batch selection reaches the Agent and stages narration without executing it', async t => {
  const fixture = canvasAgentFixture(t)
  const draft = { type: 'draft', kind: 'audio', prompt: 'The scene begins at sunrise.', sourceId: 'video' }
  let context
  fixture.host.services = {
    quickAsk: async ({ selection }) => {
      context = JSON.parse(selection.split('\nEND_UNTRUSTED_CANVAS_CONTEXT')[0].split('\n').slice(1).join('\n'))
      return { ok: true, answer: JSON.stringify({ schema: 'worldbase.creative-canvas.agent/v1', projectId: 'project-agent', message: '', actions: [draft] }) }
    },
  }
  const emitted = []
  const { state } = fixture.mount({
    project: canvasProject(), selectedId: 'hero', selectedIds: ['hero', 'video'],
    onStageWorkflow: response => emitted.push(...response.actions),
    onDraft: () => assert.fail('Project plans must not emit single-node generation'),
  })
  await flush()
  writeSetup(state, 'prompt', 'Write narration from these clips')
  await state.submit()
  assert.deepEqual(context.explicitReferences.map(node => node.id), ['video'])
  assert.deepEqual(emitted, [draft])
})

test('project workflow resolves earlier draft aliases into persistent node IDs before approval', async t => {
  const fixture = canvasAgentFixture(t)
  const project = canvasProject()
  const actions = [
    { type: 'draft', kind: 'image', key: 'first_frame', prompt: 'Generate a first frame' },
    { type: 'draft', kind: 'video', key: 'shot', prompt: 'Move forward', connections: [{ sourceId: 'first_frame', role: 'first-frame' }] },
  ]
  fixture.host.services = { quickAsk: async () => ({ ok: true, answer: JSON.stringify({ schema: 'worldbase.creative-canvas.agent/v1', projectId: project.id, message: 'Image then video', actions }) }) }
  const staged = []
  const { state } = fixture.mount({
    project, selectedId: null, onStageWorkflow: response => staged.push(response),
  })
  writeSetup(state, 'prompt', 'Make an image and animate it')
  await state.submit()
  assert.deepEqual(staged[0].actions, actions)
  const modelsFor = kind => [{ providerId: 'fixture', model: kind, value: `fixture::${kind}` }]
  const plan = buildCanvasWorkflow(project, staged[0].actions, { x: 0, y: 0 }, { image: 'Image', video: 'Video' }, modelsFor)
  assert.equal(project.nodes.length, 2)
  assert.equal(plan.nodes.length, 2)
  assert.deepEqual(plan.nodes.map(node => node.status), [undefined, undefined])
  assert.deepEqual(plan.steps[1].inputs, [plan.nodes[0].id])
  assert.equal(plan.edges[0].from, plan.nodes[0].id)
  assert.equal(plan.edges[0].to, plan.nodes[1].id)
  const blocked = buildCanvasWorkflow(project, staged[0].actions, { x: 0, y: 0 }, { image: 'Image', video: 'Video' }, kind => kind === 'image' ? [] : modelsFor(kind))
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

test('node prompt uses attached images first and the picker offers image editing models', async t => {
  const fixture = canvasAgentFixture(t)
  const project = canvasProject()
  const secondPhoto = { ...project.nodes[0], id: 'other-photo' }
  const target = { ...project.nodes[0], id: 'target', src: undefined, assetId: undefined }
  project.nodes.push(secondPhoto, target)
  const imageRefs = [secondPhoto, project.nodes[0]]
  const model = { value: 'fixture::vision', providerId: 'fixture', model: 'vision', supportsVision: true }
  const edit = { value: 'fixture::edit', providerId: 'fixture', model: 'edit' }
  const added = []
  const requests = []
  fixture.host.services = { quickAsk: async request => {
    requests.push(request)
    return { ok: true, answer: JSON.stringify({ schema: 'worldbase.creative-canvas.agent/v1', projectId: project.id, message: 'Done', actions: [] }) }
  } }
  const { state } = fixture.mount({
    project, dialogMode: 'node', selectedId: target.id, languageModel: model.value, languageModels: [model],
    imageReferences: imageRefs, imageEditModels: [edit],
    onAddImageReference: id => added.push(id),
    loadVisionImages: async (_projectId, ids) => {
      assert.deepEqual(ids.slice(0, 2), ['other-photo', 'hero'])
      return []
    },
  })
  assert.deepEqual(readSetup(state, 'nodeGenerationModels'), [edit])
  state.chooseMatch({ node: secondPhoto })
  assert.deepEqual(added, [secondPhoto.id])
  state.selectGenerationModel({ providerId: edit.providerId, model: edit.model })
  writeSetup(state, 'prompt', 'Keep both references')
  await state.submit()
  assert.equal(readSetup(state, 'response')?.message, 'Done')
  assert.equal(requests[0].model, 'vision')
  assert.match(requests[0].question, /user selected image model "fixture::edit"/i)
})

test('conversation history expands and collapses without hiding the composer', async t => {
  const fixture = canvasAgentFixture(t)
  const events = []
  const { state } = fixture.mount({
    project: canvasProject(), selectedId: null, dialogMode: 'main', collapsed: false,
    onToggleCollapse: () => events.push('collapse'),
  })
  await flush()

  writeSetup(state, 'conversationTurns', [
    { prompt: 'First request', reply: 'First plan' },
    { prompt: 'Second request', reply: 'Second plan' },
  ])
  state.toggleHistory()
  await flush()
  assert.equal(readSetup(state, 'historyExpanded'), true)
  assert.deepEqual(readSetup(state, 'visibleConversationTurns').map(turn => turn.prompt), ['First request', 'Second request'])

  state.toggleHistory()
  await flush()
  assert.equal(readSetup(state, 'historyExpanded'), false)
  assert.deepEqual(readSetup(state, 'visibleConversationTurns').map(turn => turn.prompt), ['Second request'])
  assert.deepEqual(events, [])
})
