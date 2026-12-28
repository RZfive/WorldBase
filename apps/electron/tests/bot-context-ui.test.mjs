import assert from 'node:assert/strict'
import test from 'node:test'
import { botSettings } from '../src/renderer/components/chat/panel/bot-settings.ts'
import { DEFAULT_LOCALE, messages } from '../src/locales/index.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const ChatInput = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ChatInput.vue', import.meta.url))
const Composer = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotComposer.vue', import.meta.url))
const Settings = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotSettingsDialog.vue', import.meta.url))
const goal = { id: 'a', title: 'Demo', status: 'active', openInterventions: [], nextTasks: [] }
const saveSettings = async () => {}

test('Bot settings model page selects provider-model and tunes reasoning strength and temperature', async t => {
  const saved = []
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [],
    listProjects: async () => [],
    getMcpServers: async () => [],
    listSkills: async () => [],
    getComputerUsePermissions: async () => ({ granted: false }),
    getProviders: async () => ({
      activeProviderId: 'p1',
      enabledProviderIds: ['p1'],
      providers: [
        {
          id: 'p1', name: 'Main', models: ['gpt-4o', 'gpt-4o-mini', 'gpt-image-1'], activeModel: 'gpt-4o', temperature: 0.5,
          modelCapabilities: {
            'gpt-4o': { languageModel: true, reasoningEfforts: ['low', 'medium', 'high'], reasoningEffort: 'medium' },
            'gpt-4o-mini': { languageModel: true, reasoningEfforts: ['low', 'high'] },
            'gpt-image-1': { imageGeneration: true }
          }
        },
        { id: 'p2', name: 'Disabled', models: ['gpt-4o'], activeModel: 'gpt-4o' }
      ]
    })
  }
  const { state } = fixture.mount(Settings, {
    value: { ...goal, providerId: 'p1', modelId: 'gpt-4o' },
    save: async patch => saved.push(structuredClone(patch))
  })
  await flush()
  await flush()
  state.navigate('model')
  assert.equal(state.page, 'model')
  assert.deepEqual(state.modelProviders.map(provider => provider.id), ['p1'])
  assert.deepEqual(state.modelProviders[0].models, ['gpt-4o', 'gpt-4o-mini'])
  assert.equal(state.defaultTemperature, 0.5)
  assert.equal(state.effectiveStrength, 'medium')
  assert.deepEqual(state.reasoningLevels, ['low', 'medium', 'high'])
  state.selectProviderModel({ providerId: 'p1', model: 'gpt-4o-mini' })
  assert.equal(state.draft.providerId, 'p1')
  assert.equal(state.draft.modelId, 'gpt-4o-mini')
  assert.ok(state.reasoningLevels.includes(state.draft.reasoningEffort))
  state.setReasoningStrength('high')
  state.setTemperature(0.8)
  assert.equal(state.draft.reasoningEffort, 'high')
  assert.equal(state.draft.temperature, 0.8)
  await state.commit()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].providerId, 'p1')
  assert.equal(saved[0].modelId, 'gpt-4o-mini')
  assert.equal(saved[0].reasoningEffort, 'high')
  assert.equal(saved[0].temperature, 0.8)

  state.setReasoningStrength('bogus')
  state.setTemperature(9)
  await state.commit()
  assert.equal(saved[1].reasoningEffort, 'high')
  assert.equal(saved[1].temperature, 2)
  state.setTemperature(null)
  await state.commit()
  assert.equal(saved[2].temperature, null)
})

test('Bot settings follow live catalog order and deletions even during the initial read', async t => {
  const fixture = rendererFixture(t)
  const pending = Promise.withResolvers()
  const saved = []
  let changed
  fixture.window.electronAPI = {
    getProviders: () => pending.promise,
    onProvidersChanged: listener => { changed = listener; return () => { changed = undefined } }
  }
  const a = { id: 'a', name: 'A', models: ['first', 'active'], activeModel: 'active' }
  const b = { id: 'b', name: 'B', models: ['backup'], activeModel: 'backup' }
  const { state, app } = fixture.mount(Settings, {
    value: { ...goal, providerId: 'a', modelId: 'active' }, providers: [a, b],
    save: async patch => saved.push(patch)
  })
  state.setTemperature(0.7)
  changed({ providers: [b, a], enabledProviderIds: ['a', 'b'], activeProviderId: 'a' })
  pending.resolve({ providers: [a], enabledProviderIds: ['a'], activeProviderId: 'a' })
  await flush()
  assert.deepEqual(state.modelProviders.map(provider => provider.id), ['b', 'a'])
  assert.deepEqual(state.modelProviders[1].models, ['first', 'active'])
  assert.equal(state.selectedModelId, 'active')
  changed({ providers: [b, { ...a, models: ['first'] }], enabledProviderIds: ['a', 'b'], activeProviderId: 'a' })
  assert.equal(state.selectedModelId, 'first')
  changed({ providers: [b], enabledProviderIds: ['b'], activeProviderId: 'b' })
  assert.equal(state.selectedProviderId, 'b')
  assert.equal(state.selectedModelId, 'backup')
  changed({ providers: [], enabledProviderIds: [], activeProviderId: '' })
  assert.deepEqual(state.modelProviders, [])
  assert.equal(state.selectedModelId, '')
  await state.commit()
  assert.equal(saved[0].providerId, null)
  assert.equal(saved[0].modelId, null)
  assert.equal(saved[0].temperature, 0.7)
  app.unmount()
  assert.equal(changed, undefined)
})

function mountComposer (fixture, sends) {
  const { state } = fixture.mount(Composer, { onSend: (...args) => sends.push(structuredClone(args)) })
  const input = fixture.mount(ChatInput, {
    embedded: true, attachments: true, attachmentPolicy: 'bot', modelValue: '', onSend: state.send
  })
  state.editor = input.state
  return { state, input, draft: input.state.attachmentsView }
}

test('Bot composer emits image attachments, supports image-only sends and clears chips after sending', t => {
  const sends = []
  const fixture = rendererFixture(t)
  const { state, input, draft } = mountComposer(fixture, sends)
  draft.pendingImages = [{ base64: PNG, mimeType: 'image/png' }]
  draft.pendingImages.push({ base64: 'delete me', mimeType: 'image/png' })
  input.state.removeAttachmentImage(1)
  assert.equal(draft.pendingImages.length, 1)
  state.inputText = '   '
  state.send()
  assert.deepEqual(sends, [['', [PNG]]])
  assert.equal(draft.pendingImages.length, 0)
  draft.pendingImages = [{ base64: PNG, mimeType: 'image/png' }]
  state.inputText = '  see this '
  state.send()
  assert.deepEqual(sends[1], ['see this', [PNG]])
  state.inputText = ''
  state.send()
  assert.equal(sends.length, 2)
})

test('Bot panel sends and renders image turns, and forwards tuning and images when creating', async t => {
  const fixture = rendererFixture(t)
  const sends = []
  const creates = []
  const snapshot = {
    conversations: [
      { id: 'u1', goalId: 'a', role: 'user', content: '', images: [PNG], createdAt: '2026-12-18T10:00:00.000Z' },
      { id: 't1', goalId: 'a', role: 'assistant', content: 'Looks good', createdAt: '2026-12-18T10:01:00.000Z' }
    ]
  }
  const existing = fixture.mount(Panel, {
    goal, saveSettings, snapshot,
    onSendMessage: (...args) => sends.push(structuredClone(args))
  })
  const messages = existing.state.adjustMessages
  const user = messages.find(message => message.role === 'user')
  assert.equal(Array.isArray(user.content), true)
  assert.deepEqual(user.content.filter(part => part.type === 'image_url'), [{ type: 'image_url', image_url: { url: PNG } }])
  const blocks = user.blocks.filter(block => block.kind === 'content')
  assert.ok(blocks.some(block => Array.isArray(block.content) && block.content.some(part => part.type === 'image_url')))
  existing.state.sendDialogMessage('', [PNG])
  existing.state.sendDialogMessage('  compare these ', [PNG, PNG])
  existing.state.sendDialogMessage('   ')
  assert.deepEqual(sends, [['a', '', [PNG]], ['a', 'compare these', [PNG, PNG]]])

  existing.props.streamingAdjust = { userContent: '', images: [PNG], message: { role: 'assistant', content: '' } }
  await flush()
  const streamingUser = existing.state.adjustMessages.at(-2)
  assert.equal(Array.isArray(streamingUser.content), true)
  assert.deepEqual(streamingUser.content.filter(part => part.type === 'image_url'), [{ type: 'image_url', image_url: { url: PNG } }])
  existing.props.streamingAdjust = null
  await flush()

  const created = fixture.mount(Panel, {
    goal: null, snapshot: null, autoOpenCreate: true, saveSettings,
    providers: [{ id: 'p1', name: 'Main', models: ['gpt-4o'], activeModel: 'gpt-4o' }],
    activeProviderId: 'p1', selectedModel: 'gpt-4o',
    onCreate: (...args) => creates.push(structuredClone(args))
  })
  const patch = { ...botSettings(), providerId: 'p1', modelId: 'gpt-4o', reasoningEffort: 'high', temperature: 0.7 }
  await created.state.saveBotSettings(patch)
  created.state.sendDialogMessage('', [PNG])
  assert.equal(creates.length, 1)
  assert.equal(creates[0][0], '')
  assert.equal(creates[0][1].providerId, 'p1')
  assert.equal(creates[0][1].modelId, 'gpt-4o')
  assert.equal(creates[0][1].reasoningEffort, 'high')
  assert.equal(creates[0][1].temperature, 0.7)
  assert.deepEqual(creates[0][1].images, [PNG])
  created.state.sendDialogMessage('text only')
  assert.equal(creates[1][0], 'text only')
  assert.equal(Object.hasOwn(creates[1][1], 'images'), false)
})

test('Bot settings model page resolves a stale saved provider/model to the active selection and saves what is shown', async t => {
  const saved = []
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [],
    listProjects: async () => [],
    getMcpServers: async () => [],
    listSkills: async () => [],
    getProviders: async () => ({
      activeProviderId: 'p1',
      enabledProviderIds: ['p1'],
      providers: [{
        id: 'p1', name: 'Main', models: ['gpt-4o-mini', 'gpt-4o'], activeModel: 'gpt-4o', temperature: 0.4,
        modelCapabilities: {
          'gpt-4o': { languageModel: true, reasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'low' },
          'gpt-4o-mini': { languageModel: true }
        }
      }]
    })
  }
  const { state } = fixture.mount(Settings, {
    value: { ...goal, providerId: 'removed', modelId: 'removed-model', reasoningEffort: 'xhigh' },
    activeProviderId: 'p1',
    selectedModel: 'gpt-4o',
    save: async patch => saved.push(structuredClone(patch))
  })
  await flush()
  await flush()
  state.navigate('model')
  assert.equal(state.modelProviders[0].activeModel, 'gpt-4o')
  assert.equal(state.selectedProviderId, 'p1')
  assert.equal(state.selectedModelId, 'gpt-4o')
  assert.equal(state.defaultTemperature, 0.4)
  assert.equal(state.effectiveStrength, 'low')
  assert.deepEqual(state.reasoningLevels, ['low', 'medium'])
  await state.commit()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].providerId, 'p1')
  assert.equal(saved[0].modelId, 'gpt-4o')
  assert.equal(saved[0].reasoningEffort, 'low')
  assert.equal(saved[0].temperature, null)
})

test('Bot settings model page keeps an unset provider/model following the active selection', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [],
    listProjects: async () => [],
    getMcpServers: async () => [],
    listSkills: async () => [],
    getProviders: async () => ({
      activeProviderId: 'p1',
      enabledProviderIds: ['p1'],
      providers: [{
        id: 'p1', name: 'Main', models: ['gpt-4o-mini', 'gpt-4o'], activeModel: 'gpt-4o', temperature: 0.6,
        modelCapabilities: { 'gpt-4o': { languageModel: true, reasoningEfforts: ['low', 'high'] } }
      }]
    })
  }
  const saved = []
  const { state } = fixture.mount(Settings, {
    value: { ...goal, providerId: null, modelId: null },
    activeProviderId: 'p1',
    selectedModel: 'gpt-4o',
    save: async patch => saved.push(structuredClone(patch))
  })
  await flush()
  await flush()
  state.navigate('model')
  assert.equal(state.selectedProviderId, 'p1')
  assert.equal(state.selectedModelId, 'gpt-4o')
  assert.equal(state.defaultTemperature, 0.6)
  // Unset model keeps following the provider's active model instead of pinning.
  await state.commit()
  assert.equal(saved[0].providerId, null)
  assert.equal(saved[0].modelId, null)
  assert.equal(saved[0].reasoningEffort, null)
  assert.equal(saved[0].temperature, null)
})

test('Bot settings model page still opens and saves safely without language providers', async t => {
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [],
    listProjects: async () => [],
    getMcpServers: async () => [],
    listSkills: async () => [],
    getProviders: async () => ({
      activeProviderId: '',
      enabledProviderIds: [],
      providers: [{ id: 'media', name: 'Media', models: ['gpt-image-1'], modelCapabilities: { 'gpt-image-1': { imageGeneration: true } } }]
    })
  }
  const saved = []
  const { state } = fixture.mount(Settings, {
    value: { ...goal, providerId: null, modelId: null },
    save: async patch => saved.push(structuredClone(patch))
  })
  await flush()
  await flush()
  state.navigate('model')
  assert.deepEqual(state.modelProviders, [])
  assert.equal(state.selectedProviderId, '')
  assert.equal(state.selectedModelId, '')
  assert.equal(state.defaultTemperature, 0.3)
  const levels = state.reasoningLevels
  assert.ok(levels.length > 0)
  assert.ok(levels.includes(state.effectiveStrength))
  await state.commit()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].providerId, null)
  assert.equal(saved[0].modelId, null)
})

test('Bot settings cancel/close stays local and saving locks the model controls against edits', async t => {
  const saving = Promise.withResolvers()
  const fixture = rendererFixture(t)
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [],
    listProjects: async () => [],
    getMcpServers: async () => [],
    listSkills: async () => [],
    getProviders: async () => ({
      activeProviderId: 'p1',
      enabledProviderIds: ['p1'],
      providers: [{
        id: 'p1', name: 'Main', models: ['gpt-4o', 'gpt-4o-mini'], activeModel: 'gpt-4o', temperature: 0.5,
        modelCapabilities: {
          'gpt-4o': { languageModel: true, reasoningEfforts: ['low', 'medium', 'high'], reasoningEffort: 'medium' },
          'gpt-4o-mini': { languageModel: true, reasoningEfforts: ['low', 'high'] }
        }
      }]
    })
  }
  const initial = { ...goal, providerId: 'p1', modelId: 'gpt-4o' }
  const saved = []
  let closed = 0
  const { state } = fixture.mount(Settings, {
    value: initial,
    activeProviderId: 'p1',
    selectedModel: 'gpt-4o',
    save: async patch => {
      saved.push(structuredClone(patch))
      await saving.promise
    },
    onClose: () => { closed++ }
  })
  await flush()
  await flush()
  state.navigate('model')
  state.selectProviderModel({ providerId: 'p1', model: 'gpt-4o-mini' })
  state.setReasoningStrength('high')
  state.setTemperature(0.7)
  state.emit('close')
  assert.equal(closed, 1)
  assert.equal(saved.length, 0)
  assert.deepEqual(initial, { ...goal, providerId: 'p1', modelId: 'gpt-4o' })

  const pending = state.commit()
  assert.equal(state.saving, true)
  await state.commit()
  assert.equal(saved.length, 1)
  state.selectProviderModel({ providerId: 'p1', model: 'gpt-4o' })
  state.setReasoningStrength('low')
  state.setTemperature(0.2)
  assert.equal(state.draft.providerId, 'p1')
  assert.equal(state.draft.modelId, 'gpt-4o-mini')
  assert.equal(state.draft.reasoningEffort, 'high')
  assert.equal(state.draft.temperature, 0.7)
  saving.resolve()
  await pending
  assert.equal(state.saving, false)
  assert.equal(closed, 2)
  assert.equal(saved[0].modelId, 'gpt-4o-mini')
  assert.equal(saved[0].reasoningEffort, 'high')
  assert.equal(saved[0].temperature, 0.7)
})

test('Bot composer reads supported images from files, rejects oversized/unsupported images and keeps other files', async t => {
  const PreviousFileReader = globalThis.FileReader
  globalThis.FileReader = class {
    readAsDataURL (file) {
      queueMicrotask(() => {
        this.result = file.dataUrl ?? `data:${file.type};base64,${Buffer.from(file.name).toString('base64')}`
        this.onload?.()
      })
    }
  }
  t.after(() => {
    if (PreviousFileReader === undefined) delete globalThis.FileReader
    else globalThis.FileReader = PreviousFileReader
  })
  const fixture = rendererFixture(t)
  const sends = []
  const { state, input, draft } = mountComposer(fixture, sends)
  const reads = []
  fixture.window.electronAPI = {
    getPathForFile: file => '/docs/' + file.name,
    readUploadedAttachmentFile: async filePath => {
      reads.push(filePath)
      return { filePath, fileName: 'notes.txt', fileType: 'text', size: 5, content: 'hello attachment' }
    }
  }
  const file = (name, type, size, extra = {}) => ({
    name, type, size, text: async () => 'hello attachment', ...extra
  })
  await input.state.addAttachments([
    file('shot.png', 'image/png', 2048, { dataUrl: PNG }),
    file('huge.jpg', 'image/jpeg', 20 * 1024 * 1024 + 1)
  ])
  assert.equal(draft.pendingImages.length, 1)
  assert.deepEqual(draft.pendingImages[0], { base64: PNG, mimeType: 'image/png' })
  assert.ok(draft.uploadFeedback.includes(messages[DEFAULT_LOCALE].chatUi.botDesk.imageTooLarge))
  assert.equal(draft.isUploadingFiles, false)

  await input.state.addAttachments([file('logo.svg', 'image/svg+xml', 10, { dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' })])
  assert.equal(draft.pendingImages.length, 1)
  assert.ok(draft.uploadFeedback.includes(messages[DEFAULT_LOCALE].chatUi.botDesk.unsupportedImage))

  await input.state.addAttachments([file('notes.txt', 'text/plain', 5)])
  assert.deepEqual(reads, ['/docs/notes.txt'])
  assert.equal(draft.pendingFiles.length, 1)
  assert.equal(draft.pendingFiles[0].name, 'notes.txt')
  assert.equal(draft.pendingFiles[0].promptContent, 'hello attachment')
  assert.equal(draft.uploadFeedback, '')

  let prevented = 0
  input.state.handlePaste({
    clipboardData: { files: [file('paste.png', 'image/png', 6, { dataUrl: PNG })] },
    preventDefault: () => { prevented++ }
  })
  await flush()
  assert.equal(prevented, 1)
  assert.equal(draft.pendingImages.length, 2)
  input.state.handlePaste({ clipboardData: { files: [], getData: () => '' }, preventDefault: () => { prevented++ } })
  assert.equal(prevented, 1)

  state.inputText = '  check these '
  state.send()
  assert.equal(sends.length, 1)
  assert.equal(sends[0][1].length, 2)
  assert.deepEqual(sends[0][1], [PNG, PNG])
  assert.ok(sends[0][0].startsWith('check these'))
  assert.ok(sends[0][0].includes('notes.txt'))
  assert.equal(state.inputText, '')
  assert.equal(draft.pendingImages.length, 0)
  assert.equal(draft.pendingFiles.length, 0)
  await input.state.addAttachments(Array(5).fill(file('pic.png', 'image/png', 2048, { dataUrl: PNG })))
  assert.equal(draft.pendingImages.length, 4)
  assert.match(draft.uploadFeedback, /4/)
  input.state.clearAttachments()
  assert.equal(draft.uploadFeedback, '')
})

test('Bot panel renders text-with-image turns and create-mode image messages', async t => {
  const fixture = rendererFixture(t)
  const snapshot = {
    conversations: [
      { id: 'u1', goalId: 'a', role: 'user', content: 'compare', images: [PNG], createdAt: '2026-12-18T10:00:00.000Z' },
      { id: 't1', goalId: 'a', role: 'assistant', content: 'Looks good', createdAt: '2026-12-18T10:01:00.000Z' }
    ]
  }
  const existing = fixture.mount(Panel, { goal, saveSettings, snapshot })
  const user = existing.state.adjustMessages.find(message => message.role === 'user')
  assert.equal(Array.isArray(user.content), true)
  assert.deepEqual(user.content, [{ type: 'text', text: 'compare' }, { type: 'image_url', image_url: { url: PNG } }])
  assert.deepEqual(user.blocks.map(block => block.content), ['compare', [{ type: 'image_url', image_url: { url: PNG } }]])

  const messages = fixture.mount(Panel, {
    goal: null, snapshot: null, autoOpenCreate: true, saveSettings,
    providers: [{ id: 'p1', name: 'Main', models: ['gpt-4o'], activeModel: 'gpt-4o' }],
    streamingCreate: { userContent: '', images: [PNG], message: { role: 'assistant', speakerName: 'Bot', content: '', blocks: [] } }
  })
  await flush()
  const createMessages = messages.state.createMessages
  assert.equal(createMessages.length, 2)
  assert.deepEqual(createMessages[0].content, [{ type: 'image_url', image_url: { url: PNG } }])
  assert.deepEqual(createMessages[0].blocks.map(block => block.content), [[{ type: 'image_url', image_url: { url: PNG } }]])

  const sends = []
  const busy = fixture.mount(Panel, {
    goal, saveSettings, snapshot: null,
    streamingAdjust: { userContent: '', images: [PNG], message: { role: 'assistant', content: '' } },
    onSendMessage: (...args) => sends.push(args)
  })
  busy.state.sendDialogMessage('', [PNG])
  busy.state.sendDialogMessage('later')
  assert.equal(sends.length, 0)
})

test('temporary attachments belong to one composer, including reads completing after it closes', async t => {
  const fixture = rendererFixture(t)
  const discarded = []
  const pending = Promise.withResolvers()
  const upload = name => ({
    temporaryId: name, filePath: '/temp/' + name, fileName: name, fileType: 'txt',
    size: 1, content: '', mode: 'reference'
  })
  fixture.window.electronAPI = {
    getPathForFile: file => file.name,
    readUploadedAttachmentFile: async name => name === 'slow' ? pending.promise : upload(name),
    discardStagedChatAttachment: async id => { discarded.push(id) }
  }
  const open = policy => fixture.mount(ChatInput, { embedded: true, attachmentPolicy: policy, modelValue: '' })
  const file = name => new File(['a'], name, { type: 'text/plain' })
  const bot = open('bot')
  await bot.state.addAttachments([file('sent')])
  bot.state.clearAttachments()
  assert.deepEqual(discarded, [], 'a sent reference remains available to the Bot')
  await bot.state.addAttachments([file('removed'), file('closed')])
  bot.state.removeAttachmentFile(bot.state.getAttachments().files[0].id)
  const reading = bot.state.addAttachments([file('slow')])
  assert.equal(bot.state.canSubmit, false)
  bot.app.unmount()
  const next = open('bot')
  pending.resolve(upload('slow'))
  await reading
  assert.deepEqual(next.state.getAttachments().files, [])
  const quick = open('quick')
  await quick.state.addAttachments([file('no-content')])
  assert.equal(quick.state.canSubmit, false)
  assert.ok(quick.state.attachmentsView.uploadFeedback)
  assert.deepEqual(discarded, ['removed', 'closed', 'slow', 'no-content'])
})

const composerProviders = [{
  id: 'local', name: 'Local', activeModel: 'default', models: ['default', 'small'], temperature: 0.4,
  modelCapabilities: {
    default: { reasoningEfforts: ['low', 'medium', 'high'], reasoningEffort: 'medium' },
    small: { reasoningEfforts: ['low', 'high', 'persistent'], allowedReasoningEfforts: ['low', 'high'] }
  }
}]

test('Bot composer changes a creation draft and invalidates its preview once per edit', async t => {
  let revisions = 0
  const creates = []
  const { state } = rendererFixture(t).mount(Panel, {
    goal: null, snapshot: null, providers: composerProviders, pendingCreationConfirm: { requests: [] },
    onReviseCreation: () => revisions++, onCreate: (text, options) => creates.push(options),
    saveSettings: () => assert.fail('creation must not save an existing Bot')
  })
  assert.equal(state.composerModelPicker.reasoningStrength, 'medium')
  assert.equal(state.composerModelPicker.providerDefaultTemperature, 0.4)
  await state.changeModel('local', 'small')
  assert.equal(revisions, 1)
  assert.deepEqual(state.composerModelPicker.reasoningEffortOptions, ['low', 'high'])
  assert.equal(state.composerModelPicker.reasoningStrength, 'high')
  await state.setComposerStrength('persistent')
  await state.setComposerStrength('medium')
  await state.changeModel('local', 'small')
  assert.equal(revisions, 1)
  await state.setComposerStrength('low')
  await state.updateComposerSettings({ temperature: 0 })
  await state.updateComposerSettings({ authMode: 'review' })
  assert.equal(revisions, 4)
  state.sendDialogMessage('work')
  assert.deepEqual(creates[0], {
    ...botSettings(), modelId: 'small', providerId: 'local', reasoningEffort: 'low', temperature: 0, authMode: 'review'
  })
})

test('saving Bot controls only patches explicit edits and confirms before interrupting a run', async t => {
  const fixture = rendererFixture(t)
  const saves = []
  let confirmations = 0
  fixture.window.confirm = () => { confirmations++; return false }
  const { state, props } = fixture.mount(Panel, {
    goal: { ...goal, lastRunStatus: 'running', temperature: 0.8, authMode: 'strict' }, snapshot: null,
    providers: composerProviders, saveSettings: async (item, patch) => saves.push([item.id, patch])
  })
  await state.changeModel('local', 'default')
  await state.updateComposerSettings({ temperature: 0.8 })
  assert.equal(confirmations, 0)
  await state.updateComposerSettings({ authMode: 'auto' })
  assert.equal(confirmations, 1)
  assert.deepEqual(saves, [])
  fixture.window.confirm = () => true
  await state.updateComposerSettings({ authMode: 'review' })
  await state.updateComposerSettings({ temperature: null })
  assert.deepEqual(saves, [['a', { authMode: 'review' }], ['a', { temperature: null }]])
  props.streamingAdjust = { userContent: 'draft' }
  await state.setComposerStrength('high')
  assert.equal(saves.length, 2)
})

test('a slow Bot save cannot leak approval or tuning into the next Bot', async t => {
  let finish
  const result = new Promise(resolve => { finish = resolve })
  const saves = []
  const { state, props } = rendererFixture(t).mount(Panel, {
    goal, snapshot: null, providers: composerProviders,
    saveSettings: async (item, patch) => { saves.push([item.id, patch]); await result }
  })
  const first = state.updateComposerSettings({ authMode: 'auto' })
  const second = state.setComposerStrength('low')
  await flush()
  assert.equal(saves.length, 1)
  assert.equal(state.composerModelPicker.reasoningStrength, 'low')
  props.goal = { ...goal, id: 'b', authMode: 'strict' }
  await flush()
  assert.equal(state.settingsValue.authMode, 'strict')
  assert.equal(state.composerModelPicker.reasoningStrength, 'medium')
  finish()
  await Promise.all([first, second])
  assert.deepEqual(saves, [['a', { authMode: 'auto' }], ['a', { reasoningEffort: 'low' }]])
  assert.equal(state.pendingEdits, null)
  assert.equal(state.settingsValue.authMode, 'strict')
})
