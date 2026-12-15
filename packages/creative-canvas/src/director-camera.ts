import { Box3, Vector3 } from 'three'
import { DEFAULT_DIRECTOR_DURATION_SECONDS, MAX_DIRECTOR_KEYFRAMES, sampleDirectorAnimation } from './director-scene.ts'
import type { DirectorPose, DirectorState } from './director-scene.ts'

export type DirectorFraming = 'wide' | 'full' | 'medium' | 'close' | 'high' | 'low' | 'overhead'
export type DirectorMotion = 'push' | 'pull' | 'truck-left' | 'truck-right' | 'orbit-left' | 'orbit-right' | 'crane'

/** Keep the current bearing and frame the selected subject (or the set) in the output aspect ratio. */
export function frameDirectorSubject (pose: DirectorPose, bounds: Box3, aspect: number, framing: DirectorFraming): DirectorPose {
  const offset = new Vector3().fromArray(pose.position).sub(new Vector3().fromArray(pose.target))
  const bearing = Math.atan2(offset.x, offset.z)
  const elevation = framing === 'overhead' ? 89 : framing === 'high' ? 35 : framing === 'low' ? -12 : 0
  const fov = framing === 'close' ? 24 : framing === 'medium' ? 32 : framing === 'wide' ? 52 : 40
  const subject = bounds.isEmpty()
    ? new Box3().setFromCenterAndSize(new Vector3().fromArray(pose.target), new Vector3(1, 1.6, 1))
    : bounds
  const target = subject.getCenter(new Vector3())
  const size = subject.getSize(new Vector3())
  const direction = new Vector3().setFromSphericalCoords(1, (90 - elevation) * Math.PI / 180, bearing)
  const side = new Vector3(Math.cos(bearing), 0, -Math.sin(bearing))
  const up = direction.clone().cross(side)
  const span = (axis: Vector3) => Math.abs(axis.x) * size.x + Math.abs(axis.y) * size.y + Math.abs(axis.z) * size.z
  const coverage = framing === 'wide' ? 2.4 : framing === 'medium' ? .72 : framing === 'close' ? .36 : 1.22
  if (framing === 'close' || framing === 'medium') target.y += size.y * (framing === 'close' ? .36 : .2)
  const fit = Math.max(span(up), span(side) / aspect)
  const distance = span(direction) / 2 + coverage * fit / (2 * Math.tan(fov * Math.PI / 360))
  const position = target.clone().addScaledVector(direction, Math.min(70, Math.max(distance, .2)))
  return { position: position.toArray(), target: target.toArray(), fov }
}

function motionPose (pose: DirectorPose, motion: DirectorMotion, fraction: number): DirectorPose {
  const t = fraction * fraction * (3 - 2 * fraction)
  const target = new Vector3().fromArray(pose.target)
  const position = new Vector3().fromArray(pose.position)
  const offset = position.clone().sub(target)
  const distance = offset.length()
  const up = new Vector3(0, 1, 0)
  if (motion === 'push' || motion === 'pull') {
    const end = motion === 'push' ? Math.max(.15, distance * .62) : Math.min(70, distance * 1.52)
    position.addScaledVector(offset.normalize(), (end - distance) * t)
  } else if (motion === 'orbit-left' || motion === 'orbit-right') {
    position.copy(offset.applyAxisAngle(up, t * Math.PI / 3 * (motion === 'orbit-left' ? -1 : 1))).add(target)
  } else if (motion === 'crane') {
    position.y += t * distance * .36
  } else {
    const shift = up.cross(offset).normalize().multiplyScalar(distance * .31 * t * (motion === 'truck-left' ? -1 : 1))
    position.add(shift)
    target.add(shift)
  }
  return { position: position.toArray(), target: target.toArray(), fov: pose.fov }
}

/** Bake the camera path into regular editable keys, sampling the existing actor tracks at each new time. */
export function directorCameraMove (state: DirectorState, pose: DirectorPose, motion: DirectorMotion): DirectorState {
  const duration = state.duration ?? DEFAULT_DIRECTOR_DURATION_SECONDS
  const keys = state.keyframes ?? []
  const animated = new Set(keys.flatMap(key => Object.keys(key.objects)))
  const times = keys.map(key => key.time)
  for (const step of [4, 2, 6, 1, 3, 5, 7]) {
    if (times.length >= MAX_DIRECTOR_KEYFRAMES) break
    const time = Math.round(duration * step / 8 * 100) / 100
    if (times.every(existing => Math.abs(time - existing) > .01)) times.push(time)
  }
  const keyframes = times.sort((a, b) => a - b).map(time => {
    const existing = keys.find(key => key.time === time)
    const sampled = existing ? existing.objects : sampleDirectorAnimation(state, time).objects
    return {
      time,
      pose: motionPose(pose, motion, time / duration),
      objects: Object.fromEntries(Object.entries(sampled).filter(([id]) => animated.has(id))),
    }
  })
  return { ...state, pose, start: pose, end: motionPose(pose, motion, 1), keyframes }
}
