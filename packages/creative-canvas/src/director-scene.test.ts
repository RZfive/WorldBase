import assert from 'node:assert/strict'
import test, { before } from 'node:test'
import { readFile } from 'node:fs/promises'
import { Box3, MeshStandardMaterial, Vector3 } from 'three'
import { directorCameraMove, frameDirectorSubject } from './director-camera.ts'
import type { DirectorFraming, DirectorMotion } from './director-camera.ts'
import {
  DEFAULT_DIRECTOR_DURATION_SECONDS,
  DEFAULT_DIRECTOR_LIGHTING,
  DEFAULT_DIRECTOR_POSE,
  DIRECTOR_PRIMITIVES,
  DIRECTOR_FRAME_SIZES,
  directorAspect,
  MAX_DIRECTOR_DURATION_SECONDS,
  parseDirectorScene,
  readDirectorScene,
  sampleDirectorAnimation,
} from './director-scene.ts'
import type { DirectorPose, DirectorState } from './director-scene.ts'
import { DIRECTOR_ASSETS, directorAssetFloorOffset, directorSnapHeight } from './director-assets.ts'
import { applyDirectorLighting, createDirectorScene, disposeDirectorScene, loadDirectorModels, makeDirectorMesh, placeDirectorAsset, renderDirectorAnimation } from './director-render.ts'

before(async () => {
  const glb = await readFile(new URL('./director-models.glb', import.meta.url))
  await loadDirectorModels(Uint8Array.from(glb).buffer)
})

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

test('every preset has grounded geometry and the Blender models retain their material colors', () => {
  const stage = createDirectorScene()
  try {
    for (const { kind } of DIRECTOR_ASSETS) {
      const group = makeDirectorMesh({ id: kind, kind, position: [1, directorAssetFloorOffset(kind), 2] })
      stage.add(group)
      assert.equal(group.userData.directorObjectId, kind)
      assert.equal(group.userData.kind, kind)
      assert.ok(group.children.length > 0)
      assert.ok(group.children.every(child => 'material' in child && child.material instanceof MeshStandardMaterial))
      if (kind === 'person' || kind === 'car' || kind === 'store') {
        const colors = new Set(group.children.map(child => {
          assert.ok('material' in child && child.material instanceof MeshStandardMaterial)
          return child.material.color.getHex()
        }))
        assert.ok(colors.size >= 4, kind + ' has distinct surface colors')
      }
      const bounds = new Box3().setFromObject(group)
      assert.ok(bounds.getSize(new Vector3()).y > .5)
      assert.ok(Math.abs(bounds.min.y) < .0001, kind + ' sits on the floor')
    }
  } finally {
    disposeDirectorScene(stage)
  }
})

test('moving an elevated or sunken asset grounds the whole scaled model while Y permits lifting it', () => {
  for (const { kind } of DIRECTOR_ASSETS) {
    for (const scale of [.1, 1, 2.5, 5]) {
      const asset = { kind, scale }
      const floor = directorAssetFloorOffset(kind) * scale
      assert.equal(directorSnapHeight(asset, -3, 'horizontal'), floor)
      assert.equal(directorSnapHeight(asset, 8, 'horizontal'), floor)
      assert.equal(directorSnapHeight(asset, -3, 'vertical'), floor)
      assert.equal(directorSnapHeight(asset, floor + .03, 'vertical'), floor)
      assert.equal(directorSnapHeight(asset, floor + .25, 'vertical'), floor + .25)
    }
  }
  assert.equal(directorSnapHeight({ kind: 'box' }, 5, 'horizontal'), .7)
  assert.equal(directorSnapHeight({ kind: 'sphere', scale: 2 }, 0, 'horizontal'), 1.5)
  assert.equal(directorSnapHeight({ kind: 'cylinder', scale: 2 }, 0, 'horizontal'), 1.65)
  assert.equal(directorSnapHeight({ kind: 'person', scale: 2 }, 5, 'horizontal'), 0)
})

test('director sets use metres and place new objects clear of scaled, rotated objects', () => {
  const stage = createDirectorScene()
  const groups = []
  try {
    for (const kind of ['person', 'car', 'person-child', 'bus', 'house', 'bench'] as const) {
      const model = makeDirectorMesh({ id: kind, kind, position: [0, 0, 0] })
      stage.add(model)
      const size = new Box3().setFromObject(model).getSize(new Vector3())
      if (kind === 'person') assert.ok(Math.abs(size.y - 1.75) < .03)
      if (kind === 'car') assert.ok(Math.abs(size.x - 4.45) < .1 && Math.abs(size.y - 1.46) < .08)
      if (kind === 'person-child') assert.ok(Math.abs(size.y - 1.23) < .03)
      model.position.fromArray(placeDirectorAsset(model, groups))
      const bounds = new Box3().setFromObject(model)
      assert.ok(groups.every(other => !bounds.intersectsBox(new Box3().setFromObject(other))))
      model.rotation.y = .27
      model.scale.setScalar(1.24)
      groups.push(model)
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

test('director compositions retain their frame, floor, rotation and scale through storage and rendering', () => {
  const parsed = readDirectorScene(JSON.stringify(scene({
    aspect: '3:4', grid: false,
    objects: [{ id: 'lead', kind: 'car', position: [4, 0, 1], yaw: 90, scale: 1.5 }],
  })))
  assert.deepEqual(DIRECTOR_FRAME_SIZES[parsed.aspect!], [840, 1120])
  const stage = createDirectorScene(parsed.grid)
  try {
    assert.equal(stage.getObjectByName('director-floor-grid')?.visible, false)
    const car = makeDirectorMesh(parsed.objects[0]!)
    stage.add(car)
    assert.equal(car.rotation.y, Math.PI / 2)
    assert.deepEqual(car.scale.toArray(), [1.5, 1.5, 1.5])
    assert.deepEqual(car.position.toArray(), [4, 0, 1])
  } finally {
    disposeDirectorScene(stage)
  }
  assert.equal(directorAspect('adaptive'), '16:9')
  assert.equal(directorAspect('toString'), '16:9')
  assert.equal(directorAspect('9:16'), '9:16')
})

test('framing presets target the subject and compensate for a narrower output', () => {
  const bounds = new Box3(new Vector3(2, 0, 1), new Vector3(6, 2, 3))
  const frame = (name: DirectorFraming, ratio = 16 / 9) => frameDirectorSubject(DEFAULT_DIRECTOR_POSE, bounds, ratio, name)
  const distance = (pose: DirectorPose) => new Vector3(...pose.position).distanceTo(new Vector3(...pose.target))
  assert.deepEqual(frame('full').target, [4, 1, 2])
  assert.ok(distance(frame('full', 9 / 16)) > distance(frame('full')))
  assert.ok(frame('close').target[1] > frame('medium').target[1])
  assert.ok(frame('low').position[1] < frame('full').position[1])
  assert.ok(frame('high').position[1] > frame('full').position[1])
  assert.ok(distance(frame('wide')) > distance(frame('full')))
  assert.ok(parseDirectorScene(scene({ pose: frame('overhead') })))
})

test('camera moves bake editable keys without changing actor motion or adding tracks to still assets', () => {
  const pose: DirectorPose = { position: [0, 1, 6], target: [0, 1, 0], fov: 40 }
  const source = scene({
    pose, objects: [...scene().objects, { id: 'fixed', kind: 'tree', position: [6, 0, 4] }],
    keyframes: [
      { time: .3, pose, objects: { 'person-stable-id': [1, 0, 0] } },
      { time: 3.4, pose, objects: { 'person-stable-id': [5, 1, 0] } },
    ],
  })
  const before = JSON.stringify(source)
  const apply = (move: DirectorMotion) => parseDirectorScene(directorCameraMove(source, pose, move))!
  for (const move of ['push', 'pull', 'truck-left', 'truck-right', 'crane', 'orbit-left', 'orbit-right'] as const) {
    const state = apply(move)
    assert.deepEqual(state.start, pose)
    assert.notDeepEqual(state.end, pose)
    assert.ok(state.keyframes!.every(frame => !Object.hasOwn(frame.objects, 'fixed')))
    for (const t of [0, .2, .3, .8, 2.25, 3.4, 3.9]) {
      const actual = sampleDirectorAnimation(state, t).objects['person-stable-id']!
      const expected = sampleDirectorAnimation(source, t).objects['person-stable-id']!
      assert.ok(new Vector3(...actual).distanceTo(new Vector3(...expected)) < 1e-9)
    }
  }
  assert.ok(apply('push').end!.position[2] < 6 && apply('pull').end!.position[2] > 6)
  assert.ok(apply('crane').end!.position[1] > 1)
  assert.ok(apply('truck-left').end!.target[0] < 0 && apply('truck-right').end!.target[0] > 0)
  const orbit = apply('orbit-left')
  assert.equal(orbit.keyframes!.length, apply('orbit-right').keyframes!.length)
  assert.ok(orbit.keyframes!.every(frame => Math.abs(Math.hypot(frame.pose.position[0], frame.pose.position[2]) - 6) < 1e-9))
  assert.equal(JSON.stringify(source), before)
})
