import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { h, nextTick, reactive } from 'vue'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { provideCanvasAssistant } from '../../../packages/creative-canvas/src/ui/use-canvas-assistant.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const ui = new URL('../../../packages/creative-canvas/src/ui/', import.meta.url)
const Composer = await loadSetupComponent(new URL('StoryboardComposer.vue', ui))
const Board = await loadSetupComponent(new URL('CreativeCanvasStoryboard.vue', ui))
const Cut = await loadSetupComponent(new URL('CutAiPanel.vue', ui))
const draft = { title: 'Arrival', prompt: 'Train at the station', duration: 6, motion: 'Slow pan' }
const shots = JSON.stringify({ shots: [draft] })

function mountTask (t, component, attrs) {
  const fixture = rendererFixture(t)
  const previous = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame = fixture.window.cancelAnimationFrame
  t.after(() => {
    if (previous) globalThis.cancelAnimationFrame = previous
    else delete globalThis.cancelAnimationFrame
  })
  const turns = []
  const props = reactive({ modelValue: '', ...attrs })
  let assistant
  let state
  const { app } = fixture.mount({
    setup () {
      assistant = provideCanvasAssistant((...turn) => turns.push(turn))
      return () => h(component, {
        ...props,
        ref: vm => { if (vm) state = vm.$.setupState },
        'onUpdate:modelValue': text => { props.modelValue = text },
      })
    },
  }, {}, [app => app.provide(canvasHostKey, { ui: {}, services: {} })])
  return { app, assistant, props, state, turns }
}

test('the shared input previews AI shots before adding and still supports one shot per line', async t => {
  const added = []
  const requests = []
  const { app, assistant, state, turns } = mountTask(t, Composer, {
    notes: [], busy: false,
    askAI: async (_, prompt) => { requests.push(prompt); return shots },
    onAdd: items => added.push(...items),
  })
  const task = assistant.task.value
  assert.equal(task.canSend(), false)
  task.prompt.value = 'A train arrives'
  await nextTick()
  await task.submit()
  assert.equal(task.controlsOnly?.() ?? false, false)
  assert.equal(task.prompt.value, '')
  assert.equal(task.canSend(), false)
  assert.deepEqual(added, [])
  assert.equal(turns[0][0], requests[0])
  assert.match(turns[0][1], /Arrival/)
  state.apply()
  assert.deepEqual(added, [draft])
  state.edit()
  state.manual = true
  task.prompt.value = 'Dawn\n\nMoonrise'
  await nextTick()
  await task.submit()
  assert.deepEqual(added, [draft, 'Dawn', 'Moonrise'])
  assert.deepEqual(requests, ['A train arrives'])
  app.unmount()
  assert.equal(assistant.task.value, null)
})

test('storyboard feedback revises the latest valid shots, supports retry, and keeps the source brief editable', async t => {
  const requests = []
  const revised = { ...draft, motion: 'Track the train' }
  const { assistant, props, state, turns } = mountTask(t, Composer, {
    notes: [], busy: false, modelValue: 'A train arrives',
    askAI: async (_, input) => {
      requests.push(input)
      return [shots, '{}', JSON.stringify({ shots: [revised] }), shots][requests.length - 1]
    },
  })
  const task = assistant.task.value
  const title = task.title()
  assert.equal(task.mode, 'board')
  await task.submit()
  assert.equal(task.title(), title)
  task.prompt.value = 'Follow the train'
  assert.equal(task.canSend(), true)
  await task.submit()
  assert.deepEqual(JSON.parse(requests[1]), { brief: 'A train arrives', requestedChanges: 'Follow the train', previousDraft: [draft] })
  assert.deepEqual(state.preview, [draft])
  assert.equal(task.prompt.value, 'Follow the train')
  assert.ok(state.error)
  assert.equal(turns[1][0], 'Follow the train')
  assert.equal(turns[1][3], state.error)
  await state.retry()
  assert.equal(requests[2], requests[1])
  assert.deepEqual(state.preview, [revised])
  assert.equal(task.prompt.value, '')
  assert.equal(task.title(), title)
  assert.equal(assistant.task.value, task)
  assert.equal(props.modelValue, 'A train arrives')
  task.prompt.value = 'Make it slower'
  await state.retry()
  assert.equal(requests.length, 3)
  state.edit()
  assert.equal(task.prompt.value, 'A train arrives')
  state.edit()
  assert.equal(task.prompt.value, 'Make it slower')
  await task.submit()
  assert.deepEqual(JSON.parse(requests[3]).previousDraft, [revised])
  state.edit()
  assert.equal(task.prompt.value, 'A train arrives')
  assert.deepEqual(state.preview, [draft])
  assert.equal(turns[3][0], 'Make it slower')
})

test('a sample remains editable after AI revisions, and retry of an edited brief uses the new brief', async t => {
  const requests = []
  const { assistant, state } = mountTask(t, Composer, {
    notes: [], busy: false,
    askAI: async (_, input) => {
      requests.push(input)
      return requests.length === 2 ? '{}' : shots
    },
  })
  const task = assistant.task.value
  const starter = state.samples[0]
  state.showSample(starter)
  await nextTick()
  task.prompt.value = 'Open with a close-up'
  await task.submit()
  assert.equal(JSON.parse(requests[0]).brief, starter.summary)
  state.edit()
  assert.equal(task.prompt.value, starter.summary)
  task.prompt.value = 'Set the story in a station'
  await nextTick()
  await task.submit()
  assert.ok(state.error)
  assert.deepEqual(state.preview, [draft])
  assert.equal(state.canRetry, true)
  await state.retry()
  assert.deepEqual(requests.slice(1), ['Set the story in a station', 'Set the story in a station'])
  assert.equal(task.prompt.value, '')
})

test('applying the previous storyboard while a revision is pending discards its late response', async t => {
  const response = Promise.withResolvers()
  const added = []
  const { assistant, state, turns } = mountTask(t, Composer, {
    notes: [], busy: false, modelValue: 'First light',
    askAI: (_, input) => input === 'First light' ? Promise.resolve(shots) : response.promise,
    onAdd: items => added.push(...items),
  })
  const task = assistant.task.value
  await task.submit()
  task.prompt.value = 'Change the subject'
  const pending = task.submit()
  assert.equal(task.pending(), true)
  state.apply()
  response.resolve(JSON.stringify({ shots: [{ ...draft, title: 'Too late' }] }))
  await pending
  assert.deepEqual(added, [draft])
  assert.equal(turns.length, 2)
  assert.equal(task.pending(), false)
  assert.deepEqual(state.preview, [draft])
})

test('closing a storyboard task drops late replies and does not clear the brief', async t => {
  const response = Promise.withResolvers()
  const { assistant, state, turns } = mountTask(t, Composer, {
    notes: [], busy: false, modelValue: 'First light', askAI: () => response.promise,
  })
  const task = assistant.task.value
  const pending = task.submit()
  assert.equal(task.pending(), true)
  task.close()
  response.resolve(shots)
  await pending
  assert.equal(task.prompt.value, 'First light')
  assert.deepEqual(state.preview, [])
  assert.deepEqual(turns, [])
})

test('switching shots invalidates refinements, and generation review uses the assistant without a second input', async t => {
  const response = Promise.withResolvers()
  const { assistant, props, state, turns } = mountTask(t, Board, {
    items: ['one', 'two'].map(id => ({ node: { kind: 'video', id, prompt: id }, references: [], videoReferences: [] })),
    connectedImages: [], canUndo: false, canRedo: false, busy: false, settingsOpen: false, steps: [], suspended: false,
    nodes: [], sequence: { id: 'board' }, shotId: 'one', imageModels: [], askAI: () => response.promise,
  })
  const pending = state.refine()
  await nextTick()
  assert.equal(assistant.task.value.controlsOnly(), false)
  assert.equal(assistant.task.value.pending(), true)
  props.shotId = 'two'
  await nextTick()
  response.resolve(shots)
  await pending
  assert.equal(assistant.task.value, null)
  assert.equal(state.suggestion, undefined)
  assert.deepEqual(turns, [])
  let input
  props.askAI = async (_, value) => { input = JSON.parse(value); return shots }
  await nextTick()
  await state.refine()
  assert.equal(assistant.task.value.canSend(), false)
  assistant.task.value.prompt.value = 'Slower'
  assert.equal(assistant.task.value.canSend(), true)
  await assistant.task.value.submit()
  assert.equal(input.current, 'two')
  assert.equal(input.requestedChanges, 'Slower')
  assert.deepEqual(input.previousDraft, draft)
  assert.equal(turns[1][0], 'Slower')
  state.reviewFrames('two')
  await nextTick()
  assert.equal(assistant.task.value.controlsOnly(), true)
  assert.deepEqual(state.drawIds, ['two'])
  assistant.task.value.close()
  await nextTick()
  assert.equal(assistant.task.value, null)
})

test('a timeline edit cancels stale proposals while the shared assistant stays open', async t => {
  const applied = []
  const { assistant, props, state, turns } = mountTask(t, Cut, {
    nodes: [{ id: 'still', kind: 'image', title: 'Arrival', src: 'studio-img://i/still/full' }],
    durations: new Map(), items: [], aspect: '16:9', busy: false, mainPlaying: false,
    askAI: async () => JSON.stringify({ clips: [{ id: 'm1', track: 0, offset: 0, start: 0, end: 2 }] }),
    onApply: clips => applied.push(...clips),
  })
  const task = assistant.task.value
  task.prompt.value = 'Use the station'
  await nextTick()
  await task.submit()
  assert.equal(task.controlsOnly?.() ?? false, false)
  assert.equal(task.prompt.value, '')
  assert.deepEqual(applied, [])
  assert.equal(turns[0][0], 'Use the station')
  assert.doesNotMatch(turns[0][1], /studio-img/)
  props.nodes[0].src = 'studio-img://i/replacement/full'
  await nextTick()
  assert.equal(state.preview, undefined)
  state.apply()
  assert.deepEqual(applied, [])
  assert.equal(task.prompt.value, 'Use the station')
  await task.submit()
  state.apply()
  assert.equal(applied.length, 1)
  assert.equal(applied[0].node.src, props.nodes[0].src)
})

test('cut follow-ups use the aliased preview rather than the saved timeline and never leak local media', async t => {
  const applied = []
  const requests = []
  const source = { id: 'secret-id', kind: 'image', title: 'Station /Users/secret-title', src: 'studio-img://i/secret-source/full' }
  const clip = { id: 'm1', track: 0, offset: 0, start: 0, end: 4, scale: .7, x: .1 }
  const { assistant, props, state, turns } = mountTask(t, Cut, {
    nodes: [source], items: [{ node: source, edge: { id: 'original', cut: { end: 8 } } }],
    modelValue: 'Show the train /Users/secret-path', durations: new Map(), aspect: '16:9', busy: false, mainPlaying: false,
    askAI: async (_, input) => {
      assert.doesNotMatch(input, /secret|studio-img|file:|https?:|Users/)
      requests.push(JSON.parse(input))
      return requests.length === 2 ? '{}' : JSON.stringify({ clips: [{ ...clip, end: requests.length === 1 ? 4 : 2 }] })
    },
    onApply: clips => applied.push(...clips),
  })
  const task = assistant.task.value
  const title = task.title()
  assert.equal(task.mode, 'cut')
  await task.submit()
  assert.equal(task.title(), title)
  assert.equal(requests[0].current[0].end, 8)
  task.prompt.value = 'Shorten it https://secret-site/clip'
  assert.equal(task.canSend(), true)
  await task.submit()
  assert.equal(requests[1].request, 'Shorten it …')
  assert.equal(requests[1].originalRequest, 'Show the train …')
  assert.equal(requests[1].current[0].id, 'm1')
  assert.equal(requests[1].current[0].end, 4)
  assert.equal(requests[1].current[0].scale, .7)
  assert.equal(requests[1].current[0].x, .1)
  assert.equal(state.preview.total, 4)
  assert.ok(state.error)
  assert.equal(turns[1][3], state.error)
  assert.equal(task.prompt.value, 'Shorten it https://secret-site/clip')
  await state.retry()
  assert.deepEqual(requests[1], requests[2])
  assert.equal(state.preview.total, 2)
  assert.equal(task.prompt.value, '')
  assert.equal(task.title(), title)
  task.prompt.value = 'Hold the final frame'
  await state.retry()
  assert.equal(requests.length, 3)
  state.edit()
  assert.equal(task.prompt.value, props.modelValue)
  state.edit()
  assert.equal(task.prompt.value, 'Hold the final frame')
  assert.equal(props.items[0].edge.cut.end, 8)
  assert.deepEqual(applied, [])
  state.apply()
  assert.equal(applied[0].cut.end, 2)
})

for (const changeSource of [false, true]) {
  test(`a late cut revision cannot replace ${changeSource ? 'a changed timeline' : 'an applied preview'}`, async t => {
    const applied = []
    const response = Promise.withResolvers()
    const proposal = end => JSON.stringify({ clips: [{ id: 'm1', track: 0, offset: 0, start: 0, end }] })
    const { assistant, props, state, turns } = mountTask(t, Cut, {
      nodes: [{ id: 'still', kind: 'image', title: 'Sunrise', src: 'studio-img://i/original/full' }],
      modelValue: 'Hold the shot', durations: new Map(), items: [], aspect: '16:9', busy: false, mainPlaying: false,
      askAI: (_, input) => JSON.parse(input).originalRequest ? response.promise : Promise.resolve(proposal(4)),
      onApply: clips => applied.push(...clips),
    })
    const task = assistant.task.value
    await task.submit()
    task.prompt.value = 'Shorten it'
    const pending = task.submit()
    assert.equal(task.pending(), true)
    if (changeSource) {
      props.nodes[0].src = 'studio-img://i/new/full'
      await nextTick()
    }
    state.apply()
    response.resolve(proposal(2))
    await pending
    assert.equal(state.preview, undefined)
    assert.equal(task.pending(), false)
    assert.equal(turns.length, changeSource ? 1 : 2)
    assert.deepEqual(applied.map(clip => clip.cut.end), changeSource ? [] : [4])
  })
}
