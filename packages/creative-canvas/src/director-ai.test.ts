import test from 'node:test'
import assert from 'node:assert/strict'
import { parseDirectorProposal } from './director-ai.ts'
import { MAX_DIRECTOR_STATE_LENGTH, sampleDirectorAnimation } from './director-scene.ts'
import type { DirectorState } from './director-scene.ts'

const current: DirectorState = {
  objects: [{ id: 'actor', kind: 'person', position: [0, 0, 0] }],
  pose: { position: [1, 2, 6], target: [0, 1, 0], fov: 40 },
  aspect: '9:16', grid: false, duration: 5, lighting: { ambient: 1, key: 2, halo: .5 },
}

test('AI proposals preview independently, keep the canvas frame and expose editable motion', () => {
  const frame = { time: 5, pose: { ...current.pose, position: [3, 2, 4] }, objects: { actor: [4, 0, 0] } }
  const raw = JSON.stringify({ objects: current.objects, pose: current.pose, keyframes: [frame], grid: true, aspect: '16:9' })
  const proposal = parseDirectorProposal('```json\n' + raw + '\n```', current)
  assert.ok(proposal)
  assert.equal(proposal.aspect, '9:16')
  assert.equal(proposal.grid, false)
  assert.equal(proposal.duration, 5)
  assert.deepEqual(proposal.lighting, current.lighting)
  assert.deepEqual(sampleDirectorAnimation(proposal, 2.5).objects.actor, [2, 0, 0])
  assert.deepEqual(sampleDirectorAnimation(proposal, 2.5).pose.position, [2, 2, 5])
  proposal.objects[0]!.position[0] = 6
  assert.deepEqual(current.objects[0]!.position, [0, 0, 0])
})

test('malformed or unrenderable AI scenes cannot replace a manual setup', () => {
  for (const text of ['invalid', 'null', '{}', JSON.stringify(current) + '{}', ' '.repeat(MAX_DIRECTOR_STATE_LENGTH) + JSON.stringify(current)]) {
    assert.equal(parseDirectorProposal(text, current), undefined)
  }
  const actor = current.objects[0]!
  for (const change of [
    { objects: [] }, { objects: [actor, actor] }, { objects: [{ ...actor, kind: 'missing' }] },
    { objects: [{ ...actor, scale: 99 }] }, { objects: [{ ...actor, yaw: 'invalid' }] },
    { objects: [{ ...actor, position: [0, 0, 150] }] }, { objects: [{ ...actor, id: 'invalid id' }] },
    { pose: { ...current.pose, target: current.pose.position } },
    { lighting: { ambient: -1, key: 1, halo: 1 } }, { duration: 31 },
    { keyframes: [{ time: 1, pose: current.pose, objects: { unknown: [0, 0, 0] } }] },
  ]) assert.equal(parseDirectorProposal(JSON.stringify({ ...current, ...change }), current), undefined)
})
