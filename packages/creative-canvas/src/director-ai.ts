import {
  DIRECTOR_PRIMITIVES, MAX_DIRECTOR_DURATION_SECONDS, MAX_DIRECTOR_OBJECTS, MAX_DIRECTOR_STATE_LENGTH, parseDirectorScene,
} from './director-scene.ts'
import type { DirectorState } from './director-scene.ts'

export const DIRECTOR_AI_INSTRUCTION = `You direct a single animated shot using editable scale models. Given the current scene and the user's request, return only the complete resulting scene as JSON. Preserve unrelated staging, motion and lighting when refining an existing shot. Compose for the given aspect. Approximate unavailable subjects with supported shapes.
Example:
{"objects":[{"id":"lead","kind":"person","position":[-1,0,0],"yaw":30,"scale":1}],"pose":{"position":[0,1.6,5],"target":[-1,1,0],"fov":40},"lighting":{"ambient":1,"key":2.3,"halo":0.4},"duration":4,"keyframes":[{"time":0,"pose":{"position":[0,1.6,5],"target":[-1,1,0],"fov":40},"objects":{"lead":[-1,0,0]}},{"time":4,"pose":{"position":[1,1.5,3],"target":[1,1,0],"fov":36},"objects":{"lead":[1,0,0]}}]}
Use 1–${MAX_DIRECTOR_OBJECTS} objects. Each id is unique, 1–64 ASCII letters/digits/dashes/underscores starting with a letter or digit. Allowed kind values: ${DIRECTOR_PRIMITIVES.join(', ')}. Yaw in degrees -180 to 180, scale 0.1 to 5. Use meters [x,y,z], Y up, ground y=0, camera usually at positive Z. People face +Z, heights 1.75 m (tall 1.91, child 1.23, seated 1.41). Vehicles face +X, car length 4.45 m, van 4.9 m, bus 9.5 m, bicycle 1.78 m. Allow room between their footprints. The shop is 6.8 m wide and 5 m deep, facing +Z. Only box, sphere and cylinder need ground clearance of 0.7, 0.75 and 0.825 times scale respectively. Keep each coordinate within ±100. Camera position differs from target, fov 15–95. Lighting ranges: ambient 0–2.5, key 0–5, halo 0–1.
Duration 0.25–${MAX_DIRECTOR_DURATION_SECONDS} seconds. Use 2–6 keyframes from 0 through duration for motion, with pose and an objects map containing each moving id's position at every key. Use {} if only camera moves. Use [] for a still shot. Match scene pose and object positions to the opening frame.`

/** Reject malformed proposals instead of silently repairing IDs or clamping model output. */
export function parseDirectorProposal (response: string, current: DirectorState): DirectorState | undefined {
  if (!response || response.length > MAX_DIRECTOR_STATE_LENGTH) return
  const text = response.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  let input: DirectorState
  try {
    input = JSON.parse(fence?.[1] ?? text)
  } catch {
    return
  }
  const scene = parseDirectorScene({ duration: current.duration, lighting: current.lighting, ...input })
  if (!scene?.objects.length || scene.objects.some(({ id, yaw = 0, scale = 1 }, i) => {
    const object = input.objects[i]!
    return id !== object.id || (object.yaw !== undefined && yaw !== object.yaw) ||
      (object.scale !== undefined && scale !== object.scale)
  })) return
  if (input.duration !== undefined && input.duration !== scene.duration) return
  if (input.lighting && (input.lighting.ambient !== scene.lighting?.ambient ||
    input.lighting.key !== scene.lighting?.key || input.lighting.halo !== scene.lighting?.halo)) return
  scene.aspect = current.aspect
  scene.grid = current.grid
  return scene
}
