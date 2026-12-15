import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cutContext, planCut } from './cut-ai.ts'
import { createNode } from './document.ts'
import type { CanvasNode, ShotCut } from './document.ts'
import { link } from './storyboard.ts'
import { buildTimeline } from './timeline.ts'

const point = { x: 0, y: 0 }
const image = createNode('image', 'Sky', point, { src: 'studio-img://i/private-photo/full', prompt: 'Sunrise at the sea' })
const video = createNode('video', 'Shore', point, { src: 'file:///Users/private/scene.mov', text: 'Waves breaking' })
const audio = createNode('audio', 'Music', point, { src: 'creative-audio://private-track' })
const durations = new Map([[video.src!, 8.5], [audio.src!, 20]])
const nodes = [image, video, audio]
const context = cutContext(nodes, [], durations)
const first = { id: 'm1', track: 0, offset: 0, start: 0, end: 2 }
const sound = { ...first, id: 'm3', end: 8, volume: .3 }
function item (node: CanvasNode, cut: ShotCut) {
  return { node, edge: { ...link(node.id, 'edit', 'sequence'), cut }, references: [], motionReferences: [], videoReferences: [] }
}

test('the editor sends only text, aliases and resolved placements, excluding missing files and unrelated nodes', async () => {
  const note = createNode('note', 'private note', point, { src: 'file:///note.txt' })
  const items = [item(video, { start: 2, end: 6, muted: true }), item(image, { end: 3 }),
    item(image, { track: 2, offset: 1, end: 2, x: 1, scale: .3 }), item(audio, { skipped: true })]
  const sources = cutContext([
    note, ...nodes, createNode('image', 'private still', point),
    createNode('video', 'private pending clip', point, { src: 'file:///pending.mp4' }),
    { ...image, id: 'private image', title: 'C:\\private\\name.png', src: 'data:image/png;base64,private',
      prompt: 'file:///Users/private/file.mp4\n/Users/private/file.mp4\nhttps://private.example.com/path', text: 'data:audio/aac;base64,private' },
  ], items, durations)
  const original = structuredClone(items)
  const plan = await planCut(async (instruction, input) => {
    assert.match(instruction, /video editor/)
    assert.ok(instruction.length <= 8000)
    assert.doesNotMatch(input, /private|studio-img|file:|data:|creative-audio|https?:/)
    assert.ok(!input.includes(video.id))
    const { request, assets, current } = JSON.parse(input)
    assert.equal(request, '保留现有的 V1/A1 轨道')
    assert.deepEqual(assets.map((asset: { duration: number }) => asset.duration), [60, 8.5, 20, 60])
    assert.equal(assets[0].description, image.prompt)
    assert.equal(assets[1].description, video.text)
    assert.deepEqual(current.map(({ id, offset }: typeof first) => [id, offset]), [['m2', 0], ['m1', 4], ['m1', 1]])
    assert.ok(current[0].muted)
    assert.equal(current[2].scale, .3)
    return '```json\n' + JSON.stringify({ clips: current }) + '\n```'
  }, '保留现有的 V1/A1 轨道', sources, true)
  assert.equal(plan.total, 7)
  assert.deepEqual(items, original)
})

test('multitrack preview retains overlays, audio mix, trims and repeated sources and matches playback', async () => {
  const inset = { ...first, track: 7, offset: 1, scale: .3, opacity: .6, x: 1, y: .8 }
  const scene = { ...first, id: 'm2', offset: 2, start: 1, end: 5, muted: true }
  const clips = [scene, { ...first, src: 'untrusted', skipped: true }, sound, inset, { ...first, offset: 6 }]
  const plan = await planCut(async () => JSON.stringify({ clips }), 'Overlay a still', context, false)
  const playback = buildTimeline(plan.clips.map(({ node, cut }) => item(node, cut)), durations)
  assert.equal(plan.total, 8)
  assert.equal(plan.total, playback.total)
  assert.deepEqual(playback.clips.map(clip => clip.offset), [0, 0, 1, 2, 6])
  assert.equal(plan.clips[0].node, image)
  assert.deepEqual(plan.clips[0].cut, { track: 0, offset: 0, start: 0, end: 2 })
  assert.equal(playback.clips[1].volume, .3)
  const { scale, x, y, opacity } = playback.clips[2]
  assert.deepEqual([scale, x, y, opacity], [.3, 1, .8, .6])
  assert.equal(playback.clips[3].muted, true)
})

test('same-track conflicts reject the entire plan but adjacent decimal cuts survive rounding', async () => {
  for (const clips of [[{ ...first, id: 'm2', offset: 1 }, first], [first, sound, { ...sound, offset: 7.99 }]]) {
    await assert.rejects(planCut(async () => JSON.stringify({ clips }), 'Edit', context, false), /overlap/)
  }
  const clips = [{ ...first, end: .1 }, { ...first, offset: .1, end: .2 }, { ...first, offset: .3, start: .2, end: .3 }]
  const plan = await planCut(async () => JSON.stringify({ clips }), 'Short cuts', context, false)
  assert.equal(plan.total, .4)
})

test('invalid or invisible edits cannot replace a timeline', async () => {
  for (const response of ['invalid', 'null', '{}', '{"clips":[]}', '{"clips":[null]}', ' '.repeat(120_001) + JSON.stringify({ clips: [first] })]) {
    await assert.rejects(planCut(async () => response, 'Edit', context, true), /方案无效/)
  }
  for (const change of [
    { id: image.id }, { id: 'm4' }, { id: 1 }, { id: 'm2', end: 9 }, { id: 'm3', end: 21 },
    { track: -1 }, { track: 8 }, { track: .2 }, { offset: -1 }, { offset: 3599 },
    { start: -1 }, { start: 2 }, { end: .05 }, { end: 61 }, { end: '1' }, { end: null },
    { muted: 0 }, { volume: 1.5 }, { scale: 0 }, { scale: 3.01 }, { x: 2 }, { y: -1 }, { opacity: '1' },
  ]) {
    const clips = [first, { ...first, offset: 2, ...change }]
    await assert.rejects(planCut(async () => JSON.stringify({ clips }), 'Edit', context, false), /Invalid edit/)
  }
  for (const clips of [[sound], [{ ...first, opacity: 0 }, sound], Array.from({ length: 121 }, (_, offset) => ({ ...first, end: 1, offset }))]) {
    await assert.rejects(planCut(async () => JSON.stringify({ clips }), 'Edit', context, false), /Invalid edit/)
  }
  await assert.rejects(planCut(async () => assert.fail('must not call the model'), 'Edit',
    cutContext([video, audio], [], new Map([[audio.src!, 3], [video.src!, Infinity]])), false), /image or video/)
})

test('a request over the text channel limit fails before contacting a language model', async () => {
  const assets = Array.from({ length: 400 }, (_, i) => ({ ...image, id: String(i), prompt: 'x'.repeat(300) }))
  await assert.rejects(planCut(async () => assert.fail('oversized input'), 'Montage',
    cutContext(assets, [], durations), false), /fewer assets/)
})
