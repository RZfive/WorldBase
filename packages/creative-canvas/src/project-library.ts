import { createNode } from './document.ts'
import type { CanvasKind, CanvasNode, CanvasProject } from './document.ts'
import type { StudioStarter } from './studio-starters.ts'

export interface ProjectCover { kind: 'image' | 'video'; src: string }
export interface ProjectSummary {
  id: string
  title: string
  updatedAt: number
  nodeCount: number
  shots: number
  sequences: number
  cover?: ProjectCover
  lead: CanvasKind | 'timeline' | 'empty'
  excerpt?: string
}

export type ProjectAsset = Pick<CanvasNode, 'title' | 'mime' | 'assetId' | 'src' | 'prompt' | 'providerId' | 'model' | 'jobId'> & { kind: 'image' | 'video' | 'audio' }
export type StudioAction =
  | { kind: 'canvas' | 'script' | 'director' | 'edit' }
  | { kind: 'template'; starter: StudioStarter }
  | { kind: 'rename' | 'delete'; project: ProjectSummary }
  | { kind: 'assets'; assets: ProjectAsset[] }
export interface StudioProjectRequest {
  title: string
  targetId?: string
  files?: File[]
}

export function summarizeProjects (projects: CanvasProject[], resources: { id: string; src: string }[]): ProjectSummary[] {
  const sources = new Map(resources.map(item => [item.id, item.src]))
  return projects.map(({ id, title, updatedAt, nodes, edges }) => {
    let cover: ProjectCover | undefined
    const boards = new Set<string>()
    let excerpt: string | undefined
    for (const node of nodes) {
      if (node.kind === 'sequence' && !node.timeline) boards.add(node.id)
      excerpt ||= (node.prompt || node.text)?.trim().slice(0, 140)
      if (cover?.kind === 'image' || (node.kind !== 'image' && node.kind !== 'video')) continue
      const src = node.src || (node.assetId && sources.get(node.assetId))
      if (!src) continue
      if (node.kind === 'image') cover = { kind: 'image', src: src.replace(/^(studio-img:.*)\/full$/, '$1/thumb') }
      else if (!cover) cover = { kind: 'video', src }
    }
    const sequences = boards.size
    const shots = new Set(edges.filter(edge => edge.role === 'sequence' && boards.has(edge.to)).map(edge => edge.from)).size
    return { id, title, updatedAt: Date.parse(updatedAt), nodeCount: nodes.length, shots, sequences,
      cover, lead: sequences ? 'sequence' : nodes[0]?.timeline ? 'timeline' : nodes[0]?.kind ?? 'empty', excerpt }
  })
}

export type ProjectOrder = 'updated' | 'name' | 'shots'

export function visibleProjects (projects: ProjectSummary[], query: string, order: ProjectOrder, pins: string[], locale: string) {
  const pinned = new Set(pins)
  const search = query.trim().toLowerCase()
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  return projects.filter(project => project.title.toLowerCase().includes(search)).sort((a, b) =>
    Number(pinned.has(b.id)) - Number(pinned.has(a.id)) ||
    (order === 'name' ? collator.compare(a.title, b.title) : order === 'shots' ? b.shots - a.shots : 0) ||
    b.updatedAt - a.updatedAt)
}

/** Preserve sentence punctuation when a generated asset uses its prompt as a title. */
export function projectTitleFromMedia (title: string) {
  return title.trim().replace(/\.(?:jpe?g|png|webp|gif|avif|webm|mov|mp4|m4a|wav|mp3|ogg|opus|aac|flac)$/i, '').trim()
}

export function nextProjectTitle (base: string, projects: { title: string }[]) {
  const titles = new Set(projects.map(project => project.title))
  if (!titles.has(base)) return base
  let suffix = 2
  while (titles.has(base + ' ' + suffix)) suffix++
  return base + ' ' + suffix
}

// Place the whole selection together, beyond the existing canvas. A single
// history entry can roll back the batch without modifying the source files.
export function addProjectAssets (project: CanvasProject, assets: ProjectAsset[]) {
  const start = project.nodes.length ? project.nodes.reduce((x, n) => Math.max(x, n.x + n.width), -Infinity) + 100 : 0
  const columns = Math.min(4, Math.ceil(Math.sqrt(assets.length)))
  const nodes = assets.map(({ kind, title, ...fields }, i) => createNode(kind, title, {
    x: start + i % columns * 440, y: Math.floor(i / columns) * 300,
  }, fields))
  project.nodes.push(...nodes)
  return nodes
}
