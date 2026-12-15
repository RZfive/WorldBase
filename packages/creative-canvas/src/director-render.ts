import {
  AdditiveBlending, AmbientLight, BoxGeometry, Color, ConeGeometry, CylinderGeometry, DirectionalLight, ExtrudeGeometry, GridHelper,
  Group, IcosahedronGeometry, Mesh, MeshStandardMaterial,
  PerspectiveCamera, PlaneGeometry, Scene, ShaderMaterial, ShadowMaterial, Shape, SphereGeometry, TorusGeometry, Vector3, WebGLRenderer,
} from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import type { BufferGeometry } from 'three'
import { DIRECTOR_ASSETS_BY_KIND } from './director-assets.ts'
import type { DirectorAssetCategory } from './director-assets.ts'
import { DEFAULT_DIRECTOR_DURATION_SECONDS, DEFAULT_DIRECTOR_LIGHTING, DIRECTOR_FRAME_SIZES, readDirectorScene, sampleDirectorAnimation } from './director-scene.ts'
import type { DirectorAnimationSample, DirectorFrame, DirectorObject, DirectorState, Primitive } from './director-scene.ts'

const ANIMATION_FPS = 24
const MIN_VIDEO_BYTES = 128
const VIDEO_MIME = 'video/webm'
const VIDEO_CODEC = `${VIDEO_MIME};codecs=vp8`
const CLAY_COLOR = '#f2f1ed'

function clayMesh (geometry: BufferGeometry, position: [number, number, number], parent: Group) {
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: CLAY_COLOR, roughness: 0.92 }))
  mesh.position.set(...position)
  mesh.castShadow = true
  parent.add(mesh)
  return mesh
}

function roundedBox (width: number, height: number, depth: number, position: [number, number, number], parent: Group) {
  return clayMesh(new BoxGeometry(width, height, depth), position, parent)
}

function segment (first: Vector3, second: Vector3, radius: number, parent: Group) {
  const offset = second.clone().sub(first)
  if (offset.lengthSq() < 0.0001) return
  const mesh = clayMesh(new CylinderGeometry(radius, radius, offset.length(), 8),
    [(first.x + second.x) / 2, (first.y + second.y) / 2, (first.z + second.z) / 2], parent)
  mesh.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), offset.normalize())
  return mesh
}

function personMesh (kind: Primitive): Group {
  const group = new Group()
  const height = kind === 'person-child' ? 0.65 : kind === 'person-tall' ? 1.55 : 1.22
  const seated = kind === 'person-seated'
  const hip = seated ? .28 : .5
  const point = (x: number, y: number, z = 0) => new Vector3(x, y, z).multiplyScalar(height)
  const joint = (position: Vector3, width: number, length = width, depth = width) => {
    const mesh = clayMesh(new SphereGeometry(1, 12, 10), position.toArray(), group)
    mesh.scale.set(width * height, length * height, depth * height)
  }
  joint(point(0, hip), .1, .08, .08)
  joint(point(0, hip + .15), .11, .16, .072)
  joint(point(0, hip + .25), .134, .08, .08)
  segment(point(0, hip + .3), point(0, hip + .4), height * .04, group)
  joint(point(0, hip + .422, .012), .062, .078, .069)
  joint(point(0, hip + .417, .077), .013, .015, .016)
  for (const side of [-1, 1]) {
    const shoulder = point(.12 * side, hip + .25)
    const elbow = point(.15 * side, hip + .09, -.02)
    const hand = point(.155 * side, hip - .066, .03)
    const thigh = point(.056 * side, hip)
    const knee = point(.065 * side, .27, seated ? .23 : .02)
    const foot = point(.083 * side, .034, seated ? .23 : 0)
    for (const [from, to, radius] of [
      [shoulder, elbow, .036], [elbow, hand, .03], [thigh, knee, .053], [knee, foot, .041],
    ] as const) {
      segment(from, to, radius * height, group)
      joint(from, radius)
    }
    joint(hand, .029, .05, .033)
    joint(foot.add(point(0, 0, .032)), .046, .034, .078)
  }
  return group
}

function carMesh (kind: Primitive): Group {
  const group = new Group()
  const size = kind === 'bus' ? { width: 3.2, height: 1.35, depth: 1.18 } : kind === 'van' ? { width: 2.5, height: 1.15, depth: 1.1 } : { width: 2.25, height: 0.92, depth: 1 }
  clayMesh(new RoundedBoxGeometry(size.width, size.height * .48, size.depth, 2, .12), [0, size.height * .4, 0], group)
  if (kind === 'car') {
    const cabin = new Shape()
    cabin.moveTo(-.8, .54)
    cabin.lineTo(-.54, .87)
    cabin.lineTo(.18, .87)
    cabin.lineTo(.6, .54)
    cabin.closePath()
    const windows = clayMesh(new ExtrudeGeometry(cabin, { depth: .75, bevelThickness: .04, bevelSize: .04, bevelSegments: 2 }), [0, 0, -.375], group)
    windows.material.color.set('#d5d6d7')
    clayMesh(new RoundedBoxGeometry(.8, .06, .86, 2, .03), [-.18, .91, 0], group)
    roundedBox(.06, .36, .85, [-.21, .72, 0], group)
    for (const side of [-1, 1]) {
      roundedBox(.03, .09, .21, [1.12, .44, side * .31], group)
    }
  } else {
    clayMesh(new RoundedBoxGeometry(size.width * .91, size.height * .43, size.depth * .92, 2, .08), [-size.width * .03, size.height * .77, 0], group)
    for (let i = 0; i < 4; i++) {
      const window = roundedBox(size.width * .17, size.height * .23, size.depth * .93, [size.width * (i * .21 - .34), size.height * .78, 0], group)
      window.material.color.set('#d5d6d7')
    }
  }
  const count = kind === 'bus' ? 3 : 2
  for (let index = 0; index < count; index += 1) {
    const position = -size.width * .25 + (size.width * .5 / Math.max(count - 1, 1)) * index
    for (const side of [-1, 1]) {
      const wheel = clayMesh(new CylinderGeometry(.25, .25, .15, 24), [position, .25, side * size.depth * .47], group)
      wheel.material.color.set('#b8bbc0')
      wheel.rotation.x = Math.PI / 2
      const hub = clayMesh(new CylinderGeometry(.15, .15, .04, 24), [position, .25, side * (size.depth * .47 + .07)], group)
      hub.rotation.x = Math.PI / 2
    }
  }
  return group
}

function bicycleMesh (): Group {
  const group = new Group()
  for (const x of [-.66, .66]) clayMesh(new TorusGeometry(.34, .035, 6, 22), [x, .38, 0], group)
  const front = new Vector3(.66, .38, 0)
  const rear = new Vector3(-.66, .38, 0)
  const crank = new Vector3(-.02, .34, 0)
  const saddle = new Vector3(-.2, .86, 0)
  const handle = new Vector3(.5, .86, 0)
  segment(front, crank, .035, group)
  segment(crank, rear, .035, group)
  segment(rear, saddle, .035, group)
  segment(saddle, crank, .035, group)
  segment(saddle, handle, .035, group)
  segment(handle, front, .035, group)
  segment(new Vector3(.47, .55, 0), handle, .03, group)
  segment(new Vector3(-.05, .26, -.12), new Vector3(-.05, .26, .12), .035, group)
  return group
}

function houseMesh (kind: Primitive): Group {
  const group = new Group()
  const tall = kind === 'building' ? 4 : kind === 'store' ? 2.5 : 1.8
  const width = kind === 'building' ? 2.3 : kind === 'store' ? 2.6 : 2.25
  const depth = kind === 'building' ? 2 : 1.9
  roundedBox(width, tall, depth, [0, tall / 2, 0], group)
  if (kind === 'house') {
    clayMesh(new ConeGeometry(1.75, .95, 4), [0, tall + .47, 0], group).rotation.y = Math.PI / 4
  } else {
    roundedBox(width + .16, .13, depth + .16, [0, tall - .06, 0], group)
  }
  const windows = kind === 'building' ? 2 : kind === 'store' ? 2 : 0
  for (let row = 0; row < (kind === 'building' ? 5 : windows ? 1 : 0); row += 1) {
    for (let col = 0; col < windows; col += 1) roundedBox(.34, .38, .035, [col ? .57 : -.57, .55 + row * .62, depth / 2 + .02], group)
  }
  roundedBox(kind === 'house' ? .5 : .62, 1.16, .06, [0, .58, depth / 2 + .035], group)
  return group
}

function treeMesh (kind: Primitive): Group {
  const group = new Group()
  const height = kind === 'pine' ? 2.4 : 2.1
  clayMesh(new CylinderGeometry(.11, .17, height * .42, 9), [0, height * .21, 0], group)
  if (kind === 'pine') {
    clayMesh(new ConeGeometry(.92, height * .52, 9), [0, height * .58, 0], group)
    clayMesh(new ConeGeometry(.69, height * .43, 9), [0, height * .82, 0], group)
    clayMesh(new ConeGeometry(.44, height * .34, 9), [0, height * 1.04, 0], group)
  } else {
    clayMesh(new IcosahedronGeometry(.72, 1), [0, height * .59, 0], group)
    clayMesh(new IcosahedronGeometry(.55, 1), [.48, height * .67, .08], group)
    clayMesh(new IcosahedronGeometry(.57, 1), [-.45, height * .7, -.05], group)
  }
  return group
}

function propMesh (kind: Primitive): Group {
  const group = new Group()
  if (kind === 'box') roundedBox(1.4, 1.4, 1.4, [0, 0, 0], group)
  else if (kind === 'sphere') clayMesh(new SphereGeometry(.75, 24, 16), [0, 0, 0], group)
  else if (kind === 'cylinder') clayMesh(new CylinderGeometry(.62, .8, 1.65, 24), [0, 0, 0], group)
  else if (kind === 'lamp') {
    clayMesh(new CylinderGeometry(.035, .065, 2.3, 9), [0, 1.15, 0], group)
    segment(new Vector3(0, 2.28, 0), new Vector3(.43, 2.48, 0), .035, group)
    clayMesh(new SphereGeometry(.2, 14, 12), [.43, 2.43, 0], group)
  } else {
    roundedBox(1.4, .11, .43, [0, .52, 0], group)
    for (const x of [-.55, .55]) {
      roundedBox(.1, .56, .12, [x, .27, .17], group)
      roundedBox(.1, .56, .12, [x, .27, -.17], group)
    }
  }
  return group
}

const assetMeshes: Record<DirectorAssetCategory, (kind: Primitive) => Group> = {
  people: personMesh,
  vehicles: kind => kind === 'bicycle' ? bicycleMesh() : carMesh(kind),
  buildings: houseMesh,
  trees: treeMesh,
  primitives: propMesh,
  props: propMesh,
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
  const group = assetMeshes[DIRECTOR_ASSETS_BY_KIND.get(object.kind)!.category](object.kind)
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
