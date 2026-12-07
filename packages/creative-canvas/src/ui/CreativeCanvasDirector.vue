<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AmbientLight, BoxGeometry, Color, CylinderGeometry, DirectionalLight, GridHelper, Mesh,
  MeshStandardMaterial, PerspectiveCamera, Scene, SphereGeometry, Vector3, WebGLRenderer
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { useCanvasHost } from '../host-ui'

type XYZ = [number, number, number]
type Primitive = 'box' | 'sphere' | 'cylinder'
type DirectorObject = { id: string; kind: Primitive; position: XYZ }
type Pose = { position: XYZ; target: XYZ; fov: number }
type DirectorState = { objects: DirectorObject[]; pose: Pose; start?: Pose; end?: Pose }

const props = defineProps<{ initialState?: string }>()
const emit = defineEmits<{
  (event: 'close'): void
  (event: 'save', state: string): void
  (event: 'capture', image: Blob, state: string): void
}>()
const { locale } = useI18n()
const { ui: { UiButton } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const fallbackPose: Pose = { position: [5, 4, 7], target: [0, 0.6, 0], fov: 42 }
const primitives: Primitive[] = ['box', 'sphere', 'cylinder']
const host = ref<HTMLDivElement | null>(null)
const error = ref('')
const playing = ref(false)
const activeObject = ref('')
const initial = restoreState(props.initialState)
const objects = ref(initial.objects)
const start = ref(initial.start)
const end = ref(initial.end)
const fov = ref(initial.pose.fov)
const position = ref<XYZ>([0, 0, 0])
const scene = new Scene()
const camera = new PerspectiveCamera(initial.pose.fov, 1, 0.1, 200)
const meshes = new Map<string, Mesh>()
let renderer: WebGLRenderer | undefined
let controls: OrbitControls | undefined
let observer: ResizeObserver | undefined
let animation = 0

function isVector (value: unknown): value is XYZ {
  return Array.isArray(value) && value.length === 3 && value.every(field => typeof field === 'number' && Number.isFinite(field) && Math.abs(field) <= 100)
}

function isPose (value: Pose | undefined): value is Pose {
  return Boolean(value && isVector(value.position) && isVector(value.target) && value.fov >= 15 && value.fov <= 95)
}

function restoreState (raw?: string): DirectorState {
  try {
    const value = JSON.parse(raw ?? 'null') as DirectorState | null
    if (value && isPose(value.pose) && Array.isArray(value.objects)) {
      return {
        pose: value.pose, start: isPose(value.start) ? value.start : undefined, end: isPose(value.end) ? value.end : undefined,
        objects: value.objects.filter(item => item && typeof item.id === 'string' && primitives.includes(item.kind) && isVector(item.position)).slice(0, 32)
      }
    }
  } catch {
    return { objects: [], pose: fallbackPose }
  }
  return { objects: [], pose: fallbackPose }
}

function pose (): Pose {
  return { position: camera.position.toArray(), target: controls?.target.toArray() ?? fallbackPose.target, fov: camera.fov }
}

function state () {
  return JSON.stringify({ objects: objects.value, pose: pose(), start: start.value, end: end.value })
}

function setPose (value: Pose) {
  camera.position.fromArray(value.position)
  camera.fov = value.fov
  fov.value = value.fov
  camera.updateProjectionMatrix()
  controls?.target.fromArray(value.target)
  controls?.update()
  render()
}

function render () {
  if (renderer) renderer.render(scene, camera)
}

function resize () {
  const width = host.value?.clientWidth
  const height = host.value?.clientHeight
  if (!width || !height) return
  renderer?.setSize(width, height)
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  render()
}

function makeMesh (object: DirectorObject) {
  const geometry = object.kind === 'box' ? new BoxGeometry(1.4, 1.4, 1.4)
    : object.kind === 'sphere' ? new SphereGeometry(.75, 24, 16) : new CylinderGeometry(.62, .8, 1.65, 24)
  const color = object.kind === 'box' ? '#788dc3' : object.kind === 'sphere' ? '#cb9d78' : '#82a5a3'
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ color, roughness: 0.8 }))
  mesh.position.fromArray(object.position)
  scene.add(mesh)
  meshes.set(object.id, mesh)
}

function add (kind: Primitive) {
  if (objects.value.length >= 32) return
  const object: DirectorObject = { id: crypto.randomUUID(), kind, position: [objects.value.length % 5, .85, -Math.floor(objects.value.length / 5) * 2] }
  objects.value.push(object)
  makeMesh(object)
  choose(object.id)
  render()
}

function choose (id: string) {
  activeObject.value = id
  position.value = [...(objects.value.find(item => item.id === id)?.position ?? [0, 0, 0])] as XYZ
}

function move () {
  const object = objects.value.find(item => item.id === activeObject.value)
  if (!object || !isVector(position.value)) return
  object.position = [...position.value]
  meshes.get(object.id)?.position.fromArray(object.position)
  render()
}

function remove () {
  const mesh = meshes.get(activeObject.value)
  if (!mesh) return
  scene.remove(mesh)
  mesh.geometry.dispose()
  if (mesh.material instanceof MeshStandardMaterial) mesh.material.dispose()
  meshes.delete(activeObject.value)
  objects.value = objects.value.filter(item => item.id !== activeObject.value)
  choose(objects.value[0]?.id ?? '')
  render()
}

function changeFov () {
  camera.fov = fov.value
  camera.updateProjectionMatrix()
  render()
}

function play () {
  const first = start.value
  const last = end.value
  if (!first || !last || !controls || playing.value) return
  const begin = performance.now()
  const fromPosition = new Vector3(...first.position)
  const toPosition = new Vector3(...last.position)
  const fromTarget = new Vector3(...first.target)
  const toTarget = new Vector3(...last.target)
  playing.value = true
  controls.enabled = false
  function tick (time: number) {
    const amount = Math.min(1, (time - begin) / 3000)
    const eased = amount * amount * (3 - 2 * amount)
    setPose({ position: fromPosition.clone().lerp(toPosition, eased).toArray(), target: fromTarget.clone().lerp(toTarget, eased).toArray(), fov: first!.fov + (last!.fov - first!.fov) * eased })
    if (amount < 1) animation = requestAnimationFrame(tick)
    else {
      playing.value = false
      if (controls) controls.enabled = true
    }
  }
  animation = requestAnimationFrame(tick)
}

function capture () {
  if (!renderer || playing.value) return
  render()
  renderer.domElement.toBlob(blob => { if (blob) emit('capture', blob, state()) }, 'image/png')
}

onMounted(async () => {
  await nextTick()
  if (!host.value) return
  try {
    renderer = new WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(Math.min(1.5, devicePixelRatio))
    host.value.append(renderer.domElement)
    scene.background = new Color('#171e29')
    scene.add(new GridHelper(24, 24, '#647794', '#354155'))
    scene.add(new AmbientLight('#bdcce5', 1.1))
    const key = new DirectionalLight('#ffffff', 2.3)
    key.position.set(2, 6, 5)
    scene.add(key)
    controls = new OrbitControls(camera, renderer.domElement)
    controls.maxDistance = 70
    controls.addEventListener('change', render)
    for (const object of objects.value) makeMesh(object)
    choose(objects.value[0]?.id ?? '')
    setPose(initial.pose)
    observer = new ResizeObserver(resize)
    observer.observe(host.value)
    resize()
  } catch {
    error.value = say('当前设备无法开启 WebGL 2 导演视口。', 'This device could not start the WebGL 2 director viewport.')
  }
})

onUnmounted(() => {
  observer?.disconnect()
  cancelAnimationFrame(animation)
  controls?.dispose()
  scene.traverse(object => {
    if (!(object instanceof Mesh || object instanceof GridHelper)) return
    object.geometry.dispose()
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) material.dispose()
  })
  renderer?.dispose()
})
</script>

<template>
  <div class="director-backdrop" @click.self="emit('close')">
    <section class="director-dialog" role="dialog" aria-modal="true" :aria-label="say('导演构图', 'Director shot')" @keydown.esc="emit('close')">
      <header>
        <strong>{{ say('导演构图', 'Director shot') }}</strong>
        <UiButton size="sm" variant="ghost" :aria-label="say('关闭', 'Close')" @click="emit('close')">×</UiButton>
      </header>
      <div ref="host" class="director-viewport"><p v-if="error" role="alert">{{ error }}</p></div>
      <div v-if="!error" class="director-tools">
        <UiButton variant="secondary" size="sm" @click="add('box')">{{ say('方块', 'Box') }}</UiButton>
        <UiButton variant="secondary" size="sm" @click="add('sphere')">{{ say('球体', 'Sphere') }}</UiButton>
        <UiButton variant="secondary" size="sm" @click="add('cylinder')">{{ say('圆柱', 'Cylinder') }}</UiButton>
        <select v-if="objects.length" :value="activeObject" :aria-label="say('物体', 'Object')" @change="choose(($event.target as HTMLSelectElement).value)">
          <option v-for="(object, index) in objects" :key="object.id" :value="object.id">{{ index + 1 }} · {{ object.kind }}</option>
        </select>
        <template v-if="activeObject">
          <label v-for="(axis, index) in ['X', 'Y', 'Z']" :key="axis">{{ axis }} <input v-model.number="position[index]" type="number" min="-100" max="100" step="0.25" @change="move"></label>
          <UiButton size="sm" variant="ghost" @click="remove">{{ say('移除物体', 'Remove object') }}</UiButton>
        </template>
      </div>
      <div v-if="!error" class="director-tools director-camera">
        <label>{{ say('视野', 'FOV') }} <input v-model.number="fov" type="range" min="15" max="95" :disabled="playing" @input="changeFov"></label>
        <UiButton size="sm" variant="ghost" :disabled="playing" @click="start = pose()">{{ say('设为起始镜头', 'Set start') }}{{ start ? ' ✓' : '' }}</UiButton>
        <UiButton size="sm" variant="ghost" :disabled="playing" @click="end = pose()">{{ say('设为结束镜头', 'Set end') }}{{ end ? ' ✓' : '' }}</UiButton>
        <UiButton size="sm" variant="ghost" :disabled="!start || !end || playing" @click="play">{{ say('预览运镜', 'Preview move') }}</UiButton>
        <UiButton size="sm" variant="secondary" :disabled="playing" @click="capture">{{ say('截图到画布', 'Capture to canvas') }}</UiButton>
        <UiButton size="sm" variant="default" :disabled="playing" @click="emit('save', state())">{{ say('保存构图', 'Save shot') }}</UiButton>
      </div>
    </section>
  </div>
</template>

<style scoped>
.director-backdrop { position: fixed; z-index: 95; inset: 0; display: grid; place-items: center; padding: 18px; background: rgb(5 9 18 / .38); }
.director-dialog { width: min(850px, 100%); max-height: 94vh; overflow: auto; display: grid; gap: 10px; padding: 14px; border-radius: var(--ui-radius-panel); background: var(--ui-surface); box-shadow: var(--ui-shadow-floating); }
.director-dialog header, .director-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.director-dialog header { justify-content: space-between; }
.director-viewport { height: clamp(200px, 49vh, 455px); overflow: hidden; border-radius: var(--ui-radius-sm); background: var(--ui-field); }
.director-viewport p { padding: 15px; }
.director-tools label { display: flex; align-items: center; gap: 4px; font-size: 12px; }
.director-tools input[type='number'] { width: 58px; }
.director-tools :is(select, input[type='number']) { padding: 4px 5px; color: var(--ui-ink); background: var(--ui-field); border: 1px solid var(--ui-stroke); border-radius: 6px; }
.director-camera { padding-top: 7px; border-top: 1px solid var(--ui-stroke); }
</style>
