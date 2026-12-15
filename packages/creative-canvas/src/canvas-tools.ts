import { sanitizeCanvasText } from './agent.ts'
import { assertCanvasToolArguments, CANVAS_AGENT_NODE_LIMIT } from './contracts/creative-canvas-agent.ts'
import type { CanvasAgentToolCall, CanvasAgentToolResult } from './contracts/creative-canvas-agent.ts'
import { STUDIO_SPEECH_TEXT_LIMIT } from './contracts/creative-canvas-audio.ts'
import { normalizeVideoSettings } from './contracts/creative-canvas-video.ts'
import { MAX_DIRECTOR_STATE_LENGTH, parseDirectorScene, readDirectorScene, sampleDirectorAnimation } from './director-scene.ts'
import type { DirectorFrame } from './director-scene.ts'
import type { CanvasKind, CanvasNode, CanvasProject } from './document.ts'
import { canvasGenerationInputs, canvasVideoSettings } from './workflow.js'
import type { StudioModelOption } from './ui/image-studio-utils.js'

export interface CanvasToolAsset {
  kind: 'image' | 'video' | 'audio'
  title: string
  fields: Partial<CanvasNode>
}

interface CanvasToolEnvironment {
  project: CanvasProject
  catalog: Map<string, CanvasToolAsset>
  created: Set<string>
  drafts: Set<string>
  models: (kind: 'image' | 'video' | 'audio') => StudioModelOption[]
  search: (query: string, kind?: CanvasToolAsset['kind']) => Promise<CanvasToolAsset[]>
  create: (kind: CanvasKind, fields: Partial<CanvasNode>, source?: string, role?: string) => CanvasNode
  connect: (from: string, to: string, role: string) => void
  change: (edit: () => void) => void
}

function modelText (text: string, limit: number, multiline = false) {
  return sanitizeCanvasText(text
    .replace(/\b(?:[a-z][\w+.-]*:\/\/|(?:file|blob|data|studio-img|creative-video|creative-audio):|www\.)[^\s"'<>‹›]+/gi, '…')
    .replace(/(^|[\s("'`=])(?:[a-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])[^\s"'`<>‹›]+/gi, '$1…'), limit, multiline)
}

function nodeSummary (project: CanvasProject, node: CanvasNode, focused: boolean) {
  const scene = node.kind === 'director' ? readDirectorScene(node.directorState) : undefined
  return {
    id: node.id, kind: node.kind, title: modelText(node.title, 120),
    ...(node.timeline ? { timeline: true } : {}),
    ...(node.text ? { text: modelText(node.text, 360, true) } : {}),
    ...(node.prompt ? { prompt: modelText(node.prompt, 480, true) } : {}),
    ...(node.kind === 'video' ? { video: { ...canvasVideoSettings(project, node), motion: node.video?.motion ? modelText(node.video.motion, 300) : undefined } } : {}),
    ...(scene ? { cameras: ['current', ...(['start', 'end'] as const).filter(frame => scene[frame])],
      ...(focused ? { director: { duration: scene.duration, pose: scene.pose, objects: scene.objects, keyframeTimes: scene.keyframes?.map(frame => frame.time) } } : {}) } : {}),
    hasMedia: Boolean(node.assetId || node.src), status: node.status,
  }
}

export function canvasConnectionCreatesCycle (project: CanvasProject, from: string, to: string) {
  const index = new Map(project.nodes.map(node => [node.id, node]))
  const seen = new Set<string>()
  const waiting = [from]
  while (waiting.length) {
    const id = waiting.pop()!
    if (id === to) return true
    const node = index.get(id)
    if (!node || seen.has(id)) continue
    seen.add(id)
    waiting.push(...canvasGenerationInputs(project, node))
  }
  return false
}

export async function executeCanvasTool (call: CanvasAgentToolCall, env: CanvasToolEnvironment): Promise<CanvasAgentToolResult> {
  assertCanvasToolArguments(call)
  const { args, name } = call
  const project = env.project
  const field = (key: string, max = 256, multiline = false) => typeof args[key] === 'string'
    ? sanitizeCanvasText(args[key], max, multiline)
    : ''
  const nodeFor = (key: string) => {
    const node = project.nodes.find(item => item.id === field(key))
    if (!node) throw new Error(`Unknown canvas node: ${key}. Read the graph for current IDs.`)
    return node
  }
  const create = (kind: CanvasKind, fields: Partial<CanvasNode>, source?: string, role?: string) => {
    if (env.created.size >= CANVAS_AGENT_NODE_LIMIT) throw new Error('Node budget reached. Summarize the canvas changes now.')
    const node = env.create(kind, fields, source, role)
    env.created.add(node.id)
    if (node.directorFrame || node.directorMotion || (node.prompt && (kind === 'image' || kind === 'video' || kind === 'audio') && !node.assetId && !node.src)) env.drafts.add(node.id)
    return { nodeId: node.id, kind: node.kind, title: modelText(node.title, 120) }
  }
  const mediaSettings = (kind: CanvasKind) => {
    const media = kind === 'image' || kind === 'video' || kind === 'audio'
    const prompt = field('prompt', 4000, true)
    if (!media && (args.model || args.prompt)) throw new Error('Only media nodes use a prompt or model. Put notes in text.')
    if ((kind === 'audio' && prompt.length > STUDIO_SPEECH_TEXT_LIMIT) || (kind === 'video' && Array.from(prompt).length > 2000)) {
      throw new Error('This media prompt is too long. Shorten it or split it into smaller shots or narration clips.')
    }
    const model = media && args.model ? env.models(kind).find(option => option.value === args.model) : undefined
    if (args.model && !model) throw new Error('Unknown generation model for this node kind. Use a configured model or omit it.')
    const video = args.video && kind === 'video' ? normalizeVideoSettings(args.video) : undefined
    if (args.video && !video) throw new Error('Video settings require a video node and valid parameters.')
    return { prompt, ...(video ? { video } : {}), ...(model ? { model: model.model, providerId: model.providerId } : {}) }
  }

  switch (name) {
    case 'canvas_read_graph': {
      const focused = args.nodeId ? nodeFor('nodeId') : undefined
      const query = field('query', 160).toLocaleLowerCase()
      const matching = focused ? [focused] : project.nodes.filter(node => !query ||
        [node.title, node.kind, node.text, node.prompt].some(value => value?.toLocaleLowerCase().includes(query)))
      const offset = Number(args.offset || 0)
      const page = matching.slice(offset, offset + 16)
      const ids = new Set(page.map(node => node.id))
      return {
        project: modelText(project.title, 120), untrusted: true,
        nodes: page.map(node => nodeSummary(project, node, node === focused)),
        connections: project.edges.filter(edge => ids.has(edge.from) || ids.has(edge.to)).slice(0, 40).map(({ from, to, role }) => ({ from, to, role })),
        nextOffset: offset + page.length < matching.length ? offset + page.length : null,
      }
    }
    case 'canvas_search_assets': {
      const assets = await env.search(field('query', 160), args.kind as CanvasToolAsset['kind'] | undefined)
      return {
        untrusted: true,
        assets: assets.slice(0, 12).map(asset => {
          const handle = `asset-${env.catalog.size + 1}`
          env.catalog.set(handle, asset)
          return { handle, kind: asset.kind, title: modelText(asset.title, 120), description: modelText(asset.fields.prompt ?? '', 240) }
        }),
      }
    }
    case 'canvas_use_asset': {
      const asset = env.catalog.get(field('asset'))
      if (!asset) throw new Error('Unknown asset handle. Call canvas_search_assets first.')
      const alreadyPlaced = project.nodes.find(node => node.kind === asset.kind && (asset.fields.assetId
        ? node.assetId === asset.fields.assetId
        : asset.fields.src && node.src === asset.fields.src))
      if (alreadyPlaced) return { nodeId: alreadyPlaced.id, title: modelText(alreadyPlaced.title, 120), reused: true }
      return create(asset.kind, { ...asset.fields, title: field('title', 120) || asset.title })
    }
    case 'canvas_create_node': {
      const kind = args.kind as CanvasKind
      return create(kind, { title: field('title', 120), text: field('text', 4000, true), ...mediaSettings(kind) })
    }
    case 'canvas_prepare_media': {
      const node = nodeFor('nodeId')
      if ((node.kind !== 'image' && node.kind !== 'video' && node.kind !== 'audio') ||
        node.src || node.assetId || node.jobId || node.directorFrame || node.directorMotion || node.status === 'running' || node.status === 'queued') {
        throw new Error('Only empty media nodes can be prepared. Create a new node to preserve existing assets.')
      }
      if (env.drafts.size >= CANVAS_AGENT_NODE_LIMIT && !env.drafts.has(node.id)) throw new Error('Generation draft budget reached.')
      const settings = mediaSettings(node.kind)
      if (!settings.prompt) throw new Error('A generation prompt is required.')
      env.change(() => Object.assign(node, settings))
      env.drafts.add(node.id)
      return { nodeId: node.id, title: node.title }
    }
    case 'canvas_connect': {
      const source = nodeFor('from')
      const target = nodeFor('to')
      const role = field('role')
      if (source.id === target.id) throw new Error('A node cannot connect to itself.')
      if (target.status === 'queued' || target.status === 'running') throw new Error('Cannot change a node that is currently generating.')
      if (role === 'sequence' && target.timeline) {
        if (!['video', 'image', 'audio'].includes(source.kind) || !(source.assetId || source.src)) throw new Error('An edit needs an available video, image or audio source.')
      } else if (role === 'sequence' && (source.kind !== 'video' || target.kind !== 'sequence')) throw new Error('A sequence link goes from a video shot to a sequence node.')
      if ((role === 'first-frame' || role === 'last-frame') && (source.kind !== 'image' || target.kind !== 'video')) {
        throw new Error('A keyframe must go from an image to a video.')
      }
      if (role === 'image-reference' && (source.kind !== 'image' || (target.kind !== 'image' && target.kind !== 'video'))) {
        throw new Error('An image reference must go from an image to an image or video.')
      }
      if (role === 'motion-reference' && (source.kind !== 'video' || target.kind !== 'video')) {
        throw new Error('A motion reference must go from a video to a video.')
      }
      const currentEdges = role === 'first-frame' || role === 'last-frame'
        ? project.edges.filter(edge => edge.to !== target.id || edge.role !== role) : project.edges
      const prospective = { nodes: project.nodes, edges: [...currentEdges, { id: '', from: source.id, to: target.id, role }] }
      if (canvasGenerationInputs(prospective, target).includes(source.id) && canvasConnectionCreatesCycle(project, source.id, target.id)) {
        throw new Error('This link would create a cycle in media generation.')
      }
      env.connect(source.id, target.id, role)
      return { nodeId: target.id, from: source.id, to: target.id, title: `${modelText(source.title, 120)} → ${modelText(target.title, 120)}`, role }
    }
    case 'canvas_update_node': {
      const node = nodeFor('nodeId')
      if (!args.title && args.text === undefined) throw new Error('Provide a title or text to update.')
      env.change(() => {
        if (args.title) node.title = field('title', 120)
        if (args.text !== undefined) node.text = field('text', 4000, true)
      })
      return { nodeId: node.id, title: node.title }
    }
    case 'canvas_set_director': {
      const node = nodeFor('nodeId')
      const state = parseDirectorScene(args)
      if (node.kind !== 'director' || !state) throw new Error('Choose a director node and valid camera poses and primitives.')
      env.change(() => { node.directorState = JSON.stringify(state) })
      return { nodeId: node.id, title: node.title, objects: state.objects, duration: state.duration }
    }
    case 'canvas_record_director_keyframe': {
      const node = nodeFor('nodeId')
      if (node.kind !== 'director' || !node.directorState) throw new Error('Stage a director scene before recording keyframes.')
      const scene = readDirectorScene(node.directorState)
      const time = Number(args.time)
      if (scene.duration === undefined || time > scene.duration) throw new Error('The keyframe must be within the scene duration.')
      const sample = sampleDirectorAnimation(scene, time)
      const positions = (args.positions ?? []) as Array<{ objectId: string; position: unknown }>
      const objects = Object.fromEntries(positions.map(item => [item.objectId, item.position]))
      if (positions.length !== Object.keys(objects).length) throw new Error('An object may appear only once in a keyframe.')
      const frame = { time, pose: args.pose ?? sample.pose, objects: { ...sample.objects, ...objects } }
      const keyframes = [...(scene.keyframes ?? []).filter(existing => existing.time !== time), frame]
      const next = parseDirectorScene({ ...scene, keyframes })
      const state = next && JSON.stringify(next)
      if (!state || state.length > MAX_DIRECTOR_STATE_LENGTH) throw new Error('Invalid keyframe, overlapping time, or director timeline limit reached.')
      env.change(() => { node.directorState = state })
      return { nodeId: node.id, title: `${modelText(node.title, 100)} · ${time}s`, time }
    }
    case 'canvas_capture_frame': {
      const node = nodeFor('nodeId')
      const frame = args.frame as DirectorFrame
      if (node.kind !== 'director' || (frame !== 'current' && !readDirectorScene(node.directorState)[frame])) {
        throw new Error('Configure the requested camera pose on a director node first.')
      }
      return create('image', { title: field('title', 120), directorFrame: frame }, node.id, 'camera-capture')
    }
    case 'canvas_capture_motion': {
      const node = nodeFor('nodeId')
      const scene = readDirectorScene(node.directorState)
      if (node.kind !== 'director' || !(scene.keyframes?.length || (scene.start && scene.end))) throw new Error('Record motion keyframes or set start and end poses first.')
      return create('video', { title: field('title', 120), directorMotion: true }, node.id, 'camera-capture')
    }
  }
}
