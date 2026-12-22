import type { LightAppSummary } from '../../../shared/lightapps'
import type { LaunchpadGridItem, Project } from './types'
import { lightAppIcon, matchesLightApp } from '../lightapps/links'
import { actionTitle } from '../lightapps/action-ref'
import { normalizeWebUrlInput } from '../../utils/web-app'
import { resolveProjectAiStatus } from '../../utils/project-ai-status'

export const appKinds = ['light', 'service', 'fullstack'] as const
export type AppKind = typeof appKinds[number]
export type LibraryKind = AppKind | 'web'
export type LibraryFilter = LibraryKind | 'all'
export const libraryIcons = { light: 'zap', service: 'plug', fullstack: 'layers', web: 'globe' } as const
type Translate = (key: string) => string

// A bare Chinese search term is also a valid single-label URL host. Only
// offer navigation for an explicit HTTP(S) URL or a recognisable address.
export function launchpadUrl (input: string): string | null {
  const text = input.trim()
  if (/^https?:\/\//i.test(text)) return normalizeWebUrlInput(text)
  if (!text || /\s/.test(text)) return null
  const host = text.split(/[/?#]/, 1)[0]
  if (host.includes('@') || !/^(?:localhost|\[[a-f\d:]+\]|[^:]+\.[^:]+)(?::\d+)?$/i.test(host)) return null
  const loopback = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i.test(host)
  return normalizeWebUrlInput((loopback ? 'http://' : 'https://') + text)
}

function templateId (project: Project) {
  const template = project.template
  return typeof template === 'object' && template && 'id' in template ? template.id : template
}

// A Hono project with a public/ UI can also be declared as "fullstack".
// Prefer its runtime and scaffold over the generic project type.
export function libraryKind (project: Project): LibraryKind {
  if (project.lightApp) return 'light'
  if (project.kind === 'web') return 'web'
  const framework = project.framework?.trim().toLowerCase()
  if (framework === 'nextjs' || framework === 'next.js') return 'fullstack'
  const template = templateId(project)
  if (template === 'next-crud' || template === 'next-dashboard') return 'fullstack'
  if (framework === 'node' || framework === 'nodejs' || framework === 'hono' ||
    template === 'node-api' || project.type === 'backend' || project.type === 'node-api') return 'service'
  return 'fullstack'
}

export function libraryDetail (project: Project): string {
  if (project.kind === 'web' && project.url) {
    try { return new URL(project.url).hostname } catch { return '' }
  }
  if (project.lightApp) return ''
  if (Array.isArray(project.features) && project.features.includes('hono')) return 'Hono'
  switch (project.framework?.trim().toLowerCase()) {
    case 'node':
    case 'nodejs': return 'Node.js'
    case 'next.js':
    case 'nextjs': return 'Next.js'
    case 'hono': return 'Hono'
    default: return project.framework || ''
  }
}

// Only a layout identifier. SDK calls must use lightApp.id, never this key.
// The prefix keeps project and light app IDs from colliding in saved folders.
export function lightAppEntry (app: LightAppSummary): Project {
  return {
    id: 'lightapp:' + app.id, name: app.name, lightApp: app, icon: lightAppIcon(app),
    description: app.description, createdAt: app.createdAt, updatedAt: app.updatedAt
  }
}

export async function loadProjectEntries (): Promise<Project[]> {
  const api = window.electronAPI
  if (!api?.listProjects) return []
  const [rows, catalog] = await Promise.all([
    api.listProjects(),
    api.applications?.list?.().catch(() => null)
  ])
  return rows.flatMap(raw => {
    if (typeof raw?.id !== 'string' || !raw.id) return []
    // Project manifests are editable. Never let them impersonate an SDK
    // entry or a URL shortcut, or supply their own AI availability status.
    const project: Project = {
      ...raw,
      kind: 'project',
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : raw.id,
      type: typeof raw.type === 'string' ? raw.type : undefined,
      icon: typeof raw.icon === 'string' ? raw.icon : undefined,
      framework: typeof raw.framework === 'string' ? raw.framework : undefined,
      description: typeof raw.description === 'string' ? raw.description : undefined,
      lightApp: undefined,
      aiReady: false,
      aiUpgradeAvailable: false
    }
    if (Array.isArray(catalog?.apps)) Object.assign(project, resolveProjectAiStatus(project, catalog.apps))
    return [project]
  })
}

export function libraryMatches (app: Project, query: string, t: Translate): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  if (app.lightApp && (matchesLightApp(app.lightApp, needle) ||
    app.lightApp.actions?.some(action => actionTitle(action.name, t).toLowerCase().includes(needle)))) return true
  return [app.name, app.description, app.type, app.framework, app.url, templateId(app),
    libraryDetail(app), t('appLibrary.kind.' + libraryKind(app))]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(needle))
}

export function libraryCounts (apps: Project[]) {
  const counts = { all: apps.length, light: 0, service: 0, fullstack: 0, web: 0 }
  for (const app of apps) counts[libraryKind(app)]++
  return counts
}

// Filtered views reveal matching apps inside folders in the user's order.
// The original tree stays intact and is the only layout used for drag/drop.
export function visibleGridItems (
  ordered: LaunchpadGridItem[], matches: Project[], filter: LibraryFilter, search: string
): LaunchpadGridItem[] {
  const needle = search.trim().toLowerCase()
  if (filter === 'all' && !needle) return ordered
  const visible = new Map(matches.filter(app => filter === 'all' || libraryKind(app) === filter).map(app => [app.id, app]))
  const result: LaunchpadGridItem[] = []
  for (const item of ordered) {
    if (item.kind === 'project') {
      if (visible.has(item.data.id)) result.push(item)
    } else {
      if (filter === 'all' && needle && item.data.name.toLowerCase().includes(needle)) result.push(item)
      for (const id of item.data.projectIds) {
        const app = visible.get(id)
        if (app) result.push({ kind: 'project', data: app })
      }
    }
  }
  return result
}
