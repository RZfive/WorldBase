import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createNode, createProject } from './document.ts'
import { appendShot, cutBounds, link, reorderShots, splitScript, useDirectorFrame } from './storyboard.ts'

test('script lines retain punctuation and order across blank lines and platform line endings', () => {
  assert.deepEqual(splitScript('  风吹过街角。\r\n  \r\n Close-up, slow zoom.\n'), ['风吹过街角。', 'Close-up, slow zoom.'])
})

test('trim bounds use measured seconds and reject empty or unavailable media', () => {
  assert.deepEqual(cutBounds(2.25, { start: .25, end: 10 }), { start: .25, end: 2.25, length: 2 })
  assert.equal(cutBounds(Infinity), undefined)
  assert.equal(cutBounds(1, { start: 1 }), undefined)
  assert.equal(cutBounds(1, { start: .6, end: .4 }), undefined)
  assert.equal(cutBounds(1, { start: NaN }), undefined)
})

test('reordering leaves unrelated edges in place and director frames replace conflicting references', () => {
  const project = createProject('Board')
  const sequence = createNode('sequence', 'Scene', { x: 0, y: 0 })
  const image = createNode('image', 'Frame', { x: -900, y: 0 })
  project.nodes.push(sequence, image)
  const first = appendShot(project, sequence, 'A')
  const middle = appendShot(project, sequence, 'B', undefined, image)
  const last = appendShot(project, sequence, 'C')
  const input = project.edges[1]
  reorderShots(project, sequence.id, project.edges[3].id, -2)
  assert.deepEqual(project.edges.map(edge => edge.from), [last.id, image.id, first.id, middle.id])
  assert.equal(project.edges[1], input)
  project.edges.push(link(image.id, first.id, 'image-reference'), link(middle.id, first.id, 'video-reference'), link(last.id, first.id, 'motion-reference'))
  first.video = { mode: 'video-references', duration: -1, referenceTaskType: 'edit' }
  useDirectorFrame(project, first, image.id, 'start')
  assert.equal(first.sourceId, image.id)
  assert.deepEqual(first.video, { duration: 5, mode: 'frames' })
  assert.deepEqual(project.edges.filter(edge => edge.to === first.id).map(edge => edge.role), ['motion-reference', 'first-frame'])
})
