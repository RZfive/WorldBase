import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canDrawFrame, planShots } from './storyboard-ai.ts'
import { createNode } from './document.ts'
import { link } from './storyboard.ts'
import type { StoryboardItem } from './storyboard.ts'

const shot = { title: ' Crossing ', prompt: 'A train crosses a bridge', motion: 'Pan left', duration: 5 }
test('storyboard AI validates an entire plan, strips unrelated fields and uses compatible lengths', async () => {
  const drafts = await planShots(async (instruction, input) => {
    assert.match(instruction, /exactly 1 shot/)
    assert.equal(input, 'Summer')
    return '```json\n' + JSON.stringify({ shots: [{ ...shot, src: 'invalid' }] }) + '\n```'
  }, 'Summer', true, { fixedDurations: true, refine: true })
  assert.deepEqual(drafts, [{ ...shot, title: 'Crossing', duration: 4 }])
  for (const value of ['text', '{}', '{"shots":[]}', JSON.stringify({ shots: [shot, {}] }), JSON.stringify({ shots: [{ ...shot, duration: 999 }] })]) {
    await assert.rejects(planShots(async () => value, 'Summer', false), /Incomplete/)
  }
  await assert.rejects(planShots(async () => JSON.stringify({ shots: [shot] }), 'Summer', true, { count: 4 }), /镜头不完整/)
})

test('frame generation skips existing media, pending images and conflicting inputs', () => {
  const node = createNode('video', 'A', { x: 0, y: 0 }, { prompt: shot.prompt })
  const image = createNode('image', 'B', { x: 0, y: 0 }, { src: 'studio-img://i/still/full' })
  const item: StoryboardItem = { node, edge: link(node.id, 'board', 'sequence'), references: [], motionReferences: [], videoReferences: [] }
  assert.equal(canDrawFrame(item), true)
  assert.equal(canDrawFrame({ ...item, first: image }), false)
  assert.equal(canDrawFrame({ ...item, references: [image] }), false)
  assert.equal(canDrawFrame({ ...item, first: { ...image, src: undefined, status: 'running' } }), false)
  assert.equal(canDrawFrame({ ...item, first: { ...image, src: undefined, status: 'error' } }), true)
  assert.equal(canDrawFrame({ ...item, node: { ...node, assetId: 'movie' } }), false)
})
