import type { CanvasDraft, CanvasOperation } from './contracts/canvas-delivery.ts'
import { CANVAS_PROJECTS_STORAGE_KEY, CANVAS_PROJECTS_STORAGE_VERSION, createNode, createProject, readProjects, writeProjects } from './document.ts'
import type { CanvasNode, CanvasNodeStatus, CanvasProject } from './document.ts'
import type { CanvasServices } from './host-ui.ts'
import { insertNode, link } from './storyboard.ts'
import type { CanvasWorkflowRun } from './workflow.ts'

interface CanvasWorkbench {
  projects: () => CanvasProject[]
  activeId: () => string | null
  workflow: (id: string) => CanvasWorkflowRun | undefined
  busy: () => boolean
  commit: (project: CanvasProject, original?: CanvasProject) => void
  open: (id: string) => void
}

// One Studio per renderer, kept alive while chat is visible. Never write a
// second copy behind its back. A cold read does not need to mount Studio.
let studio: CanvasWorkbench | undefined
export function bindCanvasWorkbench (workbench: CanvasWorkbench) {
  studio = workbench
  return () => { if (studio === workbench) studio = undefined }
}

type Services = Partial<Pick<CanvasServices, 'listCreativeCanvasAudio' | 'listCreativeCanvasVideos' | 'loadStudioImageTasks'>>
const missing = { error: 'Canvas not found. List the saved projects and select an exact projectId.' }
const label = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120)
const page = (total: number, offset: number, size: number) => ({
  total, offset, nextOffset: offset + size < total ? offset + size : null,
})

// Between launches a provider can finish a job before the cached project
// catches up. Reconcile by job id, without editing the project or resuming jobs.
async function jobStates (projects: CanvasProject[], api: Services) {
  const pending = projects.flatMap(project => project.nodes.filter(node =>
    node.jobId && (node.status === 'running' || node.status === 'queued')))
  const has = (kind: string) => pending.some(node => node.kind === kind)
  const [images, videos, audio] = await Promise.all([
    has('image') && api.loadStudioImageTasks?.().catch(() => undefined),
    has('video') && api.listCreativeCanvasVideos?.().catch(() => undefined),
    has('audio') && api.listCreativeCanvasAudio?.().catch(() => undefined),
  ])
  const imageJobs = new Map((images || []).map(task => [task.id, task.status]))
  const videoJobs = new Map((videos || []).map(job => [job.id, job]))
  const audioJobs = new Map<string, CanvasNodeStatus>()
  if (audio) {
    for (const job of audio.jobs ?? []) audioJobs.set(job.id, job.status)
    for (const id of audio.runningIds ?? []) audioJobs.set(id, 'running')
    for (const asset of audio.assets) audioJobs.set(asset.id, 'success')
  }
  return (project: CanvasProject, node: CanvasNode) => {
    if (node.jobId && (node.status === 'running' || node.status === 'queued')) {
      if (node.kind === 'image' && images) return imageJobs.get(node.jobId) ?? 'error'
      if (node.kind === 'audio' && audio) return audioJobs.get(node.jobId) ?? 'error'
      const video = videoJobs.get(node.jobId)
      if (node.kind === 'video' && video?.projectId === project.id && video.nodeId === node.id) return video.status
    }
    return node.status ?? (node.kind === 'note' || node.kind === 'sequence' || node.src || node.assetId ? 'ready' : 'draft')
  }
}

export async function readCanvas (operation: Extract<CanvasOperation, { action: 'list' | 'status' }>, api: Services) {
  const { offset } = operation
  const all = studio?.projects() ?? readProjects()
  const projects = operation.action === 'list' ? all.slice(offset, offset + 20) : all.filter(p => p.id === operation.projectId)
  if (operation.action === 'status' && !projects.length) return missing
  // The mounted workbench already follows the queues and handles transitions
  // such as an audio request still being handed to the native worker.
  const statusOf = await jobStates(projects, studio ? {} : api)
  const summary = (project: CanvasProject) => {
    const counts = { draft: 0, ready: 0, queued: 0, running: 0, success: 0, error: 0 }
    for (const node of project.nodes) counts[statusOf(project, node)]++
    const flow = studio?.workflow(project.id)
    return {
      projectId: project.id, title: label(project.title), revision: project.revision,
      updatedAt: project.updatedAt, active: project.id === studio?.activeId(), nodeCount: project.nodes.length, counts,
      workflow: flow && { state: flow.state, totalNodes: flow.totalNodes, completed: flow.completed, failed: flow.failed, unavailable: flow.unavailable },
    }
  }
  if (operation.action === 'list') return { ...page(all.length, offset, 20), projects: projects.map(summary) }
  const project = projects[0]
  return {
    ...summary(project), ...page(project.nodes.length, offset, 30),
    nodes: project.nodes.slice(offset, offset + 30).map(node => ({
      nodeId: node.id, kind: node.kind, title: label(node.title), status: statusOf(project, node),
    })),
  }
}

function appendDrafts (project: CanvasProject, drafts: CanvasDraft[]) {
  const left = project.nodes.reduce((right, node) => Math.max(right, node.x + node.width + 100), 0)
  const added: CanvasNode[] = []
  for (const { kind, title, text, inputs = [] } of drafts) {
    const sources = inputs.map(index => added[index])
    const first = sources.find(input => input.kind === 'image')
    const x = sources.reduce((x, source) => Math.max(x, source.x + 460), left)
    const node = insertNode(project, createNode(kind, title, { x, y: 0 }, {
      ...(kind === 'note' ? { text } : { prompt: text }),
      ...((kind === 'video' || kind === 'image') && { sourceId: first?.id }),
      ...(kind === 'video' && { video: { mode: first ? 'frames' : 'text', duration: 5 } }),
    }))
    for (const source of sources) {
      const role = kind === 'sequence' ? 'sequence'
        : kind === 'video' && source === first ? 'first-frame'
        : kind === 'video' && source.kind === 'audio' ? 'narration'
        : kind === 'image' && source.kind === 'image' ? 'image-reference' : 'reference'
      project.edges.push(link(source.id, node.id, role))
    }
    added.push(node)
  }
  return added.map(node => node.id)
}

// Refuse to replace an unreadable library or one changed by a different window.
function matchesStorage (projects: CanvasProject[]) {
  try {
    const raw = localStorage.getItem(CANVAS_PROJECTS_STORAGE_KEY)
    if (!raw) return !projects.length
    const data = JSON.parse(raw)
    const saved = Array.isArray(data) ? data : data.version === CANVAS_PROJECTS_STORAGE_VERSION && data.projects
    return Array.isArray(saved) && projects.length === saved.length &&
      projects.every((project, i) => project.id === saved[i]?.id && project.revision === (saved[i]?.revision ?? 1))
  } catch { return false }
}

export function deliverCanvas (operation: Exclude<CanvasOperation, { action: 'list' | 'status' }>) {
  const view = studio
  if (!view) return { error: 'Studio could not be opened. No changes were made.' }
  const projects = view.projects()
  if (view.busy()) {
    if (operation.action === 'open' && operation.projectId === view.activeId()) {
      return { status: 'opened', projectId: operation.projectId }
    }
    return { error: 'Finish the current Studio edit or workflow before switching canvases.' }
  }
  if (operation.action === 'open') {
    if (!projects.some(project => project.id === operation.projectId)) return missing
    view.open(operation.projectId)
    return { status: 'opened', projectId: operation.projectId }
  }
  let project: CanvasProject
  let existing: CanvasProject | undefined
  if (operation.action === 'submit') {
    existing = projects.find(project => project.id === operation.projectId)
    if (!existing) return missing
    if (existing.revision !== operation.revision) return { error: 'Canvas changed. Check status before submitting again.' }
    project = { ...existing, nodes: [...existing.nodes], edges: [...existing.edges], updatedAt: new Date().toISOString(), revision: existing.revision + 1 }
  } else {
    project = createProject(operation.title)
  }
  if (!matchesStorage(projects)) return { error: 'Saved canvas library does not match Studio. Check Studio before retrying.' }
  const createdNodeIds = appendDrafts(project, operation.nodes)
  const next = existing ? projects.map(item => item === existing ? project : item) : [project, ...projects]
  if (!writeProjects(next)) return { error: 'Could not save the canvas. Check local storage.' }
  const saved = readProjects().find(item => item.id === project.id)
  if (!saved || saved.revision !== project.revision || saved.nodes.length !== project.nodes.length ||
      !createdNodeIds.every(id => saved.nodes.some(node => node.id === id))) {
    return { error: 'Could not verify the saved canvas. Check Studio before retrying.' }
  }
  view.commit(project, existing)
  view.open(project.id)
  return {
    status: 'saved', opened: true, projectId: project.id, revision: project.revision,
    nodeCount: project.nodes.length, createdNodeIds, mediaGenerationStarted: false,
  }
}
