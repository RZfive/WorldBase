import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createNode, createProject, readProjects, writeProjects, type CanvasNode } from './document.ts'
import { generationModels } from './contracts/generation-models.ts'
import { addGuide, assembleGuide, guideCut, guideProgress, retakeGuideNode, setGuideModel } from './guide.ts'
import type { GuideOptions } from './guide-ai.ts'
import { reorderShots } from './storyboard.ts'

const models = generationModels([
  { id: 'text', name: 'Text', models: ['test-t2v'], videoAdapter: 'new-api' },
  { id: 'ark', name: 'Ark', models: ['doubao-seedance-2-5'], videoAdapter: 'ark' },
  { id: 'fixed', name: 'Fixed', models: ['test-i2v'], videoAdapter: 'openai-compatible' },
], 'videoGeneration')

function film (mode: GuideOptions['mode'] = 'frames', narration = false) {
  const project = createProject('Harbour')
  const old = createNode('note', 'Existing', { x: 700, y: 200 })
  project.nodes.push(old)
  const shots = ['Pier', 'Boat', 'Horizon'].map((title, i) => ({
    title, duration: 5 + i,
    image: { prompt: 'Still ' + title, why: 'Leave space', check: 'Check horizon' },
    video: { prompt: 'Action ' + title, motion: 'Pan right', why: 'Follow the boat', check: 'Check direction' },
  }))
  const guide = addGuide(project, {
    title: 'Departure', concept: 'From land to sea', edit: 'Cut on movement', shots,
    ...(narration && { narration: { prompt: 'We sail.', why: 'Set the tone', check: 'Allow a pause' } }),
  }, 'A crossing', { mode, narration, count: 3, aspect: '9:16', fixedDurations: false }, false, models)
  const node = (id: string) => project.nodes.find(n => n.id === id)!
  return { project, old, guide, node, media: guide.steps.map(step => node(step.nodeId)) }
}

function complete (...nodes: CanvasNode[]) {
  for (const node of nodes) Object.assign(node, { status: 'success', jobId: 'job-' + node.id, src: 'file:///' + node.id })
}

test('each frame drives its own video and the ordered storyboard uses a compatible model', () => {
  const { project, old, guide, node, media } = film()
  assert.ok(project.nodes.slice(1).every(n => n.x > old.x + old.width && !n.jobId))
  assert.equal(node(guide.boardId!).mix?.aspect, '9:16')
  assert.deepEqual(project.edges.filter(e => e.to === guide.boardId).map(e => e.from), [media[1].id, media[3].id, media[5].id])
  for (const i of [0, 2, 4]) {
    const frame = media[i], clip = media[i + 1]
    assert.equal(clip.sourceId, frame.id)
    assert.ok(project.edges.some(e => e.from === frame.id && e.to === clip.id && e.role === 'first-frame'))
    assert.deepEqual([clip.providerId, clip.video?.mode, clip.video?.ratio], ['ark', 'frames', 'adaptive'])
  }
  setGuideModel(media[1], models[2], guide.aspect)
  assert.deepEqual([media[1].providerId, media[1].video?.duration, media[1].video?.ratio], ['fixed', 4, '9:16'])
})

test('text-to-video has no frame dependency and stills hold for the planned seconds', () => {
  const text = film('text')
  assert.ok(text.media.every(n => n.video?.mode === 'text' && !n.sourceId && n.providerId === 'text'))
  const { guide, media, project } = film('stills')
  assert.equal(guide.boardId, undefined)
  assert.ok(media.every(n => n.kind === 'image'))
  complete(...media)
  const cut = guideCut(guide, project.nodes, project.edges)
  assert.deepEqual(cut.placements.map(p => p.cut?.end), [5, 6, 7])
  assert.equal(cut.stills, 0, 'intentional stills are not substitutions')
})

test('project storage retains teaching notes, missing steps and approvals for the exact finished job', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let raw = ''
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => raw, setItem: (_: string, data: string) => { raw = data },
  } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const { project, guide, media } = film()
  complete(media[0], media[1])
  guide.steps[0].reviewedJob = media[0].jobId
  const timeline = assembleGuide(project, project.nodes, 'Draft')!
  project.nodes = project.nodes.filter(n => n.id !== media[4].id)
  assert.ok(writeProjects([project]))
  const [saved] = readProjects()
  assert.equal(saved.guide?.timelineId, timeline.id)
  assert.equal(saved.guide?.steps[0].check, guide.steps[0].check)
  const rows = () => guideProgress(saved.guide!, saved.nodes)
  assert.ok(rows()[0].reviewed && rows()[1].ready && !rows()[1].reviewed)
  assert.equal(rows()[4].node, undefined)
  const first = rows()[0].node!
  first.jobId = 'another-job'
  assert.equal(rows()[0].reviewed, false)
  first.status = 'queued'
  assert.ok(rows()[0].busy && !rows()[0].ready)
  guide.steps.push(guide.steps[0])
  assert.ok(writeProjects([project]))
  assert.equal(readProjects()[0].guide, undefined, 'duplicate bindings invalidate only the guide')
})

test('the rough cut follows storyboard order, reports gaps and mixes narration only with a picture', () => {
  const { project, guide, media } = film('frames', true)
  const [first, clip, second, pending, , , voice] = media
  const cut = () => guideCut(guide, project.nodes, project.edges)
  assert.equal(cut().silent, true)
  complete(voice)
  assert.equal(assembleGuide(project, project.nodes, 'No video'), undefined)
  complete(first, clip, second, pending)
  pending.status = 'error'
  const slot = project.edges.find(e => e.to === guide.boardId && e.from === pending.id)!
  reorderShots(project, guide.boardId!, slot.id, -1)
  const result = cut()
  assert.deepEqual([result.visualCount, result.stills, result.missing, result.silent, result.duration], [2, 1, 1, false, 11])
  assert.deepEqual(result.placements, [
    { node: second, cut: { end: 6 } }, { node: clip, cut: { volume: .25 } }, { node: voice, cut: { offset: 0, end: 11 } },
  ])
  const edit = assembleGuide(project, project.nodes, 'First cut')!
  assert.equal(edit.mix?.aspect, '9:16')
  assert.deepEqual(project.edges.filter(e => e.to === edit.id).map(e => e.from), [second.id, clip.id, voice.id])
})

test('retaking a frame forks its completed shot without changing any previously edited clip', () => {
  const { project, guide, media: [frame, clip], node } = film()
  complete(frame, clip)
  const edit = assembleGuide(project, project.nodes, 'Original')!
  const [imageStep, videoStep] = guide.steps
  imageStep.reviewedJob = frame.jobId
  videoStep.reviewedJob = clip.jobId
  clip.status = 'running'
  assert.equal(retakeGuideNode(project, imageStep), undefined)
  assert.equal(guide.timelineId, edit.id)
  clip.status = 'success'
  const replacement = retakeGuideNode(project, imageStep)!
  const next = node(videoStep.nodeId)
  assert.ok(!guide.timelineId && !imageStep.reviewedJob && !videoStep.reviewedJob)
  assert.ok(!replacement.jobId && !replacement.src && !next.jobId && !next.src)
  assert.deepEqual([next.sourceId, next.prompt, next.video], [replacement.id, clip.prompt, clip.video])
  const has = (from: string, to: string) => project.edges.some(e => e.from === from && e.to === to)
  assert.ok(has(frame.id, clip.id) && has(clip.id, edit.id))
  assert.ok(has(replacement.id, next.id) && has(next.id, guide.boardId!))
  assert.ok(!has(frame.id, next.id) && !has(next.id, edit.id))
})

test('a removed or skipped storyboard shot stays out of the edit even when its media is ready', () => {
  const { project, guide, media } = film()
  complete(...media)
  project.edges = project.edges.filter(edge => edge.from !== media[1].id)
  project.edges.find(edge => edge.from === media[3].id)!.cut = { skipped: true }
  const cut = guideCut(guide, project.nodes, project.edges)
  assert.equal(cut.missing, 2)
  assert.deepEqual(cut.placements.map(item => item.node.id), [media[5].id])
})
