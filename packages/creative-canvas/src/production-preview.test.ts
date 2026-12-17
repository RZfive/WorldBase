import assert from 'node:assert/strict'
import test from 'node:test'
import type { CanvasNode } from './document.ts'
import { productionCaption, productionPreviews } from './production-preview.ts'

function node (kind: CanvasNode['kind'], id: string, fields: Partial<CanvasNode> = {}): CanvasNode {
  return { kind, id, title: id, x: 0, y: 0, width: 320, height: 180, ...fields }
}

const edge = (from: string, to: string, role = 'sequence') => ({ id: [from, to, role].join('-'), from, to, role })

test('storyboard previews follow edge order, count all video shots and limit poster requests', () => {
  const nodes = [
    node('sequence', 's1'), node('sequence', 's2'), node('video', 'draft'),
    node('video', 'done', { src: 'blob:done' }), node('video', 'queued', { status: 'queued' }),
    node('video', 'error', { status: 'error' }), node('video', 'lost', { status: 'success' }),
    node('image', 'image', { src: 'blob:first' }),
  ]
  const edges = [
    edge('queued', 's1'), edge('gone', 's1'), edge('image', 's1'), edge('draft', 's1', 'reference'),
    edge('done', 's1'), edge('done', 's2'), edge('draft', 's1'), edge('error', 's1'), edge('lost', 's1'),
  ]
  const { cards, shotNumbers } = productionPreviews(nodes, edges)
  const card = cards.get('s1')
  assert.ok(card?.kind === 'sequence')
  assert.deepEqual(card.shots.map(shot => shot.title), ['queued', 'done', 'draft'])
  assert.deepEqual([...shotNumbers.values()], [1, 2, 1, 3, 4, 5])
  assert.equal(productionCaption(card, true), '1/5 已就绪 · 1 生成中 · 1 失败')
  assert.equal(productionCaption(cards.get('s2')!, false), '1/1 ready')
  const reordered = productionPreviews(nodes, edges.reverse()).cards.get('s1')
  assert.ok(reordered?.kind === 'sequence')
  assert.deepEqual(reordered.shots.map(shot => shot.status), ['draft', 'error', 'draft'])
})

test('draft posters prefer the first frame and fall back to legacy source or reference images', () => {
  const shots = [node('video', 'a', { sourceId: 'legacy' }), node('video', 'b', { sourceId: 'legacy' }), node('video', 'c')]
  const nodes = [
    node('sequence', 'board'), ...shots, node('image', 'first', { src: 'blob:first' }),
    node('image', 'legacy', { src: 'blob:legacy' }), node('image', 'ref', { src: 'blob:ref' }),
  ]
  const edges = [
    ...shots.map(shot => edge(shot.id, 'board')), ...shots.map(shot => edge('ref', shot.id, 'image-reference')),
    edge('first', 'a', 'first-frame'),
  ]
  const board = productionPreviews(nodes, edges).cards.get('board')
  assert.ok(board?.kind === 'sequence')
  assert.deepEqual(board.shots.map(shot => shot.media?.id), ['first', 'legacy', 'ref'])
  assert.equal(board.ready, 0)
  shots[0]!.src = 'blob:generated'
  const updated = productionPreviews(nodes, edges).cards.get('board')
  assert.ok(updated?.kind === 'sequence')
  assert.equal(updated.shots[0]?.media?.id, 'a')
  assert.equal(updated.ready, 1)
})

test('director preview uses the saved scene and most recent available capture', () => {
  const pose = { position: [1, 2, 3], target: [0, 1, 0], fov: 36 }
  const directorState = JSON.stringify({
    pose, objects: [{ id: 'lead', kind: 'person', position: [0, 0, 0] }],
    keyframes: [{ time: 1, pose, objects: {} }], duration: 2.5,
  })
  const nodes = [node('director', 'd', { directorState }), node('image', 'image', { src: 'blob:image' }),
    node('video', 'animation', { src: 'blob:animation' }), node('image', 'draft')]
  const edges = nodes.slice(1).map(item => edge('d', item.id, 'camera-capture'))
  const card = productionPreviews(nodes, edges).cards.get('d')
  assert.ok(card?.kind === 'director')
  assert.equal(card.capture?.id, 'animation')
  assert.deepEqual(card.scene.pose, pose)
  assert.equal(productionCaption(card, true), '1 个物体 · 1 个关键帧 · 36° · 2.5s')
})

test('draft cards show shot direction and available art without giving a draft a playable source', () => {
  const image = node('image', 'opening', { src: 'blob:frame' })
  const clip = node('video', 'clip', {
    title: 'Railway', prompt: '  A red train passes. ', video: { mode: 'frames', duration: 5, motion: 'Dolly in' },
  })
  const board = node('sequence', 'board')
  const edges = [edge(image.id, clip.id, 'first-frame'), edge(clip.id, board.id)]
  const { drafts, cards } = productionPreviews([image, clip, board], edges)
  const draft = drafts.get(clip.id)
  assert.ok(draft)
  assert.equal(draft.firstFrame, true)
  assert.equal(draft.media, image)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.prompt, 'A red train passes.')
  assert.equal(draft.motion, 'Dolly in')
  assert.equal(draft.duration, 5)
  assert.equal(clip.src, undefined)
  const preview = cards.get(board.id)
  assert.ok(preview?.kind === 'sequence')
  assert.equal(preview.ready, 0)
  clip.status = 'queued'
  assert.equal(productionPreviews([image, clip], edges).drafts.get(clip.id)?.status, 'queued')
  clip.status = 'success'
  clip.src = 'creative-video://v/clip'
  assert.equal(productionPreviews([image, clip], edges).drafts.size, 0)
})

test('image and narration drafts display their prompts until media arrives', () => {
  const frame = node('image', 'frame', { prompt: '  A boat in fog.  ' })
  const voice = node('audio', 'voice', { prompt: 'The tide turns.', status: 'queued' })
  const input = [frame, voice, node('image', 'empty')]
  const { drafts } = productionPreviews(input, [])
  assert.deepEqual([...drafts.values()].map(draft => [draft.mediaKind, draft.status, draft.prompt]), [
    ['image', 'draft', 'A boat in fog.'], ['audio', 'queued', 'The tide turns.'],
  ])
  frame.src = 'blob:frame'
  voice.src = 'blob:voice'
  assert.equal(productionPreviews(input, []).drafts.size, 0)
})
