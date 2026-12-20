import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'
import { readProjects } from '../../../packages/creative-canvas/src/document.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Workbench = await loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/CreativeCanvasWorkbench.vue', import.meta.url))

function installGlobal (t, key, value) {
  const initial = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, value })
  t.after(() => {
    if (initial) Object.defineProperty(globalThis, key, initial)
    else delete globalThis[key]
  })
}

function studioHome (t, services = {}) {
  const data = new Map()
  installGlobal(t, 'localStorage', { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) })
  const fixture = rendererFixture(t)
  const provider = { id: 'ark', name: 'Ark', models: ['doubao-seedance-2-0', 'text-test', 'image-test'], activeModel: 'text-test',
    modelCapabilities: { 'image-test': { imageGeneration: true } } }
  const { state } = fixture.mount(Workbench, {
    providers: { providers: [provider], activeProviderId: provider.id, enabledProviderIds: [provider.id] },
    tasks: [], tasksLoaded: true, imageSettingsOpen: false,
  }, [app => app.provide(canvasHostKey, { ui: {}, services })])
  return state
}

function workbench (t, services) {
  const state = studioHome(t, services)
  state.newProject('Daybreak')
  return state
}

const shotIds = state => state.storyboardItems.map(item => item.node.id)

test('the same node picker creates standalone cards or connects an output as a first frame', t => {
  const state = workbench(t)
  const point = { x: 440, y: 20 }
  state.openNextNode(null, point, point)
  state.addNextNode('note')
  assert.equal(state.selected.kind, 'note')
  assert.equal(state.activeProject.edges.length, 0)
  assert.equal(state.nextNodeMenu, null)
  state.restoreHistory('undo')
  assert.equal(state.activeProject.nodes.length, 0)

  const image = state.addNode('image', { assetId: 'frame' })
  state.openNextNode(image.id, point, point)
  state.addNextNode('video')
  assert.equal(state.selected.sourceId, image.id)
  assert.deepEqual(state.activeProject.edges.map(e => [e.from, e.to, e.role]), [[image.id, state.selected.id, 'first-frame']])
  state.restoreHistory('undo')
  assert.equal(state.activeProject.edges.length, 0)
  assert.deepEqual(state.activeProject.nodes.map(node => node.id), [image.id])
})

test('starting a storyboard from a canvas selection respects layout order and does not duplicate videos', t => {
  const state = workbench(t)
  const left = state.addNode('video', { title: 'Left' })
  const right = state.addNode('video', { title: 'Right' })
  const note = state.addNode('note')
  state.selectMany([right.id, note.id, left.id], right.id)
  state.showStoryboard('board')
  const board = state.storyboardNode.id
  assert.deepEqual(shotIds(state), [left.id, right.id])
  state.addStoryboardClips([right.id, left.id, note.id])
  assert.equal(state.storyboardItems.length, 2)
  state.backToCanvas(right.id)
  assert.equal(state.storyboard, null)
  assert.equal(state.selectedId, right.id)
  state.showStoryboard('cut')
  assert.equal(state.storyboardMode, 'cut')
  assert.notEqual(state.storyboardNode.id, board)
  assert.equal(state.storyboardNode.timeline, true)
  assert.equal(state.storyboardItems.length, 0)
  assert.equal(state.shotId, right.id)
  assert.equal(state.sequences.length, 1)
})

test('script import is one history entry and video settings save in place across board and cut modes', t => {
  const state = workbench(t)
  state.showStoryboard('board')
  const board = state.storyboardNode.id
  state.createStoryboardClips(['Dawn', 'River crossing', 'Wide view'])
  const ids = shotIds(state)
  assert.equal(ids.length, 3)
  assert.equal(state.shotId, ids[0])
  assert.deepEqual(state.storyboardItems.map(({ node }) => node.prompt), ['Dawn', 'River crossing', 'Wide view'])
  state.restoreHistory('undo')
  assert.equal(state.storyboardNode.id, board)
  assert.equal(state.shotId, '')
  assert.equal(state.storyboardItems.length, 0)
  state.restoreHistory('redo')
  assert.deepEqual(shotIds(state), ids)
  state.selectShot(ids[1])
  state.openVideo(ids[1])
  assert.equal(state.storyboardNode.id, board)
  assert.equal(state.videoForm.prompt, 'River crossing')
  state.saveVideoForm({ ...state.videoForm, prompt: 'Low tracking shot', settings: { mode: 'text', duration: 7, ratio: '9:16' } })
  assert.equal(state.videoForm, null)
  state.showStoryboard('cut')
  assert.equal(state.shotId, ids[1])
  assert.deepEqual(state.storyboardItems, [])
  state.showStoryboard('board')
  assert.equal(state.storyboardItems[1].node.video.duration, 7)
  assert.equal(state.storyboardItems[1].node.prompt, 'Low tracking shot')
  state.showStoryboard('board')
  assert.equal(state.storyboardNode.id, board)
  assert.equal(state.shotId, ids[1])
  state.updateStoryboardNode(board, { title: 'Morning' })
  const [saved] = readProjects()
  assert.equal(saved.nodes.find(node => node.id === board).title, 'Morning')
  assert.equal(saved.nodes.find(node => node.id === ids[1]).video.ratio, '9:16')
})

test('reorder, duplicate and remove preserve input links, selection and source nodes', t => {
  const state = workbench(t)
  const still = state.addNode('image', { title: 'Bridge', assetId: 'bridge-frame' })
  state.showStoryboard('board')
  state.createStoryboardClips(['Intro', 'Outro'])
  const [intro, outro] = shotIds(state)
  state.addStoryboardClips([still.id])
  const last = state.storyboardItems[2]
  assert.equal(last.first.id, still.id)
  assert.equal(last.node.video.mode, 'frames')
  state.editStoryboardClip(last.edge.id, -2)
  assert.deepEqual(shotIds(state), [last.node.id, intro, outro])
  state.copyStoryboardClip(last.edge.id)
  const copy = state.storyboardItems[1]
  assert.equal(state.shotId, copy.node.id)
  assert.notEqual(copy.node.id, last.node.id)
  assert.equal(copy.first.id, still.id)
  state.editStoryboardClip(copy.edge.id)
  assert.equal(state.shotId, intro)
  assert.deepEqual(shotIds(state), [last.node.id, intro, outro])
  assert.ok(state.activeProject.nodes.some(node => node.id === copy.node.id))
  state.restoreHistory('undo')
  assert.equal(state.storyboardItems[1].first.id, still.id)
  state.restoreHistory('redo')
  assert.deepEqual(shotIds(state), [last.node.id, intro, outro])
})

test('cutting and splitting a shared source keeps independent ranges and mix per sequence after reload', t => {
  const state = workbench(t)
  const clip = state.addNode('video', { title: 'Opening', src: 'creative-video://v/opening', mime: 'video/mp4' })
  const song = state.addNode('audio', { title: 'Score', assetId: 'music' })
  state.showStoryboard('cut')
  state.addTimelineMedia([clip.id])
  const first = state.storyboardNode.id
  const edgeId = state.storyboardItems[0].edge.id
  const mix = { aspect: '9:16', musicId: song.id, volume: .25 }
  state.updateStoryboardNode(first, { mix })
  state.trimStoryboardClip(edgeId, { start: .5, end: 6, muted: true })
  state.copyStoryboardClip(edgeId, 2)
  const cuts = [{ start: .5, end: 2, muted: true }, { start: 2, end: 6, muted: true }]
  assert.deepEqual(state.storyboardItems.map(({ edge }) => edge.cut), cuts)
  assert.equal(state.storyboardItems[1].node.src, clip.src)
  state.restoreHistory('undo')
  assert.deepEqual(state.storyboardItems.map(({ edge }) => edge.cut), [{ start: .5, end: 6, muted: true }])
  assert.equal(state.clip.node.id, clip.id)
  state.restoreHistory('redo')
  state.newSequence()
  const second = state.storyboardNode.id
  assert.notEqual(first, second)
  assert.equal(state.storyboardMode, 'cut')
  assert.equal(state.clip, undefined)
  state.addTimelineMedia([clip.id])
  assert.equal(state.storyboardItems[0].edge.cut, undefined)
  state.trimStoryboardClip(state.storyboardItems[0].edge.id, { skipped: true })
  state.showStoryboard('cut', first)
  assert.deepEqual(state.storyboardItems.map(({ edge }) => edge.cut), cuts)
  const [saved] = readProjects()
  assert.deepEqual(saved.edges.filter(edge => edge.to === first).map(edge => edge.cut), cuts)
  assert.deepEqual(saved.edges.find(edge => edge.to === second).cut, { skipped: true })
  assert.deepEqual(saved.nodes.find(node => node.id === first).mix, mix)
  assert.equal(saved.nodes.find(node => node.id === clip.id).src, clip.src)
  state.closeProject()
  assert.equal(state.storyboard, null)
  assert.equal(state.shotId, '')
})

test('director stages are bound to individual shots and a saved stage reopens in its storyboard', t => {
  const state = workbench(t)
  state.showStoryboard('board')
  const board = state.storyboardNode.id
  state.createStoryboardClips(['First', 'Last'])
  const [first, last] = shotIds(state)
  state.openDirector(first)
  const director = state.director.nodeId
  assert.equal(state.directorShot.id, first)
  const scene = JSON.stringify({ pose: { position: [1, 2, 3], target: [0, 0, 0], fov: 40 }, objects: [] })
  state.saveDirector(scene)
  assert.equal(state.director, null)
  assert.equal(state.storyboardNode.id, board)
  state.selectShot(last)
  state.openDirector(last)
  assert.notEqual(state.director.nodeId, director)
  state.saveDirector(scene)
  state.selectShot(first)
  state.openDirector(first)
  assert.equal(state.director.nodeId, director)
  assert.equal(state.directorState, scene)
  assert.equal(state.activeProject.edges.filter(edge => edge.role === 'staging').length, 2)
})

test('batch generation submits eligible drafts in board order once and preserves the finished media', async t => {
  const submitted = []
  const state = workbench(t, {
    async submitCreativeCanvasVideo (request) {
      submitted.push(request)
      return { ...request, status: 'success', src: 'creative-video://v/' + request.id }
    },
  })
  const ready = state.addNode('video', { title: 'Ready', src: 'creative-video://v/ready', prompt: 'Already generated' })
  state.showStoryboard('board')
  state.createStoryboardClips(['A', '', 'B'])
  state.editStoryboardClip(state.storyboardItems.at(-1).edge.id, -2)
  assert.deepEqual(state.batchSteps.map(step => step.prompt), ['B', 'A'])
  state.generateStoryboard()
  state.generateStoryboard()
  await flush()
  assert.deepEqual(submitted.map(request => request.prompt), ['B', 'A'])
  assert.equal(state.activeWorkflow.state, 'done')
  assert.equal(state.activeWorkflow.completed, 2)
  assert.equal(state.batchSteps.length, 0)
  assert.equal(state.storyboardItems[0].node.src, ready.src)
  assert.equal(state.storyboardItems[1].node.status, 'success')
  state.restoreHistory('undo')
  assert.deepEqual(state.storyboardItems.map(({ node }) => node.prompt), ['Already generated', 'A', undefined, 'B'])
  assert.equal(state.storyboardItems.at(-1).node.src, 'creative-video://v/' + submitted[0].id)
})

function memoryResources (t, failOnTitle) {
  // Exercise the resource transactions without a browser or the user's asset library.
  const resources = new Map()
  const store = {
    getAll: () => ({ result: [...resources.values()] }),
    put (asset) {
      if (asset.title === failOnTitle && failOnTitle) throw new Error('Simulated write failure')
      resources.set(asset.id, asset)
      return { result: asset.id }
    },
  }
  installGlobal(t, 'indexedDB', {
    open () {
      const request = { result: {
        transaction () {
          const before = new Map(resources)
          let aborted = false
          const transaction = {
            objectStore: () => store,
            abort () {
              aborted = true
              resources.clear()
              for (const [key, value] of before) resources.set(key, value)
            },
          }
          queueMicrotask(() => aborted ? transaction.onabort() : transaction.oncomplete())
          return transaction
        },
        close () {},
      } }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  })
  return resources
}

test('composer imports create reusable media, attach image references to the active node and undo in one step', async t => {
  const resources = memoryResources(t, 'broken.wav')
  const state = workbench(t)
  const target = state.addNode('image', { title: 'Hero' })
  state.openNodeAgent(target.id)
  const project = state.activeProject
  const files = [
    new File(['frame'], 'Frame.png', { type: 'image/png' }),
    new File(['footage'], 'Footage.webm', { type: 'video/webm' }),
    new File(['score'], 'Score.wav', { type: 'audio/wav' }),
  ]
  assert.ok((await state.importAgentMedia(project.id, [new File(['bad'], 'bad.svg', { type: 'image/svg+xml' })])).error)
  assert.ok((await state.importAgentMedia(project.id, Array(5).fill(files[0]), target.id)).error)
  await assert.rejects(state.importAgentMedia(project.id, [...files, new File(['bad'], 'broken.wav', { type: 'audio/wav' })]))
  assert.equal(resources.size, 0)
  assert.equal(project.nodes.length, 1)
  const { ids } = await state.importAgentMedia(project.id, files, target.id)
  assert.equal(resources.size, 3)
  assert.deepEqual(ids.map(id => project.nodes.find(node => node.id === id).kind), ['image', 'video', 'audio'])
  assert.deepEqual(project.edges.map(edge => [edge.from, edge.to, edge.role]), [[ids[0], target.id, 'image-reference']])
  assert.equal(state.nodeAgentReferences[0].id, ids[0])
  assert.equal(state.selectedId, target.id)
  assert.doesNotMatch(JSON.stringify(readProjects()), /blob:/)
  state.restoreHistory('undo')
  assert.deepEqual(state.activeProject.nodes.map(node => node.id), [target.id])
  assert.equal(state.activeProject.edges.length, 0)
  const main = await state.importAgentMedia(project.id, [files[0]])
  assert.equal(main.ids.length, 1)
  assert.equal(state.activeProject.edges.length, 0)
})

test('storyboard import treats images as opening frames, videos as shots and audio as score in a single edit', async t => {
  memoryResources(t)
  const state = workbench(t)
  state.showStoryboard('board')
  state.storyboardImport = { value: 'local', files: [
    new File(['frame'], 'Frame.png', { type: 'image/png' }),
    new File(['footage'], 'Footage.webm', { type: 'video/webm' }),
    new File(['score'], 'Score.wav', { type: 'audio/wav' }),
  ] }
  await state.importResources({ target: state.storyboardImport })
  const [first, second] = state.storyboardItems
  assert.equal(first.first.title, 'Frame.png')
  assert.equal(first.node.kind, 'video')
  assert.equal(second.node.title, 'Footage.webm')
  assert.match(second.node.src, /^blob:/)
  assert.equal(state.shotId, second.node.id)
  assert.equal(state.activeProject.nodes.find(node => node.id === state.storyboardNode.mix.musicId).title, 'Score.wav')
  state.restoreHistory('undo')
  assert.deepEqual(state.activeProject.nodes.map(node => node.kind), ['sequence'])
  assert.equal(state.storyboardNode.mix, undefined)
  state.restoreHistory('redo')
  assert.deepEqual(shotIds(state), [first.node.id, second.node.id])
  assert.match(state.storyboardItems[0].first.src, /^blob:/)
})

test('assigning both director frames and saving a rough cut writes linked canvas assets without changing the shot list', async t => {
  const resources = memoryResources(t)
  const state = workbench(t)
  state.showStoryboard('board')
  state.createStoryboardClips(['Pan'])
  const shot = state.shotId
  const scene = JSON.stringify({ pose: { position: [1, 3, 5], target: [0, 0, 0], fov: 44 }, objects: [] })
  for (const frame of ['start', 'end']) {
    state.openDirector(shot)
    await state.assignDirectorFrame(new Blob([frame], { type: 'image/png' }), scene, frame)
    assert.equal(state.director, null)
    assert.equal(state.shotId, shot)
  }
  const { first, last, node } = state.storyboardItems[0]
  assert.equal(node.video.mode, 'frames')
  assert.equal(node.sourceId, first.id)
  assert.notEqual(first.id, last.id)
  assert.equal(await resources.get(first.assetId).blob.text(), 'start')
  assert.equal(await resources.get(last.assetId).blob.text(), 'end')
  const board = state.storyboardNode
  state.showStoryboard('cut')
  state.appendBoard(board.id)
  const blob = new Blob(['cut'], { type: 'video/webm' })
  await state.saveRoughCut(blob)
  const [saved] = readProjects()
  assert.deepEqual(shotIds(state), [first.id])
  assert.deepEqual(saved.edges.filter(edge => edge.to === board.id).map(edge => edge.from), [shot])
  const render = saved.edges.find(edge => edge.role === 'render' && edge.from === state.storyboardNode.id)
  const output = saved.nodes.find(candidate => candidate.id === render.to)
  assert.equal(output.kind, 'video')
  assert.equal(output.mime, 'video/webm')
  assert.equal(resources.get(output.assetId).blob, blob)
  assert.equal(output.src, undefined)
})

test('copying a sequence retains the shot order and mix but permits independent cuts', t => {
  const state = workbench(t)
  state.showStoryboard('board')
  state.createStoryboardClips(['A', 'B'])
  const original = state.storyboardNode.id
  const first = state.storyboardItems[0].edge
  state.trimStoryboardClip(first.id, { start: .5, end: 4, muted: true })
  state.updateStoryboardNode(original, { mix: { aspect: '1:1', volume: .2 } })
  const ids = shotIds(state)
  state.duplicateNode(original)
  assert.notEqual(state.storyboardNode.id, original)
  assert.equal(state.storyboardNode.mix.aspect, '1:1')
  assert.deepEqual(shotIds(state), ids)
  assert.deepEqual(state.storyboardItems[0].edge.cut, first.cut)
  state.trimStoryboardClip(state.storyboardItems[0].edge.id, { end: 1 })
  state.showStoryboard('board', original)
  assert.deepEqual(state.storyboardItems[0].edge.cut, { start: .5, end: 4, muted: true })
})

test('selected images can be staged as first frames and are not submitted until available', t => {
  const state = workbench(t)
  const still = state.addNode('image', { title: 'Outline', prompt: 'Wide shot' })
  state.newSequence('board', true)
  assert.equal(state.storyboardItems[0].first.id, still.id)
  assert.equal(state.batchSteps.length, 0)
  still.assetId = 'saved-image'
  assert.equal(state.batchSteps.length, 1)
  state.trimStoryboardClip(state.storyboardItems[0].edge.id, { skipped: true })
  assert.equal(state.batchSteps.length, 0)
})

test('the canvas reel can stage, add and order shots and return directly to the canvas', t => {
  const state = workbench(t)
  state.showStoryboard('board')
  state.createStoryboardClips(['A', 'B'])
  const [first, last] = shotIds(state)
  state.selectShot(last)
  state.backToCanvas()
  assert.equal(state.selectedId, last)
  assert.equal(state.reelItems.length, 2)
  state.chooseReelShot(first)
  state.openDirector(first)
  assert.equal(state.directorShot.id, first)
  assert.equal(state.storyboard, null)
  state.saveDirector('{}')
  assert.equal(state.selectedId, first)
  state.moveReelShot(state.reelItems[1].edge.id, -1)
  const inserted = state.addNode('video', { title: 'Take C', src: 'creative-video://v/take' })
  state.addToReel()
  assert.deepEqual(state.reelItems.map(item => item.node.id), [last, first, inserted.id])
  state.openFromReel(first)
  assert.equal(state.shotId, first)
  assert.equal(state.storyboardMode, 'board')
  assert.deepEqual(shotIds(state), [last, first, inserted.id])
  state.leaveProduction()
  assert.equal(state.storyboard, null)
  assert.equal(state.selectedId, first)
})

test('a blank canvas is immediately usable but background saves cannot create an empty project', t => {
  const state = studioHome(t)
  state.launchStudio({ kind: 'canvas' })
  const originalTitle = state.activeProject.title
  assert.ok(originalTitle)
  assert.equal(state.homeDialog, null)
  state.save()
  assert.deepEqual(readProjects(), [])
  state.closeProject()
  assert.equal(state.projects.length, 0)
  state.launchStudio({ kind: 'canvas' })
  assert.equal(state.activeProject.title, originalTitle)
  state.addNode('note')
  const firstId = state.activeProject.id
  assert.equal(readProjects()[0].nodes.length, 1)
  state.closeProject()
  state.launchStudio({ kind: 'canvas' })
  assert.equal(state.activeProject.title, originalTitle + ' 2')
  state.startRename()
  state.titleDraft = '  Daybreak  '
  state.finishRename()
  assert.equal(readProjects()[0].title, 'Daybreak')
  state.closeProject()
  assert.equal(state.projects.length, 2)
  assert.equal(readProjects()[1].id, firstId)
})

test('starting in the director discards an untouched stage and keeps saved scenes', t => {
  const state = studioHome(t)
  state.launchStudio({ kind: 'director' })
  assert.equal(state.director.nodeId, state.activeProject.nodes[0].id)
  assert.equal(state.activeProject.nodes[0].kind, 'director')
  state.closeDirector()
  assert.equal(state.activeProject, null)
  assert.equal(state.projects.length, 0)
  assert.deepEqual(readProjects(), [])
  state.launchStudio({ kind: 'director' })
  state.saveDirector('{"version":1}')
  assert.equal(state.temporaryId, null)
  assert.equal(state.director, null)
  state.closeProject()
  assert.equal(readProjects().length, 1)
  assert.equal(readProjects()[0].nodes[0].kind, 'director')
})

test('starting a script opens the shots in order without a generation request, and supports direct re-entry', async t => {
  const state = studioHome(t, {
    submitCreativeCanvasVideo: () => assert.fail('opening a storyboard must not generate'),
    generateStudioImage: () => assert.fail('opening a storyboard must not generate'),
  })
  state.launchStudio({ kind: 'script' })
  assert.deepEqual(readProjects(), [])
  assert.equal(state.storyboardItems.length, 0)
  state.createStoryboardClips(['Wide shot', 'Slow pan'])
  assert.equal(state.storyboardMode, 'board')
  assert.deepEqual(state.storyboardItems.map(shot => shot.node.prompt), ['Wide shot', 'Slow pan'])
  const [project] = readProjects()
  assert.equal(project.title, 'Wide shot')
  assert.equal(project.nodes.some(node => node.jobId), false)
  state.closeProject()
  state.openProject(project.id, 'cut')
  assert.equal(state.storyboardMode, 'cut')
  assert.equal(state.storyboardItems.length, 0)
  state.leaveProduction()
  assert.equal(state.storyboard, null)
  assert.equal(state.sequences.length, 1)
})

test('the editing entry persists the chosen order and references local files by id', async t => {
  const resources = memoryResources(t)
  const state = studioHome(t)
  state.launchStudio({ kind: 'edit' })
  await state.confirmStudio({ title: 'First cut', files: [] })
  assert.equal(state.activeProject, null)
  const files = ['B.webm', 'A.mp4'].map(name => new File([name], name, { type: 'video/' + name.split('.')[1] }))
  await state.confirmStudio({ title: 'First cut', files })
  assert.equal(state.storyboardMode, 'cut')
  assert.equal(resources.size, 2)
  assert.deepEqual(state.storyboardItems.map(shot => shot.node.title), ['B.webm', 'A.mp4'])
  assert.ok(state.storyboardItems.every(shot => shot.node.src.startsWith('blob:')))
  const clips = readProjects()[0].nodes.filter(node => node.kind === 'video')
  assert.deepEqual(clips.map(clip => resources.get(clip.assetId).title), ['B.webm', 'A.mp4'])
  assert.ok(clips.every(clip => !clip.src))
})

test('sending library images into an existing canvas opens the selection as one undoable operation', async t => {
  const state = workbench(t)
  state.addNode('note')
  const targetId = state.activeProject.id
  state.closeProject()
  state.sendImagesToProject(['a', 'b'].map(id => ({ id, prompt: 'Photo ' + id, fullUrl: 'studio-img://i/' + id + '/full' })))
  assert.equal(state.homeDialog.assets.length, 2)
  await state.confirmStudio({ title: 'Ignored', targetId })
  assert.equal(state.activeProject.id, targetId)
  assert.equal(state.activeProject.title, 'Daybreak')
  assert.equal(state.selectedIds.length, 2)
  assert.deepEqual(readProjects()[0].nodes.slice(-2).map(node => node.assetId), ['a', 'b'])
  state.restoreHistory('undo')
  assert.deepEqual(readProjects()[0].nodes.map(node => node.kind), ['note'])
  state.restoreHistory('redo')
  assert.equal(readProjects()[0].nodes.length, 3)
})

test('quick entry, attach, preview and sending to a project are separate from submitting', async t => {
  const state = studioHome(t)
  const starts = []
  state.quickGenerate = { start: kind => starts.push(kind) }
  state.showQuick('video')
  state.showQuick('audio')
  const image = { id: 'img', prompt: 'Coast', fullUrl: 'studio-img://i/img/full' }
  state.quickWithReference(image)
  assert.deepEqual(starts, ['video', 'audio', 'image'])
  assert.equal(state.libraryView, 'quick')
  assert.equal(state.quickDraftReferences[0].id, image.id)
  assert.deepEqual(readProjects(), [])
  state.sendPreviewToProject(state.quickImagePreview(image))
  assert.equal(state.homeDialog.kind, 'assets')
  await state.confirmStudio({ title: 'From the library' })
  const [project] = readProjects()
  assert.equal(project.nodes[0].src, image.fullUrl)
  assert.equal(project.nodes[0].jobId, undefined)
  assert.equal(state.activeProject.id, project.id)
})


test('a failed clip batch leaves the project list and asset browser untouched and allows retry', async t => {
  const resources = memoryResources(t, 'broken.webm')
  const state = studioHome(t)
  state.launchStudio({ kind: 'edit' })
  const files = ['first.webm', 'broken.webm'].map(name => new File([name], name, { type: 'video/webm' }))
  await state.confirmStudio({ title: 'Draft', files })
  assert.equal(resources.size, 0)
  assert.equal(state.resources.length, 0)
  assert.deepEqual(readProjects(), [])
  assert.equal(state.homeDialog.kind, 'edit')
  assert.ok(state.homeError)
  assert.equal(state.homeBusy, false)
  await state.confirmStudio({ title: 'Draft', files: files.slice(0, 1) })
  assert.equal(state.storyboardMode, 'cut')
  assert.equal(resources.size, 1)
  assert.equal(state.homeError, '')
})

test('quick generation is a subpage of its launching library and keeps the local asset picker scoped to that visit', t => {
  const state = studioHome(t)
  for (const section of ['projects', 'materials']) {
    state.libraryView = section
    state.showQuick('video')
    state.quickPickerOpen = true
    assert.equal(state.libraryView, 'quick')
    assert.equal(state.quickOrigin, section)
    state.leaveQuick()
    assert.equal(state.libraryView, section)
    assert.equal(state.quickPickerOpen, false)
  }
  assert.deepEqual(readProjects(), [])
})

test('canvas drop opens an independent edit with stills, repeatable media, independent audio and non-destructive splits', t => {
  const state = workbench(t)
  const still = state.addNode('image', { title: 'Cover', src: 'studio-img://i/cover/full' })
  const video = state.addNode('video', { title: 'Movie', src: 'creative-video://v/intro' })
  const audio = state.addNode('audio', { title: 'Music', src: 'creative-audio://asset/song' })
  const draft = state.addNode('video', { title: 'Not generated' })
  state.selectMany([still.id, video.id, draft.id], video.id)
  const pos = [still.x, still.y]
  state.editorDrop = { getBoundingClientRect: () => ({ left: 100, right: 160, top: 0, bottom: 60 }) }
  assert.equal(state.dragToEditor({ clientX: 30, clientY: 40 }), false)
  assert.equal(state.dragToEditor({ clientX: 120, clientY: 30 }, true), true)
  assert.equal(state.storyboardNode.timeline, true)
  assert.equal(state.sequences.length, 0)
  assert.deepEqual([still.x, still.y], pos)
  assert.deepEqual(shotIds(state), [still.id, video.id])
  assert.equal(state.storyboardItems[0].edge.cut.end, 5)
  state.addTimelineMedia([video.id], state.storyboardItems[0].edge.id)
  state.addTimelineMedia([audio.id])
  assert.deepEqual(shotIds(state), [video.id, still.id, video.id, audio.id])
  assert.equal(state.storyboardNode.mix?.musicId, undefined)
  state.copyStoryboardClip(state.storyboardItems[1].edge.id, 2)
  state.editStoryboardClip(state.storyboardItems[0].edge.id, 2)
  assert.deepEqual(shotIds(state), [still.id, still.id, video.id, video.id, audio.id])
  const saved = readProjects()[0]
  assert.equal(saved.nodes.filter(node => node.timeline).length, 1)
  assert.equal(saved.nodes.length, 5)
  assert.deepEqual(saved.edges.map(edge => edge.cut), [{end: 2}, {start: 2, end: 5}, undefined, undefined, undefined])
  state.leaveProduction()
  assert.equal(state.storyboard, null)
  assert.equal(state.reelSequence, undefined)
  state.previewNode(state.timelines[0].id)
  assert.equal(state.storyboardMode, 'cut')
  assert.equal(state.storyboardItems.length, 5)
})

test('moving, splitting and replacing an edit keep the board, original media and undo history intact', t => {
  const state = workbench(t)
  const image = state.addNode('image', { title: 'Cover', src: 'studio-img://i/cover/full' })
  const video = state.addNode('video', { title: 'Movie', src: 'creative-video://v/intro' })
  const sound = state.addNode('audio', { title: 'Voice', src: 'creative-audio://asset/song' })
  state.showStoryboard('board')
  state.addStoryboardClips([video.id])
  const board = state.storyboardNode.id
  state.showStoryboard('cut')
  const timeline = state.storyboardNode.id
  state.addTimelineMedia([image.id, video.id, sound.id])
  state.updateStoryboardNode(timeline, { mix: { aspect: '9:16', volume: .35, videoTracks: 3, audioTracks: 2, disabledTracks: ['V2'] } })
  const id = state.storyboardItems[0].edge.id
  state.moveTimelineClip(id, { track: 1, offset: 2 })
  state.copyStoryboardClip(id, 1)
  const cuts = () => readProjects()[0].edges.filter(e => e.to === timeline).map(e => e.cut)
  const previous = cuts()
  assert.deepEqual(previous.slice(-2), [
    { track: 1, offset: 2, end: 1 }, { track: 1, offset: 3, start: 1, end: 5 },
  ])
  state.applyTimelinePlan([{ node: video, cut: { end: 2, scale: 2.4 } }, { node: sound, cut: { track: 1, offset: .2, volume: .4 } }])
  assert.deepEqual(shotIds(state), [video.id, sound.id])
  assert.deepEqual(cuts(), [{ end: 2, scale: 2.4 }, { track: 1, offset: .2, volume: .4 }])
  assert.deepEqual(state.storyboardNode.mix.disabledTracks, [])
  assert.equal(state.storyboardNode.mix.aspect, '9:16')
  assert.ok(readProjects()[0].edges.some(e => e.to === board && e.from === video.id))
  state.restoreHistory('undo')
  assert.deepEqual(cuts(), previous)
  assert.equal(state.storyboardNode.mix.videoTracks, 3)
  assert.deepEqual(state.storyboardNode.mix.disabledTracks, ['V2'])
  assert.equal(state.storyboardItems.find(i => i.edge.id === id).node.src, image.src)
})

test('AI drafts are editable and the same language model and shot brief carry into director staging', async t => {
  const calls = []
  const state = workbench(t, { requestCanvasText: async request => { calls.push(request); return { ok: true, text: 'draft' } } })
  assert.equal(await state.askAI('plan', 'brief'), 'draft')
  assert.deepEqual(calls, [{ providerId: 'ark', model: 'text-test', instruction: 'plan', input: 'brief' }])
  state.showStoryboard('board')
  state.createStoryboardClips([{title: 'Opening', prompt: 'Morning fog', motion: 'Track', duration: 8}])
  state.openDirector(state.shotId)
  assert.equal(state.directorPrompt, 'Morning fog · Track · 8s')
  state.closeDirector()
  assert.equal(state.storyboardItems[0].node.title, 'Opening')
  state.restoreHistory('undo')
  state.restoreHistory('undo')
  assert.equal(state.storyboardItems.length, 0)
})
