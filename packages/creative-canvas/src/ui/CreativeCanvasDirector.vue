<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Aperture, ArrowDown, ArrowDownRight, ArrowUpRight, Box, Camera, Check, ChevronRight, Clapperboard,
  Diamond, DiamondPlus, Film, Grid2X2, Magnet, Mouse, Move3D, Pause, Play, Ratio, RotateCcw, Scan, SkipBack, SkipForward,
  Store, Sun, Trash2, Undo2, UserRound, UsersRound, Video, X,
} from '@lucide/vue'
import {
  Box3, Group, Mesh, PerspectiveCamera, Plane, Raycaster, Vector2, Vector3, WebGLRenderer,
} from 'three'
import type { Object3D } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { TransformControls } from 'three/addons/controls/TransformControls.js'
import {
  DEFAULT_DIRECTOR_DURATION_SECONDS, DEFAULT_DIRECTOR_LIGHTING, DIRECTOR_FRAME_SIZES, DIRECTOR_FRAMES, directorAspect, isVector,
  MAX_DIRECTOR_DURATION_SECONDS, MAX_DIRECTOR_KEYFRAMES, MAX_DIRECTOR_OBJECTS, MAX_DIRECTOR_STATE_LENGTH,
  parseDirectorScene, readDirectorScene, sampleDirectorAnimation,
} from '../director-scene'
import type { DirectorFrame, DirectorKeyframe, DirectorLighting, DirectorObject, DirectorPose, DirectorState, Primitive, XYZ } from '../director-scene'
import { DIRECTOR_ASSETS, directorAssetFloorOffset, directorSnapHeight } from '../director-assets'
import { DIRECTOR_AI_INSTRUCTION, parseDirectorProposal } from '../director-ai'
import { applyDirectorLighting, applyDirectorTransform, createDirectorScene, disposeDirectorScene, loadDirectorModels, makeDirectorMesh, placeDirectorAsset, renderDirectorAnimation, renderDirectorFrame } from '../director-render'
import { directorCameraMove, frameDirectorSubject } from '../director-camera'
import type { DirectorFraming, DirectorMotion } from '../director-camera'
import { useCanvasHost } from '../host-ui'
import StudioPortal from './StudioPortal.vue'
import { useCanvasAssistant, useCanvasAssistantTask } from './use-canvas-assistant'

const props = defineProps<{
  initialState?: string
  title?: string
  shotTitle?: string
  shotAspect?: string
  shotPrompt?: string
  askAI?: (instruction: string, input: string) => Promise<string>
}>()
const emit = defineEmits<{
  (event: 'close'): void
  (event: 'save', state: string): void
  (event: 'capture', image: Blob, state: string, frame?: DirectorFrame): void
  (event: 'assign-frame', image: Blob, state: string, frame: 'start' | 'end'): void
  (event: 'capture-video', video: Blob, state: string): void
}>()

const { locale } = useI18n()
const { ui: { UiButton, UiDialogFrame, UiDialogSurface, UiInput, UiNativeSelect } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const heading = computed(() => props.title?.trim() || say('导演构图', 'Director shot'))
const panels = [
  { key: 'camera', icon: Video, zh: '镜头', en: 'Camera' },
  { key: 'scene', icon: Box, zh: '布景', en: 'Set' },
  { key: 'light', icon: Sun, zh: '灯光', en: 'Light' },
] as const
const panel = ref<typeof panels[number]['key']>('camera')
const direction = ref(props.shotPrompt?.trim() ?? '')
const directing = ref(false)
const directionError = ref('')
const proposal = shallowRef<{ scene: DirectorState; url: string }>()
const beforeAI = shallowRef<DirectorState>()
const directionIdeas = computed(() => [
  { label: say('跟拍', 'Follow'), text: say('跟拍主角从画面左侧走向右侧，保持中景。', 'Track the lead walking left to right in a medium shot.') },
  { label: say('环绕', 'Orbit'), text: say('镜头围绕主体缓慢转过 60 度，始终对准主体。', 'Arc 60 degrees around the subject, keeping it in frame.') },
  { label: say('逆光特写', 'Rim light'), text: say('从全景缓慢推近至特写，逆光勾勒主体轮廓。', 'Dolly in from a wide shot to a close-up with soft rim lighting.') },
])
const shotScales = { wide: .32, full: .58, medium: .95, close: 1.85 } as const
const angles = { high: ArrowDownRight, low: ArrowUpRight, overhead: ArrowDown } as const
const lightPresets = [
  { zh: '标准', en: 'Neutral', value: DEFAULT_DIRECTOR_LIGHTING },
  { zh: '柔光', en: 'Soft', value: { ambient: 1.9, key: 1.4, halo: .25 } },
  { zh: '强对比', en: 'Contrast', value: { ambient: .15, key: 3.6, halo: .1 } },
  { zh: '轮廓光', en: 'Rim', value: { ambient: .2, key: .35, halo: 1 } },
]
const previewOpen = ref(false)
const previewPlayer = ref<HTMLVideoElement>()
function hidePreview () {
  previewPlayer.value?.pause()
  previewOpen.value = false
}
function resumeEditing (event: Event) {
  if (previewOpen.value && event.target instanceof Element && !event.target.closest('.director-preview-overlay, .director-assistant')) hidePreview()
}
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
const aspect = ref(initial.aspect ?? directorAspect(props.shotAspect))
const dimensions = computed(() => DIRECTOR_FRAME_SIZES[aspect.value])
const ratio = computed(() => dimensions.value[0] / dimensions.value[1])
const grid = ref(initial.grid !== false)
const snapToFloor = ref(true)
const guides = ref<'none' | 'thirds' | 'safe'>('none')
const framingLabels = computed<Record<DirectorFraming, string>>(() => ({
  wide: say('远景', 'Wide'), full: say('全景', 'Full'), medium: say('中景', 'Medium'), close: say('特写', 'Close-up'),
  high: say('俯拍', 'High angle'), low: say('仰拍', 'Low angle'), overhead: say('顶拍', 'Overhead'),
}))
const motion = ref<DirectorMotion>('push')
const motionLabels = computed<Record<DirectorMotion, string>>(() => ({
  push: say('推进', 'Dolly in'), pull: say('拉远', 'Dolly out'), 'truck-left': say('左移', 'Truck left'),
  'truck-right': say('右移', 'Truck right'), 'orbit-left': say('向左环绕', 'Orbit left'),
  'orbit-right': say('向右环绕', 'Orbit right'), crane: say('升降机上升', 'Crane up'),
}))
const previousMove = shallowRef<DirectorState>()
const starterSets = [
  { zh: '单人中景', en: 'Portrait', framing: 'medium', actors: [['person', 0, 0, 18]] },
  { zh: '双人对话', en: 'Dialogue', framing: 'full', actors: [['person', -.55, 0, 68], ['person-tall', .55, 0, -68]] },
  { zh: '街角相遇', en: 'Street corner', framing: 'full', actors: [
    ['person', 1.25, .55, -28], ['car', -1.55, .3, 14], ['lamp', 2.23, -.65, 0], ['store', -.65, -4.55, 0], ['tree', 4.02, -2.24, 0],
  ] },
] as const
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
const scene = createDirectorScene(grid.value)
const camera = new PerspectiveCamera(initial.pose.fov, 1, 0.1, 200)
const raycaster = new Raycaster()
const pointerNdc = new Vector2()
const dragPlane = new Plane(new Vector3(0, 1, 0))
const planeHit = new Vector3()
const meshes = new Map<string, Group>()
type ViewportDrag = { pointerId: number } & (
  { kind: 'axis'; altKey: boolean } | { kind: 'ground'; id: string; offset: Vector3; height: number }
)
let renderer: WebGLRenderer | undefined
let controls: OrbitControls | undefined
let transform: TransformControls | undefined
let observer: ResizeObserver | undefined
let animation = 0
const modelsReady = ref(false)
let viewportDrag: ViewportDrag | undefined
let closing = false
let exportController: AbortController | undefined
let lastExportedState: string | undefined
let sceneRevision = 0
let directionRevision = 0

const cameraBusy = computed(() => playing.value || capturing.value !== null)
const { portal, dock, collapsed } = useCanvasAssistant()
// Keep the controls within reach without covering the film during playback.
watch(() => previewOpen.value || playing.value, (watching, _, onCleanup) => {
  if (!watching || !portal.value || collapsed.value) return
  collapsed.value = true
  onCleanup(() => { collapsed.value = false })
})
const directMode = ref(true)
function openAssistant () {
  directMode.value = true
  focus()
}
defineExpose({ openAssistant })
const directionTitle = () => say('AI 导演', 'AI director')
const directionScope = computed(() => [directionTitle(), props.shotTitle || heading.value].join(' · '))
const { target, focus, record } = useCanvasAssistantTask({
  mode: 'director', title: directionTitle,
  prompt: direction,
  placeholder: () => proposal.value ? say('继续调整这版布景或运镜…', 'Refine this preview…') : say('描述场景、机位和运镜…', 'Describe the scene, framing and camera move…'),
  sendLabel: () => proposal.value ? say('调整布景', 'Refine staging') : say('生成布景预览', 'Preview staging'),
  maxLength: 4000,
  disabled: () => directing.value,
  canSend: () => modelsReady.value && !!direction.value.trim() && !directing.value && !cameraBusy.value,
  pending: () => directing.value,
  submit: requestDirection,
  close: () => {
    directMode.value = false
    directionRevision++
    directing.value = false
    directionError.value = ''
  },
}, () => directMode.value && !!props.askAI && !viewportError.value)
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

const sameTime = (first: number, second: number) => Math.abs(first - second) < .01
const currentKey = computed(() => keyframes.value.find(key => sameTime(key.time, timelineTime.value)))
const timeLabel = (time: number) => time.toFixed(2).padStart(5, '0')
function jumpKey (direction: -1 | 1) {
  const keys = direction < 0 ? [...keyframes.value].reverse() : keyframes.value
  const next = keys.find(key => (key.time - timelineTime.value) * direction > .005)
  setTimelineTime(next?.time ?? (direction < 0 ? 0 : duration.value))
}
const canCapture = (frame: DirectorFrame) => frame === 'current' || Boolean((frame === 'start' ? start.value : end.value) || keyframes.value.length)

watch(() => props.initialState, value => {
  if (value === lastExportedState && value !== undefined) return
  lastExportedState = undefined
  sceneRevision += 1
  directionRevision++
  directing.value = false
  exportController?.abort()
  stopPlayback()
  clearProposal()
  beforeAI.value = undefined
  directionError.value = ''
  loadScene(readDirectorScene(value))
})

function loadScene (next: DirectorState) {
  finishDrag()
  hidePreview()
  actionError.value = ''
  aspect.value = next.aspect ?? directorAspect(props.shotAspect)
  grid.value = next.grid !== false
  previousMove.value = undefined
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
}

function clearProposal () {
  if (proposal.value) URL.revokeObjectURL(proposal.value.url)
  proposal.value = undefined
}

function describeProposal (scene: DirectorState) {
  const assets = scene.objects.length
  const keys = scene.keyframes?.length ?? 0
  const seconds = scene.duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS
  return say(`${assets} 个物件 · ${keys} 个关键帧 · ${seconds} 秒`, `${assets} assets · ${keys} keyframes · ${seconds} s`)
}

watch(direction, () => { directionError.value = '' })

async function requestDirection () {
  const request = direction.value.trim()
  if (!props.askAI || !request || !renderer || directing.value || cameraBusy.value) return
  const current = proposal.value?.scene ?? snapshot()
  if (!serializeState(current)) return showInvalidScene()
  const revision = directionRevision
  const live = () => !closing && !!renderer && revision === directionRevision
  directionError.value = ''
  directing.value = true
  try {
    const response = await props.askAI(DIRECTOR_AI_INSTRUCTION, JSON.stringify({ request, scene: current }))
    if (!live()) return
    const result = parseDirectorProposal(response, current)
    const serialized = result && serializeState(result)
    if (!result || !serialized) {
      throw new Error(say('AI 返回的场景无法使用。请简化描述后重试。', 'Invalid scene from AI. Simplify your request and try again.'))
    }
    const frame = await renderDirectorFrame(serialized, 'current')
    if (!live()) return
    clearProposal()
    direction.value = ''
    proposal.value = { scene: result, url: URL.createObjectURL(frame) }
    record(request, say('已生成布景预览', 'Staging preview ready') + ' · ' + describeProposal(result), directionScope.value)
  } catch (error) {
    if (!live()) return
    directionError.value = error instanceof Error && error.message
      ? error.message : say('无法生成布景预览，请重试。', 'Could not preview this scene. Try again.')
    record(request, '', directionScope.value, directionError.value)
  } finally {
    if (live()) directing.value = false
  }
}

function applyDirection () {
  if (!proposal.value || cameraBusy.value) return
  const previous = parseDirectorScene(snapshot())
  if (!previous) return showInvalidScene()
  beforeAI.value = previous
  activeObject.value = ''
  loadScene({ ...proposal.value.scene, aspect: aspect.value, grid: grid.value })
  record(say('应用到场景', 'Apply to scene'), say('已应用布景，保存后生效。', 'Staging applied. Save to keep the scene.'), directionScope.value)
  clearProposal()
}

function undoDirection () {
  if (!beforeAI.value || cameraBusy.value || directing.value) return
  clearProposal()
  loadScene(beforeAI.value)
  record(say('撤销布景', 'Undo staging'), say('已恢复原场景。', 'Previous scene restored.'), directionScope.value)
  beforeAI.value = undefined
}

watch(lighting, value => {
  applyDirectorLighting(scene, value)
  render()
}, { deep: true })

watch(grid, value => {
  const floor = scene.getObjectByName('director-floor-grid')
  if (floor) floor.visible = value
  render()
})

function snapshot (): DirectorState {
  return {
    objects: objects.value.map(object => ({ ...object, position: [...object.position] as XYZ })),
    pose: basePose.value,
    aspect: aspect.value,
    grid: grid.value,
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
  return group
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
    if (group) applyDirectorTransform(group, object)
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
  const object: DirectorObject = { id: crypto.randomUUID(), kind, position: [0, 0, 0] }
  const neighbors = [...meshes.values()]
  const group = addMesh(object)
  object.position = placeDirectorAsset(group, neighbors)
  group.position.fromArray(object.position)
  objects.value.push(object)
  choose(object.id)
  // Keep existing shots intact. Fit the set only when a new asset would be clipped.
  if (!editingTimeline.value && !canPlay.value) {
    const bounds = new Box3().setFromObject(group)
    camera.updateMatrixWorld()
    const projected = bounds.clone().applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix)
    if (!neighbors.length || projected.min.x < -.96 || projected.max.x > .96 ||
        projected.min.y < -.96 || projected.max.y > .96 || projected.max.z > 1) {
      for (const neighbor of neighbors) bounds.expandByObject(neighbor)
      const view = frameDirectorSubject(currentPose(), bounds, ratio.value, 'full')
      if (isVector(view.position) && isVector(view.target)) { setPose(view); onOrbitChange() }
    }
  }
}

const selectedSize = computed(() => {
  const object = selectedObject.value
  const group = object && meshes.get(object.id)
  if (!group || !object) return ''
  const scale = object.scale ?? 1
  const bounds = new Box3()
  for (const mesh of group.children) {
    if (!(mesh instanceof Mesh)) continue
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
    bounds.union(mesh.geometry.boundingBox!)
  }
  const size = bounds.getSize(new Vector3()).multiplyScalar(scale)
  return [size.x, size.z, size.y].map(value => value.toFixed(2)).join(' × ') + ' m'
})

function stageSet (preset: typeof starterSets[number]) {
  if (!renderer || objects.value.length || cameraBusy.value) return
  objects.value = preset.actors.map(([kind, x, z, yaw]) => ({
    id: crypto.randomUUID(), kind, position: [x, directorAssetFloorOffset(kind), z], yaw,
  }))
  syncSceneObjects()
  setPose({ position: [0, 1, 5], target: [0, 1, 0], fov: 40 })
  frameSubject(preset.framing)
}

function choose (id: string) {
  activeObject.value = objects.value.some(object => object.id === id) ? id : ''
  if (activeObject.value) panel.value = 'scene'
  attachSelected()
}

function updateObjectPosition (id: string, value: XYZ, movement: 'horizontal' | 'vertical', altKey = false) {
  if (!isVector(value)) return
  const object = objects.value.find(item => item.id === id)
  const group = meshes.get(id)
  if (!object || !group) return
  if (snapToFloor.value && !altKey) value[1] = directorSnapHeight(object, value[1], movement)
  if (!editingTimeline.value) object.position = [...value]
  group.position.fromArray(value)
  if (id === activeObject.value) refreshPosition()
  render()
}

function move (axis: number) {
  if (cameraBusy.value || !activeObject.value) return
  if (!isVector(position.value)) { refreshPosition(); return }
  updateObjectPosition(activeObject.value, [...position.value], axis === 1 ? 'vertical' : 'horizontal')
}

function changeObjectShape (key: 'yaw' | 'scale', event: Event) {
  const object = selectedObject.value
  const group = object && meshes.get(object.id)
  if (!object || !group || cameraBusy.value) return
  const value = (event.target as HTMLInputElement).valueAsNumber
  const floor = directorAssetFloorOffset(object.kind)
  if (key === 'scale' && floor && snapToFloor.value) {
    const oldFloor = floor * (object.scale ?? 1)
    const keepGrounded = (point?: XYZ) => {
      if (point && (point[1] <= oldFloor + .001 || point[1] < floor * value)) point[1] = floor * value
    }
    keepGrounded(object.position)
    for (const frame of keyframes.value) keepGrounded(frame.objects[object.id])
    keepGrounded(position.value)
    previousMove.value = undefined
  }
  object[key] = value
  applyDirectorTransform(group, { ...object, position: position.value })
  render()
}

function remove () {
  const id = activeObject.value
  if (cameraBusy.value || !id) return
  transform?.detach()
  previousMove.value = undefined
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

function frameSubject (preset: DirectorFraming) {
  if (cameraBusy.value) return
  const bounds = new Box3()
  for (const [id, group] of meshes) {
    if (!activeObject.value || activeObject.value === id) bounds.expandByObject(group)
  }
  const pose = frameDirectorSubject(currentPose(), bounds, ratio.value, preset)
  if (!isVector(pose.position) || !isVector(pose.target)) return showInvalidScene()
  setPose(pose)
  onOrbitChange()
  actionError.value = ''
}

function loadMove (state: DirectorState) {
  basePose.value = state.pose
  start.value = state.start
  end.value = state.end
  keyframes.value = state.keyframes ?? []
  actionError.value = ''
  setTimelineTime(0)
}

function applyMove () {
  if (cameraBusy.value) return
  const state = snapshot()
  const next = directorCameraMove(state, currentPose(), motion.value)
  if (!serializeState(next)) return showInvalidScene()
  previousMove.value = state
  loadMove(next)
}

function undoMove () {
  if (!previousMove.value || cameraBusy.value) return
  loadMove(previousMove.value)
  previousMove.value = undefined
  if (!canCapture(captureFrame.value)) captureFrame.value = 'current'
  if (!canPlay.value) resetView()
}

function setPoseFrame (frame: 'start' | 'end') {
  const value = currentPose()
  if (!parseDirectorScene({ objects: [], pose: value })) {
    actionError.value = say('镜头超出有效范围。', 'Camera is outside the supported range.')
    return
  }
  if (frame === 'start') start.value = value
  else end.value = value
  const endpoint = keyframes.value.find(item => item.time === (frame === 'start' ? 0 : duration.value))
  if (endpoint) endpoint.pose = value
  previousMove.value = undefined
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
  if (time === 0) start.value = frame.pose
  if (time === duration.value) end.value = frame.pose
  previousMove.value = undefined
  timelineTime.value = time
  actionError.value = ''
}

function removeKeyframe (time: number) {
  previousMove.value = undefined
  keyframes.value = keyframes.value.filter(frame => frame.time !== time)
  if (!canCapture(captureFrame.value)) captureFrame.value = 'current'
  if (editingTimeline.value) applySample(snapshot(), timelineTime.value)
}

function changeDuration (event: Event) {
  const input = event.target as HTMLInputElement
  const next = Math.min(MAX_DIRECTOR_DURATION_SECONDS, Math.max(.25, input.valueAsNumber))
  input.value = String(duration.value)
  if (!Number.isFinite(next) || next === duration.value) return
  const retime = (time: number) => Math.round(time / duration.value * next * 100) / 100
  const keys = keyframes.value.map(key => ({ ...key, time: retime(key.time) }))
  if (!serializeState({ ...snapshot(), keyframes: keys, duration: next })) {
    actionError.value = say('时长太短，关键帧会重叠。请延长时长或移除部分关键帧。', 'The new duration would overlap keyframes. Increase it or remove some keys.')
    return
  }
  const time = retime(timelineTime.value)
  previousMove.value = undefined
  actionError.value = ''
  keyframes.value = keys
  duration.value = next
  input.value = String(next)
  if (editingTimeline.value) setTimelineTime(time)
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
  if (transform) {
    transform.enabled = !cameraBusy.value
    transform.getHelper().visible = Boolean(selectedObject.value) && !cameraBusy.value
  }
  render()
}

function stopPlayback () {
  if (animation) cancelAnimationFrame(animation)
  animation = 0
  playing.value = false
  syncControls()
}

function play () {
  if (!renderer || cameraBusy.value || !canPlay.value) return
  hidePreview()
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

async function capture (assignment?: 'start' | 'end') {
  const frame = assignment ? 'current' : captureFrame.value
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
      if (assignment) emit('assign-frame', image, value, assignment)
      else emit('capture', image, value, frame)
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
      previewOpen.value = true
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
  const hit = raycaster.intersectObjects([...meshes.values()], true)[0]
  if (!hit) return
  let object: Object3D | null = hit.object
  while (object) {
    if (typeof object.userData.directorObjectId === 'string') return { id: object.userData.directorObjectId as string, point: hit.point }
    object = object.parent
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
      beginDrag(event, canvas, { kind: 'axis', pointerId: event.pointerId, altKey: event.altKey })
      return
    }
  }
  const hit = objectAt()
  if (!hit) { choose(''); return }
  const { id, point } = hit
  choose(id)
  const group = meshes.get(id)
  if (!group) return
  // Near the horizon, projecting onto the ground can send the object far
  // behind the camera. Use a camera-facing plane at the grabbed point there.
  const normal = dragPlane.normal.set(0, 1, 0)
  if (Math.abs(raycaster.ray.direction.y) < .08) camera.getWorldDirection(normal)
  dragPlane.setFromNormalAndCoplanarPoint(normal, point)
  beginDrag(event, canvas, {
    kind: 'ground', id, pointerId: event.pointerId,
    offset: group.position.clone().sub(point), height: group.position.y,
  })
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
  if (viewportDrag.kind === 'axis') {
    viewportDrag.altKey = event.altKey
    transform?.pointerMove(pointer)
  } else {
    raycaster.setFromCamera(pointerNdc, camera)
    if (!raycaster.ray.intersectPlane(dragPlane, planeHit)) return
    planeHit.add(viewportDrag.offset).setY(viewportDrag.height)
    updateObjectPosition(viewportDrag.id, clampedPosition(planeHit), 'horizontal', event.altKey)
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
  if (viewportDrag?.kind !== 'axis' || !transform?.axis) return
  const group = meshes.get(activeObject.value)
  const movement = transform.axis.includes('Y') ? 'vertical' : 'horizontal'
  if (group) updateObjectPosition(activeObject.value, clampedPosition(group.position), movement, viewportDrag.altKey)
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

function createViewport (viewport: HTMLDivElement) {
  try {
    renderer = new WebGLRenderer({ antialias: true })
    renderer.shadowMap.enabled = true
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
}

// The dialog is removed from the document while the cached studio is inactive.
// Reattach the existing viewport so returning keeps the current scene and camera.
watch(host, async (viewport) => {
  observer?.disconnect()
  if (!viewport) return
  if (!renderer) {
    if (viewportError.value) return
    try {
      await loadDirectorModels()
      if (closing || host.value !== viewport || renderer) return
      modelsReady.value = true
      createViewport(viewport)
    } catch {
      if (!closing) viewportError.value = say('无法读取导演台模型，请重新打开导演台。', 'Could not open the set models. Reopen the director.')
    }
    return
  }
  viewport.append(renderer.domElement)
  observer?.observe(viewport)
  resize()
}, { flush: 'post' })

onBeforeUnmount(() => {
  closing = true
  clearProposal()
  disposeViewport()
  if (previewVideoUrl.value) URL.revokeObjectURL(previewVideoUrl.value)
})
</script>

<template>
  <StudioPortal>
    <UiDialogFrame :open="true" @close="close">
      <template #title>{{ heading }}</template>
      <div class="director-modal-overlay" @click.self="close">
        <UiDialogSurface><section class="director-dialog">
          <div class="director-content" @pointerdown.capture="resumeEditing" @keydown.capture="resumeEditing">
      <header class="director-header">
        <div class="director-title">
          <Clapperboard class="director-symbol" /><strong>{{ say('导演工作台', 'Director studio') }}</strong>
          <ChevronRight /><span class="director-shot-title" :title="shotTitle || heading">{{ shotTitle || heading }}</span>
          <span class="director-clay-badge">{{ say('布景预览', 'Set preview') }}</span>
        </div>
        <UiButton size="sm" variant="ghost" autofocus :aria-label="say('关闭', 'Close')" @click="close"><X /></UiButton>
      </header>
      <div class="director-workspace" :data-unavailable="Boolean(viewportError)">
        <section class="director-stage" :aria-label="say('3D 构图与时间轴', '3D staging and timeline')">
          <div v-if="!viewportError" class="director-view-tools">
            <label class="director-frame-select">
              <Ratio /><span>{{ say('画幅', 'Frame') }}</span>
              <UiNativeSelect as-child><select v-model="aspect" :disabled="cameraBusy">
                <option v-for="(_, size) in DIRECTOR_FRAME_SIZES" :key="size" :value="size">{{ size }}</option>
              </select></UiNativeSelect>
            </label>
            <span class="director-size">{{ dimensions[0] }} × {{ dimensions[1] }}</span>
            <label class="director-frame-select">
              <Scan /><span>{{ say('辅助线', 'Guides') }}</span>
              <UiNativeSelect as-child><select v-model="guides">
                <option value="none">{{ say('关闭', 'Off') }}</option>
                <option value="thirds">{{ say('三分线', 'Thirds') }}</option>
                <option value="safe">{{ say('安全框', 'Safe area') }}</option>
              </select></UiNativeSelect>
            </label>
            <UiButton size="xs" :variant="grid ? 'secondary' : 'ghost'" :aria-pressed="grid" :disabled="cameraBusy"
              :title="say('地面网格也会出现在截图和视频中', 'Floor grid is included in images and videos')" @click="grid = !grid"><Grid2X2 />{{ say('地面网格', 'Floor grid') }}</UiButton>
            <UiButton class="director-floor-snap" size="xs" :variant="snapToFloor ? 'secondary' : 'ghost'" :aria-pressed="snapToFloor" :disabled="cameraBusy"
              :title="say('平移时吸附到地面，拖动 Y 轴抬高。按住 Alt / ⌥ 可临时关闭。', 'Snap to the floor when moving. Lift with Y. Hold Alt / ⌥ to bypass.')"
              @click="snapToFloor = !snapToFloor"><Magnet />{{ say('地面吸附', 'Snap to floor') }}</UiButton>
          </div>
          <div ref="dock" class="director-viewport-wrap">
            <div ref="host" class="director-viewport" :style="{ '--director-ratio': ratio }">
              <p v-if="viewportError" role="alert">{{ viewportError }}</p>
              <span v-else-if="!modelsReady" class="director-loading" role="status">{{ say('正在载入场景…', 'Loading set…') }}</span>
              <div class="director-frame-lines" aria-hidden="true"></div>
              <div v-if="guides !== 'none'" class="director-guides" :data-guides="guides" aria-hidden="true"></div>
            </div>
            <div v-if="modelsReady && !objects.length && !viewportError && !cameraBusy && !editingTimeline && !canPlay" class="director-starters">
              <span>{{ say('快速布景', 'Start with a set') }}</span>
              <UiButton v-for="(preset, index) in starterSets" :key="preset.en" size="xs" variant="secondary" @click="stageSet(preset)"><component :is="[UserRound, UsersRound, Store][index]" />{{ say(preset.zh, preset.en) }}</UiButton>
            </div>
            <div v-if="!viewportError && !cameraBusy" class="director-mode-badge"><Mouse />{{ !activeObject
              ? say('拖动空白处旋转，右键平移，滚轮推拉', 'Drag to orbit, right-drag to pan, scroll to dolly')
              : snapToFloor ? say('拖动贴地，Y 轴升降，按住 Alt / ⌥ 自由移动', 'Drag to ground · Y to lift · Alt / ⌥ to move freely')
                : say('拖动物件平移，拖动坐标轴精确放置', 'Drag an asset or its axis handles to move it') }}</div>
            <div v-if="previewVideoUrl" v-show="previewOpen" class="director-preview-overlay">
              <UiButton variant="secondary" size="icon-sm" :aria-label="say('返回场景', 'Back to scene')" @click="hidePreview"><X /></UiButton>
            <video ref="previewPlayer" class="director-video-preview" :src="previewVideoUrl" controls playsinline preload="metadata"
              :aria-label="say('导演台 WebM 动画预览', 'Director WebM animation preview')"
              @canplay="setPreviewVideoReady" @play="setPreviewVideoPlaying" @pause="setPreviewVideoPaused" @ended="setPreviewVideoReady" @error="setPreviewVideoError" />
            <p v-if="previewVideoUrl" class="director-timeline-hint" role="status">{{ previewVideoFeedback }}</p>
            </div>
          </div>
          <section v-if="!viewportError" class="director-timeline" :aria-label="say('动画时间轴', 'Animation timeline')">
            <div class="director-timeline-controls">
              <UiButton size="icon-xs" variant="ghost" :title="say('上个关键帧', 'Previous keyframe')" :disabled="cameraBusy || timelineTime <= 0" @click="jumpKey(-1)"><SkipBack /></UiButton>
              <UiButton class="director-play" size="icon-sm" variant="secondary" :title="playing ? say('暂停预览', 'Pause preview') : say('预览动画', 'Preview animation')" :disabled="!!capturing || !canPlay" @click="playing ? stopPlayback() : play()">
                <Pause v-if="playing" fill="currentColor" /><Play v-else fill="currentColor" />
              </UiButton>
              <UiButton size="icon-xs" variant="ghost" :title="say('下个关键帧', 'Next keyframe')" :disabled="cameraBusy || timelineTime >= duration" @click="jumpKey(1)"><SkipForward /></UiButton>
              <output class="director-current-time">{{ timeLabel(timelineTime) }}<span> / {{ timeLabel(duration) }} s</span></output>
              <UiButton size="xs" variant="ghost" :disabled="cameraBusy || !editingTimeline" :title="say('返回场景视图', 'Return to scene')" @click="resetView"><RotateCcw />{{ say('场景', 'Scene') }}</UiButton>
              <UiButton size="xs" variant="secondary" :disabled="cameraBusy || keyframeLimit" @click="captureKeyframe"><DiamondPlus />{{ replacingFrame ? say('替换关键帧', 'Replace keyframe') : say('记录关键帧', 'Record keyframe') }}</UiButton>
              <UiButton size="icon-xs" variant="ghost" :disabled="cameraBusy || !currentKey" :title="say('删除当前关键帧', 'Remove current keyframe')" @click="currentKey && removeKeyframe(currentKey.time)"><Trash2 /></UiButton>
            </div>
            <div class="director-timeline-track" :style="{ '--cursor': timelineTime / duration * 100 + '%' }">
              <div class="director-ruler" aria-hidden="true">
                <span v-for="i in 5" :key="i">{{ timeLabel(duration * (i - 1) / 4) }}</span>
              </div>
              <div class="director-lane"></div>
              <UiInput as-child><input type="range" min="0" :max="duration" step="0.01" :value="timelineTime" :disabled="cameraBusy" :aria-label="say('动画时间', 'Animation time')" @input="setTimelineTime(($event.target as HTMLInputElement).value)"></UiInput>
              <UiButton v-for="marker in keyframes" :key="marker.time" variant="custom" class="director-keyframe-marker"
                :style="{ left: marker.time / duration * 100 + '%' }" :title="timeLabel(marker.time) + ' s · ' + Object.keys(marker.objects).length + say(' 个物件', ' assets')"
                :disabled="cameraBusy" @click="setTimelineTime(marker.time)"><Diamond fill="currentColor" /></UiButton>
              <span aria-hidden="true" class="director-playhead"></span>
            </div>
            <div class="director-timeline-bottom">
              <label class="director-duration" :title="say('调整时长会同步缩放关键帧时间', 'Duration scales all key times')">{{ say('时长', 'Duration') }}
                <UiInput as-child><input :value="duration" type="number" min="0.25" :max="MAX_DIRECTOR_DURATION_SECONDS" step="0.25" :disabled="cameraBusy" @change="changeDuration"></UiInput>
                <span>{{ say('秒', 's') }}</span>
              </label>
              <span class="director-key-count">{{ keyframes.length }} {{ say('个关键帧', 'keyframes') }}</span>
              <span v-if="editingTimeline && !playing" class="director-record-hint">{{ say('调整后请记录关键帧', 'Record your changes as a keyframe') }}</span>
              <UiButton v-if="previewVideoUrl && !previewOpen" size="icon-xs" variant="ghost" :disabled="cameraBusy" :title="say('预览成片', 'Preview export')" @click="previewOpen = true"><Film /></UiButton>
              <UiButton v-if="capturing !== 'video'" size="xs" variant="ghost" :disabled="cameraBusy || !canPlay" @click="captureVideo"><Video />{{ say('导出动画视频到画布', 'Export animation video to canvas') }}</UiButton>
            <div v-if="capturing === 'video'" class="director-export-actions">
              <div class="director-export-progress" role="status">
                <span>{{ say('正在导出场景动画', 'Exporting scene animation') }}</span>
                <progress :value="exportProgress" max="1" />
                <UiButton size="xs" variant="ghost" @click="exportController?.abort()">{{ say('取消', 'Cancel') }}</UiButton>
              </div>
            </div>
            </div>
          </section>
        </section>
        <aside v-if="!viewportError" class="director-sidebar" :aria-label="say('场景与镜头设置', 'Scene and camera settings')">
          <nav class="director-tabs">
            <UiButton v-for="tab in panels" :key="tab.key" variant="custom" :aria-pressed="panel === tab.key" @click="panel = tab.key">
              <component :is="tab.icon" />{{ say(tab.zh, tab.en) }}
            </UiButton>
          </nav>
          <div :key="panel" class="director-inspector">
          <section v-show="panel === 'camera'" class="director-panel director-camera" :aria-label="say('相机控制', 'Camera controls')">
            <div class="director-panel-heading">
              <strong><Aperture />{{ say('景别与机位', 'Framing') }}</strong>
              <span>{{ selectedObject ? say('对准所选物件', 'Frame selected asset') : say('对准全场', 'Frame entire set') }}</span>
            </div>
            <div class="director-asset-list director-framing-list">
              <UiButton v-for="(scale, key) in shotScales" :key="key" :data-framing="key" variant="custom" :disabled="cameraBusy" @click="frameSubject(key)">
                <svg viewBox="0 0 56 34" aria-hidden="true">
                  <path d="M0 25H56" stroke="currentColor" opacity=".22" />
                  <g :transform="`translate(28 4) scale(${scale})`" fill="currentColor">
                    <ellipse cx="0" cy="4.5" rx="3.4" ry="4.5" />
                    <path d="M-3 9L-9 12L-10 29L-8 29L-6 16L-5 27L-4 46H-1L0 29L1 46H4L5 27L6 16L8 29H10L9 12L3 9Z" />
                  </g>
                </svg>
                {{ framingLabels[key] }}
              </UiButton>
            </div>
            <div class="director-angle-list">
              <UiButton v-for="(icon, key) in angles" :key="key" :data-framing="key" variant="secondary" size="xs" :disabled="cameraBusy" @click="frameSubject(key)">
                <component :is="icon" />{{ framingLabels[key] }}
              </UiButton>
            </div>
            <label class="director-light-field">
              <span>{{ say('视野', 'FOV') }}</span><UiInput as-child><input v-model.number="fov" type="range" min="15" max="95" :disabled="cameraBusy" @input="changeFov"></UiInput>
              <output>{{ Math.round(fov) }}°</output>
            </label>
          </section>
          <section v-show="panel === 'camera'" class="director-panel director-motion">
            <div class="director-panel-heading"><strong>{{ say('相机轨迹', 'Camera path') }}</strong></div>
            <div class="director-motion-controls">
              <label class="director-frame-select">
                <strong>{{ say('运镜', 'Camera move') }}</strong>
                <UiNativeSelect as-child><select v-model="motion" :aria-label="say('运镜', 'Camera move')" :disabled="cameraBusy">
                  <option v-for="(label, key) in motionLabels" :key="key" :value="key">{{ label }}</option>
                </select></UiNativeSelect>
              </label>
              <UiButton size="xs" variant="secondary" :disabled="cameraBusy" @click="applyMove">{{ say('从当前机位应用', 'Apply from here') }}</UiButton>
              <UiButton v-if="previousMove" size="xs" variant="ghost" :disabled="cameraBusy" @click="undoMove"><Undo2 />{{ say('撤销运镜', 'Undo move') }}</UiButton>
            </div>
            <p class="director-timeline-hint">{{ say('替换相机轨迹，保留物件动作。', 'Replaces the camera path and keeps asset motion.') }}</p>
            <div class="director-object-tools">
              <UiButton size="xs" variant="secondary" :disabled="cameraBusy" @click="setPoseFrame('start')"><Diamond :fill="start ? 'currentColor' : 'none'" />{{ say('设为起始镜头', 'Set start') }}{{ start ? ' ✓' : '' }}</UiButton>
              <UiButton size="xs" variant="secondary" :disabled="cameraBusy" @click="setPoseFrame('end')"><Diamond :fill="end ? 'currentColor' : 'none'" />{{ say('设为结束镜头', 'Set end') }}{{ end ? ' ✓' : '' }}</UiButton>
            </div>
          </section>
          <section v-show="panel === 'scene'" class="director-panel director-object-panel" :aria-label="say('选中物体与位置', 'Selected asset and transform')">
            <div class="director-panel-heading"><strong><Move3D />{{ say('场景物件', 'Scene assets') }}</strong></div>
            <div class="director-object-tools">
              <UiNativeSelect v-if="objects.length" as-child><select :value="activeObject" :disabled="cameraBusy" :aria-label="say('选择物体', 'Select asset')" @change="choose(($event.target as HTMLSelectElement).value)">
                <option value="">{{ say('全部物件', 'All assets') }}</option>
                <option v-for="(object, index) in objects" :key="object.id" :value="object.id">{{ index + 1 }} · {{ assetLabel(object.kind) }}</option>
              </select></UiNativeSelect>
              <span v-else class="director-empty-assets">{{ say('添加一个物件以开始布局', 'Add an asset to begin staging') }}</span>
              <UiButton v-if="selectedObject" size="xs" variant="ghost" :disabled="cameraBusy" @click="remove"><Trash2 />{{ say('移除', 'Remove') }}</UiButton>
            </div>
            <div v-if="selectedObject" class="director-object-tools">
              <label v-for="(axis, index) in ['X', 'Y', 'Z']" :key="axis" class="director-axis-field">
                <span>{{ axis }}</span>
                <UiInput as-child><input v-model.number="position[index]" type="number" min="-100" max="100" step="0.25" :disabled="cameraBusy" @change="move(index)"></UiInput>
              </label>
            </div>
            <template v-if="selectedObject">
              <div class="director-panel-heading"><span>{{ say('宽 × 深 × 高', 'W × D × H') }}</span><span>{{ selectedSize }}</span></div>
              <label class="director-light-field">
                <span>{{ say('朝向', 'Heading') }}</span>
                <UiInput as-child><input :value="selectedObject.yaw ?? 0" type="range" min="-180" max="180" :disabled="cameraBusy" @input="changeObjectShape('yaw', $event)"></UiInput>
                <output>{{ selectedObject.yaw ?? 0 }}°</output>
              </label>
              <label class="director-light-field">
                <span>{{ say('缩放', 'Scale') }}</span>
                <UiInput as-child><input :value="selectedObject.scale ?? 1" type="range" min=".1" max="5" step=".05" :disabled="cameraBusy" @input="changeObjectShape('scale', $event)"></UiInput>
                <output>{{ (selectedObject.scale ?? 1).toFixed(2) }}×</output>
              </label>
            </template>
          </section>
          <section v-show="panel === 'scene'" class="director-panel director-scene-panel">
            <div class="director-panel-heading"><strong>{{ say('添加物件', 'Add assets') }}</strong><span>{{ objects.length }} / {{ MAX_DIRECTOR_OBJECTS }}</span></div>
            <div v-for="group in assetsByCategory" :key="group.category" class="director-asset-group">
              <span class="director-category-label">{{ group.label }}</span>
              <div class="director-asset-list">
                <UiButton v-for="asset in group.items" :key="asset.kind" :data-asset-kind="asset.kind" variant="secondary" size="xs"
                  :disabled="!modelsReady || cameraBusy || objects.length >= MAX_DIRECTOR_OBJECTS" @click="add(asset.kind)">{{ say(asset.zh, asset.en) }}</UiButton>
              </div>
            </div>
          </section>
          <section v-show="panel === 'light'" class="director-panel director-lighting" :aria-label="say('布光', 'Lighting')">
            <div class="director-panel-heading"><strong>{{ say('布光与光晕', 'Lighting and halo') }}</strong></div>
            <div class="director-light-presets">
              <UiButton v-for="preset in lightPresets" :key="preset.en" variant="custom" :disabled="cameraBusy"
                :aria-pressed="lightFields.every(item => lighting[item.key] === preset.value[item.key])"
                @click="lighting = { ...preset.value }">
                <span :style="{ '--light': preset.value.ambient / 2.5, '--rim': preset.value.halo }"></span>
                {{ say(preset.zh, preset.en) }}
              </UiButton>
            </div>
            <label v-for="setting in lightFields" :key="setting.key" class="director-light-field">
              <span>{{ say(setting.zh, setting.en) }}</span>
              <UiInput as-child><input v-model.number="lighting[setting.key]" type="range" min="0" :max="setting.max" step="0.05" :disabled="cameraBusy"></UiInput>
              <output>{{ lighting[setting.key].toFixed(2) }}</output>
            </label>
          </section>
          </div>
        </aside>
      </div>
      <div v-if="askAI && !viewportError" ref="portal" class="director-assistant" />
      <p v-if="actionError" class="director-error" role="alert">{{ actionError }}</p>
      <footer v-if="!viewportError" class="director-footer">
        <label class="director-frame-select">
          <span>{{ say('截图参考', 'Reference frame') }}</span>
          <UiNativeSelect as-child><select v-model="captureFrame" :disabled="cameraBusy">
            <option v-for="frame in DIRECTOR_FRAMES" :key="frame" :value="frame" :disabled="!canCapture(frame)">{{ frameLabels[frame] }}</option>
          </select></UiNativeSelect>
        </label>
        <UiButton class="director-capture-button" size="sm" variant="secondary" :disabled="cameraBusy || !canCapture(captureFrame)" @click="capture()"><Camera />{{ say('截图到画布', 'Capture to canvas') }}</UiButton>
        <template v-if="shotTitle">
          <UiButton size="sm" variant="secondary" :disabled="cameraBusy" @click="capture('start')">{{ say('当前画面设为首帧', 'Use view as first frame') }}</UiButton>
          <UiButton size="sm" variant="secondary" :disabled="cameraBusy" @click="capture('end')">{{ say('当前画面设为尾帧', 'Use view as last frame') }}</UiButton>
        </template>
        <UiButton size="sm" variant="default" :disabled="cameraBusy" @click="save"><Check />{{ shotTitle ? say('保存并返回', 'Save and return') : say('保存导演场景', 'Save director scene') }}</UiButton>
      </footer>
          </div>
        </section></UiDialogSurface>
      </div>
    </UiDialogFrame>
  </StudioPortal>
  <Teleport v-if="target" :to="target">
    <section class="director-ai" :aria-label="directionTitle()">
      <template v-if="proposal">
        <img :src="proposal.url" :alt="say('AI 布景预览', 'AI staging preview')">
        <div class="director-ai-actions">
          <p class="director-ai-details" role="status">{{ describeProposal(proposal.scene) }}</p>
          <UiButton variant="ghost" size="xs" :disabled="directing" @click="clearProposal">{{ say('放弃', 'Discard') }}</UiButton>
          <UiButton class="director-ai-apply" variant="default" size="xs" :disabled="cameraBusy || directing" @click="applyDirection">
            <Check />{{ say('应用到场景', 'Apply to scene') }}
          </UiButton>
        </div>
      </template>
      <template v-else>
        <div class="director-ai-ideas">
          <UiButton v-if="shotPrompt && direction !== shotPrompt.trim()" variant="ghost" size="xs" :disabled="directing"
            @click="direction = shotPrompt.trim(); focus()">{{ say('用分镜描述', 'Use shot brief') }}</UiButton>
          <UiButton v-for="idea in directionIdeas" :key="idea.label" variant="secondary" size="xs"
            :disabled="directing || direction.length + idea.text.length + 1 > 4000" :title="idea.text"
            @click="direction = [direction.trim(), idea.text].filter(Boolean).join('\n'); focus()">{{ idea.label }}</UiButton>
        </div>
        <div v-if="beforeAI && !directing" class="director-ai-actions">
          <p class="director-ai-details" role="status">{{ say('已应用，可继续调整或保存。', 'Applied. Refine or save your scene.') }}</p>
          <UiButton class="director-ai-undo" variant="ghost" size="xs" :disabled="cameraBusy" @click="undoDirection"><Undo2 />{{ say('撤销布景', 'Undo staging') }}</UiButton>
        </div>
        <p v-else-if="!directionError && !directing" class="director-ai-details">{{ say('结合当前场景设计布景与运镜，预览后再应用。', 'Preview staging and camera moves for this scene before applying them.') }}</p>
      </template>
      <p v-if="directionError" role="alert" class="director-error">{{ directionError }}</p>
    </section>
  </Teleport>
</template>

<style scoped>
.director-modal-overlay { position:fixed; inset:0; z-index:1000; display:grid; place-items:center; padding:12px; background:var(--studio-scrim); backdrop-filter:blur(9px) }
.director-dialog, .director-dialog.ui-dialog-surface[data-slot='dialog-content'][data-state] {
  width:min(1580px,100%); height:min(1100px,100vh - 24px); min-width:0; overflow:hidden; box-sizing:border-box; padding:0; margin:0; border:1px solid var(--ui-stroke); border-radius:15px;
  background:var(--ui-surface); color:var(--ui-ink); font-size:13px; box-shadow:var(--ui-shadow-floating);
  --muted:var(--ui-muted,#a0a4ae); --line:var(--ui-stroke,#313339); --field:var(--ui-field,#24262b);
}
.director-content { position:relative; height:100%; display:grid; grid-template-rows:auto minmax(0,1fr) auto auto }
.director-header, .director-title, .director-footer, .director-panel-heading, .director-panel-heading strong, .director-object-tools, .director-view-tools, .director-frame-select, .director-duration, .director-timeline-controls, .director-timeline-bottom, .director-export-progress, .director-mode-badge, .director-motion-controls { display:flex; align-items:center; gap:8px; min-width:0 }
.director-header, .director-footer { padding:10px 18px }
.director-header { border-bottom:1px solid var(--line) }
.director-title { flex:1; gap:12px; color:var(--muted) }
.director-title strong { color:var(--ui-ink); font-size:15px; white-space:nowrap }
.director-title svg.director-symbol { width:20px; height:20px; color:var(--ui-accent-ink) }
.director-shot-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.director-clay-badge { margin-left:auto; white-space:nowrap; font-size:11px; letter-spacing:.04em }
.director-clay-badge::before { content:''; display:inline-block; width:6px; height:6px; margin-right:7px; vertical-align:2px; background:var(--ui-accent-ink); border-radius:50% }
.director-dialog :deep(svg.lucide) { flex:none; width:15px; height:15px; stroke-width:1.7 }
.director-dialog button { cursor:pointer; transition:color .14s, background .14s }
.director-dialog button:disabled { opacity:.4; cursor:default }
.director-dialog button:focus-visible { outline:2px solid var(--ui-accent-ink); outline-offset:2px }
.director-dialog :deep([data-native-select-trigger]), .director-dialog select, .director-dialog input[type=number] { background:var(--field); border:1px solid transparent; height:30px; border-radius:7px; min-width:0; width:auto; color:var(--ui-ink); padding:4px 8px; font-size:12px; font-variant-numeric:tabular-nums }
.director-dialog :deep([data-native-select-trigger]:hover) { background:var(--ui-hover) }
.director-workspace { display:grid; min-height:0; grid-template-columns:minmax(0,1fr) clamp(290px,26vw,354px) }
.director-workspace[data-unavailable=true] { grid-template-columns:minmax(0,1fr) }
.director-stage, .director-sidebar { display:grid; min-width:0; min-height:0 }
.director-stage { grid-template-rows:auto minmax(135px,1fr) auto; overflow:auto; background:var(--ui-canvas) }
.director-workspace[data-unavailable=true] .director-stage { grid-template-rows:1fr }
.director-sidebar { grid-template-rows:auto minmax(0,1fr); border-left:1px solid var(--line) }
.director-view-tools { padding:9px 16px; border-bottom:1px solid var(--line); flex-wrap:wrap; gap:6px 10px; background:var(--ui-surface) }
.director-view-tools [aria-pressed=true] { color:var(--ui-accent-ink); background:var(--app-accent-soft) }
.director-frame-select, .director-duration, .director-size, .director-timeline-bottom, .director-panel-heading span, .director-category-label, .director-empty-assets, .director-timeline-hint { color:var(--muted); font-size:12px }
.director-size { margin-right:auto; font:11px ui-monospace,monospace }
.director-viewport-wrap { container-type:size; position:relative; display:grid; place-items:center; overflow:hidden; margin:12px 16px; background:var(--studio-matte); border-radius:7px }
.director-viewport { position:relative; width:min(100cqw,100cqh * var(--director-ratio)); aspect-ratio:var(--director-ratio); overflow:hidden; touch-action:none }
.director-viewport :deep(canvas) { display:block; outline:none }
.director-loading { position:absolute; inset:46% 0 auto; text-align:center; color:white }
.director-viewport p { padding:15px; color:var(--app-danger) }
.director-mode-badge { position:absolute; left:14px; bottom:12px; pointer-events:none; padding:4px 8px; border-radius:6px; background:#111214a8; color:#c2c6ce; font-size:11px }
.director-frame-lines, .director-guides { position:absolute; inset:0; pointer-events:none }
.director-frame-lines { inset:12px; border:1px solid #ffffff75; mask:linear-gradient(black,black) top left/13px 13px no-repeat,linear-gradient(black,black) top right/13px 13px no-repeat,linear-gradient(black,black) bottom left/13px 13px no-repeat,linear-gradient(black,black) bottom right/13px 13px no-repeat }
.director-guides::before, .director-guides::after { content:''; position:absolute; border:1px solid #ffffff65; box-shadow:0 0 2px #0004 }
.director-guides[data-guides=thirds]::before { inset:-2px 33.333% }
.director-guides[data-guides=thirds]::after { inset:33.333% -2px }
.director-guides[data-guides=safe]::before { inset:5% }
.director-guides[data-guides=safe]::after { inset:10%; border-style:dashed }
.director-starters { position:absolute; display:flex; align-items:center; gap:6px; padding:7px; border-radius:12px; background:color-mix(in srgb, var(--ui-surface) 95%, transparent); box-shadow:0 10px 40px #0005; color:var(--muted); font-size:12px }
.director-starters span { padding-inline:6px }
.director-starters button { height:34px; padding-inline:11px; border-radius:7px }
.director-starters button:hover { color:var(--ui-accent-ink) }
.director-preview-overlay { position:absolute; inset:0; display:grid; grid-template-rows:minmax(0,1fr) auto; background:var(--studio-matte) }
.director-preview-overlay button { position:absolute; top:8px; right:8px; z-index:1 }
.director-video-preview { display:block; width:100%; height:100%; object-fit:contain }
.director-preview-overlay p { padding:6px; text-align:center }
.director-timeline { display:grid; gap:8px; background:var(--ui-surface); border-top:1px solid var(--line); padding:11px 16px 9px }
.director-timeline-controls { gap:5px }
.director-timeline-controls .director-play { border-radius:50%; background:var(--ui-ink); color:var(--ui-canvas) }
.director-timeline-controls .director-play:hover { background:var(--ui-accent-ink) }
.director-current-time { font:13px ui-monospace,monospace; color:var(--ui-accent-ink); margin-right:auto }
.director-current-time span { color:var(--muted) }
.director-timeline-track { position:relative; margin-inline:8px; padding-top:26px }
.director-ruler { position:absolute; inset:0 0 auto; display:flex; justify-content:space-between; padding-bottom:11px; font:10px ui-monospace,monospace; color:var(--muted); background:repeating-linear-gradient(to right,var(--studio-tick) 0 1px,transparent 1px 2.5%) bottom/100% 5px no-repeat }
.director-lane { height:24px; border-radius:4px; background:linear-gradient(to right,var(--studio-track) var(--cursor),var(--ui-field-hover) var(--cursor)); box-shadow:inset 0 0 0 1px #ffffff09 }
.director-timeline-track input[type=range] { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:ew-resize; appearance:none }
.director-timeline-track input::-webkit-slider-thumb { appearance:none; width:1px; height:1px }
.director-timeline-track:focus-within .director-lane { outline:1px solid var(--studio-accent-border) }
.director-playhead { position:absolute; pointer-events:none; top:17px; bottom:-3px; width:1px; background:var(--ui-accent-ink); left:var(--cursor) }
.director-playhead::before { content:''; position:absolute; top:0; left:-4px; width:9px; height:9px; background:var(--ui-accent-ink); clip-path:polygon(0 0,100% 0,100% 52%,50% 100%,0 52%) }
.director-timeline-track .director-keyframe-marker { display:grid; place-items:center; position:absolute; bottom:0; height:24px; width:16px; padding:0; background:none; border:none; transform:translateX(-50%); color:var(--ui-accent-ink) }
.director-keyframe-marker :deep(svg.lucide) { width:11px; height:11px }
.director-timeline-track .director-keyframe-marker:hover { color:var(--ui-ink); scale:1.12 }
.director-duration input[type=number] { width:62px; height:26px }
.director-key-count { margin-right:auto; border-left:1px solid var(--line); padding-left:10px }
.director-record-hint { font-size:11px }
.director-export-progress progress { width:90px; accent-color:var(--ui-accent-ink) }
.director-tabs { display:grid; grid-auto-flow:column; grid-auto-columns:minmax(0,1fr); padding:0 12px; border-bottom:1px solid var(--line) }
.director-tabs button { display:flex; justify-content:center; align-items:center; gap:5px; min-width:0; padding-inline:2px; height:48px; border:0; border-bottom:2px solid transparent; background:none; font-weight:500; color:var(--muted) }
.director-tabs button:hover { color:var(--ui-ink) }
.director-tabs button[aria-pressed=true] { border-color:var(--ui-accent-ink); color:var(--ui-accent-ink) }
.director-inspector { overflow:auto; scrollbar-width:thin }
.director-panel { display:grid; gap:14px; padding:20px 16px }
.director-assistant { position:absolute; grid-area:2 / 1 / 3 / 2; inset:0; pointer-events:none; z-index:1 }
.director-content:has(.director-assistant) .director-starters { top:12px }
.director-content:has(.director-assistant) .director-mode-badge { top:12px; bottom:auto }
.director-starters + .director-mode-badge { display:none }
.director-ai { display:grid; grid-template-columns:minmax(0,1fr); gap:7px; padding:8px 12px 10px }
.director-ai-ideas, .director-ai-actions { display:flex; align-items:center; flex-wrap:wrap; gap:6px }
.director-ai-ideas button { padding-inline:9px }
.director-ai p { margin:0; padding:0; font-size:12px; line-height:1.5; overflow-wrap:anywhere }
.director-ai .director-ai-details { margin-right:auto; color:var(--ui-muted); font-variant-numeric:tabular-nums }
.director-ai img { width:100%; max-height:160px; object-fit:contain; background:var(--studio-matte); border-radius:8px }
.director-panel + .director-panel { border-top:1px solid var(--line) }
.director-panel.director-object-panel, .director-panel.director-lighting { border-top:0 }
.director-panel-heading { justify-content:space-between }
.director-panel-heading strong { font-weight:550 }
.director-panel-heading span { font-size:11px }
.director-framing-list, .director-light-presets { display:grid; gap:6px; grid-template-columns:repeat(4,minmax(0,1fr)) }
.director-framing-list button, .director-light-presets button { display:grid; place-items:center; gap:5px; padding:4px 4px 6px; border:0; border-radius:7px; background:var(--field); color:var(--ui-ink); font-size:11px }
.director-framing-list svg { width:100%; height:auto; border-radius:5px; background:linear-gradient(var(--ui-stroke),var(--ui-hover)) }
.director-framing-list button:hover, .director-light-presets button:hover, .director-light-presets button[aria-pressed=true] { color:var(--ui-accent-ink); background:var(--app-accent-soft); box-shadow:inset 0 0 0 1px var(--studio-accent-border) }
.director-angle-list { display:grid; gap:6px; grid-template-columns:repeat(3,minmax(0,1fr)) }
.director-angle-list button { padding-inline:4px }
.director-light-field { display:grid; grid-template-columns:auto minmax(70px,1fr) 42px; gap:12px; align-items:center; font-size:12px; color:var(--muted) }
.director-light-field output { text-align:right; font:12px ui-monospace,monospace; color:var(--ui-ink) }
.director-light-field input { appearance:none; min-width:0; width:100%; height:4px; border-radius:4px; background:var(--app-border-strong); cursor:pointer }
.director-light-field input::-webkit-slider-thumb { appearance:none; background:var(--ui-accent-ink); width:12px; height:12px; border-radius:50%; box-shadow:0 1px 4px #0005 }
.director-motion-controls { flex-wrap:wrap }
.director-motion-controls .director-frame-select { flex:1 }
.director-motion-controls :deep([data-native-select-trigger]) { flex:1 }
.director-motion-controls .director-frame-select strong { display:none }
.director-motion-controls button[data-variant=secondary] { background:var(--app-accent-soft); color:var(--ui-accent-ink) }
.director-motion .director-object-tools button { flex:1; padding-inline:5px }
.director-timeline-hint { margin:0; font-size:11px }
.director-asset-group { display:grid; gap:6px }
.director-asset-group .director-asset-list { display:flex; flex-wrap:wrap; gap:6px }
.director-asset-group button { padding-inline:8px }
.director-object-tools :deep([data-native-select-trigger]) { flex:1 }
.director-axis-field { display:flex; flex:1; align-items:center; gap:4px; min-width:0; color:var(--muted); font-size:11px }
.director-axis-field input[type=number] { flex:1; padding-inline:6px; width:50px }
.director-light-presets { grid-template-columns:repeat(2,1fr) }
.director-light-presets button { gap:10px; padding:16px }
.director-light-presets span { height:44px; width:44px; border-radius:50%; background:radial-gradient(circle at 33% 23%,#fff,rgba(255,255,255,var(--light)) 45%,#151619 80%); box-shadow:inset -3px -2px 5px rgba(255,255,255,var(--rim)) }
.director-footer { justify-content:flex-end; flex-wrap:wrap; border-top:1px solid var(--line) }
.director-capture-button { margin-right:auto }
.director-error { padding:8px 16px; font-size:12px; color:var(--app-danger) }
@media (max-width:980px) {
  .director-workspace { grid-template-columns:minmax(0,1fr) 266px }
  .director-panel { padding:14px 12px }
  .director-view-tools, .director-timeline { padding-inline:10px; gap:6px }
  .director-view-tools .director-frame-select > span, .director-current-time span, .director-record-hint { display:none }
  .director-starters span { display:none }
  .director-footer, .director-header { padding:8px 10px; gap:5px }
  .director-footer button { padding-inline:8px }
  .director-timeline-bottom { flex-wrap:wrap }
  .director-viewport-wrap { margin:8px 10px }
}
@media (max-width:760px) {
  .director-workspace { grid-template-columns:minmax(0,1fr); overflow:auto }
  .director-sidebar, .director-stage { overflow:visible; min-height:auto }
  .director-stage { grid-template-rows:auto minmax(200px,44vh) auto }
  .director-size { font-size:0 }
  .director-starters, .director-view-tools, .director-timeline-controls { flex-wrap:wrap }
}
</style>
