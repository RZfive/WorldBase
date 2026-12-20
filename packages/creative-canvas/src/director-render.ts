import {
  AdditiveBlending, AmbientLight, Box3, BoxGeometry, Color, CylinderGeometry, DirectionalLight, GridHelper,
  Group, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene, ShaderMaterial, ShadowMaterial,
  SphereGeometry, Vector3, WebGLRenderer,
} from 'three'
import { DIRECTOR_ASSETS, directorAssetFloorOffset } from './director-assets.ts'
import { DEFAULT_DIRECTOR_DURATION_SECONDS, DEFAULT_DIRECTOR_LIGHTING, DIRECTOR_FRAME_SIZES, readDirectorScene, sampleDirectorAnimation } from './director-scene.ts'
import type { DirectorAnimationSample, DirectorFrame, DirectorObject, DirectorState, Primitive } from './director-scene.ts'

const ANIMATION_FPS = 24
const MIN_VIDEO_BYTES = 128
const VIDEO_MIME = 'video/webm'
const VIDEO_CODEC = `${VIDEO_MIME};codecs=vp8`
const CLAY_COLOR = '#f2f1ed'

// Vite emits the binary beside the renderer. Only load it for 3D work.
async function bundledModels () {
  const response = await fetch(new URL('./director-models.glb', import.meta.url))
  if (!response.ok) throw new Error('Cannot read director assets')
  return response.arrayBuffer()
}

const templates = new Map<Primitive, Group>()
let loading: Promise<void> | undefined
async function loadTemplates (bytes?: ArrayBuffer) {
  const [{ GLTFLoader }, source] = await Promise.all([
    import('three/addons/loaders/GLTFLoader.js'), bytes ?? bundledModels(),
  ])
  const { scene } = await new GLTFLoader().parseAsync(source, '')
  scene.updateMatrixWorld(true)
  for (const { kind, category } of DIRECTOR_ASSETS) {
    if (category === 'primitives') continue
    const mesh = scene.getObjectByName(kind)
    if (!mesh) throw new Error('Missing director model ' + kind)
    const group = new Group()
    mesh.traverse(part => {
      if (!(part instanceof Mesh)) return
      const geometry = part.geometry.applyMatrix4(part.matrixWorld)
      const child = new Mesh(geometry, part.material)
      child.castShadow = child.receiveShadow = true
      group.add(child)
    })
    templates.set(kind, group)
  }
}

export function loadDirectorModels (bytes?: ArrayBuffer) {
  return loading ??= loadTemplates(bytes).catch(error => {
    loading = undefined
    throw error
  })
}

function modelInstance (kind: Primitive) {
  const group = new Group()
  if (kind === 'box' || kind === 'sphere' || kind === 'cylinder') {
    const geometry = kind === 'box' ? new BoxGeometry(1.4, 1.4, 1.4)
      : kind === 'sphere' ? new SphereGeometry(.75, 32, 24) : new CylinderGeometry(.62, .8, 1.65, 32)
    const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: CLAY_COLOR, roughness: .92 }))
    mesh.castShadow = mesh.receiveShadow = true
    group.add(mesh)
    return group
  }
  const template = templates.get(kind)
  if (!template) throw new Error('Load director models before creating the scene')
  // Each viewport / export owns its GPU resources and disposes them independently.
  for (const part of template.children) {
    if (!(part instanceof Mesh)) continue
    const mesh = new Mesh(part.geometry.clone(), part.material.clone())
    mesh.castShadow = mesh.receiveShadow = true
    group.add(mesh)
  }
  return group
}

// Find an empty patch beside the set from actual, rotated model bounds.
export function placeDirectorAsset (group: Group, groups: Iterable<Group>) {
  const bounds = new Box3().setFromObject(group)
  const size = bounds.getSize(new Vector3())
  const occupied = Array.from(groups, item => new Box3().setFromObject(item))
  const offset = new Vector3()
  let best = Infinity
  const xs = [0], zs = [0]
  for (const box of occupied) {
    xs.push(box.max.x - bounds.min.x + .35, box.min.x - bounds.max.x - .35)
    zs.push(box.min.z - bounds.max.z - .35, box.max.z - bounds.min.z + .35)
  }
  for (const x of xs) for (const z of zs) {
    const distance = Math.hypot(x, z * (size.y > 3 && z < 0 ? .85 : 1.35))
    if (distance >= best || Math.abs(x) > 100 || Math.abs(z) > 100) continue
    const area = bounds.clone().translate(new Vector3(x, 0, z)).expandByScalar(.15)
    if (occupied.some(box => box.intersectsBox(area))) continue
    best = distance
    offset.set(x, 0, z)
  }
  return offset.setY(directorAssetFloorOffset(group.userData.kind)).toArray()
}

function makeDirectorGlow () {
  const glow = new Mesh(new PlaneGeometry(14, 14), new ShaderMaterial({
    uniforms: {
      haloIntensity: { value: DEFAULT_DIRECTOR_LIGHTING.halo },
      haloTint: { value: new Color('#adbfff') },
    },
    vertexShader: `
      varying vec2 surfaceUv;
      void main() {
        surfaceUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float haloIntensity;
      uniform vec3 haloTint;
      varying vec2 surfaceUv;
      void main() {
        float falloff = 1.0 - smoothstep(0.0, 1.0, length(surfaceUv * 2.0 - 1.0));
        gl_FragColor = vec4(haloTint, falloff * falloff * haloIntensity * 0.42);
        #include <colorspace_fragment>
      }
    `,
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  }))
  glow.name = 'director-halo-glow'
  glow.rotation.x = -Math.PI / 2
  glow.position.y = -.012
  return glow
}

export function createDirectorScene (showGrid = true) {
  const scene = new Scene()
  scene.background = new Color('#242936')
  const grid = new GridHelper(40, 40, '#929cad', '#49515d')
  grid.name = 'director-floor-grid'
  grid.visible = showGrid
  scene.add(grid)
  const ambient = new AmbientLight('#ffffff', DEFAULT_DIRECTOR_LIGHTING.ambient)
  ambient.name = 'director-ambient'
  scene.add(ambient)
  const key = new DirectionalLight('#ffffff', DEFAULT_DIRECTOR_LIGHTING.key)
  key.name = 'director-key'
  key.position.set(6, 21, 15)
  key.castShadow = true
  Object.assign(key.shadow.camera, { left: -14, right: 14, top: 14, bottom: -14, far: 60 })
  key.shadow.camera.updateProjectionMatrix()
  key.shadow.mapSize.set(1024, 1024)
  key.shadow.radius = 2
  key.shadow.normalBias = .012
  key.shadow.bias = -.00015
  const ground = new Mesh(new PlaneGeometry(40, 40), new ShadowMaterial({ opacity: .38, depthWrite: false }))
  ground.rotation.x = -Math.PI / 2
  ground.position.y = -.005
  ground.receiveShadow = true
  scene.add(key, ground)
  const halo = new DirectionalLight('#eef4ff', DEFAULT_DIRECTOR_LIGHTING.halo * 2)
  halo.name = 'director-halo'
  halo.position.set(-5, 3, -4)
  scene.add(halo, makeDirectorGlow())
  return scene
}

export function applyDirectorLighting (scene: Scene, lighting = DEFAULT_DIRECTOR_LIGHTING) {
  const ambient = scene.getObjectByName('director-ambient') as AmbientLight | undefined
  const key = scene.getObjectByName('director-key') as DirectionalLight | undefined
  const halo = scene.getObjectByName('director-halo') as DirectionalLight | undefined
  const glow = scene.getObjectByName('director-halo-glow') as Mesh<PlaneGeometry, ShaderMaterial> | undefined
  if (ambient) ambient.intensity = lighting.ambient
  if (key) key.intensity = lighting.key
  if (halo) halo.intensity = lighting.halo * 2
  if (glow) {
    glow.visible = lighting.halo > 0
    glow.material.uniforms.haloIntensity!.value = lighting.halo
  }
}

export function makeDirectorMesh (object: DirectorObject): Group {
  const group = modelInstance(object.kind)
  group.name = object.id
  group.userData.directorObjectId = object.id
  group.userData.kind = object.kind
  applyDirectorTransform(group, object)
  return group
}

export function applyDirectorTransform (group: Group, object: DirectorObject) {
  group.position.fromArray(object.position)
  group.rotation.y = (object.yaw ?? 0) * Math.PI / 180
  group.scale.setScalar(object.scale ?? 1)
}

export function disposeDirectorScene (scene: Scene) {
  scene.traverse(object => {
    if (object instanceof DirectionalLight) object.dispose()
    const mesh = object as Mesh
    if (mesh.geometry) mesh.geometry.dispose()
    if (mesh.material) for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) material.dispose()
  })
}

function resolveFrame (state: DirectorState, frame: DirectorFrame, time?: number): DirectorAnimationSample {
  if (time !== undefined) return sampleDirectorAnimation(state, time)
  if (frame === 'current') return { pose: state.pose, objects: {} }
  if (state.keyframes?.length) {
    const sample = sampleDirectorAnimation(state, frame === 'start' ? 0 : state.duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS)
    return { ...sample, pose: state[frame] ?? sample.pose }
  }
  const pose = state[frame]
  if (!pose) throw new Error(`The director has no ${frame} camera pose.`)
  return { pose, objects: {} }
}

function blobFromCanvas (canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob)
    else reject(new Error(`Could not export the director render as ${mimeType}.`))
  }, mimeType, quality))
}

function setupRenderer (state: DirectorState) {
  const scene = createDirectorScene(state.grid)
  const [width, height] = DIRECTOR_FRAME_SIZES[state.aspect ?? '16:9']
  let allocatedRenderer: WebGLRenderer | undefined
  const dispose = () => {
    disposeDirectorScene(scene)
    allocatedRenderer?.dispose()
    allocatedRenderer?.forceContextLoss()
  }
  try {
    const renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' })
    allocatedRenderer = renderer
    renderer.shadowMap.enabled = true
    renderer.setSize(width, height, false)
    applyDirectorLighting(scene, state.lighting)
    const groups = state.objects.map(object => {
      const group = makeDirectorMesh(object)
      scene.add(group)
      return { object, group }
    })
    const camera = new PerspectiveCamera(state.pose.fov, width / height, .1, 200)
    const render = ({ pose, objects }: DirectorAnimationSample) => {
      camera.fov = pose.fov
      camera.position.fromArray(pose.position)
      camera.lookAt(...pose.target)
      camera.updateProjectionMatrix()
      for (const { object, group } of groups) {
        group.position.fromArray(Object.hasOwn(objects, object.id) ? objects[object.id]! : object.position)
      }
      renderer.render(scene, camera)
    }
    return { canvas: renderer.domElement, render, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}

export async function renderDirectorFrame (raw: string | undefined, frame: DirectorFrame, time?: number): Promise<Blob> {
  const state = readDirectorScene(raw)
  const sample = resolveFrame(state, frame, time)
  await loadDirectorModels()
  const prepared = setupRenderer(state)
  try {
    prepared.render(sample)
    return await blobFromCanvas(prepared.canvas, 'image/png')
  } finally {
    prepared.dispose()
  }
}

export async function renderDirectorAnimation (
  raw: string | undefined,
  options: { signal?: AbortSignal; onProgress?: (progress: number) => void } = {},
): Promise<Blob> {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  if (typeof MediaRecorder !== 'function' || typeof HTMLCanvasElement === 'undefined' ||
    typeof HTMLCanvasElement.prototype.captureStream !== 'function') {
    throw new Error('Animation video export is unavailable in this Chromium build.')
  }
  const mimeType = [VIDEO_CODEC, VIDEO_MIME].find(type => MediaRecorder.isTypeSupported(type))
  if (!mimeType) throw new Error('Animation video export is unavailable in this Chromium build.')
  const state = readDirectorScene(raw)
  const duration = state.duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS
  await loadDirectorModels()
  signal?.throwIfAborted()
  const prepared = setupRenderer(state)
  let stream: MediaStream | undefined
  let recorder: MediaRecorder | undefined
  let captureTrack: CanvasCaptureMediaStreamTrack | undefined
  let manualFrameCapture = false
  let abort: (() => void) | undefined
  let contextLost: (() => void) | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    // Compile the scene and shadow shaders before starting the recorder.
    // Otherwise a cold GPU can spend most of a short shot on its first frame.
    prepared.render(sampleDirectorAnimation(state, 0))
    signal?.throwIfAborted()
    stream = prepared.canvas.captureStream(0)
    captureTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined
    manualFrameCapture = typeof captureTrack?.requestFrame === 'function'
    if (!manualFrameCapture) {
      stream.getTracks().forEach(track => track.stop())
      stream = prepared.canvas.captureStream(ANIMATION_FPS)
      captureTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined
    }
    if (!captureTrack) throw new Error('Canvas video capture is unavailable.')
    const recording = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 3_000_000,
    })
    recorder = recording
    const frameCount = Math.ceil(duration * ANIMATION_FPS)
    const frameInterval = duration * 1000 / frameCount
    const chunks: Blob[] = []
    return await new Promise<Blob>((resolve, reject) => {
      let finishing = false
      recording.addEventListener('dataavailable', event => {
        if (event.data.size > 0) chunks.push(event.data)
      })
      recording.addEventListener('error', () => reject(new Error('Could not record the director animation.')), { once: true })
      recording.addEventListener('stop', () => {
        const recordedType = recording.mimeType || chunks.find(chunk => chunk.type)?.type || mimeType
        const video = new Blob(chunks, { type: recordedType })
        if (!finishing || video.size < MIN_VIDEO_BYTES) reject(new Error('The director animation produced no complete video.'))
        else resolve(video)
      }, { once: true })
      abort = () => reject(signal?.reason)
      contextLost = () => reject(new Error('The director animation lost its WebGL context.'))
      signal?.addEventListener('abort', abort, { once: true })
      prepared.canvas.addEventListener('webglcontextlost', contextLost, { once: true })
      signal?.throwIfAborted()
      recording.start()
      let startedAt = 0
      const draw = (next: number) => {
        try {
          signal?.throwIfAborted()
          const elapsed = next === 0 ? 0 : performance.now() - startedAt
          const index = Math.min(frameCount, Math.max(next, Math.floor(elapsed / frameInterval)))
          prepared.render(sampleDirectorAnimation(state, duration * index / frameCount))
          if (manualFrameCapture) captureTrack?.requestFrame()
          if (next === 0) startedAt = performance.now()
          onProgress?.(index / frameCount)
          if (index < frameCount) {
            timeout = setTimeout(() => draw(index + 1), Math.max(0, startedAt + frameInterval * (index + 1) - performance.now()))
          } else {
            timeout = setTimeout(() => {
              try {
                finishing = true
                recording.stop()
                timeout = setTimeout(() => reject(new Error('Timed out finalizing the director video.')), 5000)
              } catch (error) { reject(error) }
            }, frameInterval)
          }
        } catch (error) { reject(error) }
      }
      draw(0)
    })
  } finally {
    clearTimeout(timeout)
    if (abort) signal?.removeEventListener('abort', abort)
    if (contextLost) prepared.canvas.removeEventListener('webglcontextlost', contextLost)
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop()
    } finally {
      stream?.getTracks().forEach(track => track.stop())
      prepared.dispose()
    }
  }
}
