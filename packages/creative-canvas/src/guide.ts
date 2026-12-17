import { createNode, type CanvasGuide, type CanvasNode, type CanvasProject, type GuideStep } from './document.ts'
import { videoModelIssue, videoModelsForInput, OPENAI_VIDEO_DURATIONS } from './contracts/creative-canvas-video.ts'
import type { StudioModelOption } from './ui/image-studio-utils.ts'
import type { GuideOptions, GuidePlan } from './guide-ai.ts'
import { insertNode, link, DEFAULT_MIX } from './storyboard.ts'
import { insertClips, type Placement } from './timeline.ts'

export function setGuideModel (node: CanvasNode, model: StudioModelOption, aspect: CanvasGuide['aspect']) {
  node.model = model.model
  node.providerId = model.providerId
  if (!node.video) return
  const settings = node.video
  if (model.videoAdapter === 'openai-compatible') {
    settings.duration = OPENAI_VIDEO_DURATIONS.reduce((a, b) =>
      Math.abs(settings.duration - a) <= Math.abs(settings.duration - b) ? a : b)
  }
  const issue = (ratio: typeof settings.ratio) => videoModelIssue(model.model, { ...settings, ratio, videoAdapter: model.videoAdapter })
  settings.ratio = issue(aspect) && !issue('adaptive') ? 'adaptive' : aspect
}

// Lay out each shot in its own row. The existing graph stays intact, including
// earlier versions of the guide and any hand-edited timelines.
export function addGuide (project: CanvasProject, plan: GuidePlan, brief: string, options: GuideOptions, zh: boolean, videoModels: StudioModelOption[] = []) {
  const left = project.nodes.reduce((x, node) => Math.max(x, node.x + node.width + 160), 0)
  const middle = (plan.shots.length - 1) * 150
  const note = createNode('note', plan.title, { x: left, y: middle }, { text: plan.concept + '\n\n' + plan.edit })
  const guide: CanvasGuide = { brief, concept: plan.concept, edit: plan.edit, aspect: options.aspect, noteId: note.id, steps: [] }
  project.nodes.push(note)
  const board = options.mode === 'stills' ? undefined : createNode('sequence', plan.title, {
    x: left + (options.mode === 'frames' ? 1280 : 860), y: middle,
  }, { text: plan.concept, mix: { ...DEFAULT_MIX, aspect: options.aspect } })
  if (board) {
    guide.boardId = board.id
    project.nodes.push(board)
  }
  plan.shots.forEach(({ title, duration, image, video }, index) => {
    const shot = index + 1
    const y = index * 300
    let x = left + 380
    const name = String(shot).padStart(2, '0') + ' · ' + title
    let frame: CanvasNode | undefined
    if (options.mode !== 'text') {
      frame = createNode('image', name + (board ? (zh ? ' · 首帧' : ' · Frame') : ''), { x, y }, { prompt: image.prompt })
      project.nodes.push(frame)
      project.edges.push(link(note.id, frame.id, 'style'))
      guide.steps.push({ nodeId: frame.id, kind: 'image', shot, duration, why: image.why, check: image.check })
      x += 420
    }
    if (board) {
      const clip = createNode('video', name, { x, y }, {
        prompt: video.prompt, sourceId: frame?.id,
        video: { mode: frame ? 'frames' : 'text', duration, motion: video.motion, ratio: options.aspect },
      })
      const model = videoModelsForInput(videoModels, clip.video!.mode)[0]
      if (model) setGuideModel(clip, model, options.aspect)
      project.nodes.push(clip)
      project.edges.push(frame ? link(frame.id, clip.id, 'first-frame') : link(note.id, clip.id, 'composition'),
        link(clip.id, board.id, 'sequence'))
      guide.steps.push({ nodeId: clip.id, kind: 'video', shot, duration, why: video.why, check: video.check })
    }
  })
  if (plan.narration) {
    const { prompt, why, check } = plan.narration
    const audio = createNode('audio', zh ? '全片旁白' : 'Narration', { x: left + 380, y: plan.shots.length * 300 }, { prompt, height: 180 })
    project.nodes.push(audio)
    project.edges.push(link(note.id, audio.id, 'reference'))
    guide.steps.push({ nodeId: audio.id, kind: 'audio', shot: 0, duration: 0, why, check })
  }
  project.guide = guide
  return guide
}

export function guideProgress (guide: CanvasGuide, nodes: CanvasNode[]) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  return guide.steps.map(step => {
    const node = byId.get(step.nodeId)
    const busy = node?.status === 'running' || node?.status === 'queued'
    const ready = !!node?.src && !busy && node.status !== 'error'
    const job = node?.jobId || node?.assetId
    return { step, node, busy, ready, reviewed: ready && !!job && step.reviewedJob === job }
  })
}

// Prefer actual videos to their opening frames. A partial edit explicitly
// reports each substitution and omission before the user chooses to assemble.
export function guideCut (guide: CanvasGuide, nodes: CanvasNode[], edges: CanvasProject['edges']) {
  const rows = guideProgress(guide, nodes)
  const boardOrder = edges.filter(edge => edge.to === guide.boardId && edge.role === 'sequence')
  const pictures = rows.filter(({ step }) => step.shot > 0)
  const ordered = boardOrder.map(edge => pictures.find(row => row.step.nodeId === edge.from)?.step.shot)
  const shots = new Set([...ordered, ...pictures.map(row => row.step.shot)])
  const placements: Placement[] = []
  let stills = 0
  let missing = 0
  let duration = 0
  for (const shot of shots) {
    if (!shot) continue
    const video = pictures.find(row => row.step.shot === shot && row.step.kind === 'video')
    const image = pictures.find(row => row.step.shot === shot && row.step.kind === 'image')
    // Respect shots removed or explicitly skipped in the storyboard.
    if (video && guide.boardId && nodes.some(node => node.id === guide.boardId) &&
      !boardOrder.some(edge => edge.from === video.step.nodeId && !edge.cut?.skipped)) { missing++; continue }
    const source = video?.ready ? video : image?.ready ? image : undefined
    if (!source?.node) { missing++; continue }
    const seconds = Math.max(1, video?.node?.video?.duration ?? source.step.duration)
    duration += seconds
    if (video && source === image) stills++
    const placement = { node: source.node, cut: source === image ? { end: seconds } : undefined }
    placements.push(placement)
  }
  const narration = rows.find(row => row.step.kind === 'audio')
  const visualCount = placements.length
  if (visualCount && narration?.ready && narration.node) {
    for (const clip of placements) if (clip.node.kind === 'video') clip.cut = { volume: .25 }
    placements.push({ node: narration.node, cut: { offset: 0, end: duration } })
  }
  return { placements, visualCount, stills, missing, silent: !!narration && !narration.ready, duration }
}

export function assembleGuide (project: CanvasProject, nodes: CanvasNode[], title: string) {
  const guide = project.guide
  if (!guide) return
  const { placements, visualCount } = guideCut(guide, nodes, project.edges)
  if (!visualCount) return
  const right = project.nodes.reduce((x, node) => Math.max(x, node.x + node.width + 120), 0)
  const timeline = createNode('sequence', title, { x: right, y: 0 },
    { timeline: true, mix: { ...DEFAULT_MIX, aspect: guide.aspect } })
  project.nodes.push(timeline)
  insertClips(project, timeline, placements)
  guide.timelineId = timeline.id
  return timeline
}

// A retake forks the output. Already rendered clips and completed edits keep
// their old sources. A dependent shot must consume the new first frame.
export function retakeGuideNode (project: CanvasProject, step: GuideStep) {
  const guide = project.guide
  const node = project.nodes.find(item => item.id === step.nodeId)
  if (!guide || !node || !guide.steps.includes(step)) return
  const next = step.kind === 'image' && guide.steps.find(item => item.shot === step.shot && item.kind === 'video')
  const dependent = next && project.nodes.find(item => item.id === next.nodeId && item.sourceId === node.id)
  if ([node, dependent].some(item => item && (item.status === 'running' || item.status === 'queued'))) return
  function fork (item: CanvasNode, entry: GuideStep) {
    const { prompt, model, providerId, video, voice, sourceId } = item
    const copy = insertNode(project, createNode(item.kind, item.title, { x: item.x, y: item.y + item.height + 60 },
      { prompt, model, providerId, video, voice, sourceId, width: item.width, height: item.height }))
    const inputs = project.edges.filter(edge => edge.to === item.id)
    project.edges.push(...inputs.map(edge => link(edge.from, copy.id, edge.role)))
    for (const edge of project.edges) {
      if (edge.to === guide?.boardId && edge.role === 'sequence' && edge.from === item.id) edge.from = copy.id
    }
    entry.nodeId = copy.id
    delete entry.reviewedJob
    return copy
  }
  const copy = fork(node, step)
  if (next && dependent) {
    const target = dependent.jobId || dependent.assetId || dependent.src ? fork(dependent, next) : dependent
    target.sourceId = copy.id
    for (const edge of project.edges) {
      if (edge.from === node.id && edge.to === target.id && edge.role === 'first-frame') edge.from = copy.id
    }
  }
  delete guide.timelineId
  return copy
}
