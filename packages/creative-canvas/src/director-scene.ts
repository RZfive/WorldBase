import { DIRECTOR_ASSETS } from './director-assets.ts'
import type { DirectorAssetKind } from './director-assets.ts'

export type XYZ = [number, number, number]
export const DIRECTOR_PRIMITIVES: readonly DirectorAssetKind[] = DIRECTOR_ASSETS.map(asset => asset.kind)
export const DIRECTOR_FRAMES = ['current', 'start', 'end'] as const
export type Primitive = DirectorAssetKind
export type DirectorFrame = typeof DIRECTOR_FRAMES[number]
export type DirectorObject = { id: string; kind: Primitive; position: XYZ; yaw?: number; scale?: number }
export const DIRECTOR_FRAME_SIZES = {
  '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960],
  '4:3': [1120, 840], '3:4': [840, 1120], '21:9': [1400, 600],
} as const
export type DirectorAspect = keyof typeof DIRECTOR_FRAME_SIZES
export function directorAspect (ratio?: string): DirectorAspect {
  return typeof ratio === 'string' && Object.hasOwn(DIRECTOR_FRAME_SIZES, ratio) ? ratio as DirectorAspect : '16:9'
}
export type DirectorPose = { position: XYZ; target: XYZ; fov: number }
export type DirectorLighting = { ambient: number; key: number; halo: number }
export type DirectorKeyframe = { time: number; pose: DirectorPose; objects: Record<string, XYZ> }
export type DirectorAnimationSample = { pose: DirectorPose; objects: Record<string, XYZ> }
export type DirectorState = {
  objects: DirectorObject[]
  pose: DirectorPose
  aspect?: DirectorAspect
  grid?: boolean
  start?: DirectorPose
  end?: DirectorPose
  lighting?: DirectorLighting
  keyframes?: DirectorKeyframe[]
  duration?: number
}

export const DEFAULT_DIRECTOR_POSE: DirectorPose = { position: [5, 4, 7], target: [0, 0.6, 0], fov: 42 }
export const MAX_DIRECTOR_OBJECTS = 32
export const MAX_DIRECTOR_KEYFRAMES = 48
export const MAX_DIRECTOR_DURATION_SECONDS = 30
export const MAX_DIRECTOR_STATE_LENGTH = 100_000
export const DEFAULT_DIRECTOR_DURATION_SECONDS = 3
export const DEFAULT_DIRECTOR_LIGHTING: DirectorLighting = { ambient: 1, key: 2.3, halo: 0.4 }

const KIND_SET = new Set<string>(DIRECTOR_PRIMITIVES)
export const MAX_DIRECTOR_COORDINATE = 100
const OBJECT_ID_PATTERN = /^[a-z\d][a-z\d_-]{0,63}$/i

export function isVector (value: unknown): value is XYZ {
  return Array.isArray(value) && value.length === 3 && value.every(field => typeof field === 'number' && Number.isFinite(field) && Math.abs(field) <= MAX_DIRECTOR_COORDINATE)
}

function finiteClamp (value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback
}

function normalizedVector (value: unknown): XYZ | undefined {
  return isVector(value) ? [...value] : undefined
}

function parsePose (raw: unknown): DirectorPose | undefined {
  if (!raw || typeof raw !== 'object') return
  const { position, target, fov } = raw as DirectorPose
  const parsedPosition = normalizedVector(position)
  const parsedTarget = normalizedVector(target)
  if (!parsedPosition || !parsedTarget || typeof fov !== 'number' || !Number.isFinite(fov) || fov < 15 || fov > 95 ||
    parsedPosition.every((axis, index) => axis === parsedTarget[index])) return
  return { position: parsedPosition, target: parsedTarget, fov }
}

function parseObjectPositions (raw: unknown, objectIds: ReadonlySet<string>): Record<string, XYZ> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const entries = Object.entries(raw)
  if (entries.length > objectIds.size || entries.some(([id, position]) => !objectIds.has(id) || !isVector(position))) return
  return Object.fromEntries(entries.map(([id, position]) => [id, [...(position as XYZ)]]))
}

function parseKeyframes (raw: unknown, objectIds: ReadonlySet<string>, duration: number): DirectorKeyframe[] | undefined {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > MAX_DIRECTOR_KEYFRAMES) return
  const frames: DirectorKeyframe[] = []
  for (const frame of raw) {
    if (!frame || typeof frame !== 'object') return
    const value = frame as DirectorKeyframe
    const pose = parsePose(value.pose)
    const objects = parseObjectPositions(value.objects, objectIds)
    if (!pose || !objects || typeof value.time !== 'number' || !Number.isFinite(value.time) || value.time < 0 || value.time > duration) return
    frames.push({ time: value.time, pose, objects })
  }
  frames.sort((first, second) => first.time - second.time)
  if (frames.some((frame, index) => index > 0 && frame.time - frames[index - 1]!.time < 0.01)) return
  return frames
}

function parseLighting (raw: unknown): DirectorLighting | undefined {
  if (raw === undefined) return { ...DEFAULT_DIRECTOR_LIGHTING }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const lighting = raw as DirectorLighting
  if (![lighting.ambient, lighting.key, lighting.halo].every(value => typeof value === 'number' && Number.isFinite(value))) return
  return {
    ambient: finiteClamp(lighting.ambient, DEFAULT_DIRECTOR_LIGHTING.ambient, 0, 2.5),
    key: finiteClamp(lighting.key, DEFAULT_DIRECTOR_LIGHTING.key, 0, 5),
    halo: finiteClamp(lighting.halo, DEFAULT_DIRECTOR_LIGHTING.halo, 0, 1),
  }
}

function fallbackScene (): DirectorState {
  return { objects: [], pose: DEFAULT_DIRECTOR_POSE, lighting: { ...DEFAULT_DIRECTOR_LIGHTING }, duration: DEFAULT_DIRECTOR_DURATION_SECONDS, keyframes: [] }
}

export function parseDirectorScene (raw: unknown): DirectorState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const { objects: rawObjects, pose: rawPose, start: rawStart, end: rawEnd, lighting: rawLighting, keyframes: rawKeyframes } = raw as DirectorState
  if (!Array.isArray(rawObjects) || rawObjects.length > MAX_DIRECTOR_OBJECTS) return
  const duration = finiteClamp((raw as DirectorState).duration, DEFAULT_DIRECTOR_DURATION_SECONDS, 0.25, MAX_DIRECTOR_DURATION_SECONDS)
  const objects: DirectorObject[] = []
  const usedIds = new Set<string>()
  for (const [index, item] of rawObjects.entries()) {
    if (!item || typeof item !== 'object' || !KIND_SET.has(item.kind) || !isVector(item.position)) return
    const id = typeof item.id === 'string' && OBJECT_ID_PATTERN.test(item.id) && !usedIds.has(item.id)
      ? item.id
      : `object-${index}`
    if (usedIds.has(id)) return
    usedIds.add(id)
    const yaw = finiteClamp(item.yaw, 0, -180, 180)
    const scale = finiteClamp(item.scale, 1, .1, 5)
    objects.push({ id, kind: item.kind, position: [...item.position], ...(yaw ? { yaw } : {}), ...(scale !== 1 ? { scale } : {}) })
  }
  const camera = parsePose(rawPose)
  const start = rawStart === undefined ? undefined : parsePose(rawStart)
  const end = rawEnd === undefined ? undefined : parsePose(rawEnd)
  const lighting = parseLighting(rawLighting)
  const keyframes = parseKeyframes(rawKeyframes, usedIds, duration)
  if (!camera || (rawStart !== undefined && !start) || (rawEnd !== undefined && !end) || !lighting || !keyframes) return
  return {
    objects,
    pose: camera,
    ...((raw as DirectorState).aspect ? { aspect: directorAspect((raw as DirectorState).aspect) } : {}),
    ...((raw as DirectorState).grid === false ? { grid: false } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    lighting,
    keyframes,
    duration,
  }
}

export function readDirectorScene (raw?: string): DirectorState {
  try {
    if (raw && raw.length <= MAX_DIRECTOR_STATE_LENGTH) {
      const parsed = parseDirectorScene(JSON.parse(raw))
      if (parsed) return parsed
    }
  } catch {}
  return fallbackScene()
}

function interpolateNumber (first: number, second: number, amount: number): number {
  return first + (second - first) * amount
}

function interpolateVector (first: XYZ, second: XYZ, amount: number): XYZ {
  return [interpolateNumber(first[0], second[0], amount), interpolateNumber(first[1], second[1], amount), interpolateNumber(first[2], second[2], amount)]
}

function interpolatePose (first: DirectorPose, second: DirectorPose, amount: number): DirectorPose {
  return {
    position: interpolateVector(first.position, second.position, amount),
    target: interpolateVector(first.target, second.target, amount),
    fov: interpolateNumber(first.fov, second.fov, amount),
  }
}

export function sampleDirectorAnimation (state: DirectorState, time: number): DirectorAnimationSample {
  const duration = finiteClamp(state.duration, DEFAULT_DIRECTOR_DURATION_SECONDS, 0.25, MAX_DIRECTOR_DURATION_SECONDS)
  const keyframes = state.keyframes ?? []
  const clampedTime = finiteClamp(time, 0, 0, duration)
  if (keyframes.length === 0) {
    const first = state.start ? { pose: state.start, objects: {} } : { pose: state.pose, objects: {} }
    const last = state.end ? { pose: state.end, objects: {} } : first
    const amount = duration > 0 ? clampedTime / duration : 0
    return { pose: interpolatePose(first.pose, last.pose, amount), objects: Object.fromEntries(state.objects.map(object => [object.id, object.position])) }
  }

  const base: DirectorKeyframe = { time: 0, pose: state.start ?? state.pose, objects: {} }
  const last = keyframes.at(-1)!
  const ending: DirectorKeyframe = { time: duration, pose: state.end ?? last.pose, objects: last.objects }
  const laterIndex = keyframes.findIndex(frame => frame.time >= clampedTime)
  const earlier = laterIndex === -1 ? last : keyframes[laterIndex - 1] ?? base
  const later = laterIndex === -1 ? ending : keyframes[laterIndex]!
  const amount = earlier.time < later.time ? (clampedTime - earlier.time) / (later.time - earlier.time) : 1
  const objects = Object.fromEntries(state.objects.map(object => [
    object.id,
    interpolateVector(
      Object.hasOwn(earlier.objects, object.id) ? earlier.objects[object.id]! : object.position,
      Object.hasOwn(later.objects, object.id) ? later.objects[object.id]! : object.position,
      amount,
    ),
  ]))
  return { pose: interpolatePose(earlier.pose, later.pose, amount), objects }
}
