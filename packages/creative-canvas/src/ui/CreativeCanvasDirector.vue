<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Group, Mesh, PerspectiveCamera, Plane, Raycaster, Vector2, Vector3, WebGLRenderer,
} from 'three'
import type { Object3D } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TransformControls } from 'three/addons/controls/TransformControls.js'
import {
  DEFAULT_DIRECTOR_DURATION_SECONDS, DEFAULT_DIRECTOR_LIGHTING, DIRECTOR_FRAMES, isVector,
  MAX_DIRECTOR_DURATION_SECONDS, MAX_DIRECTOR_KEYFRAMES, MAX_DIRECTOR_OBJECTS, MAX_DIRECTOR_STATE_LENGTH,
  parseDirectorScene, readDirectorScene, sampleDirectorAnimation,
} from '../director-scene'
import type { DirectorFrame, DirectorKeyframe, DirectorLighting, DirectorObject, DirectorPose, DirectorState, Primitive, XYZ } from '../director-scene'
import { DIRECTOR_ASSETS, directorAssetFloorOffset } from '../director-assets'
import { applyDirectorLighting, createDirectorScene, disposeDirectorScene, makeDirectorMesh, renderDirectorAnimation, renderDirectorFrame } from '../director-render'
import { useCanvasHost } from '../host-ui'

const props = defineProps<{ initialState?: string; title?: string }>()
const emit = defineEmits<{
  (event: 'close'): void
  (event: 'save', state: string): void
  (event: 'capture', image: Blob, state: string, frame?: DirectorFrame): void
  (event: 'capture-video', video: Blob, state: string): void
}>()

const { locale } = useI18n()
const { ui: { UiButton, UiDialogFrame, UiDialogSurface, UiInput, UiNativeSelect } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const heading = computed(() => props.title?.trim() || say('导演构图', 'Director shot'))
const categoryLabels = computed<Record<string, string>>(() => ({
  people: say('人物', 'People'), vehicles: say('车辆', 'Vehicles'), buildings: say('建筑', 'Buildings'),
  trees: say('树木', 'Trees'), primitives: say('基础几何', 'Primitives'), props: say('常用物品', 'Props'),
}))
const assetLabel = (kind: Primitive) => {
  const asset = assetMap.get(kind)
  return asset ? (locale.value.startsWith('zh') ? asset.zh : asset.en) : kind
}
const assetMap = new Map(DIRECTOR_ASSETS.map(asset => [asset.kind, asset]))
const assetsByCategory = computed(() => [...new Set(DIRECTOR_ASSETS.map(asset => asset.category))].map(category => ({
  category,
  label: categoryLabels.value[category] ?? category,
  items: DIRECTOR_ASSETS.filter(asset => asset.category === category),
})))
const frameLabels = computed<Record<DirectorFrame, string>>(() => ({
  current: say('当前画面', 'Current view'), start: say('首帧', 'First frame'), end: say('尾帧', 'Last frame'),
}))
const lightFields = [
  { key: 'ambient', zh: '环境光', en: 'Ambient', max: 2.5 },
  { key: 'key', zh: '主光', en: 'Key light', max: 5 },
  { key: 'halo', zh: '光晕', en: 'Halo', max: 1 },
] as const
const initial = readDirectorScene(props.initialState)
const objects = ref<DirectorObject[]>(initial.objects)
const basePose = ref<DirectorPose>(initial.pose)
const fov = ref(initial.pose.fov)
const start = ref<DirectorPose | undefined>(initial.start)
const end = ref<DirectorPose | undefined>(initial.end)
const lighting = ref<DirectorLighting>({ ...(initial.lighting ?? DEFAULT_DIRECTOR_LIGHTING) })
const keyframes = ref<DirectorKeyframe[]>(initial.keyframes ?? [])
const duration = ref(initial.duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS)
const timelineTime = ref(0)
const editingTimeline = ref(false)
const host = ref<HTMLDivElement | null>(null)
const viewportError = ref('')
const actionError = ref('')
const activeObject = ref('')
const position = ref<XYZ>([0, 0, 0])
const playing = ref(false)
const capturing = ref<'frame' | 'video' | null>(null)
const exportProgress = ref(0)
const previewVideoUrl = ref('')
const previewVideoState = ref<'loading' | 'ready' | 'playing' | 'error'>('loading')
const captureFrame = ref<DirectorFrame>('current')
const scene = createDirectorScene()
const camera = new PerspectiveCamera(initial.pose.fov, 1, 0.1, 200)
const raycaster = new Raycaster()
const pointerNdc = new Vector2()
const dragPlane = new Plane(new Vector3(0, 1, 0))
const planeHit = new Vector3()
const meshes = new Map<string, Group>()
type ViewportDrag = { pointerId: number } & ({ kind: 'axis' } | { kind: 'ground'; id: string; offset: Vector3 })
let renderer: WebGLRenderer | undefined
let controls: OrbitControls | undefined
let transform: TransformControls | undefined
let observer: ResizeObserver | undefined
let animation = 0
const objectAnimations = new Set<number>()
let viewportDrag: ViewportDrag | undefined
let closing = false
let exportController: AbortController | undefined
let lastExportedState: string | undefined
let sceneRevision = 0

const cameraBusy = computed(() => playing.value || capturing.value !== null)
const selectedObject = computed(() => objects.value.find(object => object.id === activeObject.value))
const canPlay = computed(() => keyframes.value.length > 0 || Boolean(start.value && end.value))
const previewVideoFeedback = computed(() => previewVideoState.value === 'error'
  ? say('WebM 成片无法播放，请检查本机视频解码支持。', 'The WebM preview could not play. Check local video decoder support.')
  : previewVideoState.value === 'playing'
    ? say('正在播放 WebM 成片。', 'Playing the WebM preview.')
    : previewVideoState.value === 'ready'
      ? say('成片已就绪，可在此播放或在画布中预览。', 'The video is ready to play here or in the canvas.')
      : say('正在准备 WebM 成片预览。', 'Preparing the WebM video preview.'))
const replacingFrame = computed(() => keyframes.value.some(frame => sameTime(frame.time, timelineTime.value)))
const keyframeLimit = computed(() => keyframes.value.length >= MAX_DIRECTOR_KEYFRAMES && !replacingFrame.value)
const minimumDuration = computed(() => Math.max(.25, keyframes.value.at(-1)?.time ?? 0))

const sameTime = (first: number, second: number) => Math.abs(first - second) < .01
const canCapture = (frame: DirectorFrame) => frame === 'current' || Boolean((frame === 'start' ? start.value : end.value) || keyframes.value.length)

watch(() => props.initialState, value => {
  if (value === lastExportedState && value !== undefined) return
  lastExportedState = undefined
  sceneRevision += 1
  exportController?.abort()
  stopPlayback()
  finishDrag()
  const next = readDirectorScene(value)
  objects.value = next.objects
  basePose.value = next.pose
  start.value = next.start
  end.value = next.end
  lighting.value = { ...(next.lighting ?? DEFAULT_DIRECTOR_LIGHTING) }
  keyframes.value = next.keyframes ?? []
  duration.value = next.duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS
  if (!canCapture(captureFrame.value)) captureFrame.value = 'current'
  if (!selectedObject.value) activeObject.value = ''
  resetView()
})

watch(lighting, value => {
  applyDirectorLighting(scene, value)
  render()
}, { deep: true })

function snapshot (): DirectorState {
  return {
    objects: objects.value.map(object => ({ ...object, position: [...object.position] as XYZ })),
    pose: basePose.value,
    ...(start.value ? { start: { ...start.value } } : {}),
    ...(end.value ? { end: { ...end.value } } : {}),
    lighting: { ...lighting.value },
    keyframes: [...keyframes.value],
    duration: duration.value,
  }
}

function serializeState (state = snapshot()) {
  if (!parseDirectorScene(state)) return undefined
  const serialized = JSON.stringify(state)
  return serialized.length <= MAX_DIRECTOR_STATE_LENGTH ? serialized : undefined
}

function currentPose (): DirectorPose {
  if (!controls) return basePose.value
  return {
    position: camera.position.toArray(),
    target: controls.target.toArray(),
    fov: camera.fov,
  }
}

function setPose (value: DirectorPose) {
  fov.value = value.fov
  camera.position.fromArray(value.position)
  camera.fov = value.fov
  camera.updateProjectionMatrix()
  if (controls) {
    controls.target.fromArray(value.target)
    controls.update()
  } else camera.lookAt(...value.target)
}

function onOrbitChange () {
  if (!editingTimeline.value) basePose.value = currentPose()
  render()
}

function render () {
  if (renderer && !closing) renderer.render(scene, camera)
}

function resize () {
  const width = host.value?.clientWidth ?? 0
  const height = host.value?.clientHeight ?? 0
  if (!renderer || !width || !height) return
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1))
  renderer.setSize(width, height)
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  render()
}

function addMesh (object: DirectorObject) {
  const group = makeDirectorMesh(object)
  group.userData.directorObjectKind = object.kind
  scene.add(group)
  meshes.set(object.id, group)
}

function syncSceneObjects () {
  if (!renderer) return
  const present = new Map(objects.value.map(object => [object.id, object.kind]))
  for (const [id, group] of meshes) {
    if (present.get(id) === group.userData.kind) continue
    if (id === activeObject.value) transform?.detach()
    scene.remove(group)
    group.traverse(child => {
      if (!(child instanceof Mesh)) return
      child.geometry.dispose()
      for (const material of Array.isArray(child.material) ? child.material : [child.material]) material.dispose()
    })
    meshes.delete(id)
  }
  for (const object of objects.value) {
    const group = meshes.get(object.id)
    if (group) group.position.fromArray(object.position)
    else addMesh(object)
  }
  attachSelected()
  render()
}

function attachSelected () {
  const group = meshes.get(activeObject.value)
  if (transform) {
    if (group) transform.attach(group)
    else transform.detach()
  }
  refreshPosition()
  render()
}

function refreshPosition () {
  position.value = meshes.get(activeObject.value)?.position.toArray() ?? [0, 0, 0]
}

function add (kind: Primitive) {
  if (!renderer || objects.value.length >= MAX_DIRECTOR_OBJECTS || cameraBusy.value) return
  const place = objects.value.length
  const object: DirectorObject = {
    id: crypto.randomUUID(), kind,
    position: [place === 0 ? 0 : (place % 5 - 2) * 1.8, directorAssetFloorOffset(kind), -Math.floor(place / 5) * 2.4],
  }
  objects.value.push(object)
  addMesh(object)
  const group = meshes.get(object.id)
  if (group) animateObjectAddition(group)
  choose(object.id)
}

function animateObjectAddition (group: Group) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const began = performance.now()
  group.scale.setScalar(.02)
  const tick = (now: number, id: number) => {
    objectAnimations.delete(id)
    if (!renderer || closing || !group.parent) return
    const progress = Math.min(1, (now - began) / 240)
    group.scale.setScalar(Math.max(.02, 1 + 2.7 * (progress - 1) ** 3 + 1.7 * (progress - 1) ** 2))
    render()
    if (progress < 1) {
      const next = requestAnimationFrame(time => tick(time, next))
      objectAnimations.add(next)
    }
  }
  const initial = requestAnimationFrame(time => tick(time, initial))
  objectAnimations.add(initial)
}

function choose (id: string) {
  activeObject.value = objects.value.some(object => object.id === id) ? id : ''
  attachSelected()
}

function updateObjectPosition (id: string, value: XYZ) {
  if (!isVector(value)) return
  const object = objects.value.find(item => item.id === id)
  const group = meshes.get(id)
  if (!object || !group) return
  if (!editingTimeline.value) object.position = [...value]
  group.position.fromArray(value)
  if (id === activeObject.value) refreshPosition()
  render()
}

function move () {
  if (cameraBusy.value || !activeObject.value) return
  if (!isVector(position.value)) { refreshPosition(); return }
  updateObjectPosition(activeObject.value, [...position.value])
}

function remove () {
  const id = activeObject.value
  if (cameraBusy.value || !id) return
  transform?.detach()
  objects.value = objects.value.filter(object => object.id !== id)
  keyframes.value = keyframes.value.map(frame => {
    const locations = { ...frame.objects }
    delete locations[id]
    return { ...frame, objects: locations }
  })
  activeObject.value = ''
  syncSceneObjects()
  if (editingTimeline.value) applySample(snapshot(), timelineTime.value)
}

function changeFov () {
  camera.fov = fov.value
  camera.updateProjectionMatrix()
  onOrbitChange()
}

function setPoseFrame (frame: 'start' | 'end') {
  const value = currentPose()
  if (!parseDirectorScene({ objects: [], pose: value })) {
    actionError.value = say('镜头超出有效范围。', 'Camera is outside the supported range.')
    return
  }
  if (frame === 'start') start.value = value
  else end.value = value
  actionError.value = ''
}

function captureKeyframe () {
  if (cameraBusy.value || keyframeLimit.value) return
  const time = Math.max(0, Math.min(duration.value, Math.round(timelineTime.value * 100) / 100))
  const frame: DirectorKeyframe = {
    time,
    pose: currentPose(),
    objects: Object.fromEntries(objects.value.map(object => [object.id, meshes.get(object.id)?.position.toArray() ?? object.position])),
  }
  const next = [...keyframes.value.filter(item => !sameTime(item.time, time)), frame].sort((first, last) => first.time - last.time)
  if (!serializeState({ ...snapshot(), keyframes: next })) {
    actionError.value = say('关键帧内容超出有效范围。', 'This keyframe exceeds supported limits.')
    return
  }
  keyframes.value = next
  timelineTime.value = time
  actionError.value = ''
}

function removeKeyframe (time: number) {
  keyframes.value = keyframes.value.filter(frame => frame.time !== time)
  if (!canCapture(captureFrame.value)) captureFrame.value = 'current'
  if (editingTimeline.value) applySample(snapshot(), timelineTime.value)
}

function changeDuration (event: Event) {
  const input = event.target as HTMLInputElement
  const next = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : duration.value
  duration.value = Math.min(MAX_DIRECTOR_DURATION_SECONDS, Math.max(minimumDuration.value, next))
  input.value = String(duration.value)
  if (editingTimeline.value) setTimelineTime(timelineTime.value)
}

function setTimelineTime (raw: number | string) {
  if (cameraBusy.value) return
  const time = Math.max(0, Math.min(duration.value, Number(raw) || 0))
  timelineTime.value = time
  editingTimeline.value = true
  applySample(snapshot(), time)
}

function applySample (state: DirectorState, time: number) {
  const sample = sampleDirectorAnimation(state, time)
  for (const object of state.objects) meshes.get(object.id)?.position.fromArray(sample.objects[object.id] ?? object.position)
  setPose(sample.pose)
  refreshPosition()
  render()
}

function resetView () {
  timelineTime.value = 0
  editingTimeline.value = false
  setPose(basePose.value)
  syncSceneObjects()
}

function syncControls () {
  if (controls) controls.enabled = !cameraBusy.value && !viewportDrag
  if (transform) transform.enabled = !cameraBusy.value
}

function stopPlayback () {
  if (animation) cancelAnimationFrame(animation)
  animation = 0
  playing.value = false
  syncControls()
}

function play () {
  if (!renderer || cameraBusy.value || !canPlay.value) return
  const state = snapshot()
  const begin = performance.now()
  const offset = timelineTime.value >= duration.value ? 0 : timelineTime.value
  finishDrag()
  editingTimeline.value = true
  playing.value = true
  syncControls()
  const tick = (now: number) => {
    if (closing || !playing.value) return
    const time = Math.min(duration.value, offset + (now - begin) / 1000)
    timelineTime.value = time
    applySample(state, time)
    if (time >= duration.value) stopPlayback()
    else animation = requestAnimationFrame(tick)
  }
  animation = requestAnimationFrame(tick)
}

async function capture () {
  const frame = captureFrame.value
  if (!renderer || cameraBusy.value || closing || !canCapture(frame)) return
  const revision = sceneRevision
  const state = snapshot()
  const value = serializeState(state)
  const shot = frame === 'current' ? serializeState({
    ...state,
    pose: currentPose(),
    objects: state.objects.map(object => ({ ...object, position: meshes.get(object.id)?.position.toArray() ?? object.position })),
    keyframes: [],
  }) : value
  if (!value || !shot) return showInvalidScene()
  finishDrag()
  capturing.value = 'frame'
  actionError.value = ''
  syncControls()
  try {
    const image = await renderDirectorFrame(shot, frame)
    if (renderer && !closing && revision === sceneRevision) {
      lastExportedState = value
      emit('capture', image, value, frame)
    }
  } catch {
    if (renderer && !closing && revision === sceneRevision) actionError.value = say('无法生成截图，请重试。', 'Could not capture the frame. Try again.')
  } finally {
    capturing.value = null
    syncControls()
  }
}

async function captureVideo () {
  if (!renderer || cameraBusy.value || closing || !canPlay.value) return
  const value = serializeState()
  if (!value) return showInvalidScene()
  finishDrag()
  const controller = new AbortController()
  exportController = controller
  capturing.value = 'video'
  exportProgress.value = 0
  actionError.value = ''
  syncControls()
  try {
    const video = await renderDirectorAnimation(value, {
      signal: controller.signal,
      onProgress: progress => { exportProgress.value = progress },
    })
    if (renderer && !closing && !controller.signal.aborted) {
      lastExportedState = value
      if (previewVideoUrl.value) URL.revokeObjectURL(previewVideoUrl.value)
      previewVideoState.value = 'loading'
      previewVideoUrl.value = URL.createObjectURL(video)
      emit('capture-video', video, value)
    }
  } catch {
    if (!closing && !controller.signal.aborted) actionError.value = say('无法导出 WebM 动画，请检查此设备的视频录制支持后重试。', 'Could not export a WebM animation. Check video recording support on this device and try again.')
  } finally {
    capturing.value = null
    exportController = undefined
    syncControls()
  }
}

function setPreviewVideoReady () {
  previewVideoState.value = 'ready'
}

function setPreviewVideoPlaying () {
  previewVideoState.value = 'playing'
}

function setPreviewVideoPaused (event: Event) {
  if (previewVideoState.value !== 'error' && !(event.target as HTMLVideoElement).ended) previewVideoState.value = 'ready'
}

function setPreviewVideoError () {
  previewVideoState.value = 'error'
}

function showInvalidScene () {
  actionError.value = say('场景超出支持的范围或大小。', 'The scene exceeds the supported range or size.')
}

function save () {
  if (cameraBusy.value || closing) return
  const value = serializeState()
  if (!value) return showInvalidScene()
  emit('save', value)
}

function close () {
  closing = true
  exportController?.abort()
  emit('close')
}

function ndcPointer (event: PointerEvent, canvas: HTMLCanvasElement): PointerEvent {
  const rect = canvas.getBoundingClientRect()
  pointerNdc.set(
    (event.clientX - rect.left) / rect.width * 2 - 1,
    -((event.clientY - rect.top) / rect.height) * 2 + 1,
  )
  return { x: pointerNdc.x, y: pointerNdc.y, button: event.button } as PointerEvent
}

function objectAt () {
  raycaster.setFromCamera(pointerNdc, camera)
  let object: Object3D | undefined = raycaster.intersectObjects([...meshes.values()], true)[0]?.object
  while (object) {
    if (typeof object.userData.directorObjectId === 'string') return object.userData.directorObjectId as string
    object = object.parent ?? undefined
  }
}

function beginDrag (event: PointerEvent, canvas: HTMLCanvasElement, drag: ViewportDrag) {
  viewportDrag = drag
  syncControls()
  event.preventDefault()
  event.stopImmediatePropagation()
  canvas.setPointerCapture(event.pointerId)
}

function handleViewportPointerDown (event: PointerEvent) {
  const canvas = renderer?.domElement
  if (!canvas || cameraBusy.value) return
  if (viewportDrag) { event.stopImmediatePropagation(); return }
  if (!event.isPrimary || event.button !== 0) return
  const pointer = ndcPointer(event, canvas)
  transform?.pointerHover(pointer)
  if (transform?.axis) {
    transform.pointerDown(pointer)
    if (transform.dragging) {
      beginDrag(event, canvas, { kind: 'axis', pointerId: event.pointerId })
      return
    }
  }
  const id = objectAt()
  if (!id) { choose(''); return }
  choose(id)
  const group = meshes.get(id)
  if (!group) return
  dragPlane.constant = -group.position.y
  if (raycaster.ray.intersectPlane(dragPlane, planeHit)) {
    beginDrag(event, canvas, { kind: 'ground', id, pointerId: event.pointerId, offset: group.position.clone().sub(planeHit) })
  } else {
    event.stopImmediatePropagation()
  }
}

function handleViewportPointerMove (event: PointerEvent) {
  const canvas = renderer?.domElement
  if (!canvas || cameraBusy.value) return
  const pointer = ndcPointer(event, canvas)
  if (!viewportDrag) {
    if (!event.buttons) transform?.pointerHover(pointer)
    return
  }
  if (viewportDrag.pointerId !== event.pointerId) return
  if (viewportDrag.kind === 'axis') transform?.pointerMove(pointer)
  else {
    raycaster.setFromCamera(pointerNdc, camera)
    if (!raycaster.ray.intersectPlane(dragPlane, planeHit)) return
    updateObjectPosition(viewportDrag.id, clampedPosition(planeHit.add(viewportDrag.offset)))
  }
}

function clampedPosition (value: Vector3): XYZ {
  return value.toArray().map(axis => Math.max(-100, Math.min(100, axis))) as XYZ
}

function finishDrag (event?: PointerEvent) {
  const drag = viewportDrag
  if (!drag || (event && drag.pointerId !== event.pointerId)) return
  viewportDrag = undefined
  if (drag.kind === 'axis') transform?.pointerUp(null)
  const canvas = renderer?.domElement
  if (canvas?.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId)
  syncControls()
}

function syncTransform () {
  const group = meshes.get(activeObject.value)
  if (group) updateObjectPosition(activeObject.value, clampedPosition(group.position))
}

function onContextLost (event: Event) {
  event.preventDefault()
  viewportError.value = say('WebGL 2 视口连接中断。请关闭后重新打开。', 'The WebGL 2 context was lost. Close and reopen the director.')
  disposeViewport()
}

function disposeViewport () {
  window.removeEventListener('resize', resize)
  observer?.disconnect()
  observer = undefined
  stopPlayback()
  for (const id of objectAnimations) cancelAnimationFrame(id)
  objectAnimations.clear()
  finishDrag()
  exportController?.abort()
  if (transform) {
    transform.removeEventListener('objectChange', syncTransform)
    transform.removeEventListener('change', render)
    scene.remove(transform.getHelper())
    transform.dispose()
  }
  transform = undefined
  controls?.removeEventListener('change', onOrbitChange)
  controls?.dispose()
  controls = undefined
  if (renderer) {
    const canvas = renderer.domElement
    canvas.removeEventListener('webglcontextlost', onContextLost)
    canvas.removeEventListener('pointerdown', handleViewportPointerDown, true)
    canvas.removeEventListener('pointermove', handleViewportPointerMove)
    canvas.removeEventListener('pointerup', finishDrag)
    canvas.removeEventListener('pointercancel', finishDrag)
    canvas.removeEventListener('lostpointercapture', finishDrag)
    renderer.dispose()
    if (!renderer.getContext().isContextLost()) renderer.forceContextLoss()
    canvas.remove()
    renderer = undefined
  }
  disposeDirectorScene(scene)
  scene.clear()
  meshes.clear()
}

onMounted(() => {
  const viewport = host.value
  if (!viewport) return
  try {
    renderer = new WebGLRenderer({ antialias: true })
    const canvas = renderer.domElement
    canvas.addEventListener('webglcontextlost', onContextLost)
    viewport.append(canvas)
    applyDirectorLighting(scene, lighting.value)
    controls = new OrbitControls(camera, canvas)
    controls.minDistance = .15
    controls.maxDistance = 70
    controls.addEventListener('change', onOrbitChange)
    transform = new TransformControls(camera, canvas)
    transform.disconnect()
    canvas.style.touchAction = 'none'
    transform.setMode('translate')
    transform.setSpace('world')
    transform.addEventListener('objectChange', syncTransform)
    transform.addEventListener('change', render)
    scene.add(transform.getHelper())
    resetView()
    canvas.addEventListener('pointerdown', handleViewportPointerDown, true)
    canvas.addEventListener('pointermove', handleViewportPointerMove)
    canvas.addEventListener('pointerup', finishDrag)
    canvas.addEventListener('pointercancel', finishDrag)
    canvas.addEventListener('lostpointercapture', finishDrag)
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(resize)
      observer.observe(viewport)
    }
    window.addEventListener('resize', resize, { passive: true })
    resize()
  } catch {
    viewportError.value = say('无法启动 3D 导演视口。请关闭后重试。', 'The 3D director viewport could not start. Close and try again.')
    disposeViewport()
  }
})

onBeforeUnmount(() => {
  closing = true
  disposeViewport()
  if (previewVideoUrl.value) URL.revokeObjectURL(previewVideoUrl.value)
})
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :open="true" @close="close">
      <template #title>{{ heading }}</template>
      <div class="director-modal-overlay" @click.self="close">
        <UiDialogSurface><section class="director-dialog">
          <div class="director-content">
      <header class="director-header">
        <div class="director-title">
          <strong>{{ heading }}</strong>
          <span class="director-clay-badge">{{ say('白膜预览', 'Clay preview') }}</span>
        </div>
        <UiButton size="sm" variant="ghost" autofocus :aria-label="say('关闭', 'Close')" @click="close">×</UiButton>
      </header>
      <div class="director-workspace" :data-unavailable="Boolean(viewportError)">
        <section class="director-stage" :aria-label="say('3D 构图与时间轴', '3D staging and timeline')">
          <div class="director-viewport-wrap">
            <div ref="host" class="director-viewport">
              <p v-if="viewportError" role="alert">{{ viewportError }}</p>
              <div v-else class="director-mode-badge">{{ activeObject ? say('拖动物件平移，拖动轴向手柄精确放置', 'Drag the asset to move it, or use its axis handles') : say('拖动空白处旋转，右键拖动平移镜头', 'Drag empty space to orbit; right-drag to pan the camera') }}</div>
            </div>
          </div>
          <section v-if="!viewportError" class="director-panel director-timeline" :aria-label="say('动画时间轴', 'Animation timeline')">
            <div class="director-panel-heading"><strong>{{ say('镜头与物体动画', 'Camera and object motion') }}</strong>
              <label class="director-duration">{{ say('时长', 'Duration') }}
                <UiInput as-child><input :value="duration" type="number" min="0.25" :max="MAX_DIRECTOR_DURATION_SECONDS" step="0.25" :disabled="cameraBusy" @change="changeDuration"></UiInput>
                <span>{{ say('秒', 's') }}</span>
              </label>
            </div>
            <div class="director-timeline-controls">
              <UiButton v-if="playing" size="sm" variant="secondary" @click="stopPlayback">{{ say('暂停预览', 'Pause preview') }}</UiButton>
              <UiButton v-else size="sm" variant="secondary" :disabled="cameraBusy || !canPlay" @click="play">{{ say('预览动画', 'Preview animation') }}</UiButton>
              <UiButton size="sm" variant="secondary" :disabled="cameraBusy || keyframeLimit" @click="captureKeyframe">{{ replacingFrame ? say('替换此关键帧', 'Replace keyframe') : say('记录关键帧', 'Record keyframe') }}</UiButton>
              <UiButton size="sm" variant="ghost" :disabled="cameraBusy || !editingTimeline" @click="resetView">{{ say('返回场景视图', 'Return to scene') }}</UiButton>
              <output class="director-current-time">{{ timelineTime.toFixed(2) }}{{ say(' 秒', ' s') }}</output>
            </div>
            <div class="director-timeline-track">
              <UiInput as-child><input type="range" min="0" :max="duration" step="0.01" :value="timelineTime" :disabled="cameraBusy" :aria-label="say('动画时间', 'Animation time')" @input="setTimelineTime(($event.target as HTMLInputElement).value)"></UiInput>
              <UiButton v-for="marker in keyframes" :key="marker.time" as-child variant="custom"><button type="button" class="director-keyframe-marker"
                :style="{ left: `${marker.time / duration * 100}%` }" :title="`${marker.time.toFixed(2)}${say(' 秒关键帧', 's keyframe')}`"
                :disabled="cameraBusy" @click="setTimelineTime(marker.time)">◆</button></UiButton>
            </div>
            <p class="director-timeline-hint">{{ say('在不同时间调整镜头或道具，再记录关键帧。', 'Move the camera or props at different times, then record keyframes.') }}</p>
            <div v-if="keyframes.length" class="director-keyframe-list">
              <div v-for="frame in keyframes" :key="frame.time" class="director-keyframe-chip">
                <UiButton as-child variant="custom"><button type="button" :disabled="cameraBusy" @click="setTimelineTime(frame.time)">{{ frame.time.toFixed(2) }}{{ say(' 秒', 's') }}</button></UiButton>
                <span>{{ Object.keys(frame.objects).length }} {{ say('个物体', 'assets') }}</span>
                <UiButton size="xs" variant="ghost" :disabled="cameraBusy" :aria-label="say('删除关键帧', 'Remove keyframe')" @click="removeKeyframe(frame.time)">×</UiButton>
              </div>
            </div>
            <div class="director-export-actions">
              <div v-if="capturing === 'video'" class="director-export-progress" role="status">
                <span>{{ say('正在导出场景动画', 'Exporting scene animation') }}</span>
                <progress :value="exportProgress" max="1" />
                <UiButton size="xs" variant="ghost" @click="exportController?.abort()">{{ say('取消', 'Cancel') }}</UiButton>
              </div>
              <UiButton v-else size="sm" variant="secondary" :disabled="cameraBusy || !canPlay" @click="captureVideo">{{ say('导出动画视频到画布', 'Export animation video to canvas') }}</UiButton>
            </div>
            <video v-if="previewVideoUrl" class="director-video-preview" :src="previewVideoUrl" controls playsinline preload="metadata"
              :aria-label="say('导演台 WebM 动画预览', 'Director WebM animation preview')"
              @canplay="setPreviewVideoReady" @play="setPreviewVideoPlaying" @pause="setPreviewVideoPaused" @ended="setPreviewVideoReady" @error="setPreviewVideoError" />
            <p v-if="previewVideoUrl" class="director-timeline-hint" role="status">{{ previewVideoFeedback }}</p>
          </section>
        </section>
        <aside v-if="!viewportError" class="director-sidebar" :aria-label="say('场景与镜头设置', 'Scene and camera settings')">
          <section class="director-panel director-scene-panel">
            <div class="director-panel-heading"><strong>{{ say('添加白膜物件', 'Add clay assets') }}</strong><span>{{ objects.length }} / {{ MAX_DIRECTOR_OBJECTS }}</span></div>
            <div v-for="group in assetsByCategory" :key="group.category" class="director-asset-group">
              <span class="director-category-label">{{ group.label }}</span>
              <div class="director-asset-list">
                <UiButton v-for="asset in group.items" :key="asset.kind" :data-asset-kind="asset.kind" variant="secondary" size="xs"
                  :disabled="cameraBusy || objects.length >= MAX_DIRECTOR_OBJECTS" @click="add(asset.kind)">{{ say(asset.zh, asset.en) }}</UiButton>
              </div>
            </div>
          </section>
          <section class="director-panel director-object-panel" :aria-label="say('选中物体与位置', 'Selected asset and transform')">
            <div class="director-panel-heading"><strong>{{ say('场景物件', 'Scene assets') }}</strong></div>
            <div class="director-object-tools">
              <UiNativeSelect v-if="objects.length" as-child><select :value="activeObject" :disabled="cameraBusy" :aria-label="say('选择物体', 'Select asset')" @change="choose(($event.target as HTMLSelectElement).value)">
                <option value="" disabled>{{ say('选择物件', 'Select an asset') }}</option>
                <option v-for="(object, index) in objects" :key="object.id" :value="object.id">{{ index + 1 }} · {{ assetLabel(object.kind) }}</option>
              </select></UiNativeSelect>
              <span v-else class="director-empty-assets">{{ say('添加一个物件以开始布局', 'Add an asset to begin staging') }}</span>
              <UiButton v-if="selectedObject" size="xs" variant="ghost" :disabled="cameraBusy" @click="remove">{{ say('移除', 'Remove') }}</UiButton>
            </div>
            <div v-if="selectedObject" class="director-object-tools">
              <label v-for="(axis, index) in ['X', 'Y', 'Z']" :key="axis" class="director-axis-field">
                <span>{{ axis }}</span>
                <UiInput as-child><input v-model.number="position[index]" type="number" min="-100" max="100" step="0.25" :disabled="cameraBusy" @change="move"></UiInput>
              </label>
            </div>
          </section>
          <section class="director-panel director-lighting" :aria-label="say('布光', 'Lighting')">
            <div class="director-panel-heading"><strong>{{ say('布光与光晕', 'Lighting and halo') }}</strong></div>
            <label v-for="setting in lightFields" :key="setting.key" class="director-light-field">
              <span>{{ say(setting.zh, setting.en) }}</span>
              <UiInput as-child><input v-model.number="lighting[setting.key]" type="range" min="0" :max="setting.max" step="0.05" :disabled="cameraBusy"></UiInput>
              <output>{{ lighting[setting.key].toFixed(2) }}</output>
            </label>
          </section>
          <section class="director-panel director-camera" :aria-label="say('相机控制', 'Camera controls')">
            <div class="director-panel-heading"><strong>{{ say('相机镜头', 'Camera') }}</strong></div>
            <label class="director-light-field">
              <span>{{ say('视野', 'FOV') }}</span><UiInput as-child><input v-model.number="fov" type="range" min="15" max="95" :disabled="cameraBusy" @input="changeFov"></UiInput>
              <output>{{ Math.round(fov) }}°</output>
            </label>
            <div class="director-object-tools">
              <UiButton size="xs" variant="ghost" :disabled="cameraBusy" @click="setPoseFrame('start')">{{ say('设为起始镜头', 'Set start') }}{{ start ? ' ✓' : '' }}</UiButton>
              <UiButton size="xs" variant="ghost" :disabled="cameraBusy" @click="setPoseFrame('end')">{{ say('设为结束镜头', 'Set end') }}{{ end ? ' ✓' : '' }}</UiButton>
            </div>
          </section>
        </aside>
      </div>
      <p v-if="actionError" class="director-error" role="alert">{{ actionError }}</p>
      <footer v-if="!viewportError" class="director-footer">
        <label class="director-frame-select">
          <span>{{ say('截图参考', 'Reference frame') }}</span>
          <UiNativeSelect as-child><select v-model="captureFrame" :disabled="cameraBusy">
            <option v-for="frame in DIRECTOR_FRAMES" :key="frame" :value="frame" :disabled="!canCapture(frame)">{{ frameLabels[frame] }}</option>
          </select></UiNativeSelect>
        </label>
        <UiButton class="director-capture-button" size="sm" variant="secondary" :disabled="cameraBusy || !canCapture(captureFrame)" @click="capture">{{ say('截图到画布', 'Capture to canvas') }}</UiButton>
        <UiButton size="sm" variant="default" :disabled="cameraBusy" @click="save">{{ say('保存导演场景', 'Save director scene') }}</UiButton>
      </footer>
          </div>
        </section></UiDialogSurface>
      </div>
    </UiDialogFrame>
  </Teleport>
</template>

<style scoped>
.director-modal-overlay { position: fixed; z-index: 1000; inset: 0; display: grid; place-items: center; padding: 16px; background: rgb(5 9 18 / .48); }
.director-dialog.ui-dialog-surface[data-slot='dialog-content'][data-state] { width: min(1120px, 100%); max-height: 96vh; margin: 0; overflow: auto; padding: 0; border: 0; border-radius: var(--ui-radius-panel); color: inherit; background: var(--ui-surface); box-shadow: var(--ui-shadow-floating); }
.director-content { display: grid; gap: 10px; padding: 14px; }
.director-header, .director-footer, .director-panel-heading, .director-object-tools, .director-asset-list, .director-timeline-controls, .director-export-actions, .director-keyframe-chip { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.director-header, .director-panel-heading { justify-content: space-between; }
.director-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.director-clay-badge, .director-panel-heading > span, .director-category-label, .director-empty-assets, .director-timeline-hint { color: var(--ui-muted); font-size: 11px; }
.director-workspace { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, .49fr); align-items: start; gap: 10px; }
.director-workspace[data-unavailable='true'] { grid-template-columns: minmax(0, 1fr); }
.director-stage, .director-sidebar { display: grid; min-width: 0; gap: 10px; }
.director-viewport-wrap { overflow: hidden; border-radius: var(--ui-radius-control); background: #141923; }
.director-viewport { position: relative; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; touch-action: none; }
.director-viewport canvas { display: block; width: 100%; height: 100%; outline: none; }
.director-viewport p { padding: 15px; color: #fca5a5; }
.director-mode-badge { position: absolute; left: 10px; bottom: 9px; pointer-events: none; padding: 4px 7px; border-radius: 6px; background: rgb(9 13 21 / .72); color: white; font-size: 10px; }
.director-panel { min-width: 0; padding: 9px; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-control); background: var(--ui-surface); }
.director-panel-heading { min-height: 24px; }
.director-asset-group { display: grid; grid-template-columns: 62px minmax(0, 1fr); align-items: baseline; gap: 5px; }
.director-asset-list { min-width: 0; }
.director-panel { display: grid; align-content: start; gap: 8px; }
.director-object-tools { min-width: 0; }
.director-object-tools select, .director-object-tools :deep([data-native-select-trigger]), .director-frame-select select, .director-frame-select :deep([data-native-select-trigger]), .director-duration input, .director-keyframe-chip, .director-timeline-track {
  min-width: 0; padding: 5px 8px; border: 1px solid var(--ui-stroke); border-radius: 7px; color: var(--ui-ink); background: var(--ui-field);
}
.director-object-tools select, .director-object-tools :deep([data-native-select-trigger]) { max-width: 220px; }
.director-frame-select :deep([data-native-select-trigger]) { width: auto; }
.director-axis-field { display: inline-flex; align-items: center; gap: 3px; color: var(--ui-muted); font-size: 10px; }
.director-axis-field input { width: 58px; padding: 5px; border: 1px solid var(--ui-stroke); border-radius: 6px; color: var(--ui-ink); background: var(--ui-field); }
.director-light-field { display: grid; grid-template-columns: minmax(74px, auto) minmax(80px, 1fr) 34px; align-items: center; gap: 8px; color: var(--ui-muted); font-size: 11px; }
.director-light-field input { width: 100%; min-width: 72px; accent-color: var(--ui-accent-ink); }
.director-light-field output { color: var(--ui-ink); text-align: end; font-variant-numeric: tabular-nums; }
.director-duration { display: inline-flex; align-items: center; gap: 4px; color: var(--ui-muted); font-size: 10px; }
.director-duration input { width: 68px; }
.director-timeline { gap: 8px; }
.director-current-time { min-width: 48px; color: var(--ui-muted); font: 11px ui-monospace, monospace; text-align: end; }
.director-timeline-hint { margin: 0; }
.director-timeline-track { position: relative; display: flex; align-items: center; min-height: 30px; padding: 0 8px; }
.director-timeline-track input { width: 100%; accent-color: var(--ui-accent-ink); }
.director-keyframe-marker { position: absolute; z-index: 1; top: 50%; padding: 0; border: 0; color: var(--ui-accent-ink); background: transparent; translate: -50% -50%; cursor: pointer; }
.director-keyframe-list { display: flex; flex-wrap: wrap; gap: 5px; max-height: 78px; overflow: auto; }
.director-video-preview { display: block; width: min(100%, 820px); max-height: 42vh; margin-inline: auto; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-control); background: #080b10; }
.director-keyframe-chip { gap: 7px; padding: 2px 5px; font-size: 10px; }
.director-keyframe-chip button:first-child { border: 0; padding: 2px; color: var(--ui-ink); background: none; cursor: pointer; }
.director-keyframe-chip span { color: var(--ui-muted); }
.director-export-actions { justify-content: flex-end; }
.director-export-progress { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 9px; color: var(--ui-muted); font-size: 11px; }
.director-export-progress progress { flex: 1; min-width: 100px; max-width: 230px; accent-color: var(--ui-accent-ink); }
.director-footer { justify-content: flex-end; padding-top: 7px; border-top: 1px solid var(--ui-stroke); }
.director-frame-select { display: flex; align-items: center; gap: 5px; color: var(--ui-muted); font-size: 11px; }
.director-error { margin: 0; color: var(--ui-danger); font-size: 12px; }
@media (max-width: 760px) { .director-workspace { grid-template-columns: minmax(0, 1fr); } .director-dialog.ui-dialog-surface[data-slot='dialog-content'][data-state] { width: 100%; max-height: 98vh; } }
</style>
