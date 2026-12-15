import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createNode } from './document.ts'
import type { CanvasNode, ShotCut } from './document.ts'
import { link } from './storyboard.ts'
import { boardPlacements, buildTimeline, insertionTarget, trackCount, trackTarget } from './timeline.ts'

const image = createNode('image', 'Frame', { x: 0, y: 0 }, { src: 'file:///cover.png' })
const video = createNode('video', 'Take', { x: 0, y: 0 }, { src: 'file:///footage.webm' })
const durations = new Map([[video.src!, 6]])

function placement (node: CanvasNode, cut?: ShotCut) {
  return { node, edge: { ...link(node.id, 'timeline', 'sequence'), cut }, references: [], motionReferences: [], videoReferences: [] }
}

test('legacy storyboard images without explicit edges preserve their planned duration', () => {
  const board = createNode('sequence', 'Board', { x: 0, y: 0 })
  const shot = { ...video, src: undefined, sourceId: image.id, video: { mode: 'frames' as const, duration: 7 } }
  const shots = [link(shot.id, board.id, 'sequence')]
  assert.deepEqual(boardPlacements([board, image, shot], shots).get(board.id), [{ node: image, cut: { end: 7 } }])
  assert.deepEqual(boardPlacements([board, image, video], shots).get(board.id), [{ node: video, cut: undefined }])
})

test('playback and export share the timeline even with repeated and split images', () => {
  const items = [
    placement(image, { end: 1.5 }),
    placement(video, { start: 2, muted: true }),
    placement(image, { start: 1.5, end: 5 }),
    placement(image),
  ]
  const timeline = buildTimeline(items, durations)
  assert.deepEqual(timeline.clips.map(clip => clip.id), items.map(item => item.edge.id))
  assert.deepEqual(timeline.clips.map(clip => [clip.offset, clip.length, clip.still, clip.muted]), [
    [0, 1.5, true, false], [1.5, 4, false, true], [5.5, 3.5, true, false], [9, 5, true, false],
  ])
  assert.equal(timeline.total, 14)
  assert.equal(timeline.missing, 0)
  assert.equal(timeline.inactive.length, 0)
})

test('the cut editor keeps skipped or unavailable placements selectable without exporting them', () => {
  const items = [placement(video), placement(image, { skipped: true }), placement(image, { start: 62 }), placement(image, { end: 90 })]
  const pending = buildTimeline(items, new Map())
  assert.deepEqual(pending.inactive, items.slice(0, 3))
  assert.equal(pending.missing, 2)
  assert.equal(pending.total, 60)
  assert.equal(pending.clips[0]?.index, 3)
  assert.equal(buildTimeline(items, durations).missing, 1)
})

test('drag to the nearest boundary or append to an empty timeline', () => {
  const { clips } = buildTimeline([placement(image), placement(video, { start: 4 })], durations)
  assert.equal(insertionTarget([], 0), undefined)
  assert.equal(insertionTarget(clips, 1), clips[0])
  assert.equal(insertionTarget(clips, 4.5), clips[1])
  assert.equal(insertionTarget(clips, 5.5), clips[1])
  assert.equal(insertionTarget(clips, 6.5), undefined)
})

test('multiple visual and audio tracks overlap while inserts ripple only within their lane', () => {
  const audio = createNode('audio', 'Voice', { x: 0, y: 0 }, { src: 'file:///voice.wav' })
  const items = [
    placement(video),
    placement(image, { track: 1, offset: 1, end: 2, scale: .36, x: .95, opacity: .8 }),
    placement(audio, { track: 0, offset: .5, volume: .6 }),
    placement(audio, { track: 1, offset: 5, volume: .25 }),
    placement(image, { track: 1, offset: 2, end: 1 }),
    placement(image, { end: 2 }),
  ]
  const mix = { aspect: '16:9' as const, volume: .35, disabledTracks: ['A2'], videoTracks: 3 }
  const { clips, total } = buildTimeline(items, new Map([...durations, [audio.src!, 4]]), mix)
  assert.equal(total, 9)
  assert.deepEqual(clips.map(c => c.offset), [0, 1, .5, 5, 3, 6])
  assert.equal(clips[1].scale, .36)
  assert.equal(clips[1].opacity, .8)
  assert.equal(clips[1].x, .95)
  assert.equal(clips[2].volume, .6)
  assert.equal(clips[2].muted, false)
  assert.equal(clips[3].muted, true)
  assert.equal(trackCount(items, mix, false), 3)
  assert.equal(trackCount(items, mix, true), 2)
  assert.deepEqual(trackTarget(clips, true, 1, 2), { track: 1, offset: 2, beforeEdgeId: clips[3].id })
  assert.deepEqual(trackTarget(clips, false, 1, 2.7), { track: 1, offset: 3, beforeEdgeId: clips[4].id })
  assert.deepEqual(trackTarget(clips, false, 1, 2.7, clips[1].id), { track: 1, offset: 2.7, beforeEdgeId: clips[4].id })
})
