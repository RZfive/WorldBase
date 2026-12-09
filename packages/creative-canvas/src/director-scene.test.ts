import assert from 'node:assert/strict'
import test from 'node:test'
import { Box3, MeshStandardMaterial, Vector3 } from 'three'
import {
  DEFAULT_DIRECTOR_DURATION_SECONDS,
  DEFAULT_DIRECTOR_LIGHTING,
  DEFAULT_DIRECTOR_POSE,
  DIRECTOR_PRIMITIVES,
  MAX_DIRECTOR_DURATION_SECONDS,
  parseDirectorScene,
  readDirectorScene,
  sampleDirectorAnimation,
} from './director-scene.ts'
import type { DirectorPose, DirectorState } from './director-scene.ts'
import { DIRECTOR_ASSETS, directorAssetFloorOffset } from './director-assets.ts'
import { applyDirectorLighting, createDirectorScene, disposeDirectorScene, makeDirectorMesh, renderDirectorAnimation } from './director-render.ts'

function scene (overrides: Partial<DirectorState> = {}): DirectorState {
  return {
    objects: [{ id: 'person-stable-id', kind: 'person', position: [0, 0, 0] }],
    pose: { position: [5, 4, 7], target: [0, 0.6, 0], fov: 42 },
    duration: 4,
    ...overrides,
  }
}

test('built-in asset registry leaves a typed extension point for each set category', () => {
  assert.ok(DIRECTOR_ASSETS.some(asset => asset.category === 'people'))
  assert.ok(DIRECTOR_ASSETS.some(asset => asset.category === 'vehicles'))
  assert.ok(DIRECTOR_ASSETS.some(asset => asset.category === 'buildings'))
  assert.ok(DIRECTOR_ASSETS.some(asset => asset.category === 'trees'))
  assert.deepEqual(DIRECTOR_ASSETS.filter(asset => asset.category === 'primitives').map(asset => asset.kind), ['box', 'sphere', 'cylinder'])
  assert.ok(DIRECTOR_ASSETS.every(asset => DIRECTOR_PRIMITIVES.includes(asset.kind)))
})

test('every preset supplies movable clay geometry, with legacy primitive centers retained', () => {
  const stage = createDirectorScene()
  try {
    for (const { kind, category } of DIRECTOR_ASSETS) {
      const group = makeDirectorMesh({ id: kind, kind, position: [1, directorAssetFloorOffset(kind), 2] })
      stage.add(group)
      assert.equal(group.userData.directorObjectId, kind)
      assert.equal(group.userData.kind, kind)
      assert.ok(group.children.length > 0)
      assert.ok(group.children.every(child => 'material' in child && child.material instanceof MeshStandardMaterial))
      const bounds = new Box3().setFromObject(group)
      assert.ok(bounds.getSize(new Vector3()).y > .5)
      if (category === 'primitives') assert.ok(Math.abs(bounds.min.y) < .0001)
    }
  } finally {
    disposeDirectorScene(stage)
  }
})

test('halo can be switched off independently of other lights', () => {
  const stage = createDirectorScene()
  try {
    const glow = stage.getObjectByName('director-halo-glow')
    assert.equal(glow?.visible, true)
    applyDirectorLighting(stage, { ambient: .5, key: 1.5, halo: 0 })
    assert.equal(glow?.visible, false)
    applyDirectorLighting(stage, { ambient: .5, key: 1.5, halo: .8 })
    assert.equal(glow?.visible, true)
  } finally {
    disposeDirectorScene(stage)
  }
})

test('pre-cancelled animation never allocates a browser renderer', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(renderDirectorAnimation(JSON.stringify(scene()), { signal: controller.signal }), { name: 'AbortError' })
})

test('legacy director scenes normalize with default clay lighting, duration and empty timeline', () => {
  const parsed = parseDirectorScene({
    objects: [{ id: 'legacy-id', kind: 'box', position: [1, 2, 3] }],
    pose: { position: [5, 4, 7], target: [0, 0, 0], fov: 42 },
    start: { position: [4, 3, 6], target: [0, 0, 0], fov: 45 },
    end: { position: [2, 2, 4], target: [0, 0, 0], fov: 35 },
  })
  assert.equal(parsed?.objects[0]?.id, 'legacy-id')
  assert.deepEqual(parsed?.lighting, DEFAULT_DIRECTOR_LIGHTING)
  assert.equal(parsed?.duration, DEFAULT_DIRECTOR_DURATION_SECONDS)
  assert.deepEqual(parsed?.keyframes, [])
  assert.equal(readDirectorScene('{broken').objects.length, 0)
})

test('keyframes sort by time and interpolate camera and object translations deterministically', () => {
  const state = scene({
    duration: 2,
    keyframes: [
      { time: 2, pose: { position: [1, 2, 3], target: [0, 0, 0], fov: 30 }, objects: { 'person-stable-id': [10, 0, 0] } },
      { time: 0, pose: { position: [5, 4, 7], target: [0, 0, 0], fov: 42 }, objects: { 'person-stable-id': [0, 0, 0] } },
    ],
  })
  const parsed = parseDirectorScene(state)
  assert.deepEqual(parsed?.keyframes?.map(keyframe => keyframe.time), [0, 2])
  assert.deepEqual(sampleDirectorAnimation(parsed!, 1), {
    pose: { position: [3, 3, 5], target: [0, 0, 0], fov: 36 },
    objects: { 'person-stable-id': [5, 0, 0] },
  })
  assert.deepEqual(sampleDirectorAnimation(parsed!, -10).objects['person-stable-id'], [0, 0, 0])
  assert.deepEqual(sampleDirectorAnimation(parsed!, 10).objects['person-stable-id'], [10, 0, 0])
})

test('old start/end camera poses interpolate when no explicit timeline exists', () => {
  const state = parseDirectorScene(scene({
    start: { position: [5, 4, 7], target: [0, 0, 0], fov: 42 },
    end: { position: [1, 2, 3], target: [0, 0, 0], fov: 30 },
  }))!
  assert.deepEqual(sampleDirectorAnimation(state, 2).pose, { position: [3, 3, 5], target: [0, 0, 0], fov: 36 })
})

test('timeline rejects duplicate times, unknown object IDs and out-of-range coordinates', () => {
  const validPose: DirectorPose = { position: [3, 3, 5], target: [0, 0, 0], fov: 40 }
  assert.equal(parseDirectorScene(scene({ keyframes: [
    { time: 1, pose: validPose, objects: {} },
    { time: 1.001, pose: validPose, objects: {} },
  ] })), undefined)
  assert.equal(parseDirectorScene(scene({ keyframes: [{ time: 1, pose: validPose, objects: { deleted: [0, 0, 0] } }] })), undefined)
  assert.equal(parseDirectorScene(scene({ objects: [{ id: 'clamped-object', kind: 'house', position: [101, 0, 0] }] })), undefined)
})

test('clamped director lighting remains in supported ranges and keyframe budgets are bounded', () => {
  const parsed = parseDirectorScene(scene({ duration: MAX_DIRECTOR_DURATION_SECONDS + 5, lighting: { ambient: 9, key: -5, halo: 4 } }))!
  assert.equal(parsed.duration, MAX_DIRECTOR_DURATION_SECONDS)
  assert.deepEqual(parsed.lighting, { ambient: 2.5, key: 0, halo: 1 })
  assert.equal(parseDirectorScene(scene({ keyframes: Array.from({ length: 65 }, (_, index) => ({
    time: index * .4, pose: DEFAULT_DIRECTOR_POSE, objects: {},
  })) })), undefined)
})
