import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import { createRenderer, h, markRaw, normalizeClass, reactive, ref } from 'vue'
import { createI18n } from 'vue-i18n'

const { validateAgentAction } = await import('@worldbase/creative-canvas/agent')
const { canvasHostKey } = await import('@worldbase/creative-canvas/host-ui')
const { buildCanvasLanguageModelOptions } = await import('@worldbase/creative-canvas/image-studio-utils')
const { buildCanvasWorkflow, canvasImageReferences } = await import('@worldbase/creative-canvas/workflow')
const { assistantPosition } = await import('../../../packages/creative-canvas/src/ui/assistant-position.ts')
const { flush, loadSetupComponent, rendererFixture } = await import('./helpers/renderer-fixture.mjs')
const { messages } = await import('../src/locales/index.ts')

// Exercise the real shared input, including keyboard handling and the canvas slots.
async function loadView (url, stubs = {}) {
  const component = await loadSetupComponent(url)
  const { descriptor } = parse(await readFile(url, 'utf8'))
  const { code, errors } = compileTemplate({
    id: url.pathname,
    filename: url.pathname,
    source: descriptor.template.content,
    compilerOptions: { bindingMetadata: compileScript(descriptor, { id: url.pathname }).bindings },
  })
  assert.deepEqual(errors, [])
  const template = code.replace('from "vue"', `from ${JSON.stringify(import.meta.resolve('vue'))}`)
  const { render } = await import(`data:text/javascript;base64,${Buffer.from(template).toString('base64')}`)
  return {
    ...component,
    render (ctx, cache, props, setup) {
      return render(ctx, cache, props, Object.assign(Object.create(setup), stubs))
    },
  }
}

const asChild = (_props, { slots }) => slots.default?.()
const UiButton = (props, { slots }) => props.asChild ? slots.default?.() : h('button', slots.default?.())
const CreativeCanvasAgent = await loadView(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasAgent.vue', import.meta.url))
const ChatInput = await loadView(new URL('../src/renderer/components/chat/layout/ChatInput.vue', import.meta.url), {
  Popover: asChild, PopoverTrigger: asChild, PopoverContent: asChild,
  ProviderModelDropdown: () => null,
  UiButton, UiTextarea: asChild, UiInput: asChild, UiIcon: () => null, UiPageTeleport: () => null,
})

function canvasAgentFixture (t, { locale = 'en-US', parentElement } = {}) {
  const apps = new Set()
  const originals = { Document: globalThis.Document, ShadowRoot: globalThis.ShadowRoot, ResizeObserver: globalThis.ResizeObserver }
  Object.assign(globalThis, { Document: class {}, ShadowRoot: class {}, ResizeObserver: class { observe () {} disconnect () {} } })
  t.after(() => {
    for (const app of apps) app.unmount()
    Object.assign(globalThis, originals)
  })
  rendererFixture(t)
  document.getElementById = () => null
  const host = {
    ui: {
      UiButton, ChatInput,
      UiNativeSelect: asChild,
      UiIcon: () => null,
      ProviderModelDropdown: () => null,
      CanvasTranscriptTurn: () => null,
    },
    services: { quickAsk: () => assert.fail('Canvas composers must not call Quick Ask') },
  }
  // Switching tool slots removes Vue fragments. The renderer needs sibling
  // order to walk from the start of each fragment to its end marker.
  const parents = new WeakMap()
  const children = new WeakMap()
  function remove (child) {
    const siblings = children.get(parents.get(child))
    if (siblings) siblings.splice(siblings.indexOf(child), 1)
    parents.delete(child)
  }
  const renderer = createRenderer({
    createElement: () => markRaw({ parentElement, offsetHeight: 160, isConnected: true, style: {}, addEventListener () {}, focus () {}, blur () {}, contains: element => element?.inside === true,
      setSelectionRange (start, end) { this.selectionStart = start; this.selectionEnd = end },
      closest: () => null, scrollHeight: 0, getRootNode: () => document }),
    createText: () => ({}), createComment: () => ({}),
    insert (child, parent, before) {
      remove(child)
      const siblings = children.get(parent) ?? []
      siblings.splice(before ? siblings.indexOf(before) : siblings.length, 0, child)
      children.set(parent, siblings)
      parents.set(child, parent)
    },
    remove, setText () {}, setElementText () {}, patchProp (el, name, _, value) { if (name === 'value') el.value = value },
    parentNode: child => parents.get(child) ?? null,
    nextSibling (child) {
      assert.ok(child, 'fragment end must be reachable')
      const siblings = children.get(parents.get(child))
      return siblings?.[siblings.indexOf(child) + 1] ?? null
    },
  })
  return {
    mount (input) {
      const app = renderer.createApp(CreativeCanvasAgent, input)
      app.use(createI18n({ legacy: false, locale, messages }))
      app.provide(canvasHostKey, host)
      const vm = app.mount({})
      apps.add(app)
      return {
        state: vm.$.setupState, props: vm.$.props,
        async select (...ids) {
          vm.$.props.selectedId = ids[0] ?? null
          vm.$.props.selectedIds = ids
          await flush()
        },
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

test('a single selection sends a node-scoped request with a redacted selected node and its neighbors', async t => {
  const fixture = canvasAgentFixture(t)
  const project = canvasProject()
  project.nodes[0].text = 'Keep <warm lighting> with private-asset from /Users/example/private.png.'
  project.nodes[1].prompt = 'Move left\u0000 from file:///video-inputs/camera.mov and "/Volumes/Creative Archive/final version.mov".'
  const requests = []
  const composer = fixture.mount({
    project, selectedId: 'hero',
    onRunAgent: request => requests.push(request),
    onCreate: () => assert.fail('Only the workbench can create nodes for an agent run'),
  })
  await submit(composer, '  Suggest a closing camera beat  ')

  assert.equal(requests.length, 1)
  const { id, context, ...request } = requests[0]
  assert.match(id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i)
  assert.deepEqual(request, { authMode: 'strict', projectId: project.id, selectedId: 'hero', scope: 'node', prompt: 'Suggest a closing camera beat' })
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

test('multi-selection sends the current language model and batch references without loading vision for text models', async t => {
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

test('the canvas uses the shared editor and keeps focus, drafts and model-picker expansion on one field', async t => {
  const fixture = canvasAgentFixture(t)
  const composer = fixture.mount({ project: canvasProject(), selectedId: 'hero' })
  const state = () => composer.find('chat-input').props['data-composer-state']
  const editor = composer.find('agent-composer').component.setupState
  const field = composer.state.input.textarea
  assert.equal(state(), 'compact')
  assert.equal(composer.find('context-strip'), undefined)
  assert.ok(composer.find('upload-btn'))
  editor.handleTextareaFocus()
  await flush()
  assert.equal(state(), 'focused')
  assert.ok(composer.find('context-strip'))
  editor.handleTextInput({ target: { value: 'Draft a shot\nKeep the camera still' } })
  editor.hasMultilineDraft = true
  await flush()
  assert.equal(state(), 'multiline')
  editor.hasMultilineDraft = false
  editor.modelPickerOpen = true
  editor.handleTextareaBlur()
  await flush()
  assert.equal(state(), 'focused', 'the teleported model picker does not collapse its anchor')
  editor.modelPickerOpen = false
  await flush()
  assert.equal(state(), 'compact')
  assert.equal(composer.state.input.textarea, field)
  assert.equal(composer.state.prompt, 'Draft a shot\nKeep the camera still')
})

test('switching selections and tools keeps the same editor, preserving the canvas draft, references and attachments', async t => {
  const fixture = canvasAgentFixture(t)
  const requests = []
  const project = reactive(canvasProject())
  const composer = fixture.mount({
    project, selectedId: null,
    importMedia: async (_projectId, files, targetId) => {
      assert.equal(targetId, 'hero')
      assert.deepEqual(files.map(file => file.name), ['voice.wav'])
      project.nodes.push({ id: 'voice', kind: 'audio', title: 'Voice' })
      return { ids: ['voice'] }
    },
    onRunAgent: request => requests.push(request),
  })
  const field = composer.state.input.textarea
  const editor = composer.find('agent-composer').component.setupState
  const checkScope = (scope, label) => {
    assert.equal(composer.find('creative-canvas-agent').props['data-scope'], scope)
    assert.equal(composer.find('assistant-context').props.title, label)
    assert.equal(composer.state.input.textarea, field)
    assert.equal(composer.state.prompt, 'Add a soundtrack')
  }
  editor.handleTextInput({ target: { value: 'Add a soundtrack' } })
  await editor.addAttachments([new File(['voice'], 'voice.wav', { type: 'audio/wav' })])
  composer.state.addReference('video')
  await flush()
  checkScope('project', 'Project')
  await composer.select('video')
  checkScope('node', 'Push in')
  assert.equal(composer.state.explicitNodes.length, 0, 'a reference already selected is shown once')
  await composer.select('hero', 'video')
  checkScope('project', '2 nodes selected')
  await composer.select('hero')
  checkScope('node', 'Hero frame')
  assert.equal(composer.state.explicitNodes[0].id, 'video')
  assert.ok(composer.find('file-preview-item'))

  const prompt = ref('Draft a shot')
  const submissions = []
  composer.state.task = {
    title: () => 'Storyboard', placeholder: () => 'Write a script', sendLabel: () => 'Preview',
    prompt, maxLength: 4000, canSend: () => !!prompt.value.trim(), disabled: () => false, pending: () => false,
    submit: () => submissions.push(prompt.value), close: () => { composer.state.task = null },
  }
  await flush()
  checkScope('task', 'Storyboard')
  assert.equal(field.value, 'Draft a shot')
  assert.equal(composer.findAll('file-preview-item').length, 0)
  assert.equal(composer.findAll('upload-btn').length, 0)
  assert.equal(composer.findAll('mention-trigger').length, 0)
  editor.handleTextInput({ target: { value: 'A quiet morning' } })
  await flush()
  editor.handlePrimaryAction()
  assert.deepEqual(submissions, ['A quiet morning'])
  assert.equal(requests.length, 0)
  composer.find('assistant-close-task').props.onClick()
  await flush()
  checkScope('node', 'Hero frame')
  assert.equal(field.value, 'Add a soundtrack')
  assert.ok(composer.find('file-preview-item'))
  editor.handlePrimaryAction()
  await flush()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].prompt, 'Add a soundtrack')
  assert.equal(requests[0].scope, 'node')
  assert.deepEqual(requests[0].referencedIds, ['voice', 'video'])
})

test('canvas @ selection consumes Enter before send and preserves IME, newlines and literal chat tags', async t => {
  const fixture = canvasAgentFixture(t)
  const requests = []
  const composer = fixture.mount({ project: canvasProject(), selectedId: 'hero', onRunAgent: request => requests.push(request) })
  const editor = composer.find('agent-composer').component.setupState
  const field = composer.state.input.textarea
  const press = (key, extra = {}) => {
    const event = { key, ...extra, preventDefault () { this.defaultPrevented = true }, stopPropagation () {} }
    editor.handleKeydown(event)
    return !!event.defaultPrevented
  }
  field.value = 'Continue [[project:test]] @Push'
  field.setSelectionRange(field.value.length, field.value.length)
  editor.handleTextInput({ target: field })
  await flush()
  assert.equal(composer.state.mentionOpen, true)
  assert.equal(composer.find('mention-option').props.id, editor.props.mentionActiveId)
  assert.equal(press('Enter', { isComposing: true }), false)
  assert.equal(press('Enter'), true)
  await flush()
  assert.equal(requests.length, 0)
  assert.equal(composer.state.mentionOpen, false)
  assert.equal(field.value, 'Continue [[project:test]] ')
  assert.equal(press('Enter', { shiftKey: true }), false)
  assert.equal(press('Enter'), true)
  await flush()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].prompt, 'Continue [[project:test]]')
  assert.deepEqual(requests[0].referencedIds, ['video'])
})

test('the shared canvas editor sends a mixed drop without a typed prompt, prioritizing imported images and redacting document paths', async t => {
  const fixture = canvasAgentFixture(t)
  const project = reactive(canvasProject())
  window.electronAPI = {
    readUploadedAttachmentBuffer: async ({ fileName, fileType, bytes }) => ({
      fileName, fileType, filePath: '/Users/local-only/brief.txt', size: bytes.length, content: new TextDecoder().decode(bytes),
    }),
  }
  const requests = []
  let imported
  const composer = fixture.mount({
    project, selectedId: 'hero', languageModel: 'creator::vision', languageModels: [modelOption('creator', 'vision', true)],
    importMedia: async (projectId, files, targetId) => {
      imported = { projectId, targetId, names: files.map(file => file.name) }
      const ids = files.map((file, index) => {
        const id = 'imported-' + index
        project.nodes.push({ id, kind: file.type.split('/')[0], title: file.name, assetId: 'private-key-' + index })
        return id
      })
      return { ids }
    },
    loadVisionImages: async (_projectId, ids) => ids.map(nodeId => ({ nodeId, dataUrl: 'data:image/png;base64,AAAA' })),
    onRunAgent: (request, summary) => requests.push({ request, summary }),
  })
  const editor = composer.find('agent-composer').component.setupState
  const files = [
    new File(['music'], 'sound.wav', { type: 'audio/wav' }),
    new File(['Use warm light <demo> from /Users/local-only/demo.png'], 'brief.txt', { type: 'text/plain' }),
    new File(['sample'], 'clip.mp4', { type: 'video/mp4' }),
    new File(['photo'], 'hero.png', { type: 'image/png' }),
  ]
  const drop = { dataTransfer: { files }, preventDefault () {}, stopPropagation () { this.stopped = true } }
  editor.handleDrop(drop)
  await flush()
  assert.equal(drop.stopped, true)
  assert.equal(composer.findAll('file-preview-item').length, 3)
  assert.ok(composer.find('image-preview-item'))
  assert.equal(editor.canSubmit, true)
  editor.handlePrimaryAction()
  await flush()
  assert.deepEqual(imported, { projectId: project.id, targetId: 'hero', names: ['sound.wav', 'clip.mp4', 'hero.png'] })
  assert.equal(requests.length, 1)
  const { request, summary } = requests[0]
  assert.equal(summary, '4 attachments')
  assert.match(request.prompt, /attachments/)
  assert.equal(request.approvalIntent, '', 'a synthesized instruction cannot authorize tools')
  assert.doesNotMatch(request.context, /local-only|private-key|blob:|<demo>/)
  const context = JSON.parse(request.context)
  assert.deepEqual(context.explicitReferences.map(node => node.kind), ['audio', 'video', 'image'])
  assert.deepEqual(context.attachedImageNodeIds, ['imported-2', 'hero'])
  assert.deepEqual(context.attachedDocuments, [{ name: 'brief.txt', text: 'Use warm light ‹demo› from …', excerpt: false }])
  assert.deepEqual(editor.getAttachments(), { files: [], images: [], originals: [] })
})

test('long pasted text is excerpted within the canvas request budget, and a failed media import preserves the entire draft', async t => {
  const fixture = canvasAgentFixture(t)
  const requests = []
  const composer = fixture.mount({
    project: canvasProject(), selectedId: null,
    importMedia: async () => { throw new Error('local-only path') },
    onRunAgent: (request, summary) => requests.push({ request, summary }),
  })
  window.electronAPI = {
    readUploadedAttachmentBuffer: async ({ fileName, fileType, bytes }) => ({
      fileName, fileType, filePath: '/local-only', size: bytes.length, content: new TextDecoder().decode(bytes),
    }),
  }
  const editor = composer.find('agent-composer').component.setupState
  editor.handlePaste({ clipboardData: { getData: () => 'Soft light "over" the water.\n'.repeat(2000) }, preventDefault () {} })
  await flush()
  await editor.addAttachments([new File(['video'], 'clip.mp4', { type: 'video/mp4' })])
  await submit(composer, 'Plan the scene')
  assert.equal(requests.length, 0)
  assert.equal(composer.state.prompt, 'Plan the scene')
  assert.match(composer.state.notice, /import/i)
  assert.doesNotMatch(composer.state.notice, /local-only/)
  assert.equal(composer.findAll('file-preview-item').length, 2)
  editor.removeAttachmentFile(editor.attachmentsView.pendingFiles[1].id)
  await submit(composer, composer.state.prompt)
  const { request, summary } = requests[0]
  const context = JSON.parse(request.context)
  assert.match(summary, /excerpt/)
  assert.match(context.attachedDocuments[0].name, /^pasted-text-/)
  assert.match(context.attachedDocuments[0].text, /^Soft light/)
  assert.equal(context.attachedDocuments[0].excerpt, true)
  assert.equal(context.truncated, true)
  assert.ok(request.context.length <= 24_000)
  assert.equal(composer.find('file-preview-item'), undefined)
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
    project, selectedId: target.id, languageModel: vision.value, languageModels: [vision],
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
  composer.find('agent-composer').component.setupState.handleTextareaFocus()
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

test('pending vision preparation does not emit after the canvas closes', async t => {
  const fixture = canvasAgentFixture(t)
  const vision = modelOption('shared', 'vision', true)
  let releaseImages
  const composer = fixture.mount({
    project: canvasProject(), selectedId: 'hero', languageModel: vision.value, languageModels: [vision],
    loadVisionImages: () => new Promise(resolve => { releaseImages = resolve }),
    onRunAgent: () => assert.fail('A closed composer should not start a run'),
  })
  composer.state.prompt = 'Refine the hero image'
  const pending = composer.state.submit()
  await flush()
  assert.equal(composer.find('send-btn').props.disabled, true)
  composer.unmount()
  releaseImages([])
  await pending
})

test('selecting another node during vision preparation does not send the original draft to a new selection', async t => {
  const fixture = canvasAgentFixture(t)
  let releaseImages
  const composer = fixture.mount({
    project: canvasProject(), selectedId: 'hero', selectedIds: ['hero'], languageModels: [modelOption('shared', 'vision', true)],
    loadVisionImages: () => new Promise(resolve => { releaseImages = resolve }),
    onRunAgent: () => assert.fail('A superseded selection cannot start a run'),
  })
  const pending = submit(composer, 'Refine the image')
  await composer.select('hero', 'video')
  releaseImages([])
  await pending
  assert.equal(composer.state.prompt, 'Refine the image')
  assert.equal(composer.state.preparing, false)
})

test('the assistant defaults to Auto and keeps Review when switching between node and project scope', async t => {
  const fixture = canvasAgentFixture(t, { locale: 'zh-CN' })
  const project = reactive(canvasProject())
  const choices = []
  const onAgentPermission = mode => { choices.push(mode); project.agentPermission = mode }
  const composer = fixture.mount({
    project, selectedId: null, onAgentPermission,
    onRunAgent: request => {
      assert.equal(project.agentPermission, 'auto', 'the workbench can snapshot the displayed default')
      assert.equal('agentPermission' in request || 'permission' in request, false)
    },
  })
  const generation = mode => composer.findAll('generation-mode').find(node => node.props['data-generation'] === mode)
  assert.equal(generation('auto').props['aria-pressed'], true)
  assert.equal(composer.find('generation-permission').props['aria-label'], '媒体生成')
  assert.ok(composer.find('auth-mode-btn').props['aria-label'].includes('手动确认'))
  await submit(composer, 'Start in auto')
  await composer.select('hero')
  generation('review').props.onClick()
  await composer.select()
  assert.equal(generation('review').props['aria-pressed'], true)
  generation('auto').props.onClick()
  await composer.select('video')
  assert.equal(generation('auto').props['aria-pressed'], true)
  assert.equal(composer.state.authMode, 'strict')
  assert.deepEqual(choices, ['auto', 'review', 'auto'])
})

test('canvas pickers follow catalog order while automatic choices and valid selections stay stable', async t => {
  const a = { id: 'a', name: 'a', models: ['other', 'gpt-image-1', 'chat'], activeModel: 'chat' }
  const b = { id: 'b', name: 'b', models: ['chat', 'gpt-image-1'], activeModel: 'chat' }
  const providers = [b, { ...b, id: 'disabled' }, a]
  const languageModels = buildCanvasLanguageModelOptions({ providers, enabledProviderIds: ['a', 'b'], activeProviderId: 'a' })
  const composer = canvasAgentFixture(t).mount({
    project: canvasProject(), selectedId: 'hero', providerOrder: providers, languageModels,
    imageModels: [modelOption('a', 'gpt-image-1'), modelOption('b', 'gpt-image-1')]
  })
  const { state, props } = composer
  assert.equal(state.languageModelSelection, 'a::chat')
  assert.deepEqual(state.modelPicker.providers.map(row => [row.id, row.models]), [['b', ['chat']], ['a', ['other', 'chat']]])
  assert.deepEqual(state.generationProviders.map(row => [row.id, row.models]), [['b', ['gpt-image-1']], ['a', ['gpt-image-1']]])
  state.selectGenerationModel({ providerId: 'b', model: 'gpt-image-1' })
  props.providerOrder = [{ ...a, models: ['chat', 'other', 'gpt-image-1'] }, b]
  await flush()
  assert.deepEqual(state.modelPicker.providers.map(row => [row.id, row.models]), [['a', ['chat', 'other']], ['b', ['chat']]])
  assert.equal(state.languageModelSelection, 'a::chat')
  assert.equal(state.selectedGenerationModel.providerId, 'b')
  props.languageModels = []
  props.imageModels = []
  props.providerOrder = []
  await flush()
  assert.equal(state.languageModelSelection, '')
  assert.equal(state.generationModelValue, '')
})

test('the shared canvas toolbar sends separate approval, per-model reasoning and temperature settings', async t => {
  const fixture = canvasAgentFixture(t)
  const requests = []
  const primary = { ...modelOption('shared', 'planner'), tuning: { active: 'low', choices: ['low', 'high'] }, providerDefaultTemperature: 0.8 }
  const secondary = { ...modelOption('alternate', 'planner'), tuning: { active: 'medium', choices: ['medium', 'persistent'] } }
  const composer = fixture.mount({
    project: reactive({ ...canvasProject(), agentPermission: 'review' }), selectedId: null,
    languageModels: [primary, secondary], onRunAgent: request => requests.push(request),
  })
  const editor = composer.find('agent-composer').component.setupState
  const picker = () => composer.find('composer-model').children[0].props
  assert.equal(picker().reasoningStrength, 'low')
  assert.equal(picker().providerDefaultTemperature, 0.8)
  editor.authPickerOpen = true
  composer.findAll('auth-mode-option').find(node => node.props['data-mode'] === 'review').props.onClick()
  picker()['onUpdate:reasoningStrength']('high')
  picker()['onUpdate:temperature'](0)
  await flush()
  await submit(composer, 'Adjust pacing')
  assert.equal(requests[0].authMode, 'review')
  assert.equal(requests[0].reasoningStrength, 'high')
  assert.equal(requests[0].temperature, 0)
  assert.equal(composer.state.permission, 'review')
  picker().onSelect(secondary)
  await flush()
  await submit(composer, 'Review shot')
  assert.equal(requests[1].providerId, 'alternate')
  assert.equal(requests[1].persistentReasoning, true)
  assert.equal(requests[1].reasoningStrength, 'medium')
  assert.equal('temperature' in requests[1], false)
  picker().onSelect(primary)
  picker()['onUpdate:temperature'](null)
  await flush()
  assert.equal(picker().reasoningStrength, 'high')
  await submit(composer, 'Review again')
  assert.equal('temperature' in requests[2], false)
  composer.props.project = { ...canvasProject(), id: 'new-project' }
  await flush()
  assert.equal(composer.state.authMode, 'strict')
  assert.equal(picker().reasoningStrength, 'low')
})

test('one streamed workflow stays visible across canvas interactions with a single set of review and stop actions', async t => {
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
  const composer = fixture.mount({
    project, selectedId: null, workflow, onSelect: id => events.push(id),
    onApproveWorkflow: () => events.push('approve'), onSkipWorkflow: () => events.push('skip'), onStopWorkflow: () => events.push('stop'),
  })
  await flush()
  const field = composer.state.input.textarea
  assert.equal(composer.find('composer-stop').props.type, 'button')
  assert.equal(composer.findAll('workflow-approve').length, 0)
  assert.equal(composer.find('conversation-history').props.tabindex, '0')
  assert.equal(composer.find('project-conversation').props['data-history'], 'latest')
  assert.equal(composer.find('conversation-entry').props.streaming, true)
  assert.equal(composer.find('conversation-entry').props.turn.operations[0].state, 'running')
  document.dispatchEvent({ type: 'pointerdown', target: {} })
  composer.state.onComposerFocusOut({ relatedTarget: {} })
  await composer.select('video')
  assert.equal(composer.find('project-conversation').props['data-history'], 'latest')
  assert.equal(composer.findAll('composer-stop').filter(node => node.type === 'button').length, 1)
  assert.ok(composer.find('assistant-progress'))
  composer.find('history-trigger').props.onClick()
  await flush()
  assert.equal(composer.find('project-conversation').props['data-history'], 'all')
  composer.state.prompt = 'Another shot'
  composer.find('assistant-toggle').props.onClick()
  await flush()
  assert.equal(composer.find('assistant-toggle').props['aria-expanded'], false)

  const turn = project.conversation[0]
  Object.assign(turn.operations[0], { state: 'done', nodeId: 'video', detail: 'Shot draft ready' })
  turn.operations.push({ id: 'link', label: 'Connect the first frame', state: 'error', detail: 'The source was removed' })
  workflow.state = 'review'
  await flush()
  assert.equal(composer.find('assistant-toggle').props['aria-expanded'], true, 'review reveals a minimized assistant')
  assert.equal(composer.find('conversation-entry').props.streaming, false)
  assert.deepEqual(composer.find('conversation-entry').props.turn.operations.map(entry => entry.state), ['done', 'error'])
  assert.equal(composer.findAll('composer-stop').length, 0)
  assert.equal(composer.find('send-btn').props.disabled, true)
  assert.equal(composer.findAll('workflow-approve').filter(node => node.type === 'button').length, 1)
  assert.equal(composer.findAll('workflow-skip').filter(node => node.type === 'button').length, 1)
  composer.find('conversation-entry').props.onFocusNode('video')
  composer.find('workflow-approve').props.onClick()
  composer.find('workflow-skip').props.onClick()

  workflow.state = 'running'
  await composer.select('hero', 'video')
  composer.find('composer-stop').props.onClick()
  assert.deepEqual(events, ['video', 'approve', 'skip', 'stop'])
  workflow.state = 'blocked'
  turn.error = 'Run stopped'
  await composer.select()
  assert.equal(composer.state.input.textarea, field)
  assert.equal(composer.state.prompt, 'Another shot')
  assert.equal(composer.findAll('composer-stop').length, 0)
  assert.equal(composer.find('conversation-entry').props.turn.error, 'Run stopped')
  assert.equal(composer.find('conversation-entry').props.turn.operations.length, 2)
})

test('finishing a canvas run keeps the reply visible when the Stop control becomes disabled', async t => {
  const fixture = canvasAgentFixture(t)
  const project = reactive({ ...canvasProject(), conversation: [{ id: 'a', prompt: 'Help' }] })
  const workflow = reactive({ id: 'a', state: 'planning', steps: [], totalNodes: 0 })
  const main = fixture.mount({ project, selectedId: null, workflow })
  await flush()
  project.conversation[0].reply = 'Complete'
  workflow.state = 'done'
  await flush()
  main.state.onComposerFocusOut({ relatedTarget: null })
  await flush()
  assert.equal(main.find('conversation-entry').props.turn.reply, 'Complete')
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

  assert.equal(composer.find('chat-input').props['data-composer-state'], 'compact')
})

test('assistant follows a node above, below or alongside it and stays clear of the toolbar and canvas controls', () => {
  const space = { width: 1200, height: 800, toolbar: 72, hud: { right: 190, bottom: 70 }, panel: false }
  const node = { x: 400, left: 300, right: 500, top: 100, bottom: 300 }
  const place = (anchor, pinned = null) => assistantPosition(space, 200, false, pinned, anchor)
  const below = place(node)
  assert.equal(below.x + below.width / 2, node.x)
  assert.ok(below.y > node.bottom)
  const above = place({ ...node, top: 400, bottom: 620 })
  assert.ok(above.y >= space.toolbar && above.y + 200 < 400)
  const beside = place({ ...node, bottom: 640 })
  assert.ok(beside.x > node.right)
  const pinned = { x: 300, y: 200 }
  assert.equal(place(node, pinned).x, pinned.x)
  assert.equal(place({ ...node, top: 500, bottom: 700 }, pinned).y, pinned.y)
  const narrow = { ...space, width: 320, height: 390 }
  const resized = assistantPosition(narrow, 540, false, { x: 1000, y: -200 })
  assert.ok(resized.x >= 0 && resized.x + resized.width <= narrow.width)
  assert.ok(resized.y >= narrow.toolbar && resized.y + resized.available <= narrow.height - narrow.hud.bottom)
})

test('dragging pins the same editor, unpinning follows the new node and the stage observer is released', async t => {
  const parentElement = { clientWidth: 1200, clientHeight: 800 }
  const fixture = canvasAgentFixture(t, { parentElement })
  let disconnected = false
  globalThis.ResizeObserver = class {
    observe (element) { if (element === parentElement) this.stage = true }
    disconnect () { if (this.stage) disconnected = true }
  }
  const space = reactive({ width: 1200, height: 800, toolbar: 72, hud: null, panel: false })
  const anchor = reactive({ x: 420, top: 100, bottom: 200, left: 320, right: 520 })
  const composer = fixture.mount({ project: canvasProject(), selectedId: 'hero', space, anchor })
  await flush()
  const field = composer.state.input.textarea
  const card = () => composer.find('creative-canvas-agent').props
  const handle = composer.find('assistant-handle').props
  const initialX = parseInt(card().style.left)
  const initialY = parseInt(card().style.top)
  const currentTarget = { setPointerCapture (id) { assert.equal(id, 1) } }
  handle.onPointerdown({ button: 0, isPrimary: true, pointerId: 1, clientX: initialX + 15, clientY: initialY + 10, currentTarget })
  handle.onPointermove({ pointerId: 2, clientX: 0, clientY: 0 })
  handle.onPointermove({ pointerId: 1, clientX: initialX + 16, clientY: initialY + 11 })
  assert.equal(composer.state.pinned, null)
  handle.onPointermove({ pointerId: 1, clientX: 315, clientY: 310 })
  handle.onLostpointercapture()
  anchor.x += 200
  await composer.select('video')
  assert.equal(card()['data-pinned'], true)
  assert.equal(card().style.left, '300px')
  assert.equal(card().style.top, '300px')
  composer.find('assistant-pin').props.onClick()
  await flush()
  assert.equal(card()['data-pinned'], false)
  assert.equal(parseInt(card().style.left), initialX + 200)
  const initialAvailable = parseInt(card().style['--agent-available-height'])
  space.height -= 100
  await flush()
  assert.equal(parseInt(card().style['--agent-available-height']), initialAvailable - 100)
  composer.find('assistant-toggle').props.onClick()
  await flush()
  handle.onClick({ detail: 1 })
  assert.equal(composer.state.collapsed, true, 'a click emitted after dragging does not reopen the assistant')
  handle.onClick({ detail: 0 })
  await flush()
  assert.equal(composer.state.collapsed, false, 'keyboard activation opens the compact bar')
  assert.equal(composer.state.input.textarea, field)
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
